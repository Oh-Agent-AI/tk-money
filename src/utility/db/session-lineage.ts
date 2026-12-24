import type { AdeStore } from './store'
import type { SqlRow } from './store-shared'
import { getAgentSession } from './agent-sessions'
import { getAgentSessionMemberBinding } from './team-contexts'

export interface SessionLineage {
  childSessionId: string
  projectId: string
  parentKind: 'session' | 'turn'
  parentRef: string
  createdAt: string
}

export interface ChildSessionContextEnvelope {
  projectId: string
  taskId: string
  taskTitle: string
  contractOutputs: string[]
  parentKind: 'session' | 'turn'
  parentRef: string
  parentNativeSessionId: null
  allowedAudiences: ['team']
  browserSourceOrigins: []
  canExecute: false
  requiresHostAuthorization: true
  promptText: string
}

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`)
}

function requireParentSession(store: AdeStore, projectId: string, sessionId: string): void {
  const parent = getAgentSession(store, sessionId)
  if (!parent || parent.projectId !== projectId) {
    fail('CHILD_PARENT_PROJECT_MISMATCH', '父会话不存在或不属于当前项目')
  }
  const binding = getAgentSessionMemberBinding(store, sessionId)
  if (!binding?.memberId || parent.surface === 'bot' || binding.contextKey?.startsWith('orchestrator:')) {
    fail('CHILD_PARENT_FORBIDDEN', 'Manager 会话不能作为 Agent 子会话的父级')
  }
}

function requireParentTurn(store: AdeStore, projectId: string, turnId: string): void {
  if (!turnId.trim()) {
    fail('CHILD_PARENT_REQUIRED', '父回合 ID 不能为空')
  }
  const row = store.db
    .prepare(
      `SELECT 1 AS ok
         FROM manager_events
        WHERE project_id = ? AND turn_id = ?
        UNION
       SELECT 1 AS ok
         FROM manager_event_attempts a
         JOIN manager_events e ON e.event_id = a.event_id
        WHERE e.project_id = ? AND a.turn_id = ?
        LIMIT 1`
    )
    .get(projectId, turnId, projectId, turnId) as { ok?: number } | undefined
  if (!row) {
    fail('CHILD_PARENT_TURN_MISSING', '父回合不存在或不属于当前项目')
  }
}

export function recordChildSessionLineage(
  store: AdeStore,
  input: {
    projectId: string
    childSessionId: string
    parentSessionId?: string | null
    parentTurnId?: string | null
  }
): SessionLineage {
  if (Boolean(input.parentSessionId) === Boolean(input.parentTurnId)) {
    fail('CHILD_PARENT_REQUIRED', '子会话必须且只能指定一个父会话或父回合')
  }
  const child = getAgentSession(store, input.childSessionId)
  if (!child || child.projectId !== input.projectId) {
    fail('CHILD_SESSION_PROJECT_MISMATCH', '子会话不存在或不属于当前项目')
  }
  const existing = store.db
    .prepare('SELECT * FROM agent_session_lineage WHERE child_session_id = ?')
    .get(input.childSessionId) as SqlRow | undefined
  if (existing) return rowToLineage(existing)

  const parentKind = input.parentSessionId ? 'session' : 'turn'
  const parentRef = String(input.parentSessionId ?? input.parentTurnId)
  if (parentKind === 'session') {
    requireParentSession(store, input.projectId, parentRef)
    let cursor: string | null = parentRef
    const seen = new Set<string>([input.childSessionId])
    while (cursor) {
      if (seen.has(cursor)) fail('CHILD_LINEAGE_CYCLE', '子会话父子关系不能形成环')
      seen.add(cursor)
      const row = store.db
        .prepare("SELECT parent_kind, parent_ref FROM agent_session_lineage WHERE child_session_id = ?")
        .get(cursor) as { parent_kind?: string; parent_ref?: string } | undefined
      if (!row) break
      cursor = row.parent_kind === 'session' ? String(row.parent_ref) : null
    }
  } else {
    requireParentTurn(store, input.projectId, parentRef)
  }
  const createdAt = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO agent_session_lineage (child_session_id, project_id, parent_kind, parent_ref, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(input.childSessionId, input.projectId, parentKind, parentRef, createdAt)
  return { childSessionId: input.childSessionId, projectId: input.projectId, parentKind, parentRef, createdAt }
}

function rowToLineage(row: SqlRow): SessionLineage {
  return {
    childSessionId: String(row.child_session_id),
    projectId: String(row.project_id),
    parentKind: String(row.parent_kind) as 'session' | 'turn',
    parentRef: String(row.parent_ref),
    createdAt: String(row.created_at)
  }
}

export function getSessionLineage(store: AdeStore, childSessionId: string): SessionLineage | null {
  const row = store.db
    .prepare('SELECT * FROM agent_session_lineage WHERE child_session_id = ?')
    .get(childSessionId) as SqlRow | undefined
  return row ? rowToLineage(row) : null
}

export function buildChildSessionContext(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    parentSessionId?: string | null
    parentTurnId?: string | null
  }
): ChildSessionContextEnvelope {
  if (Boolean(input.parentSessionId) === Boolean(input.parentTurnId)) {
    fail('CHILD_PARENT_REQUIRED', '子会话必须且只能指定一个父会话或父回合')
  }
  const task = store.getTask(input.taskId)
  if (!task || task.projectId !== input.projectId) {
    fail('CHILD_TASK_PROJECT_MISMATCH', '任务不存在或不属于当前项目')
  }
  if (!task.execution) {
    fail('CHILD_CONTEXT_CONTRACT_MISSING', '任务没有有效执行契约，不能用上下文包装放行执行')
  }
  const parentKind = input.parentSessionId ? 'session' : 'turn'
  const parentRef = String(input.parentSessionId ?? input.parentTurnId)
  if (parentKind === 'session') requireParentSession(store, input.projectId, parentRef)
  else requireParentTurn(store, input.projectId, parentRef)
  const contractOutputs = task.execution.expectedOutputs.map((output) => output.key)
  return {
    projectId: input.projectId,
    taskId: task.id,
    taskTitle: task.title,
    contractOutputs,
    parentKind,
    parentRef,
    parentNativeSessionId: null,
    allowedAudiences: ['team'],
    browserSourceOrigins: [],
    canExecute: false,
    requiresHostAuthorization: true,
    promptText: `【子会话宿主上下文】父级 ${parentKind === 'session' ? '会话' : '回合'} ${parentRef}。只提供本任务执行契约：${task.title}；输出：${contractOutputs.join('、') || '无'}。不继承父原生会话 ID、Manager 的 control/private 内容或浏览器来源授权；执行仍需宿主按任务契约与当前授权放行。`
  }
}
