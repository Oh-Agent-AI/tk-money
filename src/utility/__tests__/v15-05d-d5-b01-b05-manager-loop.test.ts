/**
 * D5-B · 持续规划与唤醒（SPEC §5）。
 *
 * 覆盖：
 * - B01：人工验收、Manager review_delivery 同意、Workflow 最终签收与直接完成在事务提交后唤醒 Project Loop；
 *   下游无需额外点击只执行一次，退回不释放下游；task_accepted 按任务与签收版本去重。
 * - B02：循环运行中合并待重扫，退出释放锁后消费一次；暂停/取消期间零派工与零重扫，恢复后继续；
 *   退回仍沿用 R4/R5 的真实调度回执语义。
 * - B03：Manager 关闭、自动调整关闭、额度耗尽、旧版本确认时普通流程继续推进且越权改动零提交。
 * - B04：同一阻塞状态反复定时检查与重启后内容一致，不重复调用模型；状态变化再评估。
 * - B05：目标未由 KR 证据达成且无任务时可提出遗漏任务；等待人工、付费未知、后台运行不重复催办、不虚报完成。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunStatus, Task, TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution, parseProposedExecution } from '../../shared/execution'
import {
  DEFAULT_MANAGER_POLICY,
  type ManagerActionEnvelope,
  type ManagerPolicy,
  type ManagerTurn,
  type PlanPatch
} from '../../shared/manager-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { PlanPreviewItem } from '../../shared/contracts'
import { applyReviewDecision } from '../review/apply-review'
import { createBotRuntime } from '../bot/runtime'
import { createManagerActionTool } from '../bot/manager-executor'
import { emitProjectIdleEventIfNeeded } from '../bot/project-idle'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createUtilityRuntime } from '../index'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { updateManagerSettings } from '../db/manager-policy'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { savePlanTaskKeys } from '../db/manager-state'
import { recordActualCost } from '../db/actual-costs'
import { emitTaskAcceptedEvent } from '../db/manager-event-emit'
import { countPendingManagerEvents, getManagerEvent } from '../db/manager-events'
import type { runStructuredCli } from '../runtime/cli-runner'

vi.mock('../executor/task-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../executor/task-executor')>()
  return {
    ...actual,
    runTaskExecutor: vi.fn(async (options: Parameters<typeof actual.runTaskExecutor>[0]) => {
      const task = options.store.updateTaskStatus(options.taskId, 'done', 'mock 执行完成')
      const run = options.store.createAgentRun({
        taskId: task.id,
        projectId: task.projectId,
        agentRole: task.agentRole,
        status: 'succeeded'
      })
      return { task, run }
    })
  }
})

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-d5-b-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeProject(store: AdeStore, name = 'D5-B 项目'): string {
  return store.createProject({
    name,
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
}

function agentTask(
  store: AdeStore,
  projectId: string,
  title: string,
  extra: { dependsOnTaskIds?: string[]; execution?: TaskExecution } = {}
): Task {
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy', projectId })
  return store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title,
    execution: extra.execution ?? genericDocumentExecution(),
    ...(extra.dependsOnTaskIds ? { dependsOnTaskIds: extra.dependsOnTaskIds } : {})
  })
}

function humanExecution(): TaskExecution {
  const parsed = parseProposedExecution(
    { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [] },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function fakeRun(store: AdeStore, task: Task, status: AgentRunStatus = 'succeeded') {
  return store.createAgentRun({
    taskId: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    status
  })
}

function setTaskStatusDirect(
  store: AdeStore,
  taskId: string,
  status: Task['status'],
  reason: string | null = null
): Task {
  store.db
    .prepare('UPDATE tasks SET status = ?, blocked_reason = ?, updated_at = ? WHERE id = ?')
    .run(status, reason, new Date().toISOString(), taskId)
  return store.getTask(taskId)!
}

function createObjectiveWithKr(store: AdeStore, projectId: string) {
  const objective = store.createObjective({
    projectId,
    title: '验证持续规划目标',
    cycleStart: '2026-12-01',
    cycleEnd: '2026-12-30',
    source: 'ceo'
  })
  const kr = store.createKeyResult({
    objectiveId: objective.id,
    projectId,
    title: '达成目标数量',
    metric: { kind: 'publish_count' },
    direction: 'higher',
    baseline: 0,
    target: 3,
    unit: '篇',
    dataSource: '发布登记',
    weight: 1,
    sortOrder: 1
  })
  return { objective, kr }
}

function cliTurns(turns: ManagerTurn[], prompts: string[] = []): typeof runStructuredCli {
  let index = 0
  return (async (request: { prompt: string }) => {
    prompts.push(request.prompt)
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'stub' }
  }) as unknown as typeof runStructuredCli
}

function managerActionEnvelope(
  projectId: string,
  action: ManagerActionEnvelope['action'],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  return {
    actionId: 'b-act',
    projectId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: 'D5-B 测试动作',
    action,
    ...overrides
  }
}

function planItem(partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>): PlanPreviewItem {
  return {
    deliverable: '补充交付',
    description: '补充遗漏任务',
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution: genericDocumentExecution(),
    ...partial
  }
}

describe('D5-B01 签收事件与唤醒', () => {
  it('人工验收通过与 Workflow 任务最终签收都在事务提交后自动推进下游一次；退回不释放下游', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store)
      // 本用例的后半段验证「Manager 关闭时不投递管理事件」：默认解锁后需显式关闭（§2.6）
      updateManagerSettings(store, projectId, { enabled: false })
      const upstream = agentTask(store, projectId, '待验收上游')
      const inReview = store.transitionTask({ taskId: upstream.id, toStatus: 'review', actor: 'bot' })
      const downstream = agentTask(store, projectId, '下游自动任务', {
        dependsOnTaskIds: [upstream.id]
      })

      const calls: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        runTask: async ({ store: s, taskId }) => {
          calls.push(taskId)
          const task = s.updateTaskStatus(taskId, 'done', '下游完成')
          return { task, run: fakeRun(s, task) }
        }
      })

      const approved = await applyReviewDecision(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          requestWorkflowScheduling: bot.requestWorkflowScheduling
        },
        {
          taskId: upstream.id,
          decision: 'approve',
          actor: 'user',
          candidateArtifactId: inReview.targetArtifactId
        }
      )
      expect(approved.receipt.decision).toBe('approve')
      await waitFor(() => store.getTask(downstream.id)?.status === 'done')
      expect(calls).toEqual([downstream.id])
      expect(store.getTask(upstream.id)?.status).toBe('done')
      expect(countPendingManagerEvents(store, projectId)).toBe(0)

      // 退回任务不释放下游（人工执行契约返回 pending_manual，不启动循环）
      const reworkUpstream = store.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '待退回上游',
        execution: humanExecution()
      })
      const reworkReview = store.transitionTask({ taskId: reworkUpstream.id, toStatus: 'review', actor: 'bot' })
      const blockedDownstream = agentTask(store, projectId, '退回上游的下游', {
        dependsOnTaskIds: [reworkUpstream.id]
      })
      const beforeCalls = calls.length
      const rejected = await applyReviewDecision(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          requestWorkflowScheduling: bot.requestWorkflowScheduling
        },
        {
          taskId: reworkUpstream.id,
          decision: 'reject',
          feedback: '需要修改',
          actor: 'user',
          candidateArtifactId: reworkReview.targetArtifactId
        }
      )
      expect(rejected.receipt.rework).toBe('pending_manual')
      expect(store.getTask(reworkUpstream.id)?.status).toBe('todo')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(store.getTask(blockedDownstream.id)?.status).toBe('todo')
      expect(calls).toHaveLength(beforeCalls)

      // Workflow 任务最终签收同样走签收事件与调度唤醒
      const workflowTask = store.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '工作流最终签收',
        execution: {
          ...genericDocumentExecution(),
          workflow: {
            method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
            bindings: { source: { from: 'literal', value: '材料' } },
            selectionReason: '测试最终签收唤醒'
          }
        } as TaskExecution
      })
      const workflowReview = store.transitionTask({ taskId: workflowTask.id, toStatus: 'review', actor: 'bot' })
      const workflowDownstream = agentTask(store, projectId, '工作流下游', {
        dependsOnTaskIds: [workflowTask.id]
      })
      const accepted = await applyReviewDecision(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          requestWorkflowScheduling: bot.requestWorkflowScheduling
        },
        {
          taskId: workflowTask.id,
          decision: 'approve',
          actor: 'user',
          candidateArtifactId: workflowReview.targetArtifactId
        }
      )
      expect(accepted.receipt.decision).toBe('approve')
      await waitFor(() => store.getTask(workflowDownstream.id)?.status === 'done')
      expect(calls.filter((id) => id === workflowDownstream.id)).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('Manager review_delivery 同意会请求唤醒执行循环；task_accepted 事件按任务与签收版本去重', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store)
      // 「Manager 关闭时不投递管理事件」的对照段需要显式关闭（默认解锁 §2.6）
      updateManagerSettings(store, projectId, { enabled: false })
      allowFreeManagerRuntime(store, projectId, 'cli_codex')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: 'Manager 待验收'
      })
      const inReview = store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot' })
      let wake = 0
      const tool = createManagerActionTool({
        store,
        projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReviewInternalDeliveries: true },
        startWorkflow: () => {
          wake += 1
        }
      })
      const receipt = await tool.execute(
        managerActionEnvelope(
          projectId,
          { kind: 'review_delivery', payload: { taskId: task.id, decision: 'accept', feedback: '符合要求' } },
          {
            actionId: 'manager-accept',
            targetRef: task.id,
            expectedVersion: managerTaskStateVersion(inReview)
          }
        )
      )
      expect(receipt.status).toBe('applied')
      expect(store.getTask(task.id)?.status).toBe('done')
      expect(wake).toBe(1)

      // Manager 关闭时不投递管理事件，也不影响主业务状态
      const doneTask = store.getTask(task.id)!
      expect(countPendingManagerEvents(store, projectId)).toBe(0)
      expect(emitTaskAcceptedEvent(store, doneTask)).toBe(false)

      // 开启后：真实签收事件按任务与签收版本生成一个固定 eventId，重复投递不再新增
      updateManagerSettings(store, projectId, { enabled: true })
      expect(emitTaskAcceptedEvent(store, doneTask)).toBe(true)
      expect(emitTaskAcceptedEvent(store, doneTask)).toBe(false)
      const events = store.db
        .prepare("SELECT event_id, type FROM manager_events WHERE project_id = ? AND type = 'task_accepted'")
        .all(projectId) as Array<{ event_id: string; type: string }>
      expect(events).toHaveLength(1)
      expect(events[0]!.event_id).toContain(`task_accepted:${task.id}:`)
      expect(getManagerEvent(store, events[0]!.event_id)?.type).toBe('task_accepted')
    } finally {
      store.close()
    }
  })

  it('真实 IPC 直接完成（TASKS_TRANSITION / TASKS_UPDATE_STATUS）会唤醒 Project Loop 推进下游', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-d5-b-ipc-'))
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const projectId = makeProject(store, 'D5-B IPC 直接完成')
      const a = agentTask(store, projectId, '直接完成 A')
      const b = agentTask(store, projectId, '下游 B', { dependsOnTaskIds: [a.id] })
      const c = agentTask(store, projectId, '直接完成 C')
      const d = agentTask(store, projectId, '下游 D', { dependsOnTaskIds: [c.id] })

      const transitioned = await runtime.handleRequest({
        id: 'b-transition',
        method: IPC_CHANNELS.TASKS_TRANSITION,
        params: { taskId: a.id, toStatus: 'done', actor: 'user', reason: '直接完成' }
      })
      expect(transitioned.ok).toBe(true)
      await waitFor(() => store.getTask(b.id)?.status === 'done')

      const updated = await runtime.handleRequest({
        id: 'b-update-status',
        method: IPC_CHANNELS.TASKS_UPDATE_STATUS,
        params: { taskId: c.id, status: 'done', summary: '直接更新状态完成' }
      })
      expect(updated.ok).toBe(true)
      await waitFor(() => store.getTask(d.id)?.status === 'done')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })
})

describe('D5-B02 循环合并重扫、暂停与取消', () => {
  it('运行期间连发唤醒只记录一次待重扫，退出释放锁后合并消费一次', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store)
      const first = agentTask(store, projectId, '第一轮任务')
      let releaseFirst!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let secondTask: Task | null = null
      const calls: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        runTask: async ({ store: s, taskId }) => {
          calls.push(taskId)
          if (taskId === first.id) {
            await gate
            secondTask = agentTask(s, projectId, '重扫后任务')
            setTaskStatusDirect(s, first.id, 'needs_you', '测试等待')
          } else {
            s.updateTaskStatus(taskId, 'done', '完成')
          }
          const task = s.getTask(taskId)!
          return { task, run: fakeRun(s, task, task.status === 'needs_you' ? 'failed' : 'succeeded') }
        }
      })

      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({ accepted: true, alreadyRunning: false })
      await waitFor(() => calls.includes(first.id))
      const during = [
        bot.requestWorkflowScheduling(projectId),
        bot.requestWorkflowScheduling(projectId)
      ]
      expect(during[0]).toEqual({ accepted: true, alreadyRunning: true, blockedReason: null })
      expect(during[1]).toEqual({ accepted: true, alreadyRunning: true, blockedReason: null })

      releaseFirst()
      await waitFor(() => secondTask !== null && store.getTask(secondTask.id)?.status === 'done')
      await waitFor(() => bot.status(projectId).state !== 'running')
      expect(calls).toEqual([first.id, secondTask!.id])
      expect(calls.filter((id) => id === secondTask!.id)).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      store.close()
    }
  })

  it('暂停/取消期间拒绝唤醒并抑制待重扫；恢复项目后继续推进符合条件的任务', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store)
      const first = agentTask(store, projectId, '暂停前运行任务')
      let releaseFirst!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let secondTask: Task | null = null
      const calls: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        runTask: async ({ store: s, taskId }) => {
          calls.push(taskId)
          if (taskId === first.id) {
            await gate
            secondTask = agentTask(s, projectId, '恢复后任务')
            setTaskStatusDirect(s, first.id, 'needs_you', '测试等待')
          } else {
            s.updateTaskStatus(taskId, 'done', '完成')
          }
          const task = s.getTask(taskId)!
          return { task, run: fakeRun(s, task, task.status === 'needs_you' ? 'failed' : 'succeeded') }
        }
      })

      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({ accepted: true, alreadyRunning: false })
      await waitFor(() => calls.includes(first.id))
      bot.requestWorkflowScheduling(projectId)

      await bot.pause(projectId)
      // 暂停时拒绝唤醒，不登记新的待重扫
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({
        accepted: false,
        blockedReason: expect.stringContaining('项目已暂停')
      })
      // 即使解除持久化暂停位，循环停止标记仍会拦截自动唤醒
      store.setBotPaused(projectId, false)
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({
        accepted: false,
        blockedReason: expect.stringContaining('正在停止')
      })

      releaseFirst()
      await waitFor(() => bot.status(projectId).state !== 'running')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(secondTask).not.toBeNull()
      expect(store.getTask(secondTask!.id)?.status).toBe('todo')
      expect(calls).toEqual([first.id])

      const resumeMessage = store
        .listBotMessages(projectId)
        .filter((message) => message.actedAt === null)
        .find((message) => message.actions.some((action) => action.type === 'resume'))
      expect(resumeMessage).toBeTruthy()
      const resume = resumeMessage!.actions.find((action) => action.type === 'resume')!
      await bot.act(projectId, resumeMessage!.id, resume.id)
      await waitFor(() => store.getTask(secondTask!.id)?.status === 'done')
      expect(calls).toEqual([first.id, secondTask!.id])
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      store.close()
    }
  })
})

describe('D5-B03 受限状态下的普通流程与零提交', () => {
  function patchFixture() {
    const store = new AdeStore(':memory:')
    const projectId = makeProject(store, 'D5-B03 授权')
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    const base = agentTask(store, projectId, '基线任务')
    const planId = 'd5-b-plan'
    savePlanConfirmation(store, planId, projectId, [base.id])
    savePlanTaskKeys(store, planId, [{ taskKey: 'base', taskId: base.id }])
    const patch: PlanPatch = {
      planId,
      expectedVersion: 1,
      reason: '追加遗漏任务',
      changes: [{ type: 'add_task', item: planItem({ key: 'extra', title: '补充任务' }) }]
    }
    const snapshot = () => ({
      plan: getPlanConfirmation(store, planId),
      tasks: store.listTasks(projectId).map((task) => [task.id, task.title, task.status])
    })
    return { store, projectId, planId, patch, snapshot }
  }

  function envelopeFor(projectId: string, planId: string, patch: PlanPatch, actionId: string): ManagerActionEnvelope {
    return managerActionEnvelope(
      projectId,
      { kind: 'propose_plan_patch', payload: patch },
      { actionId, targetRef: planId, expectedVersion: 1 }
    )
  }

  it('Manager 关闭 / 自动调整关闭 / 额度耗尽 / 旧版本确认：普通流程仍运行，越权改动零提交并说明原因', async () => {
    const { store, projectId, planId, patch, snapshot } = patchFixture()
    try {
      // 1) Manager 关闭
      const disabledTool = createManagerActionTool({
        store,
        projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 2 },
        liveAuthorization: () => ({
          policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 2 },
          paused: false,
          enabled: false,
          revision: 1
        })
      })
      const before = snapshot()
      const disabled = await disabledTool.execute(envelopeFor(projectId, planId, patch, 'b-disabled'))
      expect(disabled.status).not.toBe('applied')
      expect(disabled.reason).toContain('Manager 已关闭')
      expect(snapshot()).toEqual(before)

      // 2) 自动重排关闭
      const offPolicy: ManagerPolicy = { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: false }
      const offTool = createManagerActionTool({
        store,
        projectId,
        policy: offPolicy,
        liveAuthorization: () => ({ policy: offPolicy, paused: false, enabled: true, revision: 1 })
      })
      const off = await offTool.execute(envelopeFor(projectId, planId, patch, 'b-off'))
      expect(off.status).not.toBe('applied')
      expect(off.reason).toContain('autoReprioritizePendingTasks 关闭')
      expect(snapshot()).toEqual(before)

      // 3) 额度耗尽（maxAdditionalTasks=0）
      const zeroPolicy: ManagerPolicy = {
        ...DEFAULT_MANAGER_POLICY,
        autoReprioritizePendingTasks: true,
        maxAdditionalTasks: 0
      }
      const zeroTool = createManagerActionTool({
        store,
        projectId,
        policy: zeroPolicy,
        liveAuthorization: () => ({ policy: zeroPolicy, paused: false, enabled: true, revision: 1 })
      })
      const zero = await zeroTool.execute(envelopeFor(projectId, planId, patch, 'b-zero'))
      expect(zero.status).not.toBe('applied')
      expect(zero.reason ?? '').toMatch(/上限|人工确认/)
      expect(snapshot()).toEqual(before)

      // 4) 旧版本确认（授权已更新）
      const livePolicy: ManagerPolicy = {
        ...DEFAULT_MANAGER_POLICY,
        autoReprioritizePendingTasks: true,
        maxAdditionalTasks: 2
      }
      const staleTool = createManagerActionTool({
        store,
        projectId,
        policy: livePolicy,
        authorizationRevision: 1,
        liveAuthorization: () => ({ policy: livePolicy, paused: false, enabled: true, revision: 2 })
      })
      const stale = await staleTool.execute(envelopeFor(projectId, planId, patch, 'b-stale'))
      expect(stale.status).toBe('rejected')
      expect(stale.reason).toContain('授权已更新')
      expect(snapshot()).toEqual(before)

      // Manager 关闭不影响普通 Project Loop：直接完成仍推进下游
      const upstream = agentTask(store, projectId, '关闭 Manager 后的普通上游')
      const downstream = agentTask(store, projectId, '普通下游', { dependsOnTaskIds: [upstream.id] })
      store.updateTaskStatus(upstream.id, 'done', '直接完成')
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        runTask: async ({ store: s, taskId }) => {
          const task = s.updateTaskStatus(taskId, 'done', '普通流程完成')
          return { task, run: fakeRun(s, task) }
        }
      })
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({ accepted: true })
      await waitFor(() => store.getTask(downstream.id)?.status === 'done')
    } finally {
      store.close()
    }
  })
})

describe('D5-B04 同一阻塞状态去重与重启再评估', () => {
  it('相同状态反复定时检查与重启不重复调用模型；状态变化后产生新的有效决策', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store, 'D5-B04 去重')
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      allowFreeManagerRuntime(store, projectId, 'cli_codex')
      const { kr } = createObjectiveWithKr(store, projectId)
      updateManagerSettings(store, projectId, { enabled: true })
      const prompts: string[] = []
      const done: ManagerTurn = { reply: '当前没有可执行任务，先观察。', actions: [] }
      const cli = cliTurns([done], prompts)
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cli
      })

      await bot.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('"type":"project_idle"')
      expect(prompts[0]).toContain('验证持续规划目标')

      // 同一状态再定时检查：不产生新事件、不再调用模型
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)
      expect(getManagerEvent(store, prompts[0]!.match(/"eventId":"([^"]+)"/)?.[1] ?? '')).not.toBeNull()

      // 模拟重启：同一持久化状态重新评估，仍然不重复调用模型
      const restarted = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cli
      })
      await restarted.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)

      // 状态变化（KR 证据更新）后允许再评估
      store.createKrEvaluation({
        keyResultId: kr.id,
        objectiveId: kr.objectiveId,
        projectId,
        kind: 'weekly',
        actual: 1,
        score: 0.4,
        evidence: { recomputable: true, inputs: {}, note: '新增证据' }
      })
      await restarted.processManagerEventsForAllProjects()
      // 新状态事件已入队；窗口频控下用人工触发路径立即处理新事件
      const afterChange = store.db
        .prepare("SELECT COUNT(*) AS count FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
        .get(projectId) as { count: number }
      expect(afterChange.count).toBe(2)
      await restarted.processManagerEvents(projectId, { force: true })
      expect(prompts).toHaveLength(2)
    } finally {
      store.close()
    }
  })
})

describe('D5-B05 目标未达成时的遗漏评估与不误报', () => {
  it('目标未被 KR 证据证明达成且无任务时产生 project_idle；KR 达到证据后不产生', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store, 'D5-B05 遗漏')
      updateManagerSettings(store, projectId, { enabled: true })
      const { objective, kr } = createObjectiveWithKr(store, projectId)
      expect(emitProjectIdleEventIfNeeded(store, projectId)).toBe(true)
      expect(emitProjectIdleEventIfNeeded(store, projectId)).toBe(false)
      const events = store.db
        .prepare("SELECT payload_json FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
        .all(projectId) as Array<{ payload_json: string }>
      expect(events).toHaveLength(1)
      const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>
      expect(payload).toMatchObject({
        objectiveId: objective.id,
        objectiveTitle: '验证持续规划目标',
        openTaskCount: 0,
        missingKrDataCount: 1
      })
      expect(store.getActiveObjective(projectId)?.id).toBe(objective.id)

      // KR 证据达到阈值：目标由证据判定，不产生遗漏事件
      const achieved = new AdeStore(':memory:')
      try {
        const achievedProject = makeProject(achieved, 'D5-B05 已达成')
        updateManagerSettings(achieved, achievedProject, { enabled: true })
        const { kr: achievedKr } = createObjectiveWithKr(achieved, achievedProject)
        achieved.createKrEvaluation({
          keyResultId: achievedKr.id,
          objectiveId: achievedKr.objectiveId,
          projectId: achievedProject,
          kind: 'weekly',
          actual: 3,
          score: 1,
          evidence: { recomputable: true, inputs: {}, note: '已达成' }
        })
        expect(emitProjectIdleEventIfNeeded(achieved, achievedProject)).toBe(false)
      } finally {
        achieved.close()
      }
    } finally {
      store.close()
    }
  })

  it('等待人工、付费未知、后台运行、暂停与可运行待办均不重复催办，也不虚报目标完成', () => {
    const setup = () => {
      const store = new AdeStore(':memory:')
      const projectId = makeProject(store, 'D5-B05 等待')
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy', projectId })
      updateManagerSettings(store, projectId, { enabled: true })
      createObjectiveWithKr(store, projectId)
      return { store, projectId }
    }

    const review = setup()
    try {
      const task = agentTask(review.store, review.projectId, '人工验收中')
      review.store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot' })
      expect(emitProjectIdleEventIfNeeded(review.store, review.projectId)).toBe(false)
    } finally {
      review.store.close()
    }

    const ready = setup()
    try {
      const task = agentTask(ready.store, ready.projectId, '等待人工确认的待办')
      // 待办仍未执行：即便当前环境缺 Runtime / 等待人工，也不当成“无任务”重复催办
      expect(emitProjectIdleEventIfNeeded(ready.store, ready.projectId)).toBe(false)
      expect(ready.store.getTask(task.id)?.status).toBe('todo')
    } finally {
      ready.store.close()
    }

    const paidUnknown = setup()
    try {
      recordActualCost(paidUnknown.store, {
        projectId: paidUnknown.projectId,
        provider: '供应商',
        category: 'production',
        amount: null,
        currency: undefined,
        source: 'manual',
        evidenceRef: 'unknown-cost',
        reason: '账单未出',
        occurredAt: new Date().toISOString()
      })
      expect(emitProjectIdleEventIfNeeded(paidUnknown.store, paidUnknown.projectId)).toBe(false)
    } finally {
      paidUnknown.store.close()
    }

    const background = setup()
    try {
      const done = agentTask(background.store, background.projectId, '后台运行任务')
      background.store.updateTaskStatus(done.id, 'done', '完成')
      background.store.createAgentRun({
        taskId: done.id,
        projectId: background.projectId,
        agentRole: done.agentRole,
        status: 'running'
      })
      expect(emitProjectIdleEventIfNeeded(background.store, background.projectId)).toBe(false)
    } finally {
      background.store.close()
    }

    const paused = setup()
    try {
      paused.store.setBotPaused(paused.projectId, true)
      expect(emitProjectIdleEventIfNeeded(paused.store, paused.projectId)).toBe(false)
    } finally {
      paused.store.close()
    }

    const dependencyGap = setup()
    try {
      const upstream = agentTask(dependencyGap.store, dependencyGap.projectId, '上游取消')
      agentTask(dependencyGap.store, dependencyGap.projectId, '等待缺口的下游', {
        dependsOnTaskIds: [upstream.id]
      })
      setTaskStatusDirect(dependencyGap.store, upstream.id, 'cancelled')
      expect(emitProjectIdleEventIfNeeded(dependencyGap.store, dependencyGap.projectId)).toBe(true)
    } finally {
      dependencyGap.store.close()
    }
  })

  it('Manager 收到 project_idle 后可以提出遗漏任务，宿主持久化且目标保持未完成', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = makeProject(store, 'D5-B05 补单')
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      allowFreeManagerRuntime(store, projectId, 'cli_codex', 'cli_agy')
      const base = agentTask(store, projectId, '已完成的基线任务')
      store.updateTaskStatus(base.id, 'done', '基线完成')
      const { objective } = createObjectiveWithKr(store, projectId)
      const planId = 'd5-b05-plan'
      savePlanConfirmation(store, planId, projectId, [base.id])
      savePlanTaskKeys(store, planId, [{ taskKey: 'base', taskId: base.id }])
      updateManagerSettings(store, projectId, {
        enabled: true,
        policy: { autoReprioritizePendingTasks: true, maxAdditionalTasks: 2 }
      })

      const proposal: ManagerTurn = {
        reply: '目标未达成且没有待办任务，补充一张遗漏任务卡。',
        actions: [{
          actionId: 'idle-add-task',
          targetRef: planId,
          expectedVersion: 1,
          reason: '目标缺少必要的交付任务',
          action: {
            kind: 'propose_plan_patch',
            payload: {
              planId,
              expectedVersion: 1,
              reason: '目标未达成且没有可执行任务',
              changes: [{
                type: 'add_task',
                item: planItem({ key: 'missing-delivery', title: '补充遗漏交付' })
              }]
            }
          }
        }]
      }
      const prompts: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([proposal, { reply: '已补充。', actions: [] }], prompts)
      })

      await bot.processManagerEventsForAllProjects()
      expect(prompts[0]).toContain('"type":"project_idle"')
      expect(prompts[0]).toContain('missingKrDataCount')
      const tasks = store.listTasks(projectId)
      expect(tasks.some((task) => task.title === '补充遗漏交付')).toBe(true)
      expect(getPlanConfirmation(store, planId)?.version).toBe(2)
      expect(store.getActiveObjective(projectId)?.id).toBe(objective.id)
    } finally {
      store.close()
    }
  })
})
