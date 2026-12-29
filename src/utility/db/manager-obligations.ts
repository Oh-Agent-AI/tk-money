/**
 * 管家自主运营 · 请求义务（V1.5 规格 §5.6，迁移 v61）。
 *
 * 纯数据层：关联请求、决策、任务与成员回合。
 * 包 C 只做表、基础读写与委派侧的链接 / 状态推进；完整状态机（ceo_request 入队建 open、
 * 管家回合完成写 replied_at、任务签收 / 完成判定 satisfied、提示词注入）由包 D 接着做。
 */
import { randomUUID } from 'node:crypto'
import {
  audienceReadableInTurn,
  parseMessageAudience,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import { mergeApprovalPayload } from './approvals'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'

export type ManagerRequestObligationState =
  | 'open'
  | 'answered'
  | 'in_progress'
  | 'needs_followup'
  | 'waiting_ceo'
  | 'satisfied'
  | 'closed'

export type ManagerObligationLinkKind = 'task' | 'member_turn' | 'delegation_message' | 'artifact'

const OBLIGATION_STATES: readonly ManagerRequestObligationState[] = [
  'open',
  'answered',
  'in_progress',
  'needs_followup',
  'waiting_ceo',
  'satisfied',
  'closed'
]

const LINK_KINDS: readonly ManagerObligationLinkKind[] = [
  'task',
  'member_turn',
  'delegation_message',
  'artifact'
]

/** 终态不可被委派或失败收口覆盖（satisfied 只由宿主按事实写入，见规格 §5.6）。 */
const TERMINAL_STATES: ReadonlySet<ManagerRequestObligationState> = new Set(['satisfied', 'closed'])

export type ManagerObligationKind = 'request' | 'delivery_followup'

export interface ManagerRequestObligation {
  id: string
  projectId: string
  sourceMessageId: string
  sourceEventId: string | null
  designatedMemberId: string | null
  state: ManagerRequestObligationState
  obligationKind: ManagerObligationKind
  parentObligationId: string | null
  repliedAt: string | null
  satisfiedAt: string | null
  closedAt: string | null
  resolutionNote: string | null
  createdAt: string
  updatedAt: string
}

export interface ManagerObligationLink {
  id: string
  projectId: string
  obligationId: string
  linkKind: ManagerObligationLinkKind
  linkRef: string
  createdAt: string
}

function cleanRequired(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} 不能为空`)
  return value.trim()
}

function rowToObligation(row: SqlRow): ManagerRequestObligation {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sourceMessageId: String(row.source_message_id),
    sourceEventId: row.source_event_id == null ? null : String(row.source_event_id),
    designatedMemberId: row.designated_member_id == null ? null : String(row.designated_member_id),
    state: String(row.state) as ManagerRequestObligationState,
    obligationKind: (row.obligation_kind ? String(row.obligation_kind) : 'request') as ManagerObligationKind,
    parentObligationId: row.parent_obligation_id == null ? null : String(row.parent_obligation_id),
    repliedAt: row.replied_at == null ? null : String(row.replied_at),
    satisfiedAt: row.satisfied_at == null ? null : String(row.satisfied_at),
    closedAt: row.closed_at == null ? null : String(row.closed_at),
    resolutionNote: row.resolution_note == null ? null : String(row.resolution_note),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

function rowToLink(row: SqlRow): ManagerObligationLink {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    obligationId: String(row.obligation_id),
    linkKind: String(row.link_kind) as ManagerObligationLinkKind,
    linkRef: String(row.link_ref),
    createdAt: String(row.created_at)
  }
}

export function getObligationById(store: AdeStore, obligationId: string): ManagerRequestObligation | null {
  const row = store.db
    .prepare('SELECT * FROM manager_request_obligations WHERE id = ?')
    .get(obligationId) as SqlRow | undefined
  return row ? rowToObligation(row) : null
}

export function getObligationBySourceMessage(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string
): ManagerRequestObligation | null {
  const row = store.db
    .prepare(
      "SELECT * FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ? AND obligation_kind = 'request'"
    )
    .get(projectId, sourceMessageId) as SqlRow | undefined
  return row ? rowToObligation(row) : null
}

export function listObligationLinks(store: AdeStore, obligationId: string): ManagerObligationLink[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM manager_obligation_links WHERE obligation_id = ? ORDER BY created_at ASC, rowid ASC'
    )
    .all(obligationId) as SqlRow[]
  return rows.map(rowToLink)
}

/**
 * 从来源消息的 mention_ids_json 里取第一个本项目的 active Agent 成员作为指定成员（规格 §5.1 / §5.6）。
 * 消息不存在或没有合法 mention 时为 null；读路径不补写任何数据。
 */
function deriveDesignatedMemberId(store: AdeStore, projectId: string, sourceMessageId: string): string | null {
  const row = store.db
    .prepare('SELECT mention_ids_json FROM team_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { mention_ids_json?: string | null } | undefined
  if (!row?.mention_ids_json) return null
  let ids: unknown
  try {
    ids = JSON.parse(String(row.mention_ids_json))
  } catch {
    return null
  }
  if (!Array.isArray(ids)) return null
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim()) continue
    const member = store.db
      .prepare("SELECT id FROM team_members WHERE id = ? AND project_id = ? AND kind = 'agent' AND status = 'active'")
      .get(id.trim(), projectId) as { id?: string } | undefined
    if (member?.id) return String(member.id)
  }
  return null
}

export interface EnsureObligationInput {
  projectId: string
  sourceMessageId: string
  designatedMemberId?: string | null
  sourceEventId?: string | null
  /** 新建时的初始状态；缺省 open（ceo_request 入队语义），委派触发时传 in_progress。已有行不改。 */
  initialState?: ManagerRequestObligationState
}

/** 按（项目、来源消息）取义务；没有则新建。同一来源消息只建一行。 */
export function ensureObligationForSourceMessage(
  store: AdeStore,
  input: EnsureObligationInput
): ManagerRequestObligation {
  const projectId = cleanRequired(input.projectId, 'projectId')
  const sourceMessageId = cleanRequired(input.sourceMessageId, 'sourceMessageId')
  const existing = getObligationBySourceMessage(store, projectId, sourceMessageId)
  if (existing) return existing
  const initialState = input.initialState ?? 'open'
  if (!OBLIGATION_STATES.includes(initialState)) {
    throw new Error(`未知的义务状态：${String(initialState)}`)
  }
  const now = nowIso()
  const id = `mro_${randomUUID()}`
  const designatedMemberId =
    input.designatedMemberId !== undefined
      ? input.designatedMemberId
      : deriveDesignatedMemberId(store, projectId, sourceMessageId)
  store.db
    .prepare(
      `INSERT INTO manager_request_obligations (
         id, project_id, source_message_id, source_event_id, designated_member_id,
         state, obligation_kind, parent_obligation_id,
         replied_at, satisfied_at, closed_at, resolution_note, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'request', NULL, NULL, NULL, NULL, NULL, ?, ?)`
    )
    .run(
      id,
      projectId,
      sourceMessageId,
      input.sourceEventId ?? null,
      designatedMemberId,
      initialState,
      now,
      now
    )
  return getObligationById(store, id)!
}

/**
 * PEU V0.2 P0-2：为正式交付升级获取或新建义务。
 * - 若原 request 义务未处于终态（satisfied / closed），直接沿用并在 open/answered 时推进状态。
 * - 若原 request 义务已终态（如 S9 已 satisfied 的问询），绝不覆盖原终态；
 *   改而在同一 source_message_id 下复用或新建 obligation_kind = 'delivery_followup' 的后续义务。
 */
export function ensureDeliveryFollowupObligation(
  store: AdeStore,
  input: {
    projectId: string
    sourceMessageId: string
    designatedMemberId?: string | null
    initialState?: 'in_progress' | 'waiting_ceo'
  }
): { primary: ManagerRequestObligation; target: ManagerRequestObligation; createdFollowup: boolean } {
  const primary = ensureObligationForSourceMessage(store, {
    projectId: input.projectId,
    sourceMessageId: input.sourceMessageId,
    designatedMemberId: input.designatedMemberId,
    initialState: input.initialState ?? 'in_progress'
  })
  const initialState = input.initialState ?? 'in_progress'
  if (!TERMINAL_STATES.has(primary.state)) {
    const now = nowIso()
    if (primary.state === 'open' || primary.state === 'answered') {
      store.db
        .prepare('UPDATE manager_request_obligations SET state = ?, updated_at = ? WHERE id = ?')
        .run(initialState, now, primary.id)
      return { primary: getObligationById(store, primary.id)!, target: getObligationById(store, primary.id)!, createdFollowup: false }
    }
    return { primary, target: primary, createdFollowup: false }
  }

  const existingRow = store.db
    .prepare(
      `SELECT * FROM manager_request_obligations
        WHERE project_id = ?
          AND parent_obligation_id = ?
          AND obligation_kind = 'delivery_followup'
          AND state NOT IN ('satisfied', 'closed')
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1`
    )
    .get(input.projectId, primary.id) as SqlRow | undefined
  if (existingRow) {
    const existing = rowToObligation(existingRow)
    if (initialState === 'waiting_ceo' && existing.state !== 'waiting_ceo') {
      store.db
        .prepare('UPDATE manager_request_obligations SET state = ?, updated_at = ? WHERE id = ?')
        .run(initialState, nowIso(), existing.id)
      return { primary, target: getObligationById(store, existing.id)!, createdFollowup: false }
    }
    return { primary, target: existing, createdFollowup: false }
  }

  const now = nowIso()
  const id = `mro_${randomUUID()}`
  const designatedMemberId =
    input.designatedMemberId !== undefined ? input.designatedMemberId : primary.designatedMemberId
  store.db
    .prepare(
      `INSERT INTO manager_request_obligations (
         id, project_id, source_message_id, source_event_id, designated_member_id,
         state, obligation_kind, parent_obligation_id,
         replied_at, satisfied_at, closed_at, resolution_note, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, ?, ?, 'delivery_followup', ?, NULL, NULL, NULL, NULL, ?, ?)`
    )
    .run(id, input.projectId, input.sourceMessageId, designatedMemberId, initialState, primary.id, now, now)
  const followup = getObligationById(store, id)!
  return { primary, target: followup, createdFollowup: true }
}

export interface AddObligationLinkInput {
  projectId: string
  obligationId: string
  linkKind: ManagerObligationLinkKind
  linkRef: string
  at?: string
}

/** 写关联（幂等：同一义务 + 类型 + 引用只留一行）。 */
export function addObligationLink(store: AdeStore, input: AddObligationLinkInput): ManagerObligationLink {
  const projectId = cleanRequired(input.projectId, 'projectId')
  const obligationId = cleanRequired(input.obligationId, 'obligationId')
  const linkRef = cleanRequired(input.linkRef, 'linkRef')
  if (!LINK_KINDS.includes(input.linkKind)) {
    throw new Error(`未知的义务关联类型：${String(input.linkKind)}`)
  }
  const existing = store.db
    .prepare(
      'SELECT * FROM manager_obligation_links WHERE obligation_id = ? AND link_kind = ? AND link_ref = ?'
    )
    .get(obligationId, input.linkKind, linkRef) as SqlRow | undefined
  if (existing) return rowToLink(existing)
  const id = `mol_${randomUUID()}`
  const now = input.at ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO manager_obligation_links (
         id, project_id, obligation_id, link_kind, link_ref, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, projectId, obligationId, input.linkKind, linkRef, now)
  const row = store.db
    .prepare('SELECT * FROM manager_obligation_links WHERE id = ?')
    .get(id) as SqlRow
  return rowToLink(row)
}

export function hasPendingDecision(store: AdeStore, obligation: ManagerRequestObligation): boolean {
  return Boolean(store.db.prepare(
    `SELECT 1 FROM approvals WHERE project_id = ? AND status = 'pending' AND kind = 'manager_decision'
      AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.obligationId') = ? LIMIT 1`
  ).get(obligation.projectId, obligation.id))
}

/** 委派生效时保留待决策与终态。 */
export function markObligationInProgress(
  store: AdeStore,
  obligationId: string,
  at: string = nowIso()
): ManagerRequestObligation | null {
  const current = getObligationById(store, obligationId)
  if (!current) return null
  if (TERMINAL_STATES.has(current.state)) return current
  if (current.state === 'waiting_ceo' && hasPendingDecision(store, current)) return current
  if (current.state !== 'in_progress') {
    store.db
      .prepare(`UPDATE manager_request_obligations SET state = 'in_progress', updated_at = ? WHERE id = ?`)
      .run(at, obligationId)
  }
  return getObligationById(store, obligationId)
}

/**
 * 关联的成员回合失败 / 取消 / 结果不明：义务进 needs_followup。
 * 不覆盖 satisfied / closed；「是否还有其它未结束关联」的完整判定与任务侧收口由包 D 接入。
 */
export function markObligationNeedsFollowup(
  store: AdeStore,
  obligationId: string,
  at: string = nowIso()
): ManagerRequestObligation | null {
  const current = getObligationById(store, obligationId)
  if (!current) return null
  if (TERMINAL_STATES.has(current.state)) return current
  if (current.state !== 'needs_followup') {
    store.db
      .prepare(`UPDATE manager_request_obligations SET state = 'needs_followup', updated_at = ? WHERE id = ?`)
      .run(at, obligationId)
  }
  return getObligationById(store, obligationId)
}

/** 宿主按事实确认满足（关联任务签收 / 完成，或问询回合成功）：写 satisfied_at；终态不覆盖。 */
export function markObligationSatisfied(
  store: AdeStore,
  obligationId: string,
  at: string = nowIso()
): ManagerRequestObligation | null {
  const current = getObligationById(store, obligationId)
  if (!current) return null
  if (TERMINAL_STATES.has(current.state)) return current
  store.db
    .prepare(
      `UPDATE manager_request_obligations
          SET state = 'satisfied', satisfied_at = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(at, at, obligationId)
  return getObligationById(store, obligationId)
}

/** 宿主关闭义务（例如 CEO 在确认卡取消轻量任务）；终态不覆盖。 */
export function markObligationClosed(
  store: AdeStore,
  obligationId: string,
  at: string = nowIso(),
  note: string | null = null
): ManagerRequestObligation | null {
  const current = getObligationById(store, obligationId)
  if (!current) return null
  if (TERMINAL_STATES.has(current.state)) return current
  store.db
    .prepare(
      `UPDATE manager_request_obligations
          SET state = 'closed', closed_at = ?, resolution_note = COALESCE(?, resolution_note), updated_at = ?
        WHERE id = ?`
    )
    .run(at, note, at, obligationId)
  return getObligationById(store, obligationId)
}

// ==================== 包 D：请求义务状态机（规格 §5.6 / §5.7） ====================

/** 展示为「待跟进」的状态（answered 的纯回复不展示，规格 §5.6）。 */
export const UNFINISHED_OBLIGATION_STATES: readonly ManagerRequestObligationState[] = [
  'in_progress',
  'needs_followup',
  'waiting_ceo'
]
/** 管家提示词 / 开场简报最多列出的未完成请求条数 */
export const OBLIGATION_PROMPT_LIMIT = 5
/** 来源消息摘录上限（按字，省略号算在内） */
export const OBLIGATION_EXCERPT_MAX_CHARS = 200
/** 失败原因 / 备注类文本上限 */
const OBLIGATION_REASON_MAX_CHARS = 300

const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(['todo', 'running', 'review'])
const OPEN_TURN_STATUSES: ReadonlySet<string> = new Set(['queued', 'running'])

function clampObligationText(text: string, limit: number): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  const chars = [...normalized]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : normalized
}

function teamMessageExists(store: AdeStore, projectId: string, messageId: string): boolean {
  return Boolean(
    store.db.prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?').get(messageId, projectId)
  )
}

/**
 * ceo_request 的来源团队消息 id（与 manager-executor 的 resolveDelegateSourceMessageId 同口径）：
 * 1) 团队群聊触发时宿主已知占位团队消息 id（teamSourceMessageId，source_id 在发送完成后才回填）；
 * 2) team_messages.id = ref；
 * 3) team_messages(source_kind='message', source_id = ref)；
 * 4) 都没有时退回 ref（bot 用户消息 id）。
 */
export function resolveCeoRequestSourceMessageId(
  store: AdeStore,
  projectId: string,
  ref: string,
  teamSourceMessageId?: string | null
): string {
  const trimmedRef = ref.trim()
  if (teamSourceMessageId?.trim() && teamMessageExists(store, projectId, teamSourceMessageId.trim())) {
    return teamSourceMessageId.trim()
  }
  if (trimmedRef && teamMessageExists(store, projectId, trimmedRef)) return trimmedRef
  if (trimmedRef) {
    const mapped = store.db
      .prepare(
        `SELECT id FROM team_messages
          WHERE project_id = ? AND source_id = ? AND source_kind = 'message'
          ORDER BY seq ASC LIMIT 1`
      )
      .get(projectId, trimmedRef) as { id?: string } | undefined
    if (mapped?.id) return String(mapped.id)
    // 私聊/直接发送的 bot 用户消息会投影成 source_kind='bot_message' 的团队消息行；
    // 它同样是团队消息 id（正文在 bot_messages），作为同口径映射的补充。
    const projected = store.db
      .prepare(
        `SELECT id FROM team_messages
          WHERE project_id = ? AND source_id = ? AND source_kind = 'bot_message'
          ORDER BY seq ASC LIMIT 1`
      )
      .get(projectId, trimmedRef) as { id?: string } | undefined
    if (projected?.id) return String(projected.id)
  }
  return trimmedRef
}

/** 按 ceo_request 事件找义务：先看 payload.obligationId，再按来源消息映射反查。 */
export function findObligationForCeoEvent(
  store: AdeStore,
  projectId: string,
  event: { ref?: string | null; payloadJson?: string | null },
  options: { teamSourceMessageId?: string | null } = {}
): ManagerRequestObligation | null {
  if (event.payloadJson) {
    try {
      const payload = JSON.parse(event.payloadJson) as { obligationId?: unknown }
      if (typeof payload.obligationId === 'string' && payload.obligationId.trim()) {
        const byId = getObligationById(store, payload.obligationId.trim())
        if (byId && byId.projectId === projectId) return byId
      }
    } catch {
      // payload 损坏时继续按来源消息反查
    }
  }
  const ref = event.ref?.trim() ?? ''
  if (!ref) return null
  const sourceMessageId = resolveCeoRequestSourceMessageId(
    store,
    projectId,
    ref,
    options.teamSourceMessageId ?? null
  )
  return getObligationBySourceMessage(store, projectId, sourceMessageId)
}

export interface RecordObligationReplyInput {
  obligationId: string
  projectId?: string
  /** 本回合 id：用于关联本回合创建的待决策记录 */
  turnId?: string | null
  /** 模型本回合提出、需要 CEO 补充的问题 */
  questions?: readonly string[]
  at?: string
}

/**
 * 管家回合以 completed 收尾（规格 §5.6 写入点第 2 条）：
 * - 写 replied_at（不覆盖 satisfied / closed 终态）；
 * - 有 links（来自真实委派）→ in_progress（不降回 answered）；
 * - 有待处理决策或 questions → waiting_ceo；
 * - 否则 → answered。
 */
export function recordObligationReply(
  store: AdeStore,
  input: RecordObligationReplyInput
): ManagerRequestObligation | null {
  return withTransaction(store, () => linkDecisionAndRecordReply(store, input))
}

function linkDecisionAndRecordReply(store: AdeStore, input: RecordObligationReplyInput) {
  const current = getObligationById(store, input.obligationId)
  if (!current) return null
  if (input.projectId && current.projectId !== input.projectId) return null
  const at = input.at ?? nowIso()
  const repliedAt = current.repliedAt ?? at
  if (TERMINAL_STATES.has(current.state)) {
    if (current.repliedAt == null) {
      store.db
        .prepare('UPDATE manager_request_obligations SET replied_at = ?, updated_at = ? WHERE id = ?')
        .run(repliedAt, at, current.id)
    }
    return getObligationById(store, current.id)
  }
  const links = listObligationLinks(store, current.id)
  let appliedApproval = false
  if (input.turnId) {
    const rows = store.db.prepare(
      `SELECT a.id FROM manager_action_ledger l JOIN approvals a
        ON a.project_id = l.project_id AND a.id = json_extract(
          CASE WHEN json_valid(l.receipt_json) THEN l.receipt_json END, '$.data.approvalId')
       WHERE l.project_id = ? AND l.turn_id = ? AND l.action_kind IN ('request_approval','request_decision')
         AND a.kind = 'manager_decision' AND a.status = 'pending'`
    ).all(current.projectId, input.turnId)
    for (const row of rows) mergeApprovalPayload(store, String(row.id), { obligationId: current.id })
    appliedApproval = rows.length > 0
  }
  const waitingCeo = appliedApproval || (input.questions?.length ?? 0) > 0 ||
    (current.state === 'waiting_ceo' && hasPendingDecision(store, current))
  let nextState: ManagerRequestObligationState
  if (waitingCeo) {
    nextState = 'waiting_ceo'
  } else if (links.length > 0) {
    nextState = current.state === 'needs_followup' ? 'needs_followup' : 'in_progress'
  } else if (current.state === 'in_progress') {
    // 不把 in_progress 降回 answered
    nextState = 'in_progress'
  } else {
    nextState = 'answered'
  }
  store.db
    .prepare(
      `UPDATE manager_request_obligations
          SET state = ?, replied_at = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(nextState, repliedAt, at, current.id)
  return getObligationById(store, current.id)
}

/** 该义务是否还有未结束的关联工作：任务 todo / running / review，或未结束的成员回合。 */
export function obligationHasOpenWork(
  store: AdeStore,
  projectId: string,
  obligationId: string
): boolean {
  for (const link of listObligationLinks(store, obligationId)) {
    if (link.linkKind === 'task') {
      const row = store.db
        .prepare('SELECT status FROM tasks WHERE id = ? AND project_id = ?')
        .get(link.linkRef, projectId) as { status?: string } | undefined
      if (row?.status && OPEN_TASK_STATUSES.has(String(row.status))) return true
      continue
    }
    if (link.linkKind === 'member_turn') {
      const row = store.db
        .prepare('SELECT status, task_id FROM member_work_turns WHERE id = ? AND project_id = ?')
        .get(link.linkRef, projectId) as { status?: string; task_id?: string | null } | undefined
      if (!row?.status || !OPEN_TURN_STATUSES.has(String(row.status))) continue
      // 任务型回合所属任务已到终态时，回合不再算未结束（任务状态事实优先）
      if (row.task_id) {
        const taskRow = store.db
          .prepare('SELECT status FROM tasks WHERE id = ? AND project_id = ?')
          .get(String(row.task_id), projectId) as { status?: string } | undefined
        if (taskRow?.status && !OPEN_TASK_STATUSES.has(String(taskRow.status))) continue
      }
      return true
    }
  }
  return false
}

// 只在所有工作收口后汇总。按任务当前状态判定，改派留下的旧任务回合不重复计入。
// 只认已应用委派的显式接手关系。链中间失败不重复计入，所有叶子必须成功。
const inquirySuccessor = `
  SELECT 1 FROM member_work_turns r
  JOIN manager_action_ledger a ON a.project_id = r.project_id AND a.action_id = r.manager_action_id
  WHERE r.project_id = w.project_id AND r.obligation_id = w.obligation_id
    AND r.kind = 'inquiry' AND a.action_kind = 'delegate_member_work'
    AND json_extract(a.envelope_json, '$.action.payload.retryOfTurnId') = w.id`

export function unresolvedInquiryIds(store: AdeStore, projectId: string, sourceId: string): string[] {
  const rows = store.db.prepare(
    `SELECT w.id FROM member_work_turns w
      WHERE w.project_id = ? AND w.source_message_id = ?
        AND w.obligation_id IS NOT NULL AND w.kind = 'inquiry' AND w.status = 'failed'
        AND NOT EXISTS (${inquirySuccessor}) ORDER BY w.id`
  ).all(projectId, sourceId) as { id: string }[]
  return rows.map(row => row.id)
}

export function canRetryInquiry(store: AdeStore, projectId: string, sourceId: string, turnId: string): boolean {
  return unresolvedInquiryIds(store, projectId, sourceId).includes(turnId)
}

function settleObligation(store: AdeStore, current: ManagerRequestObligation, at: string) {
  if (current.state === 'waiting_ceo' && hasPendingDecision(store, current)) return current
  if (obligationHasOpenWork(store, current.projectId, current.id)) return current
  const incomplete = store.db.prepare(
    `SELECT 1 FROM manager_obligation_links l
      LEFT JOIN tasks t ON t.id = l.link_ref AND t.project_id = l.project_id
      WHERE l.project_id = ? AND l.obligation_id = ? AND l.link_kind = 'task'
        AND (t.id IS NULL OR t.status <> 'done') LIMIT 1`
  ).get(current.projectId, current.id)
  if (incomplete) return markObligationNeedsFollowup(store, current.id, at)
  const unresolved = store.db.prepare(
    `SELECT 1 FROM member_work_turns w
      WHERE w.project_id = ? AND w.obligation_id = ? AND w.kind = 'inquiry'
        AND w.status <> 'succeeded' AND NOT EXISTS (${inquirySuccessor}) LIMIT 1`
  ).get(current.projectId, current.id)
  return unresolved
    ? markObligationNeedsFollowup(store, current.id, at)
    : markObligationSatisfied(store, current.id, at)
}

export function syncObligationsForTask(
  store: AdeStore,
  projectId: string,
  taskId: string,
  at: string = nowIso()
): ManagerRequestObligation[] {
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) return []
  const rows = store.db
    .prepare(
      `SELECT DISTINCT obligation_id FROM manager_obligation_links
        WHERE project_id = ? AND link_kind = 'task' AND link_ref = ?`
    )
    .all(projectId, taskId) as Array<{ obligation_id?: string }>
  const touched: ManagerRequestObligation[] = []
  for (const row of rows) {
    const obligationId = row.obligation_id ? String(row.obligation_id) : ''
    if (!obligationId) continue
    const current = getObligationById(store, obligationId)
    if (!current || current.projectId !== projectId || TERMINAL_STATES.has(current.state)) continue
    if (current.state === 'waiting_ceo' && hasPendingDecision(store, current)) continue
    const updated = OPEN_TASK_STATUSES.has(task.status)
      ? markObligationInProgress(store, current.id, at)
      : settleObligation(store, current, at)
    if (updated) touched.push(updated)
  }
  return touched
}

export interface ObligationTurnSyncInput {
  id: string
  projectId: string
  kind: 'task' | 'inquiry'
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  obligationId: string | null
  taskId?: string | null
}

/**
 * 成员回合收口时推进义务：
 * - 问询完成后复核全部关联任务与问询，全部通过才标记 satisfied；
 * - failed / cancelled / uncertain，且没有其它未结束关联 → needs_followup；
 * - 任务型回合 succeeded 不在这里判定（由任务状态同步决定，review 时保持 in_progress）；
 * - 终态不覆盖。
 */
export function syncObligationsForTurn(
  store: AdeStore,
  turn: ObligationTurnSyncInput,
  at: string = nowIso()
): ManagerRequestObligation | null {
  if (!turn.obligationId) return null
  const current = getObligationById(store, turn.obligationId)
  if (!current || current.projectId !== turn.projectId || TERMINAL_STATES.has(current.state)) return current
  if (OPEN_TURN_STATUSES.has(turn.status)) return current
  if (turn.kind === 'task' && turn.status === 'succeeded') return current
  return settleObligation(store, current, at)
}

// ==================== 读侧：来源摘录、可见性与提示词视图 ====================

function obligationSourceExcerptText(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string
): string | null {
  const teamRow = store.db
    .prepare('SELECT body, source_id FROM team_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { body?: string | null; source_id?: string | null } | undefined
  let body = teamRow?.body == null ? '' : String(teamRow.body).trim()
  if (!body && teamRow?.source_id) {
    const bot = store.db
      .prepare('SELECT text FROM bot_messages WHERE id = ? AND project_id = ?')
      .get(String(teamRow.source_id), projectId) as { text?: string } | undefined
    body = bot?.text?.trim() ?? ''
  }
  if (!body) {
    const bot = store.db
      .prepare('SELECT text FROM bot_messages WHERE id = ? AND project_id = ?')
      .get(sourceMessageId, projectId) as { text?: string } | undefined
    body = bot?.text?.trim() ?? ''
  }
  if (!body) return null
  return clampObligationText(body, OBLIGATION_EXCERPT_MAX_CHARS)
}

/** 来源消息在当前回合受众下是否可读（沿用 botMessageReadableInTurn 的 readableAudiences 口径）。 */
export function isObligationSourceReadableInTurn(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string,
  turnAudience: MessageAudience
): boolean {
  const teamRow = store.db
    .prepare('SELECT audience FROM team_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { audience?: string | null } | undefined
  if (teamRow) {
    return audienceReadableInTurn(parseMessageAudience(teamRow.audience, 'team'), turnAudience)
  }
  const botRow = store.db
    .prepare('SELECT audience FROM bot_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { audience?: string | null } | undefined
  if (botRow) {
    return audienceReadableInTurn(parseMessageAudience(botRow.audience, 'private'), turnAudience)
  }
  // 找不到来源消息时不展示（无法证明受众可读）
  return false
}

export interface ObligationTaskView {
  id: string
  title: string
  status: string
}

export interface ObligationView {
  obligation: ManagerRequestObligation
  excerpt: string | null
  designatedMemberName: string | null
  tasks: ObligationTaskView[]
  /** 已尝试的成员回合数（member_turn 关联数） */
  attemptCount: number
  lastFailureReason: string | null
}

/** 组装展示用视图：来源摘录、指定成员名、关联任务、最近失败原因。只读。 */
export function buildObligationView(store: AdeStore, obligation: ManagerRequestObligation): ObligationView {
  const excerpt = obligationSourceExcerptText(store, obligation.projectId, obligation.sourceMessageId)
  let designatedMemberName: string | null = null
  if (obligation.designatedMemberId) {
    const member = store.db
      .prepare('SELECT display_name FROM team_members WHERE id = ? AND project_id = ?')
      .get(obligation.designatedMemberId, obligation.projectId) as { display_name?: string } | undefined
    designatedMemberName = member?.display_name?.trim() || null
  }
  const links = listObligationLinks(store, obligation.id)
  const tasks: ObligationTaskView[] = []
  for (const link of links) {
    if (link.linkKind !== 'task') continue
    const task = store.getTask(link.linkRef)
    if (!task || task.projectId !== obligation.projectId) continue
    tasks.push({ id: task.id, title: task.title, status: task.status })
  }
  const attemptCount = links.filter((link) => link.linkKind === 'member_turn').length

  let lastFailureReason: string | null = null
  const turnRows = store.db
    .prepare(
      `SELECT mwt.blocker_text, mwt.result_summary, mwt.status
         FROM manager_obligation_links l
         JOIN member_work_turns mwt ON mwt.id = l.link_ref AND mwt.project_id = l.project_id
        WHERE l.obligation_id = ? AND l.link_kind = 'member_turn'
        ORDER BY mwt.updated_at DESC, mwt.rowid DESC`
    )
    .all(obligation.id) as Array<{ blocker_text?: string | null; result_summary?: string | null; status?: string }>
  for (const row of turnRows) {
    const blocker = row.blocker_text == null ? '' : String(row.blocker_text).trim()
    if (blocker) {
      lastFailureReason = blocker
      break
    }
  }
  if (!lastFailureReason) {
    for (const row of turnRows) {
      const status = String(row.status ?? '')
      const summary = row.result_summary == null ? '' : String(row.result_summary).trim()
      if (summary && (status === 'failed' || status === 'cancelled' || status === 'uncertain')) {
        lastFailureReason = summary
        break
      }
    }
  }
  if (!lastFailureReason) {
    for (const link of links) {
      if (link.linkKind !== 'task') continue
      const task = store.getTask(link.linkRef)
      if (!task || task.projectId !== obligation.projectId) continue
      if (task.status === 'failed' || task.status === 'needs_you') {
        const reason = (task.blockedReason ?? task.errorMessage ?? '').trim()
        if (reason) {
          lastFailureReason = reason
          break
        }
      }
    }
  }
  if (lastFailureReason) {
    lastFailureReason = clampObligationText(lastFailureReason, OBLIGATION_REASON_MAX_CHARS)
  }

  return {
    obligation,
    excerpt,
    designatedMemberName,
    tasks,
    attemptCount,
    lastFailureReason
  }
}

export interface ListObligationViewsOptions {
  turnAudience: MessageAudience
  limit?: number
}

/**
 * 本回合受众可读的未完成 CEO 请求（in_progress / needs_followup / waiting_ceo），
 * 按 updated_at 倒序，最多 limit 条（默认 OBLIGATION_PROMPT_LIMIT）。
 */
export function listUnfinishedObligationViews(
  store: AdeStore,
  projectId: string,
  options: ListObligationViewsOptions
): ObligationView[] {
  const limit = Math.max(1, Math.floor(options.limit ?? OBLIGATION_PROMPT_LIMIT))
  const placeholders = UNFINISHED_OBLIGATION_STATES.map(() => '?').join(', ')
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_request_obligations
        WHERE project_id = ? AND state IN (${placeholders})
        ORDER BY updated_at DESC, rowid DESC`
    )
    .all(projectId, ...UNFINISHED_OBLIGATION_STATES) as SqlRow[]
  const views: ObligationView[] = []
  for (const row of rows) {
    const obligation = rowToObligation(row)
    if (
      !isObligationSourceReadableInTurn(
        store,
        projectId,
        obligation.sourceMessageId,
        options.turnAudience
      )
    ) {
      continue
    }
    views.push(buildObligationView(store, obligation))
    if (views.length >= limit) break
  }
  return views
}

/** 按关联（task / member_turn 等）找义务（事件文本附【原 CEO 请求】用）。 */
export function listObligationsForLink(
  store: AdeStore,
  projectId: string,
  linkKind: ManagerObligationLinkKind,
  linkRef: string
): ManagerRequestObligation[] {
  const rows = store.db
    .prepare(
      `SELECT o.* FROM manager_obligation_links l
         JOIN manager_request_obligations o ON o.id = l.obligation_id
        WHERE l.project_id = ? AND l.link_kind = ? AND l.link_ref = ?
        ORDER BY l.created_at ASC, l.rowid ASC`
    )
    .all(projectId, linkKind, linkRef) as SqlRow[]
  return rows.map(rowToObligation)
}
