/**
 * 05D D4 · 四个 Workflow 管家工具的受控注册（规格 §6 / §9）。
 *
 * 走真实的宿主 MCP 服务（回环 HTTP + 每会话 Bearer 凭据）核对四件事：
 * - 开关打开（ADE_WORKFLOW_KIT_TOOLS=1）时，四个工具只进管家对话（surface=bot）的工具面；
 *   面板会话与任务运行的会话不列出；
 * - 开关显式关闭（ADE_WORKFLOW_KIT_TOOLS=0；V1.5 宿主策略默认解锁后未设置已是打开）
 *   时四个工具不出现在工具面，tools/call 直接拒绝并写审计；
 *   旧工具的清单逐字不变；
 * - tools/call 路由到真实执行器：项目身份取会话绑定的项目，模型伪造的 projectId 参数
 *   被 .strict() schema 拒绝（invalid_argument），不影响后续调用；
 * - 交互式会话授权规则包含四个 Workflow 动作（否则会把它们当 unknown 转 needs_approval）。
 * 全程零真实 Agent 调用：委派用假驱动，运行用 05C 的夹具注册表。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { interactiveSessionBinding } from '../../shared/execution-authorization'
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
import { AdeStore } from '../db/store'
import {
  ADE_BOT_TOOL_DEFINITIONS,
  ADE_BOT_WORKFLOW_TOOL_DEFINITIONS,
  ADE_BOT_WORKFLOW_TOOL_NAMES
} from '../mcp/bot-tools'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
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
    return `native-d4-reg-${FakeDriver.sequence++}`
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

const defaultReply: FakeReply = (text) => ({
  stopReason: 'end_turn',
  text: text.includes('第二步') ? '{"final":"终稿摘要"}' : '{"report":"端到端摘要"}'
})

/** 管家工具的回合依赖在本文件不会被用到：都抛错，被调到即失败。 */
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

/** 只含一个 agent 步骤的最小 Kit：与 05C 的夹具同一份。 */
function delegationKit(): WorkflowKit {
  return {
    id: 'delegation-d4-reg',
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

interface McpCallResult {
  readonly payload: Record<string, unknown>
  readonly isError: boolean
}

interface RegistrationFixture {
  readonly store: AdeStore
  readonly projectId: string
  readonly otherProjectId: string
  readonly host: ReturnType<typeof getProjectWorkflowHost>
  readonly botSessionId: string
  readonly panelSessionId: string
  readonly setFlag: (on: boolean) => void
  readonly listTools: (sessionId: string) => Promise<string[]>
  readonly callTool: (sessionId: string, name: string, args: Record<string, unknown>) => Promise<McpCallResult>
  readonly startRun: (requestId: string) => ReturnType<ReturnType<typeof getProjectWorkflowHost>['coordinator']['startRun']>
  readonly dispose: () => void
}

async function setupRegistration(reply: FakeReply = defaultReply): Promise<RegistrationFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-reg-'))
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
  const project = store.createProject({ name: '注册测试主项目', category: 'SaaS' })
  const otherProject = store.createProject({ name: '隔壁注册项目', category: 'SaaS' })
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

  // 两个会话：管家对话（surface=bot）与面板会话（surface=panel），都挂在主项目上
  const botSession = store.createAgentSession({
    projectId: project.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    status: 'active',
    surface: 'bot',
    purpose: 'interactive'
  })
  const panelSession = store.createAgentSession({
    projectId: project.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    status: 'active',
    surface: 'panel',
    purpose: 'interactive'
  })

  let flag = false
  let turnSeq = 0
  const mcp = new AdeMcpHost({
    store,
    getSessionState: (sessionId) => {
      const session = store.getAgentSession(sessionId)
      if (!session) return null
      return {
        session,
        // 每次调用一个新回合 id：避免（会话，回合）的每回合工具上限影响断言
        activeTurn: { runId: null, aborted: false, turnId: `turn-d4-${turnSeq++}` },
        capabilityPassport: null,
        workspaceRoot: null,
        stopBlocked: false
      }
    },
    botTools: () => handlers,
    workflowBotTools: () => flag
  })
  const botConfig = await mcp.issueSessionConfig(botSession.id)
  const panelConfig = await mcp.issueSessionConfig(panelSession.id)
  const port = Number(botConfig.url.match(/:(\d+)\/mcp/)?.[1])
  const tokenOf = (config: { headers: Array<{ name: string; value: string }> }): string => {
    const header = config.headers.find((entry) => entry.name.toLowerCase() === 'authorization')
    if (!header) throw new Error('签发的 MCP 配置没有 Authorization 头')
    return header.value.replace(/^Bearer\s+/i, '')
  }
  const tokens = new Map<string, string>([
    [botSession.id, tokenOf(botConfig)],
    [panelSession.id, tokenOf(panelConfig)]
  ])

  async function rpc(
    sessionId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const token = tokens.get(sessionId)
    if (!token) throw new Error('没有这个会话的凭据：' + sessionId)
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    expect(response.status).toBe(200)
    return (await response.json()) as Record<string, unknown>
  }

  async function listTools(sessionId: string): Promise<string[]> {
    const replyJson = await rpc(sessionId, 'tools/list', {})
    const result = replyJson.result as { tools: Array<{ name: string }> }
    return result.tools.map((tool) => tool.name)
  }

  async function callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<McpCallResult> {
    const replyJson = await rpc(sessionId, 'tools/call', { name, arguments: args })
    if (replyJson.error !== undefined) {
      return { payload: replyJson as Record<string, unknown>, isError: true }
    }
    const result = replyJson.result as { content: Array<{ text: string }>; isError?: boolean }
    return {
      payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      isError: result.isError === true
    }
  }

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
    panelSessionId: panelSession.id,
    setFlag: (on: boolean) => {
      flag = on
    },
    listTools,
    callTool,
    startRun: (requestId: string) => {
      const registry = deps.registry as FixtureRegistry
      const kit = delegationKit()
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
    },
    dispose
  }
}

describe('05D D4 · 四个 Workflow 管家工具的受控注册', () => {
  it('开关打开：四个工具进管家对话的工具面；面板会话不列出，旧工具清单逐字不变', async () => {
    const fx = await setupRegistration()
    try {
      fx.setFlag(false)
      const before = await fx.listTools(fx.botSessionId)
      for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
        expect(before, name).not.toContain(name)
      }
      fx.setFlag(true)
      const botTools = await fx.listTools(fx.botSessionId)
      const panelTools = await fx.listTools(fx.panelSessionId)

      // 开关打开后四个工具都在管家对话里
      for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
        expect(botTools, name).toContain(name)
      }
      // 面板会话一个都没有
      for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
        expect(panelTools, name).not.toContain(name)
      }
      // 旧工具的含义不变：开关打开后除四个新名字外，清单与打开前逐字一致
      const workflowNames = new Set<string>(ADE_BOT_WORKFLOW_TOOL_NAMES)
      expect(botTools.filter((name) => !workflowNames.has(name))).toEqual(before)
    } finally {
      fx.dispose()
    }
  })

  it('开关显式关闭（0）：四个工具不在工具面，tools/call 直接拒绝并写审计；旧工具照常', async () => {
    const fx = await setupRegistration()
    try {
      fx.setFlag(false)
      const tools = await fx.listTools(fx.botSessionId)
      for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
        expect(tools, name).not.toContain(name)
      }
      // 旧管家级工具与只读任务级工具照常列出（写类任务级工具本就不进管家对话）
      const excluded = ['ade_workspace_write', 'ade_delivery_submit', 'ade_browser_research']
      expect(tools).toEqual(
        expect.arrayContaining([
          ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name),
          ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name).filter((name) => !excluded.includes(name))
        ])
      )

      const denied = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { requestId: 'whatever' })
      expect(denied.isError).toBe(true)
      expect(denied.payload.error).toBe('authorization_denied')
      expect(String(denied.payload.reason)).toContain('ADE_WORKFLOW_KIT_TOOLS')

      // 拒绝写审计：execution_authorization + blocked，理由带开关名
      const audits = fx.store
        .listAuditLogs(fx.projectId, 300)
        .filter((log) => log.eventType === 'execution_authorization' && log.decision === 'blocked')
      expect(audits.length).toBeGreaterThanOrEqual(1)
      expect(audits.some((log) => (log.reason ?? '').includes('ADE_WORKFLOW_KIT_TOOLS'))).toBe(true)
      // 没有任何一次查询真的执行了（库里没有运行）
      expect(fx.store.listWorkflowRuns({ projectId: fx.projectId })).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('tools/call 路由到真实执行器：项目身份取会话绑定；模型伪造的 projectId 被 strict schema 拒绝', async () => {
    const fx = await setupRegistration()
    try {
      fx.setFlag(true)
      const assoc = fx.startRun('d4-reg-status')
      await fx.host.coordinator.waitUntilQuiescent(assoc.runId)

      // 正常调用：按 requestId 查，返回的是会话绑定项目的运行
      const found = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { requestId: 'd4-reg-status' })
      expect(found.isError).toBe(false)
      expect(found.payload.status).toBe('found')
      expect(found.payload.runId).toBe(assoc.runId)

      // 模型伪造 projectId：strict schema 直接拒绝这一次调用（invalid_argument），不执行任何查询
      const forged = await fx.callTool(fx.botSessionId, 'ade_workflow_status', {
        requestId: 'd4-reg-status',
        projectId: fx.otherProjectId
      })
      expect(forged.isError).toBe(true)
      expect(forged.payload.error).toBe('invalid_argument')

      // 伪造不生效：同一个合法调用依旧查到同一个运行（伪造的 projectId 没有被当成身份）
      const after = await fx.callTool(fx.botSessionId, 'ade_workflow_status', { requestId: 'd4-reg-status' })
      expect(after.isError).toBe(false)
      expect(after.payload.runId).toBe(assoc.runId)
    } finally {
      fx.dispose()
    }
  })

  it('交互式会话授权规则包含四个 Workflow 动作：对它们 allow 而不是 needs_approval', () => {
    const binding = interactiveSessionBinding({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      workspaceRoot: '/tmp/tk-05d-d4-reg-root'
    })
    for (const tool of ADE_BOT_WORKFLOW_TOOL_DEFINITIONS) {
      const rule = binding.grant.rules.find((entry) => entry.action === tool.action)
      expect(rule, tool.action).toBeDefined()
      expect(rule?.decision, tool.action).toBe('allow')
    }
  })
})
