/**
 * TK-Money V1.4 R4 M5-D（PM-09–PM-11）：阻塞、Manager 复查与关键路径的共享契约。
 *
 * 本文件不依赖 node / zod，web 与 node 两个 tsconfig 都会编译。
 * 只含类型、常量与错误类；持久化实现见 src/utility/db/work-order-blockers.ts，
 * 纯函数规则见 src/utility/work-order-recheck.ts 与 src/utility/work-order-critical-path.ts。
 */
import type { TaskStatus } from './contracts'
import type {
  WorkOrderCriterion,
  WorkOrderEvaluation,
  WorkOrderState,
  WorkOrderTaskLink
} from './work-order-contracts'
import type {
  WorkOrderCoverageEvidence,
  WorkOrderCoverageReport
} from './work-order-coverage-contracts'

// ==================== Blocker（PM-09） ====================

export const WORK_ORDER_BLOCKER_KINDS = [
  'task_failed',
  'delivery_rejected',
  'cancellation_gap',
  'coverage_gap',
  'evidence_invalidated',
  'evidence_version_changed',
  'data_updated',
  'recheck_due',
  'manual'
] as const
export type WorkOrderBlockerKind = (typeof WORK_ORDER_BLOCKER_KINDS)[number]

export const WORK_ORDER_BLOCKER_STATES = ['open', 'resolved'] as const
export type WorkOrderBlockerState = (typeof WORK_ORDER_BLOCKER_STATES)[number]

export const WORK_ORDER_BLOCKER_RESOLUTION_KINDS = ['evidence', 'task', 'coverage'] as const
export type WorkOrderBlockerResolutionKind = (typeof WORK_ORDER_BLOCKER_RESOLUTION_KINDS)[number]

/** 一条已知事实：稳定机器码 + 可读说明，可带受影响的 task / criterion。 */
export interface WorkOrderBlockerFact {
  code: string
  message: string
  taskId?: string | null
  criterionId?: string | null
  data?: Record<string, unknown>
}

export type WorkOrderBlockerAlternativeKind =
  | 'retry'
  | 'use_path'
  | 'replan'
  | 'replace'
  | 'reassign'
  | 'reverify'
  | 'request_decision'
  | 'accept_gap'

/** 可执行的替代方案；不使用自然语言判断授权，是否需 CEO 审批显式标在 requiresApproval。 */
export interface WorkOrderBlockerAlternative {
  id: string
  kind: WorkOrderBlockerAlternativeKind
  label: string
  detail: string
  requiresApproval?: boolean
  estimatedCostUsd?: number | null
  criterionIds?: string[]
  taskIds?: string[]
}

/** R4 §8 的 Blocker 逻辑对象 + M5-D 扩展字段（原因、替代方案、关闭验证账本）。 */
export interface WorkOrderBlocker {
  id: string
  projectId: string
  orderId: string
  /** 首次产生这条阻塞的稳定事件标识；同一 sourceEventId 重放不重复建。 */
  sourceEventId: string
  /** 归并到本阻塞的其它源事件标识（同条件合并）。 */
  sourceEventIds: string[]
  sourceTaskId: string | null
  kind: WorkOrderBlockerKind
  facts: WorkOrderBlockerFact[]
  /** 待验证原因 / 当前判断（与 facts 分开）。 */
  reason: string
  criterionIds: string[]
  taskIds: string[]
  owner: string
  /** 最晚决策时间；估时缺失时为 null（未知），不推断。 */
  decideBy: string | null
  nextCheck: string
  state: WorkOrderBlockerState
  /** 同条件合并用的稳定键（open 状态下唯一）。 */
  mergeKey: string
  alternatives: WorkOrderBlockerAlternative[]
  resolutionRef: string | null
  resolutionKind: WorkOrderBlockerResolutionKind | null
  resolutionNote: string | null
  /** 关闭时重算的受影响条件快照。 */
  resolution: Record<string, unknown> | null
  resolvedAt: string | null
  resolvedBy: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateWorkOrderBlockerInput {
  orderId: string
  sourceEventId: string
  kind: WorkOrderBlockerKind
  reason: string
  facts?: WorkOrderBlockerFact[]
  sourceTaskId?: string | null
  criterionIds?: string[]
  taskIds?: string[]
  /** 缺省为工单 ownerId。 */
  owner?: string
  decideBy?: string | null
  nextCheck: string
  alternatives?: WorkOrderBlockerAlternative[]
  /** 缺省由 orderId + kind + criterionIds/taskIds 生成。 */
  mergeKey?: string
}

export interface CreateWorkOrderBlockerResult {
  blocker: WorkOrderBlocker
  /** 新建了一条 blocker。 */
  inserted: boolean
  /** 同条件合并进已有 open blocker（没有新增行）。 */
  merged: boolean
  /** sourceEventId 已经出现过（同事件重放，不新增、不合并）。 */
  duplicateSourceEvent: boolean
}

export interface UpdateWorkOrderBlockerInput {
  blockerId: string
  owner?: string
  decideBy?: string | null
  nextCheck?: string
  reason?: string
  facts?: WorkOrderBlockerFact[]
  criterionIds?: string[]
  taskIds?: string[]
  alternatives?: WorkOrderBlockerAlternative[]
  actor?: string
  at?: string
  note?: string
}

export interface CloseWorkOrderBlockerInput {
  blockerId: string
  /** 被验证的处理证据引用：evidence=证据 id；task=任务 id；coverage=计划补丁/链接等引用。 */
  resolutionRef: string
  resolutionKind: WorkOrderBlockerResolutionKind
  actor?: string
  at?: string
  note?: string
}

export interface WorkOrderBlockerCloseReceipt {
  blocker: WorkOrderBlocker
  evaluation: WorkOrderEvaluation
  coverage: WorkOrderCoverageReport
  affectedCriterionIds: string[]
  /** 受影响任务（来自 blocker.taskIds）；coverage / evaluation 是关闭时重算的完整结果。 */
  affectedTaskIds: string[]
  /** 关闭成功后重算仍为 gap 的条件；成功关闭时为空数组。 */
  remainingGapCriterionIds: string[]
  closedAt: string
}

export interface WorkOrderBlockerSourceEvent {
  sourceEventId: string
  blockerId: string
  kind: WorkOrderBlockerKind
  occurredAt: string
  payload: Record<string, unknown>
  createdAt: string
}

export const WORK_ORDER_BLOCKER_ERROR_CODES = {
  NOT_FOUND: 'WORK_ORDER_BLOCKER_NOT_FOUND',
  INVALID_INPUT: 'WORK_ORDER_BLOCKER_INVALID_INPUT',
  SOURCE_EVENT_CONFLICT: 'WORK_ORDER_BLOCKER_SOURCE_EVENT_CONFLICT',
  RESOLUTION_REQUIRED: 'WORK_ORDER_BLOCKER_RESOLUTION_REQUIRED',
  RESOLUTION_INVALID: 'WORK_ORDER_BLOCKER_RESOLUTION_INVALID',
  GAP_REMAINS: 'WORK_ORDER_BLOCKER_GAP_REMAINS',
  ALREADY_RESOLVED: 'WORK_ORDER_BLOCKER_ALREADY_RESOLVED'
} as const
export type WorkOrderBlockerErrorCode =
  (typeof WORK_ORDER_BLOCKER_ERROR_CODES)[keyof typeof WORK_ORDER_BLOCKER_ERROR_CODES]

export class WorkOrderBlockerError extends Error {
  readonly code: WorkOrderBlockerErrorCode
  readonly details: Record<string, unknown>

  constructor(code: WorkOrderBlockerErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(code + ': ' + message)
    this.name = 'WorkOrderBlockerError'
    this.code = code
    this.details = details
  }
}

// ==================== Manager 确定性复查（PM-10） ====================

/** 缺省复查间隔：没有约定 reviewAt / deadline 时，下一条复查安排在今天之后 24 小时。 */
export const DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 交给 planWorkOrderRecheck 的任务状态切片（既有 tasks 表的只读投影 + reviewFeedback 等）。 */
export interface WorkOrderRecheckTaskState {
  failureTransitionId?: string
  id: string
  title: string
  status: TaskStatus
  parentTaskId: string | null
  dependsOnTaskIds?: string[]
  assignee?: string | null
  estimatedCostUsd?: number | null
  actualCostUsd?: number | null
  reviewFeedback?: string | null
  blockedReason?: string | null
  errorMessage?: string | null
  updatedAt?: string | null
}

/** 验收待复核标记（work_order_acceptance_reviews，未解决的）向复查计划的投影。 */
export interface WorkOrderRecheckEvidenceReview {
  id: string
  code: 'evidence_revoked' | 'evidence_version_changed' | 'baseline_changed' | 'manual'
  criterionId?: string | null
  evidenceId?: string | null
  detail?: string | null
  createdAt?: string | null
}

/** 工单已归属的度量观察，用于判断「数据更新」。 */
export interface WorkOrderRecheckObservation {
  id: string
  criterionId?: string | null
  observedAt?: string | null
  createdAt?: string | null
}

/** 宿主显式登记的外部事实（例如交付被退回、外部数据更新）。 */
export interface WorkOrderRecheckSignal {
  sourceEventId: string
  kind: WorkOrderBlockerKind
  occurredAt?: string
  taskId?: string | null
  criterionIds?: string[]
  reason?: string
  facts?: WorkOrderBlockerFact[]
}

export interface WorkOrderRecheckOrderState {
  id: string
  projectId: string
  ownerId: string
  state: WorkOrderState
  revision: number
  baselineVersion: number
  deadline: string | null
}

/** planWorkOrderRecheck 的全部输入：从 store 读出的同版本状态快照。 */
export interface WorkOrderRecheckInput {
  now: string
  order: WorkOrderRecheckOrderState
  criteria: WorkOrderCriterion[]
  taskLinks: WorkOrderTaskLink[]
  tasks: WorkOrderRecheckTaskState[]
  /** 与当前验收判定同源的有效证据（WorkOrderCoverageEvidence 形状）。 */
  evidence?: WorkOrderCoverageEvidence[]
  evidenceReviews?: WorkOrderRecheckEvidenceReview[]
  observations?: WorkOrderRecheckObservation[]
  openBlockers?: WorkOrderBlocker[]
  /** 已存在的 manager_events eventId（用于合并，不再重复入队）。 */
  knownEventIds?: string[]
  lastRecheckAt?: string | null
  signals?: WorkOrderRecheckSignal[]
  evaluation?: WorkOrderEvaluation | null
}

export interface WorkOrderRecheckCheck {
  checkKey: string
  kind: WorkOrderBlockerKind
  mergeKey: string
  eventKey: string
  sourceEventId: string
  criterionIds: string[]
  taskIds: string[]
  reason: string
  facts: WorkOrderBlockerFact[]
  alternatives: WorkOrderBlockerAlternative[]
  owner: string
  decideBy: string | null
  nextCheck: string
  requiresModel: boolean
  /** 是否应落一条 blocker（recheck_due 只发事件，不新建 blocker）。 */
  createsBlocker: boolean
  /** manager_events 中已经有同一 eventKey（不重复入队）。 */
  alreadyEnqueued: boolean
}

export interface WorkOrderRecheckEventGroup {
  eventKey: string
  mergeKey: string
  kind: WorkOrderBlockerKind
  checkKeys: string[]
  criterionIds: string[]
  taskIds: string[]
  requiresModel: boolean
  alreadyEnqueued: boolean
}

export interface WorkOrderRecheckPlan {
  orderId: string
  projectId: string
  baselineVersion: number
  evaluatedAt: string
  checks: WorkOrderRecheckCheck[]
  /** 本次应做的确定性检查 key 列表（稳定排序）。 */
  expectedChecks: string[]
  events: WorkOrderRecheckEventGroup[]
  /** 按同条件合并后的 manager 事件键（含已存在的）；重复扫描结果稳定。 */
  mergedEventKeys: string[]
  /** 尚未在 manager_events 中的事件键（真正需要入队的）。 */
  newEventKeys: string[]
  affectedCriterionIds: string[]
  affectedTaskIds: string[]
  /** 不受本次阻塞影响、仍可就绪执行的任务（AT-08）。 */
  readyTaskIds: string[]
  blockedTaskIds: string[]
  nextCheckAt: string | null
  requiresModel: boolean
  coverage: WorkOrderCoverageReport
  evaluation: WorkOrderEvaluation | null
}

// ==================== 多上游 / 关键路径（PM-11） ====================

export interface WorkOrderCriticalPathInput {
  orderId: string
  projectId: string
  baselineVersion: number
  ownerId?: string | null
  deadline?: string | null
  criteria: WorkOrderCriterion[]
  taskLinks: WorkOrderTaskLink[]
  tasks: WorkOrderRecheckTaskState[]
  evidence?: WorkOrderCoverageEvidence[]
  now?: string
}

export interface WorkOrderCriticalPath {
  criterionId: string
  required: boolean
  /** 该条件最长的一条贡献链（task ids，从上游到直接任务）。 */
  taskIds: string[]
  length: number
  /** 该条件所有仍可行的贡献链数量（含 direct 与 support）。 */
  viablePathCount: number
  /** 这条链是否仍为可行路径（不把 failed / cancelled 路径当关键路径）。 */
  viable: boolean
  estimatedCostUsd: number | null
  /** 链上每个任务均有有限、非负的成本估算时为 true。 */
  costKnown: boolean
}

export interface WorkOrderCriticalPathAnalysis {
  orderId: string
  baselineVersion: number
  evaluatedAt: string
  byCriterion: WorkOrderCriticalPath[]
  /** 为 2 个及以上必需条件提供上游贡献的任务（多上游共享点）。 */
  sharedUpstreamTaskIds: string[]
  /** 有多条可行上游链的必需条件。 */
  multiUpstreamCriterionIds: string[]
  /** 各条件关键链的并集（仅结构，不是排期；没有时长估延时不得称为日历关键路径）。 */
  criticalTaskIds: string[]
  /** 工期估时：本实现没有任务时长字段，固定为 unknown。 */
  durationKnown: false
  note: string
}
