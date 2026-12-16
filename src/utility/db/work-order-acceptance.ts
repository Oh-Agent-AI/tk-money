/**
 * TK-Money V1.4 R4 M5-C（PM-12–PM-15）：缺数判定、归因、进度与验收。
 *
 * - 证据（work_order_evidence）：每个条件可有多版证据；只能有一版 active。
 * - 归因观察（work_order_metric_observations）：按 source_event_key 幂等导入，按工单归属汇总；
 *   count=0 的缺失是 null，不是 0。
 * - 判定（evaluateOrder）：逐条件 pending / unknown / passed / failed，产出证据覆盖与参考分。
 *   evaluate 与 close 分开；参考分与正式验收分开。
 * - 签收（closeOrder）：全部必需条件通过 + 权限成本核对 + 无未解决争议才可 achieved；
 *   部分达成 / 未达成 / 无法核验需 CEO 写明理由，按实际结果独立计数。
 * - 快照（work_order_acceptances）：只追加；撤销证据或变更证据版本后旧快照保留，
 *   最新快照进入待复核（work_order_acceptance_reviews），通知工单负责人。
 */
import { createHash } from 'node:crypto'
import {
  WORK_ORDER_ACCEPTANCE_VERDICTS,
  WORK_ORDER_ERROR_CODES,
  WorkOrderError,
  type WorkOrderAcceptanceChecks,
  type WorkOrderAcceptanceDispute,
  type WorkOrderAcceptanceEvidenceRef,
  type WorkOrderAcceptanceReceipt,
  type WorkOrderAcceptanceReview,
  type WorkOrderAcceptanceReviewCode,
  type WorkOrderAcceptanceSnapshot,
  type WorkOrderAcceptanceState,
  type WorkOrderAcceptanceVerdict,
  type WorkOrderAcceptanceVerdictCounts,
  type WorkOrderCriterion,
  type WorkOrderCriterionResult,
  type WorkOrderCriterionResultCode,
  type WorkOrderEvaluation,
  type WorkOrderEvaluationIssue,
  type WorkOrderEvaluationOutcome,
  type WorkOrderEvidence,
  type WorkOrderEvidenceStatus,
  type WorkOrderMetricObservation,
  type WorkOrderMetricSummary,
  type WorkOrderReferenceScore,
  type WorkOrderState
} from '../../shared/work-order-contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { getWorkOrder, getWorkOrderBaseline, listWorkOrderCriteria } from './work-orders'
import { triggerWorkOrderRecheckForOrder } from './work-order-recheck-wiring'

const C = WORK_ORDER_ERROR_CODES

// ==================== 小工具 ====================

function str(row: SqlRow, key: string): string {
  const value = row[key]
  return value === null || value === undefined ? '' : String(value)
}

function nullableStr(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value === null || value === undefined ? null : String(value)
}

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry))
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const entry = source[key]
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
      out[key] = canonicalize(entry)
    }
    return out
  }
  return null
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null || text === undefined || text === '') return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function assertFiniteNumber(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkOrderError(C.EVIDENCE_INVALID, field + ' 必须是有限数字')
  }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function normalizeChecks(checks: WorkOrderAcceptanceChecks | undefined): WorkOrderAcceptanceChecks {
  return {
    permissionsVerified: checks?.permissionsVerified === true,
    costsVerified: checks?.costsVerified === true,
    note: checks?.note ?? null
  }
}

// ==================== 证据：行映射与读写 ====================

function evidenceRowToModel(row: SqlRow): WorkOrderEvidence {
  const rawActual = row.actual_value_json
  const actual = rawActual === null || rawActual === undefined ? null : JSON.parse(String(rawActual))
  return {
    id: str(row, 'id'),
    orderId: str(row, 'order_id'),
    projectId: str(row, 'project_id'),
    baselineVersion: Number(row.baseline_version),
    criterionId: str(row, 'criterion_id'),
    version: Number(row.version),
    sourceEventKey: str(row, 'source_event_key'),
    kind: str(row, 'kind') as WorkOrderEvidence['kind'],
    evidenceHash: str(row, 'evidence_hash'),
    scope: str(row, 'scope'),
    source: str(row, 'source'),
    unit: nullableStr(row, 'unit'),
    window: row.window_json === null || row.window_json === undefined
      ? null
      : parseJson<WorkOrderEvidence['window']>(String(row.window_json), null),
    query: parseJson<Record<string, unknown>>(nullableStr(row, 'query_json'), {}),
    actualValue: actual as WorkOrderEvidence['actualValue'],
    artifactId: nullableStr(row, 'artifact_id'),
    signedBy: str(row, 'signed_by'),
    observedAt: str(row, 'observed_at'),
    note: nullableStr(row, 'note'),
    status: str(row, 'status') as WorkOrderEvidenceStatus,
    revokedAt: nullableStr(row, 'revoked_at'),
    revokedBy: nullableStr(row, 'revoked_by'),
    revocationReason: nullableStr(row, 'revocation_reason'),
    supersededBy: nullableStr(row, 'superseded_by'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at')
  }
}

export function getWorkOrderEvidence(store: AdeStore, evidenceId: string): WorkOrderEvidence | null {
  const row = store.db.prepare('SELECT * FROM work_order_evidence WHERE id = ?').get(evidenceId) as SqlRow | undefined
  return row ? evidenceRowToModel(row) : null
}

export function listWorkOrderEvidence(
  store: AdeStore,
  orderId: string,
  filter: { criterionId?: string; baselineVersion?: number; status?: WorkOrderEvidenceStatus } = {}
): WorkOrderEvidence[] {
  const clauses = ['order_id = ?']
  const params: Array<string | number> = [orderId]
  if (filter.criterionId !== undefined) {
    clauses.push('criterion_id = ?')
    params.push(filter.criterionId)
  }
  if (filter.baselineVersion !== undefined) {
    clauses.push('baseline_version = ?')
    params.push(filter.baselineVersion)
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?')
    params.push(filter.status)
  }
  const rows = store.db
    .prepare('SELECT * FROM work_order_evidence WHERE ' + clauses.join(' AND ') + ' ORDER BY criterion_id ASC, version DESC')
    .all(...params) as SqlRow[]
  return rows.map(evidenceRowToModel)
}

export interface SubmitWorkOrderEvidenceInput {
  orderId: string
  criterionId: string
  /** 来源事件键：同一工单同一条件内重放幂等。 */
  sourceEventKey: string
  observedAt: string
  /** 提交人 / 签收人。manual 条件必须与 criterion.verifier 一致才会被判为通过。 */
  submittedBy: string
  /** number: 数字；boolean: 布尔；manual: 布尔或 'passed' / 'failed'；artifact: 可省略，用 artifactId。 */
  actualValue?: number | boolean | string | null
  /** 缺省由证据内容哈希得到；artifact 缺省取 assets.sha256。 */
  evidenceHash?: string
  scope?: string
  source?: string
  unit?: string | null
  window?: WorkOrderCriterion['window']
  query?: Record<string, unknown>
  artifactId?: string | null
  note?: string | null
  version?: number
}

export interface SubmitWorkOrderEvidenceResult {
  evidence: WorkOrderEvidence
  inserted: boolean
  supersededEvidenceId: string | null
}

function evidenceMatchesSubmission(existing: WorkOrderEvidence, candidate: {
  criterionId: string
  observedAt: string
  signedBy: string
  actualValue: unknown
  evidenceHash: string
  scope: string
  source: string
  unit: string | null
  window: WorkOrderCriterion['window']
  query: Record<string, unknown>
  artifactId: string | null
  note: string | null
}): boolean {
  return sha256({
    criterionId: existing.criterionId,
    observedAt: existing.observedAt,
    signedBy: existing.signedBy,
    actualValue: existing.actualValue,
    evidenceHash: existing.evidenceHash,
    scope: existing.scope,
    source: existing.source,
    unit: existing.unit,
    window: existing.window,
    query: existing.query,
    artifactId: existing.artifactId,
    note: existing.note
  }) === sha256({
    criterionId: candidate.criterionId,
    observedAt: candidate.observedAt,
    signedBy: candidate.signedBy,
    actualValue: candidate.actualValue,
    evidenceHash: candidate.evidenceHash,
    scope: candidate.scope,
    source: candidate.source,
    unit: candidate.unit,
    window: candidate.window,
    query: candidate.query,
    artifactId: candidate.artifactId,
    note: candidate.note
  })
}

export function submitWorkOrderEvidence(
  store: AdeStore,
  input: SubmitWorkOrderEvidenceInput
): SubmitWorkOrderEvidenceResult {
  if (!nonEmpty(input.sourceEventKey)) throw new WorkOrderError(C.INVALID_INPUT, 'sourceEventKey 不能为空')
  if (!nonEmpty(input.criterionId)) throw new WorkOrderError(C.INVALID_INPUT, 'criterionId 不能为空')
  if (!nonEmpty(input.submittedBy)) throw new WorkOrderError(C.INVALID_INPUT, 'submittedBy 不能为空')
  if (!isIsoDate(input.observedAt)) throw new WorkOrderError(C.INVALID_INPUT, 'observedAt 必须是可解析的 ISO 时间')

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (order.baselineVersion < 1) throw new WorkOrderError(C.NO_BASELINE, '工单还没有已确认基线，不能提交验收证据')

    const criteria = listWorkOrderCriteria(store, order.id, order.baselineVersion)
    const criterion = criteria.find((entry) => entry.id === input.criterionId)
    if (!criterion) {
      throw new WorkOrderError(C.CRITERION_NOT_FOUND, '当前基线中不存在条件: ' + input.criterionId, {
        details: { criterionId: input.criterionId, baselineVersion: order.baselineVersion }
      })
    }

    const kind = criterion.target.kind
    const scope = (input.scope ?? criterion.scope).trim()
    const source = (input.source ?? criterion.source).trim()
    let unit: string | null = input.unit === undefined
      ? (criterion.target.kind === 'number' ? criterion.target.unit : null)
      : input.unit
    if (unit !== null && typeof unit !== 'string') throw new WorkOrderError(C.EVIDENCE_INVALID, 'unit 必须是字符串或 null')
    const window = input.window === undefined ? criterion.window : input.window
    const query = input.query ?? {}
    const note = input.note ?? null

    let actualValue: number | boolean | string | null
    let artifactId: string | null = null
    let artifactSha: string | null = null

    if (kind === 'number') {
      assertFiniteNumber(input.actualValue, '数值条件的 actualValue')
      actualValue = input.actualValue
    } else if (kind === 'boolean') {
      if (typeof input.actualValue !== 'boolean') {
        throw new WorkOrderError(C.EVIDENCE_INVALID, '布尔条件的 actualValue 必须是布尔值')
      }
      actualValue = input.actualValue
    } else if (kind === 'artifact') {
      artifactId = nonEmpty(input.artifactId)
        ? input.artifactId.trim()
        : (typeof input.actualValue === 'string' && input.actualValue.trim() !== '' ? input.actualValue.trim() : null)
      if (!artifactId) throw new WorkOrderError(C.EVIDENCE_INVALID, '产物条件必须提供 artifactId')
      const asset = store.db
        .prepare('SELECT id, project_id, sha256, verification_status FROM assets WHERE id = ?')
        .get(artifactId) as SqlRow | undefined
      if (!asset) throw new WorkOrderError(C.EVIDENCE_INVALID, '引用的产物不存在: ' + artifactId)
      if (str(asset, 'project_id') !== order.projectId) {
        throw new WorkOrderError(C.CROSS_PROJECT_REFERENCE, '产物不属于工单项目', {
          details: { artifactId, projectId: str(asset, 'project_id'), orderProjectId: order.projectId }
        })
      }
      artifactSha = str(asset, 'sha256')
      actualValue = artifactId
    } else {
      // manual：人工条件只能由事先约定的 verifier 签收；允许布尔或 passed / failed 文本。
      let manual: boolean
      if (typeof input.actualValue === 'boolean') manual = input.actualValue
      else if (input.actualValue === 'passed' || input.actualValue === '通过') manual = true
      else if (input.actualValue === 'failed' || input.actualValue === '未通过') manual = false
      else throw new WorkOrderError(C.EVIDENCE_INVALID, '人工条件的 actualValue 必须是布尔值或 passed / failed')
      actualValue = manual
    }

    const evidenceHash = nonEmpty(input.evidenceHash)
      ? input.evidenceHash.trim()
      : kind === 'artifact' && artifactSha !== null
        ? artifactSha
        : sha256({
          criterionId: criterion.id,
          actualValue,
          artifactId,
          observedAt: input.observedAt,
          query,
          sourceEventKey: input.sourceEventKey
        })

    const candidate = {
      criterionId: criterion.id,
      observedAt: input.observedAt,
      signedBy: input.submittedBy,
      actualValue,
      evidenceHash,
      scope,
      source,
      unit,
      window,
      query,
      artifactId,
      note
    }

    const existingRow = store.db
      .prepare(
        'SELECT * FROM work_order_evidence WHERE order_id = ? AND criterion_id = ? AND source_event_key = ?'
      )
      .get(order.id, criterion.id, input.sourceEventKey) as SqlRow | undefined
    if (existingRow) {
      const existing = evidenceRowToModel(existingRow)
      if (!evidenceMatchesSubmission(existing, candidate)) {
        throw new WorkOrderError(C.EVIDENCE_CONFLICT, '同一 sourceEventKey 已用于不同的证据内容', {
          details: { evidenceId: existing.id, sourceEventKey: input.sourceEventKey }
        })
      }
      return { evidence: existing, inserted: false, supersededEvidenceId: null }
    }

    const versionRow = store.db
      .prepare(
        'SELECT COALESCE(MAX(version), 0) AS v FROM work_order_evidence WHERE order_id = ? AND baseline_version = ? AND criterion_id = ?'
      )
      .get(order.id, order.baselineVersion, criterion.id) as SqlRow
    const maxVersion = Number(versionRow.v)
    let version = maxVersion + 1
    if (input.version !== undefined) {
      if (!Number.isInteger(input.version) || input.version < 1 || input.version <= maxVersion) {
        throw new WorkOrderError(C.EVIDENCE_CONFLICT, '证据版本必须是大于当前版本的正整数', {
          details: { requested: input.version, current: maxVersion }
        })
      }
      version = input.version
    }

    const previousActive = store.db
      .prepare(
        "SELECT id FROM work_order_evidence WHERE order_id = ? AND baseline_version = ? AND criterion_id = ? AND status = 'active'"
      )
      .all(order.id, order.baselineVersion, criterion.id) as SqlRow[]
    const previousIds = previousActive.map((row) => str(row, 'id'))

    const now = nowIso()
    const evidenceId = newId('woev')
    store.db
      .prepare(
        `INSERT INTO work_order_evidence
           (id, order_id, project_id, baseline_version, criterion_id, version, source_event_key, kind,
            evidence_hash, scope, source, unit, window_json, query_json, actual_value_json, artifact_id,
            signed_by, observed_at, note, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run(
        evidenceId,
        order.id,
        order.projectId,
        order.baselineVersion,
        criterion.id,
        version,
        input.sourceEventKey,
        kind,
        evidenceHash,
        scope,
        source,
        unit,
        window === null ? null : JSON.stringify(window),
        JSON.stringify(query),
        actualValue === null ? null : JSON.stringify(actualValue),
        artifactId,
        input.submittedBy,
        input.observedAt,
        note,
        now,
        now
      )

    for (const previousId of previousIds) {
      store.db
        .prepare(
          "UPDATE work_order_evidence SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?"
        )
        .run(evidenceId, now, previousId)
      markAcceptanceReviewsForEvidence(store, order.id, previousId, 'evidence_version_changed', '证据被新版本替代', now)
    }

    // M5-E：证据换版（旧 active 被 supersede、待复核标记产生）后触发确定性复查。
    if (previousIds.length > 0) triggerWorkOrderRecheckForOrder(store, order.id, { now })

    return {
      evidence: getWorkOrderEvidence(store, evidenceId) as WorkOrderEvidence,
      inserted: true,
      supersededEvidenceId: previousIds.length > 0 ? previousIds[previousIds.length - 1] : null
    }
  })
}

export function revokeWorkOrderEvidence(
  store: AdeStore,
  input: { evidenceId: string; actor: string; reason: string }
): WorkOrderEvidence {
  if (!nonEmpty(input.actor)) throw new WorkOrderError(C.INVALID_INPUT, '撤销证据必须提供 actor')
  if (!nonEmpty(input.reason)) throw new WorkOrderError(C.INVALID_INPUT, '撤销证据必须说明 reason')
  return withTransaction(store, () => {
    const evidence = getWorkOrderEvidence(store, input.evidenceId)
    if (!evidence) throw new WorkOrderError(C.EVIDENCE_NOT_FOUND, '证据不存在: ' + input.evidenceId)
    if (evidence.status === 'revoked') return evidence
    if (evidence.status === 'superseded') {
      throw new WorkOrderError(C.EVIDENCE_INVALID, '已被替代的旧版本证据不能再撤销')
    }
    const now = nowIso()
    store.db
      .prepare(
        "UPDATE work_order_evidence SET status = 'revoked', revoked_at = ?, revoked_by = ?, revocation_reason = ?, updated_at = ? WHERE id = ?"
      )
      .run(now, input.actor, input.reason, now, evidence.id)
    markAcceptanceReviewsForEvidence(store, evidence.orderId, evidence.id, 'evidence_revoked', input.reason, now)
    // M5-E：证据撤销已写库（旧快照保留、待复核标记产生）后触发确定性复查。
    triggerWorkOrderRecheckForOrder(store, evidence.orderId, { now })
    return getWorkOrderEvidence(store, evidence.id) as WorkOrderEvidence
  })
}

// ==================== 待复核标记 ====================

function reviewRowToModel(row: SqlRow): WorkOrderAcceptanceReview {
  return {
    id: str(row, 'id'),
    acceptanceId: str(row, 'acceptance_id'),
    orderId: str(row, 'order_id'),
    code: str(row, 'code') as WorkOrderAcceptanceReviewCode,
    detail: nullableStr(row, 'detail'),
    evidenceId: nullableStr(row, 'evidence_id'),
    notifiedTo: nullableStr(row, 'notified_to'),
    createdAt: str(row, 'created_at'),
    resolvedAt: nullableStr(row, 'resolved_at'),
    resolvedBy: nullableStr(row, 'resolved_by'),
    resolution: nullableStr(row, 'resolution')
  }
}

function markAcceptanceReviewsForEvidence(
  store: AdeStore,
  orderId: string,
  evidenceId: string,
  code: WorkOrderAcceptanceReviewCode,
  detail: string | null,
  at: string = nowIso()
): void {
  const order = getWorkOrder(store, orderId)
  if (!order) return
  const rows = store.db
    .prepare('SELECT id, evidence_refs_json FROM work_order_acceptances WHERE order_id = ?')
    .all(orderId) as SqlRow[]
  for (const row of rows) {
    const refs = parseJson<WorkOrderAcceptanceEvidenceRef[]>(nullableStr(row, 'evidence_refs_json'), [])
    if (!refs.some((ref) => ref.evidenceId === evidenceId)) continue
    const acceptanceId = str(row, 'id')
    const duplicate = store.db
      .prepare(
        'SELECT 1 FROM work_order_acceptance_reviews WHERE acceptance_id = ? AND code = ? AND evidence_id = ? AND resolved_at IS NULL'
      )
      .get(acceptanceId, code, evidenceId)
    if (duplicate) continue
    store.db
      .prepare(
        `INSERT INTO work_order_acceptance_reviews
           (id, acceptance_id, order_id, code, detail, evidence_id, notified_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(newId('woar'), acceptanceId, orderId, code, detail, evidenceId, order.ownerId, at)
  }
}

/** 工单确认了新的基线版本后，旧基线上的最新签收快照进入待复核（baseline_changed）。 */
export function flagAcceptanceReviewForBaselineChange(
  store: AdeStore,
  orderId: string,
  newBaselineVersion: number,
  at: string = nowIso()
): void {
  const order = getWorkOrder(store, orderId)
  if (!order) return
  const latest = getLatestWorkOrderAcceptance(store, orderId)
  if (!latest || latest.baselineVersion === newBaselineVersion) return
  const duplicate = store.db
    .prepare(
      "SELECT 1 FROM work_order_acceptance_reviews WHERE acceptance_id = ? AND code = 'baseline_changed' AND resolved_at IS NULL"
    )
    .get(latest.id)
  if (duplicate) return
  store.db
    .prepare(
      `INSERT INTO work_order_acceptance_reviews
         (id, acceptance_id, order_id, code, detail, evidence_id, notified_to, created_at)
       VALUES (?, ?, ?, 'baseline_changed', ?, NULL, ?, ?)`
    )
    .run(
      newId('woar'),
      latest.id,
      orderId,
      '基线从 v' + latest.baselineVersion + ' 变为 v' + newBaselineVersion,
      order.ownerId,
      at
    )
  // M5-E：基线改版产生 baseline_changed 待复核后触发确定性复查。
  triggerWorkOrderRecheckForOrder(store, orderId, { now: at })
}

export function listWorkOrderAcceptanceReviews(
  store: AdeStore,
  orderId: string,
  filter: { openOnly?: boolean; acceptanceId?: string } = {}
): WorkOrderAcceptanceReview[] {
  const clauses = ['order_id = ?']
  const params: string[] = [orderId]
  if (filter.openOnly) clauses.push('resolved_at IS NULL')
  if (filter.acceptanceId) {
    clauses.push('acceptance_id = ?')
    params.push(filter.acceptanceId)
  }
  const rows = store.db
    .prepare('SELECT * FROM work_order_acceptance_reviews WHERE ' + clauses.join(' AND ') + ' ORDER BY created_at ASC, id ASC')
    .all(...params) as SqlRow[]
  return rows.map(reviewRowToModel)
}

export function resolveWorkOrderAcceptanceReview(
  store: AdeStore,
  input: { reviewId: string; resolvedBy: string; resolution: string }
): WorkOrderAcceptanceReview {
  if (!nonEmpty(input.resolvedBy) || !nonEmpty(input.resolution)) {
    throw new WorkOrderError(C.INVALID_INPUT, '解决复核必须提供 resolvedBy 与 resolution')
  }
  return withTransaction(store, () => {
    const row = store.db
      .prepare('SELECT * FROM work_order_acceptance_reviews WHERE id = ?')
      .get(input.reviewId) as SqlRow | undefined
    if (!row) throw new WorkOrderError(C.REVIEW_NOT_FOUND, '验收复核记录不存在: ' + input.reviewId)
    if (nullableStr(row, 'resolved_at') === null) {
      store.db
        .prepare(
          'UPDATE work_order_acceptance_reviews SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?'
        )
        .run(nowIso(), input.resolvedBy, input.resolution, input.reviewId)
    }
    return reviewRowToModel(
      store.db.prepare('SELECT * FROM work_order_acceptance_reviews WHERE id = ?').get(input.reviewId) as SqlRow
    )
  })
}

// ==================== 验收快照读取 ====================

function acceptanceRowToSnapshot(store: AdeStore, row: SqlRow): WorkOrderAcceptanceSnapshot {
  const acceptanceId = str(row, 'id')
  const openReviews = store.db
    .prepare(
      'SELECT * FROM work_order_acceptance_reviews WHERE acceptance_id = ? AND resolved_at IS NULL ORDER BY created_at ASC, id ASC'
    )
    .all(acceptanceId) as SqlRow[]
  const reviewCodes: WorkOrderAcceptanceReviewCode[] = []
  for (const review of openReviews) {
    const code = str(review, 'code') as WorkOrderAcceptanceReviewCode
    if (!reviewCodes.includes(code)) reviewCodes.push(code)
  }
  return {
    id: acceptanceId,
    orderId: str(row, 'order_id'),
    projectId: str(row, 'project_id'),
    baselineVersion: Number(row.baseline_version),
    verdict: str(row, 'verdict') as WorkOrderAcceptanceVerdict,
    results: parseJson<WorkOrderCriterionResult[]>(nullableStr(row, 'results_json'), []),
    evidenceRefs: parseJson<WorkOrderAcceptanceEvidenceRef[]>(nullableStr(row, 'evidence_refs_json'), []),
    checks: parseJson<WorkOrderAcceptanceChecks>(nullableStr(row, 'checks_json'), {
      permissionsVerified: false,
      costsVerified: false
    }),
    signedBy: str(row, 'signed_by'),
    signedAt: str(row, 'signed_at'),
    reason: nullableStr(row, 'reason'),
    snapshotHash: str(row, 'snapshot_hash'),
    createdAt: str(row, 'created_at'),
    needsReview: openReviews.length > 0,
    reviewCodes
  }
}

export function listWorkOrderAcceptances(store: AdeStore, orderId: string): WorkOrderAcceptanceSnapshot[] {
  const rows = store.db
    .prepare('SELECT * FROM work_order_acceptances WHERE order_id = ? ORDER BY signed_at ASC, rowid ASC')
    .all(orderId) as SqlRow[]
  return rows.map((row) => acceptanceRowToSnapshot(store, row))
}

export function getLatestWorkOrderAcceptance(store: AdeStore, orderId: string): WorkOrderAcceptanceSnapshot | null {
  const row = store.db
    .prepare('SELECT * FROM work_order_acceptances WHERE order_id = ? ORDER BY signed_at DESC, rowid DESC LIMIT 1')
    .get(orderId) as SqlRow | undefined
  return row ? acceptanceRowToSnapshot(store, row) : null
}

export function getWorkOrderAcceptanceState(store: AdeStore, orderId: string): WorkOrderAcceptanceState {
  const acceptance = getLatestWorkOrderAcceptance(store, orderId)
  const allReviews = listWorkOrderAcceptanceReviews(store, orderId)
  const openReviews = allReviews.filter((review) => review.resolvedAt === null && (!acceptance || review.acceptanceId === acceptance.id))
  return {
    orderId,
    acceptance,
    needsReview: acceptance !== null && acceptance.needsReview,
    openReviews,
    reviewCount: allReviews.length
  }
}

/** 每个工单最新一张已签收快照的结论计数：已达成 / 部分达成 / 未达成 / 无法核验独立计数。 */
export function countWorkOrderAcceptanceVerdicts(store: AdeStore, projectId?: string): WorkOrderAcceptanceVerdictCounts {
  const rows = (projectId
    ? store.db
        .prepare('SELECT order_id, verdict FROM work_order_acceptances WHERE project_id = ? ORDER BY signed_at ASC, rowid ASC')
        .all(projectId)
    : store.db
        .prepare('SELECT order_id, verdict FROM work_order_acceptances ORDER BY signed_at ASC, rowid ASC')
        .all()) as SqlRow[]
  const latest = new Map<string, WorkOrderAcceptanceVerdict>()
  for (const row of rows) latest.set(str(row, 'order_id'), str(row, 'verdict') as WorkOrderAcceptanceVerdict)
  const counts: WorkOrderAcceptanceVerdictCounts = {
    achieved: 0,
    partial: 0,
    not_achieved: 0,
    unverifiable: 0,
    total: 0
  }
  for (const verdict of latest.values()) {
    counts[verdict] += 1
    counts.total += 1
  }
  return counts
}

export const getWorkOrderAcceptanceCounts = countWorkOrderAcceptanceVerdicts

// ==================== 验收争议 ====================

function disputeRowToModel(row: SqlRow): WorkOrderAcceptanceDispute {
  return {
    id: str(row, 'id'),
    orderId: str(row, 'order_id'),
    criterionId: nullableStr(row, 'criterion_id'),
    required: Number(row.required) === 1,
    statement: str(row, 'statement'),
    raisedBy: str(row, 'raised_by'),
    status: str(row, 'status') as WorkOrderAcceptanceDispute['status'],
    createdAt: str(row, 'created_at'),
    resolvedAt: nullableStr(row, 'resolved_at'),
    resolvedBy: nullableStr(row, 'resolved_by'),
    resolution: nullableStr(row, 'resolution')
  }
}

export function listWorkOrderDisputes(
  store: AdeStore,
  orderId: string,
  status?: 'open' | 'resolved'
): WorkOrderAcceptanceDispute[] {
  const rows = (status
    ? store.db
        .prepare('SELECT * FROM work_order_acceptance_disputes WHERE order_id = ? AND status = ? ORDER BY created_at ASC, id ASC')
        .all(orderId, status)
    : store.db
        .prepare('SELECT * FROM work_order_acceptance_disputes WHERE order_id = ? ORDER BY created_at ASC, id ASC')
        .all(orderId)) as SqlRow[]
  return rows.map(disputeRowToModel)
}

export function raiseWorkOrderDispute(
  store: AdeStore,
  input: { orderId: string; criterionId?: string | null; statement: string; raisedBy: string; required?: boolean }
): WorkOrderAcceptanceDispute {
  if (!nonEmpty(input.statement)) throw new WorkOrderError(C.INVALID_INPUT, '争议必须说明 statement')
  if (!nonEmpty(input.raisedBy)) throw new WorkOrderError(C.INVALID_INPUT, '争议必须说明 raisedBy')
  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (input.criterionId) {
      const criterion = listWorkOrderCriteria(store, order.id, order.baselineVersion).find(
        (entry) => entry.id === input.criterionId
      )
      if (!criterion) throw new WorkOrderError(C.CRITERION_NOT_FOUND, '当前基线中不存在条件: ' + input.criterionId)
    }
    const id = newId('wodispute')
    store.db
      .prepare(
        `INSERT INTO work_order_acceptance_disputes
           (id, order_id, criterion_id, required, statement, raised_by, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(id, order.id, input.criterionId ?? null, input.required === false ? 0 : 1, input.statement, input.raisedBy, nowIso())
    return disputeRowToModel(
      store.db.prepare('SELECT * FROM work_order_acceptance_disputes WHERE id = ?').get(id) as SqlRow
    )
  })
}

export function resolveWorkOrderDispute(
  store: AdeStore,
  input: { disputeId: string; resolvedBy: string; resolution: string }
): WorkOrderAcceptanceDispute {
  if (!nonEmpty(input.resolvedBy) || !nonEmpty(input.resolution)) {
    throw new WorkOrderError(C.INVALID_INPUT, '解决争议必须提供 resolvedBy 与 resolution')
  }
  return withTransaction(store, () => {
    const row = store.db
      .prepare('SELECT * FROM work_order_acceptance_disputes WHERE id = ?')
      .get(input.disputeId) as SqlRow | undefined
    if (!row) throw new WorkOrderError(C.DISPUTE_NOT_FOUND, '验收争议不存在: ' + input.disputeId)
    if (nullableStr(row, 'resolved_at') === null) {
      store.db
        .prepare(
          "UPDATE work_order_acceptance_disputes SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?"
        )
        .run(nowIso(), input.resolvedBy, input.resolution, input.disputeId)
    }
    return disputeRowToModel(
      store.db.prepare('SELECT * FROM work_order_acceptance_disputes WHERE id = ?').get(input.disputeId) as SqlRow
    )
  })
}

// ==================== 判定（evaluate） ====================

export interface EvaluateOrderInput {
  orderId: string
  /** 评估时点（ISO），缺省为当前时间；只影响未到期缺数是 pending 还是 unknown。 */
  at?: string
  /** 权限与成本核对。缺省视为尚未核对，不能签收 achieved。 */
  checks?: WorkOrderAcceptanceChecks
  /** true：按结案前完整核验（未到期的缺数也判 unknown）。 */
  forReview?: boolean
}

function windowMatches(criterionWindow: WorkOrderCriterion['window'], evidenceWindow: WorkOrderCriterion['window']): boolean {
  if (criterionWindow === null) return true
  if (evidenceWindow === null) return false
  if (criterionWindow.timezone.trim() !== evidenceWindow.timezone.trim()) return false
  return (
    Date.parse(criterionWindow.start) === Date.parse(evidenceWindow.start) &&
    Date.parse(criterionWindow.end) === Date.parse(evidenceWindow.end)
  )
}

function scopeMismatchFields(criterion: WorkOrderCriterion, evidence: WorkOrderEvidence): string[] {
  const fields: string[] = []
  if (evidence.scope.trim() !== criterion.scope.trim()) fields.push('scope')
  if (evidence.source.trim() !== criterion.source.trim()) fields.push('source')
  if (criterion.target.kind === 'number' && (evidence.unit ?? null) !== criterion.target.unit) fields.push('unit')
  if (!windowMatches(criterion.window, evidence.window)) fields.push('window')
  return fields
}

function compareNumberTarget(target: Extract<WorkOrderCriterion['target'], { kind: 'number' }>, actual: number): boolean {
  switch (target.operator) {
    case 'gte':
      return actual >= target.value
    case 'gt':
      return actual > target.value
    case 'lte':
      return actual <= target.value
    case 'lt':
      return actual < target.value
    case 'eq':
      return actual === target.value
    case 'between':
      return actual >= target.value && actual <= (target.max as number)
    default:
      return false
  }
}

function describeNumberTarget(target: Extract<WorkOrderCriterion['target'], { kind: 'number' }>): string {
  if (target.operator === 'between') return target.value + '–' + (target.max as number) + ' ' + target.unit
  const op: Record<string, string> = { gte: '>=', gt: '>', lte: '<=', lt: '<', eq: '=' }
  return (op[target.operator] ?? target.operator) + ' ' + target.value + ' ' + target.unit
}

function computeReferenceScore(results: WorkOrderCriterionResult[]): WorkOrderReferenceScore {
  const items = results.map((result) => ({
    criterionId: result.criterionId,
    weight: result.weight,
    score: result.score
  }))
  const evaluated = items.filter((item) => item.score !== null)
  const missingDataCount = items.length - evaluated.length
  if (evaluated.length === 0) {
    return {
      score: null,
      evaluatedCount: 0,
      missingDataCount,
      note: '没有已出结果的条件，参考分不可计算；缺数不按 0 分计。',
      items
    }
  }
  const totalWeight = evaluated.reduce((sum, item) => sum + item.weight, 0)
  const weighted = evaluated.reduce((sum, item) => sum + (item.score as number) * item.weight, 0)
  const score = round4(totalWeight > 0 ? weighted / totalWeight : 0)
  return {
    score,
    evaluatedCount: evaluated.length,
    missingDataCount,
    note: '参考分只对有确定结果的条件按权重平均（passed=1 / failed=0），缺数不计分也不排除；不是正式验收结论。',
    items
  }
}

function buildIssue(
  code: WorkOrderEvaluationIssue['code'],
  condition: string | null,
  message: string,
  action: string,
  retryable = true
): WorkOrderEvaluationIssue {
  return { code, condition, message, action, retryable }
}

function missingResult(
  criterion: WorkOrderCriterion,
  evaluatedAt: string,
  status: 'pending' | 'unknown',
  code: WorkOrderCriterionResultCode,
  reason: string
): WorkOrderCriterionResult {
  const isPending = status === 'pending'
  return {
    criterionId: criterion.id,
    statement: criterion.statement,
    required: criterion.required,
    target: criterion.target,
    weight: criterion.weight ?? 1,
    status,
    actualValue: null,
    unit: criterion.target.kind === 'number' ? criterion.target.unit : null,
    evidenceId: null,
    evidenceHash: null,
    evidenceVersion: null,
    query: null,
    observedAt: null,
    signedBy: null,
    evaluatedAt,
    code,
    action: isPending ? '到达核验窗口后重新评估，或提前提交有效证据' : '按该条件口径提交有效证据后重新评估',
    retryable: true,
    reason,
    score: null
  }
}

export function evaluateOrder(store: AdeStore, input: EvaluateOrderInput): WorkOrderEvaluation {
  const at = input.at ?? nowIso()
  if (!isIsoDate(at)) throw new WorkOrderError(C.INVALID_INPUT, '评估时间 at 必须是可解析的 ISO 时间')
  const checks = normalizeChecks(input.checks)

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (order.baselineVersion < 1) {
      throw new WorkOrderError(C.NO_BASELINE, '工单还没有已确认基线，无法评估')
    }
    const baseline = getWorkOrderBaseline(store, order.id, order.baselineVersion)
    if (!baseline) throw new WorkOrderError(C.NO_BASELINE, '工单基线缺失')
    const criteria = baseline.criteria

    const evidenceRows = store.db
      .prepare(
        'SELECT * FROM work_order_evidence WHERE order_id = ? AND baseline_version = ? ORDER BY criterion_id ASC, version DESC'
      )
      .all(order.id, order.baselineVersion) as SqlRow[]
    const evidenceByCriterion = new Map<string, WorkOrderEvidence[]>()
    for (const row of evidenceRows) {
      const evidence = evidenceRowToModel(row)
      const list = evidenceByCriterion.get(evidence.criterionId) ?? []
      list.push(evidence)
      evidenceByCriterion.set(evidence.criterionId, list)
    }

    const openDisputes = listWorkOrderDisputes(store, order.id, 'open')
    const requiredOpenDisputes = openDisputes.filter((dispute) => dispute.required)

    const reviewMode = input.forReview === true || order.state === 'in_review' || order.state === 'closed'
    const atMs = Date.parse(at)
    const deadlineMs = baseline.deadline ? Date.parse(baseline.deadline) : null

    const results: WorkOrderCriterionResult[] = []
    for (const criterion of criteria) {
      const history = evidenceByCriterion.get(criterion.id) ?? []
      const active = history.find((entry) => entry.status === 'active')
      const weight = criterion.weight ?? 1

      if (!active) {
        const revoked = history.find((entry) => entry.status === 'revoked')
        const due = reviewMode ||
          (criterion.window ? atMs >= Date.parse(criterion.window.end) : deadlineMs !== null ? atMs >= deadlineMs : true)
        const status = due ? 'unknown' : 'pending'
        if (revoked) {
          results.push(
            missingResult(criterion, at, status, 'EVIDENCE_REVOKED', '该条件的证据已被撤销：' + (revoked.revocationReason ?? ''))
          )
        } else {
          results.push(missingResult(criterion, at, status, 'EVIDENCE_MISSING', '没有该条件的有效证据，未知不是 0。'))
        }
        continue
      }

      const mismatch = scopeMismatchFields(criterion, active)
      if (mismatch.length > 0) {
        results.push({
          criterionId: criterion.id,
          statement: criterion.statement,
          required: criterion.required,
          target: criterion.target,
          weight,
          status: 'unknown',
          actualValue: active.actualValue,
          unit: active.unit,
          evidenceId: active.id,
          evidenceHash: active.evidenceHash,
          evidenceVersion: active.version,
          query: active.query,
          observedAt: active.observedAt,
          signedBy: active.signedBy,
          evaluatedAt: at,
          code: 'SCOPE_MISMATCH',
          action: '按该条件的范围/来源/窗口/单位重新取证后重新评估',
          retryable: true,
          reason: '证据口径与条件定义不一致: ' + mismatch.join(', '),
          score: null
        })
        continue
      }

      const base = {
        criterionId: criterion.id,
        statement: criterion.statement,
        required: criterion.required,
        target: criterion.target,
        weight,
        evidenceId: active.id,
        evidenceHash: active.evidenceHash,
        evidenceVersion: active.version,
        query: active.query,
        observedAt: active.observedAt,
        signedBy: active.signedBy,
        evaluatedAt: at
      }

      if (criterion.target.kind === 'number') {
        const actual = active.actualValue
        if (typeof actual !== 'number' || !Number.isFinite(actual)) {
          results.push({ ...base, status: 'unknown', actualValue: null, unit: active.unit, code: 'EVIDENCE_INVALID', action: '提交该条件的有限数字实际值后重新评估', retryable: true, reason: '数值证据缺失或不是有限数字', score: null })
          continue
        }
        const met = compareNumberTarget(criterion.target, actual)
        results.push({
          ...base,
          status: met ? 'passed' : 'failed',
          actualValue: actual,
          unit: criterion.target.unit,
          code: met ? 'TARGET_MET' : 'TARGET_NOT_MET',
          action: met ? null : '按实际结果结案，或继续改进后重新提交证据再评估',
          retryable: true,
          reason: met
            ? '实际 ' + actual + ' ' + criterion.target.unit + ' 满足目标 ' + describeNumberTarget(criterion.target)
            : '实际 ' + actual + ' ' + criterion.target.unit + ' 未满足目标 ' + describeNumberTarget(criterion.target),
          score: met ? 1 : 0
        })
        continue
      }

      if (criterion.target.kind === 'boolean') {
        const actual = active.actualValue
        if (typeof actual !== 'boolean') {
          results.push({ ...base, status: 'unknown', actualValue: null, unit: null, code: 'EVIDENCE_INVALID', action: '提交布尔实际值后重新评估', retryable: true, reason: '布尔证据缺失', score: null })
          continue
        }
        const met = actual === criterion.target.expected
        results.push({
          ...base,
          status: met ? 'passed' : 'failed',
          actualValue: actual,
          unit: null,
          code: met ? 'TARGET_MET' : 'TARGET_NOT_MET',
          action: met ? null : '按实际结果结案，或修正后重新提交证据再评估',
          retryable: true,
          reason: met ? '实际值与期望一致' : '实际值 ' + String(actual) + ' 与期望 ' + String(criterion.target.expected) + ' 不一致',
          score: met ? 1 : 0
        })
        continue
      }

      if (criterion.target.kind === 'artifact') {
        const asset = active.artifactId
          ? (store.db
              .prepare('SELECT id, project_id, sha256, verification_status FROM assets WHERE id = ?')
              .get(active.artifactId) as SqlRow | undefined)
          : undefined
        const verified = Boolean(
          asset &&
            str(asset, 'project_id') === order.projectId &&
            str(asset, 'sha256') === active.evidenceHash &&
            str(asset, 'verification_status') === 'verified'
        )
        if (!verified) {
          results.push({
            ...base,
            status: 'unknown',
            actualValue: active.actualValue,
            unit: null,
            code: 'ARTIFACT_NOT_VERIFIED',
            action: '由宿主核验交付物并更新哈希/版本后再评估',
            retryable: true,
            reason: asset
              ? str(asset, 'sha256') !== active.evidenceHash
                ? '证据哈希与产物当前哈希不一致'
                : '产物尚未通过宿主核验（' + str(asset, 'verification_status') + '）'
              : '证据引用的产物不存在',
            score: null
          })
          continue
        }
        results.push({
          ...base,
          status: 'passed',
          actualValue: active.actualValue,
          unit: null,
          code: 'TARGET_MET',
          action: null,
          retryable: true,
          reason: '产物 ' + active.artifactId + ' 已由宿主核验，哈希一致',
          score: 1
        })
        continue
      }

      // manual：只能由约定 verifier 的人工签收；缺失外部事实不能签成已发生。
      if (typeof active.actualValue !== 'boolean') {
        results.push({ ...base, status: 'unknown', actualValue: null, unit: null, code: 'EVIDENCE_INVALID', action: '提交人工核验的 passed / failed 结论', retryable: true, reason: '人工证据缺失', score: null })
        continue
      }
      if (active.signedBy.trim() !== criterion.verifier.trim()) {
        results.push({
          ...base,
          status: 'unknown',
          actualValue: active.actualValue,
          unit: null,
          code: 'MANUAL_VERIFIER_MISMATCH',
          action: '由条件约定的 verifier 重新签收',
          retryable: true,
          reason: '签收人 ' + active.signedBy + ' 不是约定的 verifier ' + criterion.verifier,
          score: null
        })
        continue
      }
      const met = active.actualValue === true
      results.push({
        ...base,
        status: met ? 'passed' : 'failed',
        actualValue: active.actualValue,
        unit: null,
        code: met ? 'TARGET_MET' : 'TARGET_NOT_MET',
        action: met ? null : '按实际结果结案，或退回补做后重新签收',
        retryable: true,
        reason: met ? '约定 verifier 已签收通过' : '约定 verifier 签收未通过',
        score: met ? 1 : 0
      })
    }

    const required = results.filter((result) => result.required)
    const requiredPassedCount = required.filter((result) => result.status === 'passed').length
    const requiredFailedCount = required.filter((result) => result.status === 'failed').length
    const requiredPendingCount = required.filter((result) => result.status === 'pending').length
    const requiredUnknownCount = required.filter((result) => result.status === 'unknown').length
    const passedCount = results.filter((result) => result.status === 'passed').length
    const failedCount = results.filter((result) => result.status === 'failed').length
    const pendingCount = results.filter((result) => result.status === 'pending').length
    const unknownCount = results.filter((result) => result.status === 'unknown').length
    const coveredRequiredCount = requiredPassedCount + requiredFailedCount
    const coveredCount = passedCount + failedCount
    const requiredCount = required.length

    let outcome: WorkOrderEvaluationOutcome
    if (requiredCount > 0 && requiredPassedCount === requiredCount) outcome = 'achieved'
    else if (requiredPassedCount + requiredFailedCount === 0) outcome = requiredUnknownCount > 0 ? 'unverifiable' : 'in_progress'
    else if (requiredUnknownCount + requiredPendingCount > 0) outcome = 'pending_verification'
    else if (requiredPassedCount === 0) outcome = 'not_achieved'
    else outcome = 'partial'

    const issues: WorkOrderEvaluationIssue[] = []
    for (const result of required) {
      if (result.status === 'passed') continue
      if (result.status === 'failed') {
        issues.push(buildIssue('TARGET_NOT_MET', result.criterionId, result.reason ?? '条件未满足', '按实际结果结案，或改进后重新提交证据再评估'))
        continue
      }
      const issueCode: WorkOrderEvaluationIssue['code'] =
        result.code === 'SCOPE_MISMATCH'
          ? 'SCOPE_MISMATCH'
          : result.code === 'EVIDENCE_REVOKED'
            ? 'EVIDENCE_REVOKED'
            : result.code === 'MANUAL_VERIFIER_MISMATCH'
              ? 'MANUAL_VERIFIER_MISMATCH'
              : result.code === 'ARTIFACT_NOT_VERIFIED'
                ? 'ARTIFACT_NOT_VERIFIED'
                : result.code === 'EVIDENCE_INVALID'
                  ? 'EVIDENCE_INVALID'
                  : 'EVIDENCE_MISSING'
      issues.push(buildIssue(issueCode, result.criterionId, result.reason ?? '条件未被有效证据覆盖', result.action ?? '提交有效证据后重新评估'))
    }
    if (!checks.permissionsVerified || !checks.costsVerified) {
      issues.push(buildIssue('CHECKS_INCOMPLETE', null, '权限与成本核对尚未完成', '完成权限与成本核对后重新评估签收'))
    }
    for (const dispute of requiredOpenDisputes) {
      issues.push(buildIssue('UNRESOLVED_DISPUTE', dispute.criterionId, '未解决的必需验收争议: ' + dispute.statement, '先解决争议，再重新评估签收'))
    }

    const canSignAchieved = outcome === 'achieved' && issues.length === 0
    const closableVerdicts: WorkOrderAcceptanceVerdict[] = []
    if (canSignAchieved) closableVerdicts.push('achieved')
    if (requiredPassedCount > 0 && (requiredFailedCount + requiredUnknownCount + requiredPendingCount) > 0) {
      closableVerdicts.push('partial')
    }
    if (requiredFailedCount > 0) closableVerdicts.push('not_achieved')
    if (requiredUnknownCount + requiredPendingCount > 0) closableVerdicts.push('unverifiable')

    return {
      orderId: order.id,
      baselineVersion: order.baselineVersion,
      state: order.state as WorkOrderState,
      evaluatedAt: at,
      outcome,
      results,
      issues,
      criteriaTotal: results.length,
      criteriaRequired: requiredCount,
      criteriaOptional: results.length - requiredCount,
      passedCount,
      failedCount,
      pendingCount,
      unknownCount,
      requiredPassedCount,
      requiredFailedCount,
      requiredPendingCount,
      requiredUnknownCount,
      coveredRequiredCount,
      requiredEvidenceCoverage: requiredCount > 0 ? round4(coveredRequiredCount / requiredCount) : 0,
      coveredCount,
      evidenceCoverage: results.length > 0 ? round4(coveredCount / results.length) : 0,
      referenceScore: computeReferenceScore(results),
      checks,
      openDisputeIds: openDisputes.map((dispute) => dispute.id),
      canSignAchieved,
      closableVerdicts
    }
  })
}

/** 进度摘要与 evaluateOrder 同源：同一函数返回条件通过数、证据覆盖、必需条件与结论。 */
export function getOrderProgressSummary(
  store: AdeStore,
  orderId: string,
  options: Omit<EvaluateOrderInput, 'orderId'> = {}
): WorkOrderEvaluation {
  return evaluateOrder(store, { ...options, orderId })
}

export const getWorkOrderProgressSummary = getOrderProgressSummary

// ==================== 签收（close） ====================

export interface CloseOrderInput {
  orderId: string
  expectedRevision: number
  actor?: string
  reason?: string | null
  /** 缺省 achieved：只有全部必需通过、核对完成、无争议时才能成功。 */
  verdict?: WorkOrderAcceptanceVerdict
  checks?: WorkOrderAcceptanceChecks
  signedBy?: string
  acceptanceNote?: string | null
}

function closeBlockerError(issue: WorkOrderEvaluationIssue, evaluation: WorkOrderEvaluation): WorkOrderError {
  let code: (typeof WORK_ORDER_ERROR_CODES)[keyof typeof WORK_ORDER_ERROR_CODES]
  if (issue.code === 'EVIDENCE_MISSING') code = C.EVIDENCE_MISSING
  else if (issue.code === 'SCOPE_MISMATCH') code = C.SCOPE_MISMATCH
  else if (issue.code === 'CHECKS_INCOMPLETE') code = C.ACCEPTANCE_CHECKS_REQUIRED
  else if (issue.code === 'UNRESOLVED_DISPUTE') code = C.ACCEPTANCE_DISPUTE_OPEN
  else code = C.ACCEPTANCE_VERDICT_NOT_ALLOWED
  return new WorkOrderError(code, issue.message, {
    details: {
      condition: issue.condition,
      action: issue.action,
      retryable: issue.retryable,
      issueCode: issue.code,
      outcome: evaluation.outcome,
      issues: evaluation.issues
    }
  })
}

export function closeOrderWithAcceptance(store: AdeStore, input: CloseOrderInput): WorkOrderAcceptanceReceipt {
  const verdict = input.verdict ?? 'achieved'
  if (!(WORK_ORDER_ACCEPTANCE_VERDICTS as readonly string[]).includes(verdict)) {
    throw new WorkOrderError(C.INVALID_INPUT, '未知的验收结论: ' + String(verdict))
  }

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (order.revision !== input.expectedRevision) {
      throw new WorkOrderError(C.VERSION_CONFLICT, '版本已变化，请刷新后重试', {
        details: { expectedRevision: input.expectedRevision, currentRevision: order.revision }
      })
    }
    if (order.state !== 'in_review') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '工单处于 ' + order.state + '，只有 in_review 可以签收结案', {
        details: { from: order.state, action: 'close' }
      })
    }

    const now = nowIso()
    const checks = normalizeChecks(input.checks)
    const evaluation = evaluateOrder(store, {
      orderId: order.id,
      at: now,
      checks,
      forReview: true
    })

    const reason = (input.reason ?? input.acceptanceNote ?? '').trim() || null
    const actor = (input.actor ?? 'user').trim() || 'user'
    const signedBy = (input.signedBy ?? actor).trim() || actor

    if (verdict === 'achieved') {
      // 先报证据层面的具体条件错误（EVIDENCE_MISSING / SCOPE_MISMATCH / 未达标），再报核对与争议。
      const evidenceBlocker = evaluation.issues.find(
        (issue) => issue.code !== 'CHECKS_INCOMPLETE' && issue.code !== 'UNRESOLVED_DISPUTE'
      )
      if (evidenceBlocker) throw closeBlockerError(evidenceBlocker, evaluation)
      if (!checks.permissionsVerified || !checks.costsVerified) {
        const checkIssue =
          evaluation.issues.find((issue) => issue.code === 'CHECKS_INCOMPLETE') ??
          buildIssue('CHECKS_INCOMPLETE', null, '权限与成本核对尚未完成', '完成权限与成本核对后重新评估签收')
        throw closeBlockerError(checkIssue, evaluation)
      }
      const disputeBlocker = evaluation.issues.find((issue) => issue.code === 'UNRESOLVED_DISPUTE')
      if (disputeBlocker) throw closeBlockerError(disputeBlocker, evaluation)
      if (!evaluation.canSignAchieved) {
        throw new WorkOrderError(C.ACCEPTANCE_VERDICT_NOT_ALLOWED, '当前验收结果不允许签收为已达成', {
          details: { condition: null, action: '按实际结果结案或补齐证据后重新评估', retryable: true, outcome: evaluation.outcome }
        })
      }
    } else {
      if (!reason) {
        throw new WorkOrderError(C.ACCEPTANCE_REASON_REQUIRED, '按 ' + verdict + ' 结案必须由 CEO 写明理由', {
          details: { condition: null, action: '填写结案理由后重试', retryable: true, verdict }
        })
      }
      if (!evaluation.closableVerdicts.includes(verdict)) {
        throw new WorkOrderError(C.ACCEPTANCE_VERDICT_NOT_ALLOWED, '当前证据不支持该结案结论: ' + verdict, {
          details: {
            condition: null,
            action: '按实际结果选择允许的结论: ' + evaluation.closableVerdicts.join(', '),
            retryable: true,
            outcome: evaluation.outcome,
            closableVerdicts: evaluation.closableVerdicts
          }
        })
      }
    }

    const evidenceRefs: WorkOrderAcceptanceEvidenceRef[] = []
    for (const result of evaluation.results) {
      if (!result.evidenceId || !result.evidenceHash || result.evidenceVersion === null) continue
      evidenceRefs.push({
        criterionId: result.criterionId,
        evidenceId: result.evidenceId,
        evidenceHash: result.evidenceHash,
        evidenceVersion: result.evidenceVersion
      })
    }

    const snapshotHash = sha256({
      orderId: order.id,
      baselineVersion: order.baselineVersion,
      verdict,
      results: evaluation.results.map((result) => ({
        criterionId: result.criterionId,
        status: result.status,
        actualValue: result.actualValue,
        evidenceId: result.evidenceId,
        evidenceHash: result.evidenceHash,
        evidenceVersion: result.evidenceVersion,
        query: result.query,
        observedAt: result.observedAt,
        signedBy: result.signedBy,
        evaluatedAt: result.evaluatedAt
      })),
      evidenceRefs,
      checks,
      signedBy,
      signedAt: now,
      reason
    })
    const acceptanceId = newId('woacc')
    store.db
      .prepare(
        `INSERT INTO work_order_acceptances
           (id, order_id, project_id, baseline_version, verdict, results_json, evidence_refs_json,
            checks_json, signed_by, signed_at, reason, snapshot_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        acceptanceId,
        order.id,
        order.projectId,
        order.baselineVersion,
        verdict,
        JSON.stringify(evaluation.results),
        JSON.stringify(evidenceRefs),
        JSON.stringify(checks),
        signedBy,
        now,
        reason,
        snapshotHash,
        now
      )

    const nextRevision = order.revision + 1
    const changed = store.db
      .prepare(
        `UPDATE work_orders
         SET state = 'closed', revision = ?, updated_at = ?, last_transition_at = ?, closed_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(nextRevision, now, now, now, order.id, order.revision)
    if (Number(changed.changes) !== 1) {
      throw new WorkOrderError(C.VERSION_CONFLICT, '版本已变化，请刷新后重试', {
        details: { expectedRevision: input.expectedRevision, currentRevision: order.revision }
      })
    }

    const seqRow = store.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_order_transitions WHERE order_id = ?')
      .get(order.id) as SqlRow
    store.db
      .prepare(
        `INSERT INTO work_order_transitions
           (order_id, seq, action, from_state, to_state, from_revision, to_revision,
            baseline_version, actor, reason, metadata_json, created_at)
         VALUES (?, ?, 'close', ?, 'closed', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        order.id,
        Number(seqRow.seq) + 1,
        order.state,
        order.revision,
        nextRevision,
        order.baselineVersion,
        actor,
        reason,
        JSON.stringify({ acceptanceId, verdict, signedBy, checks, outcome: evaluation.outcome }),
        now
      )

    return {
      order: getWorkOrder(store, order.id) as NonNullable<ReturnType<typeof getWorkOrder>>,
      acceptance: getLatestWorkOrderAcceptance(store, order.id) as WorkOrderAcceptanceSnapshot
    }
  })
}

// ==================== 归因：来源事件幂等导入与按工单计数 ====================

function observationRowToModel(row: SqlRow): WorkOrderMetricObservation {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    orderId: nullableStr(row, 'order_id'),
    criterionId: nullableStr(row, 'criterion_id'),
    sourceEventKey: str(row, 'source_event_key'),
    metricKey: str(row, 'metric_key'),
    value: Number(row.value),
    unit: str(row, 'unit'),
    observedAt: str(row, 'observed_at'),
    windowStart: nullableStr(row, 'window_start'),
    windowEnd: nullableStr(row, 'window_end'),
    attribution: str(row, 'attribution') as WorkOrderMetricObservation['attribution'],
    source: str(row, 'source'),
    sourceRef: nullableStr(row, 'source_ref'),
    payload: parseJson<Record<string, unknown>>(nullableStr(row, 'payload_json'), {}),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at')
  }
}

export interface IngestWorkOrderMetricObservationInput {
  projectId: string
  sourceEventKey: string
  metricKey: string
  value: number
  unit?: string
  observedAt: string
  source: string
  orderId?: string | null
  criterionId?: string | null
  windowStart?: string | null
  windowEnd?: string | null
  sourceRef?: string | null
  payload?: Record<string, unknown>
}

export function getWorkOrderMetricObservation(store: AdeStore, observationId: string): WorkOrderMetricObservation | null {
  const row = store.db
    .prepare('SELECT * FROM work_order_metric_observations WHERE id = ?')
    .get(observationId) as SqlRow | undefined
  return row ? observationRowToModel(row) : null
}

export function getWorkOrderMetricObservationBySourceEvent(
  store: AdeStore,
  sourceEventKey: string
): WorkOrderMetricObservation | null {
  const row = store.db
    .prepare('SELECT * FROM work_order_metric_observations WHERE source_event_key = ?')
    .get(sourceEventKey) as SqlRow | undefined
  return row ? observationRowToModel(row) : null
}

export function ingestWorkOrderMetricObservation(
  store: AdeStore,
  input: IngestWorkOrderMetricObservationInput
): { observation: WorkOrderMetricObservation; inserted: boolean } {
  if (!nonEmpty(input.sourceEventKey)) throw new WorkOrderError(C.INVALID_INPUT, 'sourceEventKey 不能为空')
  if (!nonEmpty(input.metricKey)) throw new WorkOrderError(C.INVALID_INPUT, 'metricKey 不能为空')
  if (!nonEmpty(input.source)) throw new WorkOrderError(C.INVALID_INPUT, 'source 不能为空')
  if (!isIsoDate(input.observedAt)) throw new WorkOrderError(C.INVALID_INPUT, 'observedAt 必须是可解析的 ISO 时间')
  assertFiniteNumber(input.value, 'value')
  const unit = (input.unit ?? '').trim()

  return withTransaction(store, () => {
    if (!store.getProject(input.projectId)) {
      throw new WorkOrderError(C.NOT_FOUND, '项目不存在: ' + input.projectId)
    }
    const existing = getWorkOrderMetricObservationBySourceEvent(store, input.sourceEventKey)
    if (existing) {
      const same =
        existing.projectId === input.projectId &&
        existing.metricKey === input.metricKey &&
        existing.value === input.value &&
        existing.unit === unit &&
        existing.observedAt === input.observedAt &&
        existing.source === input.source
      if (!same) {
        throw new WorkOrderError(C.OBSERVATION_CONFLICT, '同一 sourceEventKey 已用于不同的指标观察', {
          details: { observationId: existing.id, sourceEventKey: input.sourceEventKey }
        })
      }
      return { observation: existing, inserted: false }
    }

    let orderId: string | null = input.orderId ?? null
    let criterionId: string | null = input.criterionId ?? null
    if (criterionId !== null && orderId === null) {
      throw new WorkOrderError(C.INVALID_INPUT, 'criterionId 只能在已归属工单时提供')
    }
    if (orderId !== null) {
      const order = getWorkOrder(store, orderId)
      if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + orderId)
      if (order.projectId !== input.projectId) {
        throw new WorkOrderError(C.CROSS_PROJECT_REFERENCE, '观察与工单不属于同一个项目', {
          details: { projectId: input.projectId, orderProjectId: order.projectId }
        })
      }
      if (criterionId !== null) {
        const criterion = listWorkOrderCriteria(store, order.id, order.baselineVersion).find(
          (entry) => entry.id === criterionId
        )
        if (!criterion) throw new WorkOrderError(C.CRITERION_NOT_FOUND, '当前基线中不存在条件: ' + criterionId)
      }
    } else {
      criterionId = null
    }

    const now = nowIso()
    const id = newId('woobs')
    store.db
      .prepare(
        `INSERT INTO work_order_metric_observations
           (id, project_id, order_id, criterion_id, source_event_key, metric_key, value, unit,
            observed_at, window_start, window_end, attribution, source, source_ref, payload_json,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        orderId,
        criterionId,
        input.sourceEventKey,
        input.metricKey,
        input.value,
        unit,
        input.observedAt,
        input.windowStart ?? null,
        input.windowEnd ?? null,
        orderId === null ? 'pending_attribution' : 'attributed',
        input.source,
        input.sourceRef ?? null,
        JSON.stringify(input.payload ?? {}),
        now,
        now
      )
    return { observation: getWorkOrderMetricObservation(store, id) as WorkOrderMetricObservation, inserted: true }
  })
}

export function attributeWorkOrderMetricObservation(
  store: AdeStore,
  input: { observationId: string; orderId: string; criterionId?: string | null }
): WorkOrderMetricObservation {
  return withTransaction(store, () => {
    const observation = getWorkOrderMetricObservation(store, input.observationId)
    if (!observation) throw new WorkOrderError(C.OBSERVATION_NOT_FOUND, '观察不存在: ' + input.observationId)
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (order.projectId !== observation.projectId) {
      throw new WorkOrderError(C.CROSS_PROJECT_REFERENCE, '观察与工单不属于同一个项目', {
        details: { projectId: observation.projectId, orderProjectId: order.projectId }
      })
    }
    if (observation.attribution === 'attributed') {
      if (observation.orderId === order.id) return observation
      throw new WorkOrderError(C.OBSERVATION_CONFLICT, '观察已归属其他工单，首版默认单一归属', {
        details: { observationId: observation.id, orderId: observation.orderId }
      })
    }
    const criterionId = input.criterionId ?? observation.criterionId ?? null
    if (criterionId !== null) {
      const criterion = listWorkOrderCriteria(store, order.id, order.baselineVersion).find(
        (entry) => entry.id === criterionId
      )
      if (!criterion) throw new WorkOrderError(C.CRITERION_NOT_FOUND, '当前基线中不存在条件: ' + criterionId)
    }
    store.db
      .prepare(
        `UPDATE work_order_metric_observations
         SET order_id = ?, criterion_id = ?, attribution = 'attributed', updated_at = ?
         WHERE id = ?`
      )
      .run(order.id, criterionId, nowIso(), observation.id)
    return getWorkOrderMetricObservation(store, observation.id) as WorkOrderMetricObservation
  })
}

export function listPendingWorkOrderAttribution(
  store: AdeStore,
  projectId?: string
): WorkOrderMetricObservation[] {
  const rows = (projectId
    ? store.db
        .prepare(
          "SELECT * FROM work_order_metric_observations WHERE attribution = 'pending_attribution' AND project_id = ? ORDER BY observed_at ASC, id ASC"
        )
        .all(projectId)
    : store.db
        .prepare(
          "SELECT * FROM work_order_metric_observations WHERE attribution = 'pending_attribution' ORDER BY observed_at ASC, id ASC"
        )
        .all()) as SqlRow[]
  return rows.map(observationRowToModel)
}

export function listWorkOrderMetricObservations(
  store: AdeStore,
  orderId: string,
  filter: { criterionId?: string; metricKey?: string } = {}
): WorkOrderMetricObservation[] {
  const clauses = ["order_id = ?", "attribution = 'attributed'"]
  const params: string[] = [orderId]
  if (filter.criterionId !== undefined) {
    clauses.push('criterion_id = ?')
    params.push(filter.criterionId)
  }
  if (filter.metricKey !== undefined) {
    clauses.push('metric_key = ?')
    params.push(filter.metricKey)
  }
  const rows = store.db
    .prepare('SELECT * FROM work_order_metric_observations WHERE ' + clauses.join(' AND ') + ' ORDER BY observed_at ASC, id ASC')
    .all(...params) as SqlRow[]
  return rows.map(observationRowToModel)
}

/**
 * 按工单归属汇总观察：只统计 order_id 等于本工单的观察。
 * 没有任何观察 → value: null, hasData: false（缺失，不是 0）；有值为 0 的观察 → value: 0。
 */
export function getWorkOrderMetricSummary(
  store: AdeStore,
  orderId: string,
  filter: { criterionId?: string; metricKey?: string } = {}
): WorkOrderMetricSummary {
  const observations = listWorkOrderMetricObservations(store, orderId, filter)
  const units = new Set(observations.map((obs) => obs.unit))
  const value = observations.length === 0 ? null : observations.reduce((sum, obs) => sum + obs.value, 0)
  const observedAt = observations.map((obs) => obs.observedAt).sort()
  return {
    orderId,
    metricKey: filter.metricKey ?? null,
    criterionId: filter.criterionId ?? null,
    value,
    count: observations.length,
    hasData: observations.length > 0,
    unit: units.size === 1 ? [...units][0] : null,
    firstObservedAt: observedAt.length > 0 ? observedAt[0] : null,
    lastObservedAt: observedAt.length > 0 ? observedAt[observedAt.length - 1] : null,
    observationIds: observations.map((obs) => obs.id)
  }
}

// ==================== 便捷别名 ====================

export const submitEvidence = submitWorkOrderEvidence
export const revokeEvidence = revokeWorkOrderEvidence
export const evaluate = evaluateOrder
export const ingestMetricObservation = ingestWorkOrderMetricObservation
export const attributeMetricObservation = attributeWorkOrderMetricObservation
export const getOrderMetricSummary = getWorkOrderMetricSummary
