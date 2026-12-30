export type MemberQuestionStatus = 'open' | 'answered' | 'escalated' | 'cancelled'

export interface MemberQuestionOption {
  key: string
  label: string
}

export interface MemberQuestion {
  id: string
  projectId: string
  memberId: string
  turnId: string | null
  taskId: string | null
  question: string
  blocking: boolean
  options: MemberQuestionOption[]
  status: MemberQuestionStatus
  answer: string | null
  answeredBy: string | null
  decisionId: string | null
  checkpointJson: string | null
  createdAt: string
  answeredAt: string | null
}

export type MemberNoteDelivery = 'steer' | 'next_turn'
export type MemberNoteReceiptStatus = 'steered' | 'queued_next_turn'

export interface MemberNote {
  id: string
  projectId: string
  memberId: string
  turnId: string | null
  text: string
  requestedDelivery: MemberNoteDelivery
  receiptStatus: MemberNoteReceiptStatus
  createdAt: string
  consumedAt: string | null
}

export type MemberCompletionOutcome = 'failed' | 'succeeded' | 'waiting_external'

export interface MemberWaitingPending {
  waitingOn: string
  checkAfter?: string
  resumeTrigger?: string
}

export interface MemberCompletionReport {
  outcome: MemberCompletionOutcome
  pending?: MemberWaitingPending
  filesModified?: string[]
  defects?: string
}

export type ManagerEventPriority = 'urgent' | 'high' | 'normal'

export const MEMBER_PROGRESS_NOTE_LIMIT = 500
