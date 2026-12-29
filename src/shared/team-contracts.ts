import type { BotAction, BotMessageKind, BotPreFlightIssue, PlanPreview } from './contracts'
import type { MessageAudience } from './orchestrator-audience'
import type { WorkerMessageArtifactRef } from './worker-collaboration-contracts'
import type { WorkBrief } from './work-brief'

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
  'mode',
  'audience'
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
  /** 用户选择的受众。缺省由宿主使用 DEFAULT_USER_MESSAGE_AUDIENCE。模型不能自报。 */
  audience?: import('./orchestrator-audience').MessageAudience
}

export type TeamReceiptStatus = 'stored' | 'queued' | 'needs_target' | 'blocked'

export interface TeamReceipt {
  messageId: string
  seq: number
  status: TeamReceiptStatus
  displaySurface?: 'task' | 'task_and_project'
  deliveryIds: string[]
  reasonCode?: string
  /** 群默认管家路径已派发但回执未确认时为 'uncertain'；普通完成回执保持原形状不带此字段 */
  sendState?: 'completed' | 'uncertain'
  clientRequestId?: string
  /** 多成员请求时的初始分项回执快照；实时分项状态通过独立查询接口读取 */
  memberReceipts?: import('./member-contracts').MemberRouteReceipt[]
}

/** 项目群用户输入被排队时的回执：这条输入还没执行，等前面的回合结束后按 FIFO 派发 */
export interface TeamQueuedInputReceipt {
  sendState: 'queued'
  clientRequestId: string
  queued: import('./chat/input-queue').QueuedInputReceipt
}

/** team.send 的返回：正常回执，或「已入队」回执 */
export type TeamSendResponse = TeamReceipt | TeamQueuedInputReceipt

export interface TeamMemberView {
  shortId?: string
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
  audience?: import('./orchestrator-audience').MessageAudience
  body: string | null
  replyToId: string | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  artifactRefs: WorkerMessageArtifactRef[]
  publishedToProjectAt: string | null
  createdAt: string
  clientRequestId?: string | null
  /** 关联的原 bot_messages.id；bot_message 投影的正文、计划卡与按钮状态均只读投影原行 */
  botMessageId?: string | null
  botKind?: BotMessageKind | null
  plan?: PlanPreview | null
  preFlight?: BotPreFlightIssue[]
  actions?: BotAction[]
  actedAt?: string | null
}

export interface TeamPage {
  items: TeamMessageView[]
  nextCursor?: string
  hasMore: boolean
  /** 本次分页快照时刻的项目最新 team_changes 序号，供前端首屏初始化增量游标，避免重扫旧历史 */
  latestChangeSeq?: number
}

export interface TeamGroupPage extends TeamPage {
  welcome: TeamMessageView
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

export const TEAM_DELIVERY_STATES = [
  'queued',
  'processing',
  'deferred',
  'processed',
  'blocked',
  'cancelled',
  'uncertain'
] as const

export type TeamDeliveryState = (typeof TEAM_DELIVERY_STATES)[number]

/** 成员自动互答的默认最大往返轮数（超过后转管家待处理，不递归唤醒）。 */
export const TEAM_AUTO_ROUND_TRIP_LIMIT = 2

export interface TeamDeliveryView {
  id: string
  projectId: string
  messageId: string
  recipientMemberId: string
  contextKey: string
  state: TeamDeliveryState
  reasonCode: string | null
  attempt: number
  leaseUntil: string | null
  dispatchIntent: string | null
  dispatchedAt: string | null
  receiptReceivedAt: string | null
  turnRef: string | null
  adeSessionId: string | null
  nativeSessionId: string | null
  replyMessageId: string | null
  rootMessageId: string
  autoRound: number
  messageRevision: number
  lastError: string | null
  processedAt: string | null
  reconciledAt: string | null
  reconcileCount: number
  createdAt: string
  updatedAt: string
}

/** 宿主 → UI 的 TEAM_CHANGED 提示：只含 projectId 与最新变更提示，不含正文也不推进消费游标。 */
export interface TeamChangedHint {
  projectId: string
  changeSeq: number
  hint: string
  at: string
}

export interface TeamIncrementalItem {
  messageId: string
  changeSeq: number
  revision: number
  op: 'upsert' | 'remove'
  message: TeamMessageView | null
}

export interface TeamIncrementalPage {
  items: TeamIncrementalItem[]
  removedMessageIds: string[]
  nextAfterChangeSeq: number
  hasMore: boolean
}

export interface TeamPublishReferenceInput {
  projectId: string
  taskId: string
  messageId: string
  clientRequestId: string
  operationKind: 'publish'
}

export type TaskTimelineFilter = 'all' | 'discuss' | 'changes' | 'quality' | 'handoff' | 'brief'

export interface TaskTimelineItemView {
  sourceKey: string
  kind: 'comment' | 'reply' | 'ask' | 'system' | 'change' | 'quality' | 'handoff' | 'brief'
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
  /** kind === 'brief' 时挂解析后的结构化工作简报；brief_json 损坏时为 null（只展示 body 兜底文案） */
  workBrief?: WorkBrief | null
}

export interface TaskTimelinePageView {
  items: TaskTimelineItemView[]
  nextCursor?: string
  hasMore: boolean
}

export type TeamDecisionKind = 'plan_confirmation' | 'plan_patch' | 'action_receipt' | 'business_event' | 'suggestion'
export type TeamDecisionStatus = 'proposed' | 'effective' | 'superseded'

export interface TeamDecisionSource {
  kind: 'plan_confirmation' | 'plan_patch' | 'action_receipt' | 'business_event' | 'message'
  refId: string
  messageId?: string | null
  previewToken?: string | null
  actionId?: string | null
  cardBotMessageId?: string | null
  revision?: number | null
}

export interface TeamDecisionScope {
  taskIds: string[]
  selectedKeys?: string[] | null
  sprintId?: string | null
  objectiveId?: string | null
  estimatedCostUsd?: number | null
  summary?: string | null
}

export interface TeamDecisionManualEntry {
  label: string
  taskId: string | null
}

export interface TeamDecisionRecord {
  id: string
  projectId: string
  kind: TeamDecisionKind
  status: TeamDecisionStatus
  title: string
  content: string
  source: TeamDecisionSource
  sourceMessageId: string | null
  confirmedBy: string | null
  confirmerMemberId: string | null
  scope: TeamDecisionScope
  planId: string | null
  previewVersion: number | null
  previousVersion?: number | null
  effectiveVersion: number | null
  currentPlanVersion?: number | null
  supersededByDecisionId?: string | null
  dedupeKey: string | null
  originSurface?: string | null
  businessEventType?: string | null
  manualEntry?: TeamDecisionManualEntry | null
  result?: Record<string, unknown> | null
  createdAt: string
}

export type TeamGroupFeedFilter = 'all' | 'important' | 'relevant'
export type TeamFeedItemCategory =
  | 'decision'
  | 'progress'
  | 'exception'
  | 'approval_pending'
  | 'delivery'
  | 'handoff'
  | 'discussion'

export interface TeamProgressWriteback {
  projectId: string
  workflowRunId: string
  revision: number
  updateVersion: number
  progressText: string
  doneCount: number
  totalCount: number
  isException?: boolean
  manualEntry?: TeamDecisionManualEntry | null
  mentionMemberIds?: string[]
  ownerMemberIds?: string[]
  dependencyMemberIds?: string[]
  sourceMessageId?: string | null
  occurredAt: string
}

export interface TeamProgressCardView {
  batchKey: string
  projectId: string
  workflowRunId: string
  revision: number
  updateVersion: number
  progressText: string
  doneCount: number
  totalCount: number
  hasException: boolean
  manualEntry: TeamDecisionManualEntry | null
  mentionMemberIds: string[]
  ownerMemberIds: string[]
  dependencyMemberIds: string[]
  writebackCount: number
  latestAt: string
  sourceMessageId: string | null
}

export interface TeamFeedItemView {
  key: string
  category: TeamFeedItemCategory
  timestamp: string
  body: string
  messageId: string | null
  decisionId: string | null
  taskId: string | null
  mentionMemberIds: string[]
  ownerMemberIds: string[]
  dependencyMemberIds: string[]
  manualEntry: TeamDecisionManualEntry | null
  progress?: TeamProgressCardView
}

export interface TeamFeedViewerContext {
  memberId: string | null
  ownedTaskIds?: readonly string[]
  dependencyTaskIds?: readonly string[]
}

export interface TeamQualityCheckVerification {
  checkId: string
  status: 'verified' | 'failed' | 'unverified'
  reason: string | null
}

export interface TeamQualityReviewerVerification {
  reviewTaskId: string
  reviewerTitle: string
  required: boolean
  independent: boolean
  candidateRef: string | null
  currentCandidateRef: string | null
  reportArtifactId: string | null
  verdict: string | null
  verified: boolean
  checks: TeamQualityCheckVerification[]
  blockers: string[]
}

export interface TeamQualityEvidenceView {
  targetTaskId: string
  currentCandidateRef: string | null
  verified: boolean
  reviewers: TeamQualityReviewerVerification[]
  unverifiedCheckIds: string[]
}

export type TeamMemberPresence = 'online' | 'busy' | 'blocked' | 'offline'

export type GroupMember = import('./manager-contracts').TeamMemberSummary & {
  kind: TeamMemberView['kind']
  systemPrompt: string
  presence: TeamMemberPresence
}
export const TEAM_AGENT_PROFILE_LIMITS = { name: 80, tagline: 120, instructions: 4000 } as const

export interface ProjectGroup {
  title: string
  description: string
  members: GroupMember[]
}
export type GroupEdit =
  | { kind: 'group'; projectId: string; title: string; description: string }
  | { kind: 'agent'; projectId: string; memberId: string; displayName: string; responsibility: string; systemPrompt: string }

/** PEU-01：项目看板「群聊委派」只读投影契约。 */
export type BoardDelegationObligationState =
  | 'open'
  | 'answered'
  | 'in_progress'
  | 'needs_followup'
  | 'waiting_ceo'
  | 'satisfied'
  | 'closed'

export type BoardDelegationAttemptStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'uncertain'

export interface BoardDelegationAttemptView {
  turnId: string
  memberId: string
  memberName: string
  kind: 'inquiry' | 'task'
  status: BoardDelegationAttemptStatus
  taskId: string | null
  retryOfTurnId: string | null
  independentInquiry: boolean
  delegationMessageId: string | null
  replyMessageId: string | null
  replyPreview: string | null
  blockerText: string | null
  hasResult: boolean
  createdAt: string
  finishedAt: string | null
}

export interface BoardDelegationLinkedTaskView {
  taskId: string
  title: string
  status: string
  assignee: string
  assigneeMemberId?: string | null
  targetArtifactId?: string | null
  targetArtifactVersionNo?: number | null
  targetArtifactLabel?: string | null
  reviewFeedback?: string | null
}

export interface BoardDelegationGroupView {
  obligationId: string
  sourceMessageId: string
  sourceExcerpt: string
  audience: MessageAudience
  state: BoardDelegationObligationState
  linkedTasks: BoardDelegationLinkedTaskView[]
  attemptChains: BoardDelegationAttemptView[][]
  hasUnlinkedInquiry: boolean
  followupObligationId?: string | null
  followupState?: BoardDelegationObligationState | null
  progressionLabel?: string | null
  createdAt: string
  updatedAt: string
}

export interface BoardDelegationOverviewInput {
  projectId: string
  includeClosed?: boolean
  limit?: number
  maxAudience?: MessageAudience
}

export interface BoardDelegationOverviewResult {
  projectId: string
  groups: BoardDelegationGroupView[]
  totalGroups: number
  unlinkedInquiryGroups: number
}
