import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventType,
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
