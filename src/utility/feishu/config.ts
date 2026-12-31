import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const binding = z.object({
  chatId: z.string().regex(/^oc_[a-zA-Z0-9_-]{1,124}$/),
  chatType: z.enum(['p2p', 'group']),
  projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
}).strict()

const openId = z.string().regex(/^ou_[a-zA-Z0-9_-]{1,124}$/)
const config = z.object({
  enabled: z.literal(true),
  accountId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  appId: z.string().regex(/^cli_[0-9a-f]{16}$/i),
  tenantKey: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  botOpenId: openId,
  ceoOpenId: openId,
  bindings: z.array(binding).min(1).max(32)
}).strict().refine(value =>
  value.ceoOpenId !== value.botOpenId &&
  new Set(value.bindings.map(item => item.chatId)).size === value.bindings.length &&
  value.bindings.filter(item => item.chatType === 'p2p').length <= 1 &&
  value.bindings.filter(item => item.chatType === 'group').length ===
    new Set(value.bindings.filter(item => item.chatType === 'group').map(item => item.projectId)).size
)

export type FeishuConfig = z.infer<typeof config>

export function parseFeishuConfig(value: unknown): FeishuConfig {
  return config.parse(value)
}

export function readFeishuConfig(dataDir: string): FeishuConfig | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dataDir, 'feishu-channel.json'), 'utf8'))
    if (value && typeof value === 'object' && 'enabled' in value && value.enabled === false) return null
    return parseFeishuConfig(value)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('FEISHU_CONFIG_INVALID')
  }
}

export function sameFeishuAccount(left: FeishuConfig, right: FeishuConfig): boolean {
  return left.accountId === right.accountId && left.appId === right.appId &&
    left.tenantKey === right.tenantKey && left.botOpenId === right.botOpenId &&
    left.ceoOpenId === right.ceoOpenId
}

export function feishuSecretKey(appId: string): string {
  return `FEISHU_APP_SECRET:${appId}`
}

export const FEISHU_SECRET_RPC = 'internal.feishu.read_app_secret'
