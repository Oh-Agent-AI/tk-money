/**
 * 05D D4 · MW14：状态查询、取消、决定、重试的跨项目与重复提交（规格 §6 / §11 MW14）。
 *
 * 四个工具各有跨项目与重复提交的用例，全部走宿主 MCP 服务的真实裁决入口（开关打开）：
 * - 跨项目：运行行不属于会话绑定的项目时按「不存在于当前项目」拒绝，拒绝理由与审计
 *   不携带其他项目的任何状态；只读的状态查询不记审计，写操作记在调用方自己的项目下；
 * - 重复提交：取消幂等（第二次取消不改状态、不落第二份取消意图）；决定只推进一次
 *   （重复决定返回 duplicate，第二步的委派调用数不变）；重试不会对同一条目重复派发
 *   （第二次重试被协调器按「只有失败条目可以重试」拒绝，委派调用数不变）；
 * - 身份：决定带旧的候选摘要（stale_candidate）被拒；伪造 projectId 被 schema 拒绝。
 * 副作用逐项断言：审计条数、取消意图时间戳、委派调用数（drivers / promptCalls）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { TurnHandlerDeps } from '../bot/turns'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { workflowCancelRequested } from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { AdeMcpHost } from '../mcp/ade-mcp-host'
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

interface McpCallResult {
  readonly payload: Record<string, unknown>
  readonly isError: boolean
}

interface ControlsFixture {
  readonly store: AdeStore
  readonly projectId: string
  readonly otherProjectId: string
  readonly host: ReturnType<typeof getProjectWorkflowHost>
  readonly botSessionId: string
  readonly foreignSessionId: string
  readonly drivers: FakeDriver[]
  readonly callTool: (sessionId: string, name: string, args: Record<string, unknown>) => Promise<McpCallResult>
  readonly startPausedRun: (requestId: string) => Promise<ReturnType<ReturnType<typeof getProjectWorkflowHost>['coordinator']['startRun']>>
  readonly auditsOf: (eventType: string) => Array<{ decision: string; reason: string | null; metadataJson: string }>
  readonly foreignAudits: () => Array<{ decision: string; reason: string | null; metadataJson: string }>
  readonly dispose: () => void
}

async function setupControls(): Promise<ControlsFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-mw14-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, () => ({
        stopReason: 'end_turn',
        // 两个 out 端口（report / final）都给出，两步都能完成；缺 final 会让第二步失败、条目变失败
        text: '{"report":"第一步摘要","final":"终稿摘要"}'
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

  async function startPausedRun(requestId: string) {
    const registry = deps.registry as FixtureRegistry
    const kit = pausingKit()
    const items = [{ itemId: 'only', input: {} }]
    const { confirmed } = planAndConfirm(registry, kit, items)
    const assoc = host.coordinator.startRun({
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

  return {
    store,
    projectId: project.id,
    otherProjectId: otherProject.id,
    host,
    botSessionId: botSession.id,
    foreignSessionId: foreignSession.id,
    drivers,
    callTool,
    startPausedRun,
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

  it('决定：跨项目拒绝；过期候选摘要拒绝（不派工）；正确候选接受；重复决定只推进一次', async () => {
    const fx = await setupControls()
    try {
      const assoc = await fx.startPausedRun('mw14-decision')
      expect(fx.drivers).toHaveLength(1)
      const statusOut = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      const digest = asFound(statusOut.payload).waitingOn[0]!.pendingReview.candidateDigest

      // 跨项目决定：拒绝 + 审计在隔壁项目下，主项目的运行没有推进
      const cross = await fx.callTool(fx.foreignSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'whatever',
        note: '隔壁的决定'
      })
      expect(cross.payload.status).toBe('error')
      expect(String(cross.payload.reason)).toBe(`运行 ${assoc.runId} 不存在于当前项目，不能转达决定`)
      expect(fx.drivers).toHaveLength(1)

      // 旧候选摘要（过期修订）：stale_candidate 拒绝，不派工
      const stale = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest: 'stale-digest-of-old-candidate',
        note: 'CEO 看的是旧候选'
      })
      expect(stale.isError).toBe(false)
      expect(stale.payload.status).toBe('rejected')
      expect(stale.payload.reason).toBe('stale_candidate')
      expect(fx.drivers).toHaveLength(1)

      // 正确候选：接受，第二步派工
      const accepted = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: 'CEO 批准当前候选'
      })
      expect(accepted.isError).toBe(false)
      expect(accepted.payload.status).toBe('accepted')
      await waitFor(() => fx.drivers.length === 2)
      const secondStepCalls = fx.drivers[1]!.promptCalls.length

      // 重复决定：duplicate——只推进一次，第二步没有第二次派工
      const duplicate = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: '重复提交的同一决定'
      })
      expect(duplicate.isError).toBe(false)
      expect(duplicate.payload.status).toBe('duplicate')
      expect(fx.drivers[1]!.promptCalls.length).toBe(secondStepCalls)

      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)
      const final = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      expect(asFound(final.payload).batchStatus).toBe('succeeded')

      // 审计：1 条跨项目拒绝（在隔壁项目）、1 条 stale blocked、2 条 allowed（接受与重复）都在主项目
      const decisionAudits = fx.auditsOf('workflow_decision')
      expect(decisionAudits.filter((log) => log.decision === 'blocked')).toHaveLength(1)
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
      const statusOut = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { runId: assoc.runId })
      const digest = asFound(statusOut.payload).waitingOn[0]!.pendingReview.candidateDigest
      const accepted = await fx.callTool(fx.botSessionId, 'ade_workflow_decision', {
        runId: assoc.runId,
        itemId: 'only',
        action: 'approve',
        digest,
        note: 'CEO 批准当前候选'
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
        action: 'approve',
        digest: 'whatever',
        note: '带伪造 projectId',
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
