/**
 * TK-Money V1.4 R4 AA-08 — 多 Worker 独立任务并行与跨任务交接的共享契约。
 *
 * 约定：
 * - 本文件只放类型、常量与纯判定，不依赖 node 内置模块或 zod；node / web 两个
 *   tsconfig 都会编译 src/shared。
 * - 持久化与文件 I/O 在 src/utility/db/worker-collaboration.ts；这里只表达
 *   Worker 独立运行范围、资源租约、产物共享/读取与协作消息的稳定形状。
 * - 纯判定（分享是否过期、读取是否仍有效、预算是否够用）可由宿主在执行前
 *   重复调用；真正的写入仍以 SQLite 事务和约束为准。
 */

import type { AgentCostStatus, AgentUsageCoverage, AgentUsageSource } from './contracts'

// ==================== 错误与错误码 ====================

export const WORKER_COLLABORATION_ERROR_CODES = {
  INVALID_INPUT: 'WORKER_COLLAB_INVALID_INPUT',
  SCOPE_NOT_FOUND: 'WORKER_SCOPE_NOT_FOUND',
  SCOPE_NOT_ACTIVE: 'WORKER_SCOPE_NOT_ACTIVE',
  WORKSPACE_CONFLICT: 'WORKER_WORKSPACE_CONFLICT',
  WORKSPACE_ESCAPE: 'WORKER_WORKSPACE_ESCAPE',
  CROSS_PROJECT_REFERENCE: 'WORKER_CROSS_PROJECT_REFERENCE',
  TASK_NOT_LINKED: 'WORKER_TASK_NOT_LINKED',
  BASELINE_VERSION_CONFLICT: 'WORKER_BASELINE_VERSION_CONFLICT',
  BUDGET_EXHAUSTED: 'WORKER_BUDGET_EXHAUSTED',
  LEASE_NOT_FOUND: 'WORKER_LEASE_NOT_FOUND',
  LEASE_FENCE_CONFLICT: 'WORKER_LEASE_FENCE_CONFLICT',
  ARTIFACT_NOT_FOUND: 'WORKER_ARTIFACT_NOT_FOUND',
  ARTIFACT_NOT_ACCEPTED: 'WORKER_ARTIFACT_NOT_ACCEPTED',
  ARTIFACT_NOT_OWNED: 'WORKER_ARTIFACT_NOT_OWNED',
  SHARE_NOT_FOUND: 'WORKER_SHARE_NOT_FOUND',
  SHARE_FORBIDDEN: 'WORKER_SHARE_FORBIDDEN',
  SHARE_REVOKED: 'WORKER_SHARE_REVOKED',
  SHARE_STALE: 'WORKER_SHARE_STALE',
  ARTIFACT_READ_FAILED: 'WORKER_ARTIFACT_READ_FAILED',
  ARTIFACT_HASH_MISMATCH: 'WORKER_ARTIFACT_HASH_MISMATCH',
  MESSAGE_NOT_FOUND: 'WORKER_MESSAGE_NOT_FOUND',
  MESSAGE_REQUEST_CONFLICT: 'WORKER_MESSAGE_REQUEST_CONFLICT',
  MESSAGE_ALREADY_COMPLETED: 'WORKER_MESSAGE_ALREADY_COMPLETED',
  MESSAGE_FORBIDDEN: 'WORKER_MESSAGE_FORBIDDEN',
  MESSAGE_STATE_CONFLICT: 'WORKER_MESSAGE_STATE_CONFLICT',
  STOP_RECONCILIATION_REQUIRED: 'WORKER_STOP_RECONCILIATION_REQUIRED'
} as const

export type WorkerCollaborationErrorCode =
  (typeof WORKER_COLLABORATION_ERROR_CODES)[keyof typeof WORKER_COLLABORATION_ERROR_CODES]

export class WorkerCollaborationError extends Error {
  readonly code: WorkerCollaborationErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: WorkerCollaborationErrorCode,
    message: string,
    options: { details?: Record<string, unknown> } = {}
  ) {
    super(code + ': ' + message)
    this.name = 'WorkerCollaborationError'
    this.code = code
    this.details = options.details ?? {}
  }
}

// ==================== 固定的并发安全规则（说明 + 判定清单） ====================

/**
 * 这些规则由持久层和测试强制，不依赖内存锁或“同一时刻只跑一个”的全局串行。
 * 1. 活跃 Worker scope 之间的 workspace 目录不得相同或互相嵌套（每次尝试独立写入）。
 * 2. 资源租约全局唯一：account / file_write / browser_page / publish_target 的
 *    (resourceKind, resourceKey) 在 status='held' 时只能有一行；过期后可接管且 fence+1。
 * 3. account 租约的 key 必须属于该 scope 的同项目账号；file_write 的 key 规范化为
 *    scope workspace 内的绝对路径，因此不同目录的同名文件互不冲突。
 * 4. 每个 scope 的预算与用量独立累计，单 scope 超额不得动用另一个 scope 的额度。
 * 5. 协作消息按 requestId 幂等，seq 在工单内递增，处理结果只能提交一次。
 * 6. 产物共享只对目标任务生效；显式撤销或上游出现新版本后，旧读取参照变为过期。
 */
export const WORKER_COLLABORATION_CONCURRENCY_RULES = [
  'workspace.disjoint',
  'lease.single_holder_fenced',
  'lease.resource_key_canonical',
  'budget.per_scope_isolated',
  'message.request_id_idempotent',
  'share.target_scoped_and_versioned'
] as const

// ==================== Worker 独立运行范围 ====================

export const WORKER_SCOPE_STATUSES = ['active', 'completed', 'cancelled'] as const
export type WorkerScopeStatus = (typeof WORKER_SCOPE_STATUSES)[number]

export interface WorkerScopeBudget {
  maxCostUsd: number | null
  maxModelCalls: number | null
  maxToolActions: number | null
  maxWallClockMs: number | null
}

export type WorkerScopeBudgetInput = Partial<WorkerScopeBudget>

export interface WorkerScopeUsage {
  costUsd: number
  modelCalls: number
  toolActions: number
  wallClockMs: number
  /**
   * REL-07 账本口径增量字段（旧记录缺失按未知处理）：
   * - usageSource=host_request 时 modelCalls 只是宿主请求次数，不是底层模型调用次数；
   * - toolActionsKnown=false 时 toolActions 0 不代表内部工具未调用；
   * - costStatus=unknown 时 costUsd 0 不是已确认零成本；
   * - usageCoverage 为 complete/partial/unknown。
   */
  usageSource?: AgentUsageSource
  usageCoverage?: AgentUsageCoverage
  costStatus?: AgentCostStatus
  hostRequests?: number
  toolActionsKnown?: boolean
  modelCallsAreHostRequests?: boolean
}

/** 写入 scope 账本时附带的增量口径元数据。 */
export interface WorkerScopeUsageMeta {
  usageSource?: AgentUsageSource
  usageCoverage?: AgentUsageCoverage
  costStatus?: AgentCostStatus
  hostRequests?: number
  toolActionsKnown?: boolean
  modelCallsAreHostRequests?: boolean
}

export type WorkerBudgetKey = 'costUsd' | 'modelCalls' | 'toolActions' | 'wallClockMs'

export const WORKER_BUDGET_LIMIT_KEYS: Readonly<Record<WorkerBudgetKey, keyof WorkerScopeBudget>> = {
  costUsd: 'maxCostUsd',
  modelCalls: 'maxModelCalls',
  toolActions: 'maxToolActions',
  wallClockMs: 'maxWallClockMs'
}

export interface WorkerInputArtifactSnapshot {
  artifactId: string
  versionNo: number | null
  sha256: string | null
}

export interface WorkerInputManifest {
  taskInputRefs: string[]
  artifacts: WorkerInputArtifactSnapshot[]
}

export interface WorkerScope {
  id: string
  projectId: string
  orderId: string
  taskId: string
  runId: string | null
  workerId: string
  workspaceDir: string
  inputVersion: string
  inputHash: string
  inputManifest: WorkerInputManifest
  baselineVersion: number
  budget: WorkerScopeBudget
  usage: WorkerScopeUsage
  status: WorkerScopeStatus
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export interface WorkerInputVersionCheck {
  scopeId: string
  current: boolean
  frozenHash: string
  currentHash: string
}

export type WorkerBudgetEvaluation =
  | { allowed: true; next: WorkerScopeUsage }
  | {
      allowed: false
      code: typeof WORKER_COLLABORATION_ERROR_CODES.BUDGET_EXHAUSTED
      limit: WorkerBudgetKey
      limitValue: number
      used: number
      requested: number
    }

export function evaluateWorkerBudgetCharge(
  usage: WorkerScopeUsage,
  budget: WorkerScopeBudget,
  charge: Partial<WorkerScopeUsage>
): WorkerBudgetEvaluation {
  const next: WorkerScopeUsage = {
    ...usage,
    costUsd: usage.costUsd ?? 0,
    modelCalls: usage.modelCalls ?? 0,
    toolActions: usage.toolActions ?? 0,
    wallClockMs: usage.wallClockMs ?? 0
  }
  const keys: WorkerBudgetKey[] = ['costUsd', 'modelCalls', 'toolActions', 'wallClockMs']
  for (const key of keys) {
    const requested = charge[key] ?? 0
    const limit = budget[WORKER_BUDGET_LIMIT_KEYS[key]]
    if (limit !== null && limit !== undefined) {
      // 浮点费用累加留一个极小容差，避免 0.1 + 0.2 被误判为超过 0.3。
      if (next[key] + requested > limit + 1e-9) {
        return {
          allowed: false,
          code: WORKER_COLLABORATION_ERROR_CODES.BUDGET_EXHAUSTED,
          limit: key,
          limitValue: limit,
          used: next[key],
          requested
        }
      }
    }
    next[key] = next[key] + requested
  }
  return { allowed: true, next }
}

// ==================== 资源租约 ====================

export const WORKER_RESOURCE_KINDS = ['account', 'file_write', 'browser_page', 'publish_target'] as const
export type WorkerResourceKind = (typeof WORKER_RESOURCE_KINDS)[number]

export const WORKER_LEASE_STATUSES = ['held', 'released', 'expired'] as const
export type WorkerLeaseStatus = (typeof WORKER_LEASE_STATUSES)[number]

export interface WorkerResourceLease {
  id: string
  projectId: string
  orderId: string
  scopeId: string
  resourceKind: WorkerResourceKind
  resourceKey: string
  leaseToken: string
  /** 同一资源的单调围栏：每次重新领取 +1，旧持有者的回执不能生效。 */
  fence: number
  status: WorkerLeaseStatus
  acquiredAt: string
  expiresAt: string
  releasedAt: string | null
  /** 停止结果未核实/在途未结算时设置：阻止过期接管与普通释放，需人工核实后显式对账。 */
  releaseBlockedReason?: string | null
  releaseBlockedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkerLeaseConflict {
  leaseId: string
  scopeId: string
  resourceKind: WorkerResourceKind
  resourceKey: string
  fence: number
  expiresAt: string
  releaseBlockedReason?: string | null
}

// ==================== 产物共享与读取 ====================

export const WORKER_ARTIFACT_SHARE_STATES = ['active', 'stale', 'revoked'] as const
export type WorkerArtifactShareState = (typeof WORKER_ARTIFACT_SHARE_STATES)[number]

export const WORKER_ARTIFACT_SHARE_STATE_CODES = {
  OK: 'OK',
  SHARE_REVOKED: 'SHARE_REVOKED',
  ARTIFACT_MISSING: 'ARTIFACT_MISSING',
  ARTIFACT_OWNERSHIP_CHANGED: 'ARTIFACT_OWNERSHIP_CHANGED',
  ARTIFACT_CHANGED: 'ARTIFACT_CHANGED',
  ARTIFACT_NOT_ACCEPTED: 'ARTIFACT_NOT_ACCEPTED',
  NEWER_VERSION: 'NEWER_VERSION'
} as const
export type WorkerArtifactShareStateCode =
  (typeof WORKER_ARTIFACT_SHARE_STATE_CODES)[keyof typeof WORKER_ARTIFACT_SHARE_STATE_CODES]

export interface WorkerArtifactShareRecord {
  id: string
  projectId: string
  orderId: string
  sourceScopeId: string
  sourceTaskId: string
  targetTaskId: string
  artifactId: string
  artifactVersionNo: number
  artifactSha256: string
  seriesKey: string
  status: 'active' | 'revoked'
  createdAt: string
  revokedAt: string | null
  revokedBy: string | null
  revokeReason: string | null
}

export interface WorkerArtifactShare extends WorkerArtifactShareRecord {
  state: WorkerArtifactShareState
  stateCode: WorkerArtifactShareStateCode
  stateReason: string | null
  latestArtifactId: string | null
  latestVersionNo: number | null
  latestSha256: string | null
}

export interface WorkerArtifactShareEvaluationInput {
  revoked: boolean
  shareProjectId: string
  shareTaskId: string
  shareArtifactVersionNo: number
  shareArtifactSha256: string
  snapshot: {
    projectId: string
    taskId: string | null
    versionNo: number
    sha256: string
  } | null
  snapshotAccepted: boolean
  latest: { artifactId: string; versionNo: number; sha256: string } | null
}

export interface WorkerArtifactShareEvaluation {
  state: WorkerArtifactShareState
  code: WorkerArtifactShareStateCode
  reason: string | null
}

/** 分享是否仍然有效、是否因上游新版本/撤权而过期的唯一纯判定入口。 */
export function evaluateWorkerArtifactShareState(
  input: WorkerArtifactShareEvaluationInput
): WorkerArtifactShareEvaluation {
  if (input.revoked) {
    return { state: 'revoked', code: WORKER_ARTIFACT_SHARE_STATE_CODES.SHARE_REVOKED, reason: '共享已撤销' }
  }
  if (!input.snapshot) {
    return { state: 'stale', code: WORKER_ARTIFACT_SHARE_STATE_CODES.ARTIFACT_MISSING, reason: '共享引用的产物已不存在' }
  }
  if (input.snapshot.projectId !== input.shareProjectId || input.snapshot.taskId !== input.shareTaskId) {
    return {
      state: 'stale',
      code: WORKER_ARTIFACT_SHARE_STATE_CODES.ARTIFACT_OWNERSHIP_CHANGED,
      reason: '共享引用的产物已不属于原项目或原任务'
    }
  }
  if (input.snapshot.versionNo !== input.shareArtifactVersionNo || input.snapshot.sha256 !== input.shareArtifactSha256) {
    return { state: 'stale', code: WORKER_ARTIFACT_SHARE_STATE_CODES.ARTIFACT_CHANGED, reason: '共享引用版本的内容哈希已变化' }
  }
  if (input.latest) {
    if (input.latest.versionNo > input.shareArtifactVersionNo) {
      return { state: 'stale', code: WORKER_ARTIFACT_SHARE_STATE_CODES.NEWER_VERSION, reason: '上游已有更新的产物版本' }
    }
    if (input.latest.versionNo === input.shareArtifactVersionNo && input.latest.sha256 !== input.shareArtifactSha256) {
      return { state: 'stale', code: WORKER_ARTIFACT_SHARE_STATE_CODES.ARTIFACT_CHANGED, reason: '同一版本号出现了不同内容' }
    }
  }
  if (!input.snapshotAccepted) {
    return { state: 'stale', code: WORKER_ARTIFACT_SHARE_STATE_CODES.ARTIFACT_NOT_ACCEPTED, reason: '上游产物不再是已验收交付' }
  }
  return { state: 'active', code: WORKER_ARTIFACT_SHARE_STATE_CODES.OK, reason: null }
}

export const WORKER_ARTIFACT_READ_STATUSES = ['valid', 'stale', 'revoked', 'failed'] as const
export type WorkerArtifactReadStatus = (typeof WORKER_ARTIFACT_READ_STATUSES)[number]

export interface WorkerArtifactRead {
  id: string
  shareId: string
  projectId: string
  orderId: string
  readerScopeId: string
  readerTaskId: string
  artifactId: string
  artifactVersionNo: number
  sha256: string
  observedSha256: string | null
  byteLength: number | null
  status: WorkerArtifactReadStatus
  errorCode: string | null
  errorMessage: string | null
  readAt: string
}

export interface WorkerArtifactReadView extends WorkerArtifactRead {
  /** 以当前上游状态重新判断后的有效性；读取后上游更新或撤权会变成 stale / revoked。 */
  currentStatus: WorkerArtifactReadStatus
}

export interface WorkerArtifactReadReferenceInput {
  shareState: WorkerArtifactShareState
  shareArtifactVersionNo: number
  shareArtifactSha256: string
  readStatus: WorkerArtifactReadStatus
  readArtifactVersionNo: number
  readSha256: string
}

/** 已有读取记录 + 当前共享状态 → 这次读取依据现在是否仍有效。 */
export function evaluateWorkerArtifactReadReference(
  input: WorkerArtifactReadReferenceInput
): WorkerArtifactReadStatus {
  if (input.readStatus === 'failed') return 'failed'
  if (input.shareState === 'revoked') return 'revoked'
  if (input.shareState === 'stale') return 'stale'
  if (input.readStatus !== 'valid') return input.readStatus
  if (input.readArtifactVersionNo !== input.shareArtifactVersionNo) return 'stale'
  if (input.readSha256 !== input.shareArtifactSha256) return 'stale'
  return 'valid'
}

// ==================== 协作消息 ====================

export const WORKER_MESSAGE_KINDS = ['request', 'response', 'notice'] as const
export type WorkerMessageKind = (typeof WORKER_MESSAGE_KINDS)[number]

export const WORKER_MESSAGE_STATUSES = ['unread', 'read', 'completed', 'cancelled'] as const
export type WorkerMessageStatus = (typeof WORKER_MESSAGE_STATUSES)[number]

export interface WorkerMessageArtifactRef {
  artifactId: string
  versionNo: number
  sha256: string
  shareId: string | null
}

export interface WorkerMessage {
  id: string
  requestId: string
  seq: number
  projectId: string
  orderId: string
  kind: WorkerMessageKind
  messageVersion: number
  sourceScopeId: string
  sourceTaskId: string
  sourceWorkerId: string
  targetScopeId: string | null
  targetTaskId: string | null
  targetWorkerId: string | null
  baselineVersion: number
  artifactRefs: WorkerMessageArtifactRef[]
  question: string
  status: WorkerMessageStatus
  result: string | null
  resultJson: unknown
  replyToRequestId: string | null
  createdAt: string
  updatedAt: string
  readAt: string | null
  readByScopeId: string | null
  completedAt: string | null
  completedByScopeId: string | null
}

export interface WorkerCollaborationOverview {
  scope: WorkerScope
  unreadMessages: WorkerMessage[]
  unreadCount: number
  staleReads: WorkerArtifactReadView[]
  revokedReads: WorkerArtifactReadView[]
  activeShares: WorkerArtifactShare[]
  activeLeases: WorkerResourceLease[]
  remainingBudget: WorkerScopeBudget
}
