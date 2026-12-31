import { normalizeDshBaseUrl, type DshProvisionedCredentials } from '../../shared/dsh-credentials'

/** The locked AIE has one DSH adapter. Each selected source gets its own host. */
export function aieWireRuntimeId(id: string): string {
  return id === 'cli_dsh_external' ? 'cli_dsh' : id
}

/** Only the user's inherited environment, never OAW's stored bundled credentials. */
export function externalDshCredentials(env: NodeJS.ProcessEnv = process.env): DshProvisionedCredentials {
  const out: DshProvisionedCredentials = {}
  const key = env.DEEPSEEK_API_KEY?.trim()
  const url = normalizeDshBaseUrl(env.DEEPSEEK_BASE_URL ?? '')
  if (!url.ok) throw new Error('外置 DSH 环境中的 DEEPSEEK_BASE_URL 无效')
  if (key) out.DEEPSEEK_API_KEY = key
  if (url.value) out.DEEPSEEK_BASE_URL = url.value
  return out
}
