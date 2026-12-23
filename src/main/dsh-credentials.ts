import {
  DSH_PROVISIONED_CREDENTIAL_KEYS,
  normalizeDshBaseUrl,
  type DshProvisionedCredentials
} from '@shared/dsh-credentials'

/** 只依赖 SecretsStore 的最小读取接口，便于在无 Electron 环境做安全单测。 */
export interface DshSecretReader {
  has(key: string): boolean
  getPlaintext(key: string): string | null
}

/**
 * 按白名单从主进程安全存储收集 DSH 凭据。
 * 只返回已配置的非空值；读取失败只记键名与错误类别，绝不记录明文/密文。
 */
export function collectDshProvisionedCredentials(
  secrets: DshSecretReader,
  warn: (message: string) => void = (message) => console.warn(message)
): DshProvisionedCredentials {
  const out: DshProvisionedCredentials = {}
  for (const key of DSH_PROVISIONED_CREDENTIAL_KEYS) {
    if (!secrets.has(key)) continue
    try {
      const value = secrets.getPlaintext(key)?.trim()
      if (!value) continue
      if (key === 'DEEPSEEK_BASE_URL') {
        const normalized = normalizeDshBaseUrl(value)
        if (!normalized.ok) {
          warn(`[dsh-credentials] 忽略无效的 DEEPSEEK_BASE_URL（${normalized.error}）；本次不会向 DSH 注入该地址`)
          continue
        }
        if (normalized.value) out[key] = normalized.value
        continue
      }
      out[key] = value
    } catch (error) {
      warn(
        `[dsh-credentials] 无法读取已配置的 ${key}（安全存储解密失败，${error instanceof Error ? error.name : 'unknown_error'}）；本次不会向 DSH 注入该凭据`
      )
    }
  }
  return out
}
