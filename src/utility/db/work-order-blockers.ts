/**
 * TK-Money V1.4 R4 M5-D（PM-09）：工单 Blocker 的持久化与关闭验证。
 *
 * - work_order_blockers 保存阻塞字段；work_order_blocker_events 记录 sourceEventId → blocker
 *   的幂等账本，同一 sourceEventId 重放不新建、不重复合并。
 * - 同工单且 mergeKey 相同的 open blocker 合并（union criterionIds / taskIds / facts / alternatives）。
 * - 关闭必须给出处理证据引用并验证：evidence 指有效已通过证据；task 指恢复的任务；
 *   coverage 指重算后的覆盖已修复。关闭时重算受影响条件，仍有 gap 则拒绝（GAP_REMAINS）。
 */
import type { WorkOrderCoverageEvidence, WorkOrderCoverageReport, WorkOrderCoverageStatus } from '../../shared/work-order-coverage-contracts'
import type { WorkOrderCriterionResultStatus, WorkOrderEvaluation } from '../../shared/work-order-contracts'
import {
  WORK_ORDER_BLOCKER_ERROR_CODES as B,
  WorkOrderBlockerError,
  type CloseWorkOrderBlockerInput,
  type CreateWorkOrderBlockerInput,
  type CreateWorkOrderBlockerResult,
  type UpdateWorkOrderBlockerInput,
  type WorkOrderBlocker,
  type WorkOrderBlockerAlternative,
  type WorkOrderBlockerCloseReceipt,
  type WorkOrderBlockerFact,
  type WorkOrderBlockerKind,
  type WorkOrderBlockerState,
  type WorkOrderBlockerSourceEvent
} from '../../shared/work-order-blockers-contracts'
import { evaluateOrder, getWorkOrderEvidence } from './work-order-acceptance'
import { getWorkOrderCoverage } from './work-order-coverage'
import { getWorkOrder, getWorkOrderTaskLink } from './work-orders'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

const BLOCKER_KINDS = new Set<string>([
  'task_failed', 'delivery_rejected', 'cancellation_gap', 'coverage_gap',
  'evidence_invalidated', 'evidence_version_changed', 'data_updated', 'recheck_due', 'manual'
])
const BLOCKER_STATES = new Set<string>(['open', 'resolved'])
const RESOLUTION_KINDS = new Set<string>(['evidence', 'task', 'coverage'])

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function str(row: SqlRow, key: string): string {
  return String(row[key] ?? '')
}

function nullableStr(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value == null ? null : String(value)
}

function isParsableTime(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value))
}

function cleanStrings(values: readonly string[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values ?? []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function cleanFacts(facts: readonly WorkOrderBlockerFact[] | undefined): WorkOrderBlockerFact[] {
  const out: WorkOrderBlockerFact[] = []
  const seen = new Set<string>()
  for (const fact of facts ?? []) {
    if (!fact || typeof fact.code !== 'string' || !fact.code.trim()) continue
    if (typeof fact.message !== 'string') continue
    const clean: WorkOrderBlockerFact = { code: fact.code.trim(), message: fact.message }
    if (fact.taskId) clean.taskId = fact.taskId
    if (fact.criterionId) clean.criterionId = fact.criterionId
    if (fact.data !== undefined) clean.data = fact.data
    const key = [clean.code, clean.message, clean.taskId ?? '', clean.criterionId ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function cleanAlternatives(list: readonly WorkOrderBlockerAlternative[] | undefined): WorkOrderBlockerAlternative[] {
  const out: WorkOrderBlockerAlternative[] = []
  const seen = new Set<string>()
  for (const alternative of list ?? []) {
    if (!alternative || typeof alternative.id !== 'string' || !alternative.id.trim()) continue
    if (seen.has(alternative.id)) continue
    seen.add(alternative.id)
    out.push(alternative)
  }
  return out
}

function blockerRowToModel(store: AdeStore, row: SqlRow): WorkOrderBlocker {
  const id = str(row, 'id')
  const sourceEventIds = (store.db
    .prepare('SELECT source_event_id FROM work_order_blocker_events WHERE blocker_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(id) as SqlRow[]).map((item) => String(item.source_event_id))
  return {
    id,
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    sourceEventId: str(row, 'source_event_id'),
    sourceEventIds,
    sourceTaskId: nullableStr(row, 'source_task_id'),
    kind: str(row, 'kind') as WorkOrderBlockerKind,
    facts: parseJson<WorkOrderBlockerFact[]>(nullableStr(row, 'facts_json'), []),
    reason: str(row, 'reason'),
    criterionIds: parseJson<string[]>(nullableStr(row, 'criterion_ids_json'), []),
    taskIds: parseJson<string[]>(nullableStr(row, 'task_ids_json'), []),
    owner: str(row, 'owner'),
    decideBy: nullableStr(row, 'decide_by'),
    nextCheck: str(row, 'next_check'),
    state: str(row, 'state') as WorkOrderBlockerState,
    mergeKey: str(row, 'merge_key'),
    alternatives: parseJson<WorkOrderBlockerAlternative[]>(nullableStr(row, 'alternatives_json'), []),
    resolutionRef: nullableStr(row, 'resolution_ref'),
    resolutionKind: (nullableStr(row, 'resolution_kind') as WorkOrderBlocker['resolutionKind']) ?? null,
    resolutionNote: nullableStr(row, 'resolution_note'),
    resolution: parseJson<Record<string, unknown> | null>(nullableStr(row, 'resolution_json'), null),
    resolvedAt: nullableStr(row, 'resolved_at'),
    resolvedBy: nullableStr(row, 'resolved_by'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at')
  }
}

export function getWorkOrderBlocker(store: AdeStore, blockerId: string): WorkOrderBlocker | null {
  const row = store.db.prepare('SELECT * FROM work_order_blockers WHERE id = ?').get(blockerId) as SqlRow | undefined
  return row ? blockerRowToModel(store, row) : null
}

export interface ListWorkOrderBlockersFilter {
  orderId?: string
  projectId?: string
  state?: WorkOrderBlockerState
  sourceTaskId?: string
  /** 列出 next_check <= 该时间的 open blocker。 */
  dueAt?: string
}

export function listWorkOrderBlockers(store: AdeStore, filter: ListWorkOrderBlockersFilter = {}): WorkOrderBlocker[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.orderId) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.state) { clauses.push('state = ?'); params.push(filter.state) }
  if (filter.sourceTaskId) { clauses.push('source_task_id = ?'); params.push(filter.sourceTaskId) }
  if (filter.dueAt) { clauses.push('next_check <= ?'); params.push(filter.dueAt) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM work_order_blockers' + where + ' ORDER BY created_at ASC, rowid ASC')
    .all(...params) as SqlRow[]
  return rows.map((row) => blockerRowToModel(store, row))
}

export function listDueWorkOrderBlockers(store: AdeStore, at: string = nowIso(), projectId?: string): WorkOrderBlocker[] {
  const open = listWorkOrderBlockers(store, { state: 'open', ...(projectId ? { projectId } : {}) })
  return open.filter((blocker) => Number.isFinite(Date.parse(blocker.nextCheck)) && Date.parse(blocker.nextCheck) <= Date.parse(at))
}

export function listWorkOrderBlockerSourceEvents(store: AdeStore, blockerId: string): WorkOrderBlockerSourceEvent[] {
  const rows = store.db
    .prepare('SELECT * FROM work_order_blocker_events WHERE blocker_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(blockerId) as SqlRow[]
  return rows.map((row) => ({
    sourceEventId: str(row, 'source_event_id'),
    blockerId: str(row, 'blocker_id'),
    kind: str(row, 'kind') as WorkOrderBlockerKind,
    occurredAt: str(row, 'occurred_at'),
    payload: parseJson<Record<string, unknown>>(nullableStr(row, 'payload_json'), {}),
    createdAt: str(row, 'created_at')
  }))
}

function defaultMergeKey(orderId: string, kind: string, criterionIds: string[], taskIds: string[], sourceEventId: string): string {
  const criteria = [...criterionIds].sort().join('|')
  const tasks = [...taskIds].sort().join('|')
  return [orderId, kind, criteria || tasks || sourceEventId].join(':')
}

interface BlockerScopeContext {
  projectId: string
  ownerId: string
  criterionIds: Set<string>
  taskIds: Set<string>
}

function loadScopeContext(store: AdeStore, orderId: string): BlockerScopeContext {
  const order = getWorkOrder(store, orderId)
  if (!order) throw new WorkOrderBlockerError(B.NOT_FOUND, '工单不存在: ' + orderId, { orderId })
  const criteria = order.baselineVersion > 0
    ? (store.db.prepare('SELECT id FROM work_order_criteria WHERE order_id = ? AND baseline_version = ?').all(orderId, order.baselineVersion) as SqlRow[]).map((row) => String(row.id))
    : []
  const tasks = store.listTasks(order.projectId).map((task) => task.id)
  return {
    projectId: order.projectId,
    ownerId: order.ownerId,
    criterionIds: new Set(criteria),
    taskIds: new Set(tasks)
  }
}

function assertBlockerRefs(scope: BlockerScopeContext, criterionIds: string[], taskIds: string[], sourceTaskId?: string | null): void {
  const missingCriteria = criterionIds.filter((id) => !scope.criterionIds.has(id))
  if (missingCriteria.length > 0) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, '未知的 criterionId: ' + missingCriteria.join(', '), { missingCriteria })
  }
  const missingTasks = taskIds.filter((id) => !scope.taskIds.has(id))
  if (missingTasks.length > 0) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, '未知的 taskId: ' + missingTasks.join(', '), { missingTasks })
  }
  if (sourceTaskId && !scope.taskIds.has(sourceTaskId)) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, '未知的 sourceTaskId: ' + sourceTaskId, { sourceTaskId })
  }
}

function assertTimes(decideBy: string | null | undefined, nextCheck: string | undefined): void {
  if (decideBy != null && !isParsableTime(decideBy)) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, 'decideBy 必须是可解析的时间')
  }
  if (nextCheck !== undefined && !isParsableTime(nextCheck)) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, 'nextCheck 必须是可解析的时间')
  }
}

export interface CreateWorkOrderBlockerOptions {
  occurredAt?: string
  payload?: Record<string, unknown>
  createdAt?: string
}

/**
 * 幂等创建 / 合并 blocker。
 * - 同一 sourceEventId 重放：原样返回，不新增行。
 * - 同工单 + mergeKey 的 open blocker 已存在：合并事实、条件、任务与替代方案。
 * - 否则新建，并把 sourceEventId 记入 work_order_blocker_events。
 */
export function createWorkOrderBlocker(
  store: AdeStore,
  input: CreateWorkOrderBlockerInput,
  options: CreateWorkOrderBlockerOptions = {}
): CreateWorkOrderBlockerResult {
  if (!input || typeof input !== 'object') throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 输入必须是对象')
  const sourceEventId = typeof input.sourceEventId === 'string' ? input.sourceEventId.trim() : ''
  if (!sourceEventId) throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 必须提供 sourceEventId')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 必须说明 reason')
  if (!BLOCKER_KINDS.has(input.kind)) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, '未知的 blocker kind: ' + String(input.kind))
  }
  assertTimes(input.decideBy ?? null, input.nextCheck)
  if (!isParsableTime(input.nextCheck)) throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 必须提供可解析的 nextCheck')

  return withTransaction(store, () => {
    const at = options.createdAt ?? nowIso()
    const occurredAt = options.occurredAt ?? at
    const existingEvent = store.db
      .prepare('SELECT blocker_id FROM work_order_blocker_events WHERE source_event_id = ?')
      .get(sourceEventId) as SqlRow | undefined
    if (existingEvent) {
      const blocker = getWorkOrderBlocker(store, String(existingEvent.blocker_id))
      if (!blocker) throw new WorkOrderBlockerError(B.NOT_FOUND, 'sourceEventId 对应的 blocker 缺失')
      if (blocker.orderId !== input.orderId) {
        throw new WorkOrderBlockerError(B.SOURCE_EVENT_CONFLICT, '同一 sourceEventId 已属于另一张工单', {
          sourceEventId, existingOrderId: blocker.orderId, requestedOrderId: input.orderId
        })
      }
      return { blocker, inserted: false, merged: false, duplicateSourceEvent: true }
    }

    const scope = loadScopeContext(store, input.orderId)
    const criterionIds = cleanStrings(input.criterionIds)
    const taskIds = cleanStrings(input.taskIds)
    const facts = cleanFacts(input.facts)
    const alternatives = cleanAlternatives(input.alternatives)
    assertBlockerRefs(scope, criterionIds, taskIds, input.sourceTaskId ?? null)
    const owner = (input.owner ?? scope.ownerId).trim()
    if (!owner) throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 必须有 owner')
    const mergeKey = (input.mergeKey?.trim() || defaultMergeKey(input.orderId, input.kind, criterionIds, taskIds, sourceEventId))

    const existingOpen = store.db
      .prepare("SELECT * FROM work_order_blockers WHERE order_id = ? AND state = 'open' AND merge_key = ? ORDER BY created_at ASC, rowid ASC LIMIT 1")
      .get(input.orderId, mergeKey) as SqlRow | undefined

    if (existingOpen) {
      const existing = blockerRowToModel(store, existingOpen)
      const mergedCriteria = cleanStrings([...existing.criterionIds, ...criterionIds])
      const mergedTasks = cleanStrings([...existing.taskIds, ...taskIds])
      const mergedFacts = cleanFacts([...existing.facts, ...facts])
      const mergedAlternatives = cleanAlternatives([...existing.alternatives, ...alternatives])
      const mergedNextCheck = Date.parse(input.nextCheck) < Date.parse(existing.nextCheck) ? input.nextCheck : existing.nextCheck
      const mergedReason = existing.reason.includes(reason) ? existing.reason : existing.reason + '；' + reason
      store.db
        .prepare(
          `UPDATE work_order_blockers SET criterion_ids_json = ?, task_ids_json = ?, facts_json = ?,
             alternatives_json = ?, next_check = ?, reason = ?, decide_by = COALESCE(decide_by, ?),
             owner = CASE WHEN owner = '' THEN ? ELSE owner END, updated_at = ? WHERE id = ?`
        )
        .run(
          JSON.stringify(mergedCriteria), JSON.stringify(mergedTasks), JSON.stringify(mergedFacts),
          JSON.stringify(mergedAlternatives), mergedNextCheck, mergedReason,
          input.decideBy ?? null, owner, at, existing.id
        )
      store.db
        .prepare(
          `INSERT INTO work_order_blocker_events (source_event_id, blocker_id, kind, occurred_at, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(sourceEventId, existing.id, input.kind, occurredAt, JSON.stringify(options.payload ?? {}), at)
      return { blocker: getWorkOrderBlocker(store, existing.id)!, inserted: false, merged: true, duplicateSourceEvent: false }
    }

    const id = newId('woblk')
    store.db
      .prepare(
        `INSERT INTO work_order_blockers (
           id, project_id, order_id, source_event_id, source_task_id, kind, facts_json, reason,
           criterion_ids_json, task_ids_json, owner, decide_by, next_check, state, merge_key,
           alternatives_json, resolution_ref, resolution_kind, resolution_note, resolution_json,
           resolved_at, resolved_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(
        id, scope.projectId, input.orderId, sourceEventId, input.sourceTaskId ?? null, input.kind,
        JSON.stringify(facts), reason, JSON.stringify(criterionIds), JSON.stringify(taskIds), owner,
        input.decideBy ?? null, input.nextCheck, mergeKey, JSON.stringify(alternatives), at, at
      )
    store.db
      .prepare(
        `INSERT INTO work_order_blocker_events (source_event_id, blocker_id, kind, occurred_at, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sourceEventId, id, input.kind, occurredAt, JSON.stringify(options.payload ?? {}), at)
    return { blocker: getWorkOrderBlocker(store, id)!, inserted: true, merged: false, duplicateSourceEvent: false }
  })
}

export function updateWorkOrderBlocker(store: AdeStore, input: UpdateWorkOrderBlockerInput): WorkOrderBlocker {
  if (!input || typeof input.blockerId !== 'string' || !input.blockerId.trim()) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, 'updateWorkOrderBlocker 必须提供 blockerId')
  }
  return withTransaction(store, () => {
    const existing = getWorkOrderBlocker(store, input.blockerId)
    if (!existing) throw new WorkOrderBlockerError(B.NOT_FOUND, 'blocker 不存在: ' + input.blockerId)
    if (existing.state === 'resolved') {
      throw new WorkOrderBlockerError(B.ALREADY_RESOLVED, 'blocker 已关闭，不能更新: ' + input.blockerId)
    }
    assertTimes(input.decideBy, input.nextCheck)
    const scope = loadScopeContext(store, existing.orderId)
    const criterionIds = input.criterionIds === undefined ? existing.criterionIds : cleanStrings(input.criterionIds)
    const taskIds = input.taskIds === undefined ? existing.taskIds : cleanStrings(input.taskIds)
    assertBlockerRefs(scope, criterionIds, taskIds)
    const owner = input.owner === undefined ? existing.owner : input.owner.trim()
    if (!owner) throw new WorkOrderBlockerError(B.INVALID_INPUT, 'blocker 必须有 owner')
    const at = input.at ?? nowIso()
    const facts = input.facts === undefined ? existing.facts : cleanFacts(input.facts)
    const alternatives = input.alternatives === undefined ? existing.alternatives : cleanAlternatives(input.alternatives)
    store.db
      .prepare(
        `UPDATE work_order_blockers SET owner = ?, decide_by = ?, next_check = ?, reason = ?,
           facts_json = ?, criterion_ids_json = ?, task_ids_json = ?, alternatives_json = ?, updated_at = ?
         WHERE id = ? AND state = 'open'`
      )
      .run(
        owner, input.decideBy === undefined ? existing.decideBy : input.decideBy,
        input.nextCheck ?? existing.nextCheck, input.reason === undefined ? existing.reason : input.reason,
        JSON.stringify(facts), JSON.stringify(criterionIds), JSON.stringify(taskIds),
        JSON.stringify(alternatives), at, existing.id
      )
    store.recordAudit({
      projectId: existing.projectId,
      actor: input.actor ?? 'manager',
      action: 'work_order.blocker_updated',
      eventType: 'work_order_blocker',
      decision: 'allowed',
      reason: input.note ?? '更新工单阻塞信息',
      metadataJson: JSON.stringify({ blockerId: existing.id, orderId: existing.orderId, nextCheck: input.nextCheck ?? existing.nextCheck })
    })
    return getWorkOrderBlocker(store, existing.id)!
  })
}

/** 把 evaluation 的逐条件状态映射为覆盖引擎可用的证据注入（同源，不伪造）。 */
export function workOrderCoverageEvidenceFromEvaluation(evaluation: WorkOrderEvaluation): WorkOrderCoverageEvidence[] {
  return evaluation.results.map((result) => ({
    id: result.evidenceId ?? 'wo-eval-missing:' + evaluation.orderId + ':' + result.criterionId,
    orderId: evaluation.orderId,
    baselineVersion: evaluation.baselineVersion,
    criterionId: result.criterionId,
    verdict: result.status === 'passed' ? 'passed' : result.status === 'failed' ? 'failed' : result.status === 'pending' ? 'pending' : 'inconclusive',
    taskId: null,
    recordedAt: result.observedAt,
    expiresAt: null,
    revoked: false,
    sourceRef: result.evidenceId
  }))
}

export interface WorkOrderBlockedConditionState {
  orderId: string
  projectId: string
  baselineVersion: number
  at: string
  evaluation: WorkOrderEvaluation
  coverage: WorkOrderCoverageReport
  criteria: Array<{
    criterionId: string
    statement: string
    required: boolean
    coverageStatus: WorkOrderCoverageStatus
    evaluationStatus: WorkOrderCriterionResultStatus
    gap: boolean
    evidenceId: string | null
    code: string | null
  }>
  gapCriterionIds: string[]
  affectedCriterionIds: string[]
}

/**
 * 关闭阻塞或复查时的统一重算入口：以验收证据（evaluateOrder）为证据源，
 * 再交给覆盖引擎算 verified / covered / partial / uncovered 与 gaps。
 */
export function getWorkOrderBlockedConditionState(
  store: AdeStore,
  orderId: string,
  options: { at?: string; forReview?: boolean } = {}
): WorkOrderBlockedConditionState | null {
  const order = getWorkOrder(store, orderId)
  if (!order || order.baselineVersion < 1) return null
  const at = options.at ?? nowIso()
  const evaluation = evaluateOrder(store, { orderId, at, forReview: options.forReview === true })
  const evidence = workOrderCoverageEvidenceFromEvaluation(evaluation)
  const coverage = getWorkOrderCoverage(store, orderId, { evidence, now: at })
  if (!coverage) return null
  const coverageById = new Map(coverage.criteria.map((item) => [item.criterionId, item]))
  const criteria = evaluation.results.map((result) => {
    const item = coverageById.get(result.criterionId)
    return {
      criterionId: result.criterionId,
      statement: result.statement,
      required: result.required,
      coverageStatus: (item?.status ?? 'uncovered') as WorkOrderCoverageStatus,
      evaluationStatus: result.status,
      gap: item?.gap ?? result.required,
      evidenceId: result.evidenceId,
      code: result.code
    }
  })
  return {
    orderId,
    projectId: order.projectId,
    baselineVersion: order.baselineVersion,
    at,
    evaluation,
    coverage,
    criteria,
    gapCriterionIds: criteria.filter((item) => item.gap).map((item) => item.criterionId),
    affectedCriterionIds: coverage.criteria.filter((item) => item.status !== 'verified').map((item) => item.criterionId)
  }
}

function invalidResolution(message: string, details: Record<string, unknown> = {}): never {
  throw new WorkOrderBlockerError(B.RESOLUTION_INVALID, message, details)
}

/**
 * 验证并关闭一条 blocker。
 * - 没有 resolutionRef → RESOLUTION_REQUIRED。
 * - evidence：引用必须是当前基线、active、在重算 evaluation 中 passed 的同工单证据。
 * - task：引用必须是同项目、仍非 failed/cancelled 且与阻塞相关的任务。
 * - coverage：以重算后的覆盖修复作为处理证据（ref 仍必须非空）。
 * - 任一受影响条件重算后仍 gap → GAP_REMAINS，blocker 保持 open。
 */
export function closeWorkOrderBlocker(store: AdeStore, input: CloseWorkOrderBlockerInput): WorkOrderBlockerCloseReceipt {
  if (!input || typeof input.blockerId !== 'string' || !input.blockerId.trim()) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, 'closeWorkOrderBlocker 必须提供 blockerId')
  }
  if (!RESOLUTION_KINDS.has(input.resolutionKind)) {
    throw new WorkOrderBlockerError(B.INVALID_INPUT, '未知的 resolutionKind: ' + String(input.resolutionKind))
  }
  return withTransaction(store, () => {
    const blocker = getWorkOrderBlocker(store, input.blockerId)
    if (!blocker) throw new WorkOrderBlockerError(B.NOT_FOUND, 'blocker 不存在: ' + input.blockerId)
    if (blocker.state === 'resolved') {
      throw new WorkOrderBlockerError(B.ALREADY_RESOLVED, 'blocker 已关闭: ' + input.blockerId)
    }
    const resolutionRef = typeof input.resolutionRef === 'string' ? input.resolutionRef.trim() : ''
    if (!resolutionRef) {
      throw new WorkOrderBlockerError(B.RESOLUTION_REQUIRED, '关闭 blocker 必须提供处理证据 resolutionRef', { blockerId: blocker.id })
    }
    const at = input.at ?? nowIso()
    if (!isParsableTime(at)) throw new WorkOrderBlockerError(B.INVALID_INPUT, '关闭时间 at 必须是可解析的时间')
    const state = getWorkOrderBlockedConditionState(store, blocker.orderId, { at })
    if (!state) invalidResolution('工单没有已确认基线，无法重算受影响条件', { orderId: blocker.orderId })

    if (input.resolutionKind === 'evidence') {
      const evidence = getWorkOrderEvidence(store, resolutionRef)
      if (!evidence) invalidResolution('处理证据不存在: ' + resolutionRef, { resolutionRef })
      if (evidence.orderId !== blocker.orderId) invalidResolution('处理证据不属于该工单', { resolutionRef })
      if (evidence.baselineVersion !== state.evaluation.baselineVersion) invalidResolution('处理证据不属于当前基线版本', { resolutionRef })
      if (evidence.status !== 'active') invalidResolution('处理证据不是 active（已撤销或被取代）: ' + evidence.status, { resolutionRef })
      const result = state.evaluation.results.find((item) => item.criterionId === evidence.criterionId)
      if (!result || result.status !== 'passed' || result.evidenceId !== evidence.id) {
        invalidResolution('处理证据未在重算中通过对应条件', { resolutionRef, criterionId: evidence.criterionId, status: result?.status ?? null })
      }
      if (blocker.criterionIds.length > 0 && !blocker.criterionIds.includes(evidence.criterionId)) {
        invalidResolution('处理证据对应的条件不在本阻塞的受影响条件中', { resolutionRef, criterionId: evidence.criterionId })
      }
    } else if (input.resolutionKind === 'task') {
      const task = store.getTask(resolutionRef)
      if (!task) invalidResolution('处理任务不存在: ' + resolutionRef, { resolutionRef })
      if (task.projectId !== blocker.projectId) invalidResolution('处理任务不属于该工单项目', { resolutionRef })
      if (task.status === 'failed' || task.status === 'cancelled') {
        invalidResolution('处理任务仍处于失败/取消状态: ' + task.status, { resolutionRef, status: task.status })
      }
      const link = getWorkOrderTaskLink(store, task.id)
      const related = blocker.taskIds.includes(task.id) || task.id === blocker.sourceTaskId ||
        (link !== null && link.criterionIds.some((id) => blocker.criterionIds.includes(id)))
      if (blocker.criterionIds.length > 0 && !related) {
        invalidResolution('处理任务与阻塞的受影响条件无关', { resolutionRef })
      }
    }

    const remainingGapCriterionIds = blocker.criterionIds.filter((criterionId) => {
      const item = state.criteria.find((candidate) => candidate.criterionId === criterionId)
      return item ? item.gap : false
    })
    if (blocker.criterionIds.length > 0 && remainingGapCriterionIds.length > 0) {
      throw new WorkOrderBlockerError(
        B.GAP_REMAINS,
        '关闭后重算仍有受影响条件存在缺口: ' + remainingGapCriterionIds.join(', '),
        { blockerId: blocker.id, remainingGapCriterionIds, criteria: state.criteria }
      )
    }

    const resolutionSnapshot = {
      at,
      resolutionKind: input.resolutionKind,
      resolutionRef,
      note: input.note ?? null,
      evaluationOutcome: state.evaluation.outcome,
      criteria: state.criteria.map((item) => ({
        criterionId: item.criterionId, evaluationStatus: item.evaluationStatus,
        coverageStatus: item.coverageStatus, gap: item.gap, evidenceId: item.evidenceId
      })),
      gapCriterionIds: state.gapCriterionIds
    }
    const actor = input.actor ?? 'manager'
    store.db
      .prepare(
        `UPDATE work_order_blockers SET state = 'resolved', resolution_ref = ?, resolution_kind = ?,
           resolution_note = ?, resolution_json = ?, resolved_at = ?, resolved_by = ?, updated_at = ?
         WHERE id = ? AND state = 'open'`
      )
      .run(resolutionRef, input.resolutionKind, input.note ?? null, JSON.stringify(resolutionSnapshot), at, actor, at, blocker.id)
    store.recordAudit({
      projectId: blocker.projectId,
      actor,
      action: 'work_order.blocker_resolved',
      eventType: 'work_order_blocker',
      decision: 'allowed',
      reason: '关闭阻塞：' + blocker.reason,
      beforeJson: JSON.stringify({ blockerId: blocker.id, state: blocker.state, nextCheck: blocker.nextCheck }),
      afterJson: JSON.stringify({ blockerId: blocker.id, state: 'resolved', remainingGapCriterionIds }),
      metadataJson: JSON.stringify({
        orderId: blocker.orderId, resolutionKind: input.resolutionKind, resolutionRef,
        affectedCriterionIds: blocker.criterionIds, evaluationOutcome: state.evaluation.outcome
      })
    })
    return {
      blocker: getWorkOrderBlocker(store, blocker.id)!,
      evaluation: state.evaluation,
      coverage: state.coverage,
      affectedCriterionIds: blocker.criterionIds,
      affectedTaskIds: blocker.taskIds,
      remainingGapCriterionIds,
      closedAt: at
    }
  })
}

export const resolveWorkOrderBlocker = closeWorkOrderBlocker
export const getBlocker = getWorkOrderBlocker
export const listBlockers = listWorkOrderBlockers
export const createBlocker = createWorkOrderBlocker
