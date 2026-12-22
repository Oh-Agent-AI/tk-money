import type { WorkerMessageArtifactRef } from './worker-collaboration-contracts'

/** D5-E V1.2 §4.1 唯一共享消息契约；D5-D 只映射，不另建评论表或第二套正文。 */
export const TEAM_TEXT_MAX_CHARS = 8_192
export const TEAM_MAX_MENTIONS = 5
export const TEAM_PAGE_SIZE = 50
export const TEAM_TIMELINE_PAGE_SIZE = 30

export const TEAM_SEND_ALLOWED_KEYS = [
  'projectId',
  'clientRequestId',
  'operationKind',
  'text',
  'mentionIds',
  'replyToId',
  'taskId',
  'runId',
  'artifactRefs',
  'publishToProject',
  'requestReply',
  'mode'
] as const

export type TeamMode = 'discuss' | 'ask' | 'notice'
export type TeamVisibility = 'project' | 'task' | 'restricted'
export type TeamOriginSurface = 'task' | 'project' | 'system'

export interface TeamSend {
  projectId: string
  clientRequestId: string
  operationKind: 'message'
  text: string
  mentionIds?: string[]
  replyToId?: string
  taskId?: string
  runId?: string
  artifactRefs?: WorkerMessageArtifactRef[]
  publishToProject?: boolean
  requestReply?: boolean
  mode?: TeamMode
}

export type TeamReceiptStatus = 'stored' | 'queued' | 'needs_target' | 'blocked'

export interface TeamReceipt {
  messageId: string
  seq: number
  status: TeamReceiptStatus
  displaySurface?: 'task' | 'task_and_project'
  deliveryIds: string[]
  reasonCode?: string
}

export interface TeamMemberView {
  id: string
  projectId: string
  kind: 'user' | 'manager' | 'agent'
  displayName: string
  role: string
  runtimeBindingRef: string | null
  status: 'active' | 'inactive'
  createdAt: string
}

export interface TeamMessageView {
  id: string
  projectId: string
  seq: number
  authorMemberId: string | null
  authorKind: 'user' | 'manager' | 'agent' | 'system'
  authorName: string
  originSurface: TeamOriginSurface
  sourceKind: string
  sourceId: string | null
  revision: number
  mode: TeamMode
  visibility: TeamVisibility
  body: string | null
  replyToId: string | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  artifactRefs: WorkerMessageArtifactRef[]
  publishedToProjectAt: string | null
  createdAt: string
}

export interface TeamPage {
  items: TeamMessageView[]
  nextCursor?: string
  hasMore: boolean
}

export interface TeamChangeView {
  projectId: string
  changeSeq: number
  messageId: string
  revision: number
  op: 'upsert' | 'remove'
  taskId: string | null
  createdAt: string
}

export interface TeamPublishReferenceInput {
  projectId: string
  taskId: string
  messageId: string
  clientRequestId: string
  operationKind: 'publish'
}

export type TaskTimelineFilter = 'all' | 'discuss' | 'changes' | 'quality' | 'handoff'

export interface TaskTimelineItemView {
  sourceKey: string
  kind: 'comment' | 'reply' | 'ask' | 'system' | 'change' | 'quality' | 'handoff'
  timestamp: string
  authorLabel: string
  authorMemberId: string | null
  body: string
  taskId: string
  messageId: string | null
  replyToId: string | null
  originSurface: TeamOriginSurface | 'activity'
  sourceKind: string
  sourceId: string | null
  artifactRefs: WorkerMessageArtifactRef[]
}

export interface TaskTimelinePageView {
  items: TaskTimelineItemView[]
  nextCursor?: string
  hasMore: boolean
}
