import { createHash } from 'node:crypto'
import {
  DSH_CREDENTIAL_RPC_METHOD,
  DSH_PROVISIONED_CREDENTIAL_KEYS,
  type DshProvisionedCredentials
} from '../../shared/dsh-credentials'
import { callMainRpc, isMainRpcAvailable } from '../browser/main-rpc'

type DshCredentialTransport = () => Promise<unknown>

/**
 * 测试接缝：测试可注入主进程 RPC 应答，不依赖真实 Electron Main。
 * 生产始终走 Utility <-> Main 的受控 RPC。
 */
let transportOverride: DshCredentialTransport | null = null

export function setDshCredentialTransportForTest(transport: DshCredentialTransport | null): void {
  transportOverride = transport
}

let revision = ''
export const dshCredentialRevision = () => revision

function pickProvisionedCredentials(raw: unknown): DshProvisionedCredentials {
  const out: DshProvisionedCredentials = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const rec = raw as Record<string, unknown>
  for (const key of DSH_PROVISIONED_CREDENTIAL_KEYS) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim()
  }
  return out
}

/**
 * 通过主进程安全配置读取 DSH 凭据（目前为 DEEPSEEK_API_KEY）。
 * 失败关闭且静默返回空集合：不阻断启动，也不记录返回值，避免凭据进入日志。
 */
export async function resolveDshProvisionedCredentials(): Promise<DshProvisionedCredentials> {
  try {
    const raw = transportOverride
      ? await transportOverride()
      : isMainRpcAvailable()
        ? await callMainRpc(DSH_CREDENTIAL_RPC_METHOD, undefined, 15_000)
        : {}
    const credentials = pickProvisionedCredentials(raw)
    revision = createHash('sha256').update(JSON.stringify(credentials)).digest('hex')
    return credentials
  } catch {
    revision = ''
    return {}
  }
}
