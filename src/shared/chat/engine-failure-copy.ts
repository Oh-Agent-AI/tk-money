import {
  ENGINE_FAILURE_KINDS,
  type EngineFailureKind,
  type EngineFailureSummary
} from '../engine-failure'
import type { ChatFailurePresentation } from './contracts'
import type { ChatCopy, ChatCopyId } from './copy'

const FAILURE_DETAIL_MAX_CHARS = 800

/**
 * 诊断详情脱敏：API Key、Bearer、Cookie、常见 token/secret/password 赋值与 auth.json 令牌字段
 * 在离开 utility / IPC 前替换为 [redacted]。不翻译、不改写其它原始诊断内容。
 */
export function redactFailureDetail(raw: string, maxChars = FAILURE_DETAIL_MAX_CHARS): string {
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/(authorization\s*:\s*)bearer\s+[A-Za-z0-9._~+/=-]+/gi, '$1Bearer [redacted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(
      /((?:api[_-]?key|apiKey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password)\s*["']?\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)/gi,
      '$1[redacted]'
    )
    .trim()
  const chars = Array.from(cleaned)
  const limit = Math.max(1, Math.floor(maxChars))
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : cleaned
}

function isEngineFailureKind(value: unknown): value is EngineFailureKind {
  return typeof value === 'string' && (ENGINE_FAILURE_KINDS as readonly string[]).includes(value)
}

/**
 * 将结构化 EngineFailureKind 投影为语言中立的失败展示。
 * 文案只含 ChatCopy id 与可核对参数；原文只进已脱敏的 detail。
 */
export function presentEngineFailure(
  failure: Pick<EngineFailureSummary, 'kind' | 'message'> &
    Partial<Pick<EngineFailureSummary, 'code' | 'retryable' | 'retryAfterMs' | 'runtime'>>
): ChatFailurePresentation {
  const kind: EngineFailureKind = isEngineFailureKind(failure.kind) ? failure.kind : 'unknown'
  const title: ChatCopy = { id: `chat.failure.${kind}.title` as ChatCopyId }
  const summary: ChatCopy =
    kind === 'rate_limited' &&
    typeof failure.retryAfterMs === 'number' &&
    Number.isFinite(failure.retryAfterMs) &&
    failure.retryAfterMs > 0
      ? {
          id: 'chat.failure.rate_limited.summaryRetryAfter',
          values: { seconds: Math.max(1, Math.ceil(failure.retryAfterMs / 1000)) }
        }
      : { id: `chat.failure.${kind}.summary` as ChatCopyId }
  const nextAction: ChatCopy = { id: `chat.failure.${kind}.nextAction` as ChatCopyId }

  const messagePart = typeof failure.message === 'string' ? redactFailureDetail(failure.message) : ''
  const codePart =
    typeof failure.code === 'string' && failure.code.trim()
      ? redactFailureDetail(failure.code, 120)
      : ''
  const runtimePart =
    typeof failure.runtime === 'string' && failure.runtime.trim()
      ? redactFailureDetail(failure.runtime, 120)
      : ''
  const detailLines: string[] = []
  if (messagePart) detailLines.push(messagePart)
  const metaParts = [
    runtimePart ? `runtime=${runtimePart}` : null,
    codePart ? `code=${codePart}` : null,
    `retryable=${failure.retryable === true ? 'true' : 'false'}`
  ].filter((item): item is string => item !== null)
  detailLines.push(metaParts.join(' '))
  const detail = detailLines.join('\n')

  return {
    failureKind: kind,
    title,
    summary,
    nextAction,
    detail: detail || null
  }
}
