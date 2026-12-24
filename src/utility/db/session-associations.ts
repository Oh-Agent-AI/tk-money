import type { AgentSessionEvent } from '../../shared/contracts'
import type {
  CreateSessionAssociationInput,
  SessionAssociationEventView,
  SessionAssociationMode,
  SessionAssociationReadView,
  SessionAssociationSourceRef,
  SessionAssociationView
} from '../../shared/session-associations'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { listAgentSessionEvents, getAgentSession } from './agent-sessions'
import { getAgentSessionMemberBinding } from './team-contexts'

const MAX_ASSOCIATION_EVENTS = 100
const MAX_ASSOCIATION_SUMMARY_CHARS = 2400

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`)
}

function eventText(event: AgentSessionEvent): string | null {
  if (!event.payload || typeof event.payload !== 'object') return null
  const payload = event.payload as { text?: unknown; stopReason?: unknown }
  if (typeof payload.text === 'string' && payload.text.trim()) return payload.text.trim()
  return null
}

function readEvents(store: AdeStore, sessionId: string): SessionAssociationEventView[] {
  return listAgentSessionEvents(store, sessionId)
    .filter((event) => event.type === 'user' || event.type === 'text')
    .map((event) => ({
      seq: event.seq,
      role: event.type === 'user' ? 'user' as const : 'agent' as const,
      text: eventText(event) ?? '',
      createdAt: event.createdAt
    }))
    .filter((event) => event.text)
    .slice(-MAX_ASSOCIATION_EVENTS)
}

function sourceRefsFromEvents(sessionId: string, events: SessionAssociationEventView[]): SessionAssociationSourceRef[] {
  return events.map((event) => ({ sessionId, seq: event.seq }))
}

function parseSourceRefs(raw: unknown): SessionAssociationSourceRef[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const rec = item as { sessionId?: unknown; seq?: unknown }
      if (typeof rec.sessionId !== 'string' || !Number.isInteger(rec.seq)) return []
      return [{ sessionId: rec.sessionId, seq: Number(rec.seq) }]
    })
  } catch {
    return []
  }
}

function summarize(events: SessionAssociationEventView[]): string {
  const lines = events.slice(-8).map((event) =>
    `${event.role === 'user' ? '用户' : 'Agent'}：${event.text.replace(/\s+/g, ' ').slice(0, 300)}`
  )
  const text = lines.join('\n')
  return text.length > MAX_ASSOCIATION_SUMMARY_CHARS
    ? `${text.slice(0, MAX_ASSOCIATION_SUMMARY_CHARS)}…`
    : text
}

function toView(store: AdeStore, row: SqlRow, options?: { includeContent?: boolean }): SessionAssociationView {
  const includeContent = options?.includeContent !== false && row.revoked_at == null
  const session = getAgentSession(store, String(row.session_id))
  const binding = getAgentSessionMemberBinding(store, String(row.session_id))
  const member = binding?.memberId
    ? store.db
        .prepare('SELECT display_name FROM team_members WHERE id = ? AND project_id = ?')
        .get(binding.memberId, String(row.project_id)) as { display_name?: string } | undefined
    : undefined
  const events = includeContent ? readEvents(store, String(row.session_id)) : []
  const storedRefs = parseSourceRefs(row.source_message_refs_json)
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sessionId: String(row.session_id),
    sessionTitle: session?.title?.trim() || summarize(events).split('\n')[0]?.replace(/^(用户|Agent)：/, '').slice(0, 40) || `会话 ${String(row.session_id)}`,
    memberId: binding?.memberId ?? '',
    memberName: member?.display_name ? String(member.display_name) : '已移除成员',
    mode: String(row.mode) as SessionAssociationMode,
    summary: includeContent ? summarize(events) : '',
    sourceMessageRefs: includeContent ? (storedRefs.length > 0 ? storedRefs : sourceRefsFromEvents(String(row.session_id), events)) : [],
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at == null ? null : String(row.revoked_at)
  }
}

export function createSessionAssociation(
  store: AdeStore,
  input: CreateSessionAssociationInput
): SessionAssociationView {
  if (input.mode === 'continue') {
    fail('SESSION_ASSOCIATION_MODE_REJECTED', '只允许 summary 或 read_only，不支持 continue')
  }
  if (input.mode !== 'summary' && input.mode !== 'read_only') {
    fail('SESSION_ASSOCIATION_MODE_INVALID', '关联方式只能是 summary 或 read_only')
  }
  return withTransaction(store, () => {
    const session = getAgentSession(store, input.sessionId)
    if (!session || session.projectId !== input.projectId) {
      fail('SESSION_ASSOCIATION_PROJECT_MISMATCH', '会话不存在或不属于当前项目')
    }
    if (session.status !== 'active') {
      fail('SESSION_ASSOCIATION_SESSION_INVALID', '只能关联仍处于 active 的 Agent 会话')
    }
    const binding = getAgentSessionMemberBinding(store, session.id)
    if (!binding?.memberId || binding.contextKey?.startsWith('orchestrator:')) {
      fail('SESSION_ASSOCIATION_AGENT_ONLY', 'Manager 会话不能关联到项目聊天')
    }
    if (session.purpose !== 'interactive' || session.surface !== 'panel') {
      fail('SESSION_ASSOCIATION_SESSION_INVALID', '只能关联 Agent 的交互会话')
    }
    const member = store.db
      .prepare("SELECT id, kind, status FROM team_members WHERE id = ? AND project_id = ?")
      .get(binding.memberId, input.projectId) as { id?: string; kind?: string; status?: string } | undefined
    if (!member?.id || member.kind !== 'agent' || member.status !== 'active') {
      fail('SESSION_ASSOCIATION_AGENT_ONLY', '只能关联本项目 active Agent 的会话')
    }
    const active = store.db
      .prepare('SELECT id FROM session_associations WHERE project_id = ? AND session_id = ? AND revoked_at IS NULL')
      .get(input.projectId, input.sessionId) as { id?: string } | undefined
    if (active?.id) fail('SESSION_ASSOCIATION_EXISTS', '该会话已关联到项目聊天')
    const id = newId('assoc')
    const now = nowIso()
    const refs = sourceRefsFromEvents(session.id, readEvents(store, session.id))
    store.db
      .prepare(
        `INSERT INTO session_associations (id, project_id, session_id, mode, created_at, revoked_at, source_message_refs_json)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(id, input.projectId, input.sessionId, input.mode, now, JSON.stringify(refs))
    const row = store.db.prepare('SELECT * FROM session_associations WHERE id = ?').get(id) as SqlRow
    return toView(store, row)
  })
}

export function revokeSessionAssociation(
  store: AdeStore,
  projectId: string,
  associationId: string
): SessionAssociationView {
  const row = store.db
    .prepare('SELECT * FROM session_associations WHERE id = ? AND project_id = ? AND revoked_at IS NULL')
    .get(associationId, projectId) as SqlRow | undefined
  if (!row) fail('SESSION_ASSOCIATION_NOT_FOUND', '关联不存在、属于其他项目或已撤销')
  const now = nowIso()
  store.db
    .prepare('UPDATE session_associations SET revoked_at = ? WHERE id = ? AND project_id = ?')
    .run(now, associationId, projectId)
  return toView(store, { ...row, revoked_at: now }, { includeContent: false })
}

export function listSessionAssociations(store: AdeStore, projectId: string): SessionAssociationView[] {
  const rows = store.db
    .prepare('SELECT * FROM session_associations WHERE project_id = ? AND revoked_at IS NULL ORDER BY created_at DESC')
    .all(projectId) as SqlRow[]
  return rows.map((row) => toView(store, row))
}

export function readSessionAssociation(
  store: AdeStore,
  projectId: string,
  associationId: string
): SessionAssociationReadView | null {
  const row = store.db
    .prepare('SELECT * FROM session_associations WHERE id = ? AND project_id = ? AND revoked_at IS NULL')
    .get(associationId, projectId) as SqlRow | undefined
  if (!row) return null
  const view = toView(store, row)
  return {
    ...view,
    events: view.mode === 'summary' ? [] : readEvents(store, view.sessionId)
  }
}

export function exportActiveSessionAssociations(store: AdeStore, projectId: string): string {
  const associations = listSessionAssociations(store, projectId)
  if (associations.length === 0) return ''
  return associations
    .map((item) => `## ${item.memberName} · ${item.sessionTitle}（${item.mode}）\n${item.summary}`)
    .join('\n\n')
}

export function sessionAssociationPromptContext(
  store: AdeStore,
  projectId: string,
  turnAudience: 'team' | 'control' | 'private' = 'team'
): string[] {
  // 用户把会话挂到项目聊天，是显式分享给项目级回合。Agent 私密回合不读这些摘要。
  if (turnAudience === 'private') return []
  return listSessionAssociations(store, projectId)
    .filter((item) => item.summary)
    .map((item) => `【关联 Agent 会话：${item.memberName} · ${item.sessionTitle}】\n${item.summary}`)
}
