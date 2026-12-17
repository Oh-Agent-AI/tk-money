/**
 * TK-Money V1.4 R4 M6-D：工单验收证据录入与逐条件验收视图的 utility 包装。
 *
 * - submitWorkOrderEvidenceAction：严格校验入参 / 项目归属 / 当前基线版本 / 修订后，调用既有
 *   submitWorkOrderEvidence（幂等、证据版本、scope 等判定仍由它负责），并在同一事务内回读
 *   同工单最新详情（含重新评估的逐条件结果与 acceptance）。
 * - getWorkOrderAcceptanceView：只读组合 getOrderSummary 的 progress / evidence / acceptance
 *   与按条件分组的证据历史；复用 getWorkOrderDetailView 的项目 / 工单归属校验。
 * - 不新增表、列或迁移。
 */
import {
  WORK_ORDER_ERROR_CODES as C,
  WorkOrderError,
  type WorkOrderCriterionWindow,
  type WorkOrderEvidence
} from '../../shared/work-order-contracts'
import type {
  WorkOrderAcceptanceCriterionView,
  WorkOrderAcceptanceView,
  WorkOrderSubmitEvidenceResult
} from '../../shared/work-order-evidence-contracts'
import { submitWorkOrderEvidence } from './work-order-acceptance'
import { getWorkOrderDetailView, requireWorkOrderViewId } from './work-order-views'
import { getWorkOrder } from './work-orders'
import { withTransaction } from './store-shared'
import type { AdeStore } from './store'

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkOrderError(C.INVALID_INPUT, '验收证据请求必须是对象')
  }
  return value as Record<string, unknown>
}

function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new WorkOrderError(C.INVALID_INPUT, field + ' 必须是非负整数')
  }
  return value
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new WorkOrderError(C.INVALID_INPUT, field + ' 必须是正整数')
  }
  return value
}

function optionalNonEmptyText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new WorkOrderError(C.INVALID_INPUT, field + ' 必须是字符串')
  const trimmed = value.trim()
  if (trimmed === '') throw new WorkOrderError(C.INVALID_INPUT, field + ' 不能为空')
  return trimmed
}

function optionalNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new WorkOrderError(C.INVALID_INPUT, 'note 必须是字符串或 null')
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function optionalUnit(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new WorkOrderError(C.INVALID_INPUT, 'unit 必须是字符串或 null')
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function optionalHash(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new WorkOrderError(C.INVALID_INPUT, 'evidenceHash 必须是字符串')
  const trimmed = value.trim()
  if (trimmed === '') throw new WorkOrderError(C.INVALID_INPUT, 'evidenceHash 不能为空')
  return trimmed
}

function optionalWindow(value: unknown): WorkOrderCriterionWindow | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkOrderError(C.INVALID_INPUT, 'window 必须是对象或 null')
  }
  const rec = value as Record<string, unknown>
  if (typeof rec.start !== 'string' || !Number.isFinite(Date.parse(rec.start))) {
    throw new WorkOrderError(C.INVALID_INPUT, 'window.start 必须是可解析的时间')
  }
  if (typeof rec.end !== 'string' || !Number.isFinite(Date.parse(rec.end))) {
    throw new WorkOrderError(C.INVALID_INPUT, 'window.end 必须是可解析的时间')
  }
  if (Date.parse(rec.start) >= Date.parse(rec.end)) {
    throw new WorkOrderError(C.INVALID_INPUT, 'window.start 必须早于 window.end')
  }
  if (typeof rec.timezone !== 'string' || rec.timezone.trim() === '') {
    throw new WorkOrderError(C.INVALID_INPUT, 'window.timezone 必须是非空字符串')
  }
  return { start: rec.start.trim(), end: rec.end.trim(), timezone: rec.timezone.trim() }
}

function optionalQuery(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkOrderError(C.INVALID_INPUT, 'query 必须是对象')
  }
  return value as Record<string, unknown>
}

function optionalActualValue(value: unknown): number | boolean | string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WorkOrderError(C.EVIDENCE_INVALID, 'actualValue 必须是有限数字')
    return value
  }
  if (typeof value === 'boolean' || typeof value === 'string') return value
  throw new WorkOrderError(C.INVALID_INPUT, 'actualValue 必须是数字 / 布尔 / 字符串或 null')
}

function requireObservedAt(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || !Number.isFinite(Date.parse(value))) {
    throw new WorkOrderError(C.INVALID_INPUT, 'observedAt 必须是可解析的 ISO 时间')
  }
  return value.trim()
}

function requireOwnedOrder(store: AdeStore, projectId: string, orderId: string) {
  if (!store.getProject(projectId)) throw new WorkOrderError(C.NOT_FOUND, '项目不存在: ' + projectId)
  const order = getWorkOrder(store, orderId)
  if (!order || order.projectId !== projectId) {
    // 与只读详情同句：不确认跨项目工单是否存在，也不泄漏标题。
    throw new WorkOrderError(C.NOT_FOUND, '工单不存在或不属于该项目: ' + orderId)
  }
  return order
}

export function submitWorkOrderEvidenceAction(
  store: AdeStore,
  raw: unknown
): WorkOrderSubmitEvidenceResult {
  const rec = asRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const orderId = requireWorkOrderViewId(rec.orderId, 'orderId')
  const baselineVersion = requireCount(rec.baselineVersion, 'baselineVersion')
  const expectedRevision = requireCount(rec.expectedRevision, 'expectedRevision')
  const criterionId = requireWorkOrderViewId(rec.criterionId, 'criterionId')
  const sourceEventKey = requireWorkOrderViewId(rec.sourceEventKey, 'sourceEventKey')
  const submittedBy = requireWorkOrderViewId(rec.submittedBy, 'submittedBy')
  const observedAt = requireObservedAt(rec.observedAt)
  const actualValue = optionalActualValue(rec.actualValue)
  const evidenceHash = optionalHash(rec.evidenceHash)
  const scope = optionalNonEmptyText(rec.scope, 'scope')
  const source = optionalNonEmptyText(rec.source, 'source')
  const unit = optionalUnit(rec.unit)
  const window = optionalWindow(rec.window)
  const query = optionalQuery(rec.query)
  const artifactId = optionalNonEmptyText(rec.artifactId, 'artifactId')
  const note = optionalNote(rec.note)
  const version = rec.version === undefined || rec.version === null
    ? undefined
    : requirePositiveInt(rec.version, 'version')

  return withTransaction(store, () => {
    const order = requireOwnedOrder(store, projectId, orderId)
    // 先比基线再比修订：确认新基线同时会 bump revision，应明确回答基线已变。
    if (order.baselineVersion !== baselineVersion) {
      throw new WorkOrderError(C.BASELINE_VERSION_CONFLICT, '基线版本已变化，请刷新后重试', {
        details: {
          expectedBaselineVersion: baselineVersion,
          currentBaselineVersion: order.baselineVersion,
          expectedRevision,
          currentRevision: order.revision
        }
      })
    }
    if (order.revision !== expectedRevision) {
      throw new WorkOrderError(C.VERSION_CONFLICT, '版本已变化，请刷新后重试', {
        details: { expectedRevision, currentRevision: order.revision }
      })
    }
    const submitted = submitWorkOrderEvidence(store, {
      orderId,
      criterionId,
      sourceEventKey,
      observedAt,
      submittedBy,
      ...(actualValue !== undefined ? { actualValue } : {}),
      ...(evidenceHash !== undefined ? { evidenceHash } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(window !== undefined ? { window } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(artifactId !== undefined ? { artifactId } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(version !== undefined ? { version } : {})
    })
    if (submitted.evidence.orderId !== orderId || submitted.evidence.projectId !== projectId) {
      throw new Error('证据回执与请求的工单不一致')
    }
    const detail = getWorkOrderDetailView(store, projectId, orderId)
    return {
      evidence: submitted.evidence,
      inserted: submitted.inserted,
      supersededEvidenceId: submitted.supersededEvidenceId,
      detail
    }
  })
}

/** 逐条件验收读取：当前基线 evaluation.results + 同条件证据历史（版本从新到旧）。只读。 */
export function getWorkOrderAcceptanceView(
  store: AdeStore,
  rawProjectId: unknown,
  rawOrderId: unknown
): WorkOrderAcceptanceView {
  const detail = getWorkOrderDetailView(store, rawProjectId, rawOrderId)
  const progress = detail.summary.progress
  const criteriaById = new Map(detail.summary.criteria.map((criterion) => [criterion.id, criterion]))
  const evidenceByCriterion = new Map<string, WorkOrderEvidence[]>()
  for (const item of detail.evidence) {
    if (item.orderId !== detail.orderId || item.projectId !== detail.projectId) continue
    if (item.baselineVersion !== detail.summary.baselineVersion) continue
    const list = evidenceByCriterion.get(item.criterionId) ?? []
    list.push(item)
    evidenceByCriterion.set(item.criterionId, list)
  }
  for (const list of evidenceByCriterion.values()) {
    list.sort((a, b) => b.version - a.version)
  }
  const criteria: WorkOrderAcceptanceCriterionView[] = (progress?.results ?? []).map((result) => {
    const list = evidenceByCriterion.get(result.criterionId) ?? []
    return {
      criterionId: result.criterionId,
      statement: result.statement,
      required: result.required,
      criterion: criteriaById.get(result.criterionId) ?? null,
      result,
      evidence: list,
      activeEvidence: list.find((item) => item.status === 'active') ?? null
    }
  })
  criteria.sort((a, b) => Number(b.required) - Number(a.required))
  return {
    projectId: detail.projectId,
    orderId: detail.orderId,
    readAt: detail.readAt,
    revision: detail.summary.revision,
    baselineVersion: detail.summary.baselineVersion,
    state: detail.summary.state,
    evaluation: progress,
    criteria,
    evidence: detail.evidence,
    evidenceSummary: detail.evidenceSummary,
    acceptance: detail.summary.acceptance,
    openDisputes: detail.openDisputes
  }
}

