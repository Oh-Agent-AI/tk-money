/**
 * D5-E §7A.3 / E7-01 团队记忆最小契约。
 * 只做索引、来源与可见性元数据；不含模型调用、后台提炼或共享文件导出契约。
 */

export const TEAM_DIGEST_KINDS = ['member_work', 'chat', 'memory_candidate'] as const
export const TEAM_DIGEST_STATES = ['proposed', 'current', 'stale', 'superseded', 'forgotten'] as const
export const TEAM_DIGEST_ORIGINS = ['host', 'model', 'user'] as const
export const TEAM_SOURCE_KINDS = ['message', 'run', 'task', 'artifact', 'decision', 'memory'] as const

/** 空主体在逻辑主键/存储中的稳定常量（不是 team_members.id）。 */
export const TEAM_DIGEST_SUBJECT_NONE = '__project__'
/** 项目全体在册活跃成员可读的受众标记；受限或仅任务可见来源不得挂在该受众下。 */
export const TEAM_DIGEST_AUDIENCE_PROJECT = 'project'
export const TEAM_DIGEST_DEFAULT_EXTRACTION_TEMPLATE = 'v1'

export const TEAM_DIGEST_LIMITS = {
  maxSourceRefs: 200,
  maxFacts: 50,
  factMaxChars: 500,
  maxListItems: 20,
  listItemMaxChars: 500,
  textFieldMaxChars: 1_000,
  defaultPageSize: 20,
  maxPageSize: 100
} as const

export type TeamDigestKind = (typeof TEAM_DIGEST_KINDS)[number]
export type TeamDigestState = (typeof TEAM_DIGEST_STATES)[number]
export type TeamDigestOrigin = (typeof TEAM_DIGEST_ORIGINS)[number]
export type TeamSourceKind = (typeof TEAM_SOURCE_KINDS)[number]
export type TeamSourceScope = 'project' | 'task' | 'restricted'

export type TeamDigest = {
  id: string
  projectId: string
  kind: 'member_work' | 'chat' | 'memory_candidate'
  subjectMemberId?: string
  contextKey: string
  audienceRef: string
  sourceRefs: Array<{
    kind: 'message' | 'run' | 'task' | 'artifact' | 'decision' | 'memory'
    id: string
    version: number
  }>
  inputHash: string
  revision: number
  policyVersion: string
  planVersion?: number
  coveredSeq?: { from: number; through: number }
  origin: 'host' | 'model' | 'user'
  state: 'proposed' | 'current' | 'stale' | 'superseded' | 'forgotten'
  payload: {
    facts: Array<{ text: string; refs: number[] }>
    suggestions: string[]
    openQuestions: string[]
    nextActions: string[]
    why?: string
    appliesWhen?: string
  }
  updatedAt: string
}

export type TeamSourceRef = TeamDigest['sourceRefs'][number]
export type TeamDigestPayload = TeamDigest['payload']

/** 逻辑主键：项目、类型、主体（空主体归一化为 TEAM_DIGEST_SUBJECT_NONE）、上下文、受众、主题。 */
export interface TeamDigestLogicalKey {
  projectId: string
  kind: TeamDigestKind
  subjectMemberId: string
  contextKey: string
  audienceRef: string
  topic: string
}

export interface SaveTeamDigestInput {
  projectId: string
  kind: TeamDigestKind
  subjectMemberId?: string | null
  contextKey: string
  audienceRef: string
  topic: string
  sourceRefs: TeamSourceRef[]
  payload: TeamDigestPayload
  origin: TeamDigestOrigin
  policyVersion: string
  /** 提取模板版本：纳入 inputHash，避免模板换版后复用旧摘要。 */
  extractionTemplateVersion?: string
  planVersion?: number | null
  coveredSeq?: { from: number; through: number } | null
  /** 默认：host/user 为 current，model 为 proposed；model 不得直接写 current。 */
  state?: 'proposed' | 'current'
  /** 乐观并发条件：已有逻辑键时必须等于当前最大 revision（新建时省略或 0）。 */
  expectedRevision?: number
  /** 窄受众成员列表；audienceRef === 'project' 时必须为空/省略。非 project 受众省略时取有效主体成员。 */
  audienceMemberIds?: string[]
  /** 保存时的宿主授权版本。 */
  authorizationVersion: string
  id?: string
  /** 仅限“明确重新保存”覆盖已忘记逻辑键；默认重放/新输入都不能复活已忘记键。 */
  allowExplicitResave?: boolean
  /** model 来源默认 true：旧 planVersion、旧 coveredSeq 上界或同来源旧版本不覆盖当前版本。 */
  rejectStale?: boolean
}

export interface TeamDigestRecord {
  digest: TeamDigest
  topic: string
  authorizationVersion: string
  extractionTemplateVersion: string
  audienceMemberIds: string[]
}

export interface SaveTeamDigestResult {
  record: TeamDigestRecord
  /** true 表示同逻辑键同 inputHash 幂等重放，返回原记录且未写入新行。 */
  replayed: boolean
  /** true 表示迟到旧版本被忽略，未写入也未覆盖当前版本。 */
  ignoredStale?: boolean
  staleReason?: string
}

export interface TransitionTeamDigestStateInput {
  projectId: string
  id: string
  state: TeamDigestState
  expectedRevision: number
  /** model 来源摘要升级为 current 时必须由宿主显式核实置 true。 */
  hostVerified?: boolean
  now?: string
}

export interface TeamDigestViewer {
  /** 宿主已验证的请求人 team_members.id。 */
  principalId: string
  /** 宿主当前授权版本；读取结果与该版本绑定，跨版本不复用。 */
  authorizationVersion: string
  /** 宿主核实该请求人可读取的 task 可见范围 taskId 列表。 */
  grantedTaskIds?: readonly string[]
  /** 宿主核实该请求人可读取的受限（工单关联 / restricted）taskId 列表。 */
  grantedRestrictedTaskIds?: readonly string[]
}

export interface ListTeamDigestsQuery {
  projectId: string
  viewer: TeamDigestViewer
  kind?: TeamDigestKind
  subjectMemberId?: string
  contextKey?: string
  audienceRef?: string
  topic?: string
  planVersion?: number
  /** 默认 ['current']。 */
  states?: TeamDigestState[]
  /** 若提供，要求 viewer.authorizationVersion 与之相等，否则拒绝本次读取（防旧授权版本缓存复用）。 */
  expectedAuthorizationVersion?: string
  cursor?: string | null
  limit?: number
  now?: string
}

export type TeamDigestWithholdReason =
  | 'principal_not_active'
  | 'audience_forbidden'
  | 'authorization_version_mismatch'
  | 'source_missing'
  | 'source_forbidden'
  | 'source_version_mismatch'
  | 'source_invalidated'

export interface TeamDigestWithheldItem {
  id: string
  reason: TeamDigestWithholdReason
}

export interface TeamDigestPage {
  asOf: string
  projectId: string
  principalId: string
  authorizationVersion: string
  items: TeamDigestRecord[]
  /** 页级拒绝原因（如请求人非项目活跃成员或授权版本不符）；此时 items 与 withheld 均为空。 */
  deniedReason?: TeamDigestWithholdReason
  /** 仅给不透明 id 与原因码，绝不返回被屏蔽摘要的正文、主题或来源正文。 */
  withheld: TeamDigestWithheldItem[]
  nextCursor?: string
  hasMore: boolean
}

export interface GetTeamDigestQuery {
  projectId: string
  id: string
  viewer: TeamDigestViewer
  expectedAuthorizationVersion?: string
  now?: string
}

export interface GetTeamDigestResult {
  asOf: string
  item: TeamDigestRecord | null
  withheldReason: TeamDigestWithholdReason | null
}

export interface SplitTeamDigestOptions {
  /** 自定义拆分后各权限范围的受众；默认按来源作者/提及与主体收窄。 */
  audienceForScope?: (scope: TeamSourceScope) => { audienceRef: string; audienceMemberIds?: string[] }
}

export interface TeamBriefQuery {
  projectId: string
  viewer: TeamDigestViewer
  contextKey?: string
  planVersion?: number
  limit?: number
  cursor?: string | null
  now?: string
}

export interface TeamBriefResult {
  /** 包含项目、请求人、授权版本、计划版本与来源版本集合的按需缓存键。 */
  cacheKey: string
  asOf: string
  projectId: string
  principalId: string
  authorizationVersion: string
  items: TeamDigestRecord[]
  missingReasons: TeamDigestWithholdReason[]
  nextCursor?: string
  hasMore: boolean
  /** 按成员维度聚合（含离线、停用/退组成员；只含当前请求人可见内容与来源）。 */
  members?: TeamBriefMemberEntry[]
  /** 当前请求人可见、尚未答复或尚未完成投递的定向问题（不受摘要 coveredSeq 限制）。 */
  unanswered?: TeamBriefUnansweredItem[]
  /** 父任务下受限成果与无独立身份子代理的可验证结果（不含子代理私人会话笔记）。 */
  parentTaskResults?: TeamBriefParentTaskResult[]
}

export interface TeamBriefMemberEntry {
  memberId: string
  displayName: string
  role: string
  memberStatus: 'active' | 'inactive'
  departed: boolean
  isOffline: boolean
  continuityMode: string
  lastSyncedAt: string | null
  progress: 'completed' | 'in_progress' | 'blocked' | 'tracked' | 'no_verified_record'
  reason: string | null
  taskIds: string[]
  digests: TeamDigestRecord[]
  summaryTexts: string[]
}

export interface TeamBriefUnansweredItem {
  messageId: string
  seq: number
  revision: number
  authorMemberId: string | null
  body: string
  taskId: string | null
  deliveryState: string | null
}

export interface TeamBriefParentTaskResult {
  parentTaskId: string
  title: string
  status: string
  summary: string | null
  childResults: Array<{ taskId: string; status: string; summary: string | null; label: string }>
}

// ==================== E7-04～E7-09 扩展契约 ====================

export const TEAM_MEMORY_SETTINGS_DEFAULTS = {
  generateLearnedMemory: false,
  allowExternalExtraction: false,
  backgroundConsolidation: false,
  useLearnedMemory: true,
  paused: false,
  chatThresholdCount: 20,
  chatIdleMs: 600_000,
  dailyModelCallLimit: null as number | null,
  maxLearnedItems: 12,
  maxLearnedChars: 2_000,
  modelTimeoutMs: 30_000
} as const

export const TEAM_MEMORY_EXTRACT_POLICY_VERSION = 'e7-model-extract-v1'

export const EXTERNAL_MEMORY_UNVERIFIED_NOTE =
  '外部 Runtime 的私人会话历史保存在外部系统中，ADE 无法验证或保证已彻底清除；宿主已停止召回并清除可控副本与缓存，必要时请在对应 Runtime 侧清理或隔离原会话。'

export interface TeamMemorySettings {
  generateLearnedMemory: boolean
  allowExternalExtraction: boolean
  backgroundConsolidation: boolean
  useLearnedMemory: boolean
  paused: boolean
  chatThresholdCount: number
  chatIdleMs: number
  dailyModelCallLimit: number | null
  maxLearnedItems: number
  maxLearnedChars: number
  modelTimeoutMs: number
}

export type TeamMemoryTriggerKind =
  | 'task_end'
  | 'run_end'
  | 'idle'
  | 'rotate'
  | 'checkpoint'
  | 'formal_confirm'
  | 'plan_version'
  | 'chat_threshold'
  | 'chat_idle'
  | 'new_member'
  | 'runtime_change'
  | 'restart'
  | 'manual'

export type TeamMemoryJobStatus =
  | 'intent'
  | 'in_flight'
  | 'dispatched'
  | 'unknown'
  | 'settled'
  | 'failed'
  | 'released'
  | 'cancelled'
  | 'expired'

export type TeamMemoryReceiptStatus =
  | 'none'
  | 'reserved'
  | 'unknown'
  | 'settled'
  | 'not_charged'

export type TeamMemoryModelPurpose = 'memory_candidate' | 'consolidation'

export interface TeamMemorySourceToken {
  kind: TeamSourceKind
  id: string
  version: number
  token: string
  scope: TeamSourceScope
}

export interface TeamMemoryJobIntent {
  intentId: string
  logicalIntentKey: string
  idempotencyKey: string
  attempt: number
  projectId: string
  streamKey: string
  kind: TeamDigestKind
  purpose: TeamMemoryModelPurpose
  topic: string
  contextKey: string
  subjectMemberId: string | null
  audienceRef: string
  audienceMemberIds: string[]
  sourceRefs: TeamSourceRef[]
  sourceTokens: string[]
  sourceScopes: TeamSourceScope[]
  inputHash: string
  baseRevision: number
  frozenFrom: number
  frozenThrough: number
  planVersion: number | null
  authorizationVersion: string
  policyVersion: string
  /** Project learning governance captured for model candidates. */
  governancePolicyVersion?: string
  extractionTemplateVersion: string
  runtimeId: string
  status: TeamMemoryJobStatus
  receiptStatus: TeamMemoryReceiptStatus
  reservedUsd: number
  costUsd: number | null
  costStatus: 'known' | 'unknown' | 'not_charged'
  modelCalls: number
  commitBlockedReason: string | null
  digestId: string | null
  lastError: string | null
  ownerInstanceId?: string
  createdAt: string
  dispatchedAt: string | null
  completedAt: string | null
  updatedAt: string
}

export interface TeamMemoryModelRequest {
  intentId: string
  idempotencyKey: string
  projectId: string
  streamKey: string
  purpose: TeamMemoryModelPurpose
  inputHash: string
  sourceRefs: TeamSourceRef[]
  prompt: string
  runtimeId: string
  signal?: AbortSignal
}

export interface TeamMemoryModelResult {
  payload?: Partial<TeamDigestPayload>
  text?: string
  /** null 或省略表示费用未知；0 仅表示明确的零费用。 */
  costUsd?: number | null
  receiptRef?: string | null
  modelUsed?: string | null
}

export interface TeamMemoryModelDriver {
  /** 默认 true（fail-closed）：外发提炼须 allowExternalExtraction=true 且在 allowedRuntimeIds 内。 */
  external?: boolean
  runtimeId?: string
  estimateCostUsd?: (request: TeamMemoryModelRequest) => number | null
  extract: (request: TeamMemoryModelRequest) => Promise<TeamMemoryModelResult>
}

export type TeamMemorySkipReason =
  | 'SETTINGS_DISABLED'
  | 'PAUSED'
  | 'STOP_UNVERIFIED'
  | 'NO_NEW_FACTS'
  | 'SAME_INPUT'
  | 'THRESHOLD_NOT_MET'
  | 'EXTERNAL_EXTRACTION_DISABLED'
  | 'RUNTIME_NOT_ALLOWED'
  | 'UNAUTHORIZED'
  | 'QUOTA_UNKNOWN'
  | 'QUOTA_INSUFFICIENT'
  | 'STREAM_IN_FLIGHT'
  | 'RECEIPT_UNKNOWN'
  | 'NO_SOURCES'
  | 'PROJECT_PAUSED'

export interface TeamMemorySyncTriggerInput {
  projectId: string
  trigger: TeamMemoryTriggerKind
  memberId?: string
  contextKey?: string
  taskId?: string | null
  runId?: string | null
  audienceRef?: string
  authorizationVersion?: string
  grantedTaskIds?: readonly string[]
  grantedRestrictedTaskIds?: readonly string[]
  planVersion?: number
  nativeSessionAvailable?: boolean
  adeSessionId?: string | null
  sourceKind?: string
  now?: string
  nowMs?: number
}

export interface TeamMemoryPendingInterval {
  streamKey: string
  from: number
  through: number
  count: number
}

export interface TeamMemorySyncTriggerResult {
  trigger: TeamMemoryTriggerKind
  hostDigestId: string | null
  summaryRef: string | null
  briefCacheKey: string | null
  pendingInterval: TeamMemoryPendingInterval | null
  continuityMode: string | null
  unprocessedFromChangeSeq: number | null
  unprocessedThroughChangeSeq: number | null
  modelCalls: 0
  summaryFailures: string[]
}

export interface TeamMemoryExtractionInput {
  projectId: string
  trigger: TeamMemoryTriggerKind
  stream: { type: 'chat'; audienceRef?: string } | { type: 'member'; memberId: string; contextKey?: string }
  purpose?: TeamMemoryModelPurpose
  topic?: string
  contextKey?: string
  audienceMemberIds?: string[]
  authorizationVersion?: string
  grantedTaskIds?: readonly string[]
  grantedRestrictedTaskIds?: readonly string[]
  runtimeId?: string
  now?: string
  nowMs?: number
  timeoutMs?: number
  /** 仅用于宿主测试/受控端口显式核对：显式剩余调用或 USD 额度，null 表示配额未知。 */
  knownRemainingCalls?: number | null
  knownRemainingUsd?: number | null
}

export interface TeamMemoryExtractionResult {
  status:
    | 'committed'
    | 'skipped'
    | 'in_flight'
    | 'duplicate'
    | 'pending_reconciliation'
    | 'failed'
    | 'expired'
    | 'forgotten_blocked'
  reason: string
  intentId: string | null
  digestId: string | null
  modelCalled: boolean
  modelCalls: number
  coveredSeq: { from: number; through: number } | null
}

export interface TeamMemoryIntentReceipt {
  intentId: string
  status: 'settled' | 'not_charged' | 'released' | 'unknown' | 'still_unknown' | 'missing'
  costUsd?: number | null
  receiptRef?: string | null
  result?: TeamMemoryModelResult
}

export interface TeamMemoryJobStats {
  modelDispatched: number
  modelCompleted: number
  modelFailed: number
  skippedCount: number
  skipByReason: Record<string, number>
  hostProjectionCount: number
  settledCostUsd: number
  reservedForUnknownUsd: number
  unknownCostCount: number
  pendingReconciliationCount: number
  inFlightCount: number
  expiredResultCount: number
  forgottenBlockedCount: number
  cursors: Record<string, number>
}

export interface TeamTopicCandidate {
  sourceRefs: TeamSourceRef[]
  payload: TeamDigestPayload
  origin: TeamDigestOrigin
  trust: 'formal' | 'confirmed' | 'inference' | 'suggestion'
  slot?: string
  stance?: 'for' | 'against' | 'neutral'
  planVersion?: number | null
  authorMemberId?: string
}

export interface TeamTopicConflict {
  kind: 'suggestion_vs_formal' | 'suggestion_conflict' | 'formal_conflict' | 'late_version_ignored'
  slot: string
  detail: string
}

export interface MergeTeamTopicInput {
  projectId: string
  kind: TeamDigestKind
  subjectMemberId?: string | null
  contextKey: string
  audienceRef: string
  audienceMemberIds?: string[]
  topic: string
  authorizationVersion: string
  policyVersion?: string
  extractionTemplateVersion?: string
  candidates: TeamTopicCandidate[]
  now?: string
}

export interface MergeTeamTopicResult {
  record: TeamDigestRecord
  records: TeamDigestRecord[]
  conflicts: TeamTopicConflict[]
  replayed: boolean
  ignoredStale: boolean
}

export interface TeamMemoryTopicMeta {
  suggestionSources: Array<{
    sourceRefs: TeamSourceRef[]
    origin: TeamDigestOrigin
    authorMemberId?: string
  }>
  conflicts: TeamTopicConflict[]
  formalSlots: string[]
}

export interface SaveUserTeamMemoryInput {
  projectId: string
  actorMemberId: string
  topic: string
  payload: TeamDigestPayload
  sourceRefs: TeamSourceRef[]
  contextKey?: string
  kind?: TeamDigestKind
  subjectMemberId?: string | null
  audienceRef?: string
  audienceMemberIds?: string[]
  authorizationVersion: string
  expectedRevision?: number
  explicitResave?: boolean
  now?: string
}

export interface ForgetTeamMemoryInput {
  projectId: string
  actorMemberId: string
  digestIds?: string[]
  logicalKeys?: string[]
  authorizationVersion?: string
  now?: string
}

export interface ExternalMemoryErasureNotice {
  verified: false
  canGuaranteeErasure: false
  note: string
  externalSessions: Array<{ sessionId: string; memberId: string | null; runtimeId: string }>
}

export interface ForgetTeamMemoryResult {
  forgottenIds: string[]
  logicalKeys: string[]
  tombstonesWritten: number
  cachesCleared: boolean
  exportsRewritten: string[]
  businessEvidencePreserved: true
  externalMemory: ExternalMemoryErasureNotice
}

export interface ExportTeamMemoryIndexOptions {
  projectId: string
  viewer: TeamDigestViewer
  filePath?: string
  includePayload?: boolean
  now?: string
}

export interface TeamMemoryIndexExport {
  asOf: string
  projectId: string
  principalId: string
  entries: Array<{
    id: string
    kind: TeamDigestKind
    contextKey: string
    topic: string
    subjectMemberId: string | null
    state: TeamDigestState
    revision: number
    updatedAt: string
    sourceRefs: TeamSourceRef[]
    payload?: TeamDigestPayload
  }>
  externalMemoryNote: string
  filePath?: string
}

export interface UnifiedTeamMemorySection {
  key: string
  category: 'constraint' | 'current_work' | 'unanswered' | 'member_work' | 'chat' | 'learned'
  digestId?: string
  revision?: number
  sourceRefs: TeamSourceRef[]
  text: string
}

export interface BuildUnifiedTeamMemoryInput {
  memberId: string
  contextKey?: string
  workRef?: { taskId?: string | null; runId?: string | null }
  viewer: TeamDigestViewer
  useLearnedMemory?: boolean
  budgetChars?: number
  excludeSourceKeys?: readonly string[]
}

export interface UnifiedTeamMemoryContext {
  projectId: string
  principalId: string
  contextKey: string
  authorizationVersion: string
  asOf: string
  constraintsText: string
  sections: UnifiedTeamMemorySection[]
  promptText: string
  includedSourceKeys: string[]
  includedDigestKeys: string[]
  deduplicatedSourceCount: number
  omittedLearnedCount: number
  omittedOverBudgetCount: number
  useLearnedMemory: boolean
}
