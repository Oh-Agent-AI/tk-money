/**
 * TK-Money V1.4 R4 M5-B（PM-06–PM-08）：工单覆盖检查、影响与级联模拟的共享契约。
 *
 * 这些类型只描述纯函数结果与可注入的输入；不依赖 node / zod，web 与 node 两个
 * tsconfig 都会编译。证据（WorkOrderCoverageEvidence）由调用方注入：本包不建立
 * 验收快照、不读写 evidence 表，也不会把 task.status === 'done' 当成 verified。
 */
import type { TaskStatus } from './contracts'
import type {
  WorkOrderCriterion,
  WorkOrderCriterionTarget,
  WorkOrderState,
  WorkOrderTaskLink,
  WorkOrderValidationIssue
} from './work-order-contracts'

export const WORK_ORDER_COVERAGE_STATUSES = ['verified', 'covered', 'partial', 'uncovered'] as const
export type WorkOrderCoverageStatus = (typeof WORK_ORDER_COVERAGE_STATUSES)[number]

export const WORK_ORDER_COVERAGE_EVIDENCE_VERDICTS = ['passed', 'failed', 'pending', 'inconclusive'] as const
export type WorkOrderCoverageEvidenceVerdict = (typeof WORK_ORDER_COVERAGE_EVIDENCE_VERDICTS)[number]

/**
 * 可注入的最小证据/已验收结果结构。
 * - 只有 verdict === 'passed' 且仍有效（工单、基线、条件一致，未撤销，未过期）才算 verified。
 * - 本模块不验证证据本身的真实性：调用方必须只传入已经验收/签收的核验依据。
 * - 与当前 baselineVersion 不一致、未知 criterion、已撤销或已过期的记录进入 rejectedEvidence。
 */
export interface WorkOrderCoverageEvidence {
  id: string
  orderId?: string | null
  baselineVersion: number
  criterionId: string
  verdict: WorkOrderCoverageEvidenceVerdict
  taskId?: string | null
  recordedAt?: string | null
  /** ISO 时间；<= now 视为过期，不参与覆盖。 */
  expiresAt?: string | null
  revoked?: boolean
  sourceRef?: string | null
  note?: string | null
}

export interface WorkOrderCoverageTask {
  id: string
  projectId: string
  title: string
  status: TaskStatus
  parentTaskId: string | null
  /** D5 的完整有序上游；旧数据省略时按 parentTaskId 单链读取。 */
  dependsOnTaskIds?: string[]
  /** 含输入隐含边时旧单父写入口必须拒绝，不能借改父项删除输入约束。 */
  hasInputDependencies?: boolean
  /** 多前置由 D5 关系图管理；旧单父补丁入口据此拒绝覆盖整张依赖集合。 */
  dependencyCount?: number
  assignee?: string | null
  estimatedCostUsd?: number | null
  actualCostUsd?: number | null
}

export interface WorkOrderCoverageInput {
  orderId: string
  projectId: string
  baselineVersion: number
  /** 工单负责人；用于观测安排里任务未指派时的责任人兜底。 */
  ownerId?: string | null
  deadline?: string | null
  criteria: WorkOrderCriterion[]
  taskLinks: WorkOrderTaskLink[]
  tasks: WorkOrderCoverageTask[]
  evidence?: WorkOrderCoverageEvidence[]
  /** 判定过期/复查逾期所用的时间；缺省为当前时间。测试应显式传入。 */
  now?: string
}

export type WorkOrderCoverageIssueSeverity = 'error' | 'warning'

export interface WorkOrderCoverageIssue {
  code: string
  severity: WorkOrderCoverageIssueSeverity
  message: string
  criterionId?: string
  taskId?: string
  linkId?: string
  evidenceId?: string
}

export interface WorkOrderCoverageRejectedEvidence {
  evidenceId: string
  code: string
  message: string
}

export type WorkOrderCoveragePathState =
  | 'live'
  | 'waiting'
  | 'blocked'
  | 'done_unverified'
  | 'failed'
  | 'cancelled'

/**
 * 一条从支撑任务（或终端任务自身）通往直接贡献某条件任务的任务链。
 * taskIds 的最后一个为终端任务（其 link.criterionIds 含该条件）。
 */
export interface WorkOrderCoveragePath {
  criterionId: string
  taskIds: string[]
  linkIds: string[]
  terminalTaskId: string
  via: 'direct' | 'support'
  state: WorkOrderCoveragePathState
  viable: boolean
  reason: string
  owner: string | null
  reviewAt: string | null
  estimatedCostUsd: number | null
}

export interface WorkOrderCoverageObservation {
  criterionId: string
  taskId: string
  linkId: string
  owner: string | null
  reviewAt: string
  /** reviewAt 仍在未来、owner 存在且任务未被取消/失败。 */
  active: boolean
  reason: string | null
}

export type WorkOrderCoverageUncertaintyKind = 'schedule' | 'cost'

export interface WorkOrderCoverageUncertainty {
  code: string
  kind: WorkOrderCoverageUncertaintyKind
  message: string
  criterionId?: string
  taskId?: string | null
  /** true 表示该不确定项本身会让 covered 不成立；本包仅把缺数据作为非阻塞告知。 */
  blocking: boolean
}

export interface WorkOrderCriterionCoverage {
  criterionId: string
  statement: string
  required: boolean
  status: WorkOrderCoverageStatus
  /** 必需且 status 为 partial / uncovered。 */
  gap: boolean
  /** 主要判定依据（稳定机器码），如 EVIDENCE_VERIFIED / LIVE_TASK_PATH / NO_COVERAGE_PATH。 */
  reasons: string[]
  verifiedEvidenceIds: string[]
  failedEvidenceIds: string[]
  pendingEvidenceIds: string[]
  rejectedEvidence: WorkOrderCoverageRejectedEvidence[]
  directTaskIds: string[]
  supportTaskIds: string[]
  paths: WorkOrderCoveragePath[]
  observations: WorkOrderCoverageObservation[]
  uncertainties: WorkOrderCoverageUncertainty[]
  remediation: string[]
  target: WorkOrderCriterionTarget
}

export type WorkOrderTaskAvailability =
  | 'ready'
  | 'active'
  | 'waiting'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface WorkOrderTaskAvailabilityEntry {
  taskId: string
  title: string
  status: TaskStatus
  parentTaskId: string | null
  dependsOnTaskIds?: string[]
  availability: WorkOrderTaskAvailability
  reason: string | null
  /** 导致阻塞（cancelled/failed/缺失）的依赖祖先。 */
  blockedByTaskIds: string[]
  /** 仍存活但尚未完成、因而需要等待的上游任务。 */
  waitingOnTaskIds: string[]
  dependencyChain: string[]
}

export interface WorkOrderCoverageSummary {
  requiredTotal: number
  optionalTotal: number
  verified: number
  covered: number
  partial: number
  uncovered: number
  requiredVerified: number
  requiredCovered: number
  requiredPartial: number
  requiredUncovered: number
  requiredGapCount: number
  /** 有有效证据（passed 或 failed）的必需条件数。 */
  evidenceBackedRequired: number
}

export interface WorkOrderCoverageReport {
  orderId: string
  projectId: string
  baselineVersion: number
  evaluatedAt: string
  criteria: WorkOrderCriterionCoverage[]
  gapCriterionIds: string[]
  /** 缺口条件直接相关任务及其依赖后代；无缺口时为空。 */
  affectedTaskIds: string[]
  /** 所有当前可用的可行路径（不含仅凭证据的 verified）。 */
  alternativePaths: WorkOrderCoveragePath[]
  readyTaskIds: string[]
  activeTaskIds: string[]
  blockedTaskIds: string[]
  waitingTaskIds: string[]
  taskAvailability: WorkOrderTaskAvailabilityEntry[]
  uncertainties: WorkOrderCoverageUncertainty[]
  issues: WorkOrderCoverageIssue[]
  summary: WorkOrderCoverageSummary
}

// ==================== Patch / 级联模拟 ====================

export interface CancelTaskOperation {
  type: 'cancel_task'
  taskId: string
  reason?: string | null
}

export interface SkipTaskOperation {
  type: 'skip_task'
  taskId: string
  reason?: string | null
}

export interface ReplaceTaskOperation {
  type: 'replace_task'
  taskId: string
  /** 已存在、同项目、尚未关联、todo 的替代任务；原 link 与 supports 引用转移到它。 */
  replacementTaskId: string
  reason?: string | null
}

export interface SetDependencyOperation {
  type: 'set_dependency'
  taskId: string
  parentTaskId: string | null
  reason?: string | null
}

/** 同批补救：给尚未关联的任务补一条 direct link（不会降低必需条件标准）。 */
export interface LinkTaskOperation {
  type: 'link_task'
  taskId: string
  criterionIds: string[]
  reviewAt?: string | null
  resourceLimit?: string | null
  purposeNote?: string | null
}

export type WorkOrderPatchOperation =
  | CancelTaskOperation
  | SkipTaskOperation
  | ReplaceTaskOperation
  | SetDependencyOperation
  | LinkTaskOperation

export interface WorkOrderPatch {
  orderId: string
  expectedRevision: number
  reason: string
  operations: WorkOrderPatchOperation[]
  actor?: string
}

export interface WorkOrderCoverageStateInput extends WorkOrderCoverageInput {
  revision: number
  state: WorkOrderState
}

export interface WorkOrderPatchBlocker {
  code: WorkOrderCoverageErrorCode
  message: string
  details?: Record<string, unknown>
}

export type WorkOrderPatchChangeKind =
  | 'cancelled'
  | 'skipped'
  | 'replaced'
  /**
   * 蜂群调度 V0.2（2026-12-26）起不再产生：取消一个任务只取消它自己，不再级联取消待开始后代。
   * 保留这个成员与 `cascadedTaskIds` 字段，只为读取旧的审计记录（work_order.coverage_patch_applied）。
   */
  | 'cascaded_cancelled'
  | 'dependency_changed'
  | 'linked'

export interface WorkOrderPatchTaskChange {
  /** 原补丁 operations 数组下标（0 起），用于按操作顺序回放。 */
  operationIndex?: number
  taskId: string
  title: string
  kind: WorkOrderPatchChangeKind
  fromStatus?: TaskStatus
  toStatus?: TaskStatus
  fromParentTaskId?: string | null
  toParentTaskId?: string | null
  causedByTaskId?: string | null
  reason: string
}

export interface WorkOrderPatchLinkChange {
  operationIndex?: number
  kind: 'created' | 'transferred'
  linkId: string
  taskId: string
  fromTaskId?: string
  criterionIds: string[]
}

export interface WorkOrderPatchCostChange {
  beforeEstimatedUsd: number
  afterEstimatedUsd: number
  deltaUsd: number
  tasksWithoutEstimateBefore: string[]
  tasksWithoutEstimateAfter: string[]
  /** 估算不完整（存在未知成本）时不能把数字当成完整成本。 */
  complete: boolean
}

export interface WorkOrderPatchImpact {
  affectedCriterionIds: string[]
  newGapCriterionIds: string[]
  closedGapCriterionIds: string[]
  affectedTaskIds: string[]
  /** 蜂群调度 V0.2 起恒为空数组；字段保留以读旧审计记录与旧模拟结果。 */
  cascadedTaskIds: string[]
  blockedTaskIds: string[]
  readyTaskIds: string[]
  alternativePaths: WorkOrderCoveragePath[]
  uncertainties: WorkOrderCoverageUncertainty[]
  costChange: WorkOrderPatchCostChange
  reviewAtBefore: Record<string, string | null>
  reviewAtAfter: Record<string, string | null>
}

export interface WorkOrderPatchSimulation {
  orderId: string
  projectId: string
  expectedRevision: number
  currentRevision: number
  baselineVersion: number
  allowed: boolean
  blockers: WorkOrderPatchBlocker[]
  rejectionCodes: string[]
  operations: WorkOrderPatchOperation[]
  taskChanges: WorkOrderPatchTaskChange[]
  linkChanges: WorkOrderPatchLinkChange[]
  /** 蜂群调度 V0.2 起恒为空数组；字段保留以读旧审计记录。 */
  cascadedTaskIds: string[]
  affectedTaskIds: string[]
  newGapCriterionIds: string[]
  closedGapCriterionIds: string[]
  before: WorkOrderCoverageReport
  after: WorkOrderCoverageReport
  impact: WorkOrderPatchImpact
}

// ==================== 错误 ====================

export const WORK_ORDER_COVERAGE_ERROR_CODES = {
  NOT_FOUND: 'WORK_ORDER_NOT_FOUND',
  NO_BASELINE: 'WORK_ORDER_NO_BASELINE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  COVERAGE_GAP: 'COVERAGE_GAP',
  PATCH_INVALID: 'WORK_ORDER_PATCH_INVALID',
  PATCH_STATE_INVALID: 'WORK_ORDER_PATCH_STATE_INVALID',
  PATCH_TASK_NOT_FOUND: 'WORK_ORDER_PATCH_TASK_NOT_FOUND',
  PATCH_TASK_STATE_INVALID: 'WORK_ORDER_PATCH_TASK_STATE_INVALID',
  PATCH_TASK_ALREADY_LINKED: 'WORK_ORDER_PATCH_TASK_ALREADY_LINKED',
  PATCH_DEPENDENCY_CYCLE: 'WORK_ORDER_PATCH_DEPENDENCY_CYCLE',
  PATCH_REPLACEMENT_INVALID: 'WORK_ORDER_PATCH_REPLACEMENT_INVALID',
  COVERAGE_INTEGRITY: 'WORK_ORDER_COVERAGE_INTEGRITY'
} as const

export type WorkOrderCoverageErrorCode =
  (typeof WORK_ORDER_COVERAGE_ERROR_CODES)[keyof typeof WORK_ORDER_COVERAGE_ERROR_CODES]

export class WorkOrderCoverageError extends Error {
  readonly code: WorkOrderCoverageErrorCode
  readonly details: Record<string, unknown>
  readonly issues: readonly WorkOrderValidationIssue[]

  constructor(
    code: WorkOrderCoverageErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; issues?: readonly WorkOrderValidationIssue[] } = {}
  ) {
    super(code + ': ' + message)
    this.name = 'WorkOrderCoverageError'
    this.code = code
    this.details = options.details ?? {}
    this.issues = options.issues ?? []
  }
}

export interface WorkOrderCoverageOptions {
  evidence?: readonly WorkOrderCoverageEvidence[]
  now?: string
}

export interface ApplyWorkOrderPatchResult {
  orderId: string
  projectId: string
  previousRevision: number
  revision: number
  baselineVersion: number
  simulation: WorkOrderPatchSimulation
  auditLogId: string
}
