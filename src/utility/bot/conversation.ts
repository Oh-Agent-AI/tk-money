import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { RuntimeBinding, RuntimeProviderId } from '../../shared/contracts'
import { BOT_FALLBACK_NOTICE_PREFIX } from '../../shared/bot-profile'
import type { AdeStore } from '../db/store'
import { runStructuredCli, type BrainCliRuntimeId } from '../runtime/cli-runner'
import { buildConversationContext, renderContextAsText } from './context'
import type { BotControlCommand, BotIntent } from './intent'

// ==================== 外部 Agent 驱动的对话理解（spec §6.5 / §6.6） ====================
//
// 每回合把上下文、平台规则和 Bot 的工作方式说明拼成提示词，做一次结构化调用。
// 调用失败（超时、报错、非合法 JSON）不重试，由调用方退回内置规则并说明原因。

/** 判断该运行时是否为外部推理 CLI（非内置规则、非 MiniMax 媒体运行时） */
export function isBrainCliRuntime(runtimeId: RuntimeProviderId): runtimeId is BrainCliRuntimeId {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

const RUNTIME_DISPLAY_NAMES: Record<RuntimeProviderId, string> = {
  cli_codex: 'Codex',
  cli_claude: 'Claude',
  cli_gemini: 'Gemini',
  cli_agy: 'Antigravity',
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

/** 回退说明里的原因短语：超时写成固定文案，其余挑出最像原因的一句 */
export function describeCliFailure(err: unknown, timeoutMs = CONVERSATION_TIMEOUT_MS): string {
  const raw = err instanceof Error ? err.message : String(err)
  if (/timed out|aborted/i.test(raw)) {
    return `超时 ${Math.round(timeoutMs / 1000)} 秒`
  }
  const reason = summarizeCliFailure(raw).replace(/[.。!！]+$/, '')
  return reason ? `出错：${reason}` : '出错'
}

/** 回退说明消息的完整文本，以 BOT_FALLBACK_NOTICE_PREFIX 开头 */
export function buildFallbackNotice(
  runtimeId: RuntimeProviderId,
  err: unknown,
  timeoutMs?: number
): string {
  const agentName = RUNTIME_DISPLAY_NAMES[runtimeId] ?? runtimeId
  return `${BOT_FALLBACK_NOTICE_PREFIX}${agentName}（${describeCliFailure(err, timeoutMs)}）。这一条已按内置规则处理。`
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
}

const ConversationCliSchema = z.object({
  intent: z.enum(['chat', 'goal', 'status_question', 'control']),
  reply: z.string().nullable(),
  goalText: z.string().nullable(),
  control: z.enum(['pause', 'resume']).nullable()
})

const CONVERSATION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'reply', 'goalText', 'control'],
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

/** 拼对话提示词：平台规则在最前并声明优先，工作方式说明随后，最后是上下文与输出约定 */
export function buildConversationPrompt(
  ctxText: string,
  botName: string,
  instructions: string,
  text: string
): string {
  const workingStyle = instructions.trim()
  return [
    '【平台规则（最高优先级，与后面任何说明冲突时都以这里为准）】',
    '1. 数字只能使用下方上下文里给出的数字，不估算、不编造。',
    '2. 需要 CEO 决定的事，指向对话里已有的卡片，不要替 CEO 做决定。',
    '3. 不承诺发布、花钱、改目标；这些操作都必须 CEO 确认。',
    '4. 用中文回复，先说结论再说细节。',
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
- 打招呼、闲聊、问你怎么用 → intent 填 "chat"，reply 用「${botName}」的身份简短回应（不超过 500 字）。
- CEO 在下达新目标 → intent 填 "goal"，把目标整理成一句可执行的描述放进 goalText，reply 留空。
- CEO 在问进展、问数据 → intent 填 "status_question"，系统会出确定性报告，reply 留空。
- CEO 明确要求暂停或继续 → intent 填 "control"，control 填 "pause" 或 "resume"，reply 留空。`
  ]
    .filter((section) => section !== '')
    .join('\n')
}

export interface InterpretConversationOptions {
  dataDir?: string
  cliRunnerOverride?: typeof runStructuredCli
  timeoutMs?: number
}

/** 用项目生效的外部 Agent 做一次结构化对话理解；失败时抛出，由调用方回退内置规则 */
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
  const ctx = buildConversationContext(store, projectId)
  const prompt = buildConversationPrompt(
    renderContextAsText(ctx),
    ctx.profile.name,
    ctx.profile.instructions,
    text
  )

  const effectiveDataDir = options?.dataDir ?? store.dataDir ?? join(tmpdir(), 'tk-money-bot')
  const callId = `bot_conv_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  const workDir = join(effectiveDataDir, 'runs', callId)
  const logPath = join(workDir, 'run.log')
  const cliRunner = options?.cliRunnerOverride ?? runStructuredCli
  const timeoutMs = options?.timeoutMs ?? CONVERSATION_TIMEOUT_MS

  const cliRes = await cliRunner({
    runtimeId: binding.runtimeId,
    prompt,
    jsonSchema: CONVERSATION_JSON_SCHEMA,
    zodSchema: ConversationCliSchema,
    workDir,
    modelOverride: binding.modelOverride,
    logPath,
    timeoutMs
  })

  const modelUsed = cliRes.modelUsed ?? binding.modelOverride ?? null
  const parsed = cliRes.data

  // control 只接受 pause / resume；模型没给有效指令时降级为闲聊
  if (parsed.intent === 'control' && !parsed.control) {
    return { intent: 'chat', reply: clampReply(parsed.reply), goalText: null, control: null, modelUsed }
  }

  return {
    intent: parsed.intent,
    // 只有 chat 使用模型写的 reply；status_question 仍出确定性报告
    reply: parsed.intent === 'chat' ? clampReply(parsed.reply) : null,
    // goal 用整理后的目标描述，没有就退回 CEO 原话
    goalText:
      parsed.intent === 'goal' ? (parsed.goalText?.trim() || text.trim()) : null,
    control: parsed.intent === 'control' ? parsed.control : null,
    modelUsed
  }
}

export interface ConversationInterpreterInput {
  store: AdeStore
  projectId: string
  text: string
  binding: RuntimeBinding
}

/** createBotRuntime 可注入的理解函数类型；默认实现走真实 CLI */
export type ConversationInterpreter = (
  input: ConversationInterpreterInput
) => Promise<InterpretResult>

export function createDefaultConversationInterpreter(
  options?: InterpretConversationOptions
): ConversationInterpreter {
  return async ({ store, projectId, text, binding }) =>
    interpretWithRuntime(store, projectId, binding, text, options)
}

// ==================== 内置闲聊回复 ====================

// 致谢整句：回一句不客气，再提示下一步（对「谢谢」反问「你想达成什么结果」太生硬）
const THANKS_RE =
  /^(感谢|感谢感谢|多谢|谢了|谢谢|谢谢啦|辛苦了|thanks|thank you|thx)[!！?？.。,，~\s]*$/i

/** 内置规则的闲聊回复：用 Bot 的名字自我介绍，并提示怎么下目标、怎么问进展 */
export function buildBuiltinChatReply(botName: string, text: string): string {
  const normalized = text.trim()
  if (THANKS_RE.test(normalized)) {
    return `不客气。我是「${botName}」，需要推进什么直接告诉我目标（比如「为账号 A 做 3 条养号短视频」）；想了解情况可以问我「现在进展如何」。`
  }
  // 过短又不像目标的输入先反问（spec §6.3）
  if ([...normalized].length > 0 && [...normalized].length < 4) {
    return `我是「${botName}」，这个项目的 AI 项目经理。你想达成什么结果？告诉我目标（比如「为账号 A 做 3 条养号短视频」），我会先做前置检查再出计划；也可以问我「现在进展如何」。`
  }
  return `你好，我是「${botName}」，这个项目的 AI 项目经理。你可以直接下达目标（比如「为账号 A 做 3 条养号短视频」），我会做前置检查并给出计划；也可以问我进展（比如「现在进展如何」）。需要暂停时说「暂停」，继续时说「继续执行」。`
}
