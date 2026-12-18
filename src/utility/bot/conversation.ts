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
  type BrainCliRuntimeId
} from '../runtime/cli-runner'
import { buildConversationContext, renderContextAsText } from './context'
import { runBotTurn, type BotTurnSessionPort } from './turn'

// ==================== 主 Agent 驱动的对话理解（spec §6.1 / §6.5 / §6.6） ====================
//
// Bot 的消息只由主 Agent 理解：每回合把上下文、平台规则和 Bot 的工作方式说明拼成提示词，
// 做一次结构化调用。调用失败（超时、报错、非合法输出）由调用方如实告诉 CEO，
// 不改用别的方式处理这一条，也不重试。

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
  cli_dsh: 'DSH',
  cli_mcode: 'MiniMax Code',
  cli_zcode: 'ZCode',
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

/** 失败原因短语：超时、未安装、格式不对写成固定文案，其余挑出最像原因的一句 */
export function describeCliFailure(err: unknown, timeoutMs = CONVERSATION_TIMEOUT_MS): string {
  // zod 的报错是一大段 JSON，给 CEO 看不如一句人话
  if (err instanceof z.ZodError) {
    return '返回的内容不符合约定格式'
  }
  const raw = err instanceof Error ? err.message : String(err)
  if (/timed out|aborted/i.test(raw)) {
    return `超时 ${Math.round(timeoutMs / 1000)} 秒`
  }
  if (/is not installed or could not be resolved/i.test(raw)) {
    return '本机找不到这个 Agent，可能没有安装'
  }
  const reason = summarizeCliFailure(raw).replace(/[.。!！]+$/, '')
  return reason ? `出错：${reason}` : '出错'
}

/** 没有可用的主 Agent 时 Bot 的唯一回复：说清缺什么、去哪里选 */
export function buildNoAgentMessage(botName: string): string {
  return `「${botName}」还没有接入 Agent，没法理解你的消息。请在对话上方的 Agent 选择器里选一个已安装的 Agent。`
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
  return `计划制定失败：${describeCliFailure(err, DEFAULT_TIMEOUT_MS)}。可以再发一次目标，或在上方换一个 Agent。`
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

// 三个可空字段用 nullish（键可以缺失，缺失等同 null）：真实模型会省略「本轮用不上」的字段，
// 实测（2026-12-18，DSH 账号路由）第一条闲聊只回 {intent, reply}，不给 goalText / control；
// nullable 只容许值为 null，键缺失仍是 Required，会把合规回复错杀成「不符合约定格式」。
const ConversationCliSchema = z.object({
  intent: z.enum(['chat', 'goal', 'status_question', 'control']),
  reply: z.string().nullish(),
  goalText: z.string().nullish(),
  control: z.enum(['pause', 'resume']).nullish()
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
- 项目事实以本回合的上下文为准，之前回合里出现过的数字可能已经变了。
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
  /** 常驻会话服务；有会话驱动的运行时改走会话回合（bot/turn.ts），其余照旧一次性调用 */
  sessions?: BotTurnSessionPort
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

  const effectiveDataDir = options?.dataDir ?? store.dataDir ?? join(tmpdir(), 'tk-money-bot')
  const callId = `bot_conv_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  const workDir = join(effectiveDataDir, 'runs', callId)
  const logPath = join(workDir, 'run.log')
  const cliRunner = options?.cliRunnerOverride ?? runStructuredCli
  const timeoutMs = options?.timeoutMs ?? CONVERSATION_TIMEOUT_MS

  // 一次性调用照旧每回合带最近 20 条（spec 5.1：只有常驻会话改成第一回合带摘录）
  const buildOneShotPrompt = (): string => {
    const ctx = buildConversationContext(store, projectId)
    return buildConversationPrompt(
      renderContextAsText(ctx),
      ctx.profile.name,
      ctx.profile.instructions,
      text
    )
  }

  // 有常驻驱动 + 拿到了会话服务 + 没有注入一次性调用时，改走会话服务的一个回合（设计 §4.5）；
  // 其余情况照旧 runStructuredCli，现有测试和没有会话驱动的运行时行为不变
  const cliRes =
    options?.sessions != null &&
    !options.cliRunnerOverride &&
    isSessionDriverRuntime(binding.runtimeId)
      ? await runBotTurn({
          store,
          sessions: options.sessions,
          projectId,
          binding,
          // 先开会话、判出是不是第一回合，再按 5.1 装配：第一回合带摘录和项目记忆，
          // 之后的回合不带最近对话（原生会话里已有）
          buildPrompt: (isFirstTurn) => {
            const ctx = buildConversationContext(store, projectId, {
              recent: isFirstTurn ? 'excerpt' : 'none'
            })
            return buildConversationPrompt(
              renderContextAsText(ctx),
              ctx.profile.name,
              ctx.profile.instructions,
              text
            )
          },
          jsonSchema: CONVERSATION_JSON_SCHEMA,
          zodSchema: ConversationCliSchema,
          timeoutMs,
          phase: 'interpret'
        })
      : await cliRunner({
          runtimeId: binding.runtimeId,
          prompt: buildOneShotPrompt(),
          jsonSchema: CONVERSATION_JSON_SCHEMA,
          zodSchema: ConversationCliSchema,
          workDir,
          modelOverride: binding.modelOverride,
          logPath,
          timeoutMs
        })

  const modelUsed = cliRes.modelUsed ?? binding.modelOverride ?? null
  const parsed = cliRes.data

  const result: InterpretResult = {
    intent: parsed.intent,
    // 只有 chat 使用模型写的 reply；status_question 仍出确定性报告
    reply: parsed.intent === 'chat' ? clampReply(parsed.reply ?? null) : null,
    // goal 用整理后的目标描述，没有就退回 CEO 原话
    goalText:
      parsed.intent === 'goal' ? (parsed.goalText?.trim() || text.trim()) : null,
    control: parsed.intent === 'control' ? (parsed.control ?? null) : null,
    modelUsed
  }
  assertUsableInterpretation(result)
  return result
}

/**
 * 意图和内容对不上（要暂停或继续却没说是哪个、要闲聊却没有回复）等于这次没给出结果。
 * 默认实现和运行时入口都会调用：换成别的理解函数时，也不会把空回复发给 CEO。
 */
export function assertUsableInterpretation(interpreted: InterpretResult): void {
  if (interpreted.intent === 'control' && !interpreted.control) {
    throw new Error('没有说明是暂停还是继续')
  }
  if (interpreted.intent === 'chat' && !interpreted.reply?.trim()) {
    throw new Error('没有返回回复内容')
  }
}

export interface ConversationInterpreterInput {
  store: AdeStore
  projectId: string
  text: string
  binding: RuntimeBinding
  /** 常驻会话服务；默认实现原样交给 interpretWithRuntime（见 InterpretConversationOptions） */
  sessions?: BotTurnSessionPort
}

/** createBotRuntime 可注入的理解函数类型；默认实现走真实 CLI */
export type ConversationInterpreter = (
  input: ConversationInterpreterInput
) => Promise<InterpretResult>

export function createDefaultConversationInterpreter(
  options?: InterpretConversationOptions
): ConversationInterpreter {
  return async ({ store, projectId, text, binding, sessions }) =>
    interpretWithRuntime(store, projectId, binding, text, { ...options, sessions })
}
