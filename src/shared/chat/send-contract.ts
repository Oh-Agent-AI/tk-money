import type { AgentSessionSendResult, BotMessage } from '../contracts'
import type { QueuedInputReceipt } from './input-queue'

export type SendState =
  | 'draft'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'uncertain'
  | 'completed'

export type ChatSendChannel = 'team' | 'bot' | 'agent_session'

export interface UncertainSendReceipt {
  sendState: 'uncertain'
  clientRequestId: string
  reasonCode: 'DISPATCH_RECEIPT_UNKNOWN'
  message: string
}

export type BotSendResponse =
  | { sendState: 'completed'; messages: BotMessage[] }
  /** 这条输入没有被执行：已排进宿主队列，等前面的回合结束后按 FIFO 派发 */
  | { sendState: 'queued'; clientRequestId: string; queued: QueuedInputReceipt }
  | UncertainSendReceipt

export type AgentSessionSendResponse =
  | (AgentSessionSendResult & { sendState: 'completed' })
  | UncertainSendReceipt

export function isUncertainSendReceipt(
  value: { sendState?: string | null }
): value is UncertainSendReceipt {
  return value.sendState === 'uncertain'
}

/** 这条输入没有被执行：已排进宿主输入队列，等前面的回合结束后按 FIFO 派发 */
export function isQueuedSendReceipt(
  value: { sendState?: string | null }
): value is { sendState: 'queued'; clientRequestId: string; queued: QueuedInputReceipt } {
  return value.sendState === 'queued'
}
