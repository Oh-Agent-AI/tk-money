import { attachEngineFailure } from '../../shared/engine-failure'

export const CODEX_QUOTA_EXCEEDED_HINT =
  'Codex 账号额度已用完。请在 ChatGPT 用量设置中查看恢复时间，额度恢复后重试原请求。'

const CODEX_USAGE_LIMIT_PATTERN = /You['’]ve hit your usage limit\b/i

export function isCodexQuotaExceededMessage(message: string): boolean {
  return (
    typeof message === 'string' &&
    (CODEX_USAGE_LIMIT_PATTERN.test(message) || message.includes(CODEX_QUOTA_EXCEEDED_HINT))
  )
}

export function codexQuotaExceededError(
  rawMessage?: string,
  options?: { runtime?: string | null; source?: string }
): Error {
  const raw = rawMessage?.trim()
  const error =
    !raw || raw === CODEX_QUOTA_EXCEEDED_HINT
      ? new Error(CODEX_QUOTA_EXCEEDED_HINT)
      : new Error(`${CODEX_QUOTA_EXCEEDED_HINT}\n原始错误：${raw}`)
  return attachEngineFailure(error, {
    runtime: options?.runtime === undefined ? 'cli_codex' : options.runtime,
    kind: 'quota_exhausted',
    code: 'insufficient_quota',
    retryable: false,
    retryAfterMs: null,
    message: error.message,
    raw: raw || CODEX_QUOTA_EXCEEDED_HINT,
    source: options?.source ?? 'codex_errors'
  })
}
