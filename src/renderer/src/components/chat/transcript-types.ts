import type { BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import type { MemberRouteReceipt } from '@shared/member-contracts'

export interface TranscriptMemberMeta {
  shortId?: string
  roleLabel?: string
}

export interface ReplyPreviewView {
  label: string
  text: string
}

export interface TranscriptMessageMeta {
  audienceLabel?: string | null
  queueLabel?: string | null
}

export type OpenTaskHandler = (taskId: string) => void
export type AnswerPermissionHandler = (
  sessionId: string,
  requestId: string | number,
  optionId: string | null
) => Promise<{ answered: boolean } | boolean | void>

export interface BotBlockRenderContext {
  projectId: string
  tasks?: readonly Task[]
  pendingToken?: string | null
  acting?: boolean
  actedMessageIds?: readonly string[]
}

export interface TranscriptLinkContext {
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  linkedHandoffs?: Readonly<Record<string, TaskHandoffRecordView>>
}

export interface MessageReceiptContext {
  memberReceipts?: readonly MemberRouteReceipt[]
}
