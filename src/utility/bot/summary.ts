import { z } from 'zod'
import type { AgentSessionSendResult, RuntimeBinding } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { extractJsonValue } from '../runtime/cli-runner'
import { runtimeDisplayName } from './conversation'
import { appendBotMessage } from './messages'
import type { BotTurnSessionPort } from './turn'
import { currentTurnAudience } from './turn-audience'
import type { MessageAudience } from '../../shared/orchestrator-audience'

// ==================== 换会话前让 Agent 写摘要（spec 5.4） ====================
//
// 只在真的走到换会话线时调用，每段一次：先向旧会话发一次只做总结的请求，
// 结果存成 bot_messages 的一行（kind = 'summary'），然后才换会话。
// 任何失败（超时、报错、不是合法 JSON、内容为空）都不重试、不换方式：
// 照常换会话，写一行如实标注失败的记录，绝不挡住 CEO 的消息。

/** 只做总结的请求超时 30 秒，不放宽；换引擎的交接请求（manager-handoff）沿用同一个超时 */
export const SUMMARY_TIMEOUT_MS = 30_000
/** 摘要不超过 500 字（spec 5.4） */
const SUMMARY_MAX_CHARS = 500

const SummaryCliSchema = z.object({ summary: z.string() })

const SUMMARY_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary'],
  properties: {
    summary: { type: 'string' }
  }
}

const SUMMARY_REQUEST_TEXT = `请把到目前为止的这段对话整理成一份摘要，不超过 500 字，依次涵盖五项：
1. CEO 的要求和决定；
2. 已确定的目标和约束（预算、时间、账号、SKU）；
3. 进行中的事和下一步；
4. 还在等 CEO 回答的问题；
5. 你提过、被 CEO 否定的做法。
只返回一个 JSON 对象，不要输出任何其他内容：
{"summary": "……"}`

/** 摘要失败的原因短语：超时、格式不对写成固定文案，其余挑出最像原因的一句；换引擎交接的兜底来源行复用 */
export function summarizeFailureReason(err: unknown): string {
  if (err instanceof z.ZodError) {
    return '返回的内容不符合约定格式'
  }
  const raw = err instanceof Error ? err.message : String(err)
  if (/timed out|aborted/i.test(raw)) {
    return `超时 ${Math.round(SUMMARY_TIMEOUT_MS / 1000)} 秒`
  }
  // extractJsonValue 的报错说明输出不是约定的 JSON
  if (/JSON/i.test(raw)) {
    return '返回的内容不是约定的 JSON'
  }
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return '出错'
  const text = firstLine.replace(/\s+/g, ' ')
  return `出错：${text.length > 120 ? `${text.slice(0, 120)}…` : text}`
}

/** 超过 500 字截到 500 字以内（省略号也算在内），和回复的截法一致 */
function clampSummary(text: string): string {
  const chars = [...text]
  return chars.length > SUMMARY_MAX_CHARS
    ? `${chars.slice(0, SUMMARY_MAX_CHARS - 1).join('')}…`
    : text
}

export interface SummarizeBeforeRotateInput {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  /** 旧会话（即将被关闭的那条） */
  sessionId: string
  binding: RuntimeBinding
  /** 摘要受众等于本会话上限；缺省按宿主回合，再缺省 team。 */
  turnAudience?: MessageAudience
}

/**
 * 换会话前让旧会话自己的 Agent 把这段对话总结成一份摘要存库（spec 5.4）。
 * 设置里关了（botSummarize = false）就跳过。这个函数绝不抛出：
 * 摘要行本身写不进库时也只是不写，换会话照常进行。
 */
export async function summarizeBeforeRotate(input: SummarizeBeforeRotateInput): Promise<void> {
  const { store, sessions, projectId, sessionId, binding } = input
  const audience = input.turnAudience ?? currentTurnAudience(projectId) ?? 'team'
  try {
    if (!store.getAppSettings().botSummarize) {
      return
    }
  } catch {
    // 读不到设置按默认（开）继续，不挡换会话
  }

  let sendResult: AgentSessionSendResult | null = null
  let summary: string
  try {
    sendResult = await sessions.send(sessionId, SUMMARY_REQUEST_TEXT, {
      timeoutMs: SUMMARY_TIMEOUT_MS,
      outputSchema: SUMMARY_JSON_SCHEMA,
      phase: 'summarize'
    })
    const payload = extractJsonValue(sendResult.text)
    const parsed = SummaryCliSchema.parse(payload)
    const text = parsed.summary.trim()
    if (!text) {
      throw new Error('summary is empty')
    }
    summary = clampSummary(text)
  } catch (err) {
    try {
      appendBotMessage(store, {
        projectId,
        kind: 'summary',
        text: `这一段没有生成摘要（${summarizeFailureReason(err)}）`,
        generatedBy: null,
        audience
      })
    } catch {
      // 摘要行写不进库也不能挡换会话
    }
    return
  }

  try {
    appendBotMessage(store, {
      projectId,
      kind: 'summary',
      text: summary,
      generatedBy: runtimeDisplayName(
        binding.runtimeId,
        sendResult?.modelUsed ?? binding.modelOverride
      ),
      audience
    })
  } catch {
    // 摘要行写不进库也不能挡换会话
  }
}
