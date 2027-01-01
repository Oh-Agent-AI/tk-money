/**
 * 05D D2 · 工作流任务的真实启动（规格 §4「计划预览、审批和项目循环」）。
 *
 * 真实 AgentSessionService + 假驱动 → 真实委派端口 → 真实协调器 → 宿主库里的运行与启动记录。
 * 覆盖：启动开关、登记后立即返回并让出调度槽、一卡一运行与幂等、认领后中断的恢复、
 * 取消传导、状态回写的幂等、计划与运行两次核对、授权清单来源、Bot 运行时的装配。
 * 没有任何真实 Agent 调用，零真实支出。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRun, Approval, ReviewTaskResult, Task, WorkflowAcceptedResult } from '../../shared/contracts'
import { createApproval, resolveApproval } from '../db/approvals'
import { parseProposedExecution } from '../../shared/execution'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { appendBotText, rerunTaskAction, resumeAction } from '../bot/messages'
import { runWorkflowLoop, type WorkflowLoopContext } from '../bot/workflow'
import { syncWorkflowRuns } from '../bot/workflow-run-sync'
import { createBotRuntime } from '../bot/runtime'
import { WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { listProductionReservations, setProductionBudget } from '../db/actual-costs'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import {
  getWorkflowTaskStart,
  insertWorkflowTaskStart,
  listClaimingWorkflowTaskStarts,
  markWorkflowTaskStartFailed
} from '../db/workflow-task-starts'
import {
  getWorkflowRun,
  listWorkflowItems,
  listWorkflowRuns,
  recordWorkflowCancelIntent,
  registerWorkflowRun,
  updateWorkflowItemState,
  workflowRunBatchStatus
} from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { newId } from '../db/store-shared'
import { persistWorkflowItemOutputs } from '../db/workflow-runs'
import { buildWorkflowRunPlan } from '../executor/workflow-kit-service'
import {
  reopenWorkflowTaskForAdvance,
  resumeWorkflowTaskStarts,
  startWorkflowTask,
  workflowAuthorityFor,
  workflowUnknownCalls
} from '../executor/workflow-start'
import {
  disposeProjectWorkflowHost,
  getProjectWorkflowHost,
  type WorkflowHostDeps
} from '../executor/workflow-host'
import { runTaskExecutor } from '../executor/task-executor'
import { createUtilityRuntime } from '../index'
import { IPC_CHANNELS } from '../../shared/ipc'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { builtinKitCatalog } from '../kits'
import { getToolSpec } from '../tools/tool-registry'
import { confirmPlan, runRequestDigest } from '../workflow/confirmation'
import { canonicalJson, digestOf } from '../workflow/canonical'

const tempDirs: string[] = []

async function waitFor(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Reply = (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>

/** 两个 agent 步骤的输出形状不同：按提示词回话（extract 步骤要 facts，compose 步骤要 report）。 */
function isExtractPrompt(text: string): boolean {
  return text.includes('提取事实')
}

function stepReply(text: string): AgentPromptResult {
  const body = isExtractPrompt(text)
    ? { facts: '样本组共 20 人（材料 A 第 1 页）' }
    // D3 起 compose 的 report 在登记交付时执行 Kit 的输出检查（引用要在输入材料里找得到）：
    // 假驱动的回话带上「样本组共 20 人」这处引用，材料里原样可找到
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
    return `d2-${FakeDriver.sequence++}`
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

interface Fixture {
  readonly store: AdeStore
  readonly service: AgentSessionService
  readonly drivers: FakeDriver[]
  readonly dataDir: string
  readonly projectId: string
  readonly deps: WorkflowHostDeps
  /** 测试可以拨动的开关：openFailures 是接下来这么多次打开会话直接失败（提示词还没有发出）。 */
  readonly flags: { openFailures: number }
  readonly dispose: () => void
}

function setup(reply: Reply = stepReply): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d2-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const flags = { openFailures: 0 }
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      if (flags.openFailures > 0) {
        flags.openFailures -= 1
        throw new Error('模拟：会话打开失败')
      }
      const driver = new FakeDriver(driverOptions, reply)
      drivers.push(driver)
      return driver
    }
  })
  const project = store.createProject({ name: '05D D2 启动', category: 'SaaS' })
  const deps: WorkflowHostDeps = {
    registry: new ExecutorRegistry(),
    sessions: service,
    dataDir: dir,
    authorityFor: (projectId) => workflowAuthorityFor(store, projectId)
  }
  return {
    store,
    service,
    drivers,
    dataDir: dir,
    projectId: project.id,
    deps,
    flags,
    dispose: () => {
      disposeProjectWorkflowHost(store)
      service.closeAll()
      store.close()
    }
  }
}

/** 一个已验证、免费授权的 Runtime：就绪度与费用闸门都过得去。 */
function readyRuntime(fx: Fixture): void {
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
  seedVerified(fx)
}

function seedVerified(fx: Fixture, verifiedAt = new Date().toISOString(), result: 'verified' | 'failed' = 'verified'): void {
  const fingerprint = fx.service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('cli_codex 不是会话驱动')
  recordRuntimeAdapterObservation(fx.store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt,
    result,
    ...(result === 'failed' ? { reason: '测试：验证失效' } : {}),
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
}

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'

/** 一项已确认的工作流任务的执行契约：内置 Kit、字面量输入、一个必需的文本输出。 */
function workflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: LITERAL } },
      selectionReason: '用户明确要求复用双步骤简报流程'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

/** 一项已确认的工作流任务：此时不会有任何运行。 */
function workflowTask(fx: Fixture, title = '工作流简报'): Task {
  return fx.store.createTask({
    projectId: fx.projectId,
    title,
    taskType: 'general',
    agentRole: 'research',
    execution: workflowExecution()
  })
}

/** 一项能被普通执行器自动认领的待办任务。 */
function plainTask(fx: Fixture, title: string): Task {
  fx.store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: fx.projectId })
  const parsed = parseProposedExecution({
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'notes', kind: 'document', required: true, acceptanceCriteria: [] }]
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return fx.store.createTask({
    projectId: fx.projectId,
    title,
    taskType: 'general',
    agentRole: 'research',
    execution: parsed.execution
  })
}

function loopContext(fx: Fixture, overrides: Partial<WorkflowLoopContext> = {}): WorkflowLoopContext {
  return {
    store: fx.store,
    guardrails: new GuardrailEngine(fx.store, getToolSpec),
    dataDir: fx.dataDir,
    projectId: fx.projectId,
    runTask: async () => {
      throw new Error('测试里没有需要通用执行器认领的任务')
    },
    isCancelled: () => false,
    failureCounts: new Map(),
    ...overrides
  }
}

function needsYouCards(fx: Fixture, taskId: string) {
  return fx.store
    .listBotMessages(fx.projectId)
    .filter(({ kind, taskId: owner }) => kind === 'needs_you' && owner === taskId)
}

function allPrompts(fx: Fixture): Array<{ text: string; options: AgentPromptOptions }> {
  return fx.drivers.flatMap((driver) => driver.promptCalls)
}

interface Crafted {
  readonly runId: string
  readonly recordId: string
  readonly itemIds: string[]
}

/**
 * 直接摆出一次「经启动路径登记」的运行现场（与启动路径同一套函数算摘要与快照）：
 * 用来测中断恢复与状态回写，不必每次都等真实端口跑完。
 */
function craftStart(
  fx: Pick<Fixture, 'store' | 'projectId'>,
  task: Task,
  options: { registered?: boolean; attempt?: number; runTag?: string } = {}
): Crafted {
  const withRun = options.registered ?? true
  const attempt = options.attempt ?? 1
  const plan = buildWorkflowRunPlan(fx.store, fx.projectId, task.execution!, task.title)
  const goal = task.title
  const requestDigest = runRequestDigest({
    kit: plan.kit,
    items: plan.items,
    modelConfig: null,
    budget: null,
    goal,
    taskId: task.id
  })
  const recordId = newId('wfstart')
  const inserted = insertWorkflowTaskStart(fx.store, {
    id: recordId,
    projectId: fx.projectId,
    taskId: task.id,
    requestDigest,
    attempt,
    kitId: plan.kit.id,
    kitVersion: plan.kit.version,
    planHash: plan.trial.planHash,
    confirmed: confirmPlan(plan.trial),
    goal
  })
  if (!inserted.ok) throw new Error('启动记录应当能写入')
  const itemIds = plan.items.map((item) => item.itemId)
  if (!withRun) return { runId: '', recordId, itemIds }
  const runId = `${fx.projectId}:research-report:${task.id}:crafted-${options.runTag ?? attempt}`
  const registered = registerWorkflowRun(fx.store, {
    id: runId,
    projectId: fx.projectId,
    taskId: task.id,
    requestId: recordId,
    requestDigest,
    kitId: plan.kit.id,
    kitVersion: plan.kit.version,
    planHash: plan.trial.planHash,
    revision: 1,
    leaseOwner: 'd2-test',
    kit: plan.kit,
    items: plan.items,
    modelConfig: null,
    budget: null,
    confirmed: confirmPlan(plan.trial),
    goal
  })
  if (!registered.ok) throw new Error('运行应当能登记')
  return { runId, recordId, itemIds }
}

describe('05D D2 · 工作流任务的真实启动', () => {
  beforeEach(() => {
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    delete process.env[WORKFLOW_KIT_START_ENV]
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })

  it('启动开关显式 0（产品默认已改为打开，见 V1.5 宿主策略默认解锁）：启动路径拒绝并说明怎么打开，任务保持待办，零运行；循环只发一张说明卡', async () => {
    process.env[WORKFLOW_KIT_START_ENV] = '0'
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps)
      if (outcome.kind !== 'rejected') throw new Error('启动开关关闭时应当被拒')
      expect(outcome.code).toBe('WORKFLOW_START_DISABLED')
      expect(outcome.reason).toContain('工作流启动未启用')
      expect(outcome.reason).toContain('ADE_WORKFLOW_KIT_START=1')
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(listClaimingWorkflowTaskStarts(fx.store, fx.projectId)).toHaveLength(0)

      // 循环里：宿主装配了依赖但开关没开，同一张说明卡只发一次，不重复刷屏
      const ctx = loopContext(fx, {
        startWorkflow: (taskId) => startWorkflowTask(fx.store, taskId, fx.deps)
      })
      await runWorkflowLoop(ctx)
      await runWorkflowLoop(ctx)
      const cards = needsYouCards(fx, task.id)
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('工作流启动未启用')
      expect(fx.drivers).toHaveLength(0)
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('开关打开且 Runtime 已验证：登记运行后立即返回 workflow_accepted，任务转 running，在后台跑完', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const settled: string[] = []
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps, {
        onSettled: (runId) => settled.push(runId)
      })
      expect(outcome).toMatchObject({
        kind: 'workflow_accepted',
        taskId: task.id,
        revision: 1,
        deduplicated: false
      })
      expect(fx.store.getTask(task.id)?.status).toBe('running')
      expect(settled).toEqual([])

      // 一卡一运行：运行挂在这张任务上，请求号就是启动记录的号，确认快照与记录一致
      const runs = listWorkflowRuns(fx.store)
      expect(runs).toHaveLength(1)
      const run = runs[0]!
      expect(run.taskId).toBe(task.id)
      expect(run.kitId).toBe('research-report')
      expect(run.kitVersion).toBe('1.0.0')
      const record = getWorkflowTaskStart(fx.store, run.requestId)!
      expect(record).toMatchObject({
        taskId: task.id,
        state: 'registered',
        runId: run.id,
        kitId: 'research-report',
        planHash: run.planHash
      })
      expect(run.confirmed.planHash).toBe(record.planHash)
      expect(run.goal).toBe(task.title)

      await waitFor(() => workflowRunBatchStatus(fx.store, run.id) === 'succeeded')
      expect(allPrompts(fx)).toHaveLength(2)
      expect(listWorkflowItems(fx.store, run.id).map((item) => item.state)).toEqual(['completed'])
      expect(settled).toEqual([run.id])
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      // 成功只说明图跑完了：没有登记真实交付仍然不能签收（D1-01），任务不进待验收
      expect(() => fx.store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' }))
        .toThrow(/尚未登记真实交付/)
      expect(fx.store.getTask(task.id)?.status).toBe('running')
    } finally {
      fx.dispose()
    }
  })

  it('长图不占调度槽：启动后循环立即继续推进无关的普通任务，工作流在后台跑', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    try {
      readyRuntime(fx)
      const workflow = workflowTask(fx, 'A：工作流简报')
      const plain = plainTask(fx, 'B：无关的普通任务')
      const started: string[] = []
      const ran: string[] = []
      const ctx = loopContext(fx, {
        startWorkflow: (taskId) => {
          const outcome = startWorkflowTask(fx.store, taskId, fx.deps)
          started.push(taskId)
          return outcome
        },
        runTask: async ({ taskId }) => {
          ran.push(taskId)
          fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
          return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-b', status: 'done' } as unknown as AgentRun }
        }
      })
      const loop = runWorkflowLoop(ctx)
      // 工作流还停在第一个 agent 步骤上，B 已经跑完
      await waitFor(() => ran.includes(plain.id))
      expect(fx.store.getTask(workflow.id)?.status).toBe('running')
      const run = listWorkflowRuns(fx.store)[0]!
      expect(run.taskId).toBe(workflow.id)
      expect(workflowRunBatchStatus(fx.store, run.id)).toBe('running')
      expect(started).toEqual([workflow.id])
      release()
      expect(await loop).toMatchObject({ completedCount: 1 })
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      await waitFor(() => workflowRunBatchStatus(fx.store, run.id) === 'succeeded')
    } finally {
      fx.dispose()
    }
  })

  it('同一任务重复启动只登记一个运行：第二次拿回原运行的关联，不再发提示、不再建运行', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      await waitFor(() => allPrompts(fx).length === 1)
      // 另一处也看到这张卡是待办（并发、或界面重复点击）：把任务放回待办再启动一次
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id)
      const promptsBefore = allPrompts(fx).length
      const second = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(second).toMatchObject({
        kind: 'workflow_accepted',
        runId: first.runId,
        deduplicated: true
      })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(listClaimingWorkflowTaskStarts(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.getTask(task.id)?.status).toBe('running')
      release()
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'succeeded')
      expect(allPrompts(fx)).toHaveLength(promptsBefore + 1)
    } finally {
      fx.dispose()
    }
  })

  it('同一个启动记录换了一副内容再启动：按请求冲突拒绝，不登记第二个运行，任务停下等人处理', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      await waitFor(() => allPrompts(fx).length === 1)
      // 启动之后任务的内容被直接改库换掉（计划入口不允许改已开始的卡，只会来自直接改库）
      fx.store.db
        .prepare('UPDATE tasks SET status = ?, execution_json = ? WHERE id = ?')
        .run('todo', JSON.stringify({ ...task.execution, workflow: { ...task.execution!.workflow!, bindings: { source: { from: 'literal', value: '换过的材料' } } } }), task.id)
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(outcome).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_START_REJECTED' })
      expect(outcome.kind === 'rejected' && outcome.reason).toContain('另一份请求内容')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      // 原运行还在照常跑：它的启动记录不被改成失败
      expect(getWorkflowTaskStart(fx.store, listWorkflowRuns(fx.store)[0]!.requestId)?.state).toBe('registered')
      expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
      release()
    } finally {
      fx.dispose()
    }
  })

  it('上一次运行已经结束后重新执行：另起一行启动记录、新的请求号、第二个运行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'succeeded')
      // 用户重新执行：任务回到待办
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id)
      const second = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(second).toMatchObject({ kind: 'workflow_accepted', revision: 1, deduplicated: false })
      expect(second.kind === 'workflow_accepted' && second.runId).not.toBe(first.runId)
      const runs = listWorkflowRuns(fx.store)
      expect(runs).toHaveLength(2)
      const records = runs.map((run) => getWorkflowTaskStart(fx.store, run.requestId)!)
      expect(records.map((record) => record.attempt)).toEqual([1, 2])
      expect(new Set(records.map((record) => record.requestDigest)).size).toBe(1)
    } finally {
      fx.dispose()
    }
  })

  it('认领之后、登记之前中断：启动记录停在 claiming，补查时安全重试，只登记一个运行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      // 摆出中断现场：认领了任务、落了启动记录，但没有走到登记
      const crafted = craftStart(fx, task, { registered: false })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)?.state).toBe('claiming')

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      expect(result).toMatchObject({ registered: 0, retried: 1, failed: 0 })
      const runs = listWorkflowRuns(fx.store)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.requestId).toBe(crafted.recordId)
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)?.state).toBe('registered')
      await waitFor(() => workflowRunBatchStatus(fx.store, runs[0]!.id) === 'succeeded')
      // 再补查一次：没有新的启动，也没有新的调用
      expect(resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)).toMatchObject({ retried: 0 })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(allPrompts(fx)).toHaveLength(2)
    } finally {
      fx.dispose()
    }
  })

  it('认领之后中断时运行其实已经登记：补查只补关联，不再启动', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      fx.store.db
        .prepare("UPDATE workflow_task_starts SET state = 'claiming', run_id = NULL WHERE id = ?")
        .run(crafted.recordId)

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      expect(result).toMatchObject({ registered: 1, retried: 0, failed: 0 })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)).toMatchObject({ state: 'registered', runId: crafted.runId })
      // 只补关联：这个运行不在本进程的协调器里，不会被推进
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('启动开关显式 0 时补查不动 claiming 的启动记录：恢复不等于新认领', () => {
    process.env[WORKFLOW_KIT_START_ENV] = '0'
    const fx = setup()
    try {
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task, { registered: false })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      expect(resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)).toEqual({ registered: 0, retried: 0, failed: 0 })
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)?.state).toBe('claiming')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('取消任务传导到在途运行：取消意图先落库，本进程协调器停止，后续步骤不再派发', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps)
      if (outcome.kind !== 'workflow_accepted') throw new Error(outcome.reason)
      await waitFor(() => allPrompts(fx).length === 1)

      fx.store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: '测试：用户取消' })
      expect(getWorkflowRun(fx.store, outcome.runId)?.cancelRequestedAt).not.toBeNull()
      release()
      await waitFor(() => workflowRunBatchStatus(fx.store, outcome.runId) === 'cancelled')
      // 第二个 agent 步骤从未派发
      expect(allPrompts(fx).length).toBeLessThanOrEqual(1)
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(fx.store.getTask(task.id)?.status).toBe('cancelled')
    } finally {
      fx.dispose()
    }
  })

  it('运行不在本进程里时，取消任务照样把取消意图落库（重启之后、别的进程登记的运行）', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
      updateWorkflowItemState(fx.store, crafted.runId, crafted.itemIds[0]!, 'waiting_review')
      disposeProjectWorkflowHost(fx.store)

      fx.store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: '测试：用户取消' })
      const run = getWorkflowRun(fx.store, crafted.runId)!
      expect(run.cancelRequestedAt).not.toBeNull()
      // 停在审批的条目直接结束：取消落在投影上，不等推进它的实例
      expect(listWorkflowItems(fx.store, crafted.runId).map((item) => item.state)).toEqual(['cancelled'])
      expect(workflowRunBatchStatus(fx.store, crafted.runId)).toBe('cancelled')
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 失败：任务转 failed，发一张卡并通知 Manager；重复回写不再发卡', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      for (const itemId of task.itemIds) updateWorkflowItemState(fx.store, task.runId, itemId, 'failed')
      const events: string[] = []
      const context = {
        store: fx.store,
        projectId: fx.projectId,
        emitManagerEvent: (event: { type: string }) => {
          events.push(event.type)
        }
      }
      const first = syncWorkflowRuns(context)
      expect(first).toMatchObject({ settled: 1, transitions: 1, cards: 1 })
      const after = fx.store.getTask(task.task.id)!
      expect(after.status).toBe('failed')
      expect(after.errorMessage).toContain('工作流执行失败')
      expect(events).toEqual(['task_failed'])
      const cards = needsYouCards(fx, task.task.id)
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('工作流执行失败')
      // 只有库里的投影：原因查不到，卡片如实说
      expect(cards[0]!.text).toContain('失败原因没有留在库里')
      // 再扫一遍：什么都不再变
      expect(syncWorkflowRuns(context)).toMatchObject({ transitions: 0, cards: 0 })
      expect(needsYouCards(fx, task.task.id)).toHaveLength(1)
      expect(events).toEqual(['task_failed'])
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 待处理：有条目缺必需产物，任务停在「需要你处理」并说明原因', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      updateWorkflowItemState(fx.store, task.runId, task.itemIds[0]!, 'needs_review')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      const after = fx.store.getTask(task.task.id)!
      expect(after.status).toBe('needs_you')
      expect(after.blockedReason).toContain('工作流待处理')
      expect(needsYouCards(fx, task.task.id)[0]?.text).toContain('工作流待处理')
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 取消：运行被取消（不是任务取消）时任务停在「需要你处理」，费用与产物保留', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      for (const itemId of task.itemIds) updateWorkflowItemState(fx.store, task.runId, itemId, 'cancelled')
      recordWorkflowCancelIntent(fx.store, task.runId)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      const after = fx.store.getTask(task.task.id)!
      expect(after.status).toBe('needs_you')
      expect(after.blockedReason).toContain('工作流已取消')
      expect(needsYouCards(fx, task.task.id)[0]?.text).toContain('已发生的费用与产物保留')
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 仅库中待审投影：任务转「需要你处理」，不把历史状态当作当前可审批停靠', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      updateWorkflowItemState(fx.store, task.runId, task.itemIds[0]!, 'waiting_review')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      const after = fx.store.getTask(task.task.id)!
      expect(after.status).toBe('needs_you')
      // runningTaskWithRun/craftStart registers a DB row only; no coordinator has
      // driven this run or produced a real pending decision.
      const message=needsYouCards(fx,task.task.id)[0]?.text
      expect(message).toContain('需要恢复或对账')
      expect(message).toContain('当前实例不能审批或继续')
      expect(message).toContain('不会自动重跑或重发')
      expect(message).not.toContain('请在「需要你处理」的确认卡或任务详情里批准或驳回')
      expect(fx.store.listApprovals(fx.projectId).filter(card=>card.kind==='workflow_decision')).toHaveLength(0)
      expect(allPrompts(fx)).toHaveLength(0)
      // The same persisted-only state must not create another recovery notice.
      syncWorkflowRuns({store:fx.store,projectId:fx.projectId,workflowHostDeps:fx.deps})
      expect(needsYouCards(fx,task.task.id)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 成功：交付登记齐了任务进待验收，发一张「待验收」卡（D3 起）', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      for (const itemId of task.itemIds) updateWorkflowItemState(fx.store, task.runId, itemId, 'completed')
      // D3：条目结算时输出已与状态一起落库（迁移 42）；这里给摆好的运行补上落库输出
      const report = '简报：「样本组共 20 人」，出处见材料 A 第 1 页。'
      persistWorkflowItemOutputs(fx.store, task.runId, 1, task.itemIds[0]!, [
        { outputKey: 'report', portSchema: 'string', sha256: digestOf(report), byteLength: canonicalJson(report).length, valueJson: canonicalJson(report) }
      ])
      // 登记要从落库输出写文件，需要宿主的 dataDir
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.task.id)?.status).toBe('review')
      const cards = needsYouCards(fx, task.task.id)
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('运行成功')
      expect(cards[0]!.text).toContain('待验收')
      // 重放同一状态：不重复转换、不重复发卡
      expect(syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })).toMatchObject({
        transitions: 0,
        cards: 0
      })
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 重启之后没人推进的运行：一张「需要恢复或对账」卡，任务保持 running，不重复发', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
      // 宿主已装配，但这个运行不在本进程的协调器里（重启之后的形态）
      const first = syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(first.cards).toBe(1)
      const cards = needsYouCards(fx, task.id)
      expect(cards[0]?.text).toContain('需要恢复或对账')
      expect(fx.store.getTask(task.id)?.status).toBe('running')
      expect(syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps }).cards).toBe(0)
      expect(needsYouCards(fx, task.id)).toHaveLength(1)
      // 没有人推进它：没有任何调用被重新发出
      expect(allPrompts(fx)).toHaveLength(0)
      expect(getWorkflowRun(fx.store, crafted.runId)).not.toBeNull()
    } finally {
      fx.dispose()
    }
  })

  it('不是经启动路径登记的运行不回写（05 的宿主运行任务保持原行为）', () => {
    const fx = setup()
    try {
      const task = workflowTask(fx)
      const plan = buildWorkflowRunPlan(fx.store, fx.projectId, task.execution!, task.title)
      // 只登记运行、没有启动记录：AT38 那一类的现场
      registerWorkflowRun(fx.store, {
        id: `${fx.projectId}:research-report:${task.id}:at38`,
        projectId: fx.projectId,
        taskId: task.id,
        requestId: `${task.id}:at38`,
        requestDigest: 'at38-digest',
        kitId: plan.kit.id,
        kitVersion: plan.kit.version,
        planHash: plan.trial.planHash,
        revision: 1,
        leaseOwner: 'd2-test',
        kit: plan.kit,
        items: plan.items,
        modelConfig: null,
        budget: null,
        confirmed: confirmPlan(plan.trial),
        goal: task.title
      })
      for (const item of plan.items) updateWorkflowItemState(fx.store, `${fx.projectId}:research-report:${task.id}:at38`, item.itemId, 'failed')
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：05 的宿主运行' })
      expect(syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })).toMatchObject({ settled: 0, transitions: 0, cards: 0 })
      expect(fx.store.getTask(task.id)?.status).toBe('running')
    } finally {
      fx.dispose()
    }
  })

  it('计划与运行是两次核对：确认之后 Runtime 的验证失效，启动被拒并说明缺什么，零运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      seedVerified(fx, new Date(Date.now() + 60_000).toISOString(), 'failed')
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(outcome).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_NOT_READY' })
      expect(outcome.kind === 'rejected' && outcome.reason).toContain('会话适配器验证记录')
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(listClaimingWorkflowTaskStarts(fx.store, fx.projectId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('授权清单取自项目里已确认的工作流任务：任务取消后能力随之收回，在途核对立刻按新清单判', () => {
    const fx = setup()
    try {
      const task = workflowTask(fx)
      expect(workflowAuthorityFor(fx.store, fx.projectId)).toEqual({
        executors: [],
        capabilities: ['agent_session_execution']
      })
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      expect(host.grant.allowsCapability('agent_session_execution').allowed).toBe(true)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: '测试：取消' })
      expect(host.grant.allowsCapability('agent_session_execution').denial?.code).toBe('CAPABILITY_MISSING')
      expect(workflowAuthorityFor(fx.store, fx.projectId)).toEqual({ executors: [], capabilities: [] })
    } finally {
      fx.dispose()
    }
  })

  it('Bot 运行时把装配的 Workflow 依赖交给管家工具；不装配时工具如实说未装配', async () => {
    const fx = setup()
    try {
      const bare = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => []
      })
      const missing = await bare.toolHandlers.workflowStatus(fx.projectId, { runId: 'no-such-run' })
      if (missing.status !== 'error') throw new Error('未装配时应当如实返回不可用')
      expect(missing.reason).toContain('workflowHostDeps')
      const wired = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      // 装配之后不再说「未装配」：运行不在当前项目按作用域拒绝，与查无是同一句话
      const scoped = await wired.toolHandlers.workflowStatus(fx.projectId, { runId: 'no-such-run' })
      if (scoped.status !== 'error') throw new Error('查无运行应当按作用域拒绝')
      expect(scoped.reason).toContain('不存在于当前项目')
    } finally {
      fx.dispose()
    }
  })

  it('管家工具重试「调用发出前被拒」的条目后运行接着跑：失败卡写明原因；再停靠时状态回写并唤醒循环', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '重试后接着跑')
      // 第一步在调用发出之前就被拒：启动登记之后、图真正调用端口之前，费用授权被撤销
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      expect(allPrompts(fx)).toHaveLength(0)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      // 失败卡写明本进程里看到的原因；这笔调用没有发出，没有「结果不明」
      const failureCard = needsYouCards(fx, task.id).find(({ text }) => text.includes('工作流执行失败'))
      expect(failureCard?.text).toContain('COST_AUTHORIZATION_REVOKED')
      expect(failureCard?.text).not.toContain('结果不明')
      expect(failureCard?.text).toContain('重试失败的条目')

      // 授权恢复后管家转达「重试」：条目重新派发；再停靠时状态回写、循环被唤醒
      readyRuntime(fx)
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const failedItem = listWorkflowItems(fx.store, first.runId).find((item) => item.state === 'failed')
      if (!failedItem) throw new Error('应当有一个失败的条目')
      const retried = await bot.toolHandlers.workflowRetry(fx.projectId, { runId: first.runId, itemId: failedItem.itemId })
      expect(retried.status).toBe('retry_started')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'succeeded')
      // D3：跑完之后交付登记齐，任务进待验收并发「待验收」卡（不再是保持进行中的进度卡）
      await waitFor(() =>
        fx.store.listBotMessages(fx.projectId).some(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      )
      expect(fx.store.getTask(task.id)?.status).toBe('review')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('调用发出后失败的条目不能直接重发：重试在派发时被拒并说明要先对账；整项「重新执行」同样不另起运行', async () => {
    let healthy = true
    const fx = setup((text) =>
      isExtractPrompt(text) && !healthy ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)
    )
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '重新执行')
      healthy = false
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      await bot.act(fx.projectId, message.id, message.actions[0]!.id)
      await waitFor(() => listWorkflowRuns(fx.store).length === 1)
      const firstRun = listWorkflowRuns(fx.store)[0]!
      await waitFor(() => workflowRunBatchStatus(fx.store, firstRun.id) === 'failed')
      await waitFor(() => fx.store.getTask(task.id)?.status === 'failed')
      // 失败卡写明原因，并说明两种重试都不会发起调用；卡上不再给「重新执行」
      const failureCard = needsYouCards(fx, task.id).find(({ text }) => text.includes('工作流执行失败'))
      expect(failureCard?.text).toContain('不是可解析的 JSON')
      expect(failureCard?.text).toContain('结果不明')
      expect(failureCard?.text).not.toContain('按条目重试')
      expect(failureCard?.actions.some((action) => action.type === 'rerun_task')).toBe(false)

      // 条目级重试：派发时被 05 基础层拒绝——这笔调用只有意图没有回执，要先对账；没有第二次 Agent 调用
      const failedItem = listWorkflowItems(fx.store, firstRun.id).find((item) => item.state === 'failed')
      if (!failedItem) throw new Error('应当有一个失败的条目')
      const retried = await bot.toolHandlers.workflowRetry(fx.projectId, { runId: firstRun.id, itemId: failedItem.itemId })
      expect(retried.status).toBe('retry_started')
      await waitFor(() =>
        needsYouCards(fx, task.id).some(({ text }) => text.includes('工作流执行失败') && text.includes('先对账'))
      )
      expect(allPrompts(fx)).toHaveLength(1)
      expect(fx.store.getTask(task.id)?.status).toBe('failed')

      // 整项「重新执行」：换成新的请求号也绕不过对账——启动路径拒绝，不另起运行
      healthy = true
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = bot.startWorkflowTask(task.id)
      expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(allPrompts(fx)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('重试被协调器拒绝时，任务停回原状、不再发卡', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '重试被拒')
      // 第一步在调用发出之前就被拒：启动登记之后撤销费用授权
      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      const cardsBefore = needsYouCards(fx, task.id).length

      // 重试的条目不在这份运行里：协调器拒绝。任务不能因此留在进行中
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const refused = await bot.toolHandlers.workflowRetry(fx.projectId, { runId: started.runId, itemId: 'no-such-item' })
      expect(refused.status).toBe('error')
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      expect(needsYouCards(fx, task.id)).toHaveLength(cardsBefore)
      expect(workflowRunBatchStatus(fx.store, started.runId)).toBe('failed')
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('让停靠的运行重新推进之前，任务放回进行中；推进没被接受就停回原状', () => {
    const fx = setup()
    try {
      const parked = runningTaskWithRun(fx)
      for (const itemId of parked.itemIds) updateWorkflowItemState(fx.store, parked.runId, itemId, 'waiting_review')
      fx.store.transitionTask({
        taskId: parked.task.id,
        toStatus: 'needs_you',
        actor: 'bot',
        reason: '工作流停在审批：有条目在等你的决定',
        summary: '工作流停在审批：有条目在等你的决定'
      })
      const run = getWorkflowRun(fx.store, parked.runId)!

      // 放回进行中：阻塞原因显式解除
      const restore = reopenWorkflowTaskForAdvance(fx.store, run)
      expect(fx.store.getTask(parked.task.id)).toMatchObject({ status: 'running', blockedReason: null })
      // 没被接受：停回原状态，原因照旧
      restore()
      expect(fx.store.getTask(parked.task.id)).toMatchObject({
        status: 'needs_you',
        blockedReason: '工作流停在审批：有条目在等你的决定'
      })
      // 已经在进行中的任务：什么都不动
      fx.store.transitionTask({
        taskId: parked.task.id,
        toStatus: 'running',
        actor: 'bot',
        reason: '测试：回到进行中',
        bypassReason: '测试'
      })
      const running = fx.store.getTask(parked.task.id)
      const restoreRunning = reopenWorkflowTaskForAdvance(fx.store, run)
      expect(fx.store.getTask(parked.task.id)).toEqual(running)
      restoreRunning()
      expect(fx.store.getTask(parked.task.id)).toEqual(running)

      // 不是经启动路径登记的运行（05 的宿主运行）：它归属的任务停着也不动
      const hostTask = workflowTask(fx, '05 的宿主运行任务')
      fx.store.transitionTask({ taskId: hostTask.id, toStatus: 'running', actor: 'bot', reason: '测试' })
      fx.store.transitionTask({
        taskId: hostTask.id,
        toStatus: 'needs_you',
        actor: 'bot',
        reason: '测试：人工停下',
        summary: '测试：人工停下'
      })
      const plan = buildWorkflowRunPlan(fx.store, fx.projectId, hostTask.execution!, hostTask.title)
      const hostRunId = `${fx.projectId}:research-report:${hostTask.id}:host`
      const registered = registerWorkflowRun(fx.store, {
        id: hostRunId,
        projectId: fx.projectId,
        taskId: hostTask.id,
        requestId: newId('hostreq'),
        requestDigest: runRequestDigest({
          kit: plan.kit,
          items: plan.items,
          modelConfig: null,
          budget: null,
          goal: hostTask.title,
          taskId: hostTask.id
        }),
        kitId: plan.kit.id,
        kitVersion: plan.kit.version,
        planHash: plan.trial.planHash,
        revision: 1,
        leaseOwner: 'd2-test',
        kit: plan.kit,
        items: plan.items,
        modelConfig: null,
        budget: null,
        confirmed: confirmPlan(plan.trial),
        goal: hostTask.title
      })
      if (!registered.ok) throw new Error('宿主运行应当能登记')
      const hostBefore = fx.store.getTask(hostTask.id)
      reopenWorkflowTaskForAdvance(fx.store, getWorkflowRun(fx.store, hostRunId)!)()
      expect(fx.store.getTask(hostTask.id)).toEqual(hostBefore)
    } finally {
      fx.dispose()
    }
  })

  it('审批决定入口：提交决定之前先把任务放回进行中，决定没被接受就停回原状', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '决定入口')
      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      // 记下这期间任务到过哪些状态
      const seen: Array<string | undefined> = []
      const originalTransition = fx.store.transitionTask.bind(fx.store)
      fx.store.transitionTask = ((input: Parameters<typeof originalTransition>[0]) => {
        const after = originalTransition(input)
        seen.push(after.status)
        return after
      }) as typeof fx.store.transitionTask

      // 条目并不在等决定：协调器拒绝。提交之前任务被放回进行中，拒绝之后停回原状。
      // 决定入口只转达确认卡上人的裁决（05D D4 复审修正 D4-01）：先给这个条目一张「人已批准」的卡
      const itemId = listWorkflowItems(fx.store, started.runId)[0]!.itemId
      const card = approvedDecisionCard(fx, started.runId, itemId, task.id)
      const outcome = await bot.toolHandlers.workflowDecision(fx.projectId, {
        runId: started.runId,
        itemId,
        approvalId: card.id
      })
      expect(outcome.status).toBe('rejected')
      expect(seen).toEqual(['running', 'failed'])
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('补查只重试还处在进行中的任务：任务已取消的把启动记录标成失败，留在待办的原样留着', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const cancelledTask = workflowTask(fx, '已取消')
      const cancelled = craftStart(fx, cancelledTask, { registered: false })
      fx.store.transitionTask({ taskId: cancelledTask.id, toStatus: 'running', actor: 'bot', reason: '测试：认领' })
      fx.store.transitionTask({ taskId: cancelledTask.id, toStatus: 'cancelled', actor: 'user', reason: '测试：取消' })
      // 认领被守卫挡下：任务还在待办，这一行没有登记任何运行
      const todoTask = workflowTask(fx, '认领被挡下')
      const todo = craftStart(fx, todoTask, { registered: false })

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      expect(result).toEqual({ registered: 0, retried: 0, failed: 1 })
      expect(getWorkflowTaskStart(fx.store, cancelled.recordId)?.state).toBe('failed')
      expect(getWorkflowTaskStart(fx.store, todo.recordId)?.state).toBe('claiming')
      expect(fx.store.getTask(todoTask.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('已经启动过的任务不会再被认领：任务不在待开始时启动被拒，不另起运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_TASK_NOT_STARTABLE' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('上游还没完成的工作流任务不被启动；上游完成之后才启动', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      // 上游是一张没有自动执行器的待办任务（人工步骤）
      const upstream = fx.store.createTask({
        projectId: fx.projectId,
        title: '上游：人工步骤',
        taskType: 'general',
        agentRole: 'research'
      })
      const downstream = fx.store.createTask({
        projectId: fx.projectId,
        title: '下游：工作流简报',
        taskType: 'general',
        agentRole: 'research',
        parentTaskId: upstream.id,
        execution: workflowExecution()
      })
      const started: string[] = []
      const ctx = loopContext(fx, {
        startWorkflow: (taskId) => {
          started.push(taskId)
          return startWorkflowTask(fx.store, taskId, fx.deps)
        }
      })
      await runWorkflowLoop(ctx)
      expect(started).toEqual([])
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(fx.store.getTask(downstream.id)?.status).toBe('todo')

      // 上游被人工确认完成之后才启动
      fx.store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '测试：人工完成' })
      await runWorkflowLoop(ctx)
      expect(started).toEqual([downstream.id])
      expect(listWorkflowRuns(fx.store).map((run) => run.taskId)).toEqual([downstream.id])
      expect(fx.store.getTask(downstream.id)?.status).toBe('running')
    } finally {
      fx.dispose()
    }
  })

  it('通用执行器仍然不接手工作流任务：不建 Agent Run、不改任务状态', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      await expect(runTaskExecutor({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        taskId: task.id
      })).rejects.toThrow('只能由 Project Loop 的工作流启动路径启动')
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(fx.store.listAgentRuns(task.id)).toHaveLength(0)
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('计划与运行是两次核对：确认之后内容变得不合规，启动前重新核对拦下，零运行零启动记录', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      // 确认之后内容被直接改库换成超长字面量（计划入口不允许，只会来自直接改库）
      fx.store.db
        .prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...task.execution, workflow: { ...task.execution!.workflow!, bindings: { source: { from: 'literal', value: 'x'.repeat(20 * 1024) } } } }), task.id)
      const outcome = startWorkflowTask(fx.store, task.id, fx.deps)
      if (outcome.kind !== 'rejected') throw new Error('重新核对不通过时应当被拒')
      expect(outcome.code).toBe('WORKFLOW_PLAN_CHANGED')
      expect(outcome.reason).toContain('启动前重新核对没有通过')
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(listClaimingWorkflowTaskStarts(fx.store, fx.projectId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('认领之后中断、但任务内容变了：原来的启动记录不能沿用，标成失败并停下等人处理，不登记运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task, { registered: false })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      fx.store.db
        .prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...task.execution, workflow: { ...task.execution!.workflow!, bindings: { source: { from: 'literal', value: '中断之后被改过的材料' } } } }), task.id)

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      expect(result).toMatchObject({ registered: 0, retried: 0, failed: 1 })
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      // 原因写明是内容变了，不是登记时才被协调器拒绝
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)).toMatchObject({
        state: 'failed',
        failureReason: expect.stringContaining('任务内容与认领时不一致')
      })
      expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('取消任务只动还没结束的运行：已经结束的历史运行不给取消意图', () => {
    const fx = setup()
    try {
      const task = workflowTask(fx)
      const ended = craftStart(fx, task)
      for (const itemId of ended.itemIds) updateWorkflowItemState(fx.store, ended.runId, itemId, 'completed')
      const live = craftStart(fx, task, { attempt: 2 })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })

      fx.store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: '测试：用户取消' })
      expect(getWorkflowRun(fx.store, ended.runId)?.cancelRequestedAt).toBeNull()
      expect(getWorkflowRun(fx.store, live.runId)?.cancelRequestedAt).not.toBeNull()
    } finally {
      fx.dispose()
    }
  })

  it('状态回写 · 没人在推进的运行不把任务从「需要你处理」拉回进行中', () => {
    const fx = setup()
    try {
      const task = runningTaskWithRun(fx)
      fx.store.transitionTask({
        taskId: task.task.id, toStatus: 'needs_you', actor: 'user', reason: '测试：先停下', bypassReason: '测试'
      })
      // 没有本进程的协调器在推进这个运行（重启之后的形态）
      disposeProjectWorkflowHost(fx.store)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.task.id)?.status).toBe('needs_you')
    } finally {
      fx.dispose()
    }
  })

  it('状态回写不碰待办中的任务：待办归启动路径', () => {
    const fx = setup()
    try {
      const task = workflowTask(fx)
      const crafted = craftStart(fx, task)
      for (const itemId of crafted.itemIds) updateWorkflowItemState(fx.store, crafted.runId, itemId, 'completed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(needsYouCards(fx, task.id)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('Bot 运行时端到端：恢复执行启动循环 → 工作流任务被启动并在后台跑完 → 停靠后回写状态、循环被唤醒', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '端到端')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      await bot.act(fx.projectId, message.id, message.actions[0]!.id)

      await waitFor(() => listWorkflowRuns(fx.store).length === 1)
      const run = listWorkflowRuns(fx.store)[0]!
      await waitFor(() => workflowRunBatchStatus(fx.store, run.id) === 'succeeded')
      expect(run.taskId).toBe(task.id)
      // 停靠之后循环被唤醒、状态回写：交付登记齐了，任务进待验收并发「待验收」卡；没有第二次启动
      await waitFor(() =>
        fx.store.listBotMessages(fx.projectId).some(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      )
      expect(fx.store.getTask(task.id)?.status).toBe('review')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(
        fx.store.listBotMessages(fx.projectId).filter(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      ).toHaveLength(1)
      // 成功之后循环被唤醒时不会再把它当成待启动的任务，也不给待验收任务发第二张指引卡
      expect(fx.store.listBotMessages(fx.projectId).some(({ text }) => text.includes('工作流没有启动'))).toBe(false)
    } finally {
      fx.dispose()
    }
  })

  it('Bot 运行时：循环开始时补扫重启前漏掉的停靠', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      // 重启前漏掉的停靠：运行已经失败，任务还停在 running；这个运行不在本进程里，停靠不会再通知任何人
      const failedTask = runningTaskWithRun(fx)
      for (const itemId of failedTask.itemIds) updateWorkflowItemState(fx.store, failedTask.runId, itemId, 'failed')

      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      await bot.act(fx.projectId, message.id, message.actions[0]!.id)

      // 循环一开始就补上了：任务转 failed，补了一张卡；没有新的运行
      expect(fx.store.getTask(failedTask.task.id)?.status).toBe('failed')
      expect(needsYouCards(fx, failedTask.task.id).filter(({ text }) => text.includes('工作流执行失败'))).toHaveLength(1)
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('Bot 运行时：循环开始时补查认领后没登记完的启动', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      // 认领之后、登记之前中断：启动记录停在 claiming，任务停在 running
      const interrupted = workflowTask(fx, '中断的启动')
      const crafted = craftStart(fx, interrupted, { registered: false })
      fx.store.transitionTask({ taskId: interrupted.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })

      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      await bot.act(fx.projectId, message.id, message.actions[0]!.id)

      // 用的是原来的那一行启动记录，只登记一个运行，在后台跑完
      await waitFor(() =>
        listWorkflowRuns(fx.store).some((run) => run.requestId === crafted.recordId && workflowRunBatchStatus(fx.store, run.id) === 'succeeded')
      )
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)?.state).toBe('registered')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      // D3：补查的运行在后台跑完之后，交付登记齐，任务进待验收（不再是保持进行中）
      await waitFor(() => fx.store.getTask(interrupted.id)?.status === 'review')
    } finally {
      fx.dispose()
    }
  })

  it('运行在循环还忙着的时候停靠：回写与「待验收」卡立即发生，不等这一轮循环结束（D3 起含交付登记）', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup()
    let acting: Promise<unknown> | undefined
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, 'A：工作流简报')
      plainTask(fx, 'B：跑得久的普通任务')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps,
        // B 把这一轮循环卡住：它回来之前循环不会再开始下一轮
        runTask: async ({ taskId }) => {
          await gate
          fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
          return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-b', status: 'done' } as unknown as AgentRun }
        }
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      acting = bot.act(fx.projectId, message.id, message.actions[0]!.id)

      // 循环还卡在 B 上，工作流已经在后台停靠：停靠回写立即发生——交付登记、进待验收、发「待验收」卡
      await waitFor(() => listWorkflowRuns(fx.store).length === 1)
      const run = listWorkflowRuns(fx.store)[0]!
      await waitFor(() => workflowRunBatchStatus(fx.store, run.id) === 'succeeded')
      await waitFor(() =>
        fx.store.listBotMessages(fx.projectId).some(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      )
      expect(fx.store.getTask(task.id)?.status).toBe('review')
      // A 还在待验收、没人签收：不解锁下游；循环还被 B 占着（B 还没跑完，也没有别的新启动）
      expect(fx.store.listTasks(fx.projectId).find(({ title }) => title.startsWith('B'))?.status).toBe('todo')
      // 循环放开之后没有第二次启动，「待验收」卡只有一张
      release()
      await acting
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(
        fx.store.listBotMessages(fx.projectId).filter(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      ).toHaveLength(1)
    } finally {
      release()
      await acting?.catch(() => undefined)
      fx.dispose()
    }
  })

  it('重复启动被识别为同一次时不重复发「已启动」提示，也不新建运行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      // 上一次启动还在途；别处把这张卡又看成了待办
      const live = craftStart(fx, task)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id)

      await runWorkflowLoop(
        loopContext(fx, { startWorkflow: (taskId) => startWorkflowTask(fx.store, taskId, fx.deps) })
      )
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(getWorkflowTaskStart(fx.store, live.recordId)).toMatchObject({ state: 'registered', runId: live.runId })
      expect(
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'progress' && m.text.includes('已启动'))
      ).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('任务换过内容之后：「最近的一次启动」按写入先后算——新内容的运行还在途时，重复启动拿回原运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '换过内容的任务')
      // 旧内容启动过两次（第 2 次的次数更大），都已结束
      const old1 = craftStart(fx, task, { attempt: 1 })
      for (const itemId of old1.itemIds) updateWorkflowItemState(fx.store, old1.runId, itemId, 'completed')
      const old2 = craftStart(fx, task, { attempt: 2 })
      for (const itemId of old2.itemIds) updateWorkflowItemState(fx.store, old2.runId, itemId, 'failed')
      // 任务内容换掉之后的第 1 次启动：次数小、但最近，运行还在途
      fx.store.db
        .prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(
          JSON.stringify({
            ...task.execution,
            workflow: { ...task.execution!.workflow!, bindings: { source: { from: 'literal', value: '换过的材料' } } }
          }),
          task.id
        )
      const newest = craftStart(fx, fx.store.getTask(task.id)!, { attempt: 1, runTag: 'new' })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
      // 别处又把这张卡看成待办，再启动一次
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id)

      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', runId: newest.runId, deduplicated: true })
      expect(listWorkflowRuns(fx.store)).toHaveLength(3)
      expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts').get()).toMatchObject({ n: 3 })
      expect(fx.store.getTask(task.id)?.status).toBe('running')
    } finally {
      fx.dispose()
    }
  })

  it('手动启动入口（bot.startWorkflowTask）：与循环同一条启动路径——登记后返回关联、停靠后回写；重复启动与没装配依赖时如实拒绝', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '手动启动')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })

      const started = bot.startWorkflowTask(task.id)
      expect(started).toMatchObject({ kind: 'workflow_accepted', taskId: task.id, deduplicated: false })
      const runId = started.kind === 'workflow_accepted' ? started.runId : ''
      expect(listWorkflowRuns(fx.store).map((run) => run.id)).toEqual([runId])
      expect(fx.store.getTask(task.id)?.status).toBe('running')
      // 手动启动的运行停靠之后同样回写状态、唤醒循环：交付登记齐了进待验收
      await waitFor(() =>
        fx.store.listBotMessages(fx.projectId).some(({ kind, text }) => kind === 'needs_you' && text.includes('待验收'))
      )

      // 任务不在待开始：再启动被拒，不另起运行
      expect(bot.startWorkflowTask(task.id)).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_TASK_NOT_STARTABLE' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)

      // 宿主没有装配 Workflow 依赖：如实拒绝，不降级给通用执行器（不新建 AgentRun）
      const agentRunsBefore = fx.store.listAgentRuns(task.id).length
      const bare = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => []
      })
      expect(bare.startWorkflowTask(task.id)).toMatchObject({
        kind: 'rejected',
        code: 'WORKFLOW_START_REJECTED',
        reason: '宿主没有装配 Workflow 执行依赖'
      })
      expect(fx.store.listAgentRuns(task.id)).toHaveLength(agentRunsBefore)
    } finally {
      fx.dispose()
    }
  })

  it('管家工具取消运行：在途调用返回后批次变成已取消，状态回写、任务停在「需要你处理」', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    let acting: Promise<unknown> | undefined
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '管家取消')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
      acting = bot.act(fx.projectId, message.id, message.actions[0]!.id)
      await waitFor(() => listWorkflowRuns(fx.store).length === 1 && allPrompts(fx).length === 1)
      const run = listWorkflowRuns(fx.store)[0]!

      const cancelled = await bot.toolHandlers.workflowCancel(fx.projectId, { runId: run.id })
      expect(cancelled.status).toBe('cancel_requested')
      // 在途调用还没返回：批次是取消中，任务还在进行中
      expect(workflowRunBatchStatus(fx.store, run.id)).toBe('cancelling')
      expect(fx.store.getTask(task.id)?.status).toBe('running')

      release()
      await waitFor(() => workflowRunBatchStatus(fx.store, run.id) === 'cancelled')
      // 停靠之后回写：任务停在「需要你处理」，卡片说明费用与产物保留；没有成功的卡
      await waitFor(() => fx.store.getTask(task.id)?.status === 'needs_you')
      expect(needsYouCards(fx, task.id).some(({ text }) => text.includes('工作流已取消'))).toBe(true)
      expect(
        fx.store.listBotMessages(fx.projectId).some(({ kind, text }) => kind === 'progress' && text.includes('运行成功'))
      ).toBe(false)
    } finally {
      release()
      await acting?.catch(() => undefined)
      fx.dispose()
    }
  })

  it('生产装配：经 IPC 走到工作流启动路径——开关、就绪度、补查与手动启动，零 Agent 调用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d2-prod-'))
    tempDirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'empty-skills')
    })
    const store = runtime.store
    const call = async (method: string, params: unknown) =>
      runtime.handleRequest({ id: newId('d2req'), method, params })
    try {
      const project = store.createProject({ name: '05D D2 生产装配', category: 'SaaS' })
      const projectId = project.id
      const cardsOf = (taskId: string) =>
        store
          .listBotMessages(projectId)
          .filter((m) => m.kind === 'needs_you' && m.taskId === taskId)
          .map((m) => m.text)
      const resume = async (): Promise<void> => {
        const message = appendBotText(store, projectId, '继续推进任务', [resumeAction()])
        const res = await call(IPC_CHANNELS.BOT_ACT, {
          projectId,
          messageId: message.id,
          actionId: message.actions[0]!.id
        })
        if (!res.ok) throw new Error(String(res.error))
      }
      const makeTask = (title: string) =>
        store.createTask({
          projectId,
          title,
          taskType: 'general',
          agentRole: 'research',
          execution: workflowExecution()
        })

      // 开关关闭：循环说明怎么打开；手动启动被拒，说的是同一个原因（三种参数形状都走到启动路径）
      process.env[WORKFLOW_KIT_START_ENV] = '0'
      const off = makeTask('开关关闭')
      await resume()
      expect(store.getTask(off.id)?.status).toBe('todo')
      expect(cardsOf(off.id)).toHaveLength(1)
      expect(cardsOf(off.id)[0]).toContain('工作流启动未启用')
      for (const params of [off.id, [off.id, { triggeredBy: 'user' }], { taskId: off.id, triggeredBy: 'user' }]) {
        const manual = await call(IPC_CHANNELS.TASKS_RUN_EXECUTOR, params)
        expect(manual.ok).toBe(false)
        expect(manual.error).toContain('工作流启动未启用')
      }

      // 开关打开，但还没有确认费用授权、也没有验证过的 Runtime：逐项说明缺什么，不建运行
      process.env[WORKFLOW_KIT_START_ENV] = '1'
      const unready = makeTask('未就绪')
      await resume()
      expect(store.getTask(unready.id)?.status).toBe('todo')
      expect(cardsOf(unready.id)[0]).toContain('现在不能启动')
      const manualUnready = await call(IPC_CHANNELS.TASKS_RUN_EXECUTOR, { taskId: unready.id, triggeredBy: 'user' })
      expect(manualUnready.ok).toBe(false)
      expect(manualUnready.error).toContain('现在不能启动')
      expect(listWorkflowRuns(store)).toHaveLength(0)

      // 认领之后、登记之前中断（运行其实已经登记）：循环开始时补查只补关联，不派发
      const interrupted = makeTask('中断的启动')
      const crafted = craftStart({ store, projectId }, interrupted)
      store.transitionTask({ taskId: interrupted.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      store.db
        .prepare("UPDATE workflow_task_starts SET state = 'claiming', run_id = NULL WHERE id = ?")
        .run(crafted.recordId)
      await resume()
      expect(getWorkflowTaskStart(store, crafted.recordId)).toMatchObject({
        state: 'registered',
        runId: crafted.runId
      })
      // 不在待开始的任务，手动启动被拒
      const manualRunning = await call(IPC_CHANNELS.TASKS_RUN_EXECUTOR, { taskId: interrupted.id })
      expect(manualRunning.ok).toBe(false)
      expect(manualRunning.error).toContain('只有待开始')

      // 手动启动同样先过就绪度：没有已验证的 Runtime 就不登记，原因与处理办法一起带回
      const manualUnreadyAgain = await call(IPC_CHANNELS.TASKS_RUN_EXECUTOR, unready.id)
      expect(manualUnreadyAgain.ok).toBe(false)
      expect(manualUnreadyAgain.error).toContain('现在不能启动')
      expect(listWorkflowRuns(store)).toHaveLength(1)
    } finally {
      delete process.env[WORKFLOW_KIT_START_ENV]
      store.close()
    }
  })
})

describe('05D D2 · 复审修正（D2-01 / D2-02 / D2-03 / D2-04 / D2-05）', () => {
  beforeEach(() => {
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    delete process.env[WORKFLOW_KIT_START_ENV]
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })

  const startRecordCount = (fx: Fixture): number =>
    Number((fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts').get() as { n: number }).n)

  /** 上游是一张没有自动执行器的人工步骤，下游是依赖它的工作流任务。 */
  function upstreamAndDownstream(fx: Fixture): { upstream: Task; downstream: Task } {
    const upstream = fx.store.createTask({
      projectId: fx.projectId,
      title: '上游：准备研究资料',
      taskType: 'general',
      agentRole: 'research'
    })
    const downstream = fx.store.createTask({
      projectId: fx.projectId,
      title: '下游：工作流生成报告',
      taskType: 'general',
      agentRole: 'research',
      parentTaskId: upstream.id,
      execution: workflowExecution()
    })
    return { upstream, downstream }
  }

  type BillingMode = 'free' | 'subscription' | 'pay_as_you_go'

  /** 三种计费方式下的已验证 Runtime。 */
  function confirmBilling(fx: Fixture, mode: BillingMode): void {
    if (mode === 'free') {
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0
      })
    } else if (mode === 'subscription') {
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        subscriptionSource: 'seat-plan'
      })
    } else {
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
    }
    seedVerified(fx)
  }

  /** 跑出一次「调用已经发出、结果不明」的失败：驱动在调用之后返回不可解析的内容。 */
  async function runIntoUnknownCall(fx: Fixture, title: string): Promise<{ task: Task; runId: string }> {
    const task = workflowTask(fx, title)
    const started = startWorkflowTask(fx.store, task.id, fx.deps)
    if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
    await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'failed')
    syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
    expect(fx.store.getTask(task.id)?.status).toBe('failed')
    return { task, runId: started.runId }
  }

  it('D2-01 上游没完成时手动启动被拒：不建运行、不调用 Agent、不写启动记录；上游完成后同一条路径放行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const { upstream, downstream } = upstreamAndDownstream(fx)
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })

      const refused = bot.startWorkflowTask(downstream.id)
      expect(refused).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_UPSTREAM_PENDING' })
      if (refused.kind === 'rejected') expect(refused.reason).toContain('等待上游任务')
      expect(fx.store.getTask(downstream.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(startRecordCount(fx)).toBe(0)
      expect(allPrompts(fx)).toHaveLength(0)

      // 上游被人工确认完成之后：同一条路径放行
      fx.store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '测试：人工完成' })
      const accepted = bot.startWorkflowTask(downstream.id)
      expect(accepted).toMatchObject({ kind: 'workflow_accepted', taskId: downstream.id })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      // 放行之后的运行在后台跑完，再结束用例
      if (accepted.kind !== 'workflow_accepted') throw new Error('上游完成后应当放行')
      await waitFor(() => workflowRunBatchStatus(fx.store, accepted.runId) === 'succeeded')
    } finally {
      fx.dispose()
    }
  }, 10_000)

  it('D2-01 上游在运行失败之后又回到未完成：「重新执行」不得再启动', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const { upstream, downstream } = upstreamAndDownstream(fx)
      fx.store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '测试：人工完成' })
      const first = startWorkflowTask(fx.store, downstream.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(downstream.id)?.status).toBe('failed')

      // 上游被重新打开（比如资料要改），下游这时点「重新执行」：任务回到待办，循环不启动它
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(upstream.id)
      fx.store.transitionTask({ taskId: downstream.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const ran: string[] = []
      await runWorkflowLoop(
        loopContext(fx, {
          startWorkflow: (taskId) => {
            ran.push(taskId)
            return startWorkflowTask(fx.store, taskId, fx.deps)
          }
        })
      )
      expect(ran).toEqual([])
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(fx.store.getTask(downstream.id)?.status).toBe('todo')
      // 即使有人绕过循环直接启动，也被同一条路径拒绝
      const direct = startWorkflowTask(fx.store, downstream.id, fx.deps)
      expect(direct).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_UPSTREAM_PENDING' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(startRecordCount(fx)).toBe(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-01 补查要重新登记运行之前同样核对依赖：上游已回到未完成时标成失败、停下等人处理，不建运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const { upstream, downstream } = upstreamAndDownstream(fx)
      fx.store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '测试：人工完成' })
      // 认领之后、登记之前中断；这期间上游被重新打开
      const crafted = craftStart(fx, downstream, { registered: false })
      fx.store.transitionTask({ taskId: downstream.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(upstream.id)

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      expect(result).toEqual({ registered: 0, retried: 0, failed: 1 })
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)).toMatchObject({
        state: 'failed',
        failureReason: expect.stringContaining('等待上游任务')
      })
      expect(fx.store.getTask(downstream.id)?.status).toBe('needs_you')
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2-01 上游在运行失败之后被重新打开：按条目重试也不派出新的调用', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const { upstream, downstream } = upstreamAndDownstream(fx)
      fx.store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '测试：人工完成' })
      const first = startWorkflowTask(fx.store, downstream.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(downstream.id)?.status).toBe('failed')

      // 上游被重新打开；授权恢复之后按条目重试这笔「调用前被拒」的失败：不派发
      fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(upstream.id)
      readyRuntime(fx)
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const item = listWorkflowItems(fx.store, first.runId)[0]!
      const refused = await bot.toolHandlers.workflowRetry(fx.projectId, { runId: first.runId, itemId: item.itemId })
      expect(refused).toMatchObject({ status: 'error' })
      if (refused.status === 'error') expect(refused.reason).toContain('等待上游任务')
      expect(allPrompts(fx)).toHaveLength(0)
      expect(fx.store.getTask(downstream.id)?.status).toBe('failed')
      expect(workflowRunBatchStatus(fx.store, first.runId)).toBe('failed')
      // 决定入口同理（带一张「人已批准」的确认卡：上游被重新打开时照样不派发）
      const decisionCard = approvedDecisionCard(fx, first.runId, item.itemId, downstream.id)
      const decision = await bot.toolHandlers.workflowDecision(fx.projectId, {
        runId: first.runId,
        itemId: item.itemId,
        approvalId: decisionCard.id
      })
      expect(decision).toMatchObject({ status: 'error' })
      if (decision.status === 'error') expect(decision.reason).toContain('等待上游任务')
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2-02 四张启动不了的工作流卡不挡住普通任务：普通任务照常完成，说明卡按额度发、已提示过的不重复占额度', async () => {
    process.env[WORKFLOW_KIT_START_ENV] = '0'
    const fx = setup()
    try {
      for (const n of [1, 2, 3, 4]) workflowTask(fx, `工作流 ${n}`)
      const plain = plainTask(fx, '普通任务')
      const ran: string[] = []
      const runTask = async ({ taskId }: { taskId: string }) => {
        ran.push(taskId)
        fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
        return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-plain', status: 'done' } as unknown as AgentRun }
      }
      const ctx = loopContext(fx, { runTask })
      const startCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('工作流没有启动'))

      // 第一轮：普通任务照常跑完；说明卡只发前 3 张
      await runWorkflowLoop(ctx)
      expect(ran).toEqual([plain.id])
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      expect(startCards()).toHaveLength(3)
      // 第二轮：前 3 张已经提示过、不重复占额度，第 4 张这时才提示
      await runWorkflowLoop(ctx)
      expect(startCards()).toHaveLength(4)
      // 第三轮：不再增加，循环正常结束
      await runWorkflowLoop(ctx)
      expect(startCards()).toHaveLength(4)
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
      for (const task of fx.store.listTasks(fx.projectId).filter((t) => t.title.startsWith('工作流'))) {
        expect(task.status).toBe('todo')
      }
    } finally {
      fx.dispose()
    }
  })

  it('D2-02 开关打开但 Runtime 没验证时同理：四张启动不了的工作流卡不挡住普通任务', async () => {
    const fx = setup()
    try {
      // 没有确认费用授权、也没有验证过的 Runtime：启动不了
      for (const n of [1, 2, 3, 4]) workflowTask(fx, `工作流 ${n}`)
      const plain = plainTask(fx, '普通任务')
      const ran: string[] = []
      await runWorkflowLoop(
        loopContext(fx, {
          startWorkflow: (taskId) => startWorkflowTask(fx.store, taskId, fx.deps),
          runTask: async ({ taskId }) => {
            ran.push(taskId)
            fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
            return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-plain', status: 'done' } as unknown as AgentRun }
          }
        })
      )
      expect(ran).toEqual([plain.id])
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2-02 连续恢复执行：四张启动不了的工作流卡不挡住普通任务（经 Bot 运行时）', async () => {
    process.env[WORKFLOW_KIT_START_ENV] = '0'
    const fx = setup()
    try {
      for (const n of [1, 2, 3, 4]) workflowTask(fx, `工作流 ${n}`)
      const plain = plainTask(fx, '普通任务')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps,
        runTask: async ({ taskId }) => {
          fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
          return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-plain', status: 'done' } as unknown as AgentRun }
        }
      })
      const resume = async (): Promise<void> => {
        const message = appendBotText(fx.store, fx.projectId, '继续推进任务', [resumeAction()])
        await bot.act(fx.projectId, message.id, message.actions[0]!.id)
      }
      await resume()
      // 第一次恢复：普通任务已经完成
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      const startCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('工作流没有启动'))
      expect(startCards().length).toBeGreaterThanOrEqual(3)
      await resume()
      await resume()
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      // 四张卡都提示过，且不重复
      expect(startCards()).toHaveLength(4)
      expect(listWorkflowRuns(fx.store)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2-02 启动被拒、任务停下等人处理的工作流卡也一样：四张停下之后普通任务照常执行，卡按额度发', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const parked: Task[] = []
      for (const n of [1, 2, 3, 4]) {
        const task = workflowTask(fx, `冲突 ${n}`)
        // 上一次启动还在途，任务内容却变了：再启动按请求冲突被拒，任务停下等人处理
        craftStart(fx, task)
        fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
        fx.store.db
          .prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
          .run(
            JSON.stringify({
              ...task.execution,
              workflow: { ...task.execution!.workflow!, bindings: { source: { from: 'literal', value: `换过的材料 ${n}` } } }
            }),
            task.id
          )
        fx.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(task.id)
        parked.push(task)
      }
      const plain = plainTask(fx, '普通任务')
      const ran: string[] = []
      await runWorkflowLoop(
        loopContext(fx, {
          startWorkflow: (taskId) => startWorkflowTask(fx.store, taskId, fx.deps),
          runTask: async ({ taskId }) => {
            ran.push(taskId)
            fx.store.transitionTask({ taskId, toStatus: 'done', actor: 'bot', reason: '测试：普通任务完成' })
            return { task: fx.store.getTask(taskId)!, run: { id: 'agent-run-plain', status: 'done' } as unknown as AgentRun }
          }
        })
      )
      expect(ran).toEqual([plain.id])
      expect(fx.store.getTask(plain.id)?.status).toBe('done')
      for (const task of parked) expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
      // 这一轮只发 3 张「工作流启动被拒」的卡，第 4 张停下但没有卡
      const parkedCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('工作流启动被拒'))
      expect(parkedCards()).toHaveLength(3)
      expect(allPrompts(fx)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2-03 宿主销毁之后，同一个失败状态不重复发卡、不重复发 Manager 事件', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '失败之后宿主重建')
      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'failed')
      const events: string[] = []
      const context = () => ({
        store: fx.store,
        projectId: fx.projectId,
        workflowHostDeps: fx.deps,
        emitManagerEvent: (event: { eventId: string }) => events.push(event.eventId)
      })
      const failedCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('工作流执行失败'))

      syncWorkflowRuns(context())
      expect(failedCards()).toHaveLength(1)
      expect(events).toHaveLength(1)

      // 宿主销毁：没有装配时按「只有库里的投影」回写
      disposeProjectWorkflowHost(fx.store)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      // 宿主重建：运行不在新协调器的内存里
      syncWorkflowRuns(context())
      expect(failedCards()).toHaveLength(1)
      expect(events).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-03 宿主销毁之后，同一个成功状态不重复发成功卡', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '成功之后宿主重建')
      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'succeeded')
      // D3 起「成功」的卡片是待验收卡（needs_you）：宿主销毁与重建之后同一状态不重复发
      const successCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('待验收'))
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(successCards()).toHaveLength(1)

      disposeProjectWorkflowHost(fx.store)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(successCards()).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-03 恢复提示单独去重：在途的运行变成没人推进时只发一张「需要恢复或对账」，之后不再重复', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '在途时宿主重建')
      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
      // 运行还在推进：不发恢复提示
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      const recoveryCards = () =>
        fx.store.listBotMessages(fx.projectId).filter((m) => m.kind === 'needs_you' && m.text.includes('需要恢复或对账'))
      expect(recoveryCards()).toHaveLength(0)

      // 宿主销毁之后这个运行没人推进：一张恢复提示；再扫不重复
      disposeProjectWorkflowHost(fx.store)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      expect(recoveryCards()).toHaveLength(1)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      // 扫到第三、第四次仍是一张：「恢复提示已发」的记号不会被中间那次扫描冲掉
      expect(recoveryCards()).toHaveLength(1)
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId })
      expect(recoveryCards()).toHaveLength(1)
      expect(fx.store.getTask(task.id)?.status).toBe('running')
    } finally {
      fx.dispose()
    }
  })

  it.each<BillingMode>(['free', 'subscription', 'pay_as_you_go'])(
    'D2-04 %s：调用发出后结果不明，整项「重新执行」也被拒——不另起运行、不再调用 Agent',
    async (mode) => {
      const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
      try {
        confirmBilling(fx, mode)
        const { task } = await runIntoUnknownCall(fx, `${mode}：结果不明`)
        expect(allPrompts(fx)).toHaveLength(1)

        // 失败卡如实说明：核实或对账之前两种重试都不会发起调用，卡上不再给「重新执行」
        const card = fx.store
          .listBotMessages(fx.projectId)
          .find((m) => m.kind === 'needs_you' && m.taskId === task.id && m.text.includes('工作流执行失败'))
        if (!card) throw new Error('应当有一张失败卡')
        expect(card.text).toContain('结果不明')
        expect(card.text).toContain('重新执行')
        expect(card.actions.some((action) => action.type === 'rerun_task')).toBe(false)

        // 用户仍把任务放回待办再启动（「重新执行」走的同一条路径）
        fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
        const again = startWorkflowTask(fx.store, task.id, fx.deps)
        expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
        if (again.kind === 'rejected') expect(again.reason).toContain('结果不明')
        expect(listWorkflowRuns(fx.store)).toHaveLength(1)
        expect(startRecordCount(fx)).toBe(1)
        expect(allPrompts(fx)).toHaveLength(1)
        expect(fx.store.getTask(task.id)?.status).toBe('todo')
        if (mode === 'pay_as_you_go') {
          expect(listProductionReservations(fx.store, fx.projectId, { taskId: task.id })).toHaveLength(1)
        }
      } finally {
        fx.dispose()
      }
    }
  )

  it('D2-04 「重新执行」按钮走的也是同一条路径：任务回到待办后循环不启动它，如实发一张说明卡', async () => {
    const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
    try {
      readyRuntime(fx)
      const { task } = await runIntoUnknownCall(fx, '重新执行按钮')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      const message = appendBotText(fx.store, fx.projectId, '重新执行', [rerunTaskAction(task.id)])
      await bot.act(fx.projectId, message.id, message.actions[0]!.id)
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(startRecordCount(fx)).toBe(1)
      expect(allPrompts(fx)).toHaveLength(1)
      const card = fx.store
        .listBotMessages(fx.projectId)
        .find((m) => m.kind === 'needs_you' && m.taskId === task.id && m.text.includes('工作流没有启动'))
      expect(card?.text).toContain('结果不明')
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 明确没有发出的调用不算结果不明：调用前被拒的失败，授权恢复后「重新执行」照常放行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '调用前被拒')
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      expect(allPrompts(fx)).toHaveLength(0)

      readyRuntime(fx)
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })
      if (again.kind === 'workflow_accepted') {
        expect(again.runId).not.toBe(first.runId)
        await waitFor(() => workflowRunBatchStatus(fx.store, again.runId) === 'succeeded')
      }
      expect(listWorkflowRuns(fx.store)).toHaveLength(2)
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 按量付费：调用发出之前被拒不会留下预占，「重新执行」照常放行', async () => {
    const fx = setup()
    try {
      confirmBilling(fx, 'pay_as_you_go')
      const task = workflowTask(fx, '按量付费：调用前被拒')
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      expect(allPrompts(fx)).toHaveLength(0)
      expect(listProductionReservations(fx.store, fx.projectId, { taskId: task.id })).toHaveLength(0)

      confirmBilling(fx, 'pay_as_you_go')
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })
      expect(listWorkflowRuns(fx.store)).toHaveLength(2)
      if (again.kind === 'workflow_accepted') {
        await waitFor(() => workflowRunBatchStatus(fx.store, again.runId) === 'succeeded')
      }
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 按量付费：会话打开失败时预占建过又按「未扣费」释放——这笔调用明确没有发出，「重新执行」照常放行', async () => {
    const fx = setup()
    try {
      confirmBilling(fx, 'pay_as_you_go')
      fx.flags.openFailures = 1
      const task = workflowTask(fx, '会话打开失败')
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'failed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(fx.store.getTask(task.id)?.status).toBe('failed')
      expect(allPrompts(fx)).toHaveLength(0)
      // 预占建过（费用闸门在会话之前），会话没打开、提示词没有发出：按明确未扣费释放，没有凭证
      expect(
        listProductionReservations(fx.store, fx.projectId, { taskId: task.id }).map((reservation) => [
          reservation.status,
          reservation.receiptId
        ])
      ).toEqual([['released', null]])
      expect(workflowUnknownCalls(fx.store, fx.store.getTask(task.id)!, fx.deps)).toEqual([])

      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })
      if (again.kind === 'workflow_accepted') {
        await waitFor(() => workflowRunBatchStatus(fx.store, again.runId) === 'succeeded')
      }
      expect(listWorkflowRuns(fx.store)).toHaveLength(2)
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 按量付费：已经结清的预占不算结果不明——上一次运行成功之后重新执行照常放行', async () => {
    const fx = setup()
    try {
      confirmBilling(fx, 'pay_as_you_go')
      const task = workflowTask(fx, '按量付费：成功后重跑')
      const first = startWorkflowTask(fx.store, task.id, fx.deps)
      if (first.kind !== 'workflow_accepted') throw new Error(first.reason)
      await waitFor(() => workflowRunBatchStatus(fx.store, first.runId) === 'succeeded')
      // 回来了的调用：预占上挂着凭证（金额可能未知），不算结果不明
      const settled = listProductionReservations(fx.store, fx.projectId, { taskId: task.id })
      expect(settled.length).toBeGreaterThan(0)
      expect(settled.every((reservation) => reservation.receiptId !== null)).toBe(true)

      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })
      expect(listWorkflowRuns(fx.store)).toHaveLength(2)
      if (again.kind === 'workflow_accepted') {
        await waitFor(() => workflowRunBatchStatus(fx.store, again.runId) === 'succeeded')
      }
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 按量付费：宿主重建之后内存里的意图没了，落库的预占（没有凭证）仍然拦住重新执行', async () => {
    // 调用发出之后会话报错、没有回来：预占留着、没有凭证
    const fx = setup(() => {
      throw new Error('模拟：会话在调用之后报错')
    })
    try {
      confirmBilling(fx, 'pay_as_you_go')
      const { task } = await runIntoUnknownCall(fx, '按量付费：宿主重建')
      expect(
        listProductionReservations(fx.store, fx.projectId, { taskId: task.id }).map((reservation) => [reservation.status, reservation.receiptId])
      ).toEqual([['reserved', null]])
      disposeProjectWorkflowHost(fx.store)
      expect(getProjectWorkflowHost(fx.store, fx.projectId, fx.deps).receiptStore.listIntents()).toHaveLength(0)
      // 只从预占查到的调用：不知道所属的工作流运行，带着执行记录的编号
      const seen = workflowUnknownCalls(fx.store, task, fx.deps)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ source: 'reservation', runId: null })
      expect(seen[0]!.agentRunId).toMatch(/^run_/)

      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(allPrompts(fx)).toHaveLength(1)
      expect(listProductionReservations(fx.store, fx.projectId, { taskId: task.id })).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it.each<BillingMode>(['free', 'pay_as_you_go'])(
    'D2-04 %s：进行中的调用不算结果不明；调用发出去之后没回来的才算',
    async (mode) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const fx = setup(async (text) => {
        if (isExtractPrompt(text)) {
          await gate
          throw new Error('模拟：调用之后报错')
        }
        return stepReply(text)
      })
      try {
        confirmBilling(fx, mode)
        const task = workflowTask(fx, '进行中')
        const started = startWorkflowTask(fx.store, task.id, fx.deps)
        if (started.kind !== 'workflow_accepted') throw new Error(started.reason)
        await waitFor(() => allPrompts(fx).length === 1)
        // 调用进行中：意图已经落了、回执还没有（按量付费还有一笔没结清的预占）——这是在途，不是结果不明
        expect(workflowUnknownCalls(fx.store, fx.store.getTask(task.id)!, fx.deps)).toEqual([])

        release()
        await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'failed')
        const unknown = workflowUnknownCalls(fx.store, fx.store.getTask(task.id)!, fx.deps)
        // 同一笔调用在回执账本和费用账本里各有一条记录：只算一次，两个账本的编号都带着
        expect(unknown).toHaveLength(1)
        expect(unknown[0]).toMatchObject({ source: 'intent', runId: started.runId })
        expect(unknown[0]!.agentRunId === null).toBe(mode === 'free')
      } finally {
        release()
        fx.dispose()
      }
    }
  )

  it('D2-04 补查要重新登记运行之前同样核对：以前的运行里有结果不明的调用时标成失败，不登记运行', () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '补查时发现结果不明')
      // 以前的运行已经结束，账本里留着一笔只有意图没有回执的调用
      const previous = craftStart(fx, task, { attempt: 1 })
      for (const itemId of previous.itemIds) updateWorkflowItemState(fx.store, previous.runId, itemId, 'failed')
      getProjectWorkflowHost(fx.store, fx.projectId, fx.deps).receiptStore.recordIntent({
        operationKey: 'd2-review:unknown-call',
        projectId: fx.projectId,
        runId: previous.runId,
        itemId: previous.itemIds[0]!,
        stepId: 'extract',
        executorKey: 'agent',
        requestDigest: 'digest',
        recordedAt: Date.now()
      })
      // 认领之后、登记之前中断
      const claiming = craftStart(fx, task, { registered: false, attempt: 2, runTag: 'claiming' })
      fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：认领后中断' })

      const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, fx.deps)
      // 那次已经结束的运行只是补上关联；要重新登记的这一笔被拦下
      expect(result).toEqual({ registered: 1, retried: 0, failed: 1 })
      expect(getWorkflowTaskStart(fx.store, claiming.recordId)).toMatchObject({
        state: 'failed',
        failureReason: expect.stringContaining('结果不明')
      })
      expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
      expect(allPrompts(fx)).toHaveLength(0)
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-04 管家工具的条目重试与整项重新执行走的是同一道闸：两边都拒绝，Agent 只被调用过一次', async () => {
    const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
    try {
      readyRuntime(fx)
      const { task, runId } = await runIntoUnknownCall(fx, '管家重试')
      const bot = createBotRuntime({
        store: fx.store,
        guardrails: new GuardrailEngine(fx.store, getToolSpec),
        dataDir: fx.dataDir,
        getSkills: () => [],
        workflowHostDeps: fx.deps
      })
      // 条目重试：协调器接受重试，派发时被拒（05 基础层）
      const item = listWorkflowItems(fx.store, runId)[0]!
      expect((await bot.toolHandlers.workflowRetry(fx.projectId, { runId, itemId: item.itemId })).status).toBe('retry_started')
      // 条目重试在派发时被拒，运行再次失败；这期间即使有人点「重新执行」，也只拿回原运行的关联，不另起运行
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const duringRetry = bot.startWorkflowTask(task.id)
      expect(duringRetry.kind === 'workflow_accepted' ? duringRetry.deduplicated : true).toBe(true)
      await waitFor(() => workflowRunBatchStatus(fx.store, runId) === 'failed')
      // 运行落定之后整项重新执行：启动路径拒绝
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      expect(bot.startWorkflowTask(task.id)).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
      expect(allPrompts(fx)).toHaveLength(1)
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-05 启动记录已经落下、运行还没登记（认领之后中断）：以前的运行有结果不明的调用，照样不另起运行', async () => {
    const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
    try {
      readyRuntime(fx)
      const { task } = await runIntoUnknownCall(fx, '认领之后中断')
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      // 第二次启动已经认领、还没登记运行就中断了：沿着这一行往下走会登记一个新的运行、发出新的调用
      craftStart(fx, task, { registered: false, attempt: 2 })

      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(startRecordCount(fx)).toBe(2)
      expect(allPrompts(fx)).toHaveLength(1)
      expect(fx.store.getTask(task.id)?.status).toBe('todo')
    } finally {
      fx.dispose()
    }
  })

  it('D2-05 启动记录已经标成失败、没有登记运行：这一条路上同样核对', async () => {
    const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
    try {
      readyRuntime(fx)
      const { task } = await runIntoUnknownCall(fx, '认领时被拒')
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      const crafted = craftStart(fx, task, { registered: false, attempt: 2 })
      markWorkflowTaskStartFailed(fx.store, crafted.recordId, '测试：认领时被拒，运行没有登记')

      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(allPrompts(fx)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('D2-05 没有结果不明的调用时，认领之后中断的启动照常补登记运行——沿用的是原来那一行', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '认领之后中断')
      const crafted = craftStart(fx, task, { registered: false })

      const started = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(started).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })
      if (started.kind === 'workflow_accepted') {
        await waitFor(() => workflowRunBatchStatus(fx.store, started.runId) === 'succeeded')
      }
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      expect(startRecordCount(fx)).toBe(1)
      expect(getWorkflowTaskStart(fx.store, crafted.recordId)?.state).toBe('registered')
    } finally {
      fx.dispose()
    }
  })

  it('D2-05 最近的一次启动已经登记、还没结束：更早的运行有结果不明的调用时，重复启动也只是拿回原运行', async () => {
    const fx = setup((text) => (isExtractPrompt(text) ? { stopReason: 'end_turn', text: '这不是结构化输出' } : stepReply(text)))
    try {
      readyRuntime(fx)
      const { task } = await runIntoUnknownCall(fx, '第一次')
      fx.store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'bot', reason: 'CEO 指示重跑' })
      // 摆出「第二次启动已经登记运行、还没结束」：库里有运行，这一行之后只会拿回它的关联
      const crafted = craftStart(fx, task, { attempt: 2 })

      const again = startWorkflowTask(fx.store, task.id, fx.deps)
      expect(again).toMatchObject({ kind: 'workflow_accepted', deduplicated: true, runId: crafted.runId })
      expect(listWorkflowRuns(fx.store)).toHaveLength(2)
      expect(startRecordCount(fx)).toBe(2)
      expect(allPrompts(fx)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })
})

/** 一项经启动路径登记了运行、处于 running 的任务。 */
function runningTaskWithRun(fx: Fixture): Crafted & { readonly task: Task } {
  const task = workflowTask(fx)
  const crafted = craftStart(fx, task)
  fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已启动' })
  return { ...crafted, task }
}

/** 一张「人已批准」的工作流确认卡（05D D4 复审修正 D4-01：决定入口只转达卡上人的裁决）。 */
function approvedDecisionCard(
  fx: Pick<Fixture, 'store' | 'projectId'>,
  runId: string,
  itemId: string,
  taskId: string
): Approval {
  const card = createApproval(fx.store, {
    projectId: fx.projectId,
    taskId,
    kind: 'workflow_decision',
    title: '测试：人已批准的确认卡',
    payloadJson: JSON.stringify({
      v: 1,
      runId,
      itemId,
      stepId: 'gate',
      interruptId: `int-${itemId}`,
      revision: 1,
      candidateDigest: '测试：候选摘要',
      actions: ['approve', 'reject'],
      decidedAction: 'approve'
    })
  })
  return resolveApproval(fx.store, card.id, 'approved', '测试')
}


describe('R5 · 真实 IPC → Project Loop → Workflow 返工回执', () => {
  it('退回候选 A 后同步登记 B：IPC 返回 started 与独立 workflowRunId，后台完成后重新进入验收', async () => {
    const previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_START_ENV] = '1'
    const dir = mkdtempSync(join(tmpdir(), 'tk-r5-review-ipc-'))
    tempDirs.push(dir)
    const drivers: FakeDriver[] = []
    let service!: AgentSessionService
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'r5.sqlite'),
      skillsDir: join(dir, 'no-skills'),
      createAgentSessions: (store) => {
        service = new AgentSessionService(store, {
          dataDir: dir,
          createSession: (driverOptions) => {
            const driver = new FakeDriver(driverOptions, stepReply)
            drivers.push(driver)
            return driver
          }
        })
        return service
      }
    })
    const store = runtime.store
    const project = store.createProject({ name: 'R5 IPC 返工', category: 'SaaS' })
    const sessionService = service
    const fx: Fixture = {
      store,
      service: sessionService,
      drivers,
      dataDir: dir,
      projectId: project.id,
      deps: {
        registry: new ExecutorRegistry(),
        sessions: sessionService,
        dataDir: dir,
        authorityFor: (projectId) => workflowAuthorityFor(store, projectId)
      },
      flags: { openFailures: 0 },
      dispose: () => {
        disposeProjectWorkflowHost(store)
        sessionService.closeAll()
        store.close()
      }
    }

    try {
      readyRuntime(fx)
      const task = workflowTask(fx, 'R5 真实 IPC 返工')
      const first = await runtime.handleRequest({
        id: 'r5-start-a',
        method: IPC_CHANNELS.TASKS_RUN_EXECUTOR,
        params: { taskId: task.id }
      })
      expect(first.error).toBeUndefined()
      expect(first.ok).toBe(true)
      const runA = (first.result as WorkflowAcceptedResult).runId
      await waitFor(() => workflowRunBatchStatus(store, runA) === 'succeeded')
      await waitFor(() => store.getTask(task.id)?.status === 'review')
      const candidateA = store.getTask(task.id)!.targetArtifactId
      expect(candidateA).toBeTruthy()

      const review = await runtime.handleRequest({
        id: 'r5-reject-a',
        method: IPC_CHANNELS.TASKS_REVIEW,
        params: {
          taskId: task.id,
          decision: 'reject',
          feedback: '请强化引用后返工',
          actor: 'user',
          candidateArtifactId: candidateA
        }
      })
      expect(review.ok).toBe(true)
      const result = review.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('started')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.workflowRunId).toBeTruthy()
      expect(result.receipt.workflowRunId).not.toBe(runA)
      expect(result.receipt.message).toContain(result.receipt.workflowRunId)

      const runB = result.receipt.workflowRunId!
      expect(store.getWorkflowRun(runB)?.goal).toContain('请强化引用后返工')
      await waitFor(() => workflowRunBatchStatus(store, runB) === 'succeeded')
      await waitFor(() => store.getTask(task.id)?.status === 'review')
      expect(store.getTask(task.id)?.targetArtifactId).not.toBe(candidateA)
      expect(listWorkflowRuns(store, { taskId: task.id }).map((run) => run.id)).toEqual([runA, runB])
      expect(allPrompts(fx)).toHaveLength(4)
    } finally {
      fx.dispose()
      if (previousStart === undefined) delete process.env[WORKFLOW_KIT_START_ENV]
      else process.env[WORKFLOW_KIT_START_ENV] = previousStart
    }
  })
})
