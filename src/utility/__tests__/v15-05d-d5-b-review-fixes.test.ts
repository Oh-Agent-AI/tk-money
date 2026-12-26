/**
 * D5-B 联合复审修复回归（B-R01～B-R08）。
 *
 * - B-R01/B-R02：项目暂停后，后台 Workflow 成功/失败停靠只回写结果，不启动第二个 Workflow。
 * - B-R03/B-R04/B-R05：停止过程中提前恢复的意图保留，确认停止后只重新调度一次；
 *   再次暂停撤销待恢复；停止结果未核实时不重复派工，核实后恢复可以继续。
 * - B-R06/B-R07/B-R08：待人工审批或待确认计划期间不触发 project_idle；审批完成后目标未达成可重新评估。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRunStatus, Task, TaskExecution } from '../../shared/contracts'
import { parseProposedExecution } from '../../shared/execution'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import type { ManagerTurn } from '../../shared/manager-contracts'
import type { runStructuredCli } from '../runtime/cli-runner'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { createBotRuntime } from '../bot/runtime'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { createUtilityRuntime } from '../index'
import { IPC_CHANNELS } from '../../shared/ipc'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { createApproval, resolveApproval } from '../db/approvals'
import { emitProjectIdleEventIfNeeded } from '../bot/project-idle'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { setProductionBudget } from '../db/actual-costs'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { clearAgentRunStopBlock, setAgentRunStopBlock } from '../db/agent-runs'
import { reconcileStopBlockedTask } from '../db/worker-collaboration-wiring'
import { listWorkflowRuns, workflowRunBatchStatus } from '../db/workflow-runs'
import { WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { workflowAuthorityFor } from '../executor/workflow-start'
import { builtinKitCatalog } from '../kits'
import { compileKit } from '../workflow/compile'
import { confirmPlan, planRun } from '../workflow/confirmation'
import { disposeProjectWorkflowHost, getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-d5-b-review-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeProject(store: AdeStore, name = 'D5-B 复审项目'): string {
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
  extra: { execution?: TaskExecution; priority?: Task['priority'] } = {}
): Task {
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy', projectId })
  const parsed = parseProposedExecution(
    {
      mode: 'agent',
      executorId: 'generic_agent',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }]
    },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title,
    priority: extra.priority ?? 'P1',
    execution: extra.execution ?? parsed.execution
  })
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
    title: '验证等待人工与缺口评估',
    cycleStart: '2026-12-01',
    cycleEnd: '2026-12-30',
    source: 'ceo'
  })
  const kr = store.createKeyResult({
    objectiveId: objective.id,
    projectId,
    title: '完成发布',
    metric: { kind: 'publish_count' },
    direction: 'higher',
    baseline: 0,
    target: 1,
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

function findResumeCard(store: AdeStore, projectId: string) {
  const messages = store
    .listBotMessages(projectId)
    .filter((message) => message.actedAt === null)
  for (const message of [...messages].reverse()) {
    const action = message.actions.find((item) => item.type === 'resume')
    if (action) return { message, action }
  }
  return null
}

// ==================== Workflow 停靠回归夹具 ====================

type Reply = (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>

function isExtractPrompt(text: string): boolean {
  return text.includes('提取事实')
}

function stepReply(text: string): AgentPromptResult {
  const body = isExtractPrompt(text)
    ? { facts: '样本组共 20 人（材料 A 第 1 页）' }
    : { report: '简报：「样本组共 20 人」，出处见材料 A 第 1 页。' }
  return { stopReason: 'end_turn', text: JSON.stringify(body) }
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: Reply
  ) {}

  get sessionId(): string {
    return `d5b-${FakeDriver.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  static sequence = 0

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    return await this.reply(text, options)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function workflowExecution(): TaskExecution {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: '材料 A 第 1 页：样本组共 20 人。' } },
      selectionReason: '复测暂停后的后台 Workflow 停靠'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function setupWorkflow(reply: Reply, options: { paid?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ade-d5-b-wf-'))
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, reply)
      drivers.push(driver)
      return driver
    }
  })
  const projectId = makeProject(store, 'D5-B 暂停后 Workflow 停靠')
  const deps: WorkflowHostDeps = {
    registry: new ExecutorRegistry(),
    sessions: service,
    dataDir: dir,
    authorityFor: (pid) => workflowAuthorityFor(store, pid)
  }
  if (options.paid) {
    setProductionBudget(store, { projectId, dailyUsd: 50, monthlyUsd: 500 })
  }
  confirmCostAuthorization(
    store,
    options.paid
      ? {
          projectId,
          billingMode: 'pay_as_you_go',
          allowedRuntimeIds: ['cli_codex'],
          extraSpendCapUsd: 10,
          perCallCapUsd: 1,
          perCallCapEvidenceRef: '测试单次上限依据'
        }
      : {
          projectId,
          billingMode: 'free',
          allowedRuntimeIds: ['cli_codex'],
          extraSpendCapUsd: 0
        }
  )
  const fingerprint = service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('cli_codex 不是会话驱动')
  recordRuntimeAdapterObservation(store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt: new Date().toISOString(),
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
  const workflowTask = (title: string) =>
    store.createTask({
      projectId,
      title,
      taskType: 'general',
      agentRole: 'research',
      execution: workflowExecution()
    })
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => [],
    workflowHostDeps: deps
  })
  return {
    store,
    projectId,
    drivers,
    deps,
    bot,
    workflowTask,
    dispose: () => {
      disposeProjectWorkflowHost(store)
      service.closeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  }
}

function restoreStartEnv(previous: string | undefined): void {
  if (previous === undefined) delete process.env[WORKFLOW_KIT_START_ENV]
  else process.env[WORKFLOW_KIT_START_ENV] = previous
}

// ==================== 运行时停止/恢复夹具 ====================

function setupStoppingScenario(options: { keepStopBlock?: boolean } = {}) {
  const store = new AdeStore(':memory:')
  const projectId = makeProject(store, 'D5-B 停止与恢复')
  // 蜂群调度 V0.2（包 B §5.9）：这个场景钉的是暂停/恢复/停止阻断的状态机，断言只在逐个执行下成立
  updateManagerSettings(store, projectId, { policy: { maxConcurrentTaskRuns: 1 } })
  const first = agentTask(store, projectId, '正在执行的任务', { priority: 'P0' })
  const second = agentTask(store, projectId, '就绪的后续任务', { priority: 'P1' })
  let releaseFirst!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let firstRunId: string | null = null
  const calls: string[] = []
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => [],
    runTask: async ({ store: s, taskId }) => {
      calls.push(taskId)
      if (taskId === first.id) {
        const run = s.createAgentRun({
          taskId: first.id,
          projectId,
          agentRole: first.agentRole,
          status: 'running'
        })
        firstRunId = run.id
        await gate
        if (!options.keepStopBlock) clearAgentRunStopBlock(s, run.id)
        const finishedRun = s.updateAgentRun(run.id, {
          status: options.keepStopBlock ? 'failed' : 'cancelled',
          summary: options.keepStopBlock ? '停止未确认' : '执行已被用户取消',
          errorMessage: options.keepStopBlock ? '停止未确认（模拟）' : null,
          finishedAt: new Date().toISOString()
        })
        const stoppedTask = setTaskStatusDirect(
          s,
          first.id,
          options.keepStopBlock ? 'failed' : 'needs_you',
          options.keepStopBlock ? '停止未确认（模拟）' : '测试停止完成'
        )
        return { task: stoppedTask, run: finishedRun }
      }
      const task = s.updateTaskStatus(taskId, 'done', '完成')
      return { task, run: fakeRun(s, task) }
    }
  })
  return { store, projectId, first, second, gate, releaseFirst: () => releaseFirst(), calls, bot, getFirstRunId: () => firstRunId }
}

describe('D5-B 复审修复：暂停后后台 Workflow 停靠（B-R01 / B-R02）', () => {
  let previousStart: string | undefined

  beforeEach(() => {
    previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    restoreStartEnv(previousStart)
  })

  it('B-R01 / B-R09 项目暂停后后台 Workflow 停在步骤边界：不再发起下一次 Agent 调用或启动第二个任务', async () => {
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let gated = false
    const fx = setupWorkflow(async (text) => {
      if (isExtractPrompt(text) && !gated) {
        gated = true
        await promptGate
      }
      return stepReply(text)
    })
    try {
      const firstTask = fx.workflowTask('暂停前工作流')
      const secondTask = fx.workflowTask('暂停后不应启动的工作流')
      const started = await fx.bot.startWorkflowTask(firstTask.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      const runA = started.runId
      await waitFor(() => fx.drivers.some((driver) => driver.promptCalls.length > 0))

      await fx.bot.pause(fx.projectId)
      releasePrompt()
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      await host.coordinator.waitUntilQuiescent(runA)
      await new Promise((resolve) => setTimeout(resolve, 60))

      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(1)
      expect(workflowRunBatchStatus(fx.store, runA)).not.toBe('failed')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(fx.store.getTask(secondTask.id)?.status).toBe('todo')
      expect(fx.store.getBotState(fx.projectId)?.paused).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('B-R02 项目暂停后后台 Workflow 失败停靠：仅回写失败状态，不重新派工', async () => {
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let startedPrompt = false
    const fx = setupWorkflow(async () => {
      startedPrompt = true
      await promptGate
      throw new Error('模拟工作流执行失败')
    })
    try {
      const firstTask = fx.workflowTask('会失败的工作流')
      const secondTask = fx.workflowTask('失败后不应启动的工作流')
      const started = await fx.bot.startWorkflowTask(firstTask.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      await waitFor(() => startedPrompt)
      await fx.bot.pause(fx.projectId)
      releasePrompt()

      await waitFor(() => {
        const status = fx.store.getTask(firstTask.id)?.status
        return status === 'failed' || status === 'needs_you'
      })
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(fx.store.getTask(secondTask.id)?.status).toBe('todo')
      expect(fx.store.getBotState(fx.projectId)?.paused).toBe(true)
    } finally {
      fx.dispose()
    }
  })
})

describe('D5-B 复审修复：停止过程中的恢复状态机（B-R03 / B-R04 / B-R05）', () => {
  it('B-R03 任务停止过程中立即恢复：停止确认后重新调度一次', async () => {
    const fx = setupStoppingScenario()
    try {
      expect(fx.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({ accepted: true, alreadyRunning: false })
      await waitFor(() => fx.calls.includes(fx.first.id) && fx.getFirstRunId() !== null)
      await fx.bot.pause(fx.projectId)
      const resume = findResumeCard(fx.store, fx.projectId)
      expect(resume).not.toBeNull()
      await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)
      expect(fx.store.getBotState(fx.projectId)?.paused).toBe(false)

      fx.releaseFirst()
      await waitFor(() => fx.store.getTask(fx.second.id)?.status === 'done')
      await waitFor(() => fx.bot.status(fx.projectId).state !== 'running')
      expect(fx.calls).toEqual([fx.first.id, fx.second.id])
      expect(fx.calls.filter((id) => id === fx.second.id)).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      fx.store.close()
    }
  })

  it('B-R04 暂停、恢复、再次暂停：最终保持暂停且不派工', async () => {
    const fx = setupStoppingScenario()
    try {
      expect(fx.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({ accepted: true })
      await waitFor(() => fx.calls.includes(fx.first.id) && fx.getFirstRunId() !== null)
      await fx.bot.pause(fx.projectId)
      const resume = findResumeCard(fx.store, fx.projectId)
      await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)
      await fx.bot.pause(fx.projectId)

      fx.releaseFirst()
      await waitFor(() => fx.bot.status(fx.projectId).state === 'paused')
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(fx.calls).toEqual([fx.first.id])
      expect(fx.store.getTask(fx.second.id)?.status).toBe('todo')
      expect(fx.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({
        accepted: false,
        blockedReason: expect.stringContaining('项目已暂停')
      })
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      fx.store.close()
    }
  })

  it('B-R05 停止结果未核实：请求恢复不重复派工；核实解除阻断后恢复可以继续', async () => {
    const fx = setupStoppingScenario({ keepStopBlock: true })
    try {
      expect(fx.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({ accepted: true })
      await waitFor(() => fx.calls.includes(fx.first.id) && fx.getFirstRunId() !== null)
      await fx.bot.pause(fx.projectId)
      const resume = findResumeCard(fx.store, fx.projectId)
      await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)

      fx.releaseFirst()
      await waitFor(() => fx.store.getTask(fx.first.id)?.status === 'failed')
      await waitFor(() => fx.bot.status(fx.projectId).state !== 'running')
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(fx.calls).toEqual([fx.first.id])
      expect(fx.store.getTask(fx.second.id)?.status).toBe('todo')
      const blockedMessage = fx.store
        .listBotMessages(fx.projectId)
        .filter((message) => message.actedAt === null)
        .find((message) => message.text.includes('未核实的停止结果'))
      expect(blockedMessage).toBeTruthy()
      expect(blockedMessage!.actions.some((action) => action.type === 'resume')).toBe(true)

      // 核实停止并解除阻断后，再点一次恢复可以继续推进
      reconcileStopBlockedTask(fx.store, {
        taskId: fx.first.id,
        actor: 'user',
        reason: '人工确认执行已停止'
      })
      const resumeAgain = findResumeCard(fx.store, fx.projectId)
      expect(resumeAgain).not.toBeNull()
      await fx.bot.act(fx.projectId, resumeAgain!.message.id, resumeAgain!.action.id)
      await waitFor(() => fx.store.getTask(fx.second.id)?.status === 'done')
      expect(fx.calls).toEqual([fx.first.id, fx.second.id])
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      fx.store.close()
    }
  })
})

describe('D5-B 复审修复：等待人工期间抑制 project_idle（B-R06 / B-R07 / B-R08）', () => {
  function setupIdleProject(name: string) {
    const store = new AdeStore(':memory:')
    const projectId = makeProject(store, name)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    createObjectiveWithKr(store, projectId)
    updateManagerSettings(store, projectId, { enabled: true })
    return { store, projectId }
  }

  const doneTurn: ManagerTurn = { reply: '没有新的可执行事项，先等待人工决定。', actions: [] }

  it('B-R06 / B-R08 存在待预算审批时不触发 idle；审批完成后目标未达成允许重新评估', async () => {
    const { store, projectId } = setupIdleProject('D5-B 待预算审批')
    try {
      const approval = createApproval(store, {
        projectId,
        kind: 'budget_override',
        title: '预算熔断恢复审批',
        detail: '本月预算已到上限，需要 CEO 决定是否继续支出'
      })
      const prompts: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })

      await bot.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      const before = store.db
        .prepare("SELECT COUNT(*) AS count FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
        .get(projectId) as { count: number }
      expect(before.count).toBe(0)

      // 审批完成后仍未达成目标：允许重新评估项目缺口
      resolveApproval(store, approval.id, 'approved', '同意继续')
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('"type":"project_idle"')
      const after = store.db
        .prepare("SELECT COUNT(*) AS count FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
        .get(projectId) as { count: number }
      expect(after.count).toBe(1)
      expect(store.getActiveObjective(projectId)).not.toBeNull()
    } finally {
      store.close()
    }
  })

  it('B-R07 存在待确认计划时应用启动检查：不重复规划或触发 idle', async () => {
    const { store, projectId } = setupIdleProject('D5-B 待确认计划')
    try {
      store.setBotPendingPlanToken(projectId, 'plan_preview_pending_restart')
      const prompts: string[] = []
      const first = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await first.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])

      // 模拟应用重启：同一持久化待确认状态不重复规划
      const restarted = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await restarted.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      const count = store.db
        .prepare("SELECT COUNT(*) AS count FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
        .get(projectId) as { count: number }
      expect(count.count).toBe(0)
      expect(store.getBotState(projectId)?.pendingPlanToken).toBe('plan_preview_pending_restart')
    } finally {
      store.close()
    }
  })
})


describe('D5-B 第三轮复审修复：Workflow 暂停步进恢复（B-R09 / B-R10 / B-R11）', () => {
  let previousStart: string | undefined

  beforeEach(() => {
    previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    restoreStartEnv(previousStart)
  })

  it('B-R10 下一步骤为付费 Agent 调用时暂停：零新增付费调用与派工', async () => {
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let gated = false
    const fx = setupWorkflow(async (text) => {
      if (isExtractPrompt(text) && !gated) {
        gated = true
        await promptGate
      }
      return stepReply(text)
    }, { paid: true })
    try {
      const task = fx.workflowTask('付费多步骤工作流')
      const started = await fx.bot.startWorkflowTask(task.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      const runId = started.runId
      await waitFor(() => fx.drivers.some((driver) => driver.promptCalls.length > 0))

      const reservationsBefore = fx.store.db
        .prepare('SELECT COUNT(*) AS count FROM production_cost_reservations WHERE project_id = ?')
        .get(fx.projectId) as { count: number }
      const delegationRunsBefore = fx.store.db
        .prepare("SELECT COUNT(*) AS count FROM agent_runs WHERE project_id = ? AND triggered_by = 'workflow_delegation'")
        .get(fx.projectId) as { count: number }

      await fx.bot.pause(fx.projectId)
      releasePrompt()
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      await host.coordinator.waitUntilQuiescent(runId)
      await new Promise((resolve) => setTimeout(resolve, 60))

      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(1)
      const reservationsAfter = fx.store.db
        .prepare('SELECT COUNT(*) AS count FROM production_cost_reservations WHERE project_id = ?')
        .get(fx.projectId) as { count: number }
      const delegationRunsAfter = fx.store.db
        .prepare("SELECT COUNT(*) AS count FROM agent_runs WHERE project_id = ? AND triggered_by = 'workflow_delegation'")
        .get(fx.projectId) as { count: number }
      expect(reservationsAfter.count).toBe(reservationsBefore.count)
      expect(delegationRunsAfter.count).toBe(delegationRunsBefore.count)
    } finally {
      fx.dispose()
    }
  })

  it('B-R11 暂停后恢复多步骤 Workflow：已成功步骤不重放，从下一步继续', async () => {
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let gated = false
    const fx = setupWorkflow(async (text) => {
      if (isExtractPrompt(text) && !gated) {
        gated = true
        await promptGate
      }
      return stepReply(text)
    })
    try {
      const task = fx.workflowTask('可恢复的多步骤工作流')
      const started = await fx.bot.startWorkflowTask(task.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      const runId = started.runId
      await waitFor(() => fx.drivers.some((driver) => driver.promptCalls.length > 0))
      await fx.bot.pause(fx.projectId)
      releasePrompt()
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      await host.coordinator.waitUntilQuiescent(runId)
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(1)

      const resume = findResumeCard(fx.store, fx.projectId)
      expect(resume).not.toBeNull()
      await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)
      await waitFor(() => workflowRunBatchStatus(fx.store, runId) === 'succeeded')
      await waitFor(() => fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0) === 2)

      const prompts = fx.drivers.flatMap((driver) => driver.promptCalls)
      expect(prompts.filter((call) => isExtractPrompt(call.text))).toHaveLength(1)
      expect(prompts.filter((call) => !isExtractPrompt(call.text))).toHaveLength(1)
      expect(listWorkflowRuns(fx.store, { taskId: task.id })).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })
})

describe('D5-B 第三轮复审修复：停止阻断跨 Runtime 持久化（B-R12 / B-R13）', () => {
  function restartedBot(store: AdeStore, projectId: string) {
    const calls: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      runTask: async ({ store: s, taskId }) => {
        calls.push(taskId)
        const task = s.updateTaskStatus(taskId, 'done', '重启后完成')
        return { task, run: fakeRun(s, task) }
      }
    })
    return { bot, calls, projectId }
  }

  async function enterUnknownStop() {
    const fx = setupStoppingScenario({ keepStopBlock: true })
    expect(fx.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({ accepted: true })
    await waitFor(() => fx.calls.includes(fx.first.id) && fx.getFirstRunId() !== null)
    await fx.bot.pause(fx.projectId)
    const resume = findResumeCard(fx.store, fx.projectId)
    await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)
    fx.releaseFirst()
    await waitFor(() => fx.store.getTask(fx.first.id)?.status === 'failed')
    await waitFor(() => fx.bot.status(fx.projectId).state !== 'running')
    await new Promise((resolve) => setTimeout(resolve, 30))
    return fx
  }

  it('B-R12 停止未核实后重建 Runtime：请求重新调度仍被持久化阻断拦住', async () => {
    const fx = await enterUnknownStop()
    try {
      const restarted = restartedBot(fx.store, fx.projectId)
      const receipt = restarted.bot.requestWorkflowScheduling(fx.projectId)
      expect(receipt).toMatchObject({ accepted: false, alreadyRunning: false })
      expect(receipt.blockedReason).toContain('未核实的停止结果')
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(fx.store.getTask(fx.second.id)?.status).toBe('todo')
      expect(restarted.calls).toEqual([])
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      fx.store.close()
    }
  })

  it('B-R13 重建 Runtime 后完成人工对账：正常恢复且只派工一次', async () => {
    const fx = await enterUnknownStop()
    try {
      const restarted = restartedBot(fx.store, fx.projectId)
      expect(restarted.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({ accepted: false })
      reconcileStopBlockedTask(fx.store, {
        taskId: fx.first.id,
        actor: 'user',
        reason: '人工确认执行已停止'
      })
      expect(restarted.bot.requestWorkflowScheduling(fx.projectId)).toMatchObject({
        accepted: true,
        alreadyRunning: false,
        blockedReason: null
      })
      await waitFor(() => fx.store.getTask(fx.second.id)?.status === 'done')
      expect(restarted.calls.filter((id) => id === fx.second.id)).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      fx.store.close()
    }
  })
})

describe('D5-B 第三轮复审修复：project_idle 消费前复核（B-R14 / B-R15 / B-R16）', () => {
  const doneTurn: ManagerTurn = { reply: '没有新的可执行事项，先等待人工决定。', actions: [] }

  function setupIdleProject(name: string) {
    const store = new AdeStore(':memory:')
    const projectId = makeProject(store, name)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    createObjectiveWithKr(store, projectId)
    updateManagerSettings(store, projectId, { enabled: true })
    return { store, projectId }
  }

  function idleEventCount(store: AdeStore, projectId: string): number {
    const row = store.db
      .prepare("SELECT COUNT(*) AS count FROM manager_events WHERE project_id = ? AND type = 'project_idle'")
      .get(projectId) as { count: number }
    return row.count
  }

  it('B-R14 idle 入队后新增预算审批：消费前复核丢弃旧事件，零 Manager 调用', async () => {
    const { store, projectId } = setupIdleProject('D5-B 入队后审批')
    try {
      expect(emitProjectIdleEventIfNeeded(store, projectId)).toBe(true)
      expect(idleEventCount(store, projectId)).toBe(1)
      createApproval(store, {
        projectId,
        kind: 'budget_override',
        title: '预算熔断恢复审批',
        detail: '排队后新增，等待 CEO 决定'
      })
      const prompts: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      expect(idleEventCount(store, projectId)).toBe(0)
      expect(store.listAuditLogs(projectId, 50).some((log) => log.action === 'manager.event_discarded')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('B-R15 idle 入队后新增就绪任务或目标已达成：旧事件失效，零 Manager 调用', async () => {
    const ready = setupIdleProject('D5-B 入队后就绪任务')
    try {
      expect(emitProjectIdleEventIfNeeded(ready.store, ready.projectId)).toBe(true)
      agentTask(ready.store, ready.projectId, '排队后新增的待办')
      const prompts: string[] = []
      const bot = createBotRuntime({
        store: ready.store,
        guardrails: new GuardrailEngine(ready.store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      expect(idleEventCount(ready.store, ready.projectId)).toBe(0)
    } finally {
      ready.store.close()
    }

    const achieved = setupIdleProject('D5-B 入队后目标达成')
    try {
      expect(emitProjectIdleEventIfNeeded(achieved.store, achieved.projectId)).toBe(true)
      const objective = achieved.store.getActiveObjective(achieved.projectId)!
      const kr = achieved.store.listKeyResults(objective.id)[0]!
      achieved.store.createKrEvaluation({
        keyResultId: kr.id,
        objectiveId: objective.id,
        projectId: achieved.projectId,
        kind: 'weekly',
        actual: 1,
        score: 1,
        evidence: { recomputable: true, inputs: {}, note: '已达成' }
      })
      const prompts: string[] = []
      const bot = createBotRuntime({
        store: achieved.store,
        guardrails: new GuardrailEngine(achieved.store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      expect(idleEventCount(achieved.store, achieved.projectId)).toBe(0)
    } finally {
      achieved.store.close()
    }
  })

  it('B-R16 idle 被审批抑制后解除审批：允许重新评估且只调用一次', async () => {
    const { store, projectId } = setupIdleProject('D5-B 审批解除再评估')
    try {
      expect(emitProjectIdleEventIfNeeded(store, projectId)).toBe(true)
      const approval = createApproval(store, {
        projectId,
        kind: 'budget_override',
        title: '预算审批',
        detail: '等待 CEO 决定'
      })
      const prompts: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliTurns([doneTurn], prompts)
      })
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toEqual([])
      expect(idleEventCount(store, projectId)).toBe(0)

      resolveApproval(store, approval.id, 'approved', '同意继续')
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('"type":"project_idle"')
      expect(idleEventCount(store, projectId)).toBe(1)

      // 同一稳定状态不重复调用
      await bot.processManagerEventsForAllProjects()
      expect(prompts).toHaveLength(1)
      expect(idleEventCount(store, projectId)).toBe(1)
    } finally {
      store.close()
    }
  })
})


describe('D5-B 第四轮复审修复：暂停后取消（B-R17 / B-R18 / B-R19）', () => {
  let previousStart: string | undefined

  beforeEach(() => {
    previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    restoreStartEnv(previousStart)
  })

  it('B-R17 / B-R18 步骤边界暂停后取消：进入 cancelled，恢复项目也不重新派工', async () => {
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let gated = false
    const fx = setupWorkflow(async (text) => {
      if (isExtractPrompt(text) && !gated) {
        gated = true
        await promptGate
      }
      return stepReply(text)
    })
    try {
      const task = fx.workflowTask('暂停后取消的工作流')
      const started = await fx.bot.startWorkflowTask(task.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      const runId = started.runId
      await waitFor(() => fx.drivers.some((driver) => driver.promptCalls.length > 0))
      await fx.bot.pause(fx.projectId)
      releasePrompt()
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      await host.coordinator.waitUntilQuiescent(runId)
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(1)

      const cancelled = host.coordinator.cancelRun(runId)
      expect(cancelled.batchStatus).toBe('cancelled')
      expect(cancelled.items.map((item) => item.state)).toEqual(['cancelled'])
      expect(workflowRunBatchStatus(fx.store, runId)).toBe('cancelled')

      const resume = findResumeCard(fx.store, fx.projectId)
      expect(resume).not.toBeNull()
      await fx.bot.act(fx.projectId, resume!.message.id, resume!.action.id)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(workflowRunBatchStatus(fx.store, runId)).toBe('cancelled')
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(1)
      expect(listWorkflowRuns(fx.store, { taskId: task.id })).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('B-R19 多条目部分暂停、部分在途时取消：暂停项直接结束，在途项停止后进入 cancelled', async () => {
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    const fx = setupWorkflow(async (text) => {
      if (isExtractPrompt(text) && text.includes('材料 A')) await gateA
      if (isExtractPrompt(text) && text.includes('材料 B')) await gateB
      return stepReply(text)
    })
    try {
      const task = fx.workflowTask('多条目取消工作流')
      const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
      if (lookup.status !== 'ok') throw new Error('research-report 不可用')
      const kit = lookup.kit
      const items = [
        { itemId: 'A', input: { source: '材料 A：样本组共 20 人。' } },
        { itemId: 'B', input: { source: '材料 B：样本组共 20 人。' } }
      ]
      const compiled = compileKit(kit, new ExecutorRegistry())
      if (!compiled.ok) throw new Error('Kit 编译失败')
      const trial = planRun({ plan: compiled.plan, items, modelConfig: null, budget: null, goal: '多条目暂停取消' })
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      const association = host.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'b-r19-multi-item',
        kit,
        confirmed: confirmPlan(trial),
        items,
        goal: '多条目暂停取消',
        taskId: task.id
      })
      const runId = association.runId
      await waitFor(() => fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0) >= 2)

      await fx.bot.pause(fx.projectId)
      releaseA()
      await new Promise((resolve) => setTimeout(resolve, 80))
      const cancelling = host.coordinator.cancelRun(runId)
      expect(cancelling.batchStatus).toBe('cancelling')
      const pausedItem = cancelling.items.find((item) => item.itemId === 'A')!
      const inflightItem = cancelling.items.find((item) => item.itemId === 'B')!
      expect(pausedItem.state).toBe('cancelled')
      expect(inflightItem.state).toBe('running')

      releaseB()
      await host.coordinator.waitUntilQuiescent(runId)
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(host.coordinator.status(runId).items.map((item) => item.state)).toEqual(['cancelled', 'cancelled'])
      expect(workflowRunBatchStatus(fx.store, runId)).toBe('cancelled')
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(2)
    } finally {
      fx.dispose()
    }
  })
})

describe('D5-B 第四轮复审修复：手动入口统一停止阻断（B-R20 / B-R21 / B-R22）', () => {
  let previousStart: string | undefined

  beforeEach(() => {
    previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    restoreStartEnv(previousStart)
  })

  function addStopBlock(fx: ReturnType<typeof setupWorkflow>, taskId: string, agentRole: import('../../shared/contracts').AgentRole) {
    const run = fx.store.createAgentRun({
      taskId,
      projectId: fx.projectId,
      agentRole,
      status: 'failed'
    })
    setAgentRunStopBlock(fx.store, run.id, '停止未确认（测试阻断）')
    return run.id
  }

  it('B-R20 存在停止阻断时手动启动 Workflow：拒绝，零新增运行、零 Agent 调用', async () => {
    const fx = setupWorkflow(stepReply)
    try {
      const task = fx.workflowTask('停止阻断下手动启动')
      addStopBlock(fx, task.id, task.agentRole)
      const outcome = await fx.bot.startWorkflowTask(task.id)
      if (outcome.kind !== 'rejected') throw new Error('停止阻断下不应接受启动')
      expect(outcome.code).toBe('WORKFLOW_NOT_READY')
      expect(outcome.reason).toContain('未核实的停止结果')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(0)
    } finally {
      fx.dispose()
    }
  })

  it('B-R21 通过 IPC 手动启动被停止阻断的项目：明确拒绝且不建运行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-d5-b-ipc-stop-'))
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: 'D5-B IPC 停止阻断', category: 'SaaS' })
      const task = store.createTask({
        projectId: project.id,
        title: 'IPC 手动启动工作流',
        taskType: 'general',
        agentRole: 'research',
        execution: workflowExecution()
      })
      const run = store.createAgentRun({
        taskId: task.id,
        projectId: project.id,
        agentRole: task.agentRole,
        status: 'failed'
      })
      setAgentRunStopBlock(store, run.id, '停止未确认（IPC 阻断）')
      const result = await runtime.handleRequest({
        id: 'b-r21',
        method: IPC_CHANNELS.TASKS_RUN_EXECUTOR,
        params: { taskId: task.id }
      })
      expect(result.ok).toBe(false)
      expect(String(result.error)).toContain('未核实的停止结果')
      expect(listWorkflowRuns(store, { projectId: project.id })).toHaveLength(0)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })

  it('B-R22 完成人工对账后手动启动：允许执行且只执行一次', async () => {
    const fx = setupWorkflow(stepReply)
    try {
      const task = fx.workflowTask('对账后恢复手动启动')
      addStopBlock(fx, task.id, task.agentRole)
      expect((await fx.bot.startWorkflowTask(task.id)).kind).toBe('rejected')
      reconcileStopBlockedTask(fx.store, {
        taskId: task.id,
        actor: 'user',
        reason: '人工确认执行已停止'
      })
      const started = await fx.bot.startWorkflowTask(task.id)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'succeeded')
      expect(listWorkflowRuns(fx.store, { taskId: task.id })).toHaveLength(1)
      expect(fx.drivers.reduce((total, driver) => total + driver.promptCalls.length, 0)).toBe(2)
    } finally {
      fx.dispose()
    }
  })
})
