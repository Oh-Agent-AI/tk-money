/**
 * TK-Money 与 DSH 之间的凭据供给白名单契约。
 *
 * 用户凭据仍由主进程的现有安全配置（SecretsStore / Electron safeStorage）保存；
 * Utility 进程只通过主进程 RPC 按白名单读取，再以子进程环境变量显式注入 DSH，
 * 不写入源码、普通日志或用户不可见临时文件，也不把任意密钥暴露给模型。
 * 内置与外置 DSH 共用同一份供给规则（同一来源、同一覆盖方式）。
 */

/** 官方 DeepSeek Messages API 默认地址；未保存 Base URL 时 DSH 使用该值。 */
export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic'

/** 允许从 TK-Money 安全配置供给 DSH 子进程的凭据键（白名单，不随调用方扩展）。 */
export const DSH_PROVISIONED_CREDENTIAL_KEYS = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL'
] as const

export type DshBaseUrlValidation =
  | { ok: true; value: string }
  | { ok: false; error: string }

/**
 * 校验并归一化 DeepSeek API Base URL。
 * 空值表示使用官方默认地址；仅允许不带凭据、查询串或片段的 HTTP(S) 地址。
 */
export function normalizeDshBaseUrl(raw: string): DshBaseUrlValidation {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return { ok: true, value: '' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Base URL 必须是完整的 http(s):// 地址。' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Base URL 只支持 http:// 或 https:// 地址。' }
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      ok: false,
      error: 'Base URL 不能包含用户名、密码、查询参数或片段。'
    }
  }
  return { ok: true, value: trimmed.replace(/\/+$/u, '') }
}

export type DshProvisionedCredentialKey = (typeof DSH_PROVISIONED_CREDENTIAL_KEYS)[number]

/** 从安全配置读取到的 DSH 凭据集合；只包含已配置的非空键。 */
export type DshProvisionedCredentials = Partial<Record<DshProvisionedCredentialKey, string>>

/** Utility -> Main RPC 方法名：按白名单读取已保存的 DSH 凭据。 */
export const DSH_CREDENTIAL_RPC_METHOD = 'dsh:resolve-credentials'
