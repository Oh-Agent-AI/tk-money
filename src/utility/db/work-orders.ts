/**
 * TK-Money V1.4 R4 M5-A（PM-01–PM-05）：需求工单主链的存储与宿主服务。
 *
 * - 工单（work_orders）：稳定的工单 id、项目、owner、生命周期状态、revision 乐观锁。
 * - 提案（work_order_proposals）：draft / pending_confirmation 跨重启保存，confirmOrder 读取。
 * - 基线（work_order_baselines / work_order_criteria）：版本追加；DB 触发器禁止改写或删除。
 * - 任务关联（work_order_task_links）：direct / support / exploration 三类的宿主校验。
 * - 确认幂等账本（work_order_requests）：同 requestId 同参数重放原回执；不同参数冲突。
 * - 生命周期事件（work_order_transitions）：每次状态转换都留 applied 记录。
 *
 * M5-C（PM-12–15）的验收判定、证据写入与验收签收在 ./work-order-acceptance.ts。
 * 覆盖差异、阻塞与 UI 不在本模块。
 */
import { createHash } from 'node:crypto'
import type { TaskStatus } from '../../shared/contracts'
import {
  WORK_ORDER_ACTION_TRANSITIONS,
  WORK_ORDER_ERROR_CODES,
  WorkOrderError,
  validateWorkOrderProposalContent,
  validateWorkOrderTaskLinkShape,
  type WorkerCriterionGap,
  type WorkerWorkOrderContext,
  type WorkOrder,
  type WorkOrderBaseline,
  type WorkOrderConfirmationReceipt,
  type WorkOrderConstraint,
  type WorkOrderCriterion,
  type WorkOrderCriterionTarget,
  type WorkOrderIntent,
  type WorkOrderLinkPurpose,
  type WorkOrderOriginalRef,
  type WorkOrderProposal,
  type WorkOrderProposalContent,
  type WorkOrderState,
  type WorkOrderSummary,
  type WorkOrderTaskLink,
  type WorkOrderTransitionAction,
  type WorkOrderTransitionRecord,
  type WorkOrderValidationIssue
} from '../../shared/work-order-contracts'
import { newId, nowIso, parseJsonArray, withTransaction, type SqlRow } from './store-shared'
import { ensureArtifactBindingSharesForProject } from '../executor/artifact-binding-resolution'
import type { AdeStore } from './store'
import {
  closeOrderWithAcceptance,
  evaluateOrder,
  flagAcceptanceReviewForBaselineChange,
  getWorkOrderAcceptanceState,
  type CloseOrderInput
} from './work-order-acceptance'
import type { WorkOrderAcceptanceReceipt } from '../../shared/work-order-contracts'

const C = WORK_ORDER_ERROR_CODES

export const WORKER_AUTHORIZATION_NOTICE =
  '文档、网页与模型建议不授予权限；执行前仍按已确认工单基线与当次授权校验。'

// ==================== 输入类型 ====================

export interface WorkOrderProposalResult {
  order: WorkOrder
  proposal: WorkOrderProposal
}

export interface CreateWorkOrderProposalInput {
  projectId: string
  content: WorkOrderProposalContent
  /** 初始状态只能是 draft 或 clarifying；默认 draft。 */
  state?: 'draft' | 'clarifying'
}

export interface UpdateWorkOrderProposalInput {
  proposalId: string
  expectedRevision: number
  content: WorkOrderProposalContent
}

export interface SubmitWorkOrderProposalInput {
  proposalId: string
  expectedRevision: number
  actor?: string
}

export interface ConfirmOrderInput {
  proposalId: string
  expectedRevision: number
  requestId: string
  actor?: string
}

export type WorkOrderLifecycleAction =
  | 'clarify'
  | 'pause'
  | 'resume'
  | 'start_review'
  | 'close'
  | 'cancel'
  | 'reopen'
  | 'return_for_rework'

export interface TransitionWorkOrderInput {
  orderId: string
  expectedRevision: number
  action: WorkOrderLifecycleAction
  actor?: string
  reason?: string | null
  resumeOwner?: string | null
}

export type WorkOrderLifecycleInput = Omit<TransitionWorkOrderInput, 'action'>

export interface CreateBaselineRevisionProposalInput {
  orderId: string
  expectedRevision: number
  content: WorkOrderProposalContent
  actor?: string
}

export interface LinkTaskInput {
  taskId: string
  orderId: string
  /** 缺省为工单当前 baselineVersion。必须等于当前版本。 */
  baselineVersion?: number
  purpose: WorkOrderLinkPurpose
  criterionIds?: string[]
  supports?: string[]
  purposeNote?: string
  question?: string | null
  stopCondition?: string | null
  reviewAt?: string | null
  resourceLimit?: string | null
}

export interface TaskWorkOrderView {
  link: WorkOrderTaskLink
  summary: WorkOrderSummary
  criteria: WorkOrderCriterion[]
  gaps: WorkerCriterionGap[]
}

// ==================== 内部工具 ====================

function str(row: SqlRow, key: string): string {
  const value = row[key]
  return value === null || value === undefined ? '' : String(value)
}

function nullableStr(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value === null || value === undefined ? null : String(value)
}

function num(row: SqlRow, key: string): number {
  return Number(row[key] ?? 0)
}

function canonicalize(value: unknown): unknown {
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry === undefined ? null : entry))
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

/** 提案内容的稳定哈希：键排序、undefined 省略。只用于内容一致性校验，不是授权。 */
export function workOrderContentHash(content: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(content))).digest('hex')
}

function confirmFingerprint(proposalId: string, expectedRevision: number): string {
  return createHash('sha256')
    .update(JSON.stringify({ kind: 'confirm', proposalId, expectedRevision }))
    .digest('hex')
}

function normalizeContent(content: WorkOrderProposalContent): WorkOrderProposalContent {
  return {
    ...content,
    planId: content.planId ?? null,
    deadline: content.deadline ?? null,
    timezone: content.timezone ?? null,
    pendingAuthorizations: content.pendingAuthorizations ?? [],
    notes: content.notes ?? null,
    constraints: content.constraints ?? [],
    criteria: content.criteria ?? []
  }
}

function contentError(issues: WorkOrderValidationIssue[]): WorkOrderError {
  const code = issues.some((issue) => issue.path.startsWith('criteria'))
    ? C.CRITERION_INVALID
    : C.INVALID_INPUT
  return new WorkOrderError(code, '提案内容未通过校验', { issues })
}

function versionConflict(expectedRevision: number, currentRevision: number): WorkOrderError {
  return new WorkOrderError(C.VERSION_CONFLICT, '版本已变化，请刷新后重试', {
    details: { expectedRevision, currentRevision }
  })
}

function assertExpectedRevision(order: WorkOrder, expectedRevision: number): void {
  if (order.revision !== expectedRevision) throw versionConflict(expectedRevision, order.revision)
}

// ==================== 行映射 ====================

function rowToWorkOrder(row: SqlRow): WorkOrder {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    title: str(row, 'title'),
    ownerId: str(row, 'owner_id'),
    state: str(row, 'state') as WorkOrderState,
    revision: num(row, 'revision'),
    baselineVersion: num(row, 'baseline_version'),
    planId: nullableStr(row, 'plan_id'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
    confirmedAt: nullableStr(row, 'confirmed_at'),
    lastTransitionAt: nullableStr(row, 'last_transition_at'),
    pausedAt: nullableStr(row, 'paused_at'),
    closedAt: nullableStr(row, 'closed_at'),
    cancelledAt: nullableStr(row, 'cancelled_at')
  }
}

function rowToProposal(row: SqlRow): WorkOrderProposal {
  return {
    id: str(row, 'id'),
    orderId: str(row, 'order_id'),
    projectId: str(row, 'project_id'),
    status: str(row, 'status') as WorkOrderProposal['status'],
    targetBaselineVersion: num(row, 'target_baseline_version'),
    content: JSON.parse(str(row, 'content_json')) as WorkOrderProposalContent,
    contentHash: str(row, 'content_hash'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
    submittedAt: nullableStr(row, 'submitted_at'),
    confirmedAt: nullableStr(row, 'confirmed_at'),
    confirmedBy: nullableStr(row, 'confirmed_by')
  }
}

function rowToCriterion(row: SqlRow): WorkOrderCriterion {
  const weightRaw = row.weight
  const weight = weightRaw === null || weightRaw === undefined ? 1 : Number(weightRaw)
  const criterion: WorkOrderCriterion = {
    id: str(row, 'id'),
    statement: str(row, 'statement'),
    required: num(row, 'required') === 1,
    method: str(row, 'method'),
    scope: str(row, 'scope'),
    source: str(row, 'source'),
    target: JSON.parse(str(row, 'target_json')) as WorkOrderCriterionTarget,
    window: row.window_json === null || row.window_json === undefined
      ? null
      : JSON.parse(str(row, 'window_json')) as WorkOrderCriterion['window'],
    verifier: str(row, 'verifier')
  }
  if (weight !== 1) criterion.weight = weight
  return criterion
}

function rowToTaskLink(row: SqlRow): WorkOrderTaskLink {
  return {
    id: str(row, 'id'),
    taskId: str(row, 'task_id'),
    orderId: str(row, 'order_id'),
    projectId: str(row, 'project_id'),
    baselineVersion: num(row, 'baseline_version'),
    purpose: str(row, 'purpose') as WorkOrderLinkPurpose,
    criterionIds: parseJsonArray<string>(row.criterion_ids_json),
    supports: parseJsonArray<string>(row.supports_json),
    purposeNote: str(row, 'purpose_note'),
    question: nullableStr(row, 'question'),
    stopCondition: nullableStr(row, 'stop_condition'),
    reviewAt: nullableStr(row, 'review_at'),
    resourceLimit: nullableStr(row, 'resource_limit'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at')
  }
}

function rowToTransition(row: SqlRow): WorkOrderTransitionRecord {
  return {
    orderId: str(row, 'order_id'),
    seq: num(row, 'seq'),
    action: str(row, 'action') as WorkOrderTransitionAction,
    fromState: str(row, 'from_state') as WorkOrderState,
    toState: str(row, 'to_state') as WorkOrderState,
    fromRevision: num(row, 'from_revision'),
    toRevision: num(row, 'to_revision'),
    baselineVersion: num(row, 'baseline_version'),
    actor: str(row, 'actor'),
    reason: nullableStr(row, 'reason'),
    metadata: JSON.parse(str(row, 'metadata_json') || '{}') as Record<string, unknown>,
    createdAt: str(row, 'created_at')
  }
}

// ==================== 读取 ====================

export function getWorkOrder(store: AdeStore, orderId: string): WorkOrder | null {
  const row = store.db.prepare('SELECT * FROM work_orders WHERE id = ?').get(orderId) as SqlRow | undefined
  return row ? rowToWorkOrder(row) : null
}

/** 项目内工单列表（只按 project_id 过滤）。M6-A 总览读取用，不跨项目。 */
export function listWorkOrders(store: AdeStore, projectId: string): WorkOrder[] {
  const rows = store.db
    .prepare('SELECT * FROM work_orders WHERE project_id = ? ORDER BY updated_at DESC, id ASC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToWorkOrder)
}

export function getWorkOrderProposal(store: AdeStore, proposalId: string): WorkOrderProposal | null {
  const row = store.db
    .prepare('SELECT * FROM work_order_proposals WHERE id = ?')
    .get(proposalId) as SqlRow | undefined
  return row ? rowToProposal(row) : null
}

export function listWorkOrderProposals(store: AdeStore, orderId: string): WorkOrderProposal[] {
  const rows = store.db
    .prepare('SELECT * FROM work_order_proposals WHERE order_id = ? ORDER BY rowid ASC')
    .all(orderId) as SqlRow[]
  return rows.map(rowToProposal)
}

export function listWorkOrderCriteria(
  store: AdeStore,
  orderId: string,
  version?: number
): WorkOrderCriterion[] {
  let resolved = version
  if (resolved === undefined) {
    const order = getWorkOrder(store, orderId)
    if (!order || order.baselineVersion < 1) return []
    resolved = order.baselineVersion
  }
  if (resolved < 1) return []
  const rows = store.db
    .prepare(
      'SELECT * FROM work_order_criteria WHERE order_id = ? AND baseline_version = ? ORDER BY ordinal ASC, id ASC'
    )
    .all(orderId, resolved) as SqlRow[]
  return rows.map(rowToCriterion)
}

export function getWorkOrderBaseline(
  store: AdeStore,
  orderId: string,
  version?: number
): WorkOrderBaseline | null {
  let resolved = version
  if (resolved === undefined) {
    const order = getWorkOrder(store, orderId)
    if (!order || order.baselineVersion < 1) return null
    resolved = order.baselineVersion
  }
  const row = store.db
    .prepare('SELECT * FROM work_order_baselines WHERE order_id = ? AND version = ?')
    .get(orderId, resolved) as SqlRow | undefined
  if (!row) return null
  return {
    orderId: str(row, 'order_id'),
    version: num(row, 'version'),
    projectId: str(row, 'project_id'),
    title: str(row, 'title'),
    ownerId: str(row, 'owner_id'),
    originalRef: JSON.parse(str(row, 'original_ref_json')) as WorkOrderOriginalRef,
    intent: JSON.parse(str(row, 'intent_json')) as WorkOrderIntent,
    constraints: parseJsonArray<WorkOrderConstraint>(row.constraints_json),
    criteria: listWorkOrderCriteria(store, orderId, resolved),
    planId: nullableStr(row, 'plan_id'),
    deadline: nullableStr(row, 'deadline'),
    timezone: nullableStr(row, 'timezone'),
    pendingAuthorizations: parseJsonArray<string>(row.pending_authorizations_json),
    approvedBy: str(row, 'approved_by'),
    approvedAt: str(row, 'approved_at'),
    sourceProposalId: nullableStr(row, 'source_proposal_id'),
    createdAt: str(row, 'created_at')
  }
}

export function listWorkOrderBaselines(store: AdeStore, orderId: string): WorkOrderBaseline[] {
  const rows = store.db
    .prepare('SELECT version FROM work_order_baselines WHERE order_id = ? ORDER BY version ASC')
    .all(orderId) as SqlRow[]
  return rows
    .map((row) => getWorkOrderBaseline(store, orderId, num(row, 'version')))
    .filter((entry): entry is WorkOrderBaseline => entry !== null)
}

export function listWorkOrderTaskLinks(
  store: AdeStore,
  orderId: string,
  baselineVersion?: number
): WorkOrderTaskLink[] {
  const rows = (baselineVersion === undefined
    ? store.db
        .prepare('SELECT * FROM work_order_task_links WHERE order_id = ? ORDER BY created_at ASC, id ASC')
        .all(orderId)
    : store.db
        .prepare(
          'SELECT * FROM work_order_task_links WHERE order_id = ? AND baseline_version = ? ORDER BY created_at ASC, id ASC'
        )
        .all(orderId, baselineVersion)) as SqlRow[]
  return rows.map(rowToTaskLink)
}

export function getWorkOrderTaskLink(store: AdeStore, taskId: string): WorkOrderTaskLink | null {
  const row = store.db
    .prepare('SELECT * FROM work_order_task_links WHERE task_id = ?')
    .get(taskId) as SqlRow | undefined
  return row ? rowToTaskLink(row) : null
}

export function listWorkOrderTransitions(store: AdeStore, orderId: string): WorkOrderTransitionRecord[] {
  const rows = store.db
    .prepare('SELECT * FROM work_order_transitions WHERE order_id = ? ORDER BY seq ASC')
    .all(orderId) as SqlRow[]
  return rows.map(rowToTransition)
}

// ==================== 生命周期事件写入 ====================

function insertTransition(
  store: AdeStore,
  params: {
    orderId: string
    action: WorkOrderTransitionAction
    fromState: WorkOrderState
    toState: WorkOrderState
    fromRevision: number
    toRevision: number
    baselineVersion: number
    actor: string
    reason: string | null
    metadata?: Record<string, unknown>
    at: string
  }
): void {
  const seqRow = store.db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_order_transitions WHERE order_id = ?')
    .get(params.orderId) as SqlRow
  store.db
    .prepare(
      `INSERT INTO work_order_transitions
         (order_id, seq, action, from_state, to_state, from_revision, to_revision,
          baseline_version, actor, reason, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.orderId,
      num(seqRow, 'seq') + 1,
      params.action,
      params.fromState,
      params.toState,
      params.fromRevision,
      params.toRevision,
      params.baselineVersion,
      params.actor,
      params.reason,
      JSON.stringify(params.metadata ?? {}),
      params.at
    )
}

// ==================== 提案：创建、编辑、提交 ====================

export function createWorkOrderProposal(
  store: AdeStore,
  input: CreateWorkOrderProposalInput
): WorkOrderProposalResult {
  const content = normalizeContent(input.content)
  const issues = validateWorkOrderProposalContent(content)
  if (issues.length > 0) throw contentError(issues)
  const initialState = input.state ?? 'draft'
  if (initialState !== 'draft' && initialState !== 'clarifying') {
    throw new WorkOrderError(C.INVALID_INPUT, '初始状态只能是 draft 或 clarifying')
  }

  return withTransaction(store, () => {
    if (!store.getProject(input.projectId)) {
      throw new WorkOrderError(C.NOT_FOUND, '项目不存在: ' + input.projectId)
    }
    const now = nowIso()
    const orderId = newId('wo')
    const proposalId = newId('wop')
    store.db
      .prepare(
        `INSERT INTO work_orders
           (id, project_id, title, owner_id, state, revision, baseline_version, plan_id,
            created_at, updated_at, confirmed_at, last_transition_at, closed_at, cancelled_at, paused_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`
      )
      .run(orderId, input.projectId, content.title, content.ownerId, initialState, content.planId, now, now)
    store.db
      .prepare(
        `INSERT INTO work_order_proposals
           (id, order_id, project_id, status, target_baseline_version, content_json, content_hash,
            created_at, updated_at, submitted_at, confirmed_at, confirmed_by)
         VALUES (?, ?, ?, 'draft', 1, ?, ?, ?, ?, NULL, NULL, NULL)`
      )
      .run(
        proposalId,
        orderId,
        input.projectId,
        JSON.stringify(content),
        workOrderContentHash(content),
        now,
        now
      )
    return {
      order: getWorkOrder(store, orderId) as WorkOrder,
      proposal: getWorkOrderProposal(store, proposalId) as WorkOrderProposal
    }
  })
}

export function updateWorkOrderProposal(
  store: AdeStore,
  input: UpdateWorkOrderProposalInput
): WorkOrderProposalResult {
  const content = normalizeContent(input.content)
  const issues = validateWorkOrderProposalContent(content)
  if (issues.length > 0) throw contentError(issues)

  return withTransaction(store, () => {
    const proposal = getWorkOrderProposal(store, input.proposalId)
    if (!proposal) throw new WorkOrderError(C.PROPOSAL_NOT_FOUND, '提案不存在: ' + input.proposalId)
    const order = getWorkOrder(store, proposal.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + proposal.orderId)
    assertExpectedRevision(order, input.expectedRevision)
    if (proposal.status !== 'draft' && proposal.status !== 'pending_confirmation') {
      throw new WorkOrderError(C.PROPOSAL_NOT_PENDING, '该提案已不可编辑（状态 ' + proposal.status + '）')
    }
    if (order.state !== 'draft' && order.state !== 'clarifying' && order.state !== 'pending_confirmation') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '工单处于 ' + order.state + '，不能编辑提案')
    }
    const now = nowIso()
    store.db
      .prepare(
        `UPDATE work_order_proposals
         SET content_json = ?, content_hash = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(JSON.stringify(content), workOrderContentHash(content), now, proposal.id)
    store.db
      .prepare(
        `UPDATE work_orders
         SET title = ?, owner_id = ?, plan_id = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(content.title, content.ownerId, content.planId, now, order.id, order.revision)
    return {
      order: getWorkOrder(store, order.id) as WorkOrder,
      proposal: getWorkOrderProposal(store, proposal.id) as WorkOrderProposal
    }
  })
}

export function submitWorkOrderProposal(
  store: AdeStore,
  input: SubmitWorkOrderProposalInput
): WorkOrderProposalResult {
  return withTransaction(store, () => {
    const proposal = getWorkOrderProposal(store, input.proposalId)
    if (!proposal) throw new WorkOrderError(C.PROPOSAL_NOT_FOUND, '提案不存在: ' + input.proposalId)
    const order = getWorkOrder(store, proposal.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + proposal.orderId)
    assertExpectedRevision(order, input.expectedRevision)
    if (proposal.status !== 'draft') {
      throw new WorkOrderError(C.PROPOSAL_NOT_PENDING, '只有 draft 提案可以提交确认')
    }
    if (order.state !== 'draft' && order.state !== 'clarifying') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '工单处于 ' + order.state + '，不能提交确认')
    }
    const content = normalizeContent(proposal.content)
    const issues = validateWorkOrderProposalContent(content)
    if (issues.length > 0) throw contentError(issues)

    const now = nowIso()
    const nextRevision = order.revision + 1
    store.db
      .prepare(
        `UPDATE work_order_proposals
         SET status = 'pending_confirmation', submitted_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(now, now, proposal.id)
    const changed = store.db
      .prepare(
        `UPDATE work_orders
         SET state = 'pending_confirmation', revision = ?, updated_at = ?, last_transition_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(nextRevision, now, now, order.id, order.revision)
    if (Number(changed.changes) !== 1) throw versionConflict(input.expectedRevision, order.revision)
    insertTransition(store, {
      orderId: order.id,
      action: 'submit',
      fromState: order.state,
      toState: 'pending_confirmation',
      fromRevision: order.revision,
      toRevision: nextRevision,
      baselineVersion: order.baselineVersion,
      actor: input.actor ?? 'user',
      reason: null,
      at: now
    })
    return {
      order: getWorkOrder(store, order.id) as WorkOrder,
      proposal: getWorkOrderProposal(store, proposal.id) as WorkOrderProposal
    }
  })
}

// ==================== confirmOrder：原子写基线 + 幂等账本 ====================

export function confirmOrder(store: AdeStore, input: ConfirmOrderInput): WorkOrderConfirmationReceipt {
  if (typeof input.requestId !== 'string' || input.requestId.trim() === '') {
    throw new WorkOrderError(C.INVALID_INPUT, 'requestId 不能为空')
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new WorkOrderError(C.INVALID_INPUT, 'expectedRevision 必须是非负整数')
  }
  const fingerprint = confirmFingerprint(input.proposalId, input.expectedRevision)

  return withTransaction(store, () => {
    const prior = store.db
      .prepare('SELECT fingerprint, response_json FROM work_order_requests WHERE request_id = ?')
      .get(input.requestId) as SqlRow | undefined
    if (prior) {
      if (str(prior, 'fingerprint') !== fingerprint) {
        throw new WorkOrderError(
          C.REQUEST_CONFLICT,
          '同一 requestId 已用于不同的确认参数，请换新的 requestId'
        )
      }
      return JSON.parse(str(prior, 'response_json')) as WorkOrderConfirmationReceipt
    }

    const proposal = getWorkOrderProposal(store, input.proposalId)
    if (!proposal) throw new WorkOrderError(C.PROPOSAL_NOT_FOUND, '提案不存在: ' + input.proposalId)
    const order = getWorkOrder(store, proposal.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + proposal.orderId)

    // 旧 expectedRevision 必须明确返回 VERSION_CONFLICT（即使提案已被确认）。
    assertExpectedRevision(order, input.expectedRevision)

    if (proposal.status !== 'pending_confirmation') {
      throw new WorkOrderError(C.PROPOSAL_NOT_PENDING, '提案状态是 ' + proposal.status + '，不能确认')
    }
    if (proposal.targetBaselineVersion !== order.baselineVersion + 1) {
      throw new WorkOrderError(C.BASELINE_VERSION_CONFLICT, '提案目标基线与工单当前基线不一致', {
        details: {
          targetBaselineVersion: proposal.targetBaselineVersion,
          baselineVersion: order.baselineVersion
        }
      })
    }
    const isInitialConfirmation = order.baselineVersion === 0
    if (isInitialConfirmation && order.state !== 'pending_confirmation') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '初始确认要求工单处于 pending_confirmation')
    }
    if (!isInitialConfirmation && order.state !== 'active') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '基线改版确认要求工单处于 active')
    }

    const content = normalizeContent(proposal.content)
    const issues = validateWorkOrderProposalContent(content)
    if (issues.length > 0) throw contentError(issues)
    if (workOrderContentHash(content) !== proposal.contentHash) {
      throw new WorkOrderError(C.CONTENT_HASH_MISMATCH, '提案内容哈希与落库不一致')
    }

    const now = nowIso()
    const actor = input.actor ?? 'user'
    const version = proposal.targetBaselineVersion
    const nextRevision = order.revision + 1

    store.db
      .prepare(
        `INSERT INTO work_order_baselines
           (order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
            constraints_json, plan_id, deadline, timezone, pending_authorizations_json,
            approved_by, approved_at, source_proposal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        order.id,
        version,
        order.projectId,
        content.title,
        content.ownerId,
        JSON.stringify(content.originalRef),
        JSON.stringify(content.intent),
        JSON.stringify(content.constraints),
        content.planId,
        content.deadline,
        content.timezone,
        JSON.stringify(content.pendingAuthorizations),
        actor,
        now,
        proposal.id,
        now
      )
    const insertCriterion = store.db.prepare(
      `INSERT INTO work_order_criteria
         (order_id, baseline_version, id, ordinal, required, statement, method, scope, source,
          target_json, window_json, verifier, weight)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    content.criteria.forEach((criterion, index) => {
      insertCriterion.run(
        order.id,
        version,
        criterion.id,
        index,
        criterion.required ? 1 : 0,
        criterion.statement,
        criterion.method,
        criterion.scope,
        criterion.source,
        JSON.stringify(criterion.target),
        criterion.window === null ? null : JSON.stringify(criterion.window),
        criterion.verifier,
        criterion.weight ?? 1
      )
    })

    const changed = store.db
      .prepare(
        `UPDATE work_orders
         SET state = 'active', revision = ?, baseline_version = ?, title = ?, owner_id = ?, plan_id = ?,
             confirmed_at = ?, updated_at = ?, last_transition_at = ?, paused_at = NULL,
             closed_at = NULL, cancelled_at = NULL
         WHERE id = ? AND revision = ?`
      )
      .run(
        nextRevision,
        version,
        content.title,
        content.ownerId,
        content.planId,
        now,
        now,
        now,
        order.id,
        order.revision
      )
    if (Number(changed.changes) !== 1) throw versionConflict(input.expectedRevision, order.revision)

    store.db
      .prepare(
        `UPDATE work_order_proposals
         SET status = 'confirmed', confirmed_at = ?, confirmed_by = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(now, actor, now, proposal.id)
    store.db
      .prepare(
        `UPDATE work_order_proposals
         SET status = 'superseded', updated_at = ?
         WHERE order_id = ? AND status = 'pending_confirmation' AND id <> ?`
      )
      .run(now, order.id, proposal.id)

    insertTransition(store, {
      orderId: order.id,
      action: 'confirm',
      fromState: order.state,
      toState: 'active',
      fromRevision: order.revision,
      toRevision: nextRevision,
      baselineVersion: version,
      actor,
      reason: null,
      metadata: { proposalId: proposal.id },
      at: now
    })
    flagAcceptanceReviewForBaselineChange(store, order.id, version, now)

    const receipt: WorkOrderConfirmationReceipt = {
      requestId: input.requestId,
      orderId: order.id,
      proposalId: proposal.id,
      projectId: order.projectId,
      state: 'active',
      revision: nextRevision,
      baselineVersion: version,
      confirmedBy: actor,
      confirmedAt: now,
      criterionIds: content.criteria.map((criterion) => criterion.id),
      planId: content.planId
    }
    store.db
      .prepare(
        `INSERT INTO work_order_requests
           (request_id, order_id, proposal_id, project_id, request_kind, fingerprint, response_json, created_at)
         VALUES (?, ?, ?, ?, 'confirm', ?, ?, ?)`
      )
      .run(
        input.requestId,
        order.id,
        proposal.id,
        order.projectId,
        fingerprint,
        JSON.stringify(receipt),
        now
      )
    return receipt
  })
}

// ==================== 基线改版（追加不可覆写的下一版本） ====================

export function createBaselineRevisionProposal(
  store: AdeStore,
  input: CreateBaselineRevisionProposalInput
): WorkOrderProposalResult {
  const content = normalizeContent(input.content)
  const issues = validateWorkOrderProposalContent(content)
  if (issues.length > 0) throw contentError(issues)

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    assertExpectedRevision(order, input.expectedRevision)
    if (order.state !== 'active') {
      throw new WorkOrderError(C.INVALID_TRANSITION, '只有 active 工单可以提交基线改版提案')
    }
    if (order.baselineVersion < 1) throw new WorkOrderError(C.NO_BASELINE, '工单还没有已确认基线')

    const now = nowIso()
    const proposalId = newId('wop')
    const targetVersion = order.baselineVersion + 1
    store.db
      .prepare(
        `UPDATE work_order_proposals
         SET status = 'superseded', updated_at = ?
         WHERE order_id = ? AND status = 'pending_confirmation'`
      )
      .run(now, order.id)
    store.db
      .prepare(
        `INSERT INTO work_order_proposals
           (id, order_id, project_id, status, target_baseline_version, content_json, content_hash,
            created_at, updated_at, submitted_at, confirmed_at, confirmed_by)
         VALUES (?, ?, ?, 'pending_confirmation', ?, ?, ?, ?, ?, ?, NULL, NULL)`
      )
      .run(
        proposalId,
        order.id,
        order.projectId,
        targetVersion,
        JSON.stringify(content),
        workOrderContentHash(content),
        now,
        now,
        now
      )
    const changed = store.db
      .prepare('UPDATE work_orders SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
      .run(now, order.id, order.revision)
    if (Number(changed.changes) !== 1) throw versionConflict(input.expectedRevision, order.revision)
    return {
      order: getWorkOrder(store, order.id) as WorkOrder,
      proposal: getWorkOrderProposal(store, proposalId) as WorkOrderProposal
    }
  })
}

// ==================== 生命周期转换 ====================

export function transitionWorkOrder(store: AdeStore, input: TransitionWorkOrderInput): WorkOrder {
  if (input.action === 'close') {
    throw new WorkOrderError(C.INVALID_INPUT, 'close 必须通过 closeOrder 完成验收签收（结论、核对与快照）')
  }
  const spec = WORK_ORDER_ACTION_TRANSITIONS[input.action]
  if (!spec) throw new WorkOrderError(C.INVALID_INPUT, '未知的生命周期动作: ' + input.action)
  const reason = input.reason?.trim() || null
  if (
    (input.action === 'pause' || input.action === 'cancel' || input.action === 'reopen' ||
      input.action === 'return_for_rework') && !reason
  ) {
    throw new WorkOrderError(C.INVALID_INPUT, input.action + ' 必须说明 reason')
  }

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    assertExpectedRevision(order, input.expectedRevision)
    if (!spec.from.includes(order.state) || order.state === spec.to) {
      throw new WorkOrderError(
        C.INVALID_TRANSITION,
        '工单不能从 ' + order.state + ' 执行 ' + input.action,
        { details: { from: order.state, to: spec.to, action: input.action } }
      )
    }
    const now = nowIso()
    const nextRevision = order.revision + 1
    const metadata: Record<string, unknown> = {}
    if (input.action === 'pause') metadata.resumeOwner = input.resumeOwner?.trim() || order.ownerId
    if (input.action === 'reopen') {
      metadata.previousSnapshot = {
        state: order.state,
        revision: order.revision,
        baselineVersion: order.baselineVersion
      }
    }
    let pausedAt = order.pausedAt
    let closedAt = order.closedAt
    let cancelledAt = order.cancelledAt
    if (input.action === 'pause') pausedAt = now
    if (input.action === 'resume') pausedAt = null
    if (input.action === 'close') closedAt = now
    if (input.action === 'cancel') cancelledAt = now
    if (input.action === 'reopen') {
      closedAt = null
      cancelledAt = null
    }
    const changed = store.db
      .prepare(
        `UPDATE work_orders
         SET state = ?, revision = ?, updated_at = ?, last_transition_at = ?,
             paused_at = ?, closed_at = ?, cancelled_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(spec.to, nextRevision, now, now, pausedAt, closedAt, cancelledAt, order.id, order.revision)
    if (Number(changed.changes) !== 1) throw versionConflict(input.expectedRevision, order.revision)
    insertTransition(store, {
      orderId: order.id,
      action: input.action,
      fromState: order.state,
      toState: spec.to,
      fromRevision: order.revision,
      toRevision: nextRevision,
      baselineVersion: order.baselineVersion,
      actor: input.actor ?? 'user',
      reason,
      metadata,
      at: now
    })
    return getWorkOrder(store, order.id) as WorkOrder
  })
}

export function clarifyOrder(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'clarify' })
}

export function pauseOrder(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'pause' })
}

export function resumeOrder(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'resume' })
}

export function startOrderReview(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'start_review' })
}

export function closeOrder(store: AdeStore, input: CloseOrderInput): WorkOrderAcceptanceReceipt {
  return closeOrderWithAcceptance(store, input)
}

export function cancelOrder(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'cancel' })
}

export function reopenOrder(store: AdeStore, input: WorkOrderLifecycleInput): WorkOrder {
  return transitionWorkOrder(store, { ...input, action: 'reopen' })
}

// ==================== TaskLink ====================

function wouldCreateLinkCycle(
  store: AdeStore,
  orderId: string,
  taskId: string,
  newSupports: string[]
): boolean {
  const rows = store.db
    .prepare('SELECT task_id, supports_json FROM work_order_task_links WHERE order_id = ?')
    .all(orderId) as SqlRow[]
  const adjacency = new Map<string, string[]>()
  for (const row of rows) {
    adjacency.set(str(row, 'task_id'), parseJsonArray<string>(row.supports_json))
  }
  adjacency.set(taskId, [...(adjacency.get(taskId) ?? []), ...newSupports])
  const seen = new Set<string>()
  const stack = [...newSupports]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (current === taskId) return true
    if (seen.has(current)) continue
    seen.add(current)
    for (const next of adjacency.get(current) ?? []) stack.push(next)
  }
  return false
}

export function linkTask(store: AdeStore, input: LinkTaskInput): WorkOrderTaskLink {
  const criterionIds = [...new Set(input.criterionIds ?? [])]
  const supports = [...new Set(input.supports ?? [])]
  const shape = {
    purpose: input.purpose,
    criterionIds,
    supports,
    purposeNote: input.purposeNote ?? '',
    question: input.question ?? null,
    stopCondition: input.stopCondition ?? null,
    reviewAt: input.reviewAt ?? null,
    resourceLimit: input.resourceLimit ?? null
  }
  const shapeIssues = validateWorkOrderTaskLinkShape(shape)
  if (shapeIssues.length > 0) {
    throw new WorkOrderError(C.TASK_LINK_INVALID, 'TaskLink 不满足贡献声明约束', {
      issues: shapeIssues
    })
  }

  return withTransaction(store, () => {
    const task = store.getTask(input.taskId)
    if (!task) throw new WorkOrderError(C.TASK_NOT_FOUND, '任务不存在: ' + input.taskId)
    const order = getWorkOrder(store, input.orderId)
    if (!order) throw new WorkOrderError(C.NOT_FOUND, '工单不存在: ' + input.orderId)
    if (task.projectId !== order.projectId) {
      throw new WorkOrderError(C.CROSS_PROJECT_REFERENCE, '任务与工单不属于同一个项目', {
        details: { taskProjectId: task.projectId, orderProjectId: order.projectId }
      })
    }
    if (order.baselineVersion < 1) {
      throw new WorkOrderError(C.NO_BASELINE, '工单还没有已确认基线，不能关联任务')
    }
    const baselineVersion = input.baselineVersion ?? order.baselineVersion
    if (baselineVersion !== order.baselineVersion) {
      throw new WorkOrderError(C.BASELINE_VERSION_CONFLICT, '只能关联工单当前基线版本', {
        details: { requested: baselineVersion, current: order.baselineVersion }
      })
    }
    if (order.state !== 'active' && order.state !== 'paused' && order.state !== 'in_review') {
      throw new WorkOrderError(C.ORDER_NOT_LINKABLE, '工单处于 ' + order.state + '，不能新增任务关联')
    }
    const existing = store.db
      .prepare('SELECT id, order_id FROM work_order_task_links WHERE task_id = ?')
      .get(input.taskId) as SqlRow | undefined
    if (existing) {
      throw new WorkOrderError(C.TASK_ALREADY_LINKED, '任务已关联工单: ' + str(existing, 'order_id'), {
        details: { linkId: str(existing, 'id'), orderId: str(existing, 'order_id') }
      })
    }
    const criteria = listWorkOrderCriteria(store, order.id, baselineVersion)
    const criterionSet = new Set(criteria.map((criterion) => criterion.id))
    for (const criterionId of criterionIds) {
      if (!criterionSet.has(criterionId)) {
        throw new WorkOrderError(C.CRITERION_NOT_FOUND, '基线中不存在条件: ' + criterionId, {
          details: { criterionId, baselineVersion }
        })
      }
    }
    for (const downstreamId of supports) {
      if (downstreamId === input.taskId) {
        throw new WorkOrderError(C.TASK_LINK_INVALID, '任务不能把自己列为下游任务')
      }
      const downstream = store.getTask(downstreamId)
      if (!downstream) throw new WorkOrderError(C.TASK_NOT_FOUND, '下游任务不存在: ' + downstreamId)
      if (downstream.projectId !== order.projectId) {
        throw new WorkOrderError(C.CROSS_PROJECT_REFERENCE, '下游任务不属于工单项目', {
          details: { downstreamTaskId: downstreamId, projectId: downstream.projectId }
        })
      }
    }
    if (supports.length > 0 && wouldCreateLinkCycle(store, order.id, input.taskId, supports)) {
      throw new WorkOrderError(C.TASK_LINK_CYCLE, '支撑任务的下游引用会形成环路')
    }

    const now = nowIso()
    const linkId = newId('wol')
    store.db
      .prepare(
        `INSERT INTO work_order_task_links
           (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json,
            supports_json, purpose_note, question, stop_condition, review_at, resource_limit,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        linkId,
        input.taskId,
        order.id,
        order.projectId,
        baselineVersion,
        input.purpose,
        JSON.stringify(criterionIds),
        JSON.stringify(supports),
        input.purposeNote ?? '',
        input.question ?? null,
        input.stopCondition ?? null,
        input.reviewAt ?? null,
        input.resourceLimit ?? null,
        now,
        now
      )
    // 动态追加的下游任务往往在 Plan Patch 之后再建立工单关联；此时补齐符合条件且未被撤销的共享授权。
    ensureArtifactBindingSharesForProject(store, order.projectId)
    return getWorkOrderTaskLink(store, input.taskId) as WorkOrderTaskLink
  })
}

/** 按任务查询已关联的工单摘要、基线与条件（同一次读取）。 */
export function getTaskWorkOrderView(store: AdeStore, taskId: string): TaskWorkOrderView | null {
  const link = getWorkOrderTaskLink(store, taskId)
  if (!link) return null
  const summary = getOrderSummary(store, link.orderId)
  if (!summary) return null
  const relevantIds = relevantCriterionIds(store, link)
  const byId = new Map(summary.criteria.map((criterion) => [criterion.id, criterion]))
  const criteria = relevantIds
    .map((id) => byId.get(id))
    .filter((criterion): criterion is WorkOrderCriterion => Boolean(criterion))
  const gaps = criteria.map((criterion) => unknownGap(criterion))
  return { link, summary, criteria, gaps }
}

function unknownGap(criterion: WorkOrderCriterion): WorkerCriterionGap {
  return {
    criterionId: criterion.id,
    status: 'unknown',
    currentValue: null,
    target: criterion.target,
    note: '尚未接入度量与验收（PM-12 之后）；当前值与差距未知，不得视为 0 或通过。'
  }
}

function relevantCriterionIds(store: AdeStore, link: WorkOrderTaskLink): string[] {
  const links = listWorkOrderTaskLinks(store, link.orderId, link.baselineVersion)
  const byTask = new Map(links.map((entry) => [entry.taskId, entry]))
  const ids: string[] = []
  const seenIds = new Set<string>()
  const visited = new Set<string>()
  const stack = [link.taskId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (visited.has(current)) continue
    visited.add(current)
    const entry = byTask.get(current)
    if (!entry) continue
    for (const id of entry.criterionIds) {
      if (!seenIds.has(id)) {
        seenIds.add(id)
        ids.push(id)
      }
    }
    for (const next of entry.supports) stack.push(next)
  }
  return ids
}

// ==================== getOrderSummary：同一 baselineVersion 的单次读取 ====================

export function getOrderSummary(store: AdeStore, orderId: string): WorkOrderSummary | null {
  return withTransaction(store, () => {
    const order = getWorkOrder(store, orderId)
    if (!order) return null
    const baseline = order.baselineVersion > 0 ? getWorkOrderBaseline(store, orderId, order.baselineVersion) : null
    const criteria = baseline ? baseline.criteria : []
    const taskLinks = order.baselineVersion > 0
      ? listWorkOrderTaskLinks(store, orderId, order.baselineVersion)
      : []
    const proposals = listWorkOrderProposals(store, orderId)
    const pending = proposals.filter((proposal) => proposal.status === 'pending_confirmation')
    const pendingProposal = pending.length > 0 ? pending[pending.length - 1] : null
    const counts = {
      criteriaTotal: criteria.length,
      criteriaRequired: criteria.filter((criterion) => criterion.required).length,
      criteriaOptional: criteria.filter((criterion) => !criterion.required).length,
      taskLinks: taskLinks.length,
      directLinks: taskLinks.filter((link) => link.purpose === 'direct').length,
      supportLinks: taskLinks.filter((link) => link.purpose === 'support').length,
      explorationLinks: taskLinks.filter((link) => link.purpose === 'exploration').length,
      linkedTasks: new Set(taskLinks.map((link) => link.taskId)).size,
      pendingProposals: pending.length
    }
    const progress = baseline ? evaluateOrder(store, { orderId: order.id }) : null
    const acceptance = order.baselineVersion > 0 ? getWorkOrderAcceptanceState(store, order.id) : null
    return {
      orderId: order.id,
      projectId: order.projectId,
      title: order.title,
      ownerId: order.ownerId,
      state: order.state,
      revision: order.revision,
      baselineVersion: order.baselineVersion,
      planId: order.planId,
      order,
      baseline,
      criteria,
      taskLinks,
      counts,
      timestamps: {
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        confirmedAt: order.confirmedAt,
        lastTransitionAt: order.lastTransitionAt,
        pausedAt: order.pausedAt,
        closedAt: order.closedAt,
        cancelledAt: order.cancelledAt
      },
      pendingProposal,
      progress,
      acceptance
    }
  })
}

export const getWorkOrderSummary = getOrderSummary

// ==================== Worker 上下文（M5-A 最小版本） ====================

export function getWorkerWorkOrderContext(
  store: AdeStore,
  taskId: string
): WorkerWorkOrderContext | null {
  const task = store.getTask(taskId)
  if (!task) return null
  const link = getWorkOrderTaskLink(store, taskId)
  if (!link) return null
  const order = getWorkOrder(store, link.orderId)
  if (!order) return null
  const baseline = getWorkOrderBaseline(store, link.orderId, link.baselineVersion)
  if (!baseline) return null
  const relevantIds = relevantCriterionIds(store, link)
  const byId = new Map(baseline.criteria.map((criterion) => [criterion.id, criterion]))
  const criteria = relevantIds
    .map((id) => byId.get(id))
    .filter((criterion): criterion is WorkOrderCriterion => Boolean(criterion))
  const downstream = link.supports
    .map((downstreamId) => store.getTask(downstreamId))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => ({ taskId: entry.id, title: entry.title, status: entry.status as TaskStatus }))

  const runRow = store.db
    .prepare(
      `SELECT id, status, input_version, artifact_ids_json
       FROM agent_runs WHERE task_id = ?
       ORDER BY started_at DESC, id DESC LIMIT 1`
    )
    .get(taskId) as SqlRow | undefined
  const artifactRows = store.db
    .prepare(
      `SELECT id, version_no, sha256 FROM assets
       WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT 20`
    )
    .all(taskId) as SqlRow[]

  return {
    taskId: task.id,
    taskTitle: task.title,
    taskStatus: task.status,
    orderId: order.id,
    orderState: order.state,
    orderRevision: order.revision,
    baselineVersion: link.baselineVersion,
    intentSummary: baseline.intent.summary,
    expectedOutcome: baseline.intent.expectedOutcome,
    constraints: baseline.constraints,
    criteria,
    gaps: criteria.map((criterion) => unknownGap(criterion)),
    contribution: {
      purpose: link.purpose,
      criterionIds: link.criterionIds,
      supports: link.supports,
      purposeNote: link.purposeNote,
      question: link.question,
      stopCondition: link.stopCondition,
      reviewAt: link.reviewAt,
      resourceLimit: link.resourceLimit
    },
    downstream,
    upstream: {
      baselineVersion: baseline.version,
      baselineApprovedAt: baseline.approvedAt,
      inputRefs: task.inputRefs ?? [],
      inputVersion: runRow ? nullableStr(runRow, 'input_version') : null,
      artifactIds: runRow ? parseJsonArray<string>(runRow.artifact_ids_json) : [],
      artifacts: artifactRows.map((row) => ({
        id: str(row, 'id'),
        versionNo: num(row, 'version_no'),
        sha256: str(row, 'sha256')
      })),
      lastRunId: runRow ? str(runRow, 'id') : null,
      lastRunStatus: runRow ? nullableStr(runRow, 'status') : null
    },
    authorizationNotice: WORKER_AUTHORIZATION_NOTICE,
    assembledAt: nowIso()
  }
}

// ==================== 便捷别名（R4 §8 逻辑名） ====================

export const getTaskLink = getWorkOrderTaskLink
export const createTaskLink = linkTask
