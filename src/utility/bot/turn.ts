import type { z } from 'zod'
import type {
  AgentSession,
  AgentSessionSendResult,
  AgentTurnUsage,
  OpenAgentSessionInput,
  RuntimeBinding
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import {
  orchestratorContextKey,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import { extractJsonValue, type StructuredCliResult } from '../runtime/cli-runner'
import { handoffManagerEngine } from './manager-handoff'
import { openingBriefText } from './opening-brief'
import type { BotTurnObservation } from './plan-diagnostics'
import {
  assembleSegmentsForSend,
  clearSessionLedgerEntry,
  readSessionLedgerEntry,
  saveSessionLedgerDelivery,
  type BotPromptSegment,
  type LedgerBlockRecord,
  type LedgerBlockKey
} from './turn-ledger'

// 会话上下文台账（会话上下文注入规格 §4.2）：段落类型定义在 turn-ledger，这里转出给调用方
export type { BotPromptSegment } from './turn-ledger'

/** 段落装配的入参（§5.1）：isFirstTurn 只决定传不传首回合才有的段；说明块省不省由台账定 */
export interface BotTurnSegmentsInfo {
  isFirstTurn: boolean
  /**
   * 台账里这条原生会话已发到的最后一条对话消息 id（§5.8）。调用方据此只发新消息：
   * null 表示新原生会话或清过账，发完整窗口。
   */
  conversationCursor: string | null
  /**
   * 开场简报（§6.7，期二后半）：台账里没有这条原生会话的送达记录时才给——新原生会话、
   * 换会话、换引擎、清账在台账上是同一件事（这条原生会话没有送达记录）；后续回合为 null。
   * 原生会话 id 为空的会话对不上台账，每次都整包，简报也每次都带。text 是宿主从库里现取的
   * 索引（不调模型）；hasToolChannel 按 sessions.hostToolsAttached 判，调用方据此决定
   * 末行指向检索工具还是只读查询、简报之后要不要附宿主代查。
   */
  openingBrief: { text: string; hasToolChannel: boolean } | null
}
import {
  attachRepairTrail,
  buildRepairPrompt,
  collectRepairIssues,
  isFormatRepairableError,
  structuredTurnLogLine,
  StructuredFormatError,
  type RepairIssue
} from './structured-repair'

// ==================== Bot 回合：常驻会话里的一次结构化 prompt（设计 §4.5 / spec 5.1） ====================
//
// 有常驻驱动的运行时（DSH、MiniMax Code、Codex），Bot 的两次模型调用改走会话服务的一个
// 回合：只是换传输方式——提示词、上下文装配、解析约定和失败语义都与 runStructuredCli
// 完全一致，返回形状也一样，调用方的清洗、卡片和失败文案都不用改。
// 「第一回合」按原生会话 id 判（spec 5.1）；换会话不再向旧会话要摘要——新原生会话的
// 首回合改带宿主现取的开场简报（会话上下文注入规格 §6.7）。
// 管家对话的回合另有动作模式（spec 管家动作化 §4/§6.2，runBotActionTurn）：会话挂上了
// 宿主工具时模型用自然语言回复、需要时调用工具，没有 JSON 提取；没挂上照旧走信封回合。

/** Bot 回合交给会话服务 send 的选项；与升级后的 AgentSessionService.send 参数结构一致 */
export interface BotTurnSendOptions {
  timeoutMs?: number
  outputSchema?: Record<string, unknown>
  /** 回合事件回调；Bot 回合不读事件内容，只为对齐会话服务的签名 */
  onEvent?: (event: unknown) => void
  /** interpret = 理解消息，plan = 制定计划，summarize = 换会话前整理摘要；会话服务把它带给界面 */
  phase?: 'interpret' | 'plan' | 'summarize'
  /** spec 5.3：这一次发送是同一条会话上对前一次的格式修复；会话服务用它标记界面状态 */
  repair?: boolean
}

/** Bot 回合需要的会话服务能力；AgentSessionService 结构上满足它 */
export interface BotTurnSessionPort {
  open(input: OpenAgentSessionInput): Promise<AgentSession>
  send(
    sessionId: string,
    text: string,
    options?: BotTurnSendOptions
  ): Promise<AgentSessionSendResult>
  close(sessionId: string): void | Promise<void>
  /**
   * 可选的会话日志钩子（spec 5.5）：每个结构化回合结束时记一行
   * （提取是否成功、不合格的字段路径、有没有修复、结果）。没有就跳过，
   * 接线由会话服务那一侧负责。
   */
  logLine?: (sessionId: string, line: string) => void
  /**
   * 这条会话有没有挂上宿主工具（spec 管家动作化 §4/§9.1）。会话打开之后才判：
   * 真 = 本回合走动作模式；为假或方法不存在 = 信封模式（现有路径）。
   */
  hostToolsAttached?(sessionId: string): boolean
  /**
   * 宿主 MCP 服务按（会话，回合）记账的工具调用统计（spec 管家动作化 §5.3）。
   * 动作模式用它判断「本回合有没有成功的工具调用」；没有就按 0 处理。
   */
  botTurnToolStats?(sessionId: string): { calls: number; rejected: number }
  /**
   * 这条会话有没有正在进行的回合（引擎交接 spec §4.3）：交接前用来判断旧会话忙不忙，
   * 真 = 不向旧会话发交接请求，宿主兜底；为假或方法不存在 = 照发。
   * AgentSessionService 结构上满足它。
   */
  hasActiveTurn?(sessionId: string): boolean
}

/**
 * 动作模式回合的配置（spec 管家动作化 §6.2/§6.3）：只给对话回合（interpret）用，
 * 计划预览不给，照旧走信封回合。给了 action 之后，会话打开后按
 * sessions.hostToolsAttached 选模式。
 */
export interface BotActionTurnOptions {
  /** 动作模式的提示词装配：在打开会话、判定第一回合之后调（第一回合带摘录，之后不带） */
  buildPrompt: (isFirstTurn: boolean) => string
  /** 收集本回合驱动事件的回调；动作回合在发送时把它接到 send 的 onEvent 上 */
  onEvent?: (event: unknown) => void
}

/** 动作模式的一个回合的返回（spec 管家动作化 §6.2）：模型回复的文字加成功的工具调用数 */
export interface BotActionTurnResult {
  /** 区分动作回合与信封回合的返回（信封回合没有这个字段） */
  kind: 'action'
  /** 模型的回复文字；只调了工具没写字时为空 */
  text: string
  modelUsed: string | null
  usage: AgentTurnUsage | null
  durationMs: number
  /** 本回合成功的工具调用次数：以宿主 MCP 服务的（会话，回合）记账为准 */
  toolCalls: number
  /** 本回合收到的 tool 事件（type: 'tool'）；按到达顺序收集 */
  toolEvents: unknown[]
}

/** 一次成功的格式修复（spec 5.3）：只在真的修复过一次时出现在返回值上 */
export interface BotTurnRepairInfo {
  attempts: 2
  /** 第一次的不合格项 */
  issues: RepairIssue[]
}

/** runBotTurn 的返回形状：StructuredCliResult 加可选的修复标记（计划预览照旧当 StructuredCliResult 用） */
export interface BotTurnResult<T> extends StructuredCliResult<T> {
  repair?: BotTurnRepairInfo
}

export interface BotTurnInput<T> {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  binding: RuntimeBinding
  /**
   * 现成的提示词（计划回合照旧传这个，不带最近对话，spec 5.1）。
   * 给了 buildPrompt 时忽略。
   */
  prompt?: string
  /**
   * 提示词组装：先开会话、判出是不是第一回合之后再调（spec 5.1）。
   * 对话回合用：第一回合带摘录、项目记忆和上一段摘要，之后只带事实和项目记忆。
   */
  buildPrompt?: (isFirstTurn: boolean) => string
  /**
   * 按块装配（会话上下文注入规格 §5.1）：给了它就忽略 buildPrompt 与 prompt——调用方按本次
   * 调用给出段落，说明块在这里按台账裁剪（省掉的补指引行），送达才记台账。对话增量起点经
   * info.conversationCursor 给回调方。Manager 会话车道用；对话理解与计划预览照旧走
   * buildPrompt，不受影响。
   */
  segments?: (info: BotTurnSegmentsInfo) => BotPromptSegment[]
  jsonSchema: Record<string, unknown>
  zodSchema: z.ZodType<T>
  timeoutMs: number
  phase: 'interpret' | 'plan'
  /**
   * spec 5.3 的格式修复开关，默认关闭：解析不合格时在同一条会话里再发一次修复提示，
   * 只改一次。计划预览有自己的修复循环，不打开；只有解释回合传 true。
   */
  repair?: boolean
  /**
   * 提取与 zod 校验之后的可用性校验（解释回合的 assertUsableInterpretation）。
   * 它抛出的错误视同格式不合格，走同一个修复开关；只在 repair 打开时有意义。
   */
  checkUsable?: (data: T) => void
  /** 修复调用之前调一次（界面据此显示「正在让 Agent 修正格式」；渲染层接线由负责人做） */
  onRepairStart?: () => void
  /**
   * 管家动作模式（spec 管家动作化 §4/§6.2）：给了这个配置，会话打开之后按
   * sessions.hostToolsAttached 选模式——挂上了宿主工具走动作回合（自然语言加工具调用，
   * 没有 JSON 提取），否则照旧信封回合。只有对话解释回合给；计划预览不给，行为不变。
   */
  action?: BotActionTurnOptions
  /** 本回合受众；未传时按 team，对应 orchestrator:main_chat */
  turnAudience?: MessageAudience
}

/** 一个会话到目前的占用：驱动报了用量就用量，没报就按累计发进去的提示词字符估 */
interface SessionMemory {
  usage?: AgentTurnUsage
  promptChars: number
  /**
   * 上一次发消息时这条会话记录用的原生会话 id（spec 5.1）。
   * open 返回的记录里 nativeSessionId 和它不一样，就是第一回合。
   */
  nativeSessionId: string | null
  /**
   * 本进程在这条会话记录上见过的最高上下文占用（usage.contextOccupancy.used）。
   * 同一条原生会话的占用从高点回落超过四成，就是引擎在宿主不知情时压缩了（§5.6）。
   */
  maxContextUsed?: number
}

// 用量只随 send 结果回来，会话对象上没有：按 sessionId 记一份小缓存，
// 用来决定「上下文超过窗口一半就换会话」和「这一条是不是第一回合」（spec 5.1）。
// 旧会话关闭后条目一并清掉。
const sessionMemoryById = new Map<string, SessionMemory>()

/** 测试用：清空会话占用与原生会话 id 的缓存，避免用例之间互相污染 */
export function resetBotTurnUsageCacheForTests(): void {
  sessionMemoryById.clear()
}

/**
 * 不报用量的 Agent（例如 DSH）没有窗口数字，按累计发进去的提示词字符估。
 * 一个回合的提示词带项目事实和项目记忆（第一回合另有摘录），以中文为主；
 * 15 万字符约合七八万 token，对常见的 12.8 万～20 万 token 窗口正好在一半上下。
 */
const ROTATE_PROMPT_CHARS = 150_000

/**
 * 换会话阈值的上限（会话上下文注入规格 §5.5 / §14 第 2 项）：占用超过
 * min(窗口 × 0.5, 这个数) 就换。DSH 的窗口有一百万 token，按窗口一半要到 50 万才换；
 * 实测 31 万 token 时每次调用已经不轻，先到 20 万就换。数值按规格建议值实现，
 * 真机对照后要调就改这个常量（§14 第 12 项）。
 */
const ROTATE_OCCUPANCY_TOKEN_CAP = 200_000

/**
 * 疑似压缩的回落比例（会话上下文注入规格 §5.6 / §14 第 3 项）：同一原生会话本次发送后的
 * used 低于本进程见过的最高占用的 60%，判为引擎压缩过，清台账重发整包。DSH 压缩后只保留
 * 约 16% 原文，取 60% 宁可多发（多发无害，漏发会让常驻说明被摘要掉）。
 */
const SUSPECTED_COMPACTION_KEEP_RATIO = 0.6

/**
 * 上下文超过窗口一半时换新会话（设计 §4.5 的换会话规则）。占用有三路：
 * 按 token 用量（Codex）、按上下文占用量（DSH 的 usage_update，§5.5）、都没有按字符估。
 */
function shouldRotateSession(memory: SessionMemory | undefined): boolean {
  if (!memory) return false
  const usage = memory.usage
  if (typeof usage?.contextWindow === 'number' && typeof usage.inputTokens === 'number') {
    return usage.inputTokens > Math.min(usage.contextWindow / 2, ROTATE_OCCUPANCY_TOKEN_CAP)
  }
  const occupancy = usage?.contextOccupancy
  if (
    typeof occupancy?.used === 'number' &&
    typeof occupancy.size === 'number' &&
    occupancy.size > 0
  ) {
    return occupancy.used > Math.min(occupancy.size / 2, ROTATE_OCCUPANCY_TOKEN_CAP)
  }
  return memory.promptChars > ROTATE_PROMPT_CHARS
}

/** checkUsable 抛出的错误包装：标记为「可用性不合格」（spec 5.3 的可修复范围之一） */
class CheckFailedError extends Error {
  /** 校验方点名的字段（抛出的错误上带 repairPath）；没有就是整体 */
  readonly path: string
  constructor(readonly inner: unknown) {
    super(inner instanceof Error ? inner.message : String(inner))
    this.name = 'CheckFailedError'
    const path = (inner as { repairPath?: unknown } | null)?.repairPath
    this.path = typeof path === 'string' && path ? path : ''
  }
}

// ==================== 动作模式（spec 管家动作化 §4 / §6.2 / §6.5） ====================

/** 动作回合的超时（spec 管家动作化 §6.5）：要多走几步工具，比信封回合的 45 秒宽 */
export const ACTION_TURN_TIMEOUT_MS = 90_000

/**
 * 动作回合既没有回复文字、也没有成功的工具调用时的失败原因
 * （spec 管家动作化 §6.2）；describeCliFailure 原样采用这句。
 */
export const ACTION_TURN_SILENT_TEXT = '没有回复，也没有调用工具'

/** openBotTurnSession 的返回：回合要用到的会话与「是不是第一回合」的判定 */
interface OpenedBotTurn {
  session: AgentSession
  isFirstTurn: boolean
}

/**
 * 两种模式共用的内部步骤（spec 管家动作化 §6.2）：打开（必要时换）会话 → 判出是不是
 * 第一回合（spec 5.1）→ 超过窗口一半真正换新（§5.5，换会话前不再有摘要请求）。模式在
 * 它返回之后、装配提示词之前判定（spec 管家动作化 §4）。
 */
async function openBotTurnSession<T>(input: BotTurnInput<T>): Promise<OpenedBotTurn> {
  const turnAudience = input.turnAudience ?? 'team'
  const openInput: OpenAgentSessionInput = {
    projectId: input.projectId,
    agentRole: 'coordinator',
    runtimeId: input.binding.runtimeId,
    modelOverride: input.binding.modelOverride,
    effort: input.binding.effort ?? null,
    endpointId: input.binding.endpointId ?? null,
    surface: 'bot',
    contextKey: orchestratorContextKey(turnAudience)
  }

  // 换引擎后的交接压缩（v1.5 交接压缩 spec §4.1）：对话理解、计划预览、Manager 回合
  // 都经过这里，第一次打开新运行时的管家会话之前先让旧引擎写交接摘要（或宿主兜底）。
  // 绝不抛出，这里再兜一层：交接失败只影响摘要行，回合照常打开新会话。
  try {
    await handoffManagerEngine({
      store: input.store,
      sessions: input.sessions,
      projectId: input.projectId,
      toRuntimeId: input.binding.runtimeId,
      turnAudience
    })
  } catch {
    // 交接失败不挡回合
  }

  let session = await input.sessions.open(openInput)
  // 「第一回合」按原生会话 id 判（spec 5.1）：缓存里没有这条会话记录，或这次的原生会话 id
  // 和上一次发消息时不一样（新建、换会话、重启、切 Agent、续接失败退回新开），都算第一回合
  const prev = sessionMemoryById.get(session.id)
  const nativeSessionId = session.nativeSessionId ?? null
  let isFirstTurn = !prev || prev.nativeSessionId !== nativeSessionId
  if (isFirstTurn) {
    // 旧原生会话里的上下文已经不在了：占用估算清零，本回合不触发换会话。
    // 原生会话 id 先沿用旧值，发完这一条再记新值：发送失败时下一回合仍按第一回合带摘录
    sessionMemoryById.set(session.id, {
      promptChars: 0,
      nativeSessionId: prev?.nativeSessionId ?? null
    })
  }

  // 换会话：旧会话留作已关闭的记录供回看，新会话从第一回合的上下文规则重新开始。
  // 换会话前不再向旧会话发摘要请求（§6.7：开场简报由宿主从库里现取，不调模型），
  // 新原生会话在台账上没有送达记录，首回合自然会带开场简报。
  if (shouldRotateSession(sessionMemoryById.get(session.id))) {
    await input.sessions.close(session.id)
    sessionMemoryById.delete(session.id)
    // 真正换新（会话上下文注入规格 §5.5）：close 之后不带 fresh 的 open 会被服务层当作
    // 「重启后续接」找回刚关闭的记录续接同一条原生会话——换会话就成了空操作。
    // openInput 复制一份再带 fresh，不污染调用方下一次 open 的输入。
    session = await input.sessions.open({ ...openInput, fresh: true })
    isFirstTurn = true
  }

  return { session, isFirstTurn }
}

/**
 * 发送成功后照 spec 5.1 记占用：发进去多少提示词、驱动报了什么用量、用的是哪条原生会话。
 * 驱动报了上下文占用时顺带做压缩的推断（会话上下文注入规格 §5.6）：used 从本进程见过的
 * 高点回落超过四成，判为引擎压缩过——原生会话里的常驻内容可能已经被摘要掉，清台账，
 * 下一回合说明块全量、对话发全窗。返回本回合是否判成了疑似压缩。
 */
function rememberSend(
  store: AdeStore,
  session: AgentSession,
  sentPrompt: string,
  sendResult: AgentSessionSendResult
): { suspectedCompaction: boolean } {
  const nativeSessionId = session.nativeSessionId ?? null
  const memory =
    sessionMemoryById.get(session.id) ??
    { promptChars: 0, nativeSessionId }
  memory.promptChars += sentPrompt.length
  // 这一回合真的发进去了，才把原生会话 id 记成「上一次发消息时用的」（spec 5.1）
  memory.nativeSessionId = nativeSessionId
  let suspectedCompaction = false
  const used = sendResult.usage?.contextOccupancy?.used
  if (typeof used === 'number') {
    if (memory.maxContextUsed !== undefined && used < memory.maxContextUsed * SUSPECTED_COMPACTION_KEEP_RATIO) {
      suspectedCompaction = true
      clearSessionLedgerEntry(store, session.projectId, session.id, nativeSessionId)
    }
    memory.maxContextUsed = Math.max(memory.maxContextUsed ?? used, used)
  }
  if (sendResult.usage) {
    memory.usage = sendResult.usage
  }
  sessionMemoryById.set(session.id, memory)
  return { suspectedCompaction }
}

/**
 * 在常驻会话里跑一个 Bot 信封回合：打开（必要时换）会话 → 判出是不是第一回合 → 装配提示词 →
 * 发一次 → 按 runStructuredCli 的同一套约定提取 JSON 并过 Zod。任何失败（打开、发送、超时、
 * 解析）都原样向上抛，由调用方现有的 catch 生成规格 §6.6 的失败文案；
 * 这里不吞错、不退回一次性调用。
 * repair 打开时（只有解释回合），解析或可用性不合格会在同一条会话里让同一个 Agent
 * 只改一次格式（spec 5.3）；超时、中止、驱动报错照旧立刻抛出，不修复。
 *
 * 管家对话的动作模式走 `runBotActionTurn`（spec 管家动作化 §6.2）；本函数是信封模式的
 * 现有路径，计划预览照旧从这里过，签名与行为都不变。
 */
export async function runBotTurn<T>(input: BotTurnInput<T>): Promise<BotTurnResult<T>> {
  const startedAt = Date.now()
  const opened = await openBotTurnSession(input)
  return runEnvelopeTurn(input, opened, startedAt)
}

/**
 * 管家对话的一个回合（spec 管家动作化 §4/§6.2）：会话打开之后判模式——
 * `sessions.hostToolsAttached` 为真走动作回合（模型用自然语言回复，需要时调用工具，
 * 没有 JSON 提取这一步）；为假或端口没有这个方法就退回信封回合（现有路径，
 * §8.4：挂不上不换通道、不另开会话）。每回合都判。
 */
export async function runBotActionTurn<T>(
  input: BotTurnInput<T> & { action: BotActionTurnOptions }
): Promise<BotActionTurnResult | BotTurnResult<T>> {
  const startedAt = Date.now()
  const opened = await openBotTurnSession(input)
  if (input.sessions.hostToolsAttached?.(opened.session.id) !== true) {
    return runEnvelopeTurn(input, opened, startedAt)
  }
  return runActionTurn(input, opened, startedAt)
}

/** 动作回合（spec 管家动作化 §6.2）：发送不带 outputSchema，phase 仍是 interpret */
async function runActionTurn<T>(
  input: BotTurnInput<T> & { action: BotActionTurnOptions },
  opened: OpenedBotTurn,
  startedAt: number
): Promise<BotActionTurnResult> {
  const { session, isFirstTurn } = opened
  const prompt = input.action.buildPrompt(isFirstTurn)
  const toolEvents: unknown[] = []
  const sendResult = await input.sessions.send(session.id, prompt, {
    // 动作回合要多走几步工具，超时放宽（spec 管家动作化 §6.5）；不带 outputSchema
    timeoutMs: ACTION_TURN_TIMEOUT_MS,
    phase: 'interpret',
    // 收集本回合的 tool 事件（AgentDriverEvent 的 type: 'tool'）
    onEvent: (event: unknown) => {
      if ((event as { type?: unknown } | null)?.type === 'tool') toolEvents.push(event)
      input.action.onEvent?.(event)
    }
  })
  // 会话占用（promptChars / usage / 原生会话 id）照结构化路径一样记账（spec 5.1）
  rememberSend(input.store, session, prompt, sendResult)
  // 「成功的工具调用」以宿主 MCP 服务的（会话，回合）记账为准（spec 管家动作化 §5.3），
  // 不靠驱动事件的 status 去猜
  const stats = input.sessions.botTurnToolStats?.(session.id) ?? null
  const toolCalls = stats ? Math.max(stats.calls - stats.rejected, 0) : 0
  const replied = sendResult.text.trim().length > 0
  input.sessions.logLine?.(
    session.id,
    structuredTurnLogLine({
      phase: 'interpret',
      mode: 'action',
      extracted: true,
      issuePaths: [],
      repaired: false,
      result: replied || toolCalls > 0 ? 'ok' : 'failed',
      tools: toolCalls
    })
  )
  if (!replied && toolCalls <= 0) {
    // 没有回复文字，也没有成功的工具调用：如实报错（spec 管家动作化 §6.2）
    throw new Error(ACTION_TURN_SILENT_TEXT)
  }
  return {
    kind: 'action',
    text: sendResult.text,
    modelUsed: sendResult.modelUsed ?? input.binding.modelOverride ?? null,
    usage: sendResult.usage ?? null,
    durationMs: Date.now() - startedAt,
    toolCalls,
    toolEvents
  }
}

/** 信封回合（现有路径，spec 管家动作化 §6.4）：装配提示词 → 发送带 outputSchema → 提取与一次修复 */
async function runEnvelopeTurn<T>(
  input: BotTurnInput<T>,
  opened: OpenedBotTurn,
  startedAt: number
): Promise<BotTurnResult<T>> {
  const session = opened.session
  const isFirstTurn = opened.isFirstTurn

  let prompt: string
  // 台账装配的结果（§4.2）：本次发送带上的说明块与对话进度，送达（end_turn）才记
  let ledgerDelivery: {
    pendingBlocks: Partial<Record<LedgerBlockKey, LedgerBlockRecord>>
    conversationLastMessageId: string | undefined
  } | null = null
  if (input.segments) {
    // 省不省只看台账，不看 isFirstTurn（§4.2）：续接的原生会话重启后 isFirstTurn 为真，
    // 但台账里有记录，说明块照旧省掉。原生会话 id 为空时对不上，按没给过处理退回整包。
    const nativeSessionId = session.nativeSessionId ?? null
    const entry = readSessionLedgerEntry(input.store, input.projectId, session.id, nativeSessionId)
    // 开场简报与说明块走同一条判定（§6.7 按台账判定）：台账里没有这条原生会话的送达记录
    // 才带——新原生会话、换会话、换引擎、清账在台账上是同一件事。取数出错时 openingBriefText
    // 返回 null（少带一份索引，方向安全），回合照常。
    const hasToolChannel = input.sessions.hostToolsAttached?.(session.id) === true
    const openingBriefTextValue =
      entry === null
        ? openingBriefText(input.store, input.projectId, input.turnAudience ?? 'team', { hasToolChannel })
        : null
    const openingBrief =
      openingBriefTextValue === null ? null : { text: openingBriefTextValue, hasToolChannel }
    const assembled = assembleSegmentsForSend(
      input.segments({ isFirstTurn, conversationCursor: entry?.lastMessageId ?? null, openingBrief }),
      entry
    )
    prompt = assembled.text
    ledgerDelivery = { pendingBlocks: assembled.pendingBlocks, conversationLastMessageId: assembled.conversationLastMessageId }
  } else if (input.buildPrompt) {
    prompt = input.buildPrompt(isFirstTurn)
  } else if (input.prompt != null) {
    prompt = input.prompt
  } else {
    throw new Error('Bot 回合缺少提示词：请传 prompt 或 buildPrompt')
  }

  const observation: BotTurnObservation = {
    toolEvents: 0,
    permissionEvents: 0,
    textChars: 0,
    thoughtChars: 0,
    lastEventType: null,
    lastToolTitle: null,
    textTail: ''
  }
  const observeEvent = (event: unknown): void => {
    if (!event || typeof event !== 'object') return
    const value = event as { type?: unknown; text?: unknown; title?: unknown }
    const type = typeof value.type === 'string' ? value.type : null
    if (type) observation.lastEventType = type
    if (type === 'tool') {
      observation.toolEvents += 1
      if (typeof value.title === 'string' && value.title.trim()) {
        observation.lastToolTitle = value.title.trim().slice(0, 120)
      }
    } else if (type === 'permission') {
      observation.permissionEvents += 1
    } else if (type === 'text' && typeof value.text === 'string') {
      observation.textChars += value.text.length
      observation.textTail = `${observation.textTail}${value.text}`.slice(-500)
    } else if (type === 'thought' && typeof value.text === 'string') {
      observation.thoughtChars += value.text.length
    }
  }

  const doSend = async (text: string, repair?: boolean): Promise<AgentSessionSendResult> => {
    try {
      return await input.sessions.send(session.id, text, {
        timeoutMs: input.timeoutMs,
        outputSchema: input.jsonSchema,
        phase: input.phase,
        // 修复那一次才带（spec 5.3）：会话服务据此在状态记录里标 repair，界面显示「正在让 Agent 修正格式」
        ...(repair ? { repair: true } : {}),
        onEvent: observeEvent
      })
    } catch (error) {
      attachTurnObservation(error, observation)
      throw error
    }
  }

  // spec 5.5：会话日志拿不到文件，交给可选的 logLine 钩子；没有就跳过
  const logTurn = (
    extracted: boolean,
    issuePaths: string[],
    repaired: boolean,
    result: 'ok' | 'failed'
  ): void => {
    input.sessions.logLine?.(
      session.id,
      structuredTurnLogLine({
        phase: input.phase,
        mode: 'envelope',
        extracted,
        issuePaths,
        repaired,
        result
      })
    )
  }

  // 提取 → Zod → 可用性校验，和 runStructuredCli 同一套；checkUsable 的失败单独标记
  const extractAndValidate = (sendResult: AgentSessionSendResult): T => {
    const payload = extractJsonValue(sendResult.text)
    const validated = input.zodSchema.parse(payload)
    if (input.checkUsable) {
      try {
        input.checkUsable(validated)
      } catch (err) {
        throw new CheckFailedError(err)
      }
    }
    return validated
  }

  const buildResult = (
    sendResult: AgentSessionSendResult,
    validated: T,
    repairInfo?: BotTurnRepairInfo
  ): BotTurnResult<T> => ({
    data: validated,
    rawOutput: sendResult.text,
    modelUsed: sendResult.modelUsed ?? input.binding.modelOverride ?? null,
    durationMs: Date.now() - startedAt,
    ...(repairInfo ? { repair: repairInfo } : {})
  })

  const firstSend = await doSend(prompt)
  const { suspectedCompaction } = rememberSend(input.store, session, prompt, firstSend)
  // 送达才算（§4.2）：send 正常返回且 stopReason === 'end_turn' 才把待送达的块和对话进度
  // 记进台账。抛错、超时、取消、结果不明都不记：模型可能没看到，下次照发。
  // 疑似压缩的那一次例外（§5.6）：占用回落说明引擎丢了上下文，台账已清账，
  // 这次发送裁掉的块不能再记成已送达，下一回合整包重发。
  if (
    ledgerDelivery !== null &&
    firstSend.stopReason === 'end_turn' &&
    !suspectedCompaction &&
    (Object.keys(ledgerDelivery.pendingBlocks).length > 0 ||
      ledgerDelivery.conversationLastMessageId !== undefined)
  ) {
    saveSessionLedgerDelivery(input.store, input.projectId, session.id, session.nativeSessionId ?? null, {
      ...(Object.keys(ledgerDelivery.pendingBlocks).length > 0 ? { blocks: ledgerDelivery.pendingBlocks } : {}),
      ...(ledgerDelivery.conversationLastMessageId !== undefined
        ? { lastMessageId: ledgerDelivery.conversationLastMessageId }
        : {})
    })
  }

  try {
    const validated = extractAndValidate(firstSend)
    logTurn(true, [], false, 'ok')
    return buildResult(firstSend, validated)
  } catch (error) {
    const issuePaths = collectRepairIssues(error).map((issue) => issue.path)
    if (input.repair !== true) {
      // 照旧：FIX-04.1 挂诊断后原样上抛（计划预览有自己的修复循环，这里不修）
      logTurn(false, issuePaths, false, 'failed')
      if (error instanceof CheckFailedError) throw error.inner
      attachTurnDiagnostics(error, firstSend.text)
      attachTurnObservation(error, observation)
      throw error
    }
    if (!(isFormatRepairableError(error) || error instanceof CheckFailedError)) {
      // 超时、中止、驱动报错：不修复，照旧立刻抛出（spec 5.3 边界）
      logTurn(false, issuePaths, false, 'failed')
      throw error
    }
    // spec 5.3：同一个 Agent、同一条会话里只改一次格式
    const issues = collectRepairIssues(error)
    if (error instanceof CheckFailedError) {
      // 可用性失败没有 zod issues：把校验失败的原因本身作为一条待修复项带给模型
      issues.push({
        path: error.path,
        message: error.inner instanceof Error ? error.inner.message : String(error.inner)
      })
    }
    const issuePathsOf = (list: RepairIssue[]) => list.map((issue) => issue.path)
    input.onRepairStart?.()
    const repairPrompt = buildRepairPrompt(prompt, issues)
    let repairSend: AgentSessionSendResult
    try {
      repairSend = await doSend(repairPrompt, true)
    } catch (err) {
      // 修复那一次自己的超时 / 报错照原样抛：格式修复不掩盖传输失败
      logTurn(false, issuePathsOf(issues), true, 'failed')
      throw err
    }
    rememberSend(input.store, session, repairPrompt, repairSend)
    try {
      const validated = extractAndValidate(repairSend)
      logTurn(false, issuePathsOf(issues), true, 'ok')
      return buildResult(repairSend, validated, { attempts: 2, issues })
    } catch (secondError) {
      logTurn(false, [...issuePathsOf(issues), ...issuePathsOf(collectRepairIssues(secondError))], true, 'failed')
      if (secondError instanceof CheckFailedError) {
        // 仍不合格才报错：原错误上带两轮 issues、第二次原始输出与「已修复过一次」标记
        throw attachRepairTrail(
          secondError.inner instanceof Error ? secondError.inner : new Error(String(secondError.inner)),
          repairSend.text,
          [
            ...issues,
            {
              path: secondError.path,
              message: secondError.inner instanceof Error ? secondError.inner.message : String(secondError.inner)
            }
          ]
        )
      }
      if (isFormatRepairableError(secondError)) {
        throw new StructuredFormatError({
          latestIssues: collectRepairIssues(secondError),
          earlierIssues: issues,
          rawOutput: repairSend.text
        })
      }
      throw secondError
    }
  }
}

/** FIX-04.1: 与 runStructuredCli 一致，JSON 提取 / Zod 校验失败时让原错误带上
 * 受限原始输出（≤12000 字符）与结构化 issues，供 Planner 保留坏提案并修复。 */
function attachTurnObservation(error: unknown, observation: BotTurnObservation): void {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return
  try {
    const target = error as { turnObservation?: BotTurnObservation }
    if (!target.turnObservation) target.turnObservation = { ...observation }
  } catch {
    // 不可扩展的错误对象保持原样向上抛
  }
}

function attachTurnDiagnostics(error: unknown, rawOutput: string): void {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    const target = error as Record<string, unknown>
    try {
      if (typeof target.rawOutput !== 'string') {
        target.rawOutput = rawOutput.slice(0, 12_000)
      }
      if (rawOutput.length > 12_000) {
        target.rawOutputTruncated = true
      }
      if (target.issues === undefined) {
        target.issues = [{
          code: 'invalid_json',
          path: [],
          message: error instanceof Error ? error.message : String(error)
        }]
      }
    } catch {
      // 不可扩展的错误对象保持原样向上抛
    }
  }
}
