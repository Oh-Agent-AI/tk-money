/**
 * 05D D4 · 任务详情只读视图 + MW18（关闭工具开关后，已有运行仍可查询和处理）。
 *
 * - buildWorkflowTaskStatusView：分母（冻结清单）、成功 / 失败 / 阻塞计数、回执未知数、
 *   D3 候选与版本、可执行动作（本地运行给重试与决定；库里-only 的运行只给查询与取消；
 *   终态批次不再给取消）；
 * - MW18：开关打开时启动的运行，在开关关闭之后——MCP 工具面对管家对话不再可见、调用
 *   被拒并写审计；只读路径（状态视图、只读状态查询）照常返回投影；任务级取消级联
 *   （查询、取消、核账，规格 §9）照常落取消意图。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { parseProposedExecution } from '../../shared/execution'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { Task } from '../../shared/contracts'
import type { AdeMcpSessionRuntimeState } from '../mcp/ade-mcp-authorization'
import { decideAdeMcpToolAuthorization } from '../mcp/ade-mcp-authorization'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import {
  cancelWorkflowRunsOfTask,
  linkWorkflowItemOutputAsset,
  persistWorkflowItemOutputs,
  workflowCancelRequested,
  workflowRunBatchStatus
} from '../db/workflow-runs'
import { digestOf } from '../workflow/canonical'
import { AdeStore } from '../db/store'
import type { TurnHandlerDeps } from '../bot/turns'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { getProjectWorkflowHost, disposeProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { buildWorkflowTaskStatusView } from '../executor/workflow-task-view'
import { ensureWorkflowDecisionApproval } from '../bot/workflow-decision-approval'
import { resolveApproval } from '../db/approvals'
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
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: FakeReply
  ) {}

  get sessionId(): string {
    return `native-d4-view-${FakeDriver.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  static sequence = 0

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    return await this.reply(text, options)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function unusedTurnDeps(store: AdeStore): TurnHandlerDeps {
  return {
    store,
    isPaused: () => false,
    busyReason: () => null,
    postPlanCard: () => {
      throw new Error('不应触达 postPlanCard')
    },
    pauseProject: () => {
      throw new Error('不应触达 pauseProject')
    },
    resumeProject: () => {
      throw new Error('不应触达 resumeProject')
    },
    startGoalPlan: () => {
      throw new Error('不应触达 startGoalPlan')
    }
  }
}

const defaultReply: FakeReply = () => ({
  stopReason: 'end_turn',
  text: '{"report":"第一步摘要","final":"终稿摘要"}'
})

function workflowTaskExecution() {
  const parsed = parseProposedExecution(
    {
      mode: 'builtin',
      executorId: 'workflow_kit',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'answer', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'view-kit', version: '0.1.0' },
        bindings: { source: { from: 'literal', value: '任务详情视图的输入材料' } },
        selectionReason: '测试：任务详情视图'
      }
    },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

/** agent → review → agent：中间停在审批（运行入口与 MW14 用例同一份形状；任务契约另需绑定）。 */
function pausingKit(): WorkflowKit {
  return {
    id: 'view-kit',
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

interface ViewFixture {
  readonly store: AdeStore
  readonly dataDir: string
  readonly projectId: string
  readonly task: Task
  readonly deps: WorkflowHostDeps
  readonly host: ReturnType<typeof getProjectWorkflowHost>
  readonly handlers: ReturnType<typeof createBotToolHandlers>
  readonly startRun: (requestId: string) => ReturnType<ReturnType<typeof getProjectWorkflowHost>['coordinator']['startRun']>
  readonly botSessionId: string
  readonly dispose: () => void
}

function setupView(): ViewFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-view-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => new FakeDriver(driverOptions, defaultReply)
  })
  const project = store.createProject({ name: '视图测试项目', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '声明工作流执行的 Task',
    description: '任务详情视图的数据来源。',
    agentRole: 'research',
    execution: workflowTaskExecution()
  })
  store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '普通任务',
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
  const botSession = store.createAgentSession({
    projectId: project.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    status: 'active',
    surface: 'bot',
    purpose: 'interactive'
  })
  const startRun = (requestId: string) => {
    const registry = deps.registry as FixtureRegistry
    const kit = pausingKit()
    const items = [{ itemId: 'only', input: {} }]
    const { confirmed } = planAndConfirm(registry, kit, items)
    return host.coordinator.startRun({
      projectId: project.id,
      requestId,
      taskId: task.id,
      kit,
      confirmed,
      items,
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal
    })
  }
  return {
    store,
    dataDir: dir,
    projectId: project.id,
    task,
    deps,
    host,
    handlers,
    startRun,
    botSessionId: botSession.id,
    dispose: () => {
      service.closeAll()
      store.close()
    }
  }
}

describe('05D D4 · buildWorkflowTaskStatusView（任务详情只读视图）', () => {
  it('普通任务与没有运行的工作流任务返回 null，不猜空状态', () => {
    const fx = setupView()
    try {
      const tasks = fx.store.listTasks(fx.projectId)
      const plain = tasks.find((entry) => entry.title === '普通任务')!
      expect(buildWorkflowTaskStatusView(fx.store, plain.id, fx.deps)).toBeNull()
      expect(buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)).toBeNull()
      expect(buildWorkflowTaskStatusView(fx.store, 'task-not-exist', fx.deps)).toBeNull()
    } finally {
      fx.dispose()
    }
  })

  it('本地运行：分母 / 成功 / 阻塞计数如实；停在审批时还没有确认卡就不给决定按钮，补卡之后每个动作一个按钮（指向确认卡，不带候选摘要）', async () => {
    const fx = setupView()
    try {
      const assoc = fx.startRun('view-paused')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')
      let view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(view).not.toBeNull()
      if (!view) return
      expect(view.source).toBe('memory')
      expect(view.projectId).toBe(fx.projectId)
      expect(view.runId).toBe(assoc.runId)
      expect(view.revision).toBe(assoc.revision)
      // 分母 = 冻结清单条目数
      expect(view.items).toHaveLength(1)
      expect(view.batchStatus).toBe('paused')
      expect(view.completedCount).toBe(0)
      expect(view.blockedCount).toBe(1)
      const waiting = view.items[0]!
      expect(waiting.pendingDecision).toMatchObject({ stepId: 'gate', approvalId: null, approvalStatus: null })
      // 还没有确认卡（05D D4 复审修正 D4-01）：条目如实显示在等决定，但没有可裁决的入口；条目没失败所以没有重试
      expect(view.availableActions.map((action) => action.kind)).toEqual(['cancel'])

      // 状态回写给这次停靠补了卡：每个可选动作一个按钮，都指向这张卡；候选摘要不经界面传递
      const pending = fx.host.coordinator.status(assoc.runId).items[0]!.pendingReview!
      const card = ensureWorkflowDecisionApproval(fx.store, {
        projectId: fx.projectId,
        task: fx.task,
        run: fx.store.getWorkflowRun(assoc.runId)!,
        itemId: waiting.itemId,
        pending
      })
      view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)!
      expect(view.items[0]!.pendingDecision).toMatchObject({ approvalId: card.id, approvalStatus: 'pending' })
      expect(view.availableActions).toEqual([
        { kind: 'cancel', runId: assoc.runId, label: '取消运行' },
        { kind: 'decision', runId: assoc.runId, itemId: waiting.itemId, action: 'approve', approvalId: card.id, label: `${waiting.itemId}：approve` },
        { kind: 'decision', runId: assoc.runId, itemId: waiting.itemId, action: 'reject', approvalId: card.id, label: `${waiting.itemId}：reject` }
      ])
      expect(JSON.stringify(view.availableActions)).not.toContain(pending.candidateDigest)

      // 人裁决之后卡不再等人：决定按钮消失（决定已经记录，由宿主应用）
      resolveApproval(fx.store, card.id, 'approved', '测试：人已批准')
      view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)!
      expect(view.items[0]!.pendingDecision).toMatchObject({ approvalId: card.id, approvalStatus: 'approved' })
      expect(view.availableActions.map((action) => action.kind)).toEqual(['cancel'])
    } finally {
      fx.dispose()
    }
  })

  it('库里-only 的运行：投影如实标未知，不给重试与决定；终态批次不再给取消', async () => {
    const fx = setupView()
    try {
      const assoc = fx.startRun('view-stored')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')
      // 宿主销毁：运行只剩库里的投影
      disposeProjectWorkflowHost(fx.store, fx.projectId)
      const view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(view).not.toBeNull()
      if (!view) return
      expect(view.source).toBe('stored')
      expect(view.items[0]!.unresolvedCalls).toBeNull()
      expect(view.items[0]!.drives).toBeNull()
      expect(view.items[0]!.pendingDecision).toBeNull()
      // 库里-only：只有取消可给（运行还没到终态）；重试与决定给不出，也绝不出现
      expect(view.availableActions.map((action) => action.kind)).toEqual(['cancel'])

      // 把条目投影改成完成（模拟成功批次）：终态之后连取消也不给
      fx.store.db
        .prepare("UPDATE workflow_items SET state = 'completed' WHERE run_id = ?")
        .run(assoc.runId)
      const done = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(done?.batchStatus).toBe('succeeded')
      expect(done?.availableActions).toEqual([])
    } finally {
      fx.dispose()
    }
  })

  it('候选与版本：运行交付表里已落库 / 已回填资产的输出按条目与输出键列出', async () => {
    const fx = setupView()
    try {
      const assoc = fx.startRun('view-candidates')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      // 模拟 D3 的落库与回填：先登记一份真实资产（外键指向 assets 表），再把输出回填到它上
      const value = '终稿摘要'
      const asset = fx.store.createAsset({
        projectId: fx.projectId,
        taskId: fx.task.id,
        runId: null,
        versionNo: 3,
        verificationStatus: 'pending_verification',
        kind: 'text',
        filePath: join(fx.dataDir, 'runs', 'view-candidates', 'answer.txt'),
        sha256: digestOf(value),
        metadataJson: '{}'
      })
      persistWorkflowItemOutputs(fx.store, assoc.runId, assoc.revision, 'only', [
        {
          outputKey: 'answer',
          portSchema: 'string',
          sha256: digestOf(value),
          byteLength: value.length,
          valueJson: JSON.stringify(value)
        }
      ])
      linkWorkflowItemOutputAsset(fx.store, assoc.runId, 'only', 'answer', asset.id, 3)
      const view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(view?.candidates).toHaveLength(1)
      const candidate = view?.candidates[0]!
      expect(candidate?.itemId).toBe('only')
      expect(candidate?.outputKey).toBe('answer')
      expect(candidate?.assetId).toBe(asset.id)
      expect(candidate?.assetVersion).toBe(3)
      expect(candidate?.sha256).toBe(digestOf(value))
    } finally {
      fx.dispose()
    }
  })
})

describe('05D D4 · MW18 关闭工具开关后，已有运行仍可查询和处理', () => {
  function botSessionState(store: AdeStore, sessionId: string): AdeMcpSessionRuntimeState | null {
    const session = store.getAgentSession(sessionId)
    if (!session) return null
    return {
      session,
      activeTurn: { runId: null, aborted: false, turnId: 'turn-mw18' },
      capabilityPassport: null,
      workspaceRoot: null,
      stopBlocked: false
    }
  }

  it('开关关闭：MCP 工具面拒绝 Workflow 工具调用并写审计；只读视图与只读状态查询照常', async () => {
    const fx = setupView()
    try {
      const assoc = fx.startRun('mw18-readonly')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')

      // 开关关闭时（V1.5 宿主策略默认解锁后需显式 0）：同一份裁决入口拒绝这四个工具，拒绝写审计
      const decision = decideAdeMcpToolAuthorization({
        store: fx.store,
        sessionId: fx.botSessionId,
        state: botSessionState(fx.store, fx.botSessionId),
        action: 'mcp.ade.bot.workflow.status',
        toolName: 'ade_workflow_status',
        botToolsRegistered: true,
        workflowToolsRegistered: false
      })
      expect(decision.decision.decision).toBe('deny')
      const blocked = fx.store
        .listAuditLogs(fx.projectId, 300)
        .filter((log) => log.eventType === 'execution_authorization' && log.decision === 'blocked')
      expect(blocked.length).toBeGreaterThanOrEqual(1)

      // 已存在的运行仍可查询：只读视图照常返回投影（停审批准确可见）
      const view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(view?.runId).toBe(assoc.runId)
      expect(view?.batchStatus).toBe('paused')
      // 只读状态查询（管家工具执行器内部路径）照常——开关只管 MCP 工具面的可见性
      const status = await fx.handlers.workflowStatus(fx.projectId, { runId: assoc.runId })
      expect(status.status).toBe('found')
    } finally {
      fx.dispose()
    }
  })

  it('开关关闭：任务级取消级联照常落意图并结束停在审批的条目（查询、取消、核账保留）', async () => {
    const fx = setupView()
    try {
      const assoc = fx.startRun('mw18-cancel')
      await waitFor(() => fx.host.coordinator.status(assoc.runId).batchStatus === 'paused')

      // 既有任务级取消路径（不走管家工具）：落意图 + 停在审批的条目直接结束
      const affected = cancelWorkflowRunsOfTask(fx.store, fx.task.id)
      expect(affected.map((run) => run.id)).toContain(assoc.runId)
      expect(workflowCancelRequested(fx.store, assoc.runId)).toBe(true)
      // 批次状态按投影现算：没有在途调用 → 已取消
      expect(workflowRunBatchStatus(fx.store, assoc.runId)).toBe('cancelled')
      // 取消之后仍可核账：库里的投影可读，历史终态不改
      const view = buildWorkflowTaskStatusView(fx.store, fx.task.id, fx.deps)
      expect(view?.batchStatus).toBe('cancelled')
      expect(view?.cancelled).toBe(true)
    } finally {
      fx.dispose()
    }
  })
})
