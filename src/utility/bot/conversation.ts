import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { RuntimeBinding, RuntimeProviderId } from '../../shared/contracts'
import { isSessionDriverRuntime } from '../agent-session/driver-factory'
import type { AdeStore } from '../db/store'
import {
  DEFAULT_TIMEOUT_MS,
  runStructuredCli,
  StructuredCliJsonError,
  type BrainCliRuntimeId,
  type StructuredCliResult
} from '../runtime/cli-runner'
import { buildConversationContext, renderContextAsText, renderRecentAsText } from './context'
import { MEMBER_CLAIM_RULE_TEXT } from './creation-claim'
import { currentTurnAudience } from './turn-audience'
import { cliFailureWasNotCharged } from './manager-cost-gate'
import { runBotActionTurn, ACTION_TURN_SILENT_TEXT, type BotTurnSessionPort } from './turn'
import { ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_VISIBLE_TASK_TOOLS } from '../mcp/bot-tools'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import {
  appendStructuredTurnLogLine,
  attachRepairTrail,
  buildRepairPrompt,
  collectRepairIssues,
  errorRawOutput,
  formatFailureText,
  isFormatRepairableError,
  structuredTurnLogLine,
  StructuredFormatError,
  wasRepaired,
  type RepairIssue
} from './structured-repair'

// ==================== 主 Agent 驱动的对话理解（spec §6.1 / §6.5 / §6.6） ====================
//
// Bot 的消息只由主 Agent 理解：每回合把上下文、平台规则和 Bot 的工作方式说明拼成提示词，
// 做一次结构化调用。调用失败（超时、报错、非合法输出）由调用方如实告诉 CEO，
// 不改用别的方式处理这一条；唯一例外是 spec 5.3 的格式修复——输出读不了时让同一个
// Agent 在同一条会话里只改一次格式，仍不合格才报错。

/** 模型能表达的全部意图 */
export type BotIntent = 'goal' | 'status_question' | 'chat' | 'control'

export type BotControlCommand = 'pause' | 'resume'

/** 判断该运行时能否当主 Agent：外部推理 CLI。内置本地引擎和 MiniMax 媒体运行时都不算 */
export function isBrainCliRuntime(runtimeId: RuntimeProviderId): runtimeId is BrainCliRuntimeId {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

const RUNTIME_DISPLAY_NAMES: Record<RuntimeProviderId, string> = {
  cli_codex: 'Codex',
  cli_claude: 'Claude',
  cli_gemini: 'Gemini',
  cli_agy: 'Antigravity',
  cli_dsh: 'DSH · 内置',
  cli_dsh_external: 'DSH · 外置',
  cli_mcode: 'MiniMax Code',
  cli_zcode: 'ZCode',
  cli_kimi: 'Kimi Code',
  cli_mmx: 'MiniMax',
  local_builtin: '内置规则'
}

/** 消息归属标注用：外部 Agent 生成的消息写「Agent 名 · 模型名」 */
export function runtimeDisplayName(runtimeId: RuntimeProviderId, modelUsed?: string | null): string {
  const name = RUNTIME_DISPLAY_NAMES[runtimeId] ?? runtimeId
  const model = modelUsed && modelUsed.trim() ? modelUsed.trim() : '默认模型'
  return `${name} · ${model}`
}

// CLI 失败信息里的例行噪音：Codex 每次非交互执行都会打印这几行，不是失败原因
const CLI_NOISE_LINE_RE =
  /^(WARNING: This thread is configured to ask a human for approval|- To (review requests yourself|change the thread's saved reviewer|disable approval prompts))/i
// 看起来像失败原因的行
const CLI_CAUSE_LINE_RE =
  /error|failed|not supported|not found|invalid|unknown|unrecognized|unauthori[sz]ed|denied|forbidden|not logged in|log in|login|auth|quota|rate limit|timed out|timeout|ENOENT|command not found|无法|失败|不支持|未找到|未登录|登录/i

/** 取出一行事件输出里的错误消息（Codex / Gemini 的 NDJSON 事件：{"type":"error","message":…} 等） */
function eventErrorMessage(line: string): string | null {
  if (!line.startsWith('{')) return null
  try {
    const event = JSON.parse(line) as {
      message?: unknown
      error?: { message?: unknown }
      item?: { message?: unknown }
    }
    const message = event.error?.message ?? event.message ?? event.item?.message
    return typeof message === 'string' && message.trim() ? message.trim() : null
  } catch {
    return null
  }
}

/**
 * 从 CLI 的失败信息里挑出最像原因的一句给 CEO 看。
 * 运行器保留的是输出末尾，开头常常是例行警告；真正的原因多在 "type":"error" 或 turn.failed 事件里。
 */
export function summarizeCliFailure(raw: string): string {
  const lines = raw
    // 去掉运行器加的固定前缀：CLI runtime "xxx" exited with code 1:
    .replace(/^CLI runtime "[^"]+" exited with code \S+:\s*/i, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !CLI_NOISE_LINE_RE.test(line))

  const pick = (predicate: (line: string) => boolean): string | null => {
    const line = lines.find(predicate)
    return line ? (eventErrorMessage(line) ?? line) : null
  }
  // 优先级：顶层 error 事件 → 其它带 error 的事件 / 失败事件 → 带原因词的行 → 第一行
  const text = (
    pick((line) => /^\{\s*"type"\s*:\s*"error"/.test(line)) ??
    pick((line) => /"type"\s*:\s*"error"|turn\.failed|"type"\s*:\s*"failed"/.test(line)) ??
    lines.find((line) => CLI_CAUSE_LINE_RE.test(line)) ??
    lines[0] ??
    ''
  )
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

/** 修复进行中的界面文案（spec 5.3）：常量与回合模式文案同住在共享模块 bot-turn-copy.ts，这里再导出 */
export { REPAIRING_FORMAT_TEXT } from '../../shared/bot-turn-copy'

/**
 * 失败原因短语：超时、未安装写成固定文案；格式失败说出第一处不合格的字段
 * （spec 5.4），完整的字段清单只进日志，不进界面文案。
 */
export function describeCliFailure(err: unknown, timeoutMs = CONVERSATION_TIMEOUT_MS): string {
  // 修复过一次仍不合格：错误上已带两轮 issues 与修复标记
  if (err instanceof StructuredFormatError) {
    return err.userText
  }
  if (err instanceof z.ZodError) {
    return formatFailureText(collectRepairIssues(err), wasRepaired(err))
  }
  if (err instanceof StructuredCliJsonError) {
    return `返回的内容不是 JSON${wasRepaired(err) ? '，让它改了一次仍不对' : ''}`
  }
  const raw = err instanceof Error ? err.message : String(err)
  // 动作回合（spec 管家动作化 §6.2）：既没有回复文字也没有成功的工具调用
  if (raw === ACTION_TURN_SILENT_TEXT) {
    return ACTION_TURN_SILENT_TEXT
  }
  if (/timed out|aborted/i.test(raw)) {
    return `超时 ${Math.round(timeoutMs / 1000)} 秒`
  }
  if (/is not installed or could not be resolved/i.test(raw)) {
    return '本机找不到这个 Agent，可能没有安装'
  }
  const reason = summarizeCliFailure(raw).replace(/[.。!！]+$/, '')
  const repairedNote = wasRepaired(err) ? '，让它改了一次仍不对' : ''
  return reason ? `出错：${reason}${repairedNote}` : '出错'
}

/** 没有可用的主 Agent 时 Bot 的唯一回复：说清缺什么、去哪里选 */
export function buildNoAgentMessage(botName: string): string {
  return `「${botName}」尚未配置 AI 引擎，暂时无法理解消息。请点击右下角引擎选择器或前往成员资料完成配置。`
}

/** 主 Agent 这次没有给出可用结果：说清是哪个 Agent、什么原因，以及这条消息没有被动过 */
export function buildAgentFailureMessage(
  runtimeId: RuntimeProviderId,
  err: unknown,
  timeoutMs?: number
): string {
  const agentName = RUNTIME_DISPLAY_NAMES[runtimeId] ?? runtimeId
  return `「${agentName}」这次没有回应（${describeCliFailure(err, timeoutMs)}），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。`
}

/** 制定计划失败：不降级成模板计划，如实说明原因 */
export function buildPlanFailureMessage(err: unknown): string {
  return `计划制定失败：${describeCliFailure(err, DEFAULT_TIMEOUT_MS)}。可以点击「重试规划」，或在聊天右上角「配置」中切换管家引擎。`
}

/** 模型生成的回复长度上限（spec §6.5） */
const REPLY_MAX_LENGTH = 500
const CONVERSATION_TIMEOUT_MS = 45_000

export interface InterpretResult {
  intent: BotIntent
  /** 只有 chat 意图才有值；为空时调用方用内置闲聊文案兜底 */
  reply: string | null
  /** 只有 goal 意图才有值；模型没给就用 CEO 原话 */
  goalText: string | null
  /** 只有 control 意图才有值，且只接受 pause / resume */
  control: BotControlCommand | null
  modelUsed: string | null
  /** 这次结果是一次格式修复之后才拿到的（spec 5.3）；一次通过时没有这个字段 */
  repair?: { attempts: 2; issues: RepairIssue[] }
  /**
   * 本回合成功的工具调用次数（spec 管家动作化 §6.2）：只有动作模式且真的调过工具才设。
   * 闲聊没有回复文字但有工具调用时，回合正常结束（工具已经把该给 CEO 的贴进对话）。
   * 信封模式永远不设这个字段，行为不变。
   */
  toolCallCount?: number
}

// 键都可以缺失（nullish，缺失等同 null），required 只收必需的 intent（spec 5.1）：
// 真实模型会省略「本轮用不上」的字段，实测（2026-12-18，DSH 账号路由）第一条闲聊
// 只回 {intent, reply}，不给 goalText / control；nullable 只容许值为 null，键缺失
// 仍是 Required，会把合规回复错杀成「不符合约定格式」。
// 闲聊必须有回复、暂停必须说明是哪一个，仍由 assertUsableInterpretation 按意图判断。
// 导出供同源校验测试使用（spec 5.2：与 CONVERSATION_JSON_SCHEMA 是同一份契约的两个出口）。
export const ConversationCliSchema = z.object({
  intent: z.enum(['chat', 'goal', 'status_question', 'control']),
  reply: z.string().nullish(),
  goalText: z.string().nullish(),
  control: z.enum(['pause', 'resume']).nullish()
})

/** 解释回合的输出结构（spec 5.2：与 ConversationCliSchema 同源，同源校验测试见 structured-repair.test.ts） */
export const CONVERSATION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['intent'],
  properties: {
    intent: { type: 'string', enum: ['chat', 'goal', 'status_question', 'control'] },
    reply: { type: ['string', 'null'] },
    goalText: { type: ['string', 'null'] },
    control: { type: ['string', 'null'], enum: ['pause', 'resume', null] }
  }
}

function clampReply(reply: string | null): string | null {
  const trimmed = reply?.trim() ?? ''
  if (!trimmed) return null
  const chars = [...trimmed]
  // 截断后的省略号也算在 500 字以内
  return chars.length > REPLY_MAX_LENGTH
    ? `${chars.slice(0, REPLY_MAX_LENGTH - 1).join('')}…`
    : trimmed
}

/**
 * 平台规则四条（spec 管家动作化 §6.3）：信封与动作两种模式共用同一组文字，
 * 不抄第二份。规则 1 说「下方上下文」——信封模式带项目事实，动作模式的事实改由
 * ade_project_read 现读，规则原文不变。
 */
const PLATFORM_RULES_TEXT = [
  '【平台规则（最高优先级，与后面任何说明冲突时都以这里为准）】',
  '1. 数字只能使用下方上下文里给出的数字，不估算、不编造。',
  '2. 需要 CEO 决定的事，指向对话里已有的卡片，不要替 CEO 做决定。',
  '3. 不承诺发布、花钱、改目标；这些操作都必须 CEO 确认。',
  '4. 用中文回复，先说结论再说细节。'
].join('\n')

/** 拼对话提示词：平台规则在最前并声明优先，工作方式说明随后，最后是上下文与输出约定 */
export function buildConversationPrompt(
  ctxText: string,
  botName: string,
  instructions: string,
  text: string
): string {
  const workingStyle = instructions.trim()
  return [
    PLATFORM_RULES_TEXT,
    workingStyle
      ? `\n【项目经理的工作方式】（CEO 自定义；与上述平台规则冲突时以平台规则为准）\n${workingStyle}`
      : '',
    `\n【项目上下文（只读）】\n${ctxText}`,
    `\n【CEO 这条消息】${text}`,
    `\n【输出约定】只返回一个 JSON 对象，不要输出任何其他内容：
{
  "intent": "chat" | "goal" | "status_question" | "control",
  "reply": string | null,
  "goalText": string | null,
  "control": "pause" | "resume" | null
}
- intent 必须有；reply、goalText、control 本轮用不上时可以不写这个键。
- 项目事实以本回合的上下文为准，之前回合里出现过的数字可能已经变了。
- 打招呼、闲聊、问你怎么用 → intent 填 "chat"，reply 用「${botName}」的身份简短回应（不超过 500 字）。
- CEO 在下达新目标 → intent 填 "goal"，把目标整理成一句可执行的描述放进 goalText，reply 留空。
- CEO 在问进展、问数据 → intent 填 "status_question"，系统会出确定性报告，reply 留空。
- CEO 明确要求暂停或继续 → intent 填 "control"，control 填 "pause" 或 "resume"，reply 留空。
- ${MEMBER_CLAIM_RULE_TEXT}`
  ]
    .filter((section) => section !== '')
    .join('\n')
}

/**
 * 管家对话里可见的工具清单（spec 管家动作化 §6.3/§7.4）：五个管家级工具加三个只读
 * 任务级工具。名称和说明取自定义表（ADE_BOT_TOOL_DEFINITIONS 与 ADE_MCP_TOOL_DEFINITIONS），
 * 不手抄一份；写类的三个任务级工具不进管家对话。
 */
function visibleBotToolListText(): string {
  const visible = [
    ...ADE_BOT_TOOL_DEFINITIONS,
    ...ADE_MCP_TOOL_DEFINITIONS.filter((tool) => ADE_BOT_VISIBLE_TASK_TOOLS.includes(tool.name))
  ]
  return visible.map((tool) => `- ${tool.name}：${tool.description}`).join('\n')
}

/**
 * 动作模式的管家说明（spec 管家动作化 §6.3），四部分：身份和介绍；平台规则四条
 * （与信封模式同一组文字）；工具清单；回复要求。没有「只返回 JSON」。
 * excerptText 是第一回合的最近对话摘录（renderRecentAsText）；之后为空，不带
 * 项目事实和项目记忆——项目内容由 ade_project_read 现读。
 */
export function buildActionPrompt(
  excerptText: string,
  botName: string,
  instructions: string,
  text: string
): string {
  const workingStyle = instructions.trim()
  const excerpt = excerptText.trim()
  return [
    `【你的身份】你是「${botName}」，这个项目的项目经理：CEO 在对话里交办目标和问题，你判断要做什么，需要时用下面的工具提出动作，由宿主校验后执行。`,
    workingStyle
      ? `\n【项目经理的工作方式】（CEO 自定义；与平台规则冲突时以平台规则为准）\n${workingStyle}`
      : '',
    PLATFORM_RULES_TEXT,
    // 规则 1 说的是「下方上下文」：这个会话不带项目上下文，下面也没有这一节。
    // 写明数字从哪里来，免得模型找不到那一节就不给数字。信封模式的文字不动。
    '\n这个会话不随消息附带项目上下文：规则 1 里的数字指工具返回的内容，用 ade_project_read 读取。',
    `\n【可用工具（动作由宿主校验并执行，你只提出；被拒时会说明原因，改过再调）】\n${visibleBotToolListText()}`,
    excerpt ? `\n【对话摘录（只读）】\n${excerpt}` : '',
    `\n【CEO 这条消息】${text}`,
    `\n【回复要求】用中文回复 CEO，先说结论再说细节，不超过 500 字。需要做事时直接调用对应的工具，不要只用文字描述你将要做什么；项目事实、项目记忆和待办用 ade_project_read 读取，数字只用工具给出的。${MEMBER_CLAIM_RULE_TEXT}`
  ]
    .filter((section) => section !== '')
    .join('\n')
}

export interface InterpretConversationOptions {
  dataDir?: string
  cliRunnerOverride?: typeof runStructuredCli
  timeoutMs?: number
  /** 常驻会话服务；有会话驱动的运行时改走会话回合（bot/turn.ts），其余照旧一次性调用 */
  sessions?: BotTurnSessionPort
  /** 修复调用之前调一次（spec 5.3：界面上显示「正在让 Agent 修正格式」；渲染层接线由负责人做） */
  onRepairStart?: () => void
  /** 通过前置检查、即将调用 runStructuredCli 或 sessions.send 时触发（UCR-FIX-01） */
  beforeModelDispatch?: () => void
  /** 确认 CLI 子进程未启动且此前未触达模型时触发 */
  onModelNotStarted?: () => void
}

/**
 * 仅识别能确定「未触达模型」的失败（未安装 / spawn ENOENT / 明确的模型调用前拒绝），
 * 其他超时、非零退出、输出不合规等一律不在此列，避免伪造未派发安全。
 */
export function isCliProcessNotStartedError(error: unknown): boolean {
  if (cliFailureWasNotCharged(error)) return true
  if (error === null || typeof error !== 'object') return false
  const { code, syscall } = error as { code?: unknown; syscall?: unknown }
  return (
    (code === 'ENOENT' || code === 'EACCES') &&
    typeof syscall === 'string' &&
    syscall.includes('spawn')
  )
}

type ParsedConversation = z.infer<typeof ConversationCliSchema>

/** 从模型的原始输出拼出 InterpretResult；goalText 缺失时退回 CEO 原话 */
function buildInterpretation(
  parsed: ParsedConversation,
  text: string,
  modelUsed: string | null
): InterpretResult {
  return {
    intent: parsed.intent,
    // 只有 chat 使用模型写的 reply；status_question 仍出确定性报告
    reply: parsed.intent === 'chat' ? clampReply(parsed.reply ?? null) : null,
    // goal 用整理后的目标描述，没有就退回 CEO 原话
    goalText:
      parsed.intent === 'goal' ? (parsed.goalText?.trim() || text.trim()) : null,
    control: parsed.intent === 'control' ? (parsed.control ?? null) : null,
    modelUsed
  }
}

/**
 * assertUsableInterpretation 的两条失败定位到缺失的字段（spec 5.3：要暂停却没说哪个、
 * 要闲聊却没有回复，也算「程序读不了」，纳入同一次格式修复）。
 */
function interpretationIssue(err: unknown): RepairIssue | null {
  const message = err instanceof Error ? err.message : String(err)
  if (message.includes('没有说明是暂停还是继续')) return { path: 'control', message }
  if (message.includes('没有返回回复内容')) return { path: 'reply', message }
  return null
}

function interpretationRepairIssues(err: unknown): RepairIssue[] {
  const assertIssue = interpretationIssue(err)
  return assertIssue
    ? [...collectRepairIssues(err), assertIssue]
    : collectRepairIssues(err)
}

function isRepairableInterpretationError(err: unknown): boolean {
  return isFormatRepairableError(err) || interpretationIssue(err) !== null
}

/** 把可用性失败定位到的字段挂到错误上（runBotTurn 的 checkUsable 分支读 repairPath）；不可扩展的错误原样返回 */
function withRepairPath(err: unknown, path: string | undefined): unknown {
  if (!path || err === null || typeof err !== 'object') return err
  try {
    Object.defineProperty(err, 'repairPath', {
      value: path,
      enumerable: true,
      configurable: true,
      writable: true
    })
  } catch {
    // 不可扩展的错误对象保持原样
  }
  return err
}

/** 修复过一次仍不合格的收尾：格式错误带两轮 issues，可用性错误原样带修复痕迹 */
function finalInterpretationFailure(
  err: unknown,
  earlierIssues: RepairIssue[],
  rawOutput: string
): Error {
  if (isFormatRepairableError(err)) {
    return new StructuredFormatError({
      latestIssues: collectRepairIssues(err),
      earlierIssues,
      rawOutput
    })
  }
  return attachRepairTrail(
    err instanceof Error ? err : new Error(String(err)),
    rawOutput,
    [...earlierIssues, ...interpretationRepairIssues(err)]
  )
}

/** 用主 Agent 做一次结构化对话理解；没有给出可用结果时抛出，由调用方如实告诉 CEO */
export async function interpretWithRuntime(
  store: AdeStore,
  projectId: string,
  binding: RuntimeBinding,
  text: string,
  options?: InterpretConversationOptions
): Promise<InterpretResult> {
  if (!isBrainCliRuntime(binding.runtimeId)) {
    throw new Error(`运行时 ${binding.runtimeId} 不是外部推理 CLI，无需模型理解`)
  }
  const runtimeId = binding.runtimeId

  const effectiveDataDir = options?.dataDir ?? store.dataDir ?? join(tmpdir(), 'tk-money-bot')
  const callId = `bot_conv_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  const workDir = join(effectiveDataDir, 'runs', callId)
  const logPath = join(workDir, 'run.log')
  const cliRunner = options?.cliRunnerOverride ?? runStructuredCli
  const timeoutMs = options?.timeoutMs ?? CONVERSATION_TIMEOUT_MS
  let modelReached = false

  // 一次性调用照旧每回合带最近 20 条（spec 5.1：只有常驻会话改成第一回合带摘录）
  const buildOneShotPrompt = (): string => {
    const ctx = buildConversationContext(store, projectId, {
      turnAudience: currentTurnAudience(projectId) ?? 'team'
    })
    return buildConversationPrompt(
      renderContextAsText(ctx),
      ctx.profile.name,
      ctx.profile.instructions,
      text
    )
  }

  // 一次性路径的一次调用：提取、校验并断言可用性；三条失败都在可修复范围里（spec 5.3）
  const interpretOnce = async (
    promptForCall: string,
    callWorkDir: string,
    callLogPath: string
  ): Promise<{ result: InterpretResult; raw: StructuredCliResult<ParsedConversation> }> => {
    options?.beforeModelDispatch?.()
    let res: StructuredCliResult<ParsedConversation>
    try {
      res = await cliRunner({
        runtimeId,
        prompt: promptForCall,
        jsonSchema: CONVERSATION_JSON_SCHEMA,
        zodSchema: ConversationCliSchema,
        workDir: callWorkDir,
        modelOverride: binding.modelOverride,
        logPath: callLogPath,
        timeoutMs
      })
    } catch (err) {
      const notStarted = isCliProcessNotStartedError(err)
      if (!notStarted) modelReached = true
      if (notStarted && !modelReached) options?.onModelNotStarted?.()
      throw err
    }
    modelReached = true
    const result = buildInterpretation(res.data, text, res.modelUsed ?? binding.modelOverride ?? null)
    try {
      assertUsableInterpretation(result)
    } catch (err) {
      // 留痕（不标已修复）：原始输出与字段级问题挂上错误，供修复提示引用
      throw attachRepairTrail(
        err instanceof Error ? err : new Error(String(err)),
        res.rawOutput,
        interpretationRepairIssues(err),
        { repairedOnce: false }
      )
    }
    return { result, raw: res }
  }

  // 一次性路径按 spec 5.5 记一行：提取是否成功、不合格的字段路径、有没有修复、结果
  const logOneShotTurn = (
    extracted: boolean,
    issuePaths: string[],
    repaired: boolean,
    outcome: 'ok' | 'failed'
  ): void => {
    appendStructuredTurnLogLine(
      logPath,
      structuredTurnLogLine({ phase: 'interpret', extracted, issuePaths, repaired, result: outcome })
    )
  }

  // 有常驻驱动 + 拿到了会话服务 + 没有注入一次性调用时，改走会话服务的一个回合（设计 §4.5）；
  // 其余情况照旧 runStructuredCli，现有测试和没有会话驱动的运行时行为不变。
  // 两条路径都打开 spec 5.3 的一次格式修复：会话回合在同一条会话里改，一次性调用另起 repair 目录。
  // 对话回合经 runBotActionTurn 选模式（spec 管家动作化 §4）：会话挂上了宿主工具走动作回合，
  // 没挂上在它内部退回信封回合（同一份 buildPrompt）。
  let result: InterpretResult
  if (
    options?.sessions != null &&
    !options.cliRunnerOverride &&
    isSessionDriverRuntime(binding.runtimeId)
  ) {
    const baseSessions = options.sessions
    const sessionPort: BotTurnSessionPort =
      options.beforeModelDispatch || options.onModelNotStarted
        ? new Proxy(baseSessions, {
            get(target, prop) {
              if (prop !== 'send') {
                const value = Reflect.get(target, prop, target)
                return typeof value === 'function' ? value.bind(target) : value
              }
              return (...args: Parameters<BotTurnSessionPort['send']>) =>
                (async () => {
                  options.beforeModelDispatch?.()
                  try {
                    const res = await Reflect.apply(target.send, target, args) as Awaited<
                      ReturnType<BotTurnSessionPort['send']>
                    >
                    modelReached = true
                    return res
                  } catch (err) {
                    const notStarted = isCliProcessNotStartedError(err)
                    if (!notStarted) modelReached = true
                    if (notStarted && !modelReached) options.onModelNotStarted?.()
                    throw err
                  }
                })()
            }
          })
        : baseSessions
    const turnResult = await runBotActionTurn({
      store,
      sessions: sessionPort,
      projectId,
      binding,
      turnAudience: currentTurnAudience(projectId) ?? 'team',
      // 先开会话、判出是不是第一回合，再按 5.1 装配：第一回合带摘录和项目记忆，
      // 之后的回合不带最近对话（原生会话里已有）
      buildPrompt: (isFirstTurn) => {
        const ctx = buildConversationContext(store, projectId, {
          recent: isFirstTurn ? 'excerpt' : 'none',
          turnAudience: currentTurnAudience(projectId) ?? 'team'
        })
        return buildConversationPrompt(
          renderContextAsText(ctx),
          ctx.profile.name,
          ctx.profile.instructions,
          text
        )
      },
      // 动作模式（spec 管家动作化 §6.3）：只有第一回合带摘录，不带项目事实和项目记忆，
      // 项目内容由 ade_project_read 现读
      action: {
        buildPrompt: (isFirstTurn) => {
          const ctx = buildConversationContext(store, projectId, {
            recent: isFirstTurn ? 'excerpt' : 'none',
            turnAudience: currentTurnAudience(projectId) ?? 'team',
            // 动作回合只在挂上了宿主工具时才走（runBotActionTurn 每回合判）：这条车道上
            // 模型有的是 ade_context_search 这类工具、没有 reads，简报末行指检索工具
            openingBriefToolChannel: true
          })
          return buildActionPrompt(
            renderRecentAsText(ctx),
            ctx.profile.name,
            ctx.profile.instructions,
            text
          )
        }
      },
      jsonSchema: CONVERSATION_JSON_SCHEMA,
      zodSchema: ConversationCliSchema,
      timeoutMs,
      phase: 'interpret',
      repair: true,
      // 要暂停没说是哪个、要闲聊没有回复，也算「程序读不了」，让会话回合纳入修复
      checkUsable: (parsed) => {
        try {
          assertUsableInterpretation(buildInterpretation(parsed, text, null))
        } catch (err) {
          // 把失败定位到字段（reply / control）：修复提示和日志里点得出名字
          throw withRepairPath(err, interpretationIssue(err)?.path)
        }
      },
      ...(options.onRepairStart ? { onRepairStart: options.onRepairStart } : {})
    })
    if ('kind' in turnResult) {
      // 动作模式（spec 管家动作化 §6.2）：模型只回了自然语言，照闲聊意图交给
      // handleInterpreted 的闲聊分支；有成功的工具调用时把次数带给可用性判断
      result = {
        intent: 'chat',
        reply: clampReply(turnResult.text),
        goalText: null,
        control: null,
        modelUsed: turnResult.modelUsed ?? binding.modelOverride ?? null,
        ...(turnResult.toolCalls > 0 ? { toolCallCount: turnResult.toolCalls } : {})
      }
    } else {
      result = buildInterpretation(
        turnResult.data,
        text,
        turnResult.modelUsed ?? binding.modelOverride ?? null
      )
      if (turnResult.repair) {
        result.repair = turnResult.repair
      }
    }
  } else {
    const prompt = buildOneShotPrompt()
    try {
      const outcome = await interpretOnce(prompt, workDir, logPath)
      logOneShotTurn(true, [], false, 'ok')
      result = outcome.result
    } catch (err) {
      if (!isRepairableInterpretationError(err)) {
        throw err
      }
      // spec 5.3：带着不合格项和原输出再调一次，只改一次；工作目录 join(workDir, 'repair')，
      // 日志另起一个文件，超时与第一次相同
      options?.onRepairStart?.()
      const issues = interpretationRepairIssues(err)
      const repairDir = join(workDir, 'repair')
      const repairPrompt = buildRepairPrompt(prompt, issues, errorRawOutput(err) ?? '')
      try {
        const outcome = await interpretOnce(repairPrompt, repairDir, join(repairDir, 'run.log'))
        logOneShotTurn(false, issues.map((issue) => issue.path), true, 'ok')
        result = { ...outcome.result, repair: { attempts: 2, issues } }
      } catch (err2) {
        logOneShotTurn(
          false,
          [...issues, ...interpretationRepairIssues(err2)].map((issue) => issue.path),
          true,
          'failed'
        )
        if (!isRepairableInterpretationError(err2)) {
          throw err2
        }
        throw finalInterpretationFailure(err2, issues, errorRawOutput(err2) ?? '')
      }
    }
  }

  // 会话与一次性路径在校验通过后都已断言过；这里兜底防未来改动把空回复发给 CEO
  assertUsableInterpretation(result)
  return result
}

/**
 * 意图和内容对不上（要暂停或继续却没说是哪个、要闲聊却没有回复）等于这次没给出结果。
 * 默认实现和运行时入口都会调用：换成别的理解函数时，也不会把空回复发给 CEO。
 * 动作模式（spec 管家动作化 §6.2）例外：闲聊没有回复文字、但本回合有成功的工具调用
 * （toolCallCount > 0，宿主记账为准）时算正常结束——工具已经把该给 CEO 的贴进对话了。
 * 信封模式从不设置 toolCallCount，行为不变。
 */
export function assertUsableInterpretation(interpreted: InterpretResult): void {
  if (interpreted.intent === 'control' && !interpreted.control) {
    throw new Error('没有说明是暂停还是继续')
  }
  if (interpreted.intent === 'chat' && !interpreted.reply?.trim()) {
    if ((interpreted.toolCallCount ?? 0) <= 0) {
      throw new Error('没有返回回复内容')
    }
  }
}

export interface ConversationInterpreterInput {
  store: AdeStore
  projectId: string
  text: string
  binding: RuntimeBinding
  /** 常驻会话服务；默认实现原样交给 interpretWithRuntime（见 InterpretConversationOptions） */
  sessions?: BotTurnSessionPort
  /** 默认实现在真实模型调用点触发；自定义实现若不调用则由 runtime 在调用前兜底触发 */
  beforeModelDispatch?: () => void
  onModelNotStarted?: () => void
}

/** createBotRuntime 可注入的理解函数类型；默认实现走真实 CLI */
export type ConversationInterpreter = (
  input: ConversationInterpreterInput
) => Promise<InterpretResult>

export function createDefaultConversationInterpreter(
  options?: InterpretConversationOptions
): ConversationInterpreter {
  return async ({ store, projectId, text, binding, sessions, beforeModelDispatch, onModelNotStarted }) =>
    interpretWithRuntime(store, projectId, binding, text, {
      ...options,
      sessions,
      beforeModelDispatch,
      onModelNotStarted
    })
}
