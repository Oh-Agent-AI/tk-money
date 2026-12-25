/**
 * V1.5 管家任务级运行控制 §3 D 类用例：cancel_task（取消）。
 *
 * 核心断言：先停、确认后才取消（规格 §2.3）——任务流转到 cancelled 的那一刻，
 * 运行已经是 cancelled；停止未确认或超时不取消，任务留在需要你处理等对账；
 * 取消必需质检 / 发布类任务时回执与审计标出移除的门禁；下游依赖与费用预占不被本动作改动。
 * 进行中任务的夹具照 native-session-executor.test.ts 第 379 / 490 行写。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SqlRow } from '../db/store-shared'
import type { AgentStopResult } from '../agent-session/stop-result'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { RuntimeBinding } from '../../shared/contracts'
import type { ManagerActionEnvelope, ManagerActionReceipt, ManagerTurn } from '../../shared/manager-contracts'
import type { runStructuredCli } from '../runtime/cli-runner'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createMemberWorkTurn, getMemberWorkTurn } from '../db/member-work-turns'
import { getManagerSettings } from '../db/manager-policy'
import { assignTeamMemberTask } from '../db/team-member-lifecycle'
import { TASK_DEPENDENCY_SOURCE_EXPLICIT } from '../db/task-dependencies'
import { AdeStore } from '../db/store'
import { genericDocumentExecution } from '../../shared/execution'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function auditsOf(store: AdeStore, projectId: string, action: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === action)
}

function cancelEnvelope(
  store: AdeStore,
  projectId: string,
  taskId: string,
  actionId: string,
  reason = '方向调整，这个任务不再需要'
): ManagerActionEnvelope {
  const task = store.getTask(taskId)!
  return {
    actionId,
    projectId,
    targetRef: taskId,
    expectedVersion: managerTaskStateVersion(task),
    reason,
    action: { kind: 'cancel_task', payload: { taskId, reason } }
  }
}

function addDependency(store: AdeStore, projectId: string, downstreamTaskId: string, upstreamTaskId: string): void {
  store.db
    .prepare(
      `INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
       VALUES (?, ?, ?, 0, ?)`
    )
    .run(projectId, downstreamTaskId, upstreamTaskId, TASK_DEPENDENCY_SOURCE_EXPLICIT)
}

// ==================== 原生会话夹具（进行中任务用） ====================

interface FakeBehavior {
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  prompt?: (context: {
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {
    if (behavior.closeSession) this.closeSession = behavior.closeSession
  }

  get sessionId(): string {
    return 'task-control-cancel-session'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'native-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ text, options, emit })
    return { stopReason: 'end_turn', text: '{}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

/** prompt 挂起在 abort 信号上：abort 即拒绝，模拟可被停止的真实 CLI 回合 */
function hangingPrompt(): NonNullable<FakeBehavior['prompt']> {
  return async ({ options }) => {
    return await new Promise<AgentPromptResult>((_resolve, reject) => {
      if (!options.signal) {
        reject(new Error('missing abort signal'))
        return
      }
      options.signal.addEventListener('abort', () => reject(createAbortError('cancelled')), {
        once: true
      })
    })
  }
}

function setupRunningFixture(behavior: FakeBehavior = {}, taskType: 'content' | 'publish' = 'content') {
  const dir = mkdtempSync(join(tmpdir(), 'tk-task-control-cancel-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  seedVerifiedSessionObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: '取消运行中任务项目', category: 'SaaS' }).id
  const memberA = store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES ('tmm-cancel-a', ?, 'agent', '成员甲', 'creative', 'cli_codex', 'active', ?, ?)`
    )
    .run(projectId, new Date().toISOString(), new Date().toISOString())
  void memberA
  const task = store.createTask({
    projectId,
    taskType,
    title: taskType === 'publish' ? '一条要被取消的发布' : '一份要被取消的报告',
    description: '先跑起来再取消。',
    agentRole: 'creative',
    execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
  })
  assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: 'tmm-cancel-a', actor: 'user' })
  const dispose = (): void => {
    service.closeAll()
    store.close()
  }
  return { dir, store, guardrails, service, drivers, projectId, task, dispose }
}

function runningRunId(store: AdeStore, taskId: string): string {
  const run = store.listAgentRuns(taskId).find((item) => item.status === 'running')
  expect(run, '夹具应已产生一次进行中的运行').toBeTruthy()
  return run!.id
}

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是任务控制（停止 / 改派 / 取消）的机制本身——夹具照 native-session-executor.test.ts 写，
// 假驱动没有实现探测协议；显式 off 恢复改动前路径，验证记录沿用夹具里手工种下的那条。
// 车道选择与自动握手本身由 v1.5-host-policy-defaults 与 rel-06 的用例覆盖。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('D cancel_task 取消（V1.5 任务控制 §3.D）', () => {
  it('D1 待办任务：applied，状态 cancelled，审计 manager.task_cancelled', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '取消待办项目', category: 'SaaS' }).id
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '待办但要取消',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d1'))
      expect(receipt.status).toBe('applied')
      const data = receipt.data as { kind?: string; stop?: string; removedGate?: unknown; cancelled?: boolean }
      expect(data.kind).toBe('task_cancel')
      expect(data.stop).toBe('no_active_run')
      expect(data.removedGate).toBeNull()
      expect(data.cancelled).toBe(true)
      expect(store.getTask(task.id)?.status).toBe('cancelled')
      const audit = auditsOf(store, projectId, 'manager.task_cancelled')
      expect(audit).toHaveLength(1)
      expect(audit[0]!.actor).toBe('manager')
    } finally {
      store.close()
    }
  })

  it('D2 进行中任务（真实执行器 + 假驱动）：先停后取消——流转 cancelled 时运行已是 cancelled；成员回合收口', async () => {
    const fx = setupRunningFixture({ prompt: hangingPrompt() })
    try {
      const { store, service, projectId, task, guardrails, dir, drivers } = fx
      const turn = createMemberWorkTurn(store, {
        projectId,
        memberId: 'tmm-cancel-a',
        managerActionId: 'act-d2-original-assign',
        kind: 'task',
        taskId: task.id,
        title: task.title,
        instructionText: '取消前的工作指令'
      })

      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)
      const runId = runningRunId(store, task.id)

      // 截停 store.transitionTask：任务流转到 cancelled 的那一刻，读取运行状态
      let runStatusAtCancelTransition: string | null | undefined
      const storeProxy = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'transitionTask') {
            return (input: { taskId: string; toStatus: string }) => {
              if (input.toStatus === 'cancelled' && input.taskId === task.id) {
                runStatusAtCancelTransition =
                  store.listAgentRuns(task.id).find((run) => run.id === runId)?.status ?? null
              }
              return (target.transitionTask as (inner: typeof input) => unknown)(input)
            }
          }
          return Reflect.get(target, prop, receiver)
        }
      }) as AdeStore

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store: storeProxy,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: service, stopTimeoutMs: 8_000 }
      })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d2'))
      expect(receipt.status).toBe('applied')
      expect((receipt.data as { stop?: string }).stop).toBe('stopped')
      // 先停后取消：流转时运行已确认停止（cancelled）
      expect(runStatusAtCancelTransition).toBe('cancelled')

      const settled = await pending
      expect(settled.run.status).toBe('cancelled')
      expect(store.getTask(task.id)?.status).toBe('cancelled')
      // 成员回合被 transitionTask 的既有收口关掉
      const turnAfter = getMemberWorkTurn(store, turn.id)
      expect(turnAfter?.status).toBe('cancelled')
      const audit = auditsOf(store, projectId, 'manager.task_cancelled')
      expect(audit).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('D3 停止未确认：未取消，任务 needs_you，回执 rejected，审计 manager.cancel_stop_unconfirmed', async () => {
    const fx = setupRunningFixture({
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown',
        processExited: false,
        detail: 'session/close timed out waiting for peer'
      }),
      prompt: hangingPrompt()
    })
    try {
      const { store, service, projectId, task, guardrails, dir, drivers } = fx
      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: service, stopTimeoutMs: 100 }
      })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d3'))
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('停止未确认')
      expect(receipt.reason).toContain('未取消')

      const settled = await pending
      expect(settled.task.status).toBe('needs_you')
      expect(settled.run.status).toBe('failed')
      expect(store.getTask(task.id)?.status).toBe('needs_you')
      const blocked = auditsOf(store, projectId, 'manager.cancel_stop_unconfirmed')
      expect(blocked).toHaveLength(1)
      expect(blocked[0]!.decision).toBe('blocked')
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toEqual([])
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('D4 超时：未取消', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '取消超时项目', category: 'SaaS' }).id
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '停不下来也不取消',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      store.db.prepare(`UPDATE tasks SET status = 'running' WHERE id = ?`).run(task.id)
      store.db
        .prepare(
          `INSERT INTO agent_runs (id, task_id, project_id, agent_role, runtime_id, status, started_at)
           VALUES ('run-d4', ?, ?, 'research', 'cli_codex', 'running', ?)`
        )
        .run(task.id, projectId, new Date().toISOString())
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { stopTimeoutMs: 120 }
      })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d4'))
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('未取消')
      expect(store.getTask(task.id)?.status).toBe('running')
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toEqual([])
      expect(auditsOf(store, projectId, 'manager.cancel_stop_unconfirmed')).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('D5 必需质检与发布类任务默认可取消：removedGate 如实标出；发布审批仍需 CEO', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '门禁标记项目', category: 'SaaS' }).id
      const policy = getManagerSettings(store, projectId).policy

      // 必需质检任务：reviewTarget.required = true
      const targetTask = store.createTask({
        projectId,
        taskType: 'content',
        title: '被质检的内容',
        description: '',
        agentRole: 'creative',
        execution: genericDocumentExecution()
      })
      const reviewTask = store.createTask({
        projectId,
        taskType: 'general',
        title: '必需质检',
        description: '',
        agentRole: 'compliance',
        execution: genericDocumentExecution()
      })
      store.db
        .prepare('UPDATE tasks SET review_target_json = ? WHERE id = ?')
        .run(
          JSON.stringify({ targetTaskId: targetTask.id, required: true, independentReviewer: true }),
          reviewTask.id
        )
      const reviewTool = createManagerActionTool({ store, projectId, policy })
      const reviewReceipt = await reviewTool.execute(
        cancelEnvelope(store, projectId, reviewTask.id, 'act-d5-review', '质检不再需要')
      )
      expect(reviewReceipt.status).toBe('applied')
      expect((reviewReceipt.data as { removedGate?: string }).removedGate).toBe('required_review')
      expect(reviewReceipt.reason).toContain('必需质检')
      expect(reviewReceipt.reason).toContain('门禁不再存在')
      const reviewAudit = auditsOf(store, projectId, 'manager.task_cancelled').find(
        (row) => row.taskId === reviewTask.id
      )
      expect(reviewAudit).toBeTruthy()
      expect(JSON.parse(reviewAudit!.metadataJson ?? '{}')).toMatchObject({ removedGate: 'required_review' })
      expect(store.getTask(reviewTask.id)?.status).toBe('cancelled')

      // 发布类任务：先钉住既有门禁（Manager 不得自动验收发布），再取消并核对标记
      const publishTask = store.createTask({
        projectId,
        taskType: 'publish',
        title: '要取消的发布任务',
        description: '',
        agentRole: 'creative',
        execution: genericDocumentExecution()
      })
      const publishTool = createManagerActionTool({ store, projectId, policy })
      const publishReview = await publishTool.execute({
        actionId: 'act-d5-publish-review-guard',
        projectId,
        targetRef: publishTask.id,
        expectedVersion: managerTaskStateVersion(store.getTask(publishTask.id)!),
        reason: '试自动验收发布任务',
        action: { kind: 'review_delivery', payload: { taskId: publishTask.id, decision: 'accept', feedback: '' } }
      })
      expect(publishReview.status).toBe('rejected')
      // 既有门禁：对外发布是受保护操作，Manager 不得自动验收发布任务
      expect(publishReview.reason).toContain('对外发布')

      const publishReceipt = await publishTool.execute(
        cancelEnvelope(store, projectId, publishTask.id, 'act-d5-publish', '发布计划取消')
      )
      expect(publishReceipt.status).toBe('applied')
      expect((publishReceipt.data as { removedGate?: string }).removedGate).toBe('publish')
      expect(publishReceipt.reason).toContain('发布类任务')
      const publishAudit = auditsOf(store, projectId, 'manager.task_cancelled').find(
        (row) => row.taskId === publishTask.id
      )
      expect(JSON.parse(publishAudit!.metadataJson ?? '{}')).toMatchObject({ removedGate: 'publish' })
      // 对外发布本身仍需 CEO：没有发布记录，发布审批也没有被自动通过
      const publishCount = store.db
        .prepare('SELECT COUNT(*) AS n FROM publish_records WHERE task_id = ?')
        .get(publishTask.id) as { n?: unknown }
      expect(Number(publishCount.n)).toBe(0)
    } finally {
      store.close()
    }
  })

  it('D6 下游依赖：回执列出 dependentTaskIds，下游任务状态不被本动作改动', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '下游依赖项目', category: 'SaaS' }).id
      const upstream = store.createTask({
        projectId,
        taskType: 'general',
        title: '上游任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const downstream = store.createTask({
        projectId,
        taskType: 'general',
        title: '下游任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      addDependency(store, projectId, downstream.id, upstream.id)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, upstream.id, 'act-d6'))
      expect(receipt.status).toBe('applied')
      const data = receipt.data as { dependentTaskIds?: string[] }
      expect(data.dependentTaskIds).toEqual([downstream.id])
      expect(receipt.reason).toContain('依赖它的 1 个任务')
      expect(receipt.reason).toContain('不会自动执行')
      expect(store.getTask(downstream.id)?.status).toBe('todo')
    } finally {
      store.close()
    }
  })

  it('D7 费用预占：取消后预占的行数与状态不变', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '预占保留项目', category: 'SaaS' }).id
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '有预占的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const now = new Date().toISOString()
      store.db
        .prepare(
          `INSERT INTO production_cost_reservations (
             id, project_id, task_id, tool_name, provider, operation_key, max_usd,
             cap_evidence_ref, created_at, status, expires_at, updated_at
           ) VALUES ('res-d7', ?, ?, 'cli_invoke', 'cli_codex', 'op-d7', 0.5, '测试上限依据', ?, 'reserved', '2099-01-01T00:00:00.000Z', ?)`
        )
        .run(projectId, task.id, now, now)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d7'))
      expect(receipt.status).toBe('applied')
      expect((receipt.data as { reservedReservationCount?: number }).reservedReservationCount).toBe(1)
      expect(receipt.reason).toContain('1 笔费用预占待对账')
      expect(receipt.reason).toContain('不会释放')
      const row = store.db
        .prepare('SELECT status FROM production_cost_reservations WHERE id = ?')
        .get('res-d7') as SqlRow
      expect(String(row.status)).toBe('reserved')
    } finally {
      store.close()
    }
  })

  it('D8 等待期间任务被别人取消：回执如实说明已是已取消，不重复流转', async () => {
    const fx = setupRunningFixture({
      closeSession: async () => {
        await new Promise((resolve) => setTimeout(resolve, 400))
        return {
          outcome: 'stopped',
          scope: 'session',
          confirmed: true,
          mechanism: 'local_close',
          descendants: 'not_verified',
          detail: 'closed for test'
        }
      },
      prompt: hangingPrompt()
    })
    try {
      const { store, service, projectId, task, guardrails, dir, drivers } = fx
      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      let stopRunCalled = false
      const spySessions = new Proxy(service, {
        get(target, prop, receiver) {
          if (prop === 'stopRun') {
            return async (...args: unknown[]) => {
              stopRunCalled = true
              return (target.stopRun as (...inner: unknown[]) => unknown)(...args)
            }
          }
          return Reflect.get(target, prop, receiver)
        }
      }) as unknown
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: spySessions as never, stopTimeoutMs: 8_000 }
      })
      const action = tool.execute(cancelEnvelope(store, projectId, task.id, 'act-d8'))
      await waitFor(() => stopRunCalled)
      // 等待期间 CEO（或其他操作）直接取消了任务
      store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: 'CEO 手动取消' })

      const receipt = await action
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('被取消')
      expect(receipt.reason).toContain('非本动作')
      // 只流转过一次：审计里没有本动作的取消记录
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toEqual([])
      // 清理：执行器自己的收尾在人工已取消后的行为与本动作无关
      await pending.catch(() => undefined)
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('D9 开关关着、版本冲突、状态不允许（review、done）各自拒绝且零变更', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '取消拒绝项目', category: 'SaaS' }).id
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '不许取消的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const policy = getManagerSettings(store, projectId).policy

      // 开关关着 → approval_required
      const offTool = createManagerActionTool({ store, projectId, policy: { ...policy, autoCancelTasks: false } })
      const offReceipt = await offTool.execute(cancelEnvelope(store, projectId, task.id, 'act-d9-off'))
      expect(offReceipt.status).toBe('approval_required')
      expect(offReceipt.reason).toContain('autoCancelTasks 关闭')
      expect(store.getTask(task.id)?.status).toBe('todo')

      // 版本冲突 → conflict
      const tool = createManagerActionTool({ store, projectId, policy })
      const stale = await tool.execute({
        ...cancelEnvelope(store, projectId, task.id, 'act-d9-stale'),
        expectedVersion: managerTaskStateVersion(store.getTask(task.id)!) + 1
      })
      expect(stale.status).toBe('conflict')
      expect(stale.reason).toContain('版本冲突')

      // review / done → rejected
      for (const [actionId, status] of [
        ['act-d9-review', 'review'],
        ['act-d9-done', 'done']
      ] as const) {
        const caseTask = store.createTask({
          projectId,
          taskType: 'general',
          title: `状态 ${status} 不许取消`,
          description: '',
          agentRole: 'research',
          execution: genericDocumentExecution()
        })
        store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, caseTask.id)
        const receipt = await tool.execute({
          ...cancelEnvelope(store, projectId, caseTask.id, actionId),
          expectedVersion: managerTaskStateVersion(store.getTask(caseTask.id)!)
        })
        expect(receipt.status, status).toBe('rejected')
        expect(store.getTask(caseTask.id)?.status).toBe(status)
      }
      expect(store.getTask(task.id)?.status).toBe('todo')
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('D10 幂等：同一 actionId 重放返回同一回执', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '取消幂等项目', category: 'SaaS' }).id
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '取消一次就够',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const envelope = cancelEnvelope(store, projectId, task.id, 'act-d10')
      const first: ManagerActionReceipt = await tool.execute(envelope)
      expect(first.status).toBe('applied')
      const second = await tool.execute(envelope)
      expect(second).toEqual(first)
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

// ==================== D5 的真实链路部分（createManagerTurnRunner） ====================

const BINDING: RuntimeBinding = {
  agentRole: 'compliance',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project' as const,
  updatedAt: new Date().toISOString()
}

function runnerCliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

describe('D5b 真实链路：管家取消必需质检任务并在落库消息中标出门禁（V1.5 任务控制 §3.D5）', () => {
  it('经 createManagerTurnRunner 提交 cancel_task：applied，落库消息提到取消的是必需质检任务', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-task-control-cancel-runner-'))
    tempDirs.push(dir)
    const store = new AdeStore(join(dir, 'ade.sqlite'))
    try {
      const projectId = store
        .createProject({ name: '门禁链路项目', category: 'SaaS', budgetDailyUsd: 50, budgetMonthlyUsd: 1500 })
        .id
      allowFreeManagerRuntime(store, projectId, 'cli_codex')
      store.setRuntimeBinding({ agentRole: 'compliance', runtimeId: 'cli_codex', projectId })
      const targetTask = store.createTask({
        projectId,
        taskType: 'content',
        title: '被质检的内容',
        description: '',
        agentRole: 'creative',
        execution: genericDocumentExecution()
      })
      const reviewTask = store.createTask({
        projectId,
        taskType: 'general',
        title: '必需质检',
        description: '',
        agentRole: 'compliance',
        execution: genericDocumentExecution()
      })
      store.db
        .prepare('UPDATE tasks SET review_target_json = ? WHERE id = ?')
        .run(
          JSON.stringify({ targetTaskId: targetTask.id, required: true, independentReviewer: true }),
          reviewTask.id
        )
      const version = managerTaskStateVersion(store.getTask(reviewTask.id)!)

      const runner = createManagerTurnRunner({
        store,
        dataDir: dir,
        cliRunnerOverride: runnerCliSequence([
          {
            reply: null,
            actions: [
              {
                actionId: 'cancel-runner-1',
                targetRef: reviewTask.id,
                expectedVersion: version,
                reason: '这个质检不再需要，取消它',
                action: { kind: 'cancel_task', payload: { taskId: reviewTask.id, reason: '这个质检不再需要' } }
              }
            ]
          },
          // 第二次调用拿到回执后给出最终结论：如实转述取消的是必需质检任务
          { reply: '已取消这个必需质检任务，对应门禁不再存在。' }
        ])
      })
      const { message, result } = await runner.run({
        projectId,
        text: '把那个质检任务取消掉',
        binding: BINDING
      })
      const receipt = result.receipts.find((item) => item.actionId === 'cancel-runner-1')
      expect(receipt?.status).toBe('applied')
      expect((receipt?.data as { removedGate?: string } | undefined)?.removedGate).toBe('required_review')
      expect(store.getTask(reviewTask.id)?.status).toBe('cancelled')
      // 落库的消息如实说明取消的是哪类任务
      expect(message.text).toContain('必需质检')
      expect(message.text).toContain('门禁不再存在')
    } finally {
      store.close()
    }
  })
})
