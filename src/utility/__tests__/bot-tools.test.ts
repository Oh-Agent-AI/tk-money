import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlanPreview } from '../../shared/contracts'
import type { RuntimeProviderId } from '../../shared/execution-contract'
import { genericDocumentExecution } from '../../shared/execution'
import {
  ADE_MCP_ACTIONS,
  createInteractiveSessionGrant,
  decideExecutionAuthorization,
  workspaceAuthorizationBinding
} from '../../shared/execution-authorization'
import { authorizeWorkspaceTask } from '../../shared/workspace-task-authorization'
import type { AcpMcpHttpServer, AcpMcpServer } from '../runtime/dsh-acp-client'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { sessionAdapterConfigDigest } from '../agent-session/session-adapter-verification'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import { createBotRuntime } from '../bot/runtime'
import { ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_WORKFLOW_TOOL_NAMES, validateAdeBotToolArgs } from '../mcp/bot-tools'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'
import { AdeStore } from '../db/store'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { setBrowserMainRpcTransportForTest } from '../browser/browser-client'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

// ==================== 管家级工具（spec 管家动作化 §6.1 / §7.1 / §7.4） ====================
//
// 定义齐全、可见范围按会话表面、参数逐个校验、宿主侧执行复用 handleInterpreted、
// 拒绝进审计。不启动真实 Agent CLI：计划用注入的 planAsync，理解回合不在这条路径上。

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  setBrowserMainRpcTransportForTest(null)
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function fakePreview(projectId: string, token: string): PlanPreview {
  return {
    previewToken: token,
    projectId,
    prompt: '工具提出的目标',
    scope: {},
    summary: '管家工具生成的计划摘要',
    items: [],
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  }
}

interface FakeBehavior {
  prompt?: (context: {
    driver: FakeDriver
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior,
    private readonly index: number
  ) {}

  get sessionId(): string {
    return 'native-bot-tools-' + this.index
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ driver: this, text, options, emit })
    emit({ type: 'text', text: 'ok:' + text })
    emit({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: 'ok:' + text }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface BotFixture {
  dir: string
  workDir: string
  store: AdeStore
  service: AgentSessionService
  projectId: string
  drivers: FakeDriver[]
  /** deferPlan 时挂起的计划生成在这里放行 */
  planGate: { release: (() => void) | null }
}

function setup(
  behavior: FakeBehavior = {},
  options: { registerBotTools?: boolean; deferPlan?: boolean } = {}
): BotFixture {
  const registerBotTools = options.registerBotTools ?? true
  const dir = mkdtempSync(join(tmpdir(), 'bot-tools-'))
  tempDirs.push(dir)
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior, drivers.length)
      drivers.push(driver)
      return driver
    }
  })
  const planGate: { release: (() => void) | null } = { release: null }
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => [],
    planAsync: (projectId, _text) => {
      if (!options.deferPlan) {
        return Promise.resolve(fakePreview(projectId, 'tok_' + Math.random().toString(36).slice(2)))
      }
      return new Promise<PlanPreview>((resolve) => {
        planGate.release = () => resolve(fakePreview(projectId, 'tok_released'))
      })
    }
  })
  if (registerBotTools) service.setBotToolHandlers(bot.toolHandlers)
  cleanups.push(() => {
    service.closeAll()
    store.close()
  })
  const project = store.createProject({
    name: '管家工具测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500,
    projectDir: workDir
  })
  // 管家对话只在绑定了外部 Agent 的项目里提目标：夹具绑定 cli_dsh（不启动真实 CLI）
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId: project.id })
  return { dir, workDir, store, service, projectId: project.id, drivers, planGate }
}

function mcpConfigOf(driver: FakeDriver): AcpMcpHttpServer {
  const servers = (driver.driverOptions as { mcpServers?: AcpMcpServer[] }).mcpServers
  expect(servers).toBeDefined()
  expect(servers).toHaveLength(1)
  const server = servers![0]
  expect((server as { type?: string }).type).toBe('http')
  return server as AcpMcpHttpServer
}

function tokenOf(server: AcpMcpHttpServer): string {
  const header = server.headers.find((entry) => entry.name.toLowerCase() === 'authorization')
  expect(header?.value.startsWith('Bearer ')).toBe(true)
  return header!.value.slice('Bearer '.length)
}

async function rpc(server: AcpMcpHttpServer, token: string, payload: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + token
    },
    body: JSON.stringify(payload)
  })
  const text = await response.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body }
}

async function listTools(server: AcpMcpHttpServer, token: string): Promise<string[]> {
  const { body } = await rpc(server, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  expect(body?.result?.tools).toBeDefined()
  return body.result.tools.map((tool: { name: string }) => tool.name).sort()
}

async function callTool(
  server: AcpMcpHttpServer,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1
): Promise<{ isError: boolean; payload: any }> {
  const { status, body } = await rpc(server, token, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  expect(status).toBe(200)
  const result = body.result
  return {
    isError: result.isError === true,
    payload: JSON.parse(result.content[0].text)
  }
}

function latestConfig(fx: BotFixture): AcpMcpHttpServer {
  return mcpConfigOf(fx.drivers[fx.drivers.length - 1]!)
}

async function openBotSession(fx: BotFixture): Promise<string> {
  const session = await fx.service.open({
    projectId: fx.projectId,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    surface: 'bot',
    contextKey: 'orchestrator:main_chat'
  })
  return session.id
}

function audits(fx: BotFixture) {
  return fx.store.listAuditLogs(fx.projectId, 300).filter((log) => log.eventType === 'execution_authorization')
}

describe('管家级工具的定义与参数校验', () => {
  it('九个工具定义齐全（含 V1.5 期二的两个检索工具），inputSchema 一律 additionalProperties: false，动作 id 已登记', () => {
    expect(ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name).sort()).toEqual([
      'ade_context_read',
      'ade_context_search',
      'ade_execution_pause',
      'ade_execution_resume',
      'ade_goal_propose',
      'ade_metrics_record',
      'ade_project_read',
      'ade_status_report',
      'ade_work_order_propose'
    ])
    for (const tool of ADE_BOT_TOOL_DEFINITIONS) {
      expect(tool.description.trim().length).toBeGreaterThan(0)
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.action).toMatch(/^mcp\.ade\.bot\./)
    }
    expect(ADE_BOT_TOOL_DEFINITIONS.find((t) => t.name === 'ade_goal_propose')?.action).toBe(
      ADE_MCP_ACTIONS.botGoalPropose
    )
  })

  it('参数逐个校验：缺 goalText、空白 goalText、多余键、非法 section 都拒绝且只拒绝这一次', () => {
    const missing = validateAdeBotToolArgs('ade_goal_propose', {})
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.problems.some((p) => p.path === 'goalText')).toBe(true)
      expect(missing.problems[0]!.message).toContain('goalText')
      expect(missing.hint).toContain('goalText')
    }

    const blank = validateAdeBotToolArgs('ade_goal_propose', { goalText: '   ' })
    expect(blank.ok).toBe(false)
    if (!blank.ok) expect(blank.problems[0]!.message).toContain('不能为空')

    const extra = validateAdeBotToolArgs('ade_status_report', { extra: true })
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.problems.length).toBeGreaterThan(0)

    const badSection = validateAdeBotToolArgs('ade_project_read', { section: 'everything' })
    expect(badSection.ok).toBe(false)
    if (!badSection.ok) expect(badSection.problems[0]!.message).toContain('facts')

    // 合格参数原样通过；一次拒绝不影响下一次调用
    expect(validateAdeBotToolArgs('ade_project_read', { section: 'facts' })).toEqual({
      ok: true,
      args: { section: 'facts' }
    })
    expect(validateAdeBotToolArgs('ade_execution_pause', {}).ok).toBe(true)
  })
})

describe('管家对话会话的 tools/list 与调用授权', () => {
  it('管家对话列出管家级工具（含两个检索工具）加三个只读任务级工具与四个 Workflow 管家工具（默认开），不列写类；面板与任务运行的会话清单不变', async () => {
    const fx = setup()
    const botSessionId = await openBotSession(fx)
    const botConfig = latestConfig(fx)
    // V1.5 宿主策略默认解锁：ADE_WORKFLOW_KIT_TOOLS 未设置即为开，四个 Workflow 管家工具进管家对话
    expect(await listTools(botConfig, tokenOf(botConfig))).toEqual([
      'ade_artifact_read',
      'ade_browser_use',
      'ade_context_read',
      'ade_context_search',
      'ade_execution_pause',
      'ade_execution_resume',
      'ade_goal_propose',
      'ade_metrics_record',
      'ade_project_read',
      'ade_status_report',
      // V1.5 任务卡评论可达性：第五个团队工具（tools/list 按名字排序展开）
      'ade_task_discussion_read',
      'ade_team_list_members',
      'ade_team_read_messages',
      'ade_team_send_message',
      'ade_work_ask',
      'ade_work_get_progress',
      'ade_work_order_propose',
      'ade_work_order_read',
      'ade_work_report_progress',
      // tools/list 按名字排序展开（ADE_BOT_WORKFLOW_TOOL_NAMES 的定义顺序是 status/cancel/decision/retry）
      'ade_workflow_cancel',
      'ade_workflow_decision',
      'ade_workflow_retry',
      'ade_workflow_status',
      'ade_workspace_read'
    ])

    // 面板会话：与改动前完全一致的六个任务级工具
    await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const panelConfig = mcpConfigOf(fx.drivers[1]!)
    expect(await listTools(panelConfig, tokenOf(panelConfig))).toEqual([
      'ade_artifact_read',
      'ade_browser_research',
      'ade_delivery_submit',
      'ade_work_order_read',
      'ade_workspace_read',
      'ade_workspace_write'
    ])

    // 任务运行的会话：清单同样不变
    const task = fx.store.createTask({
      projectId: fx.projectId,
      title: '任务运行会话',
      description: '清单不变',
      agentRole: 'coordinator',
      taskType: 'general',
      execution: {
        ...genericDocumentExecution([]),
        runtimeMode: 'workspace',
        runtimeId: 'cli_dsh' as RuntimeProviderId
      }
    })
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      modelUsed: null,
      triggeredBy: 'test',
      status: 'running',
      inputVersion: 'input-1'
    })
    await fx.service.openForRun({
      runId: run.id,
      inputVersion: 'input-1',
      configurationFingerprint: 'fp-bot-tools',
      workDir: fx.workDir
    })
    const runConfig = mcpConfigOf(fx.drivers[2]!)
    expect(await listTools(runConfig, tokenOf(runConfig))).toEqual([
      'ade_artifact_read',
      'ade_browser_research',
      'ade_delivery_submit',
      'ade_work_order_read',
      'ade_workspace_read',
      'ade_workspace_write'
    ])
    expect(botSessionId).toBeTruthy()
  })

  it('没有登记执行器时，管家对话的清单里没有五个管家级工具，调用也被拒绝', async () => {
    let list: string[] | null = null
    let call: { isError: boolean; payload: any } | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        list = await listTools(config, token)
        call = await callTool(config, token, 'ade_status_report', {}, 2)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    }, { registerBotTools: false })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '调用管家工具')

    expect(list).toEqual([
      'ade_artifact_read',
      'ade_browser_use',
      // V1.5 任务卡评论可达性：第五个团队工具（tools/list 按名字排序展开）
      'ade_task_discussion_read',
      'ade_team_list_members',
      'ade_team_read_messages',
      'ade_team_send_message',
      'ade_work_ask',
      'ade_work_get_progress',
      'ade_work_order_read',
      'ade_work_report_progress',
      'ade_workspace_read'
    ])
    expect(call!.isError).toBe(true)
    expect(call!.payload.error).toBe('authorization_denied')
    expect(call!.payload.reason).toContain('没有登记')
  })

  it('面板会话调用管家级工具被拒并进审计；管家对话调用写类工具被拒并进审计', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        seen.panelGoal = await callTool(config, tokenOf(config), 'ade_goal_propose', { goalText: '面板里下目标' }, 11)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const panel = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh'
    })
    await fx.service.send(panel.id, '面板回合')
    expect(seen.panelGoal!.isError).toBe(true)
    expect(seen.panelGoal!.payload.error).toBe('authorization_denied')
    expect(seen.panelGoal!.payload.reason).toContain('管家级工具只在管家对话的会话里可用')
    expect(
      audits(fx).some(
        (log) =>
          log.decision === 'blocked' &&
          log.metadataJson.includes(panel.id) &&
          log.metadataJson.includes(ADE_MCP_ACTIONS.botGoalPropose)
      )
    ).toBe(true)

    // 管家对话的回合：调用写类任务级工具 → 拒绝并说明只在任务运行会话可用
    const botSeen: Record<string, { isError: boolean; payload: any }> = {}
    const botFx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        botSeen.write = await callTool(config, token, 'ade_workspace_write', { path: 'a.txt', content: 'x' }, 12)
        botSeen.delivery = await callTool(config, token, 'ade_delivery_submit', { taskId: 't', filePath: 'f' }, 13)
        botSeen.readTask = await callTool(config, token, 'ade_work_order_read', {}, 14)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const botSession = await openBotSession(botFx)
    await botFx.service.send(botSession, '管家回合')
    expect(botSeen.write!.isError).toBe(true)
    expect(botSeen.write!.payload.reason).toContain('只在任务运行的会话里可用')
    expect(botSeen.delivery!.isError).toBe(true)
    // 只读任务级工具在管家对话照常可用
    expect(botSeen.readTask!.isError).toBe(false)
    expect(
      audits(botFx).some(
        (log) =>
          log.decision === 'blocked' &&
          log.metadataJson.includes(botSession) &&
          log.metadataJson.includes(ADE_MCP_ACTIONS.workspaceWrite)
      )
    ).toBe(true)
    expect(
      audits(botFx).some(
        (log) => log.decision === 'allowed' && log.metadataJson.includes(ADE_MCP_ACTIONS.workOrderRead)
      )
    ).toBe(true)
  })
})

describe('管家级工具的宿主执行', () => {
  it('定目标出计划预览：对话出现「正在制定计划」，随后是计划卡片；不创建任务', async () => {
    let result: { isError: boolean; payload: any } | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        result = await callTool(config, tokenOf(config), 'ade_goal_propose', { goalText: '一个月内主账号涨粉一万' }, 21)
        emit({ type: 'text', text: '已提出目标' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: '已提出目标' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '管家提出目标')

    expect(result!.isError).toBe(false)
    expect(result!.payload.status).toBe('planning')
    expect(result!.payload.tool).toBe('ade_goal_propose')

    const messages = () => fx.store.listBotMessages(fx.projectId)
    await waitFor(() => messages().some((m) => m.text.includes('正在制定计划')))
    await waitFor(() => messages().some((m) => m.kind === 'plan'))
    const planMessage = messages().find((m) => m.kind === 'plan')!
    expect(planMessage.text).toBe('管家工具生成的计划摘要')
    expect(planMessage.actions.some((a) => a.type === 'confirm_plan')).toBe(true)
    // 闸门不变：工具只出预览，CEO 确认之前没有任何任务被创建
    expect(fx.store.listTasks(fx.projectId)).toEqual([])
  })

  it('问进展发确定性报告；暂停、继续各走现有路径的那条消息', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        seen.status = await callTool(config, token, 'ade_status_report', {}, 31)
        seen.pause = await callTool(config, token, 'ade_execution_pause', {}, 32)
        seen.resume = await callTool(config, token, 'ade_execution_resume', {}, 33)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '报告并控制执行')

    expect(seen.status!.isError).toBe(false)
    expect(seen.status!.payload.status).toBe('sent')
    expect(seen.pause!.isError).toBe(false)
    expect(seen.pause!.payload.status).toBe('paused')
    expect(seen.resume!.isError).toBe(false)
    expect(seen.resume!.payload.status).toBe('resumed')

    const messages = fx.store.listBotMessages(fx.projectId)
    const report = messages.find((m) => m.kind === 'report')
    expect(report?.text.startsWith('【项目进度报告】')).toBe(true)
    expect(
      messages.some(
        (m) => m.text.includes('已暂停当前执行') && m.actions.some((a) => a.type === 'resume')
      )
    ).toBe(true)
    expect(messages.some((m) => m.text.includes('已恢复执行，继续推进任务。'))).toBe(true)
    expect(fx.store.getBotState(fx.projectId)?.paused).toBe(false)
  })

  it('只读项目内容：默认读全部，section 过滤生效', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        seen.all = await callTool(config, token, 'ade_project_read', {}, 41)
        seen.facts = await callTool(config, token, 'ade_project_read', { section: 'facts' }, 42)
        seen.memory = await callTool(config, token, 'ade_project_read', { section: 'memory' }, 43)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    fx.store.createAccountTrack({
      projectId: fx.projectId,
      name: 'TK-Read-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    fx.store.createProjectMemory({ projectId: fx.projectId, content: 'CEO 要求先做内容', source: 'ceo' })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '读一下项目')

    expect(seen.all!.isError).toBe(false)
    expect(seen.all!.payload.status).toBe('content')
    expect(seen.all!.payload.content).toContain('【项目】')
    expect(seen.all!.payload.content).toContain('TK-Read-01')
    expect(seen.all!.payload.content).toContain('CEO 要求先做内容')
    expect(seen.all!.payload.truncated).toBe(false)

    expect(seen.facts!.payload.content).toContain('【项目】')
    expect(seen.facts!.payload.content).not.toContain('CEO 要求先做内容')
    expect(seen.memory!.payload.content).toContain('CEO 要求先做内容')
    expect(seen.memory!.payload.content).not.toContain('【项目】')
  })
})

describe('被挡住的状态如实返回', () => {
  it('项目暂停时定目标 blocked（对话带「恢复执行」按钮）；已暂停再暂停 unchanged', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        seen.goal = await callTool(config, token, 'ade_goal_propose', { goalText: '暂停中也要下的目标' }, 51)
        seen.pauseAgain = await callTool(config, token, 'ade_execution_pause', {}, 52)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    fx.store.setBotPaused(fx.projectId, true)
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '暂停状态下的动作')

    expect(seen.goal!.isError).toBe(false)
    expect(seen.goal!.payload.status).toBe('blocked')
    expect(seen.goal!.payload.reason).toContain('已暂停')
    expect(seen.pauseAgain!.isError).toBe(false)
    expect(seen.pauseAgain!.payload.status).toBe('unchanged')
    expect(seen.pauseAgain!.payload.reason).toContain('已经是暂停状态')

    const messages = fx.store.listBotMessages(fx.projectId)
    expect(
      messages.some(
        (m) => m.text.includes('项目已暂停') && m.actions.some((a) => a.type === 'resume')
      )
    ).toBe(true)
  })

  it('没暂停时继续 unchanged；项目正忙（计划制定中）时定目标 blocked 并带原因', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup(
      {
        prompt: async ({ driver, emit }) => {
          const config = mcpConfigOf(driver)
          const token = tokenOf(config)
          seen.resume = await callTool(config, token, 'ade_execution_resume', {}, 53)
          seen.firstGoal = await callTool(config, token, 'ade_goal_propose', { goalText: '第一个目标' }, 54)
          seen.secondGoal = await callTool(config, token, 'ade_goal_propose', { goalText: '排队的目标' }, 55)
          emit({ type: 'text', text: 'done' })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: 'done' }
        }
      },
      { deferPlan: true }
    )
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '没暂停时继续并连下两个目标')

    expect(seen.resume!.isError).toBe(false)
    expect(seen.resume!.payload.status).toBe('unchanged')
    expect(seen.resume!.payload.reason).toContain('项目没有暂停')

    expect(seen.firstGoal!.isError).toBe(false)
    expect(seen.firstGoal!.payload.status).toBe('planning')
    expect(seen.secondGoal!.isError).toBe(false)
    expect(seen.secondGoal!.payload.status).toBe('blocked')
    expect(seen.secondGoal!.payload.reason).toContain('计划还在制定中')

    // 放行挂起的计划：卡片照常出现
    fx.planGate.release!()
    const messages = () => fx.store.listBotMessages(fx.projectId)
    await waitFor(() => messages().some((m) => m.kind === 'plan'))
  })
})

describe('参数不合格只拒绝这一次调用', () => {
  it('四种不合格参数各自返回 invalid_argument，对话不出现消息；同一工具连续被拒 2 次后本回合直接拒绝，别的工具不受影响', async () => {
    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        seen.missing = await callTool(config, token, 'ade_goal_propose', {}, 71)
        seen.blank = await callTool(config, token, 'ade_goal_propose', { goalText: '   ' }, 72)
        seen.extraKey = await callTool(config, token, 'ade_status_report', { surprise: 1 } as Record<string, unknown>, 73)
        seen.badEnum = await callTool(config, token, 'ade_project_read', { section: 'everything' }, 74)
        // 同一个工具连续被拒 2 次（spec 管家动作化 §5.3）：第三次就算参数改对了也直接拒绝
        seen.blocked = await callTool(config, token, 'ade_goal_propose', { goalText: '修正后的目标' }, 75)
        // 被拒不影响别的工具的后续调用
        seen.otherToolOk = await callTool(config, token, 'ade_status_report', {}, 76)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '参数不合格的回合')

    for (const key of ['missing', 'blank', 'extraKey', 'badEnum'] as const) {
      expect(seen[key]!.isError, key).toBe(true)
      expect(seen[key]!.payload.error).toBe('invalid_argument')
      expect(Array.isArray(seen[key]!.payload.problems)).toBe(true)
      expect(seen[key]!.payload.problems.length).toBeGreaterThan(0)
      expect(typeof seen[key]!.payload.hint).toBe('string')
    }
    expect(seen.missing!.payload.problems.some((p: { path: string }) => p.path === 'goalText')).toBe(true)
    expect(seen.blocked!.isError).toBe(true)
    expect(seen.blocked!.payload.reason).toBe(
      '这个工具已经连续 2 次被拒绝，请换一种做法或直接用文字回复。'
    )
    expect(seen.otherToolOk!.isError).toBe(false)
    expect(seen.otherToolOk!.payload.status).toBe('sent')

    // 对话里只出现成功调用的消息（「正在制定计划」与其后的计划卡片、确定性报告）：
    // 四次不合格的调用与连续被拒的那次都没有产生任何消息或卡片
    const messages = fx.store.listBotMessages(fx.projectId)
    expect(messages.length).toBeGreaterThanOrEqual(1)
    for (const message of messages) {
      expect(
        message.text.includes('正在制定计划') || message.kind === 'plan' || message.kind === 'report',
        message.text
      ).toBe(true)
    }
  })
})

describe('授权规则与验证指纹', () => {
  it('交互式授权规则放行五个新动作；任务运行的授权规则里没有它们', () => {
    const interactive = createInteractiveSessionGrant({
      projectId: 'p1',
      sessionId: 's1',
      workspaceRoot: 'C:/tmp'
    })
    for (const action of [
      ADE_MCP_ACTIONS.botGoalPropose,
      ADE_MCP_ACTIONS.botStatusReport,
      ADE_MCP_ACTIONS.botExecutionPause,
      ADE_MCP_ACTIONS.botExecutionResume,
      ADE_MCP_ACTIONS.botProjectRead
    ]) {
      const rule = interactive.rules.find((r) => r.action === action)
      expect(rule?.decision, action).toBe('allow')
    }

    // 任务运行的 Run 授权不包含这些动作：请求落在「未包含在授权中」
    const execution = {
      ...genericDocumentExecution([]),
      runtimeMode: 'workspace' as const,
      maxToolTurns: 3,
      maxActionsPerTurn: 2,
      maxActionsPerRun: 5
    }
    const authorized = authorizeWorkspaceTask({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r1',
      workspaceRoot: 'C:/tmp',
      execution,
      outputs: execution.expectedOutputs
    })
    expect(authorized.ok).toBe(true)
    if (!authorized.ok) return
    const binding = workspaceAuthorizationBinding(authorized.authorization)
    const decision = decideExecutionAuthorization({
      context: binding.context,
      grant: binding.grant,
      request: { kind: 'mcp_tool', action: ADE_MCP_ACTIONS.botGoalPropose }
    })
    expect(decision.decision).toBe('needs_approval')
    expect(decision.reason).toContain('未包含在当前有效授权中')
  })

  it('按 ZCode Browser Use 方式向管家开放受控浏览器交互：来源必须 CEO 批准，ref 只来自快照，Grant 带交互能力', async () => {
    const rpcCalls: Array<{ method: string; params: any }> = []
    setBrowserMainRpcTransportForTest(async (method, params: any) => {
      rpcCalls.push({ method, params })
      if (method === 'browser.harness.createGrant') {
        return {
          id: 'bgr_bot_1',
          kind: 'research',
          projectId: params.projectId,
          taskId: params.taskId,
          runId: params.runId,
          sessionId: 'brs_bot_1',
          allowedOrigins: params.allowedOrigins,
          allowedCapabilities: params.allowedCapabilities,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          policyVersion: 'test'
        }
      }
      if (method === 'browser.harness.tool') {
        const { tool, args } = params
        if (tool === 'browser_open') {
          return { ok: true, result: { lease: { leaseId: 'ble_bot_1', grantId: 'bgr_bot_1', sessionId: 'brs_bot_1', state: 'active' } } }
        }
        if (tool === 'browser_navigate') {
          expect(args.url).toBe('https://example.com/docs')
          return { ok: true, result: { receipt: { requestId: 'bnav_1', sessionId: 'brs_bot_1', leaseId: 'ble_bot_1', status: 'loaded', requestedUrl: args.url, finalUrl: args.url, pageRevision: 'rev-1', capturedAt: new Date().toISOString() } } }
        }
        if (tool === 'browser_snapshot') {
          return { ok: true, result: { snapshot: { leaseId: 'ble_bot_1', sessionId: 'brs_bot_1', pageRevision: 'rev-1', url: 'https://example.com/docs', title: 'Docs', capturedAt: new Date().toISOString(), text: 'page', offset: 0, totalChars: 4, nextOffset: null, truncated: false, links: [], headings: [], source: 'host_dom', semantic: { pageRevision: 'rev-1', url: 'https://example.com/docs', title: 'Docs', ariaTree: '- button "提交"', elements: [{ ref: 'bref_1', role: 'button', name: '提交' }], truncated: false, iframesOmitted: 0, source: 'zcode_playwright_aria' } } } }
        }
        if (tool === 'browser_click') {
          expect(args).toEqual({ leaseId: 'ble_bot_1', ref: 'bref_1', expectedRevision: 'rev-1' })
          return { ok: true, result: { receipt: { operationId: 'bact_1', kind: 'click', status: 'applied', beforeRevision: 'rev-1', afterRevision: 'rev-2', targetRef: 'bref_1' } } }
        }
        if (tool === 'browser_fill') {
          expect(args).toEqual({ leaseId: 'ble_bot_1', ref: 'bref_1', value: 'hello', expectedRevision: 'rev-1' })
          return { ok: true, result: { receipt: { operationId: 'bact_2', kind: 'fill', status: 'applied', beforeRevision: 'rev-1', afterRevision: 'rev-2', targetRef: 'bref_1' } } }
        }
        if (tool === 'browser_wait') {
          expect(args).toMatchObject({ leaseId: 'ble_bot_1', ref: 'bref_1', condition: 'visible' })
          return { ok: true, result: { receipt: { operationId: 'bact_3', kind: 'wait', status: 'applied', beforeRevision: 'rev-1', afterRevision: 'rev-1', targetRef: 'bref_1' } } }
        }
      }
      if (method === 'browser.harness.revokeGrant') {
        return { grantId: params.grantId, revoked: true, releasedLeases: 1 }
      }
      throw new Error('unexpected RPC ' + method)
    })

    const seen: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        // 未批准来源时拒绝，不产生 Grant
        seen.denied = await callTool(config, token, 'ade_browser_use', { operation: 'open' }, 1)
        grantBrowserSourceAuthorization(fx.store, {
          projectId: fx.projectId,
          origins: ['https://example.com'],
          purpose: '管家浏览器交互测试'
        })
        seen.open = await callTool(config, token, 'ade_browser_use', { operation: 'open' }, 2)
        seen.navigate = await callTool(config, token, 'ade_browser_use', {
          operation: 'navigate', leaseId: 'ble_bot_1', url: 'https://example.com/docs'
        }, 3)
        seen.snapshot = await callTool(config, token, 'ade_browser_use', { operation: 'snapshot', leaseId: 'ble_bot_1' }, 4)
        seen.click = await callTool(config, token, 'ade_browser_use', {
          operation: 'click', leaseId: 'ble_bot_1', ref: 'bref_1', expectedRevision: 'rev-1'
        }, 5)
        seen.fill = await callTool(config, token, 'ade_browser_use', {
          operation: 'fill', leaseId: 'ble_bot_1', ref: 'bref_1', value: 'hello', expectedRevision: 'rev-1'
        }, 6)
        seen.wait = await callTool(config, token, 'ade_browser_use', {
          operation: 'wait', leaseId: 'ble_bot_1', ref: 'bref_1', condition: 'visible'
        }, 7)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.service.send(sessionId, '用浏览器查看文档并点击提交按钮')
    // 搜索阶段尚未授权来源：拒绝并返回明确指引
    expect(seen.denied.isError).toBe(true)
    expect(seen.denied.payload.code).toBe('origins_not_authorized')
    for (const key of ['open', 'navigate', 'snapshot', 'click', 'fill', 'wait']) {
      expect(seen[key].isError, key).toBe(false)
    }
    const create = rpcCalls.find((call) => call.method === 'browser.harness.createGrant')!
    expect(create.params).toMatchObject({
      projectId: fx.projectId,
      allowedOrigins: ['https://example.com'],
      interactionMode: 'project_approved'
    })
    expect(create.params.allowedCapabilities).toEqual(expect.arrayContaining(['click', 'fill', 'wait']))
    expect(create.params.taskId).toContain('bot-session:')
    expect(rpcCalls.filter((call) => call.method === 'browser.harness.tool').map((call) => call.params.tool))
      .toEqual(['browser_open', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_fill', 'browser_wait'])
    // 回合结束 Grant 被撤销
    expect(rpcCalls.some((call) => call.method === 'browser.harness.revokeGrant')).toBe(true)
  })

  it('sessionAdapterFingerprint 的工具名单包含五个新名字与四个 Workflow 管家工具（默认开），指纹与改动前不同', () => {
    const fx = setup()
    const fingerprint = fx.service.sessionAdapterFingerprint('cli_dsh')!
    expect(fingerprint).not.toBeNull()
    const before = sessionAdapterConfigDigest({
      backend: 'agent-interaction-ts',
      mcpToolNames: [
        'ade_work_order_read',
        'ade_artifact_read',
        'ade_delivery_submit',
        'ade_workspace_read',
        'ade_workspace_write',
        'ade_browser_research'
      ]
    })
    expect(fingerprint.configDigest).not.toBe(before)
    // V1.5 宿主策略默认解锁：默认工具面含四个 Workflow 管家工具；显式 0 的指纹口径见 05D D4 用例
    const after = sessionAdapterConfigDigest({
      backend: 'agent-interaction-ts',
      mcpToolNames: [
        'ade_work_order_read',
        'ade_artifact_read',
        'ade_delivery_submit',
        'ade_workspace_read',
        'ade_workspace_write',
        'ade_browser_research',
        'ade_browser_use',
        ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name),
        ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
        ...ADE_BOT_WORKFLOW_TOOL_NAMES
      ]
    })
    expect(fingerprint.configDigest).toBe(after)
  })

  it('工具结果、会话事件与审计日志里不出现令牌', async () => {
    let result: { isError: boolean; payload: any } | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        result = await callTool(config, token, 'ade_status_report', {}, 81)
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const sessionId = await openBotSession(fx)
    const token = tokenOf(latestConfig(fx))
    await fx.service.send(sessionId, '看令牌是否泄漏')

    expect(result!.isError).toBe(false)
    expect(JSON.stringify(result)).not.toContain(token)
    expect(JSON.stringify(fx.service.listEvents(sessionId))).not.toContain(token)
    expect(JSON.stringify(audits(fx))).not.toContain(token)
  })
})
