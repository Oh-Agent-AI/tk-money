import type { BotAction, BotMessage } from '../../shared/contracts'
import type { AdeStore } from '../db/store'

// ==================== OKR 运行时共用类型 ====================

export type OkrPostMessage = (input: {
  projectId: string
  kind: 'report' | 'retro' | 'text'
  text: string
  retrospectiveId?: string | null
  actions?: BotAction[]
}) => BotMessage | null

export interface OkrDueCheckResult {
  kind: 'none' | 'weekly' | 'closed'
  message: BotMessage | null
}

export interface OkrRuntimeOptions {
  store: AdeStore
  /** 对话消息出口；不传时直接落一条 bot 消息 */
  postMessage?: OkrPostMessage
  /** 可注入时钟，便于测试周期到期与周报节拍 */
  now?: () => Date
}
