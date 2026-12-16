/**
 * R4 M6-A（PM-17–18）工单总览 / 详情纯函数 helper。
 * 只做中文标签、格式化、排序、注意力判定与空态汇总；不访问 window / DOM，可直接在 node 下单测。
 * 注意：这里不把任务完成率、参考分或 outcome 改写成“已签收 / 达成”。
 */
import type { TaskStatus } from '@shared/contracts'
import type {
  WorkOrderAcceptanceVerdict,
  WorkOrderCriterion,
  WorkOrderCriterionResult,
  WorkOrderCriterionResultStatus,
  WorkOrderCriterionTarget,
  WorkOrderEvaluationIssueCode,
  WorkOrderEvaluationOutcome,
  WorkOrderEvidence,
  WorkOrderEvidenceStatus,
  WorkOrderLinkPurpose,
  WorkOrderState
} from '@shared/work-order-contracts'
import type {
  WorkOrderCriterionCoverage,
  WorkOrderCoverageStatus
} from '@shared/work-order-coverage-contracts'
import type {
  WorkOrderDetailView,
  WorkOrderEvidenceSummary,
  WorkOrderOverviewItem
} from '@shared/work-order-view-contracts'

export const WORK_ORDER_STATE_LABEL: Record<WorkOrderState, string> = {
  draft: '草稿',
  clarifying: '待澄清',
  pending_confirmation: '待确认',
  active: '执行中',
  paused: '已暂停',
  in_review: '待验收',
  closed: '已结案',
  cancelled: '已取消'
}

export const WORK_ORDER_OUTCOME_LABEL: Record<WorkOrderEvaluationOutcome, string> = {
  in_progress: '进行中',
  pending_verification: '待核验',
  achieved: '已达成',
  partial: '部分达成',
  not_achieved: '未达成',
  unverifiable: '无法核验'
}

export const WORK_ORDER_VERDICT_LABEL: Record<WorkOrderAcceptanceVerdict, string> = {
  achieved: '已达成',
  partial: '部分达成',
  not_achieved: '未达成',
  unverifiable: '无法核验'
}

export const WORK_ORDER_RESULT_STATUS_LABEL: Record<WorkOrderCriterionResultStatus, string> = {
  pending: '未到核验时点',
  unknown: '未知 / 缺证据',
  passed: '已通过',
  failed: '未通过'
}

export const WORK_ORDER_COVERAGE_STATUS_LABEL: Record<WorkOrderCoverageStatus, string> = {
  verified: '已核验',
  covered: '有覆盖路径',
  partial: '覆盖不完整',
  uncovered: '无覆盖'
}

export const WORK_ORDER_LINK_PURPOSE_LABEL: Record<WorkOrderLinkPurpose, string> = {
  direct: '直接贡献',
  support: '支撑下游',
  exploration: '有界探索'
}

export const WORK_ORDER_EVIDENCE_STATUS_LABEL: Record<WorkOrderEvidenceStatus, string> = {
  active: '当前有效',
  revoked: '已撤销',
  superseded: '已被新版本替代'
}

export const WORK_ORDER_TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: '待办',
  running: '执行中',
  needs_you: '待你处理',
  review: '待审核',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

export const WORK_ORDER_ISSUE_LABEL: Record<WorkOrderEvaluationIssueCode, string> = {
  EVIDENCE_MISSING: '缺有效证据',
  SCOPE_MISMATCH: '证据口径不符',
  TARGET_NOT_MET: '未达目标',
  EVIDENCE_REVOKED: '证据已撤销',
  EVIDENCE_INVALID: '证据无效',
  MANUAL_VERIFIER_MISMATCH: '人工签收人不符',
  ARTIFACT_NOT_VERIFIED: '产物未核验',
  CHECKS_INCOMPLETE: '权限与成本未核对',
  UNRESOLVED_DISPUTE: '未解决争议'
}

export const WORK_ORDER_CONSTRAINT_KIND_LABEL: Record<string, string> = {
  forbidden: '禁止',
  budget: '预算',
  deadline: '截止',
  scope: '范围',
  policy: '政策',
  other: '其他'
}

export const WORK_ORDER_EVIDENCE_KIND_LABEL: Record<string, string> = {
  number: '数字',
  boolean: '布尔',
  artifact: '产物',
  manual: '人工签收'
}

export const WORK_ORDER_REVIEW_CODE_LABEL: Record<string, string> = {
  evidence_revoked: '证据已撤销',
  evidence_version_changed: '证据版本已变化',
  baseline_changed: '基线已变化',
  manual: '人工复核'
}

const OPERATOR_LABEL: Record<string, string> = {
  gte: '≥',
  gt: '>',
  lte: '≤',
  lt: '<',
  eq: '='
}

export function formatWorkOrderTarget(target: WorkOrderCriterionTarget): string {
  switch (target.kind) {
    case 'number':
      if (target.operator === 'between') {
        return `${target.value}–${target.max} ${target.unit}`
      }
      return `${OPERATOR_LABEL[target.operator] ?? target.operator} ${target.value} ${target.unit}`
    case 'boolean':
      return target.expected ? '要求为「是」' : '要求为「否」'
    case 'artifact':
      return `交付物：${target.deliverable}`
    case 'manual':
      return `人工签收：${target.description}`
  }
}

/** 实际值缺失显示“未提供”；有 0 就显示 0。两者严格区分。 */
export function formatWorkOrderValue(
  value: number | boolean | string | null,
  unit: string | null
): string {
  if (value === null) return '未提供'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value)
    return unit ? `${value} ${unit}` : String(value)
  }
  return unit ? `${value} ${unit}` : value
}

export function formatWorkOrderTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/** 0..1 的比率显示为整数百分比；非有限值显示 —（不把缺失当 0%）。 */
export function formatWorkOrderRatio(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  return `${Math.round(ratio * 100)}%`
}

export function formatWorkOrderHash(hash: string | null | undefined): string {
  if (!hash) return '—'
  return hash.length <= 16 ? hash : `${hash.slice(0, 12)}…`
}

export interface WorkOrderAttentionSource {
  state: WorkOrderState
  outcome: WorkOrderEvaluationOutcome | null
  needsReview: boolean
  hasPendingProposal: boolean
  pendingProposalTargetVersion: number | null
  openDisputeCount: number
  requiredFailedCount: number
  requiredUnknownCount: number
  requiredPendingCount: number
  requiredPassedCount: number
  criteriaRequired: number
  gapCriterionIds: string[]
  deadline: string | null
}

export interface WorkOrderAttention {
  needsDecision: boolean
  atRisk: boolean
  decisionReasons: string[]
  riskReasons: string[]
  /** 截止时间在未来 3 天内（非风险计数，只提示）。 */
  dueSoon: boolean
}

/**
 * “待决策 / 风险”是展示层对宿主事实的分类，不是新的验收结论。
 * CHECKS_INCOMPLETE 在 getOrderSummary().progress 中恒存在（未传 checks），因此不据此判风险。
 */
export function getWorkOrderAttention(
  item: WorkOrderAttentionSource,
  nowMs: number = Date.now()
): WorkOrderAttention {
  const decisionReasons: string[] = []
  if (item.state === 'clarifying') decisionReasons.push('需求待澄清')
  if (item.state === 'pending_confirmation') decisionReasons.push('基线提案待确认')
  if (item.state !== 'pending_confirmation' && item.hasPendingProposal) {
    decisionReasons.push(
      item.pendingProposalTargetVersion !== null
        ? `有待确认的基线提案 v${item.pendingProposalTargetVersion}`
        : '有待确认的基线提案'
    )
  }
  if (item.state === 'in_review') decisionReasons.push('验收待签收')
  if (item.needsReview) decisionReasons.push('已签收结论待复核')
  if (item.openDisputeCount > 0) decisionReasons.push(`未解决争议 ${item.openDisputeCount} 项`)

  const riskReasons: string[] = []
  const current = item.state !== 'closed' && item.state !== 'cancelled'
  if (current) {
    if (item.requiredFailedCount > 0) riskReasons.push(`必需条件未通过 ${item.requiredFailedCount} 项`)
    if (item.requiredUnknownCount > 0) riskReasons.push(`必需条件缺有效证据 ${item.requiredUnknownCount} 项`)
    if (item.gapCriterionIds.length > 0) riskReasons.push(`必需条件覆盖缺口 ${item.gapCriterionIds.length} 项`)
    if (item.openDisputeCount > 0) riskReasons.push(`未解决争议 ${item.openDisputeCount} 项`)
  }
  if (item.needsReview) riskReasons.push('签收结论待复核')

  const deadlineMs = item.deadline ? Date.parse(item.deadline) : Number.NaN
  const overdue =
    current &&
    Number.isFinite(deadlineMs) &&
    deadlineMs < nowMs &&
    item.outcome !== 'achieved'
  if (overdue) riskReasons.push('已超过截止时间')
  const dueSoon =
    current &&
    !overdue &&
    Number.isFinite(deadlineMs) &&
    deadlineMs - nowMs <= 3 * 24 * 60 * 60 * 1000 &&
    item.outcome !== 'achieved'
  return {
    needsDecision: decisionReasons.length > 0,
    atRisk: riskReasons.length > 0,
    decisionReasons,
    riskReasons,
    dueSoon
  }
}

export interface WorkOrderOverviewSummary {
  total: number
  executing: number
  needsDecision: number
  atRisk: number
  closed: number
  dueSoon: number
}

/** 计数可重叠（同一张工单既可能待决策也有风险）。 */
export function summarizeWorkOrderOverview(
  items: readonly WorkOrderOverviewItem[],
  nowMs: number = Date.now()
): WorkOrderOverviewSummary {
  const summary: WorkOrderOverviewSummary = {
    total: items.length,
    executing: 0,
    needsDecision: 0,
    atRisk: 0,
    closed: 0,
    dueSoon: 0
  }
  for (const item of items) {
    if (item.state === 'active') summary.executing += 1
    if (item.state === 'closed') summary.closed += 1
    const attention = getWorkOrderAttention(item, nowMs)
    if (attention.needsDecision) summary.needsDecision += 1
    if (attention.atRisk) summary.atRisk += 1
    if (attention.dueSoon) summary.dueSoon += 1
  }
  return summary
}

const STATE_RANK: Record<WorkOrderState, number> = {
  active: 0,
  in_review: 1,
  pending_confirmation: 2,
  paused: 3,
  clarifying: 4,
  draft: 5,
  closed: 6,
  cancelled: 7
}

/** 风险优先，其次待决策，再次生命周期顺序；同序按 updatedAt 倒序。返回新数组，不改输入。 */
export function sortWorkOrderOverviews(
  items: readonly WorkOrderOverviewItem[],
  nowMs: number = Date.now()
): WorkOrderOverviewItem[] {
  const scored = items.map((item, index) => ({ item, index, attention: getWorkOrderAttention(item, nowMs) }))
  scored.sort((a, b) => {
    const aScore = (a.attention.atRisk ? 2 : 0) + (a.attention.needsDecision ? 1 : 0)
    const bScore = (b.attention.atRisk ? 2 : 0) + (b.attention.needsDecision ? 1 : 0)
    if (aScore !== bScore) return bScore - aScore
    const aState = STATE_RANK[a.item.state]
    const bState = STATE_RANK[b.item.state]
    if (aState !== bState) return aState - bState
    const aTime = Date.parse(a.item.updatedAt)
    const bTime = Date.parse(b.item.updatedAt)
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime
    const byTitle = a.item.title.localeCompare(b.item.title, 'zh-CN')
    if (byTitle !== 0) return byTitle
    return a.index - b.index
  })
  return scored.map((entry) => entry.item)
}

export interface WorkOrderOverviewView {
  rows: WorkOrderOverviewItem[]
  summary: WorkOrderOverviewSummary
  empty: boolean
}

export function buildWorkOrderOverviewView(
  items: readonly WorkOrderOverviewItem[],
  nowMs: number = Date.now()
): WorkOrderOverviewView {
  return {
    rows: sortWorkOrderOverviews(items, nowMs),
    summary: summarizeWorkOrderOverview(items, nowMs),
    empty: items.length === 0
  }
}

export type WorkOrderNextStepSource = Pick<
  WorkOrderOverviewItem,
  | 'state'
  | 'outcome'
  | 'needsReview'
  | 'pendingProposalTargetVersion'
  | 'openDisputeCount'
  | 'requiredPassedCount'
  | 'requiredFailedCount'
  | 'requiredPendingCount'
  | 'requiredUnknownCount'
  | 'criteriaRequired'
>

/** 只给文字提示，不代替任何签收/确认动作；不把评估结果说成已签收。 */
export function describeWorkOrderNextStep(item: WorkOrderNextStepSource): string {
  if (item.state === 'closed') {
    return item.needsReview
      ? '已结案，但最近签收结论待复核：重新核对证据后，决定是否重新开启并签收。'
      : '已结案。如仍需继续这个目标，重新开启并确认新的基线版本。'
  }
  if (item.state === 'cancelled') return '已取消。如仍需要这个目标，重新开启并确认新的基线。'
  if (item.state === 'draft') return '完善原始承诺与验收条件，再提交给 CEO 确认。'
  if (item.state === 'clarifying') return '补充澄清信息后提交确认。'
  if (item.state === 'pending_confirmation') {
    return item.pendingProposalTargetVersion !== null
      ? `等待 CEO 确认基线提案 v${item.pendingProposalTargetVersion}。`
      : '等待 CEO 确认基线提案。'
  }
  if (item.state === 'paused') return '已暂停：确认恢复条件后恢复执行。'
  if (item.needsReview) return '签收结论待复核：先重新核对证据与基线，再决定是否重新验收。'
  if (item.openDisputeCount > 0) return `先解决 ${item.openDisputeCount} 项未解决的验收争议，再重新评估。`
  if (item.requiredFailedCount > 0) {
    return `有 ${item.requiredFailedCount} 项必需条件未通过：改进后重新提交证据，或按实际结果结案。`
  }
  if (item.requiredUnknownCount > 0) {
    return `有 ${item.requiredUnknownCount} 项必需条件缺有效证据：按条件口径补齐证据后重新评估。`
  }
  if (item.requiredPendingCount > 0) {
    return `等待 ${item.requiredPendingCount} 项必需条件到达核验时点后重新评估。`
  }
  if (item.criteriaRequired > 0 && item.requiredPassedCount === item.criteriaRequired) {
    return item.state === 'in_review'
      ? '必需条件已通过：完成权限与成本核对后签收。'
      : '必需条件已通过：发起待验收，并完成权限与成本核对后签收。'
  }
  if (item.criteriaRequired === 0) return '当前基线没有必需条件，无法推导验收结论。'
  return '查看最新评估与证据。'
}

export interface WorkOrderCriterionRow {
  criterionId: string
  statement: string
  required: boolean
  result: WorkOrderCriterionResult
  criterion: WorkOrderCriterion | null
  coverage: WorkOrderCriterionCoverage | null
  coverageGap: boolean
  evidence: WorkOrderEvidence | null
  targetLabel: string
  actualValueLabel: string
  windowLabel: string | null
}

function criterionWindowLabel(criterion: WorkOrderCriterion | null): string | null {
  if (!criterion?.window) return null
  return `${formatWorkOrderTime(criterion.window.start)} → ${formatWorkOrderTime(criterion.window.end)}（${criterion.window.timezone}）`
}

/** 必需条件在前（稳定排序），其余保持评估结果顺序。缺失证据的结果保持 unknown/pending。 */
export function buildWorkOrderCriterionRows(detail: WorkOrderDetailView): WorkOrderCriterionRow[] {
  const progress = detail.summary.progress
  if (!progress) return []
  const criteria = new Map(detail.summary.criteria.map((criterion) => [criterion.id, criterion]))
  const coverage = new Map((detail.coverage?.criteria ?? []).map((entry) => [entry.criterionId, entry]))
  const evidenceById = new Map(detail.evidence.map((entry) => [entry.id, entry]))
  const rows = progress.results.map((result) => {
    const criterion = criteria.get(result.criterionId) ?? null
    const criterionCoverage = coverage.get(result.criterionId) ?? null
    return {
      criterionId: result.criterionId,
      statement: result.statement,
      required: result.required,
      result,
      criterion,
      coverage: criterionCoverage,
      coverageGap: criterionCoverage?.gap === true,
      evidence: result.evidenceId ? (evidenceById.get(result.evidenceId) ?? null) : null,
      targetLabel: formatWorkOrderTarget(result.target),
      actualValueLabel: formatWorkOrderValue(result.actualValue, result.unit),
      windowLabel: criterionWindowLabel(criterion)
    }
  })
  return rows.sort((a, b) => Number(b.required) - Number(a.required))
}

export function describeEvidenceSummary(summary: WorkOrderEvidenceSummary): string {
  return `当前基线证据 ${summary.total} 条：有效 ${summary.active} · 已撤销 ${summary.revoked} · 已替代 ${summary.superseded}；涉及 ${summary.criteriaWithActiveEvidence} 项条件`
}

export type WorkOrderLoadErrorKind = 'permission' | 'not_found' | 'invalid' | 'unknown'

export const WORK_ORDER_LOAD_ERROR_TITLE: Record<WorkOrderLoadErrorKind, string> = {
  permission: '无权限查看',
  not_found: '工单或项目不存在',
  invalid: '请求参数无效',
  unknown: '加载工单数据失败'
}

/** 把宿主错误归类为界面上的明确原因；未知错误原样展示。 */
export function classifyWorkOrderLoadError(message: string): WorkOrderLoadErrorKind {
  if (/权限|无权|access denied|forbidden|unauthori[sz]ed/i.test(message)) return 'permission'
  if (/不存在|not found/i.test(message)) return 'not_found'
  if (/必须是非空字符串|无效|invalid|缺少/i.test(message)) return 'invalid'
  return 'unknown'
}
