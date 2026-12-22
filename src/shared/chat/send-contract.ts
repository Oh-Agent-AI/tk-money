import type { AgentSessionSendResult, BotMessage } from '../contracts'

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
  | UncertainSendReceipt

export type AgentSessionSendResponse =
  | (AgentSessionSendResult & { sendState: 'completed' })
  | UncertainSendReceipt

export function isUncertainSendReceipt(
  value: { sendState?: string | null }
): value is UncertainSendReceipt {
  return value.sendState === 'uncertain'
}
