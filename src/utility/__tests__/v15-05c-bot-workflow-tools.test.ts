/**
 * V1.5-05C（C2）· 四个 Workflow 管家工具（状态 / 取消 / 决定 / 重试）的宿主执行回归。
 *
 * 工具全部经 workflow-host 的登记处操作本项目唯一的协调器；装配用 05A 的端到端写法：
 * 真实委派端口 + 真实 AgentSessionService + 假驱动。核对四件事：
 * - 输出如实：库里的投影写明「未知」，取消中写明「尚未停止」，停在审批列出等谁决定；
 * - 转达不代决：决定要带动作、候选摘要与决定人说明；stale_candidate / no_pending_review /
 *   run_cancelled 原样返回；duplicate 如实说已经应用过；审计落库；
 * - 越权拒绝：别的项目的 runId / requestId 一律「不存在于当前项目」，不泄露状态；
 * - 错误不吞掉：协调器的拒绝（含「不在本实例内存里」）原样映射成工具的失败输出。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { RuntimeBinding } from '../../shared/contracts'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import type { TurnHandlerDeps } from '../bot/turns'
import { createBotToolHandlers } from '../bot/tool-handlers'
import {
  ADE_BOT_WORKFLOW_TOOL_DEFINITIONS,
  callAdeBotWorkflowTool,
  validateAdeBotWorkflowToolArgs
} from '../mcp/bot-tools'
import type { AdeBotToolHandlers, AdeBotWorkflowToolName } from '../mcp/bot-tools'
import { WorkflowAgentDelegationPort } from '../executor/workflow-agent-delegation'
import { getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { AuthorityGrant } from '../workflow/authority'
import { WorkflowRunCoordinator } from '../workflow/run'
import { ReceiptStore } from '../workflow/receipts'
import { createFixtureRegistry, type FixtureRegistry } from './helpers/workflow-kit-fixture'
import { planAndConfirm, RUN_DEFAULTS } from './helpers/workflow-run-fixture'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type FakeReply = (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: FakeReply
  ) {}

  get sessionId(): string {
    return `native-05c-tools-${FakeDriver.sequence++}`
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

/** 管家工具的回合依赖在 Workflow 工具路径上不会被用到：都抛错，被调到即失败。 */
function unusedTurnDeps(store: AdeStore): TurnHandlerDeps {
  return {
    store,
    isPaused: () => false,
    busyReason: () => null,
    postPlanCard: () => {
      throw new Error('Workflow 工具路径不应触达 postPlanCard')
    },
    pauseProject: () => {
      throw new Error('Workflow 工具路径不应触达 pauseProject')
    },
    resumeProject: () => {
      throw new Error('Workflow 工具路径不应触达 resumeProject')
    },
    startGoalPlan: () => {
      throw new Error('Workflow 工具路径不应触达 startGoalPlan')
    }
  }
}

/** 只含一个 agent 步骤的最小 Kit：能力是端口唯一支撑的 agent_session_execution。 */
function delegationKit(): WorkflowKit {
  return {
    id: 'delegation-05c',
    version: '0.1.0',
    inputs: {},
    steps: [
      {
        id: 'delegate',
        type: 'agent',
        in: {},
        goal: '读输入并返回一句只读摘要',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { report: 'string' }
      }
    ],
    outputs: { answer: 'delegate.report' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

/** agent → review → agent：中间停在审批，决定提交之前第二步不派工。 */
function pausingKit(): WorkflowKit {
  return {
    id: 'pausing-05c',
    version: '0.1.0',
    inputs: {},
    steps: [
      {
        id: 'first',
        type: 'agent',
        in: {},
        goal: '第一步：只读摘要',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { report: 'string' }
      },
      {
        id: 'gate',
        type: 'review',
        candidate: 'first.report',
        actions: ['approve', 'reject'],
        in: {},
        out: { decision: 'review.decision.v1' }
      },
      {
        id: 'second',
        type: 'agent',
        // 依赖 gate.decision：审批通过并继续之前，第二步不得派工
        in: { prior: 'first.report', decision: 'gate.decision' },
        goal: '第二步：接着摘要再确认',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { final: 'string' }
      }
    ],
    outputs: { answer: 'second.final' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

interface Fixture {
  readonly store: AdeStore
  readonly service: AgentSessionService
  readonly drivers: FakeDriver[]
  readonly projectId: string
  readonly otherProjectId: string
  readonly taskId: string
  readonly deps: WorkflowHostDeps
  /** 与 deps.registry 同一个对象，保留夹具的具体类型给试算/确认用 */
  readonly registry: FixtureRegistry
  readonly handlers: AdeBotToolHandlers
  readonly host: ReturnType<typeof getProjectWorkflowHost>
  readonly dispose: () => void
}

function setup(reply: FakeReply = defaultReply): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05c-tools-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, reply)
      drivers.push(driver)
      return driver
    }
  })
  const project = store.createProject({ name: '工具测试主项目', category: 'SaaS' })
  const otherProject = store.createProject({ name: '隔壁项目', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '承载 Workflow 运行的 Task',
    description: '协调器经真实端口委派。',
    agentRole: 'research'
  })
  const deps: WorkflowHostDeps = {
    registry: createFixtureRegistry({}).registry,
    sessions: service,
    dataDir: dir,
    authorityFor: () => ({
      executors: ['shot.plan@1.0.0'],
      capabilities: ['agent_session_execution']
    })
  }
  const handlers = createBotToolHandlers({ store, turnDeps: unusedTurnDeps(store), workflowHostDeps: deps })
  const host = getProjectWorkflowHost(store, project.id, deps)
  // 费用授权只给主项目：委派要走真实端口，需要已验证 + 已授权
  confirmCostAuthorization(store, {
    projectId: project.id,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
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
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  }
  return {
    store,
    service,
    drivers,
    projectId: project.id,
    otherProjectId: otherProject.id,
    taskId: task.id,
    deps,
    registry: deps.registry as FixtureRegistry,
    handlers,
    host,
    dispose
  }
}

const defaultReply: FakeReply = (text) => ({
  stopReason: 'end_turn',
  text: text.includes('第二步') ? '{"final":"终稿摘要"}' : '{"report":"端到端摘要"}'
})

/** 用宿主协调器按默认值启动一份运行（与工具走同一个登记处实例）。 */
function startViaHost(
  fx: Fixture,
  kit: WorkflowKit,
  requestId: string,
  items: readonly { itemId: string; input: Record<string, unknown> }[] = [{ itemId: 'only', input: {} }]
): ReturnType<WorkflowRunCoordinator['startRun']> {
  const registry = fx.registry
  const { confirmed } = planAndConfirm(registry, kit, items)
  return fx.host.coordinator.startRun({
    projectId: fx.projectId,
    requestId,
    taskId: fx.taskId,
    kit,
    confirmed,
    items,
    modelConfig: RUN_DEFAULTS.modelConfig,
    budget: RUN_DEFAULTS.budget,
    goal: RUN_DEFAULTS.goal
  })
}

/** 同一个库上手工构造的第二个协调器实例：模拟「另一个推进者」，内存完全独立。 */
function anotherCoordinator(fx: Fixture): WorkflowRunCoordinator {
  return new WorkflowRunCoordinator({
    registry: fx.deps.registry,
    grant: new AuthorityGrant(fx.projectId, {
      executors: ['shot.plan@1.0.0'],
      capabilities: ['agent_session_execution']
    }),
    port: new WorkflowAgentDelegationPort(fx.store, fx.service, '/tmp/tk-05c-tools-another'),
    store: fx.store,
    receiptStore: new ReceiptStore()
  })
}

function auditsOf(fx: Fixture, eventType: string) {
  return fx.store.listAuditLogs(fx.projectId, 300).filter((log) => log.eventType === eventType)
}

describe('Workflow 管家工具的定义与参数校验', () => {
  it('四个工具定义齐全：重试写明会重新派发付费调用，动作 id 跟随管家前缀', () => {
    expect(ADE_BOT_WORKFLOW_TOOL_DEFINITIONS.map((tool) => tool.name).sort()).toEqual([
      'ade_workflow_cancel',
      'ade_workflow_decision',
      'ade_workflow_retry',
      'ade_workflow_status'
    ])
    for (const tool of ADE_BOT_WORKFLOW_TOOL_DEFINITIONS) {
      expect(tool.description.trim().length).toBeGreaterThan(0)
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.action.startsWith('mcp.ade.bot.workflow.')).toBe(true)
    }
    const retry = ADE_BOT_WORKFLOW_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_workflow_retry')!
    expect(retry.description).toContain('付费')
    expect(retry.description).toContain('失败')
    // 取消是控制意图：描述里写明不需要人工审批
    const cancel = ADE_BOT_WORKFLOW_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_workflow_cancel')!
    expect(cancel.description).toContain('不需要人工审批')
    // 决定只转达：描述里写明不代替人做决定
    const decision = ADE_BOT_WORKFLOW_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_workflow_decision')!
    expect(decision.description).toContain('不代替人做决定')
  })

  it('参数逐个校验：status 二选一、cancel 要 runId、decision 五个参数、retry 两个参数、多余键拒绝', () => {
    const both = validateAdeBotWorkflowToolArgs('ade_workflow_status', { runId: 'r', requestId: 'q' })
    expect(both.ok).toBe(false)
    if (!both.ok) expect(both.problems[0]!.message).toContain('二选一')

    const neither = validateAdeBotWorkflowToolArgs('ade_workflow_status', {})
    expect(neither.ok).toBe(false)
    if (!neither.ok) expect(neither.problems[0]!.message).toContain('二选一')

    const blankRunId = validateAdeBotWorkflowToolArgs('ade_workflow_cancel', { runId: '   ' })
    expect(blankRunId.ok).toBe(false)
    if (!blankRunId.ok) expect(blankRunId.problems[0]!.message).toContain('runId')

    const missingNote = validateAdeBotWorkflowToolArgs('ade_workflow_decision', {
      runId: 'r',
      itemId: 'i',
      action: 'approve',
      digest: 'd'
    })
    expect(missingNote.ok).toBe(false)
    if (!missingNote.ok) expect(missingNote.problems.some((p) => p.path === 'note')).toBe(true)

    const extra = validateAdeBotWorkflowToolArgs('ade_workflow_retry', { runId: 'r', itemId: 'i', more: 1 })
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.problems.length).toBeGreaterThan(0)

    const notWorkflow = validateAdeBotWorkflowToolArgs('ade_status_report', {})
    expect(notWorkflow.ok).toBe(false)
    if (!notWorkflow.ok) expect(notWorkflow.problems[0]!.message).toContain('不是 Workflow')

    expect(validateAdeBotWorkflowToolArgs('ade_workflow_status', { requestId: 'q' })).toEqual({
      ok: true,
      args: { requestId: 'q' }
    })
  })
})

describe('状态工具的如实输出', () => {
  it('推进中的运行给实时状态：完成后批次 succeeded，摘要写明实时', async () => {
    const fx = setup()
    try {
      const assoc = startViaHost(fx, delegationKit(), 'tools-status-live')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const outcome = (await fx.handlers.workflowStatus(fx.projectId, { requestId: 'tools-status-live' })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      expect(outcome.status).toBe('found')
      expect(outcome.runId).toBe(assoc.runId)
      expect(outcome.source).toBe('memory')
      expect(outcome.batchStatus).toBe('succeeded')
      expect(outcome.items[0]!.state).toBe('completed')
      expect(outcome.items[0]!.unresolvedCalls).toEqual([])
      expect(outcome.summary).toContain('实时')
      // 按 runId 查与按 requestId 查是同一个运行
      const byRunId = (await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })) as typeof outcome
      expect(byRunId.runId).toBe(assoc.runId)
    } finally {
      fx.dispose()
    }
  })

  it('库里的投影如实说「未知」：unresolvedCalls 与 drives 保持 null，不渲染成「没有」', async () => {
    const fx = setup()
    try {
      // 另一个实例登记并推进的运行：工具所在的宿主实例看不到它的内存与账本
      const other = anotherCoordinator(fx)
      const kit = delegationKit()
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(fx.registry, kit, items)
      other.startRun({
        projectId: fx.projectId,
        requestId: 'tools-status-stored',
        taskId: fx.taskId,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      await waitFor(() => fx.store.listWorkflowRuns({ projectId: fx.projectId }).length === 1)

      const outcome = (await fx.handlers.workflowStatus(fx.projectId, { requestId: 'tools-status-stored' })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      expect(outcome.status).toBe('found')
      expect(outcome.source).toBe('stored')
      expect(outcome.items[0]!.unresolvedCalls).toBeNull()
      expect(outcome.items[0]!.drives).toBeNull()
      expect(outcome.summary).toContain('库里的投影')
      expect(outcome.summary).toContain('未知')
      // 如实：输出里不得把投影渲染成「没有未决调用」
      expect(outcome.summary).not.toContain('没有未决调用')
      expect(JSON.stringify(outcome.items)).not.toContain('没有未决调用')
    } finally {
      fx.dispose()
    }
  })

  it('停在审批的运行列出等谁决定：条目、待审步骤与候选摘要都在 waitingOn 里', async () => {
    const fx = setup()
    try {
      const assoc = startViaHost(fx, pausingKit(), 'tools-status-paused')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')
      const outcome = (await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      expect(outcome.batchStatus).toBe('paused')
      expect(outcome.summary).toContain('停在审批')
      expect(outcome.waitingOn).toHaveLength(1)
      const waiting = outcome.waitingOn[0]!
      expect(waiting.itemId).toBe('only')
      expect(waiting.pendingReview!.stepId).toBe('gate')
      expect(waiting.pendingReview!.actions).toEqual(['approve', 'reject'])
      expect(waiting.pendingReview!.candidateDigest.length).toBeGreaterThan(0)
    } finally {
      fx.dispose()
    }
  })
})

describe('取消工具的如实回带与审计', () => {
  it('调用进行时取消：批次如实带回 cancelling（尚未停止），审计落库；在途返回后才是 cancelled', async () => {
    const release: { fn: (() => void) | null } = { fn: null }
    const fx = setup(
      () =>
        new Promise<AgentPromptResult>((resolve) => {
          release.fn = () => resolve({ stopReason: 'end_turn', text: '{"report":"迟到的回执"}' })
        })
    )
    try {
      const assoc = startViaHost(fx, delegationKit(), 'tools-cancel-inflight')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)

      const outcome = (await fx.handlers.workflowCancel(fx.projectId, { runId: assoc.runId })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowCancel']>>,
        { status: 'cancel_requested' }
      >
      expect(outcome.status).toBe('cancel_requested')
      expect(outcome.batchStatus).toBe('cancelling')
      expect(outcome.cancelled).toBe(true)
      // 如实：cancelling 要明确说还没停，不得写成已取消
      expect(outcome.summary).toContain('取消中')
      expect(outcome.summary).toContain('尚未停止')
      expect(outcome.summary).not.toMatch(/^已取消/)

      // 取消是控制意图，不需要人工审批，但写审计
      await waitFor(() => auditsOf(fx, 'workflow_cancel').length === 1)
      const audit = auditsOf(fx, 'workflow_cancel')[0]!
      expect(audit.decision).toBe('allowed')
      expect(audit.metadataJson).toContain(assoc.runId)

      release.fn?.()
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const after = await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })
      expect((after as Extract<typeof after, { status: 'found' }>).batchStatus).toBe('cancelled')
    } finally {
      release.fn?.()
      fx.dispose()
    }
  })

  it('越权一律拒绝且不泄露状态：别的项目的 runId 与项目内查不到的 requestId 是同一句话', async () => {
    const fx = setup()
    try {
      const assoc = startViaHost(fx, delegationKit(), 'tools-scope-run')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)

      // 隔壁项目绑定下按 runId 操作四个工具：全部按「不存在于当前项目」拒绝
      const statusOut = await fx.handlers.workflowStatus(fx.otherProjectId, { runId: assoc.runId })
      const cancelOut = await fx.handlers.workflowCancel(fx.otherProjectId, { runId: assoc.runId })
      const decisionOut = await fx.handlers.workflowDecision(fx.otherProjectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'whatever',
        note: '隔壁的决定'
      })
      const retryOut = await fx.handlers.workflowRetry(fx.otherProjectId, { runId: assoc.runId, itemId: 'only' })
      for (const [name, outcome] of [
        ['status', statusOut],
        ['cancel', cancelOut],
        ['decision', decisionOut],
        ['retry', retryOut]
      ] as const) {
        expect(outcome.status, name).toBe('error')
        if (outcome.status === 'error') {
          expect(outcome.reason, name).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能${name === 'status' ? '查看' : name === 'cancel' ? '取消' : name === 'decision' ? '转达决定' : '重试'}`)
          // 不泄露状态：拒绝理由里没有任何批次状态、条目状态或费用信息
          expect(outcome.reason).not.toMatch(/succeeded|completed|running|cancelled|批次|条目状态/)
        }
      }
      // 隔壁项目内查不到的 requestId 也是拒绝，不带出主项目的运行
      const byRequest = await fx.handlers.workflowStatus(fx.otherProjectId, { requestId: 'tools-scope-run' })
      expect(byRequest.status).toBe('error')
      if (byRequest.status === 'error') expect(byRequest.reason).not.toContain(assoc.runId)
      // 越权的写操作没有碰主项目的运行，主项目下也没有留下任何 Workflow 审计
      expect(auditsOf(fx, 'workflow_cancel')).toHaveLength(0)
      expect(fx.host.coordinator.status(assoc.runId).cancelled).toBe(false)
      // 被拒的三次写操作记在调用方自己的项目下：只带调用方给出的运行标识，不带任何状态；只读的状态查询不记
      const foreignAudits = fx.store.listAuditLogs(fx.otherProjectId, 300).filter((log) => log.decision === 'blocked')
      expect(foreignAudits.map((log) => log.eventType).sort()).toEqual(['workflow_cancel', 'workflow_decision', 'workflow_retry'])
      for (const log of foreignAudits) {
        expect(log.reason).toContain(`运行 ${assoc.runId} 不存在于当前项目，不能`)
        expect(log.reason).not.toMatch(/succeeded|completed|running|cancelled|批次|条目状态/)
        expect(log.metadataJson).toContain(assoc.runId)
        expect(log.metadataJson).not.toMatch(/batchStatus|itemState|reserved|cost/)
      }
    } finally {
      fx.dispose()
    }
  })
})

describe('决定工具：转达不代决', () => {
  it('过期候选拒绝、正确候选接受、重复决定如实说已经应用过；被拒时也不派工；全程写审计', async () => {
    const fx = setup()
    try {
      const assoc = startViaHost(fx, pausingKit(), 'tools-decision-flow')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')
      expect(fx.drivers).toHaveLength(1)
      const statusOut = (await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      const digest = statusOut.waitingOn[0]!.pendingReview!.candidateDigest

      // 决定必须带动作、候选摘要与决定人说明：schema 已核对；这里核对候选摘要不对时原样拒绝
      const stale = (await fx.handlers.workflowDecision(fx.projectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'stale-digest',
        note: 'CEO 看的是旧候选'
      })) as Extract<Awaited<ReturnType<AdeBotToolHandlers['workflowDecision']>>, { status: 'rejected' }>
      expect(stale.status).toBe('rejected')
      expect(stale.reason).toBe('stale_candidate')
      expect(stale.summary).toContain('stale_candidate')
      // 提交被拒也不派工
      expect(fx.drivers).toHaveLength(1)

      // 正确候选：决定被接受，第二步开始派工
      const accepted = (await fx.handlers.workflowDecision(fx.projectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: 'CEO 批准当前候选'
      })) as Extract<Awaited<ReturnType<AdeBotToolHandlers['workflowDecision']>>, { status: 'accepted' }>
      expect(accepted.status).toBe('accepted')
      expect(accepted.batchStatus).toBe('running')
      await waitFor(() => fx.drivers.length === 2)

      // 同一候选的同一决定再提交一次：如实说已经应用过
      const duplicate = (await fx.handlers.workflowDecision(fx.projectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: '重复提交的同一决定'
      })) as Extract<Awaited<ReturnType<AdeBotToolHandlers['workflowDecision']>>, { status: 'duplicate' }>
      expect(duplicate.status).toBe('duplicate')
      expect(duplicate.summary).toContain('已经应用过')

      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const final = (await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      expect(final.batchStatus).toBe('succeeded')

      // 审计：拒绝记 blocked，接受与重复记 allowed，决定人说明落在理由里
      const decisionAudits = auditsOf(fx, 'workflow_decision')
      expect(decisionAudits).toHaveLength(3)
      expect(decisionAudits.filter((log) => log.decision === 'blocked')).toHaveLength(1)
      expect(decisionAudits.some((log) => log.reason?.includes('CEO 批准当前候选'))).toBe(true)
      expect(decisionAudits.every((log) => log.metadataJson.includes(assoc.runId))).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('没有待审停靠点时原样返回 no_pending_review；运行已取消时原样返回 run_cancelled', async () => {
    const fx = setup()
    try {
      const assoc = startViaHost(fx, delegationKit(), 'tools-decision-none')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const none = (await fx.handlers.workflowDecision(fx.projectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'whatever',
        note: '没有待审停靠点也要试一次'
      })) as Extract<Awaited<ReturnType<AdeBotToolHandlers['workflowDecision']>>, { status: 'rejected' }>
      expect(none.status).toBe('rejected')
      expect(none.reason).toBe('no_pending_review')

      // 已取消的运行不再接受决定：协调器的拒绝原样返回
      const cancelled = startViaHost(fx, delegationKit(), 'tools-decision-cancelled')
      fx.host.coordinator.cancelRun(cancelled.runId)
      await fx.host.coordinator.waitUntilQuiescent(cancelled.runId)
      const rejected = (await fx.handlers.workflowDecision(fx.projectId, {
        runId: cancelled.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'whatever',
        note: '取消后的决定'
      })) as Extract<Awaited<ReturnType<AdeBotToolHandlers['workflowDecision']>>, { status: 'rejected' }>
      expect(rejected.status).toBe('rejected')
      expect(rejected.reason).toBe('run_cancelled')
    } finally {
      fx.dispose()
    }
  })
})

describe('重试工具与错误映射', () => {
  it('失败条目重试会重新派发付费调用：授权恢复后重试成功；非失败条目与已取消的运行原样拒绝', async () => {
    const fx = setup()
    try {
      // 撤权后启动：端口在调用发出之前拒绝，条目失败
      const assoc = startViaHost(fx, delegationKit(), 'tools-retry-flow')
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      expect(fx.host.coordinator.status(assoc.runId).items[0]!.state).toBe('failed')
      expect(fx.drivers).toHaveLength(0)

      // 恢复授权后启动第二个运行：它能成功，用来核「非失败条目」的原样拒绝
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0
      })
      const done = startViaHost(fx, delegationKit(), 'tools-retry-nonfailed')
      await fx.host.coordinator.waitUntilQuiescent(done.runId)
      const notFailed = await fx.handlers.workflowRetry(fx.projectId, { runId: done.runId, itemId: 'only' })
      expect(notFailed.status).toBe('error')
      if (notFailed.status === 'error') expect(notFailed.reason).toContain('只有失败条目可以重试')
      const retry = (await fx.handlers.workflowRetry(fx.projectId, { runId: assoc.runId, itemId: 'only' })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowRetry']>>,
        { status: 'retry_started' }
      >
      expect(retry.status).toBe('retry_started')
      expect(retry.itemState).toBe('running')
      expect(retry.summary).toContain('付费')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      expect(fx.host.coordinator.status(assoc.runId).items[0]!.state).toBe('completed')
      // 重试真的重新派发了付费调用：第二个运行占了一个会话，重试占另一个
      expect(fx.drivers).toHaveLength(2)
      expect(auditsOf(fx, 'workflow_retry')).toHaveLength(1)

      // 已取消的运行不重派：先让一个运行带着失败条目被取消，再重试 → 协调器的拒绝原样返回
      revokeCostAuthorization(fx.store, fx.projectId, '再次撤权')
      const doomed = startViaHost(fx, delegationKit(), 'tools-retry-cancelled')
      await fx.host.coordinator.waitUntilQuiescent(doomed.runId)
      expect(fx.host.coordinator.status(doomed.runId).items[0]!.state).toBe('failed')
      fx.host.coordinator.cancelRun(doomed.runId)
      const cancelledRetry = await fx.handlers.workflowRetry(fx.projectId, { runId: doomed.runId, itemId: 'only' })
      expect(cancelledRetry.status).toBe('error')
      if (cancelledRetry.status === 'error') expect(cancelledRetry.reason).toContain('已取消')
    } finally {
      fx.dispose()
    }
  })

  it('别的实例推进的运行：状态能读（投影），决定与重试的「不在本实例内存里」原样映射成失败输出', async () => {
    const fx = setup()
    try {
      const other = anotherCoordinator(fx)
      const kit = pausingKit()
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(fx.registry, kit, items)
      const assoc = other.startRun({
        projectId: fx.projectId,
        requestId: 'tools-foreign-instance',
        taskId: fx.taskId,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      await waitFor(() => other.status(assoc.runId).batchStatus === 'paused')

      // 状态：库里的投影可读（别的实例停在审批，条目状态 waiting_review 可见）
      const statusOut = (await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })) as Extract<
        Awaited<ReturnType<AdeBotToolHandlers['workflowStatus']>>,
        { status: 'found' }
      >
      expect(statusOut.source).toBe('stored')
      expect(statusOut.batchStatus).toBe('paused')
      expect(statusOut.items[0]!.state).toBe('waiting_review')

      // 决定与重试：协调器明确拒绝，工具原样透出不吞掉
      const decisionOut = await fx.handlers.workflowDecision(fx.projectId, {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'whatever',
        note: '别的实例推进的运行'
      })
      expect(decisionOut.status).toBe('error')
      if (decisionOut.status === 'error') expect(decisionOut.reason).toContain('不在本实例内存里')

      const retryOut = await fx.handlers.workflowRetry(fx.projectId, { runId: assoc.runId, itemId: 'only' })
      expect(retryOut.status).toBe('error')
      if (retryOut.status === 'error') expect(retryOut.reason).toContain('不在本实例内存里')
    } finally {
      fx.dispose()
    }
  })

  it('宿主没有装配 Workflow 依赖时四个工具如实返回不可用；分派函数走同一口径', async () => {
    const store = new AdeStore(':memory:')
    const dir = mkdtempSync(join(tmpdir(), 'tk-05c-tools-nodeps-'))
    tempDirs.push(dir)
    try {
      const project = store.createProject({ name: '未装配', category: 'SaaS' })
      const handlers = createBotToolHandlers({ store, turnDeps: unusedTurnDeps(store) })
      const statusOut = await handlers.workflowStatus(project.id, { requestId: 'nope' })
      const cancelOut = await handlers.workflowCancel(project.id, { runId: 'nope' })
      const decisionOut = await handlers.workflowDecision(project.id, {
        runId: 'nope',
        itemId: 'i',
        action: 'a',
        digest: 'd',
        note: 'n'
      })
      const retryOut = await handlers.workflowRetry(project.id, { runId: 'nope', itemId: 'i' })
      for (const outcome of [statusOut, cancelOut, decisionOut, retryOut]) {
        expect(outcome.status).toBe('error')
        if (outcome.status === 'error') expect(outcome.reason).toContain('workflowHostDeps')
      }

      // 分派函数与 handlers 用同一份口径（参数已过校验后到达这里）
      const routed = await callAdeBotWorkflowTool(handlers, project.id, 'ade_workflow_status', { requestId: 'nope' })
      expect(routed).toEqual(statusOut)
      const badName = validateAdeBotWorkflowToolArgs('ade_workflow_pause' as string, {})
      expect(badName.ok).toBe(false)
    } finally {
      store.close()
    }
  })
})
