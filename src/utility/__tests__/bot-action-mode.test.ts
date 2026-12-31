import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentSession, BotMessage, OpenAgentSessionInput, PlanPreview } from '../../shared/contracts'
import type { AcpMcpHttpServer, AcpMcpServer } from '../runtime/dsh-acp-client'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import { updateManagerSettings } from '../db/manager-policy'
import { createBotRuntime, type BotRuntime } from '../bot/runtime'
import {
  ACTION_TURN_TIMEOUT_MS,
  resetBotTurnUsageCacheForTests,
  type BotTurnSendOptions,
  type BotTurnSessionPort
} from '../bot/turn'
import { ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_VISIBLE_TASK_TOOLS } from '../mcp/bot-tools'
import { TEAM_MCP_TOOL_NAMES } from '../mcp/team-tools'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

// ==================== 管家回合的动作模式（spec 管家动作化 §4 / §5.3 / §6 / §8.4） ====================
//
// 全部不启动真实 Agent CLI：§6.6 的场景在假会话端口（BotTurnSessionPort）上跑，端口的 send
// 直接调用 createBotRuntime 的 toolHandlers 模拟模型调工具，并用 onEvent 发出 tool 事件；
// 记账与上限、logLine 走真实的宿主 MCP 服务与会话服务（回环 HTTP 的驱动用假进程替身）。

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

beforeEach(() => {
  resetBotTurnUsageCacheForTests()
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function fakePreview(projectId: string, prompt: string): PlanPreview {
  return {
    previewToken: `plan_${Math.random().toString(36).slice(2, 10)}`,
    projectId,
    prompt,
    scope: {},
    summary: '动作模式场景的计划摘要',
    items: [],
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  }
}

function bindCoordinator(store: AdeStore, projectId: string): void {
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId })
}

function lastMessage(store: AdeStore, projectId: string): BotMessage {
  const messages = store.listBotMessages(projectId)
  expect(messages.length).toBeGreaterThan(0)
  return messages[messages.length - 1]
}

// ==================== 假会话端口：send 里模拟「模型」回复与调工具 ====================

interface ActionPortFixture {
  port: BotTurnSessionPort
  bot: BotRuntime
  store: AdeStore
  projectId: string
  /** 每回合 send 依次记下的 {sessionId, text(提示词), options} */
  sends: Array<{ sessionId: string; text: string; options: BotTurnSendOptions | undefined }>
  /** logLine 钩子收到的行 */
  logLines: string[]
  /** 按（会话，回合）模拟宿主记账；每次 send 开始清零 */
  ledger: { calls: number; rejected: number }
  /** 强制下一次 send 抛错（一次），验证失败语义 */
  failNextSend: { error: Error | null }
}

interface ModelScriptStep {
  /** 本回合调用的管家级工具（经真实 toolHandlers 执行） */
  tools?: Array<{ tool: string; args?: Record<string, unknown> }>
  /** 模型的回复文字（可省略，省略按空串处理） */
  text?: string
}

/**
 * 动作模式的假会话端口：hostToolsAttached 按配置返回；send 在 phase=interpret 且不带
 * outputSchema 时按回合序号取模型脚本——先调工具（经真实 toolHandlers，onEvent 发 tool
 * 事件、记账 calls+1），再返回模型文字。带 outputSchema（信封模式 / 摘要）时返回约定 JSON。
 */
function setupActionFixture(config: {
  attached: boolean
  /** 按回合序号给出模型脚本；没给的回合按「只回文字、不调工具」处理 */
  steps: ModelScriptStep[]
  /** 全部回合统一的回复文字（steps 没给 text 时用） */
  defaultText?: string
  /** send 返回的模型名 */
  modelUsed?: string
}): ActionPortFixture {
  const dir = makeTempDir('bot-action-')
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const project = store.createProject({
    name: '动作模式测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  const projectId = project.id
  bindCoordinator(store, projectId)
  // 动作模式是经典路径的会话形态：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, projectId, { enabled: false })

  const sends: ActionPortFixture['sends'] = []
  const logLines: string[] = []
  const ledger = { calls: 0, rejected: 0 }
  const failNextSend: { error: Error | null } = { error: null }
  const openedSessions: string[] = []
  let currentSessionId: string | null = null
  let bot: BotRuntime | null = null

  const openSession = (input: OpenAgentSessionInput): AgentSession => {
    if (!currentSessionId) currentSessionId = 'sess-action-1'
    const session: AgentSession = {
      id: currentSessionId,
      projectId: input.projectId,
      agentRole: input.agentRole,
      runtimeId: input.runtimeId ?? 'cli_dsh',
      nativeSessionId: 'native-action-1',
      modelOverride: input.modelOverride ?? null,
      effort: input.effort ?? null,
      status: 'active',
      title: null,
      titleSource: null,
      workDir: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      surface: input.surface ?? 'panel',
      purpose: 'interactive'
    }
    openedSessions.push(session.id)
    return session
  }

  const port: BotTurnSessionPort = {
    open: async (input) => openSession(input),
    send: async (sessionId, text, options) => {
      sends.push({ sessionId, text, options })
      if (failNextSend.error) {
        const error = failNextSend.error
        failNextSend.error = null
        throw error
      }
      // 每回合开始清零（宿主按（会话，回合）记账）
      ledger.calls = 0
      ledger.rejected = 0
      // 摘要回合 / 信封回合照约定返回 JSON
      if (options?.outputSchema || options?.phase === 'summarize') {
        const payload =
          options.phase === 'summarize'
            ? { summary: '动作模式之前的对话摘要' }
            : { intent: 'chat', reply: '信封模式下的回复' }
        return {
          stopReason: 'end_turn',
          text: JSON.stringify(payload),
          usage: null,
          ...(config.modelUsed !== undefined ? { modelUsed: config.modelUsed } : {})
        }
      }
      // 动作回合：先按脚本调工具（经真实 toolHandlers），再回模型文字
      const runtime = bot as BotRuntime
      const step = config.steps[sends.length - 1] ?? { text: config.defaultText ?? '' }
      for (const planned of step.tools ?? []) {
        ledger.calls += 1
        options?.onEvent?.({
          type: 'tool',
          id: `call_${ledger.calls}`,
          title: planned.tool,
          status: 'completed'
        })
        await callBotTool(runtime, projectId, planned.tool, planned.args ?? {})
      }
      return {
        stopReason: 'end_turn',
        text: step.text ?? config.defaultText ?? '',
        usage: null,
        ...(config.modelUsed !== undefined ? { modelUsed: config.modelUsed } : {})
      }
    },
    close: async () => {
      currentSessionId = null
    },
    logLine: (_sessionId, line) => {
      logLines.push(line)
    },
    hostToolsAttached: () => config.attached,
    botTurnToolStats: () => ({ ...ledger })
  }

  bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => [],
    runTask: () => {
      throw new Error('测试中不应触发执行器')
    },
    planAsync: (pid, prompt) => Promise.resolve(fakePreview(pid, prompt)),
    sessions: port
  })

  cleanups.push(() => store.close())
  return { port, bot, store, projectId, sends, logLines, ledger, failNextSend }
}

/** 用真实 toolHandlers 模拟一次模型发起的工具调用（模型只表达，宿主执行） */
async function callBotTool(
  bot: BotRuntime,
  projectId: string,
  tool: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (tool) {
    case 'ade_goal_propose':
      return bot.toolHandlers.goalPropose(projectId, { goalText: String(args.goalText ?? '') })
    case 'ade_status_report':
      return bot.toolHandlers.statusReport(projectId)
    case 'ade_execution_pause':
      return bot.toolHandlers.executionPause(projectId)
    case 'ade_execution_resume':
      return bot.toolHandlers.executionResume(projectId)
    case 'ade_project_read':
      return bot.toolHandlers.projectRead(
        projectId,
        typeof args.section === 'string' ? { section: args.section as 'facts' } : {}
      )
    default:
      throw new Error('未知工具: ' + tool)
  }
}

describe('动作模式的八个场景（spec 管家动作化 §6.6，假会话端口）', () => {
  it('场景 1 打招呼：只有一段文字回复，提示词没有「只返回 JSON」、不带 outputSchema', async () => {
    const fx = setupActionFixture({
      attached: true,
      steps: [{ text: '你好呀，我是这个项目的项目经理。' }],
      modelUsed: 'm-1'
    })
    const created = await fx.bot.send(fx.projectId, '在吗')
    // 一条 Agent 生成的消息贴进对话，带模型归属
    expect(created).toHaveLength(2)
    expect(created[1].kind).toBe('text')
    expect(created[1].text).toContain('项目经理')
    expect(created[1].generatedBy).toBe('DSH · 内置 · m-1')

    // 动作回合的发送：不带 outputSchema，提示词是四部分管家说明，没有 JSON 输出约定
    expect(fx.sends).toHaveLength(1)
    expect(fx.sends[0].options?.outputSchema).toBeUndefined()
    expect(fx.sends[0].options?.phase).toBe('interpret')
    expect(fx.sends[0].options?.timeoutMs).toBe(ACTION_TURN_TIMEOUT_MS)
    const prompt = fx.sends[0].text
    expect(prompt).not.toContain('只返回')
    expect(prompt).not.toMatch(/只返回\s*一?个?\s*JSON/)
    // 工具清单的管家级工具与只读任务级工具都在提示词里，名称取自定义表
    const expectedTools = [
      ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_VISIBLE_TASK_TOOLS
    ]
    expect(expectedTools).toHaveLength(ADE_BOT_TOOL_DEFINITIONS.length + ADE_BOT_VISIBLE_TASK_TOOLS.length)
    for (const tool of expectedTools) {
      expect(prompt).toContain(tool)
    }
    // 回复要求在场
    expect(prompt).toContain('先说结论再说细节')
    expect(prompt).toContain('ade_project_read')

    // 没有失败消息
    for (const message of fx.store.listBotMessages(fx.projectId)) {
      expect(message.text).not.toContain('没有回应')
    }
  })

  it('场景 2 问进展：调了 ade_status_report，对话里是确定性报告，回合正常结束', async () => {
    const fx = setupActionFixture({ attached: true, steps: [{ tools: [{ tool: 'ade_status_report' }] }] })
    const created = await fx.bot.send(fx.projectId, '现在进展如何')
    // 没有回复文字、但有一次成功的工具调用：不再贴任何东西，回合正常结束
    expect(created).toHaveLength(1)
    // 对话里是宿主发出的确定性报告
    const messages = fx.store.listBotMessages(fx.projectId)
    const report = messages.find((message) => message.kind === 'report')
    expect(report).toBeDefined()
    expect(report!.text).toContain('项目进度报告')
    // 没有失败消息
    expect(messages.some((message) => message.text.includes('没有回应'))).toBe(false)
    // 日志一行：动作模式、成功、工具数 1
    expect(fx.logLines).toHaveLength(1)
    expect(fx.logLines[0]).toContain('mode=action')
    expect(fx.logLines[0]).toContain('result=ok')
    expect(fx.logLines[0]).toContain('tools=1')
    // 端口的记账被动作回合读过：calls=1（rejected=0）
    expect(fx.ledger.calls).toBe(1)
    expect(fx.ledger.rejected).toBe(0)
  })

  it('场景 3 下目标：调了 ade_goal_propose，出「正在制定计划」与计划卡片，不自动确认', async () => {
    const fx = setupActionFixture({
      attached: true,
      steps: [
        {
          tools: [
            { tool: 'ade_goal_propose', args: { goalText: '三个月内把 TikTok 主账号做到 1 万粉' } }
          ]
        }
      ]
    })
    const created = await fx.bot.send(fx.projectId, '帮我定个目标：三个月做到 1 万粉')
    // 工具执行走现有路径：先回「正在制定计划」
    expect(created).toHaveLength(1)
    await waitFor(() => fx.bot.status(fx.projectId).state === 'idle' &&
      fx.store.listBotMessages(fx.projectId).some((message) => message.kind === 'plan'))
    const messages = fx.store.listBotMessages(fx.projectId)
    expect(messages.some((message) => message.text.includes('正在制定计划'))).toBe(true)
    const plan = messages.find((message) => message.kind === 'plan')
    expect(plan).toBeDefined()
    expect(plan!.plan?.prompt).toBe('三个月内把 TikTok 主账号做到 1 万粉')
    // 不自动确认计划：没有执行过确认动作、没有创建任务
    expect(plan!.actedAt).toBeNull()
    expect(fx.store.getBotState(fx.projectId)?.pendingPlanToken).toBeTruthy()
    expect(fx.store.listTasks(fx.projectId)).toHaveLength(0)
  })

  it('场景 4 先暂停：调了 ade_execution_pause，出现带「恢复执行」按钮的提示', async () => {
    const fx = setupActionFixture({ attached: true, steps: [{ tools: [{ tool: 'ade_execution_pause' }] }] })
    const created = await fx.bot.send(fx.projectId, '先暂停一下')
    expect(created).toHaveLength(1)
    const messages = fx.store.listBotMessages(fx.projectId)
    const paused = messages.find((message) => message.text.includes('已暂停当前执行'))
    expect(paused).toBeDefined()
    expect(paused!.actions.map((action) => action.label)).toContain('恢复执行')
    expect(fx.bot.status(fx.projectId).state).toBe('paused')
  })

  it('场景 5 继续执行：调了 ade_execution_resume，暂停位取消', async () => {
    const fx = setupActionFixture({ attached: true, steps: [{ tools: [{ tool: 'ade_execution_resume' }] }] })
    await fx.bot.pause(fx.projectId)
    expect(fx.bot.status(fx.projectId).state).toBe('paused')
    const created = await fx.bot.send(fx.projectId, '继续执行')
    expect(created).toHaveLength(1)
    const messages = fx.store.listBotMessages(fx.projectId)
    expect(messages.some((message) => message.text.includes('已恢复执行'))).toBe(true)
    expect(fx.bot.status(fx.projectId).state).toBe('idle')
  })

  it('场景 7 该调工具却没调：模型只回了文字，原样贴进对话，没有任何工具效果与失败消息', async () => {
    const fx = setupActionFixture({
      attached: true,
      steps: [{ text: '我想帮你把这个月的目标定下来，等我理清楚再告诉你。' }]
    })
    const created = await fx.bot.send(fx.projectId, '给我定个目标')
    // 模型只回了文字：CEO 看到的就是那段文字——设计如此，不算失败
    expect(created).toHaveLength(2)
    expect(created[1].kind).toBe('text')
    expect(created[1].text).toContain('等我理清楚再告诉你')
    // 没有任何工具效果：没有计划卡片、没有创建任务、记账为 0
    expect(fx.store.listBotMessages(fx.projectId).some((message) => message.kind === 'plan')).toBe(false)
    expect(fx.store.listTasks(fx.projectId)).toHaveLength(0)
    expect(fx.ledger.calls).toBe(0)
    // 没有失败消息
    expect(
      fx.store.listBotMessages(fx.projectId).some((message) => message.text.includes('没有回应'))
    ).toBe(false)
  })

  it('场景 8 工具通道挂不上：hostToolsAttached 为假时走信封模式', async () => {
    const fx = setupActionFixture({ attached: false, steps: [] })
    const created = await fx.bot.send(fx.projectId, '在吗')
    // 信封模式：提示词有「只返回一个 JSON」，发送带 outputSchema，超时仍是 45 秒
    expect(fx.sends).toHaveLength(1)
    expect(fx.sends[0].options?.outputSchema).toBeDefined()
    expect(fx.sends[0].options?.timeoutMs).toBe(45_000)
    expect(fx.sends[0].text).toContain('只返回一个 JSON')
    // 闲聊回复照常贴进对话
    expect(created).toHaveLength(2)
    expect(created[1].kind).toBe('text')
    expect(created[1].text).toBe('信封模式下的回复')
    // 信封回合的日志写 mode=envelope，不写 tools
    expect(fx.logLines).toHaveLength(1)
    expect(fx.logLines[0]).toContain('mode=envelope')
    expect(fx.logLines[0]).not.toContain('tools=')
  })
})

describe('动作回合的收尾与提示词（spec 管家动作化 §6.2 / §6.3）', () => {
  it('没有回复文字、也没有成功的工具调用 → 报错文案是「没有回复，也没有调用工具」', async () => {
    const fx = setupActionFixture({ attached: true, steps: [{ text: '   ' }] })
    const created = await fx.bot.send(fx.projectId, '在吗')
    expect(created).toHaveLength(2)
    expect(created[1].text).toBe(
      '「DSH · 内置」这次没有回应（没有回复，也没有调用工具），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。'
    )
    // 这回合的日志如实记失败
    expect(fx.logLines[0]).toContain('mode=action')
    expect(fx.logLines[0]).toContain('result=failed')
    expect(fx.logLines[0]).toContain('tools=0')
  })

  it('第一回合的动作提示词带摘录，第二回合不带；两种情况都不带项目事实', async () => {
    const fx = setupActionFixture({
      attached: true,
      steps: [{ text: '第一回合的回复' }, { text: '第二回合的回复' }]
    })
    await fx.bot.send(fx.projectId, '你好')
    const firstPrompt = fx.sends[0].text
    expect(firstPrompt).toContain('【最近对话】')
    expect(firstPrompt).toContain('CEO：你好')
    expect(firstPrompt).not.toContain('【项目】')
    expect(firstPrompt).not.toContain('【项目记忆】')

    await fx.bot.send(fx.projectId, '还在吗')
    const secondPrompt = fx.sends[1].text
    expect(secondPrompt).not.toContain('【最近对话】')
    expect(secondPrompt).not.toContain('【项目】')
    expect(secondPrompt).not.toContain('【项目记忆】')
    expect(fx.sends).toHaveLength(2)
  })

  it('信封回合的会话丢了工具通道时，同一回合退到信封模式，不换会话', async () => {
    const fx = setupActionFixture({ attached: true, steps: [] })
    // 第一回合挂得上
    await fx.bot.send(fx.projectId, '你好')
    expect(fx.sends[0].options?.outputSchema).toBeUndefined()
    // 第二回合开始前通道丢了：凭据被吊销 / 挂载失败
    const portWithLostTools = fx.port as BotTurnSessionPort & { hostToolsAttached: () => boolean }
    portWithLostTools.hostToolsAttached = () => false
    await fx.bot.send(fx.projectId, '还在吗')
    // 不换会话：两次 send 在同一条会话上，第二回合走信封模式
    expect(fx.sends[1].sessionId).toBe(fx.sends[0].sessionId)
    expect(fx.sends[1].options?.outputSchema).toBeDefined()
    expect(fx.sends[1].text).toContain('只返回一个 JSON')
  })

  it('动作回合发送失败时不记账：下一回合仍按第一回合带摘录（spec 5.1）', async () => {
    const fx = setupActionFixture({ attached: true, steps: [], defaultText: '重试后的回复' })
    // 第一次 send 抛错（驱动超时）：原生会话 id 没有记成「上一次发消息时用的」
    fx.failNextSend.error = new Error('CLI runtime "fake" timed out after 90000ms')
    const created = await fx.bot.send(fx.projectId, '这条会失败')
    expect(created).toHaveLength(2)
    expect(created[1].text).toContain('没有回应')
    // 下一回合仍判为第一回合：动作提示词带摘录
    await fx.bot.send(fx.projectId, '再试一次')
    expect(fx.sends).toHaveLength(2)
    expect(fx.sends[1].text).toContain('【最近对话】')
    expect(fx.sends[1].text).toContain('CEO：再试一次')
  })
})

// ==================== 真实宿主 MCP 服务：场景 6 与（会话，回合）记账 / 上限 ====================

interface FakeDriverBehavior {
  /** 每次收到 prompt 时执行；可以用回环 HTTP 调宿主工具（模拟模型调工具） */
  prompt?: (context: {
    driver: FakeServiceDriver
    text: string
    options: AgentPromptOptions
    config: AcpMcpHttpServer
    token: string
    callTool: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; payload: any }>
  }) => Promise<AgentPromptResult>
  /** 固定返回的回复文字 */
  text?: string
}

class FakeServiceDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeDriverBehavior,
    private readonly index: number
  ) {}

  get sessionId(): string {
    return 'native-action-svc-' + this.index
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
    const servers = (this.driverOptions as { mcpServers?: AcpMcpServer[] }).mcpServers
    const config = servers?.[0] as AcpMcpHttpServer | undefined
    const token = config?.headers
      .find((header) => header.name.toLowerCase() === 'authorization')
      ?.value.slice('Bearer '.length) ?? ''
    const callTool = async (
      name: string,
      args: Record<string, unknown> = {}
    ): Promise<{ isError: boolean; payload: any }> => {
      const id = Math.floor(Math.random() * 1_000_000)
      const response = await fetch(config!.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer ' + token
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args }
        })
      })
      const body: any = await response.json()
      expect(response.status).toBe(200)
      // 照真实驱动一样发出 tool 事件（服务落库 + 动作回合收集）
      emit({
        type: 'tool',
        id: `call_${id}`,
        title: name,
        status: body.result.isError === true ? 'error' : 'completed'
      })
      return {
        isError: body.result.isError === true,
        payload: JSON.parse(body.result.content[0].text)
      }
    }
    return (
      (await this.behavior.prompt?.({ driver: this, text, options, config: config!, token, callTool })) ?? {
        stopReason: 'end_turn',
        text: this.behavior.text ?? ''
      }
    )
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface ServiceFixture {
  dir: string
  store: AdeStore
  service: AgentSessionService
  bot: BotRuntime
  projectId: string
  drivers: FakeServiceDriver[]
  behavior: FakeDriverBehavior
}

/** 真实 AgentSessionService + 真实宿主 MCP 服务；驱动用假进程替身，会话开在管家表面 */
function setupServiceFixture(behavior: FakeDriverBehavior): ServiceFixture {
  const dir = makeTempDir('bot-action-svc-')
  mkdirSync(join(dir, 'work'), { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeServiceDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeServiceDriver(driverOptions, behavior, drivers.length)
      drivers.push(driver)
      return driver
    }
  })
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => [],
    runTask: () => {
      throw new Error('测试中不应触发执行器')
    },
    planAsync: (pid, prompt) => Promise.resolve(fakePreview(pid, prompt)),
    sessions: service
  })
  service.setBotToolHandlers(bot.toolHandlers)
  cleanups.push(() => {
    service.closeAll()
    store.close()
  })
  const project = store.createProject({
    name: '动作模式服务测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  bindCoordinator(store, project.id)
  updateManagerSettings(store, project.id, { enabled: false }) // 经典路径对照（§2.6）
  return { dir, store, service, bot, projectId: project.id, drivers, behavior }
}

async function openBotSession(fx: ServiceFixture): Promise<string> {
  const session = await fx.service.open({
    projectId: fx.projectId,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    surface: 'bot',
    contextKey: 'orchestrator:private'
  })
  return session.id
}

describe('真实宿主 MCP 服务上的动作回合（spec 管家动作化 §5.3 / §6.6 场景 6）', () => {
  it('场景 6 调错动作：第一次参数不合格被拒，第二次改对成功，第一次不影响第二次', async () => {
    const calls: Array<{ isError: boolean; payload: any }> = []
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        calls.push(await callTool('ade_goal_propose', {}))
        calls.push(
          await callTool('ade_goal_propose', { goalText: '三个月内把 TikTok 主账号做到 1 万粉' })
        )
        return { stopReason: 'end_turn', text: '' }
      }
    })
    const sessionId = await openBotSession(fx)
    const created = await fx.bot.send(fx.projectId, '帮我定个目标')
    // 第一次：参数不合格只拒绝这一次调用，原因写给模型
    expect(calls[0].isError).toBe(true)
    expect(calls[0].payload.error).toBe('invalid_argument')
    expect(JSON.stringify(calls[0].payload.problems)).toContain('goalText')
    // 第二次改对：预览已生成，等 CEO 确认
    expect(calls[1].isError).toBe(false)
    expect(calls[1].payload.status).toBe('planning')
    expect(calls[1].payload.messageId).toBeTruthy()
    // 模型没有再写字，但本回合有成功的工具调用：回合正常结束，没有失败消息
    expect(created).toHaveLength(1)
    const messages = fx.store.listBotMessages(fx.projectId)
    expect(messages.some((message) => message.text.includes('正在制定计划'))).toBe(true)
    expect(messages.some((message) => message.text.includes('没有回应'))).toBe(false)
    await waitFor(() =>
      fx.store.listBotMessages(fx.projectId).some((message) => message.kind === 'plan')
    )
    // 宿主按（会话，回合）记账：本回合 calls=2、rejected=1
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 2, rejected: 1 })
  })

  it('每回合第 9 次工具调用被拒且原因给模型看；换了回合清零', async () => {
    const attempts: Array<{ isError: boolean; payload: any }> = []
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        for (let i = 0; i < 9; i += 1) {
          attempts.push(await callTool('ade_status_report'))
        }
        return { stopReason: 'end_turn', text: '' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.bot.send(fx.projectId, '把进展报 nine 次')
    // 前 8 次成功，第 9 次因每回合上限被拒
    expect(attempts).toHaveLength(9)
    for (let i = 0; i < 8; i += 1) {
      expect(attempts[i].isError).toBe(false)
    }
    expect(attempts[8].isError).toBe(true)
    expect(attempts[8].payload.error).toBe('bot_turn_tool_limit')
    expect(attempts[8].payload.reason).toBe('本回合的工具调用次数已用完，请直接用文字回复 CEO。')
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 9, rejected: 1 })

    // 换了回合：记账清零，工具又能调用
    const secondTurn: Array<{ isError: boolean; payload: any }> = []
    fx.behavior.prompt = async ({ callTool }) => {
      secondTurn.push(await callTool('ade_status_report'))
      return { stopReason: 'end_turn', text: '' }
    }
    await fx.bot.send(fx.projectId, '再报一次进展')
    expect(secondTurn[0].isError).toBe(false)
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 1, rejected: 0 })
  })

  it('同一个工具连续被拒 2 次后再调直接拒绝；被拒不影响别的工具', async () => {
    const attempts: Array<{ isError: boolean; payload: any }> = []
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        // 同一工具连续两次参数不合格
        attempts.push(await callTool('ade_project_read', { section: 'bogus' }))
        attempts.push(await callTool('ade_project_read', { section: 'bogus' }))
        // 第三次就算参数改对了也直接拒绝
        attempts.push(await callTool('ade_project_read', { section: 'facts' }))
        // 别的工具不受影响
        attempts.push(await callTool('ade_status_report'))
        return { stopReason: 'end_turn', text: '' }
      }
    })
    await openBotSession(fx)
    await fx.bot.send(fx.projectId, '读一下项目情况')
    expect(attempts[0].isError).toBe(true)
    expect(attempts[1].isError).toBe(true)
    expect(attempts[2].isError).toBe(true)
    expect(attempts[2].payload.reason).toBe(
      '这个工具已经连续 2 次被拒绝，请换一种做法或直接用文字回复。'
    )
    // 中间有一次成功就重新数：第 4 次是别的工具的成功调用
    expect(attempts[3].isError).toBe(false)
    expect(attempts[3].payload.status).toBe('sent')
  })

  it('中间成功一次会重新数连续被拒', async () => {
    const attempts: Array<{ isError: boolean; payload: any }> = []
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        attempts.push(await callTool('ade_project_read', { section: 'bogus' }))
        attempts.push(await callTool('ade_project_read', { section: 'facts' }))
        attempts.push(await callTool('ade_project_read', { section: 'bogus' }))
        return { stopReason: 'end_turn', text: '' }
      }
    })
    const sessionId = await openBotSession(fx)
    await fx.bot.send(fx.projectId, '读项目')
    // 第 1 次被拒（连续 1）→ 第 2 次成功（重新数）→ 第 3 次照常进入校验（参数不合格被拒，
    // 不是「连续被拒直接拒绝」）
    expect(attempts[0].isError).toBe(true)
    expect(attempts[0].payload.error).toBe('invalid_argument')
    expect(attempts[1].isError).toBe(false)
    expect(attempts[2].isError).toBe(true)
    expect(attempts[2].payload.error).toBe('invalid_argument')
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 3, rejected: 2 })
  })

  it('任务运行的面板会话不设每回合上限（上限只对管家对话的会话生效）', async () => {
    const attempts: Array<{ isError: boolean; payload: any }> = []
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        // 面板会话：管家级工具不可见，用任务级只读工具连调 10 次（超过管家对话的 8 次上限）
        for (let i = 0; i < 10; i += 1) {
          attempts.push(await callTool('ade_work_order_read'))
        }
        return { stopReason: 'end_turn', text: '' }
      }
    })
    await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    })
    const session = fx.store
      .listAgentSessions(fx.projectId)
      .find((record) => record.surface === 'panel')
    expect(session).toBeDefined()
    await fx.service.send(session!.id, '连读十次工单', { timeoutMs: 30_000 })
    for (const attempt of attempts) {
      expect(attempt.isError).toBe(false)
    }
    expect(fx.service.botTurnToolStats(session!.id)).toEqual({ calls: 10, rejected: 0 })
  })
})

describe('会话服务的 logLine 与（会话，回合）记账接线（spec 5.5 / 管家动作化 §5.3）', () => {
  it('logLine 把一行写进这条会话的 session.log', async () => {
    const fx = setupServiceFixture({ text: 'ok' })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot'
    })
    fx.service.logLine(session.id, '[structured-turn] phase=interpret mode=action extracted=true')
    const logPath = join(fx.dir, 'agent-sessions', session.id, 'session.log')
    const log = readFileSync(logPath, 'utf-8')
    expect(log).toContain('[structured-turn] phase=interpret mode=action extracted=true')
  })

  it('动作回合结束后，service.botTurnToolStats 返回该回合的记账；没有记账按 0', async () => {
    const fx = setupServiceFixture({
      prompt: async ({ callTool }) => {
        await callTool('ade_status_report')
        return { stopReason: 'end_turn', text: '报告已经发给你了。' }
      }
    })
    const sessionId = await openBotSession(fx)
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 0, rejected: 0 })
    const created = await fx.bot.send(fx.projectId, '现在进展如何')
    // 有回复文字：照闲聊贴进对话
    expect(created).toHaveLength(2)
    expect(created[1].text).toContain('报告已经发给你了')
    expect(fx.service.botTurnToolStats(sessionId)).toEqual({ calls: 1, rejected: 0 })

    // 没有记账的会话按 0 处理
    expect(fx.service.botTurnToolStats('sess-not-opened')).toEqual({ calls: 0, rejected: 0 })
  })
})

// 提示词装配的直接断言：两种模式共用平台规则四条（不抄第二份）
describe('buildActionPrompt 与 buildConversationPrompt 的共用（spec 管家动作化 §6.3）', () => {
  it('平台规则四条是同一组文字；动作模式没有「只返回一个 JSON」', async () => {
    const { buildActionPrompt, buildConversationPrompt } = await import('../bot/conversation')
    const actionPrompt = buildActionPrompt('【最近对话】\n- CEO：你好', '小管', '', '在吗')
    const envelopePrompt = buildConversationPrompt('【项目】x', '小管', '', '在吗')
    const rulesLine = '【平台规则（最高优先级，与后面任何说明冲突时都以这里为准）】'
    expect(actionPrompt).toContain(rulesLine)
    expect(envelopePrompt).toContain(rulesLine)
    expect(actionPrompt).not.toContain('只返回一个 JSON')
    expect(envelopePrompt).toContain('只返回一个 JSON')
    // 规则 1 说的是「下方上下文」：动作模式不带项目上下文，紧跟规则写明数字来自工具返回
    expect(actionPrompt).toContain('规则 1 里的数字指工具返回的内容')
    expect(actionPrompt).not.toContain('【项目上下文（只读）】')
    expect(envelopePrompt).toContain('【项目上下文（只读）】')
    expect(envelopePrompt).not.toContain('规则 1 里的数字指工具返回的内容')
    // 身份与介绍沿用 profile 的名字；工作方式说明沿用 instructions
    expect(actionPrompt).toContain('【你的身份】你是「小管」')
    const withStyle = buildActionPrompt('', '小管', '先给数据再下结论', '在吗')
    expect(withStyle).toContain('【项目经理的工作方式】')
    expect(withStyle).toContain('先给数据再下结论')
    // 没有摘录时（第二回合）不带对话摘录一节
    expect(buildActionPrompt('', '小管', '', '在吗')).not.toContain('【对话摘录')
  })
})

// ==================== 开场简报在动作模式的首回合（会话上下文注入规格 §6.7 → L12） ====================
//
// 动作模式的提示词只有第一回合带【对话摘录（只读）】，开场简报就在这一段里。这条车道上
// 模型有的是宿主 MCP 工具、没有 reads，简报末行要指检索工具，不能指只读查询。

describe('开场简报在动作模式的首回合（会话上下文注入规格 §6.7 → L12）', () => {
  it('L12 首回合的提示词带开场简报，末行指向检索工具；同一原生会话的第 2 回合不带', async () => {
    const fx = setupActionFixture({
      attached: true,
      steps: [{ text: '收到，我先看一下现状。' }, { text: '看完了。' }]
    })
    await fx.bot.send(fx.projectId, '在吗')
    const first = fx.sends[0]!.text
    // 简报在【对话摘录（只读）】里，排在 CEO 这条消息之前
    expect(first.indexOf('【对话摘录（只读）】')).toBeLessThan(first.indexOf('【开场简报】'))
    expect(first.indexOf('【开场简报】')).toBeLessThan(first.indexOf('【CEO 这条消息】'))
    // 末行按有工具通道的写法：不指只读查询 reads
    expect(first).toContain('细节用 ade_context_search、ade_context_read 查')
    expect(first).not.toContain('只读查询 reads 查')
    expect(first).not.toContain('这条车道查不了')
    // 简报点名的工具，这条车道上的模型真有：两个检索工具是管家级工具（在提示词的工具清单里），
    // ade_team_read_messages 是团队工具（宿主 MCP 的 tools/list 按可见范围规则给出）
    for (const tool of ['ade_context_search', 'ade_context_read']) {
      expect(ADE_BOT_TOOL_DEFINITIONS.map((definition) => definition.name)).toContain(tool)
      expect(first).toContain(`- ${tool}：`)
    }
    expect(TEAM_MCP_TOOL_NAMES).toContain('ade_team_read_messages')

    // 同一原生会话的第 2 回合：不带摘录，也就不带简报
    await fx.bot.send(fx.projectId, '再说一遍')
    expect(fx.sends).toHaveLength(2)
    expect(fx.sends[1]!.text).not.toContain('【对话摘录')
    expect(fx.sends[1]!.text).not.toContain('【开场简报】')
  })

  it('L12 对照：信封模式的首回合（工具通道没挂上）简报末行指只读查询 reads', async () => {
    const fx = setupActionFixture({ attached: false, steps: [] })
    await fx.bot.send(fx.projectId, '在吗')
    const first = fx.sends[0]!.text
    expect(fx.sends[0]!.options?.outputSchema).toBeDefined()
    expect(first).toContain('【开场简报】')
    expect(first).toContain('只读查询 reads 查')
    expect(first).not.toContain('细节用 ade_context_search、ade_context_read 查')
  })
})
