import type { RuntimeInfo } from '../../shared/contracts'

export const CODEX_AUTH_REQUIRED = 'Codex 登录凭据已失效。请在运行 TK-Money 的环境中执行 codex login，完成登录后在引擎设置中点击「实测一次」。'

export function codexLoginStatus(ok: boolean, text: string): RuntimeInfo['authStatus'] {
  if (/not logged in|login required|not authenticated|unauthorized/i.test(text)) return 'missing_auth'
  return ok && /logged in|authenticated/i.test(text) ? 'ready' : 'unknown'
}

/** 仅识别模型服务认证失败。独立 MCP、代理和工具的 401 不能证明 Codex 登录过期。 */
export function codexAuthFailed(stdout: string, stderr: string): boolean {
  if (/codex_models_manager[^\n]*401 Unauthorized[^\n]*could not parse your authentication token/i.test(stderr)) return true
  for (const line of stdout.split('\n')) {
    if (!line.includes('turn.failed')) continue
    try {
      const event = JSON.parse(line)
      if (event?.type === 'turn.failed' && typeof event.error?.message === 'string' &&
        /your access token could not be refreshed|could not parse your authentication token|refresh_token_reused/i.test(event.error.message)) return true
    } catch {
      // 非事件行不作登录依据。
    }
  }
  return false
}

export function needsCodexLogin(
  last: RuntimeInfo['lastRealRun'],
  live?: { status: string; at: string | null; detail: string | null }
): boolean {
  if (live?.at && (!last || Date.parse(live.at) > Date.parse(last.at))) {
    if (live.status === 'passed') return false
    if (live.status === 'failed' && live.detail === CODEX_AUTH_REQUIRED) return true
  }
  return last?.ok === false && last.error === CODEX_AUTH_REQUIRED
}
