/**
 * 管家自主运营 · 请求义务（V1.5 规格 §5.6，迁移 v61）。
 *
 * 纯数据层：只读写 `manager_request_obligations` 与 `manager_obligation_links`。
 * 包 C 只做表、基础读写与委派侧的链接 / 状态推进；完整状态机（ceo_request 入队建 open、
 * 管家回合完成写 replied_at、任务签收 / 完成判定 satisfied、提示词注入）由包 D 接着做。
 */
import { randomUUID } from 'node:crypto'
import type { AdeStore } from './store'
import { nowIso, type SqlRow } from './store-shared'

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

export interface ManagerRequestObligation {
  id: string
  projectId: string
  sourceMessageId: string
  sourceEventId: string | null
  designatedMemberId: string | null
  state: ManagerRequestObligationState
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
    .prepare('SELECT * FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ?')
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
         state, replied_at, satisfied_at, closed_at, resolution_note, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`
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

/** 委派生效：义务推到 in_progress；不覆盖 satisfied / closed 终态。 */
export function markObligationInProgress(
  store: AdeStore,
  obligationId: string,
  at: string = nowIso()
): ManagerRequestObligation | null {
  const current = getObligationById(store, obligationId)
  if (!current) return null
  if (TERMINAL_STATES.has(current.state)) return current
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
