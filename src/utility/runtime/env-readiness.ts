/**
 * OPT-3B：按需外部凭据与环境就绪体检。
 *
 * 约束：
 * - 外部 CLI（如 op / aws）强制 3.5s spawn 超时 + SIGKILL，离线 CLI 绝不阻塞启动；
 * - 仅缓存在内存，绝不写 .env；
 * - 所有输出脱敏，绝不泄露凭据原文。
 */
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import type { EnvReadinessItem, EnvReadinessReport } from '../../shared/env-readiness'

export const DEFAULT_ENV_READINESS_TIMEOUT_MS = 3_500

export interface ExternalCliCheckSpec {
  id: string
  label: string
  command: string
  args: string[]
}

export interface ExternalCliCheckResult {
  ok: boolean
  timedOut: boolean
  notFound: boolean
  error: string | null
}

export type ExternalCliCheckRunner = (
  spec: ExternalCliCheckSpec,
  timeoutMs: number
) => ExternalCliCheckResult

export interface EnvCheckSpec {
  id: string
  label: string
  envVars: readonly string[]
}

export const DEFAULT_ENV_CHECKS: readonly EnvCheckSpec[] = [
  { id: 'env_openai', label: 'OpenAI API Key', envVars: ['OPENAI_API_KEY'] },
  { id: 'env_anthropic', label: 'Anthropic API Key', envVars: ['ANTHROPIC_API_KEY'] },
  { id: 'env_deepseek', label: 'DeepSeek API Key', envVars: ['DEEPSEEK_API_KEY'] },
  { id: 'env_gemini', label: 'Gemini API Key', envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] }
]

export const DEFAULT_EXTERNAL_CLI_CHECKS: readonly ExternalCliCheckSpec[] = [
  { id: 'cli_op', label: '1Password CLI (op)', command: 'op', args: ['--version'] },
  { id: 'cli_aws', label: 'AWS CLI (aws)', command: 'aws', args: ['--version'] }
]

const SECRET_VALUE_RE = /\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/g

let cachedReport: EnvReadinessReport | null = null

export function redactEnvReadinessDetail(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\r?\n+/g, ' ').slice(0, 200)
  if (!trimmed) return null
  return trimmed.replace(SECRET_VALUE_RE, '[REDACTED]')
}

export function defaultExternalCliRunner(
  spec: ExternalCliCheckSpec,
  timeoutMs: number
): ExternalCliCheckResult {
  const result = spawnSync(spec.command, spec.args, {
    shell: false,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code
  if (errCode === 'ENOENT') {
    return { ok: false, timedOut: false, notFound: true, error: `未安装 ${spec.command}` }
  }
  const timedOut =
    errCode === 'ETIMEDOUT' || result.signal === 'SIGKILL' || result.signal === 'SIGTERM'
  if (timedOut) {
    return { ok: false, timedOut: true, notFound: false, error: `超时 ${timeoutMs}ms` }
  }
  if (result.error) {
    return { ok: false, timedOut: false, notFound: false, error: result.error.message }
  }
  if (result.status === 0) {
    const version = (result.stdout || result.stderr || '').trim().split(/\r?\n/, 1)[0] ?? ''
    return { ok: true, timedOut: false, notFound: false, error: version || null }
  }
  const stderr = (result.stderr || result.stdout || '').trim()
  return {
    ok: false,
    timedOut: false,
    notFound: false,
    error: stderr || `退出码 ${String(result.status)}`
  }
}

export interface CheckEnvReadinessOptions {
  env?: NodeJS.ProcessEnv
  secretKeysPresent?: readonly string[]
  envChecks?: readonly EnvCheckSpec[]
  externalClis?: readonly ExternalCliCheckSpec[]
  runner?: ExternalCliCheckRunner
  timeoutMs?: number
  host?: string
  now?: () => Date
}

export function checkEnvReadiness(options: CheckEnvReadinessOptions = {}): EnvReadinessReport {
  const env = options.env ?? process.env
  const secretKeys = new Set((options.secretKeysPresent ?? []).map((k) => k.trim()).filter(Boolean))
  const envChecks = options.envChecks ?? DEFAULT_ENV_CHECKS
  const externalClis = options.externalClis ?? DEFAULT_EXTERNAL_CLI_CHECKS
  const runner = options.runner ?? defaultExternalCliRunner
  const rawTimeout = options.timeoutMs ?? DEFAULT_ENV_READINESS_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 10_000) : DEFAULT_ENV_READINESS_TIMEOUT_MS
  const checkedAt = (options.now ?? (() => new Date()))().toISOString()
  const host = options.host?.trim() || hostname()

  const items: EnvReadinessItem[] = []

  for (const spec of envChecks) {
    const matchedEnv = spec.envVars.find((name) => Boolean(env[name]?.trim()))
    const matchedSecret = spec.envVars.find((name) => secretKeys.has(name))
    if (matchedEnv) {
      items.push({
        id: spec.id,
        label: spec.label,
        source: 'env',
        status: 'ready',
        detail: `已从环境变量 ${matchedEnv} 检测到`,
        checkedAt
      })
    } else if (matchedSecret) {
      items.push({
        id: spec.id,
        label: spec.label,
        source: 'secret_store',
        status: 'ready',
        detail: `已在本地加密凭据库配置 ${matchedSecret}`,
        checkedAt
      })
    } else {
      items.push({
        id: spec.id,
        label: spec.label,
        source: 'env',
        status: 'missing',
        detail: `未配置 ${spec.envVars.join(' / ')}`,
        checkedAt
      })
    }
  }

  for (const cli of externalClis) {
    const res = runner(cli, timeoutMs)
    if (res.ok) {
      items.push({
        id: cli.id,
        label: cli.label,
        source: 'external_cli',
        status: 'ready',
        detail: redactEnvReadinessDetail(res.error) ?? '可用',
        checkedAt
      })
    } else if (res.timedOut) {
      items.push({
        id: cli.id,
        label: cli.label,
        source: 'external_cli',
        status: 'timeout',
        detail: redactEnvReadinessDetail(res.error) ?? `检查超时（${timeoutMs}ms）`,
        checkedAt
      })
    } else if (res.notFound) {
      items.push({
        id: cli.id,
        label: cli.label,
        source: 'external_cli',
        status: 'missing',
        detail: redactEnvReadinessDetail(res.error) ?? `未安装 ${cli.command}`,
        checkedAt
      })
    } else {
      items.push({
        id: cli.id,
        label: cli.label,
        source: 'external_cli',
        status: 'failed',
        detail: redactEnvReadinessDetail(res.error) ?? '检查失败',
        checkedAt
      })
    }
  }

  const report: EnvReadinessReport = {
    checkedAt,
    host,
    timeoutMs,
    items,
    readyCount: items.filter((item) => item.status === 'ready').length,
    missingCount: items.filter((item) => item.status === 'missing').length,
    failedCount: items.filter((item) => item.status === 'failed' || item.status === 'timeout').length
  }
  cachedReport = report
  return report
}

export function getCachedEnvReadiness(): EnvReadinessReport | null {
  return cachedReport
}

export function clearCachedEnvReadiness(): void {
  cachedReport = null
}
