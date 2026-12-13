import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventType,
  AgentSessionSurface,
  AgentSessionSummary,
  CreateAgentSessionInput,
  UpdateAgentSessionInput
} from '../../shared/contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { rowToAgentSession, rowToAgentSessionEvent } from './rows'
import type { AdeStore } from './store'

// ==================== Agent Sessions ====================
//
// 一个项目/角色可以有多个历史会话；status='active' 的那条是当前可复用的。
// native_session_id 是 Agent 自己的会话 id（DSH 的 sessionId），用于 session/resume。
// surface 区分会话给哪个界面用（bot / panel）：同一个项目、角色、运行时，
// Bot 的 JSON 回合和面板的自由对话必须是两个原生会话。

export function createAgentSession(
  store: AdeStore,
  input: CreateAgentSessionInput
): AgentSession {
  const project = store.getProject(input.projectId)
  if (!project) {
    throw new Error(`Project not found: ${input.projectId}`)
  }
  const id = newId('sess')
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO agent_sessions (
        id, project_id, agent_role, runtime_id, native_session_id,
        model_override, effort, surface, status, created_at, updated_at, last_active_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.agentRole,
      input.runtimeId,
      input.nativeSessionId ?? null,
      input.modelOverride ?? null,
      input.effort ?? null,
      input.surface ?? 'panel',
      input.status ?? 'active',
      now,
      now,
      now
    )
  return getAgentSession(store, id)!
}

export function getAgentSession(store: AdeStore, sessionId: string): AgentSession | null {
  const row = store.db
    .prepare('SELECT * FROM agent_sessions WHERE id = ?')
    .get(sessionId) as SqlRow | undefined
  return row ? rowToAgentSession(row) : null
}

export function listAgentSessions(store: AdeStore, projectId: string): AgentSession[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY last_active_at DESC, created_at DESC'
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToAgentSession)
}

const SESSION_TITLE_MAX_CHARS = 40

/** 会话列表的标题：第一条用户消息的第一行；太长时截断 */
export function deriveAgentSessionTitle(firstMessage: string | null | undefined): string {
  const line = (firstMessage ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) return ''
  const chars = Array.from(line)
  return chars.length > SESSION_TITLE_MAX_CHARS
    ? `${chars.slice(0, SESSION_TITLE_MAX_CHARS).join('')}…`
    : line
}

function firstUserMessageText(payloadJson: unknown): string | null {
  if (typeof payloadJson !== 'string') return null
  try {
    const payload = JSON.parse(payloadJson) as { text?: unknown } | null
    return payload && typeof payload.text === 'string' ? payload.text : null
  } catch {
    return null
  }
}

/**
 * 会话列表用的摘要：每条会话带上第一条用户消息（做标题）和消息条数，
 * 界面不必为每个会话把全量事件拉一遍。只列给指定界面用的会话。
 * 一条用户消息都没有的记录（启动失败、或旧版面板留下的空会话）不列：没有可续接的内容。
 */
export function listAgentSessionSummaries(
  store: AdeStore,
  projectId: string,
  surface: AgentSessionSurface
): Array<Omit<AgentSessionSummary, 'resident'>> {
  const rows = store.db
    .prepare(
      `SELECT s.*,
        (SELECT e.payload_json FROM agent_session_events e
          WHERE e.session_id = s.id AND e.type = 'user' ORDER BY e.seq ASC LIMIT 1) AS first_user_payload,
        (SELECT COUNT(*) FROM agent_session_events e
          WHERE e.session_id = s.id AND e.type = 'user') AS user_message_count
       FROM agent_sessions s
       WHERE s.project_id = ? AND s.surface = ?
         AND EXISTS (SELECT 1 FROM agent_session_events e
          WHERE e.session_id = s.id AND e.type = 'user')
       ORDER BY s.last_active_at DESC, s.created_at DESC`
    )
    .all(projectId, surface) as SqlRow[]
  return rows.map((row) => ({
    ...rowToAgentSession(row),
    title: deriveAgentSessionTitle(firstUserMessageText(row.first_user_payload)),
    messageCount: Number(row.user_message_count ?? 0)
  }))
}

/** 进程不会跨应用重启存活：启动时把上次留下的 active 会话记录统一关掉 */
export function closeActiveAgentSessions(store: AdeStore): number {
  const result = store.db
    .prepare("UPDATE agent_sessions SET status = 'closed', updated_at = ? WHERE status = 'active'")
    .run(nowIso())
  return Number(result.changes)
}

export function updateAgentSession(
  store: AdeStore,
  sessionId: string,
  patch: UpdateAgentSessionInput
): AgentSession {
  const current = getAgentSession(store, sessionId)
  if (!current) {
    throw new Error(`Agent session not found: ${sessionId}`)
  }
  const now = nowIso()
  const next = {
    nativeSessionId:
      patch.nativeSessionId === undefined ? current.nativeSessionId : patch.nativeSessionId,
    modelOverride:
      patch.modelOverride === undefined ? current.modelOverride : patch.modelOverride,
    effort: patch.effort === undefined ? current.effort : patch.effort,
    status: patch.status ?? current.status,
    lastActiveAt: patch.lastActiveAt ?? now
  }
  store.db
    .prepare(
      `UPDATE agent_sessions
       SET native_session_id = ?, model_override = ?, effort = ?, status = ?,
           updated_at = ?, last_active_at = ?
       WHERE id = ?`
    )
    .run(
      next.nativeSessionId,
      next.modelOverride,
      next.effort,
      next.status,
      now,
      next.lastActiveAt,
      sessionId
    )
  return getAgentSession(store, sessionId)!
}

export function appendAgentSessionEvent(
  store: AdeStore,
  sessionId: string,
  type: AgentSessionEventType,
  payload: unknown
): AgentSessionEvent {
  return withTransaction(store, () => {
    const session = getAgentSession(store, sessionId)
    if (!session) {
      throw new Error(`Agent session not found: ${sessionId}`)
    }
    const row = store.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM agent_session_events WHERE session_id = ?')
      .get(sessionId) as SqlRow
    const seq = Number(row.max_seq ?? 0) + 1
    const id = newId('evt')
    const now = nowIso()
    store.db
      .prepare(
        `INSERT INTO agent_session_events (id, session_id, seq, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, sessionId, seq, type, JSON.stringify(payload ?? null), now)
    store.db
      .prepare('UPDATE agent_sessions SET last_active_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, sessionId)
    return {
      id,
      sessionId,
      seq,
      type,
      payload: payload ?? null,
      createdAt: now
    }
  })
}

/** 删除一条会话；对话记录（agent_session_events）由外键 ON DELETE CASCADE 一并删掉 */
export function deleteAgentSession(store: AdeStore, sessionId: string): boolean {
  const result = store.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sessionId)
  return Number(result.changes) > 0
}

export function listAgentSessionEvents(
  store: AdeStore,
  sessionId: string,
  afterSeq = 0
): AgentSessionEvent[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM agent_session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC'
    )
    .all(sessionId, afterSeq) as SqlRow[]
  return rows.map(rowToAgentSessionEvent)
}
