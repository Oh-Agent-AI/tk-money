/**
 * 05D D4 · MW14：状态查询、取消、决定、重试的跨项目与重复提交（规格 §6 / §11 MW14）。
 *
 * 四个工具各有跨项目与重复提交的用例，全部走宿主 MCP 服务的真实裁决入口（开关打开）：
 * - 跨项目：运行行不属于会话绑定的项目时按「不存在于当前项目」拒绝，拒绝理由与审计
 *   不携带其他项目的任何状态；只读的状态查询不记审计，写操作记在调用方自己的项目下；
 * - 重复提交：取消幂等（第二次取消不改状态、不落第二份取消意图）；决定只推进一次
 *   （重复决定返回 duplicate，第二步的委派调用数不变）；重试不会对同一条目重复派发
 *   （第二次重试被协调器按「只有失败条目可以重试」拒绝，委派调用数不变）；
 * - 身份：决定绑的是旧候选（stale_candidate）被拒；伪造 projectId 被 schema 拒绝。
 *   05D D4 复审修正 D4-01 之后决定只转达确认卡上人的裁决（见文件后半的 D4-01 用例）。
 * 副作用逐项断言：审计条数、取消意图时间戳、委派调用数（drivers / promptCalls）。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { Approval, ApprovalKind } from '../../shared/contracts'
import type { TurnHandlerDeps } from '../bot/turns'
import { createBotToolHandlers } from '../bot/tool-handlers'
import {
  ensureWorkflowDecisionApproval,
  resolveApprovalRequest,
  WORKFLOW_DECISION_APPROVAL_KIND
} from '../bot/workflow-decision-approval'
import { createApproval, resolveApproval } from '../db/approvals'
import { newId } from '../db/store-shared'
import { insertWorkflowTaskStart } from '../db/workflow-task-starts'
import { syncWorkflowRuns } from '../bot/workflow-run-sync'
import { buildWorkflowTaskStatusView } from '../executor/workflow-task-view'
import { parseProposedExecution } from '../../shared/execution'
import type { Task } from '../../shared/contracts'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { listWorkflowItemOutputs, workflowCancelRequested, workflowRunBatchStatus } from '../db/workflow-runs'
import { createSprint, closeSprint } from '../db/sprints'
import { AdeStore } from '../db/store'
import {readWaitingReviewSnapshot,persistWaitingReviewSnapshot} from '../db/workflow-review-archive'
import {digestOf} from '../workflow/canonical'
import { AdeMcpHost } from '../mcp/ade-mcp-host'
import type { AdeBotToolHandlers } from '../mcp/bot-tools'
import { getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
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
  readonly promptCalls: Array<{ text: string }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: FakeReply
  ) {}

  get sessionId(): string {
    return `native-d4-mw14-${FakeDriver.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  static sequence = 0

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text })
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

/** agent → review → agent：中间停在审批，决定提交之前第二步不派工（与 05C 同一份）。 */
function pausingKit(): WorkflowKit {
  return {
    id: 'pausing-d4',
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

/** agent → review → agent → review → agent：同一条目先后停在两个审批（gate / gate2）。 */
function twoGateKit(): WorkflowKit {
  return {
    id: 'two-gate-d4',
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
        out: { mid: 'string' }
      },
      {
        id: 'gate2',
        type: 'review',
        candidate: 'second.mid',
        actions: ['approve', 'reject'],
        in: {},
        out: { decision2: 'review.decision.v1' }
      },
      {
        id: 'third',
        type: 'agent',
        in: { prior: 'second.mid', decision: 'gate2.decision2' },
        goal: '第三步：收尾',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { final: 'string' }
      }
    ],
    outputs: { answer: 'third.final' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

interface McpCallResult {
  readonly payload: Record<string, unknown>
  readonly isError: boolean
}

interface ControlsFixture {
  readonly store: AdeStore
  readonly dbPath:string
  readonly projectId: string
  readonly otherProjectId: string
  readonly host: ReturnType<typeof getProjectWorkflowHost>
  readonly botSessionId: string
  readonly foreignSessionId: string
  readonly taskId: string
  readonly handlers: AdeBotToolHandlers
  readonly deps: WorkflowHostDeps
  readonly drivers: FakeDriver[]
  readonly callTool: (sessionId: string, name: string, args: Record<string, unknown>) => Promise<McpCallResult>
  readonly startPausedRun: (
    requestId: string,
    kit?: WorkflowKit,
    taskId?: string
  ) => Promise<ReturnType<ReturnType<typeof getProjectWorkflowHost>['coordinator']['startRun']>>
  /** 两个审批点的 Kit：同一条目先后停在两个停靠（旧候选用）。 */
  readonly startTwoGateRun: (requestId: string) => Promise<ReturnType<ReturnType<typeof getProjectWorkflowHost>['coordinator']['startRun']>>
  readonly auditsOf: (eventType: string) => Array<{ decision: string; reason: string | null; metadataJson: string }>
  readonly foreignAudits: () => Array<{ eventType: string; decision: string; reason: string | null; metadataJson: string }>
  readonly dispose: () => void
}

async function setupControls(persistent=false): Promise<ControlsFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-mw14-'))
  tempDirs.push(dir)
  const dbPath=persistent?join(dir,'snapshot.sqlite'):':memory:'
  const store = new AdeStore(dbPath)
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, () => ({
        stopReason: 'end_turn',
        // 三个 out 端口（report / mid / final）都给出，每一步都能完成；缺端口会让那一步失败、条目变失败
        text: '{"report":"第一步摘要","mid":"中间摘要","final":"终稿摘要"}'
      }))
      drivers.push(driver)
      return driver
    }
  })
  const project = store.createProject({ name: 'MW14 主项目', category: 'SaaS' })
  const otherProject = store.createProject({ name: 'MW14 隔壁项目', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '承载运行的 Task',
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

  // 主项目一个管家会话；隔壁项目一个管家会话（伪造身份 / 跨项目用它）
  const botSession = store.createAgentSession({
    projectId: project.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    status: 'active',
    surface: 'bot',
    purpose: 'interactive'
  })
  const foreignSession = store.createAgentSession({
    projectId: otherProject.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    status: 'active',
    surface: 'bot',
    purpose: 'interactive'
  })

  let turnSeq = 0
  const mcp = new AdeMcpHost({
    store,
    getSessionState: (sessionId) => {
      const session = store.getAgentSession(sessionId)
      if (!session) return null
      return {
        session,
        activeTurn: { runId: null, aborted: false, turnId: `turn-mw14-${turnSeq++}` },
        capabilityPassport: null,
        workspaceRoot: null,
        stopBlocked: false
      }
    },
    botTools: () => handlers,
    workflowBotTools: () => true
  })
  const botConfig = await mcp.issueSessionConfig(botSession.id)
  const foreignConfig = await mcp.issueSessionConfig(foreignSession.id)
  const port = Number(botConfig.url.match(/:(\d+)\/mcp/)?.[1])
  const tokens = new Map<string, string>([
    [botSession.id, botConfig.headers[0]!.value.replace(/^Bearer\s+/i, '')],
    [foreignSession.id, foreignConfig.headers[0]!.value.replace(/^Bearer\s+/i, '')]
  ])

  async function callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<McpCallResult> {
    const token = tokens.get(sessionId)
    if (!token) throw new Error('没有这个会话的凭据')
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    })
    expect(response.status).toBe(200)
    const replyJson = (await response.json()) as Record<string, unknown>
    if (replyJson.error !== undefined) {
      return { payload: replyJson as Record<string, unknown>, isError: true }
    }
    const result = replyJson.result as { content: Array<{ text: string }>; isError?: boolean }
    return {
      payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      isError: result.isError === true
    }
  }

  async function startPausedRun(requestId: string, kit: WorkflowKit = pausingKit(), taskId = task.id) {
    const registry = deps.registry as FixtureRegistry
    const items = [{ itemId: 'only', input: {} }]
    const { confirmed } = planAndConfirm(registry, kit, items)
    const assoc = host.coordinator.startRun({
      projectId: project.id,
      requestId,
      taskId,
      kit,
      confirmed,
      items,
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal
    })
    await waitFor(() => host.coordinator.status(assoc.runId).batchStatus === 'paused')
    return assoc
  }

  const auditsOf = (eventType: string) =>
    store
      .listAuditLogs(project.id, 500)
      .filter((log) => log.eventType === eventType)
      .map((log) => ({ decision: log.decision, reason: log.reason, metadataJson: log.metadataJson }))
  const foreignAudits = () =>
    store
      .listAuditLogs(otherProject.id, 500)
      .map((log) => ({ eventType: log.eventType, decision: log.decision, reason: log.reason, metadataJson: log.metadataJson }))

  const dispose = (): void => {
    mcp.close()
    service.closeAll()
    store.close()
  }

  const startTwoGateRun = (requestId: string) => startPausedRun(requestId, twoGateKit())

  return {
    store,
    dbPath,
    projectId: project.id,
    otherProjectId: otherProject.id,
    taskId: task.id,
    handlers,
    deps,
    host,
    botSessionId: botSession.id,
    foreignSessionId: foreignSession.id,
    drivers,
    callTool,
    startPausedRun,
    startTwoGateRun,
    auditsOf,
    foreignAudits,
    dispose
  }
}

interface StatusFound {
  readonly status: 'found'
  readonly runId: string
  readonly batchStatus: string
  readonly waitingOn: ReadonlyArray<{ pendingReview: { candidateDigest: string; stepId: string } }>
}

function asFound(payload: Record<string, unknown>): StatusFound {
  expect(payload.status).toBe('found')
  return payload as unknown as StatusFound
}

describe('05D D4 · MW14 状态查询 / 取消 / 决定 / 重试的跨项目与重复提交', () => {
  it('状态查询：跨项目的 runId 拒绝且不泄露状态；重复查询幂等（同一运行同一结果）', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-status')
      // 隔壁项目的管家会话查主项目的运行：按「不存在于当前项目」拒绝，理由不带任何状态词
      const cross = await fx.callTool(fx.foreignSessionId, 'ade_workflow_status', { runId: assoc.runId })
      // 执行器的拒绝是成功回包里带 status: 'error' 的结果对象（不改写成功 / 失败语义）
      expect(cross.payload.status).toBe('error')
      expect(String(cross.payload.reason)).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能查看`)
      expect(String(cross.payload.reason)).not.toMatch(/paused|waiting|succeeded|批次|候选/)

      // 重复查询幂等：两次查同一个运行，结果逐字一致；只读查询不写审计
      const first = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      const second = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(first.isError).toBe(false)
      expect(second.payload).toEqual(first.payload)
      expect(asFound(second.payload).batchStatus).toBe('paused')
      expect(fx.auditsOf('workflow_status')).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('取消：跨项目拒绝并审计在调用方项目下；重复取消幂等（取消意图只落一次）', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-cancel')

      // 跨项目取消：拒绝 + 审计记在隔壁项目下，不带主项目的状态；主项目的运行没有被取消
      const cross = await fx.callTool(fx.foreignSessionId, 'ade_workflow_cancel', { runId: assoc.runId })
      expect(cross.payload.status).toBe('error')
      expect(String(cross.payload.reason)).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能取消`)
      const foreign = fx.foreignAudits().filter((log) => log.decision === 'blocked')
      expect(foreign).toHaveLength(1)
      expect(foreign[0]!.reason).not.toMatch(/paused|waiting|批次状态/)
      expect(foreign[0]!.metadataJson).toContain(assoc.runId)
      expect(workflowCancelRequested(fx.store, assoc.runId)).toBe(false)

      // 第一次取消：停在审批的条目直接结束，批次 cancelled
      const first = await fx.callTool(fx.botSessionId, 'ade_workflow_cancel', { runId: assoc.runId })
      expect(first.isError).toBe(false)
      expect(first.payload.status).toBe('cancel_requested')
      expect(first.payload.batchStatus).toBe('cancelled')
      const intentAtFirst = fx.store.getWorkflowRun(assoc.runId)!.cancelRequestedAt
      expect(intentAtFirst).not.toBeNull()

      // 重复取消：幂等——同样的终态，取消意图时间戳不变，主项目只有这一条取消审计
      const duplicate = await fx.callTool(fx.botSessionId, 'ade_workflow_cancel', { runId: assoc.runId })
      expect(duplicate.isError).toBe(false)
      expect(duplicate.payload.batchStatus).toBe('cancelled')
      expect(fx.store.getWorkflowRun(assoc.runId)!.cancelRequestedAt).toBe(intentAtFirst)
      expect(fx.auditsOf('workflow_cancel').filter((log) => log.decision === 'allowed')).toHaveLength(2)
    } finally {
      fx.dispose()
    }
  })

  it('决定：跨项目拒绝；没有人工确认不推进；旧候选拒绝（不派工）；人批准的确认卡转达后接受；重复决定只推进一次', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-decision')
      expect(fx.drivers).toHaveLength(1)

      // 跨项目决定：拒绝 + 审计在隔壁项目下，主项目的运行没有推进
      const cross = await fx.callTool(fx.foreignSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: 'whatever'
      })
      expect(cross.payload.status).toBe('error')
      expect(String(cross.payload.reason)).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能转达决定`)
      expect(fx.drivers).toHaveLength(1)

      // 没有人工确认：拒绝，不派工
      const unconfirmed = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: 'appr-none'
      })
      expect(unconfirmed.isError).toBe(false)
      expect(unconfirmed.payload).toMatchObject({ status: 'error', reason: 'human_confirmation_unverified' })
      expect(fx.drivers).toHaveLength(1)

      // 旧候选（人批的是别的候选摘要）：stale_candidate 拒绝，不派工
      const staleCard = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, needPending(fx, assoc.runId)), candidateDigest: 'stale-digest-of-old-candidate', decidedAction: 'approve' },
        { status: 'approved' }
      )
      const stale = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: staleCard.id
      })
      expect(stale.isError).toBe(false)
      expect(stale.payload).toMatchObject({ status: 'error', reason: 'stale_candidate' })
      expect(fx.drivers).toHaveLength(1)

      // 人批准了当前候选的确认卡：转达接受，第二步派工
      const card = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, needPending(fx, assoc.runId)), decidedAction: 'approve' },
        { status: 'approved' }
      )
      const accepted = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: card.id
      })
      expect(accepted.isError).toBe(false)
      expect(accepted.payload).toMatchObject({ status: 'accepted', approvalId: card.id })
      await waitFor(() => fx.drivers.length === 2)
      const secondStepCalls = fx.drivers[1]!.promptCalls.length

      // 重复决定：duplicate——只推进一次，第二步没有第二次派工
      const duplicate = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: card.id
      })
      expect(duplicate.isError).toBe(false)
      expect(duplicate.payload).toMatchObject({ status: 'duplicate', approvalId: card.id })
      expect(fx.drivers[1]!.promptCalls.length).toBe(secondStepCalls)

      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const final = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(asFound(final.payload).batchStatus).toBe('succeeded')

      // 审计：跨项目的拒绝记在隔壁项目；主项目 2 条 blocked（没有确认、旧候选）、2 条 allowed（接受与重复）
      expect(fx.foreignAudits().filter((log) => log.decision === 'blocked')).toHaveLength(1)
      const decisionAudits = fx.auditsOf('workflow_decision')
      expect(decisionAudits.filter((log) => log.decision === 'blocked')).toHaveLength(2)
      expect(decisionAudits.filter((log) => log.decision === 'allowed')).toHaveLength(2)
      expect(decisionAudits.every((log) => log.metadataJson.includes(assoc.runId))).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('重试：跨项目拒绝；重复重试不对同一条目二次派发（协调器按非失败条目拒绝）', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-retry')

      // 跨项目重试：拒绝 + 审计在隔壁项目下，主项目的条目没有重新派发
      const cross = await fx.callTool(fx.foreignSessionId, 'ade_workflow_retry', {
        runId: assoc.runId,
        itemId: 'only'
      })
      expect(cross.payload.status).toBe('error')
      expect(String(cross.payload.reason)).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能重试`)
      expect(fx.foreignAudits().filter((log) => log.decision === 'blocked')).toHaveLength(1)
      expect(fx.drivers).toHaveLength(1)

      // 用正确候选推进到全部完成：条目不再是失败状态
      // 人在停靠的确认卡上批准，管家转达：推进到全部完成，条目不再是失败状态
      const approved = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, needPending(fx, assoc.runId)), decidedAction: 'approve' },
        { status: 'approved' }
      )
      const accepted = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: approved.id
      })
      expect(accepted.payload.status).toBe('accepted')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)

      // 重复提交重试（条目已完成）：第一次就被协调器按「只有失败条目可以重试」拒绝，
      // 第二次同样拒绝——两次都不产生新的委派调用
      const first = await fx.callTool(fx.botSessionId, 'ade_workflow_retry', { runId: assoc.runId, itemId: 'only' })
      expect(first.payload.status).toBe('error')
      expect(String(first.payload.reason)).toContain('只有失败条目可以重试')
      const second = await fx.callTool(fx.botSessionId, 'ade_workflow_retry', { runId: assoc.runId, itemId: 'only' })
      expect(second.payload.status).toBe('error')
      expect(String(second.payload.reason)).toContain('只有失败条目可以重试')
      const totalPrompts = fx.drivers.reduce((sum, driver) => sum + driver.promptCalls.length, 0)
      expect(totalPrompts).toBe(2)

      // 主项目没有任何 allowed 的重试审计（两次都没有真的重派）
      expect(fx.auditsOf('workflow_retry').filter((log) => log.decision === 'allowed')).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('身份：伪造 projectId 的决定与重试都被 schema 拒绝，不触达宿主执行器', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-forged')

      // 决定带伪造 projectId：strict schema 拒绝（invalid_argument），运行保持原状
      const forgedDecision = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: 'whatever',
        projectId: fx.otherProjectId
      })
      expect(forgedDecision.isError).toBe(true)
      expect(forgedDecision.payload.error).toBe('invalid_argument')

      // 重试带伪造 projectId：同样拒绝
      const forgedRetry = await fx.callTool(fx.botSessionId, 'ade_workflow_retry', {
        runId: assoc.runId,
        itemId: 'only',
        projectId: fx.otherProjectId
      })
      expect(forgedRetry.isError).toBe(true)
      expect(forgedRetry.payload.error).toBe('invalid_argument')

      // 两次伪造都没有触达执行器，也没有写 workflow_* 审计；批次仍然停在审批
      expect(fx.drivers).toHaveLength(1)
      expect(fx.auditsOf('workflow_decision')).toHaveLength(0)
      expect(fx.auditsOf('workflow_retry')).toHaveLength(0)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('paused')
    } finally {
      fx.dispose()
    }
  })
})

interface PendingDock {
  readonly stepId: string
  readonly interruptId: string
  readonly revision: number
  readonly candidateDigest: string
  readonly actions: readonly string[]
}

/** 协调器里这次停靠的待审信息（带停靠点标识）；条目不在等决定时返回 null。 */
function livePending(fx: ControlsFixture, runId: string, itemId = 'only'): PendingDock | null {
  return fx.host.coordinator.status(runId).items.find((item) => item.itemId === itemId)?.pendingReview ?? null
}

/** 管家会话转达一次决定（只给确认卡标识）。 */
function relayOf(fx: ControlsFixture, runId: string, approvalId: string): Promise<McpCallResult> {
  return fx.callTool(fx.botSessionId, 'ade_workflow_decision', { runId, itemId: 'only', approvalId })
}

function needPending(fx: ControlsFixture, runId: string, itemId = 'only'): PendingDock {
  const pending = livePending(fx, runId, itemId)
  if (!pending) throw new Error('条目没有停在审批')
  return pending
}

/** 确认卡的负载（与状态回写补卡时写的同一个形状）。 */
function dockPayload(runId: string, pending: PendingDock, itemId = 'only'): Record<string, unknown> {
  return {
    v: 1,
    runId,
    itemId,
    stepId: pending.stepId,
    interruptId: pending.interruptId,
    revision: pending.revision,
    candidateDigest: pending.candidateDigest,
    actions: [...pending.actions]
  }
}

/** 直接造一张确认卡（伪造 / 旧候选用）：不经停靠，可指定项目、种类与人是否已裁决。 */
function craftedCard(
  fx: ControlsFixture,
  payload: Record<string, unknown>,
  options: { projectId?: string; kind?: ApprovalKind; status?: 'pending' | 'approved' | 'rejected' } = {}
): Approval {
  const card = createApproval(fx.store, {
    projectId: options.projectId ?? fx.projectId,
    taskId: fx.taskId,
    kind: options.kind ?? WORKFLOW_DECISION_APPROVAL_KIND,
    title: '测试：手工构造的确认卡',
    payloadJson: JSON.stringify(payload)
  })
  return options.status && options.status !== 'pending'
    ? resolveApproval(fx.store, card.id, options.status, '测试：人已裁决')
    : card
}

describe('05D D4 · 复审修正 D4-01：人工审批必须有宿主可验证的确认依据', () => {
  it('复现用例：没有任何人工确认记录，管家拿状态查询里的候选摘要自行提交 approve——现在被拒绝，第二步不派工', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('d4-01-repro')
      const statusOut = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      const digest = asFound(statusOut.payload).waitingOn[0]!.pendingReview.candidateDigest
      // 没有任何人工确认：确认卡一张都没有
      expect(fx.store.listApprovals(fx.projectId)).toHaveLength(0)

      // 修正前（f421e78）：下面这次调用返回 accepted，第二步随即派工。
      // 模型给的 action / digest / note（声明「CEO 批准」）不是人工授权：schema 直接拒绝
      const selfApproved = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: 'CEO 批准当前候选'
      })
      expect(selfApproved.isError).toBe(true)
      expect(selfApproved.payload.error).toBe('invalid_argument')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('paused')
      expect(fx.host.coordinator.status(assoc.runId).items[0]!.state).toBe('waiting_review')
      // 附上「已确认」的声明同样不是授权
      const claimed = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        approvalId: 'whatever',
        confirmed: true,
        note: 'CEO 已经口头同意'
      })
      expect(claimed.isError).toBe(true)
      expect(fx.drivers).toHaveLength(1)
      // schema 拒绝不触达执行器：没有 workflow_decision 审计
      expect(fx.auditsOf('workflow_decision')).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('无人工确认：没有确认卡、或卡还在等人——转达被拒并留审计，运行保持停靠、不派工', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('d4-01-no-confirmation')
      const noCard = await relayOf(fx, assoc.runId, 'appr-none')
      expect(noCard.isError).toBe(false)
      expect(noCard.payload).toMatchObject({ status: 'error', reason: 'human_confirmation_unverified' })
      expect(String(noCard.payload.summary)).toContain('人确认之前审批节点不会推进')

      // 状态回写给这次停靠补了卡，人还没裁决
      const pending = needPending(fx, assoc.runId)
      const card = ensureWorkflowDecisionApproval(fx.store, {
        projectId: fx.projectId,
        task: fx.store.getTask(fx.taskId)!,
        run: fx.store.getWorkflowRun(assoc.runId)!,
        itemId: 'only',
        pending
      })
      expect(card.status).toBe('pending')
      // 同一次停靠只补一张
      expect(
        ensureWorkflowDecisionApproval(fx.store, {
          projectId: fx.projectId,
          task: fx.store.getTask(fx.taskId)!,
          run: fx.store.getWorkflowRun(assoc.runId)!,
          itemId: 'only',
          pending
        }).id
      ).toBe(card.id)
      const stillWaiting = await relayOf(fx, assoc.runId, card.id)
      expect(stillWaiting.payload).toMatchObject({ status: 'error', reason: 'human_confirmation_pending' })

      // 状态查询如实给出确认卡与状态；候选摘要不再写给模型（它只用于宿主侧的身份与版本匹配）
      const statusOut = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(asFound(statusOut.payload).waitingOn[0]!.pendingReview).toMatchObject({
        approvalId: card.id,
        approvalStatus: 'pending'
      })
      expect(String(statusOut.payload.summary)).toContain('等人裁决')
      expect(String(statusOut.payload.summary)).not.toContain(pending.candidateDigest.slice(0, 12))

      expect(fx.drivers).toHaveLength(1)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('paused')
      // 两次没有推进的转达都留审计（列表新→旧），带确认卡标识与拒绝代码
      const blocked = fx.auditsOf('workflow_decision').filter((log) => log.decision === 'blocked')
      expect(
        blocked.map((log) => (JSON.parse(log.metadataJson) as { confirmation: string }).confirmation)
      ).toEqual(['human_confirmation_pending', 'human_confirmation_unverified'])
    } finally {
      fx.dispose()
    }
  })

  it('伪造确认：别的种类的审批、别的项目的确认卡、绑定别的运行或别的条目的卡、残缺的卡——一律不推进，拒绝理由是同一句话', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('d4-01-forged')
      const pending = needPending(fx, assoc.runId)
      const bindings: Array<[string, Approval]> = [
        ['别的种类的审批（发布确认，人真的批准过）', craftedCard(fx, { v: 1 }, { kind: 'publish_confirm', status: 'approved' })],
        ['别的项目的工作流确认卡（人已批准）', craftedCard(fx, dockPayload(assoc.runId, pending), { projectId: fx.otherProjectId, status: 'approved' })],
        ['绑定别的运行', craftedCard(fx, { ...dockPayload('run-other', pending), decidedAction: 'approve' }, { status: 'approved' })],
        ['绑定别的条目', craftedCard(fx, { ...dockPayload(assoc.runId, pending, 'other-item'), decidedAction: 'approve' }, { status: 'approved' })],
        ['负载残缺', craftedCard(fx, { v: 1 }, { status: 'approved' })],
        ['没有记录人选的动作（状态被直接改成已批准）', craftedCard(fx, { ...dockPayload(assoc.runId, pending) }, { status: 'approved' })]
      ]
      const summaries = new Set<string>()
      for (const [label, card] of bindings) {
        const outcome = await relayOf(fx, assoc.runId, card.id)
        expect(outcome.payload.status, label).toBe('error')
        expect(outcome.payload.reason, label).toBe('human_confirmation_unverified')
        summaries.add(String(outcome.payload.summary))
      }
      // 不泄露任何状态：六种伪造的拒绝理由完全相同
      expect(summaries.size).toBe(1)
      expect([...summaries][0]).not.toMatch(/publish_confirm|other-item|run-other|paused|gate/)
      expect(fx.drivers).toHaveLength(1)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('paused')
      // 别的项目的确认卡原封不动：没有应用记录，隔壁项目也没有工作流决定的审计
      const foreignCard = bindings[1]![1]
      expect(fx.store.getApproval(foreignCard.id)!.status).toBe('approved')
      expect(JSON.parse(fx.store.getApproval(foreignCard.id)!.payloadJson).relay).toBeUndefined()
      expect(fx.foreignAudits().filter((log) => log.eventType === 'workflow_decision')).toHaveLength(0)
      // 六次都在主项目留了 blocked 审计
      expect(fx.auditsOf('workflow_decision').filter((log) => log.decision === 'blocked')).toHaveLength(6)
    } finally {
      fx.dispose()
    }
  })

  it('旧候选：人在前一个停靠批准过的卡不能用到同一条目的新停靠上；绑了别的候选摘要的卡同样拒绝', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startTwoGateRun('d4-01-stale')
      const first = needPending(fx, assoc.runId)
      const firstCard = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, first), decidedAction: 'approve' },
        { status: 'approved' }
      )
      expect((await relayOf(fx, assoc.runId, firstCard.id)).payload.status).toBe('accepted')
      // 第二步跑完停在第二个审批：同一条目、新的停靠点、新的候选
      await waitFor(
        () =>
          fx.host.coordinator.status(assoc.runId).batchStatus === 'paused' &&
          fx.drivers.length === 2 &&
          livePending(fx, assoc.runId)?.stepId === 'gate2'
      )
      const second = needPending(fx, assoc.runId)
      expect(second.interruptId).not.toBe(first.interruptId)
      expect(second.candidateDigest).not.toBe(first.candidateDigest)

      // 用前一个停靠的卡转达：拒绝（人看的是旧候选，不重放到新候选），不派工
      const stale = await relayOf(fx, assoc.runId, firstCard.id)
      expect(stale.payload).toMatchObject({ status: 'error', reason: 'stale_candidate' })
      expect(String(stale.payload.summary)).toContain('旧候选')
      // 当前停靠、但绑了别的候选摘要的卡：同样拒绝
      const wrongDigest = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, second), candidateDigest: 'digest-of-old-candidate', decidedAction: 'approve' },
        { status: 'approved' }
      )
      expect((await relayOf(fx, assoc.runId, wrongDigest.id)).payload).toMatchObject({
        status: 'error',
        reason: 'stale_candidate'
      })
      expect(fx.drivers).toHaveLength(2)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('paused')

      // 人在新停靠的卡上批准：应用，第三步派工，运行跑完
      const secondCard = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, second), decidedAction: 'approve' },
        { status: 'approved' }
      )
      expect((await relayOf(fx, assoc.runId, secondCard.id)).payload.status).toBe('accepted')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const final = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(asFound(final.payload).batchStatus).toBe('succeeded')
      expect(fx.drivers).toHaveLength(3)
      const blocked = fx.auditsOf('workflow_decision').filter((log) => log.decision === 'blocked')
      expect(blocked).toHaveLength(2)
      expect(blocked.every((log) => log.reason?.includes('stale_candidate') ?? false)).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('重复提交：同一张卡转达两次只推进一次；审计里两次都带确认卡标识', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('d4-01-duplicate')
      // 人在卡上批准，但宿主还没有应用（没有执行器的装配）：由管家转达
      const card = craftedCard(
        fx,
        { ...dockPayload(assoc.runId, needPending(fx, assoc.runId)), decidedAction: 'approve' },
        { status: 'approved' }
      )
      const first = await relayOf(fx, assoc.runId, card.id)
      expect(first.payload.status).toBe('accepted')
      await waitFor(() => fx.drivers.length === 2)
      const secondStepCalls = fx.drivers[1]!.promptCalls.length
      const second = await relayOf(fx, assoc.runId, card.id)
      expect(second.payload).toMatchObject({ status: 'duplicate', approvalId: card.id })
      expect(String(second.payload.summary)).toContain('已经应用过')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      // 第二步只有一次派工，运行只有两个会话
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls.length).toBe(secondStepCalls)
      const allowed = fx.auditsOf('workflow_decision').filter((log) => log.decision === 'allowed')
      expect(allowed.map((log) => (JSON.parse(log.metadataJson) as { approvalId: string }).approvalId)).toEqual([
        card.id,
        card.id
      ])
    } finally {
      fx.dispose()
    }
  })

  it('合法人工确认：人在确认卡上批准或驳回——宿主记录裁决并立刻应用；同一裁决幂等、改判与卡上没有的动作被拒', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('d4-01-legit')
      const card = ensureWorkflowDecisionApproval(fx.store, {
        projectId: fx.projectId,
        task: fx.store.getTask(fx.taskId)!,
        run: fx.store.getWorkflowRun(assoc.runId)!,
        itemId: 'only',
        pending: needPending(fx, assoc.runId)
      })
      const deps = { store: fx.store, workflowHandlers: fx.handlers }

      // 批准（APPROVALS_RESOLVE 的处理函数）：裁决落库并立刻应用，第二步派工
      const resolved = await resolveApprovalRequest(deps, {
        approvalId: card.id,
        status: 'approved',
        note: 'CEO 批准当前候选'
      })
      expect(resolved.status).toBe('approved')
      expect(resolved.decisionNote).toBe('CEO 批准当前候选')
      expect(JSON.parse(resolved.payloadJson)).toMatchObject({
        decidedAction: 'approve',
        relay: { status: 'accepted' }
      })
      await waitFor(() => fx.drivers.length === 2)
      // 人的裁决有记录：actor 是 user 的 approval.approved，带确认卡标识——这是唯一的授权来源
      const human = fx.store.listAuditLogs(fx.projectId, 500).find((log) => log.eventType === 'approval_approved')
      expect(human).toMatchObject({ actor: 'user', decision: 'allowed', taskId: fx.taskId })
      expect(human!.metadataJson).toContain(card.id)
      // 同一个裁决重复提交：幂等（不重写裁决时间），也不再次推进
      const again = await resolveApprovalRequest(deps, { approvalId: card.id, status: 'approved' })
      expect(again.resolvedAt).toBe(resolved.resolvedAt)
      // 改判被拒：裁决是最终的
      await expect(resolveApprovalRequest(deps, { approvalId: card.id, status: 'rejected' })).rejects.toThrow('不能改判')
      // 管家转达人已经应用过的决定：如实说 duplicate
      const relayed = await relayOf(fx, assoc.runId, card.id)
      expect(relayed.payload.status).toBe('duplicate')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const final = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(asFound(final.payload).batchStatus).toBe('succeeded')
      expect(fx.drivers).toHaveLength(2)

      // 驳回：另一个运行，人在卡上驳回 → 应用 reject，第二步带着驳回继续
      const second = await fx.startPausedRun('d4-01-legit-reject')
      const secondCard = ensureWorkflowDecisionApproval(fx.store, {
        projectId: fx.projectId,
        task: fx.store.getTask(fx.taskId)!,
        run: fx.store.getWorkflowRun(second.runId)!,
        itemId: 'only',
        pending: needPending(fx, second.runId)
      })
      const rejected = await resolveApprovalRequest(deps, {
        approvalId: secondCard.id,
        status: 'rejected',
        note: '内容不行，重做'
      })
      expect(JSON.parse(rejected.payloadJson)).toMatchObject({
        decidedAction: 'reject',
        relay: { status: 'accepted' }
      })
      await fx.host.coordinator.waitUntilQuiescent(second.runId)

      // 卡上没有的动作 / 撤销 / 状态与动作不一致：拒绝，裁决不变、运行不动
      const third = await fx.startPausedRun('d4-01-legit-bad')
      const thirdCard = ensureWorkflowDecisionApproval(fx.store, {
        projectId: fx.projectId,
        task: fx.store.getTask(fx.taskId)!,
        run: fx.store.getWorkflowRun(third.runId)!,
        itemId: 'only',
        pending: needPending(fx, third.runId)
      })
      await expect(
        resolveApprovalRequest(deps, { approvalId: thirdCard.id, status: 'approved', action: 'ship_it' })
      ).rejects.toThrow('可选动作是 approve / reject')
      await expect(resolveApprovalRequest(deps, { approvalId: thirdCard.id, status: 'invalidated' })).rejects.toThrow(
        '不能撤销'
      )
      await expect(
        resolveApprovalRequest(deps, { approvalId: thirdCard.id, status: 'approved', action: 'reject' })
      ).rejects.toThrow('不一致')
      expect(fx.store.getApproval(thirdCard.id)!.status).toBe('pending')
      expect(fx.host.coordinator.status(third.runId).batchStatus).toBe('paused')
    } finally {
      fx.dispose()
    }
  })
})

describe('05D D4 · 复审修正 D4-01：状态回写维护确认卡（经启动记录登记的运行）', () => {
  function workflowTask(fx: ControlsFixture, title: string): Task {
    const parsed = parseProposedExecution(
      {
        mode: 'builtin',
        executorId: 'workflow_kit',
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
        workflow: {
          method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
          bindings: { source: { from: 'literal', value: '测试材料' } },
          selectionReason: '测试：声明工作流执行'
        }
      },
      { skillIds: [] }
    )
    if ('error' in parsed) throw new Error(parsed.error)
    const task = fx.store.createTask({
      projectId: fx.projectId,
      title,
      taskType: 'general',
      agentRole: 'research',
      execution: parsed.execution
    })
    fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: '测试：已认领' })
    return task
  }

  /** 经启动记录登记的停靠运行：状态回写只处理这种运行。 */
  async function parkedTrackedRun(fx: ControlsFixture, requestId: string, kit: WorkflowKit = pausingKit()) {
    const task = workflowTask(fx, `承载 ${requestId} 的 Task`)
    const recordId = newId('wfstart')
    const inserted = insertWorkflowTaskStart(fx.store, {
      id: recordId,
      projectId: fx.projectId,
      taskId: task.id,
      requestDigest: `digest-${requestId}`,
      attempt: 1,
      kitId: kit.id,
      kitVersion: kit.version,
      planHash: `plan-${requestId}`,
      confirmed: { planHash: `plan-${requestId}` } as never,
      goal: task.title
    })
    if (!inserted.ok) throw new Error('启动记录应当能写入')
    const assoc = await fx.startPausedRun(recordId, kit, task.id)
    return { task, assoc }
  }

  const sync = (fx: ControlsFixture) =>
    syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
  const invalidationAudits = (fx: ControlsFixture) =>
    fx.store
      .listAuditLogs(fx.projectId, 500)
      .filter((log) => log.eventType === 'workflow_decision_approval_invalidated')

  it('取消任务会作废待裁决的工作流审批并保留审计', async () => {
    const fx = await setupControls()
    try {
      const { task } = await parkedTrackedRun(fx, 'd4-task-cancel')
      sync(fx)
      const card = fx.store.listApprovals(fx.projectId)[0]!
      fx.store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user' })
      expect(fx.store.getApproval(card.id)).toMatchObject({
        status: 'invalidated', invalidatedReason: expect.stringContaining('任务已取消')
      })
      expect(invalidationAudits(fx)).toHaveLength(1)
      expect(() => resolveApproval(fx.store, card.id, 'approved')).toThrow('已失效')
    } finally {
      fx.dispose()
    }
  })

  it('周期结算按「取消」处置同样作废工作流审批并取消运行（E2E-23）', async () => {
    const fx = await setupControls()
    try {
      const { task, assoc } = await parkedTrackedRun(fx, 'd4-sprint-cancel')
      sync(fx)
      const card = fx.store.listApprovals(fx.projectId)[0]!
      const sprint = createSprint(fx.store, {
        projectId: fx.projectId,
        name: '周期一',
        goal: '核查',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        taskIds: [task.id]
      })
      closeSprint(fx.store, { sprintId: sprint.id, dispositions: { [task.id]: 'cancel' }, nextSprint: null, actor: 'user' })
      expect(fx.store.getApproval(card.id)).toMatchObject({
        status: 'invalidated', invalidatedReason: expect.stringContaining('周期结算')
      })
      expect(invalidationAudits(fx)).toHaveLength(1)
      expect(() => resolveApproval(fx.store, card.id, 'approved')).toThrow('已失效')
      expect(fx.store.getTask(task.id)!.status).toBe('cancelled')
      await waitFor(() => workflowRunBatchStatus(fx.store, assoc.runId) === 'cancelled')
    } finally {
      fx.dispose()
    }
  })

  it('原始状态写入取消同样作废工作流审批并取消运行（E2E-24）', async () => {
    const fx = await setupControls()
    try {
      const { task, assoc } = await parkedTrackedRun(fx, 'd4-raw-cancel')
      sync(fx)
      const card = fx.store.listApprovals(fx.projectId)[0]!
      fx.store.updateTaskStatus(task.id, 'cancelled')
      expect(fx.store.getApproval(card.id)).toMatchObject({
        status: 'invalidated', invalidatedReason: expect.stringContaining('任务已取消')
      })
      expect(invalidationAudits(fx)).toHaveLength(1)
      expect(() => resolveApproval(fx.store, card.id, 'approved')).toThrow('已失效')
      await waitFor(() => workflowRunBatchStatus(fx.store, assoc.runId) === 'cancelled')
    } finally {
      fx.dispose()
    }
  })

  it('停靠后补确认卡（同一次停靠只补一张）；取消运行后待确认卡作废并留审计，作废的卡不能批准也不能推进', async () => {
    const fx = await setupControls()
    try {
      const { task, assoc } = await parkedTrackedRun(fx, 'd4-01-sync-cancel')
      // 回写之前：条目停在审批，但还没有卡——任务详情给不出决定按钮（没有可裁决的入口）
      const before = buildWorkflowTaskStatusView(fx.store, task.id, fx.deps)!
      expect(before.items[0]!.pendingDecision).toMatchObject({ approvalId: null, approvalStatus: null })
      expect(before.availableActions.map((action) => action.kind)).toEqual(['cancel'])

      sync(fx)
      const cards = fx.store.listApprovals(fx.projectId)
      expect(cards).toHaveLength(1)
      expect(cards[0]).toMatchObject({ kind: 'workflow_decision', status: 'pending', taskId: task.id })
      expect(JSON.parse(cards[0]!.payloadJson)).toMatchObject({
        runId: assoc.runId,
        itemId: 'only',
        stepId: 'gate',
        interruptId: needPending(fx, assoc.runId).interruptId,
        candidateDigest: needPending(fx, assoc.runId).candidateDigest,
        actions: ['approve', 'reject']
      })
      expect(cards[0]!.detail).toContain('管家只能转达你的决定')
      // 回写把任务停到「需要你处理」，卡上写明去确认卡裁决
      expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
      expect(
        fx.store
          .listBotMessages(fx.projectId)
          .some((message) => message.kind === 'needs_you' && message.text.includes('管家只能转达你的决定') && message.text.includes('不占调度槽') && !message.text.includes('当前实例不能审批'))
      ).toBe(true)

      // 再扫一遍：同一次停靠不重复补卡
      sync(fx)
      expect(fx.store.listApprovals(fx.projectId)).toHaveLength(1)
      // 任务详情：每个可选动作一个按钮，都指向这张卡；卡上不给候选摘要
      const view = buildWorkflowTaskStatusView(fx.store, task.id, fx.deps)!
      expect(view.items[0]!.pendingDecision).toMatchObject({ approvalId: cards[0]!.id, approvalStatus: 'pending' })
      expect(view.availableActions).toEqual([
        { kind: 'cancel', runId: assoc.runId, label: '取消运行' },
        {
          kind: 'decision',
          runId: assoc.runId,
          itemId: 'only',
          action: 'approve',
          approvalId: cards[0]!.id,
          label: 'only：approve'
        },
        {
          kind: 'decision',
          runId: assoc.runId,
          itemId: 'only',
          action: 'reject',
          approvalId: cards[0]!.id,
          label: 'only：reject'
        }
      ])
      expect(JSON.stringify(view.availableActions)).not.toContain(needPending(fx, assoc.runId).candidateDigest)

      // 取消运行：批次到终态，还在等人的卡作废并留审计
      const cancelled = await fx.callTool(fx.botSessionId, 'ade_workflow_cancel', { runId: assoc.runId })
      expect(cancelled.payload.status).toBe('cancel_requested')
      sync(fx)
      expect(fx.store.getApproval(cards[0]!.id)).toMatchObject({
        status: 'invalidated',
        invalidatedReason: expect.stringContaining('运行已结束')
      })
      expect(invalidationAudits(fx)).toHaveLength(1)
      expect(invalidationAudits(fx)[0]!.metadataJson).toContain(cards[0]!.id)
      // 作废的卡不能批准、也不能用来推进
      expect(() => resolveApproval(fx.store, cards[0]!.id, 'approved')).toThrow('已失效')
      const relayed = await relayOf(fx, assoc.runId, cards[0]!.id)
      expect(relayed.payload).toMatchObject({ status: 'error', reason: 'human_confirmation_invalidated' })
      // 终态批次：任务详情没有任何可点动作
      expect(buildWorkflowTaskStatusView(fx.store, task.id, fx.deps)!.availableActions).toEqual([])
    } finally {
      fx.dispose()
    }
  })

  it('nonlocal waiting recovery notice is explicit, does not invalidate original owner card and is emitted once',async()=>{
    const fx=await setupControls(true)
    let foreign:AdeStore|undefined
    try{
      const {task,assoc}=await parkedTrackedRun(fx,'snapshot-recovery-notice')
      sync(fx)
      const card=fx.store.listApprovals(fx.projectId)[0]!
      foreign=new AdeStore(fx.dbPath)
      const context={store:foreign,projectId:fx.projectId,workflowHostDeps:fx.deps}
      syncWorkflowRuns(context);syncWorkflowRuns(context)
      const recovery=foreign.listBotMessages(fx.projectId).filter(message=>message.text.includes('待审快照若已保存'))
      expect(recovery).toHaveLength(1)
      expect(recovery[0]!.text).toContain('当前实例不能审批或继续')
      expect(foreign.getApproval(card.id)?.status).toBe('pending')
      const view=buildWorkflowTaskStatusView(foreign,task.id,fx.deps)!
      expect(view.items[0]?.storedReview).toMatchObject({status:'preserved',canContinue:false})
      expect(view.availableActions.every(action=>action.kind==='cancel')).toBe(true)
      expect(fx.host.coordinator.status(assoc.runId).items[0]?.pendingReview).toBeDefined()
    }finally{foreign?.close();fx.dispose()}
  })

  it('停靠点换了：新停靠有自己的卡，绑定旧停靠的待确认卡作废；人已经裁决过的卡是记录，不改写', async () => {
    const fx = await setupControls()
    try {
      const { assoc } = await parkedTrackedRun(fx, 'd4-01-sync-redock', twoGateKit())
      sync(fx)
      const firstCard = fx.store.listApprovals(fx.projectId)[0]!
      // 人在卡上批准 → 应用 → 第二步跑完停在第二个审批
      await resolveApprovalRequest(
        { store: fx.store, workflowHandlers: fx.handlers },
        { approvalId: firstCard.id, status: 'approved', note: '可以，继续' }
      )
      await waitFor(
        () =>
          fx.host.coordinator.status(assoc.runId).batchStatus === 'paused' &&
          fx.drivers.length === 2 &&
          livePending(fx, assoc.runId)?.stepId === 'gate2'
      )
      // 另有一张绑在第一个停靠上、还在等人的卡：新停靠之后它是旧的
      const stalePending = craftedCard(fx, JSON.parse(firstCard.payloadJson) as Record<string, unknown>)
      sync(fx)

      // 第一张卡保持「已批准」（人的裁决是记录，不改写）；旧停靠上等人的那张作废
      expect(fx.store.getApproval(firstCard.id)!.status).toBe('approved')
      expect(fx.store.getApproval(stalePending.id)).toMatchObject({
        status: 'invalidated',
        invalidatedReason: expect.stringContaining('停靠点已经变化')
      })
      // 新停靠有一张新的待确认卡，绑的是第二个审批的停靠点
      const current = fx.store
        .listApprovals(fx.projectId)
        .filter((approval) => approval.id !== firstCard.id && approval.id !== stalePending.id)
      expect(current).toHaveLength(1)
      expect(current[0]!.status).toBe('pending')
      expect(JSON.parse(current[0]!.payloadJson)).toMatchObject({
        stepId: 'gate2',
        interruptId: needPending(fx, assoc.runId).interruptId
      })
      expect(invalidationAudits(fx)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })
})

describe('P0 durable non-actionable waiting review snapshot',()=>{
  it('opens the same disk DB in another process/coordinator, preserves exact candidate, refuses approvals and tamper, original host still works',async()=>{
    const fx=await setupControls(true)
    let another:AdeStore|undefined
    try{
      const parsed=parseProposedExecution({mode:'builtin',executorId:'workflow_kit',inputArtifactIds:[],
        expectedOutputs:[{key:'report',kind:'text',required:true,acceptanceCriteria:[]}],
        workflow:{method:{source:'kit',kitId:'research-report',version:'1.0.0'},bindings:{source:{from:'literal',value:'synthetic fixture'}},selectionReason:'QA'}},{skillIds:[]})
      if('error' in parsed)throw Error(parsed.error)
      const task=fx.store.createTask({projectId:fx.projectId,title:'Snapshot QA',taskType:'research',agentRole:'research',execution:parsed.execution})
      const assoc=await fx.startPausedRun('snapshot-p0',pausingKit(),task.id)
      const run=fx.store.getWorkflowRun(assoc.runId)!
      const live=fx.host.coordinator.status(assoc.runId).items[0]!
      expect(live.state,live.error).toBe('waiting_review')
      const snap=readWaitingReviewSnapshot(fx.store,fx.projectId,assoc.runId,'only')
      expect(snap.status).toBe('preserved')
      if(snap.status!=='preserved')throw Error('snapshot missing')
      expect(snap.packet.pending).toEqual(live.pendingReview)
      expect(snap.packet.candidateHash).toBe(digestOf(snap.packet.candidate))
      expect(snap.packet.receipts).not.toHaveLength(0)
      expect(listWorkflowItemOutputs(fx.store,assoc.runId)).toHaveLength(0)
      // Independent OS process, same SQLite file, only reads synthetic QA row.
      const observed=spawnSync(process.execPath,['-e',
        "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(JSON.stringify(db.prepare('SELECT sha256 FROM workflow_review_snapshots WHERE run_id=?').get(process.argv[2])));db.close()",
        fx.dbPath,assoc.runId],{encoding:'utf8',timeout:10000,windowsHide:true})
      expect(observed.status,observed.stderr).toBe(0)
      expect(JSON.parse(observed.stdout)).toEqual({sha256:snap.sha256})
      const card=ensureWorkflowDecisionApproval(fx.store,{projectId:fx.projectId,task,run,itemId:'only',pending:live.pendingReview!})
      another=new AdeStore(fx.dbPath)
      const fresh=getProjectWorkflowHost(another,fx.projectId,fx.deps)
      const status=fresh.coordinator.status(assoc.runId)
      expect(status.source).toBe('stored')
      expect(status.items[0]).toMatchObject({state:'waiting_review',storedReviewSnapshot:snap,unresolvedCalls:null})
      expect(status.items[0]!.pendingReview).toBeUndefined()
      expect(status.items[0]!.outputs).toBeUndefined()
      const view=buildWorkflowTaskStatusView(another,task.id,fx.deps)!
      expect(view.source).toBe('stored')
      expect(view.items[0]?.pendingDecision).toBeNull()
      expect(view.items[0]?.storedReview).toMatchObject({status:'preserved',canContinue:false,sha256:snap.sha256,candidateDigest:live.pendingReview!.candidateDigest})
      expect(view.availableActions.every(action=>action.kind==='cancel')).toBe(true)
      expect(()=>fresh.coordinator.submitDecision(assoc.runId,'only',{action:'approve',digest:live.pendingReview!.candidateDigest})).toThrow(/不在本实例内存/)
      expect(()=>fresh.coordinator.retryItem(assoc.runId,'only')).toThrow()
      expect(()=>fresh.coordinator.deriveRun(assoc.runId,'snapshot-new')).toThrow()
      await expect(resolveApprovalRequest({store:another,workflowHandlers:null},{approvalId:card.id,status:'approved',action:'approve'})).rejects.toThrow(/历史快照只供查看/)
      expect(another.getApproval(card.id)?.status).toBe('pending')
      const damaged=craftedCard(fx,{malformed:true})
      await expect(resolveApprovalRequest({store:another,workflowHandlers:null},{approvalId:damaged.id,status:'approved'})).rejects.toThrow(/绑定无效/)
      expect(another.getApproval(damaged.id)?.status).toBe('pending')
      expect(readWaitingReviewSnapshot(another,fx.otherProjectId,assoc.runId,'only').status).toBe('invalid')
      const persisted=another.db.prepare('SELECT * FROM workflow_review_snapshots WHERE run_id=?').get(assoc.runId)!
      another.db.prepare("UPDATE workflow_review_snapshots SET sha256=? WHERE run_id=?").run('f'.repeat(64),assoc.runId)
      expect(readWaitingReviewSnapshot(another,fx.projectId,assoc.runId,'only').status).toBe('invalid')
      expect(fx.host.coordinator.submitDecision(assoc.runId,'only',{action:'approve',digest:live.pendingReview!.candidateDigest})).toMatchObject({status:'rejected',reason:'stale_candidate'})
      await expect(resolveApprovalRequest({store:fx.store,workflowHandlers:fx.handlers},{approvalId:card.id,status:'approved'})).rejects.toThrow(/待审快照无法核验/)
      expect(fx.store.getApproval(card.id)?.status).toBe('pending')
      another.db.prepare("UPDATE workflow_review_snapshots SET sha256=? WHERE run_id=?").run(snap.sha256,assoc.runId)
      // Idempotent duplicate with exact live receipt, conflicting bytes rejected.
      const snapshotInput={runId:run.id,projectId:run.projectId,itemId:'only',owner:run.leaseOwner!,revision:run.revision,
        pending:live.pendingReview!,candidate:snap.packet.candidate,outputs:snap.packet.outputs,
        receiptRefs:live.receiptRefs!,receiptStore:fx.host.receiptStore}
      persistWaitingReviewSnapshot(fx.store,snapshotInput)
      expect(()=>persistWaitingReviewSnapshot(fx.store,{...snapshotInput,outputs:{forged:'different'}})).toThrow(/CONFLICT/)
      expect(another.db.prepare('SELECT count(*) AS n FROM workflow_review_snapshots WHERE run_id=?').get(assoc.runId)).toEqual({n:1})
      // Legacy DB had waiting row without packet. No pretend recovery/approval.
      another.db.prepare('DELETE FROM workflow_review_snapshots WHERE run_id=?').run(assoc.runId)
      expect(readWaitingReviewSnapshot(another,fx.projectId,assoc.runId,'only')).toEqual({status:'unavailable',canContinue:false})
      persistWaitingReviewSnapshot(fx.store,snapshotInput)
      expect(listWorkflowItemOutputs(another,assoc.runId)).toHaveLength(0)
      expect(fx.drivers).toHaveLength(1)
      another.close();another=undefined
      const accepted=await resolveApprovalRequest({store:fx.store,workflowHandlers:fx.handlers},{approvalId:card.id,status:'approved',action:'approve'})
      expect(accepted.status).toBe('approved')
      expect(JSON.parse(accepted.payloadJson)).toMatchObject({relay:{status:'accepted'}})
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      expect(fx.host.coordinator.status(assoc.runId).batchStatus).toBe('succeeded')
      expect(fx.drivers).toHaveLength(2)
      expect(readWaitingReviewSnapshot(fx.store,fx.projectId,assoc.runId,'only').status).toBe('invalid')
      expect(()=>persistWaitingReviewSnapshot(fx.store,snapshotInput)).toThrow(/BINDING/)
      expect(persisted.sha256).toBe(snap.sha256)
      expect(Object.keys(snap.packet.receipts[0]!).sort()).toEqual(['executorKey','operationKey','receiptHash','requestDigest','stepId'].sort())
      fx.store.db.prepare('DELETE FROM workflow_runs WHERE id=?').run(assoc.runId)
      expect(fx.store.db.prepare('SELECT count(*) AS n FROM workflow_review_snapshots WHERE run_id=?').get(assoc.runId)).toEqual({n:0})
    }finally{another?.close();fx.dispose()}
  })
})

it('additive v71 to v72 migration retains historical waiting row but never invents a review packet',async()=>{
  const fx=await setupControls(true)
  const assoc=await fx.startPausedRun('legacy71')
  // Reconstruct only this isolated synthetic legacy schema; historical task/run remain untouched.
  fx.store.db.exec('DROP TABLE workflow_review_snapshots; DELETE FROM schema_migrations WHERE version=72')
  fx.dispose()
  const reopened=new AdeStore(fx.dbPath)
  try{
    expect(reopened.db.prepare('SELECT name FROM schema_migrations WHERE version=72').get()).toEqual({name:'workflow_review_snapshot_v72'})
    expect(reopened.db.prepare('SELECT state FROM workflow_items WHERE run_id=?').get(assoc.runId)).toEqual({state:'waiting_review'})
    expect(readWaitingReviewSnapshot(reopened,fx.projectId,assoc.runId,'only')).toEqual({status:'unavailable',canContinue:false})
    expect(listWorkflowItemOutputs(reopened,assoc.runId)).toHaveLength(0)
    expect(reopened.db.prepare('SELECT count(*) AS n FROM workflow_review_snapshots').get()).toEqual({n:0})
  }finally{reopened.close()}
})

it('after the original coordinator is closed, reopen the same disk DB and keep only the historical candidate',async()=>{
  const fx=await setupControls(true)
  const assoc=await fx.startPausedRun('snapshot-after-close')
  const original=readWaitingReviewSnapshot(fx.store,fx.projectId,assoc.runId,'only')
  expect(original.status).toBe('preserved')
  const pending=fx.host.coordinator.status(assoc.runId).items[0]!.pendingReview!
  const card=ensureWorkflowDecisionApproval(fx.store,{projectId:fx.projectId,
    task:fx.store.getTask(fx.taskId)!,run:fx.store.getWorkflowRun(assoc.runId)!,itemId:'only',pending})
  fx.dispose()
  const child=spawnSync(process.execPath,['-e',
    "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(JSON.stringify(db.prepare('SELECT sha256 FROM workflow_review_snapshots WHERE run_id=?').get(process.argv[2])));db.close()",
    fx.dbPath,assoc.runId],{encoding:'utf8',timeout:10000,windowsHide:true})
  expect(child.status,child.stderr).toBe(0)
  if(original.status!=='preserved')throw Error('snapshot unavailable')
  expect(JSON.parse(child.stdout)).toEqual({sha256:original.sha256})
  const reopened=new AdeStore(fx.dbPath)
  try{
    const host=getProjectWorkflowHost(reopened,fx.projectId,fx.deps)
    const view=host.coordinator.status(assoc.runId)
    expect(view.source).toBe('stored')
    expect(view.items[0]?.storedReviewSnapshot).toEqual(original)
    expect(view.items[0]?.pendingReview).toBeUndefined()
    await expect(resolveApprovalRequest({store:reopened,workflowHandlers:null},{approvalId:card.id,status:'approved'})).rejects.toThrow(/当前实例不能继续/)
    expect(reopened.getApproval(card.id)?.status).toBe('pending')
    expect(listWorkflowItemOutputs(reopened,assoc.runId)).toHaveLength(0)
    expect(fx.drivers).toHaveLength(1)
    console.info('P0_REOPENED_READ_ONLY_REVIEW',{sameSha256:original.sha256,canContinue:false,storedState:view.items[0]?.state,processRead:true,formalOutputs:0,newCalls:0})
  }finally{reopened.close()}
})
