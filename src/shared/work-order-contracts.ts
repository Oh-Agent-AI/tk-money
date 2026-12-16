/**
 * TK-Money V1.4 R4 M5-A — 需求工单共享契约（PM-01–PM-05）。
 *
 * 约定：
 * - 本文件只放类型、常量与纯函数，不依赖 node 内置模块，也不依赖 zod；
 *   tsconfig.node.json 与 tsconfig.web.json 都会编译 src/shared。
 * - 所有结构都是可 JSON 序列化的普通对象，不含 Date / Map / class 实例。
 * - 状态机只表达生命周期；验收结果、证据、归因与进度契约见本文件后半段（PM-12–15）。
 */

// ==================== 状态机 ====================

export const WORK_ORDER_STATES = [
  'draft',
  'clarifying',
  'pending_confirmation',
  'active',
  'paused',
  'in_review',
  'closed',
  'cancelled'
] as const

export type WorkOrderState = (typeof WORK_ORDER_STATES)[number]

/** 所有状态的可达下一状态（R4 §3 生命周期表）。 */
export const WORK_ORDER_TRANSITIONS: Readonly<Record<WorkOrderState, readonly WorkOrderState[]>> = {
  draft: ['clarifying', 'pending_confirmation', 'cancelled'],
  clarifying: ['draft', 'pending_confirmation', 'cancelled'],
  pending_confirmation: ['draft', 'clarifying', 'active', 'cancelled'],
  active: ['paused', 'in_review', 'cancelled'],
  paused: ['active', 'cancelled'],
  in_review: ['active', 'closed', 'cancelled'],
  closed: ['active'],
  cancelled: ['active']
}

export type WorkOrderTransitionAction =
  | 'clarify'
  | 'submit'
  | 'confirm'
  | 'pause'
  | 'resume'
  | 'start_review'
  | 'close'
  | 'cancel'
  | 'reopen'
  | 'return_for_rework'

export const WORK_ORDER_ACTION_TRANSITIONS: Readonly<
  Record<WorkOrderTransitionAction, { from: readonly WorkOrderState[]; to: WorkOrderState }>
> = {
  clarify: { from: ['draft'], to: 'clarifying' },
  submit: { from: ['draft', 'clarifying'], to: 'pending_confirmation' },
  confirm: { from: ['pending_confirmation'], to: 'active' },
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused'], to: 'active' },
  start_review: { from: ['active'], to: 'in_review' },
  close: { from: ['in_review'], to: 'closed' },
  cancel: {
    from: ['draft', 'clarifying', 'pending_confirmation', 'active', 'paused', 'in_review'],
    to: 'cancelled'
  },
  reopen: { from: ['closed', 'cancelled'], to: 'active' },
  /** R4 §3：验收退回或需要补做，in_review → active，保留退回理由及证据。 */
  return_for_rework: { from: ['in_review'], to: 'active' }
}

export function isWorkOrderState(value: unknown): value is WorkOrderState {
  return typeof value === 'string' && (WORK_ORDER_STATES as readonly string[]).includes(value)
}

export function isWorkOrderTransitionAllowed(from: WorkOrderState, to: WorkOrderState): boolean {
  return WORK_ORDER_TRANSITIONS[from].includes(to)
}

// ==================== 核心读取模型 ====================

export interface WorkOrder {
  id: string
  projectId: string
  title: string
  ownerId: string
  state: WorkOrderState
  /** 乐观并发版本：每次状态转换或提案内容修改都 +1。 */
  revision: number
  /** 已确认的基线版本；0 表示尚未确认。 */
  baselineVersion: number
  planId: string | null
  createdAt: string
  updatedAt: string
  confirmedAt: string | null
  lastTransitionAt: string | null
  pausedAt: string | null
  closedAt: string | null
  cancelledAt: string | null
}

export interface WorkOrderOriginalRef {
  /** 原话引用。 */
  quote: string
  sourceKind?: 'chat' | 'message' | 'document' | 'manual' | 'other'
  sourceId?: string | null
  capturedAt?: string | null
}

export interface WorkOrderIntent {
  /** 原始意图摘要。 */
  summary: string
  /** 预期结果（CEO 可判断是否做成的结果描述）。 */
  expectedOutcome: string
}

export type WorkOrderConstraintKind = 'forbidden' | 'budget' | 'deadline' | 'scope' | 'policy' | 'other'

export interface WorkOrderConstraint {
  id: string
  kind: WorkOrderConstraintKind
  statement: string
}

export const WORK_ORDER_CRITERION_KINDS = ['number', 'boolean', 'artifact', 'manual'] as const
export type WorkOrderCriterionKind = (typeof WORK_ORDER_CRITERION_KINDS)[number]

export const WORK_ORDER_CRITERION_OPERATORS = ['gte', 'gt', 'lte', 'lt', 'eq', 'between'] as const
export type WorkOrderCriterionOperator = (typeof WORK_ORDER_CRITERION_OPERATORS)[number]

export interface WorkOrderNumericTarget {
  kind: 'number'
  operator: WorkOrderCriterionOperator
  value: number
  /** between 时必填，且必须大于 value。 */
  max?: number
  unit: string
}

export interface WorkOrderBooleanTarget {
  kind: 'boolean'
  expected: boolean
}

export interface WorkOrderArtifactTarget {
  kind: 'artifact'
  deliverable: string
}

export interface WorkOrderManualTarget {
  kind: 'manual'
  description: string
}

export type WorkOrderCriterionTarget =
  | WorkOrderNumericTarget
  | WorkOrderBooleanTarget
  | WorkOrderArtifactTarget
  | WorkOrderManualTarget

/** 统计划分的半开区间 [start, end)。 */
export interface WorkOrderCriterionWindow {
  start: string
  end: string
  timezone: string
}

export interface WorkOrderCriterion {
  id: string
  statement: string
  required: boolean
  /** 核验方法；必需项必须非空。 */
  method: string
  scope: string
  source: string
  target: WorkOrderCriterionTarget
  window: WorkOrderCriterionWindow | null
  /** 核验人 / 验收责任方；必需项必须非空。 */
  verifier: string
  /** 参考分权重（缺省 1）。只影响 referenceScore，不参与正式验收是否通过的判定。 */
  weight?: number
}

export interface WorkOrderBaseline {
  orderId: string
  /** 从 1 开始，追加式：已有版本不可覆写。 */
  version: number
  projectId: string
  title: string
  ownerId: string
  originalRef: WorkOrderOriginalRef
  intent: WorkOrderIntent
  constraints: WorkOrderConstraint[]
  criteria: WorkOrderCriterion[]
  planId: string | null
  deadline: string | null
  timezone: string | null
  pendingAuthorizations: string[]
  approvedBy: string
  approvedAt: string
  sourceProposalId: string | null
  createdAt: string
}

export type WorkOrderProposalStatus = 'draft' | 'pending_confirmation' | 'confirmed' | 'superseded' | 'cancelled'

export interface WorkOrderProposalContent {
  title: string
  ownerId: string
  planId: string | null
  originalRef: WorkOrderOriginalRef
  intent: WorkOrderIntent
  constraints: WorkOrderConstraint[]
  criteria: WorkOrderCriterion[]
  deadline: string | null
  timezone: string | null
  pendingAuthorizations: string[]
  notes: string | null
}

export interface WorkOrderProposal {
  id: string
  orderId: string
  projectId: string
  status: WorkOrderProposalStatus
  /** 本提案确认后写入的基线版本；初始提案为 1，基线改版为当前 +1。 */
  targetBaselineVersion: number
  content: WorkOrderProposalContent
  contentHash: string
  createdAt: string
  updatedAt: string
  submittedAt: string | null
  confirmedAt: string | null
  confirmedBy: string | null
}

export const WORK_ORDER_LINK_PURPOSES = ['direct', 'support', 'exploration'] as const
export type WorkOrderLinkPurpose = (typeof WORK_ORDER_LINK_PURPOSES)[number]

/**
 * 正式任务对工单基线的贡献声明。
 * - direct：必须列 criterionIds（直接支持验收条件）。
 * - support：必须列下游任务 supports 并说明用途 purposeNote。
 * - exploration：必须写 question 与 stopCondition（有界探索，可不预设下游或 KR）。
 */
export interface WorkOrderTaskLink {
  id: string
  taskId: string
  orderId: string
  projectId: string
  baselineVersion: number
  purpose: WorkOrderLinkPurpose
  criterionIds: string[]
  supports: string[]
  purposeNote: string
  question: string | null
  stopCondition: string | null
  reviewAt: string | null
  resourceLimit: string | null
  createdAt: string
  updatedAt: string
}

/** R4 §8 的逻辑名 TaskLink 与本实现的工作工单作用域类型相同。 */
export type TaskLink = WorkOrderTaskLink

export interface WorkOrderTransitionRecord {
  orderId: string
  seq: number
  action: WorkOrderTransitionAction
  fromState: WorkOrderState
  toState: WorkOrderState
  fromRevision: number
  toRevision: number
  baselineVersion: number
  actor: string
  reason: string | null
  metadata: Record<string, unknown>
  createdAt: string
}

export interface WorkOrderConfirmationReceipt {
  requestId: string
  orderId: string
  proposalId: string
  projectId: string
  state: WorkOrderState
  revision: number
  baselineVersion: number
  confirmedBy: string
  confirmedAt: string
  criterionIds: string[]
  planId: string | null
}

export interface WorkOrderSummaryCounts {
  criteriaTotal: number
  criteriaRequired: number
  criteriaOptional: number
  taskLinks: number
  directLinks: number
  supportLinks: number
  explorationLinks: number
  linkedTasks: number
  pendingProposals: number
}

export interface WorkOrderSummaryTimestamps {
  createdAt: string
  updatedAt: string
  confirmedAt: string | null
  lastTransitionAt: string | null
  pausedAt: string | null
  closedAt: string | null
  cancelledAt: string | null
}

/**
 * getOrderSummary 的单次一致读取结果：order / baseline / criteria / taskLinks
 * 全部属于同一个 baselineVersion；缺失基线时为 0 与空数组。
 */
export interface WorkOrderSummary {
  orderId: string
  projectId: string
  title: string
  ownerId: string
  state: WorkOrderState
  revision: number
  baselineVersion: number
  planId: string | null
  order: WorkOrder
  baseline: WorkOrderBaseline | null
  criteria: WorkOrderCriterion[]
  taskLinks: WorkOrderTaskLink[]
  counts: WorkOrderSummaryCounts
  timestamps: WorkOrderSummaryTimestamps
  pendingProposal: WorkOrderProposal | null
  /** PM-12–PM-15：同版本的缺数判定、证据覆盖与参考分；尚未确认基线时为 null。 */
  progress: WorkOrderEvaluation | null
  /** PM-15：最新验收快照与待复核状态；尚未签收时为 null。 */
  acceptance: WorkOrderAcceptanceState | null
}

/** Worker 上下文里的条件差距。M5-A 没有验收/度量，因此永远是未知，不能当作 0 或通过。 */
export interface WorkerCriterionGap {
  criterionId: string
  status: 'unknown'
  currentValue: null
  target: WorkOrderCriterionTarget
  note: string
}

export interface WorkerWorkOrderContext {
  taskId: string
  taskTitle: string
  taskStatus: string
  orderId: string
  orderState: WorkOrderState
  orderRevision: number
  baselineVersion: number
  intentSummary: string
  expectedOutcome: string
  constraints: WorkOrderConstraint[]
  criteria: WorkOrderCriterion[]
  gaps: WorkerCriterionGap[]
  contribution: {
    purpose: WorkOrderLinkPurpose
    criterionIds: string[]
    supports: string[]
    purposeNote: string
    question: string | null
    stopCondition: string | null
    reviewAt: string | null
    resourceLimit: string | null
  }
  downstream: Array<{ taskId: string; title: string; status: string }>
  upstream: {
    baselineVersion: number
    baselineApprovedAt: string
    inputRefs: string[]
    inputVersion: string | null
    artifactIds: string[]
    artifacts: Array<{ id: string; versionNo: number; sha256: string }>
    lastRunId: string | null
    lastRunStatus: string | null
  }
  /** 文档、网页与模型建议不授予权限；执行前仍按授权校验。 */
  authorizationNotice: string
  assembledAt: string
}

// ==================== 验收、缺数与归因（PM-12–PM-15） ====================

export const WORK_ORDER_CRITERION_RESULT_STATUSES = ['pending', 'unknown', 'passed', 'failed'] as const
export type WorkOrderCriterionResultStatus = (typeof WORK_ORDER_CRITERION_RESULT_STATUSES)[number]

/**
 * 工单汇总结果。与 §3 的「进行中、待核验、已达成、部分达成、未达成、无法核验」一一对应：
 * in_progress / pending_verification / achieved / partial / not_achieved / unverifiable。
 */
export const WORK_ORDER_EVALUATION_OUTCOMES = [
  'in_progress',
  'pending_verification',
  'achieved',
  'partial',
  'not_achieved',
  'unverifiable'
] as const
export type WorkOrderEvaluationOutcome = (typeof WORK_ORDER_EVALUATION_OUTCOMES)[number]

/** 签收时 CEO 选择的最终结论：已达成 / 部分达成 / 未达成 / 无法核验。 */
export const WORK_ORDER_ACCEPTANCE_VERDICTS = ['achieved', 'partial', 'not_achieved', 'unverifiable'] as const
export type WorkOrderAcceptanceVerdict = (typeof WORK_ORDER_ACCEPTANCE_VERDICTS)[number]

export const WORK_ORDER_EVALUATION_ISSUE_CODES = [
  'EVIDENCE_MISSING',
  'SCOPE_MISMATCH',
  'TARGET_NOT_MET',
  'EVIDENCE_REVOKED',
  'EVIDENCE_INVALID',
  'MANUAL_VERIFIER_MISMATCH',
  'ARTIFACT_NOT_VERIFIED',
  'CHECKS_INCOMPLETE',
  'UNRESOLVED_DISPUTE'
] as const
export type WorkOrderEvaluationIssueCode = (typeof WORK_ORDER_EVALUATION_ISSUE_CODES)[number]

export type WorkOrderCriterionResultCode =
  | 'TARGET_MET'
  | 'TARGET_NOT_MET'
  | 'EVIDENCE_MISSING'
  | 'SCOPE_MISMATCH'
  | 'EVIDENCE_REVOKED'
  | 'EVIDENCE_INVALID'
  | 'MANUAL_VERIFIER_MISMATCH'
  | 'ARTIFACT_NOT_VERIFIED'

/** 单条件判定。任何非 passed 的必需条件都不能签收 achieved。 */
export interface WorkOrderCriterionResult {
  criterionId: string
  statement: string
  required: boolean
  target: WorkOrderCriterionTarget
  weight: number
  status: WorkOrderCriterionResultStatus
  actualValue: number | boolean | string | null
  unit: string | null
  evidenceId: string | null
  evidenceHash: string | null
  evidenceVersion: number | null
  query: Record<string, unknown> | null
  observedAt: string | null
  signedBy: string | null
  evaluatedAt: string
  code: WorkOrderCriterionResultCode | null
  action: string | null
  retryable: boolean | null
  reason: string | null
  /** 参考分：passed=1，failed=0，其余 null。不可用于正式签收。 */
  score: number | null
}

/** 失败响应附的具体条件、可恢复动作与是否允许重试（R4 §8）。 */
export interface WorkOrderEvaluationIssue {
  code: WorkOrderEvaluationIssueCode
  /** 条件 id；权限成本核对或争议等非条件阻塞为 null。 */
  condition: string | null
  message: string
  action: string
  retryable: boolean
}

/** 参考分与正式验收分离：只对有确定结果的条件按权重平均（与 scoreObjective 同一口径）。 */
export interface WorkOrderReferenceScore {
  score: number | null
  evaluatedCount: number
  missingDataCount: number
  note: string
  items: Array<{ criterionId: string; weight: number; score: number | null }>
}

export interface WorkOrderAcceptanceChecks {
  permissionsVerified: boolean
  costsVerified: boolean
  note?: string | null
}

export interface WorkOrderEvaluation {
  orderId: string
  baselineVersion: number
  state: WorkOrderState
  evaluatedAt: string
  outcome: WorkOrderEvaluationOutcome
  results: WorkOrderCriterionResult[]
  issues: WorkOrderEvaluationIssue[]
  criteriaTotal: number
  criteriaRequired: number
  criteriaOptional: number
  passedCount: number
  failedCount: number
  pendingCount: number
  unknownCount: number
  requiredPassedCount: number
  requiredFailedCount: number
  requiredPendingCount: number
  requiredUnknownCount: number
  /** 有有效核验依据（passed 或 failed 均可）的必需条件数 / 全部必需条件数。 */
  coveredRequiredCount: number
  requiredEvidenceCoverage: number
  coveredCount: number
  evidenceCoverage: number
  referenceScore: WorkOrderReferenceScore
  checks: WorkOrderAcceptanceChecks
  openDisputeIds: string[]
  canSignAchieved: boolean
  /** 结合当前结果与理由后允许选择的结案结论。 */
  closableVerdicts: WorkOrderAcceptanceVerdict[]
}

export type WorkOrderEvidenceStatus = 'active' | 'revoked' | 'superseded'

export interface WorkOrderEvidence {
  id: string
  orderId: string
  projectId: string
  baselineVersion: number
  criterionId: string
  version: number
  sourceEventKey: string
  kind: WorkOrderCriterionKind
  evidenceHash: string
  scope: string
  source: string
  unit: string | null
  window: WorkOrderCriterionWindow | null
  query: Record<string, unknown>
  actualValue: number | boolean | string | null
  artifactId: string | null
  signedBy: string
  observedAt: string
  note: string | null
  status: WorkOrderEvidenceStatus
  revokedAt: string | null
  revokedBy: string | null
  revocationReason: string | null
  supersededBy: string | null
  createdAt: string
  updatedAt: string
}

export type WorkOrderMetricAttribution = 'pending_attribution' | 'attributed'

export interface WorkOrderMetricObservation {
  id: string
  projectId: string
  orderId: string | null
  criterionId: string | null
  sourceEventKey: string
  metricKey: string
  value: number
  unit: string
  observedAt: string
  windowStart: string | null
  windowEnd: string | null
  attribution: WorkOrderMetricAttribution
  source: string
  sourceRef: string | null
  payload: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface WorkOrderMetricSummary {
  orderId: string
  metricKey: string | null
  criterionId: string | null
  /** count=0 时为 null（缺失），不是 0；有记录且值为 0 时才是 0。 */
  value: number | null
  count: number
  hasData: boolean
  unit: string | null
  firstObservedAt: string | null
  lastObservedAt: string | null
  observationIds: string[]
}

export interface WorkOrderAcceptanceEvidenceRef {
  criterionId: string
  evidenceId: string
  evidenceHash: string
  evidenceVersion: number
}

export type WorkOrderAcceptanceReviewCode =
  | 'evidence_revoked'
  | 'evidence_version_changed'
  | 'baseline_changed'
  | 'manual'

export interface WorkOrderAcceptanceReview {
  id: string
  acceptanceId: string
  orderId: string
  code: WorkOrderAcceptanceReviewCode
  detail: string | null
  evidenceId: string | null
  notifiedTo: string | null
  createdAt: string
  resolvedAt: string | null
  resolvedBy: string | null
  resolution: string | null
}

/** 已签收的验收快照。只追加，不可改写；待复核标记来自 work_order_acceptance_reviews。 */
export interface WorkOrderAcceptanceSnapshot {
  id: string
  orderId: string
  projectId: string
  baselineVersion: number
  verdict: WorkOrderAcceptanceVerdict
  results: WorkOrderCriterionResult[]
  evidenceRefs: WorkOrderAcceptanceEvidenceRef[]
  checks: WorkOrderAcceptanceChecks
  signedBy: string
  signedAt: string
  reason: string | null
  snapshotHash: string
  createdAt: string
  needsReview: boolean
  reviewCodes: WorkOrderAcceptanceReviewCode[]
}

export interface WorkOrderAcceptanceState {
  orderId: string
  acceptance: WorkOrderAcceptanceSnapshot | null
  needsReview: boolean
  openReviews: WorkOrderAcceptanceReview[]
  reviewCount: number
}

export interface WorkOrderAcceptanceReceipt {
  order: WorkOrder
  acceptance: WorkOrderAcceptanceSnapshot
}

export interface WorkOrderAcceptanceDispute {
  id: string
  orderId: string
  criterionId: string | null
  required: boolean
  statement: string
  raisedBy: string
  status: 'open' | 'resolved'
  createdAt: string
  resolvedAt: string | null
  resolvedBy: string | null
  resolution: string | null
}

/** 已签收结论的独立计数（按每个工单的最新签收快照统计）。 */
export interface WorkOrderAcceptanceVerdictCounts {
  achieved: number
  partial: number
  not_achieved: number
  unverifiable: number
  total: number
}

// ==================== 校验 ====================

export interface WorkOrderValidationIssue {
  path: string
  code: string
  message: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isIsoDate(value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false
  return Number.isFinite(Date.parse(value))
}

function pushRequired(issues: WorkOrderValidationIssue[], path: string, label: string): void {
  issues.push({ path, code: 'WORK_ORDER_FIELD_REQUIRED', message: label + ' 不能为空' })
}

export function validateWorkOrderCriterionTarget(
  value: unknown,
  path = 'target'
): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (!isRecord(value)) {
    issues.push({ path, code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '条件目标必须是对象' })
    return issues
  }
  const kind = value.kind
  if (kind === 'number') {
    if (typeof value.operator !== 'string' || !(WORK_ORDER_CRITERION_OPERATORS as readonly string[]).includes(value.operator)) {
      issues.push({ path: path + '.operator', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '数值目标的比较操作符无效' })
    }
    if (typeof value.value !== 'number' || !Number.isFinite(value.value)) {
      issues.push({ path: path + '.value', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '数值目标的 value 必须是有限数字' })
    }
    if (!isNonEmptyString(value.unit)) {
      pushRequired(issues, path + '.unit', '数值目标的单位 unit')
    }
    if (value.operator === 'between') {
      if (typeof value.max !== 'number' || !Number.isFinite(value.max)) {
        issues.push({ path: path + '.max', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: 'between 目标必须提供有限数字 max' })
      } else if (typeof value.value === 'number' && Number.isFinite(value.value) && value.max <= value.value) {
        issues.push({ path: path + '.max', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: 'between 目标的 max 必须大于 value' })
      }
    } else if (value.max !== undefined && value.max !== null) {
      issues.push({ path: path + '.max', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '只有 between 目标可以设置 max' })
    }
    return issues
  }
  if (kind === 'boolean') {
    if (typeof value.expected !== 'boolean') {
      issues.push({ path: path + '.expected', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '布尔目标必须提供 expected 布尔值' })
    }
    return issues
  }
  if (kind === 'artifact') {
    if (!isNonEmptyString(value.deliverable)) {
      pushRequired(issues, path + '.deliverable', '交付物目标的 deliverable')
    }
    return issues
  }
  if (kind === 'manual') {
    if (!isNonEmptyString(value.description)) {
      pushRequired(issues, path + '.description', '人工目标的 description')
    }
    return issues
  }
  issues.push({ path: path + '.kind', code: 'WORK_ORDER_CRITERION_TARGET_INVALID', message: '条件目标 kind 必须是 number / boolean / artifact / manual' })
  return issues
}

export function validateWorkOrderCriterionWindow(
  value: unknown,
  path = 'window'
): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (value === null || value === undefined) return issues
  if (!isRecord(value)) {
    issues.push({ path, code: 'WORK_ORDER_CRITERION_WINDOW_INVALID', message: '条件窗口必须是对象或 null' })
    return issues
  }
  if (!isIsoDate(value.start)) {
    issues.push({ path: path + '.start', code: 'WORK_ORDER_CRITERION_WINDOW_INVALID', message: '窗口 start 必须是可解析的 ISO 时间' })
  }
  if (!isIsoDate(value.end)) {
    issues.push({ path: path + '.end', code: 'WORK_ORDER_CRITERION_WINDOW_INVALID', message: '窗口 end 必须是可解析的 ISO 时间' })
  }
  if (isIsoDate(value.start) && isIsoDate(value.end) && Date.parse(value.end as string) <= Date.parse(value.start as string)) {
    issues.push({ path: path + '.end', code: 'WORK_ORDER_CRITERION_WINDOW_INVALID', message: '窗口必须是半开区间且 end 晚于 start' })
  }
  if (!isNonEmptyString(value.timezone)) {
    pushRequired(issues, path + '.timezone', '窗口的时区 timezone')
  }
  return issues
}

export function validateWorkOrderCriterion(
  value: unknown,
  path = 'criterion'
): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (!isRecord(value)) {
    issues.push({ path, code: 'WORK_ORDER_CRITERION_INVALID', message: '条件必须是对象' })
    return issues
  }
  if (!isNonEmptyString(value.id)) pushRequired(issues, path + '.id', '条件 id')
  if (!isNonEmptyString(value.statement)) pushRequired(issues, path + '.statement', '条件描述 statement')
  if (typeof value.required !== 'boolean') {
    issues.push({ path: path + '.required', code: 'WORK_ORDER_CRITERION_INVALID', message: 'required 必须是布尔值' })
  }
  const required = value.required === true
  if (typeof value.method !== 'string' || (required && value.method.trim() === '')) {
    issues.push({
      path: path + '.method',
      code: 'WORK_ORDER_CRITERION_METHOD_REQUIRED',
      message: '必需条件必须提供非空核验方法 method'
    })
  }
  if (typeof value.verifier !== 'string' || (required && value.verifier.trim() === '')) {
    issues.push({
      path: path + '.verifier',
      code: 'WORK_ORDER_CRITERION_VERIFIER_REQUIRED',
      message: '必需条件必须提供非空核验方 verifier'
    })
  }
  if (!isNonEmptyString(value.scope)) pushRequired(issues, path + '.scope', '条件范围 scope')
  if (!isNonEmptyString(value.source)) pushRequired(issues, path + '.source', '条件来源 source')
  if (value.weight !== undefined) {
    if (typeof value.weight !== 'number' || !Number.isFinite(value.weight) || value.weight <= 0) {
      issues.push({ path: path + '.weight', code: 'WORK_ORDER_CRITERION_INVALID', message: '参考分权重 weight 必须是正有限数' })
    }
  }
  issues.push(...validateWorkOrderCriterionTarget(value.target, path + '.target'))
  issues.push(...validateWorkOrderCriterionWindow(value.window, path + '.window'))
  return issues
}

export function validateWorkOrderConstraints(value: unknown): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (value === undefined) return issues
  if (!Array.isArray(value)) {
    issues.push({ path: 'constraints', code: 'WORK_ORDER_CONSTRAINT_INVALID', message: 'constraints 必须是数组' })
    return issues
  }
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    const path = 'constraints[' + index + ']'
    if (!isRecord(entry)) {
      issues.push({ path, code: 'WORK_ORDER_CONSTRAINT_INVALID', message: '约束必须是对象' })
      return
    }
    if (!isNonEmptyString(entry.id)) pushRequired(issues, path + '.id', '约束 id')
    else if (seen.has(entry.id)) {
      issues.push({ path: path + '.id', code: 'WORK_ORDER_CONSTRAINT_DUPLICATE_ID', message: '约束 id 重复: ' + entry.id })
    } else seen.add(entry.id)
    if (typeof entry.kind !== 'string' || !['forbidden', 'budget', 'deadline', 'scope', 'policy', 'other'].includes(entry.kind)) {
      issues.push({ path: path + '.kind', code: 'WORK_ORDER_CONSTRAINT_INVALID', message: '约束 kind 无效' })
    }
    if (!isNonEmptyString(entry.statement)) pushRequired(issues, path + '.statement', '约束描述 statement')
  })
  return issues
}

export function validateWorkOrderCriteria(value: unknown): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (!Array.isArray(value)) {
    issues.push({ path: 'criteria', code: 'WORK_ORDER_CRITERIA_INVALID', message: 'criteria 必须是数组' })
    return issues
  }
  if (value.length === 0) {
    issues.push({ path: 'criteria', code: 'WORK_ORDER_CRITERIA_EMPTY', message: '工单至少需要一条可验证条件' })
  }
  const seen = new Set<string>()
  let requiredCount = 0
  value.forEach((entry, index) => {
    const path = 'criteria[' + index + ']'
    issues.push(...validateWorkOrderCriterion(entry, path))
    if (isRecord(entry) && typeof entry.id === 'string') {
      if (seen.has(entry.id)) {
        issues.push({ path: path + '.id', code: 'WORK_ORDER_CRITERION_DUPLICATE_ID', message: '条件 id 重复: ' + entry.id })
      }
      seen.add(entry.id)
      if (entry.required === true) requiredCount += 1
    }
  })
  if (value.length > 0 && requiredCount === 0) {
    issues.push({ path: 'criteria', code: 'WORK_ORDER_REQUIRED_CRITERION_MISSING', message: '工单至少需要一条必需条件' })
  }
  return issues
}

export function validateWorkOrderProposalContent(value: unknown): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (!isRecord(value)) {
    issues.push({ path: 'content', code: 'WORK_ORDER_PROPOSAL_INVALID', message: '提案内容必须是对象' })
    return issues
  }
  if (!isNonEmptyString(value.title)) pushRequired(issues, 'title', '标题 title')
  if (!isNonEmptyString(value.ownerId)) pushRequired(issues, 'ownerId', '负责人 ownerId')
  if (!isRecord(value.intent)) {
    issues.push({ path: 'intent', code: 'WORK_ORDER_INTENT_INVALID', message: 'intent 必须是对象' })
  } else {
    if (!isNonEmptyString(value.intent.summary)) pushRequired(issues, 'intent.summary', '原始意图摘要')
    if (!isNonEmptyString(value.intent.expectedOutcome)) pushRequired(issues, 'intent.expectedOutcome', '预期结果')
  }
  if (!isRecord(value.originalRef)) {
    issues.push({ path: 'originalRef', code: 'WORK_ORDER_ORIGINAL_REF_INVALID', message: 'originalRef 必须是对象' })
  } else if (!isNonEmptyString(value.originalRef.quote)) {
    pushRequired(issues, 'originalRef.quote', '原话引用')
  }
  issues.push(...validateWorkOrderConstraints(value.constraints))
  issues.push(...validateWorkOrderCriteria(value.criteria))
  if (value.deadline !== null && value.deadline !== undefined && !isIsoDate(value.deadline)) {
    issues.push({ path: 'deadline', code: 'WORK_ORDER_DEADLINE_INVALID', message: 'deadline 必须是 ISO 时间或 null' })
  }
  if (value.timezone !== null && value.timezone !== undefined && typeof value.timezone !== 'string') {
    issues.push({ path: 'timezone', code: 'WORK_ORDER_TIMEZONE_INVALID', message: 'timezone 必须是字符串或 null' })
  }
  if (value.pendingAuthorizations !== undefined) {
    if (!Array.isArray(value.pendingAuthorizations) || value.pendingAuthorizations.some((entry) => typeof entry !== 'string')) {
      issues.push({ path: 'pendingAuthorizations', code: 'WORK_ORDER_PENDING_AUTHORIZATIONS_INVALID', message: 'pendingAuthorizations 必须是字符串数组' })
    }
  }
  if (value.planId !== undefined && value.planId !== null && typeof value.planId !== 'string') {
    issues.push({ path: 'planId', code: 'WORK_ORDER_PLAN_ID_INVALID', message: 'planId 必须是字符串或 null' })
  }
  return issues
}

export interface WorkOrderTaskLinkShape {
  purpose: unknown
  criterionIds?: unknown
  supports?: unknown
  purposeNote?: unknown
  question?: unknown
  stopCondition?: unknown
  reviewAt?: unknown
  resourceLimit?: unknown
}

/** 纯形态校验（交叉引用、同项目与环路由 db work-orders 服务在事务里校验）。 */
export function validateWorkOrderTaskLinkShape(input: WorkOrderTaskLinkShape): WorkOrderValidationIssue[] {
  const issues: WorkOrderValidationIssue[] = []
  if (typeof input.purpose !== 'string' || !(WORK_ORDER_LINK_PURPOSES as readonly string[]).includes(input.purpose)) {
    issues.push({ path: 'purpose', code: 'WORK_ORDER_TASK_LINK_INVALID', message: 'purpose 必须是 direct / support / exploration' })
    return issues
  }
  const stringArray = (value: unknown, path: string): string[] => {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((entry) => !isNonEmptyString(entry))) {
      issues.push({ path, code: 'WORK_ORDER_TASK_LINK_INVALID', message: path + ' 必须是非空字符串数组' })
      return []
    }
    return value as string[]
  }
  const criterionIds = stringArray(input.criterionIds, 'criterionIds')
  const supports = stringArray(input.supports, 'supports')
  if (input.purpose === 'direct' && criterionIds.length === 0) {
    issues.push({ path: 'criterionIds', code: 'WORK_ORDER_TASK_LINK_DIRECT_REQUIRES_CRITERIA', message: 'direct 任务必须列出所支持的 criterionIds' })
  }
  if (input.purpose === 'support') {
    if (supports.length === 0) {
      issues.push({ path: 'supports', code: 'WORK_ORDER_TASK_LINK_SUPPORT_REQUIRES_DOWNSTREAM', message: 'support 任务必须引用下游任务 supports' })
    }
    if (!isNonEmptyString(input.purposeNote)) {
      issues.push({ path: 'purposeNote', code: 'WORK_ORDER_TASK_LINK_SUPPORT_REQUIRES_PURPOSE', message: 'support 任务必须说明用途 purposeNote' })
    }
  }
  if (input.purpose === 'exploration') {
    if (!isNonEmptyString(input.question)) {
      issues.push({ path: 'question', code: 'WORK_ORDER_TASK_LINK_EXPLORATION_REQUIRES_QUESTION', message: '探索任务必须写明研究问题 question' })
    }
    if (!isNonEmptyString(input.stopCondition)) {
      issues.push({ path: 'stopCondition', code: 'WORK_ORDER_TASK_LINK_EXPLORATION_REQUIRES_STOP_CONDITION', message: '探索任务必须写明停止条件 stopCondition' })
    }
  }
  if (input.reviewAt !== undefined && input.reviewAt !== null && !isIsoDate(input.reviewAt)) {
    issues.push({ path: 'reviewAt', code: 'WORK_ORDER_TASK_LINK_INVALID', message: 'reviewAt 必须是 ISO 时间或 null' })
  }
  if (input.resourceLimit !== undefined && input.resourceLimit !== null && typeof input.resourceLimit !== 'string') {
    issues.push({ path: 'resourceLimit', code: 'WORK_ORDER_TASK_LINK_INVALID', message: 'resourceLimit 必须是字符串或 null' })
  }
  return issues
}

// ==================== 错误码 ====================

export const WORK_ORDER_ERROR_CODES = {
  INVALID_INPUT: 'WORK_ORDER_INVALID_INPUT',
  NOT_FOUND: 'WORK_ORDER_NOT_FOUND',
  PROPOSAL_NOT_FOUND: 'WORK_ORDER_PROPOSAL_NOT_FOUND',
  PROPOSAL_NOT_PENDING: 'WORK_ORDER_PROPOSAL_NOT_PENDING',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  INVALID_TRANSITION: 'WORK_ORDER_INVALID_TRANSITION',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  CROSS_PROJECT_REFERENCE: 'CROSS_PROJECT_REFERENCE',
  CRITERION_INVALID: 'WORK_ORDER_CRITERION_INVALID',
  CRITERION_NOT_FOUND: 'WORK_ORDER_CRITERION_NOT_FOUND',
  TASK_NOT_FOUND: 'WORK_ORDER_TASK_NOT_FOUND',
  TASK_LINK_INVALID: 'WORK_ORDER_TASK_LINK_INVALID',
  TASK_ALREADY_LINKED: 'WORK_ORDER_TASK_ALREADY_LINKED',
  TASK_LINK_CYCLE: 'WORK_ORDER_TASK_LINK_CYCLE',
  BASELINE_VERSION_CONFLICT: 'WORK_ORDER_BASELINE_VERSION_CONFLICT',
  NO_BASELINE: 'WORK_ORDER_NO_BASELINE',
  ORDER_NOT_LINKABLE: 'WORK_ORDER_ORDER_NOT_LINKABLE',
  CONTENT_HASH_MISMATCH: 'WORK_ORDER_CONTENT_HASH_MISMATCH',
  // PM-12–PM-15：缺数、口径不符、证据与验收签收
  EVIDENCE_MISSING: 'EVIDENCE_MISSING',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  EVIDENCE_NOT_FOUND: 'WORK_ORDER_EVIDENCE_NOT_FOUND',
  EVIDENCE_CONFLICT: 'WORK_ORDER_EVIDENCE_CONFLICT',
  EVIDENCE_INVALID: 'WORK_ORDER_EVIDENCE_INVALID',
  ACCEPTANCE_CHECKS_REQUIRED: 'WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED',
  ACCEPTANCE_DISPUTE_OPEN: 'WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN',
  ACCEPTANCE_VERDICT_NOT_ALLOWED: 'WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED',
  ACCEPTANCE_REASON_REQUIRED: 'WORK_ORDER_ACCEPTANCE_REASON_REQUIRED',
  ACCEPTANCE_NOT_FOUND: 'WORK_ORDER_ACCEPTANCE_NOT_FOUND',
  DISPUTE_NOT_FOUND: 'WORK_ORDER_DISPUTE_NOT_FOUND',
  OBSERVATION_CONFLICT: 'WORK_ORDER_OBSERVATION_CONFLICT',
  OBSERVATION_NOT_FOUND: 'WORK_ORDER_OBSERVATION_NOT_FOUND',
  REVIEW_NOT_FOUND: 'WORK_ORDER_ACCEPTANCE_REVIEW_NOT_FOUND'
} as const

export type WorkOrderErrorCode = (typeof WORK_ORDER_ERROR_CODES)[keyof typeof WORK_ORDER_ERROR_CODES]

export class WorkOrderError extends Error {
  readonly code: WorkOrderErrorCode
  readonly details: Record<string, unknown>
  readonly issues: readonly WorkOrderValidationIssue[]

  constructor(
    code: WorkOrderErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; issues?: readonly WorkOrderValidationIssue[] } = {}
  ) {
    super(code + ': ' + message)
    this.name = 'WorkOrderError'
    this.code = code
    this.details = options.details ?? {}
    this.issues = options.issues ?? []
  }
}
