import { createHash } from 'node:crypto'
import {
  TEAM_CONTINUITY_MODES,
  TEAM_DEFAULT_CONTEXT_KEY,
  type ConsumeTeamContextInput,
  type ConsumeTeamContextResult,
  type RecordTeamContinuityInput,
  type TeamContinuityMode,
  type TeamContinuityRecord,
  type TeamContextEvidenceRef,
  type TeamContextRecord,
  type UpsertTeamContextInput
} from '../../shared/team-context-contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export class TeamContextError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'TeamContextError'
  }
}

function fail(code: string, message: string): never {
  throw new TeamContextError(code, message)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function fingerprintNativeSessionId(nativeId: string | null | undefined): string | null {
  const normalized = nativeId?.trim() ?? ''
  return normalized ? sha256Hex(normalized) : null
}

export function normalizeTeamContextKey(contextKey?: string | null): string {
  if (contextKey == null) return TEAM_DEFAULT_CONTEXT_KEY
  if (typeof contextKey !== 'string') fail('TEAM_CONTEXT_INVALID', 'contextKey 必须是字符串')
  const trimmed = contextKey.trim()
  if (!trimmed) return TEAM_DEFAULT_CONTEXT_KEY
  if (trimmed.length > 200) fail('TEAM_CONTEXT_INVALID', 'contextKey 超过 200 字符上限')
  return trimmed
}

function cleanId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) fail('TEAM_CONTEXT_INVALID', `${field} 必须是非空字符串`)
  const trimmed = value.trim()
  if (trimmed.length > 200) fail('TEAM_CONTEXT_INVALID', `${field} 超长`)
  return trimmed
}

function rowToContext(row: SqlRow): TeamContextRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    contextKey: String(row.context_key),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    adeSessionId: row.ade_session_id == null ? null : String(row.ade_session_id),
    lastAppliedChangeSeq: Number(row.last_applied_change_seq),
    planVersion: Number(row.plan_version),
    summaryRef: row.summary_ref == null ? null : String(row.summary_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function requireMemberInProject(store: AdeStore, projectId: string, memberId: string, requireActive = false): SqlRow {
  const row = store.db.prepare('SELECT * FROM team_members WHERE id = ? AND project_id = ?').get(memberId, projectId) as
    | SqlRow
    | undefined
  if (!row) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${memberId}`)
  if (requireActive && String(row.status) !== 'active') {
    fail('TEAM_MEMBER_INACTIVE', `成员已停用：${memberId}`)
  }
  return row
}

function validateTaskRunBinding(
  store: AdeStore,
  projectId: string,
  taskId: string | null,
  runId: string | null
): { taskId: string | null; runId: string | null } {
  let nextTaskId = taskId
  if (nextTaskId !== null) {
    const task = store.getTask(nextTaskId)
    if (!task || task.projectId !== projectId) {
      fail('TEAM_CONTEXT_TASK_INVALID', `任务不存在或不属于当前项目：${nextTaskId}`)
    }
  }
  if (runId !== null) {
    const run = store.getAgentRun(runId)
    if (!run || run.projectId !== projectId) {
      fail('TEAM_CONTEXT_RUN_INVALID', `Run 不存在或不属于当前项目：${runId}`)
    }
    if (nextTaskId !== null && run.taskId !== nextTaskId) {
      fail('TEAM_CONTEXT_RUN_TASK_MISMATCH', `Run ${runId} 不属于任务 ${nextTaskId}`)
    }
    nextTaskId = run.taskId
  }
  return { taskId: nextTaskId, runId }
}

export function getTeamContext(
  store: AdeStore,
  projectId: string,
  memberId: string,
  contextKey?: string | null
): TeamContextRecord | null {
  const key = normalizeTeamContextKey(contextKey)
  const row = store.db
    .prepare('SELECT * FROM team_contexts WHERE project_id = ? AND member_id = ? AND context_key = ?')
    .get(projectId, memberId, key) as SqlRow | undefined
  return row ? rowToContext(row) : null
}

export function getTeamContextById(store: AdeStore, id: string): TeamContextRecord | null {
  const row = store.db.prepare('SELECT * FROM team_contexts WHERE id = ?').get(id) as SqlRow | undefined
  return row ? rowToContext(row) : null
}

export function findTeamContextBySession(store: AdeStore, sessionId: string): TeamContextRecord | null {
  const row = store.db
    .prepare('SELECT * FROM team_contexts WHERE ade_session_id = ? ORDER BY updated_at DESC LIMIT 1')
    .get(sessionId) as SqlRow | undefined
  return row ? rowToContext(row) : null
}

export function listTeamContexts(store: AdeStore, projectId: string, memberId: string): TeamContextRecord[] {
  const rows = store.db
    .prepare('SELECT * FROM team_contexts WHERE project_id = ? AND member_id = ? ORDER BY created_at ASC, id ASC')
    .all(projectId, memberId) as SqlRow[]
  return rows.map(rowToContext)
}

export function setAgentSessionMemberBinding(
  store: AdeStore,
  sessionId: string,
  memberId: string | null,
  contextKey: string | null
): void {
  const session = store.db
    .prepare('SELECT project_id, purpose FROM agent_sessions WHERE id = ?')
    .get(sessionId) as { project_id?: string; purpose?: string } | undefined
  if (!session?.project_id) {
    store.db
      .prepare('UPDATE agent_sessions SET member_id = ?, context_key = ? WHERE id = ?')
      .run(memberId, contextKey, sessionId)
    return
  }
  if (session.purpose === 'task_run') {
    store.db
      .prepare('UPDATE agent_sessions SET member_id = ?, context_key = ? WHERE id = ?')
      .run(memberId, contextKey, sessionId)
    return
  }
  const ownerKind = memberId ? 'member' : contextKey ? 'manager' : 'legacy'
  const ownerRef = memberId ?? (contextKey ? String(session.project_id) : sessionId)
  store.db
    .prepare(
      'UPDATE agent_sessions SET member_id = ?, context_key = ?, owner_kind = ?, owner_ref = ? WHERE id = ?'
    )
    .run(memberId, contextKey, ownerKind, ownerRef, sessionId)
}

export function getAgentSessionMemberBinding(
  store: AdeStore,
  sessionId: string
): { memberId: string | null; contextKey: string | null } | null {
  const row = store.db
    .prepare('SELECT member_id, context_key FROM agent_sessions WHERE id = ?')
    .get(sessionId) as SqlRow | undefined
  if (!row) return null
  return {
    memberId: row.member_id == null ? null : String(row.member_id),
    contextKey: row.context_key == null ? null : String(row.context_key)
  }
}

export function listSessionMemberBindings(
  store: AdeStore,
  projectId: string
): Map<string, { memberId: string | null; contextKey: string | null }> {
  const rows = store.db
    .prepare('SELECT id, member_id, context_key FROM agent_sessions WHERE project_id = ?')
    .all(projectId) as SqlRow[]
  const map = new Map<string, { memberId: string | null; contextKey: string | null }>()
  for (const row of rows) {
    map.set(String(row.id), {
      memberId: row.member_id == null ? null : String(row.member_id),
      contextKey: row.context_key == null ? null : String(row.context_key)
    })
  }
  return map
}

export function ensureTeamContext(store: AdeStore, input: UpsertTeamContextInput): TeamContextRecord {
  const projectId = cleanId(input.projectId, 'projectId')
  const memberId = cleanId(input.memberId, 'memberId')
  const contextKey = normalizeTeamContextKey(input.contextKey)
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  requireMemberInProject(store, projectId, memberId, false)

  return withTransaction(store, () => {
    const existing = getTeamContext(store, projectId, memberId, contextKey)
    const taskId = input.taskId === undefined ? (existing?.taskId ?? null) : input.taskId
    const runId = input.runId === undefined ? (existing?.runId ?? null) : input.runId
    const binding = validateTaskRunBinding(store, projectId, taskId, runId)
    const adeSessionId = input.adeSessionId === undefined ? (existing?.adeSessionId ?? null) : input.adeSessionId
    if (adeSessionId !== null) {
      const session = store.getAgentSession(adeSessionId)
      if (!session || session.projectId !== projectId) {
        fail('TEAM_CONTEXT_SESSION_INVALID', `会话不存在或不属于当前项目：${adeSessionId}`)
      }
      const sessionBinding = getAgentSessionMemberBinding(store, adeSessionId)
      if (sessionBinding?.memberId && sessionBinding.memberId !== memberId) {
        fail('TEAM_CONTEXT_SESSION_CONFLICT', `会话 ${adeSessionId} 已绑定到另一个成员`)
      }
      const otherContext = findTeamContextBySession(store, adeSessionId)
      if (otherContext && otherContext.id !== existing?.id) {
        fail('TEAM_CONTEXT_SESSION_CONFLICT', `会话 ${adeSessionId} 已绑定到另一上下文`)
      }
    }

    const now = nowIso()
    const planVersion =
      input.planVersion !== undefined
        ? Math.max(0, Math.floor(input.planVersion))
        : (existing?.planVersion ?? 0)
    const summaryRef = input.summaryRef === undefined ? (existing?.summaryRef ?? null) : input.summaryRef
    const lastAppliedChangeSeq = Math.max(
      existing?.lastAppliedChangeSeq ?? 0,
      input.lastAppliedChangeSeq !== undefined ? Math.max(0, Math.floor(input.lastAppliedChangeSeq)) : 0
    )

    if (existing) {
      store.db.prepare(`
        UPDATE team_contexts
           SET task_id = ?, run_id = ?, ade_session_id = ?, plan_version = ?, summary_ref = ?,
               last_applied_change_seq = ?, updated_at = ?
         WHERE id = ?
      `).run(
        binding.taskId,
        binding.runId,
        adeSessionId,
        planVersion,
        summaryRef,
        lastAppliedChangeSeq,
        now,
        existing.id
      )
    } else {
      store.db.prepare(`
        INSERT INTO team_contexts (
          id, project_id, member_id, context_key, task_id, run_id, ade_session_id,
          last_applied_change_seq, plan_version, summary_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('tctx'),
        projectId,
        memberId,
        contextKey,
        binding.taskId,
        binding.runId,
        adeSessionId,
        lastAppliedChangeSeq,
        planVersion,
        summaryRef,
        now,
        now
      )
    }

    if (adeSessionId !== null) {
      setAgentSessionMemberBinding(store, adeSessionId, memberId, contextKey)
    }
    return getTeamContext(store, projectId, memberId, contextKey)!
  })
}

export function bindTeamContextSession(
  store: AdeStore,
  projectId: string,
  memberId: string,
  contextKey: string,
  sessionId: string,
  workRef?: { taskId?: string | null; runId?: string | null }
): TeamContextRecord {
  return ensureTeamContext(store, {
    projectId,
    memberId,
    contextKey,
    adeSessionId: sessionId,
    ...(workRef?.taskId !== undefined ? { taskId: workRef.taskId } : {}),
    ...(workRef?.runId !== undefined ? { runId: workRef.runId } : {})
  })
}

export function isTeamWorkMemoryEnabled(store: AdeStore, projectId: string): boolean {
  const row = store.db.prepare('SELECT work_memory_enabled FROM team_project_settings WHERE project_id = ?')
    .get(projectId) as SqlRow | undefined
  return Number(row?.work_memory_enabled ?? 0) === 1
}

export function setTeamWorkMemoryEnabled(store: AdeStore, projectId: string, enabled: boolean): void {
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  const now = nowIso()
  store.db.prepare(`
    INSERT INTO team_project_settings (project_id, sync_enabled, work_memory_enabled, created_at, updated_at)
    VALUES (?, 0, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      work_memory_enabled = excluded.work_memory_enabled,
      updated_at = excluded.updated_at
  `).run(projectId, enabled ? 1 : 0, now, now)
}

function isDirectedToMember(
  store: AdeStore,
  row: SqlRow,
  memberId: string,
  contextKey: string,
  boundTaskId: string | null
): boolean {
  const delivery = store.db.prepare(`
    SELECT 1 FROM team_deliveries
     WHERE message_id = ? AND recipient_member_id = ? AND context_key = ?
     LIMIT 1
  `).get(String(row.id), memberId, contextKey)
  if (delivery) return true
  const mode = String(row.mode)
  const mentions = parseJsonArray<string>(row.mention_ids_json)
  if (mode !== 'ask' && !(Number(row.request_reply ?? 0) === 1 && mentions.includes(memberId))) return false
  const taskId = row.task_id == null ? null : String(row.task_id)
  if (mentions.includes(memberId)) return true
  return taskId !== null && taskId === boundTaskId
}

function isMessageVisibleForDirected(
  row: SqlRow,
  memberId: string,
  boundTaskId: string | null
): boolean {
  const visibility = String(row.visibility)
  const mentions = parseJsonArray<string>(row.mention_ids_json)
  const taskId = row.task_id == null ? null : String(row.task_id)
  if (visibility === 'restricted') return false
  if (visibility === 'project' && row.published_to_project_at != null) return true
  return mentions.includes(memberId) || (taskId !== null && taskId === boundTaskId) ||
    String(row.author_member_id ?? '') === memberId || String(row.principal_id) === memberId
}

export function getProcessedTeamMessageIds(
  store: AdeStore,
  projectId: string,
  memberId: string,
  contextKey: string
): Set<string> {
  const rows = store.db.prepare(`
    SELECT processed_message_ids_json FROM team_context_consumptions
     WHERE project_id = ? AND member_id = ? AND context_key = ?
  `).all(projectId, memberId, normalizeTeamContextKey(contextKey)) as SqlRow[]
  const out = new Set<string>()
  for (const row of rows) {
    for (const id of parseJsonArray<string>(row.processed_message_ids_json)) out.add(id)
  }
  return out
}

export function hasMemberAnsweredMessage(
  store: AdeStore,
  projectId: string,
  memberId: string,
  messageId: string
): boolean {
  const row = store.db.prepare(`
    SELECT 1 FROM team_messages
     WHERE project_id = ? AND reply_to_id = ? AND author_member_id = ? LIMIT 1
  `).get(projectId, messageId, memberId)
  return Boolean(row)
}

export function consumeTeamContext(store: AdeStore, input: ConsumeTeamContextInput): ConsumeTeamContextResult {
  const projectId = cleanId(input.projectId, 'projectId')
  const memberId = cleanId(input.memberId, 'memberId')
  const contextKey = normalizeTeamContextKey(input.contextKey)
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  requireMemberInProject(store, projectId, memberId, false)
  if (!Number.isFinite(input.throughChangeSeq) || input.throughChangeSeq < 0) {
    fail('TEAM_CONTEXT_CURSOR_INVALID', 'throughChangeSeq 必须是非负整数')
  }
  const requestedThrough = Math.floor(input.throughChangeSeq)
  const processedIds = [...new Set((input.processedMessageIds ?? []).map((id) => cleanId(id, 'processedMessageIds')))].sort()
  const receiptKey = input.receiptKey
    ? cleanId(input.receiptKey, 'receiptKey')
    : `cr_${sha256Hex(JSON.stringify([projectId, memberId, contextKey, requestedThrough, processedIds]))}`

  return withTransaction(store, () => {
    const existingReceipt = store.db
      .prepare('SELECT * FROM team_context_consumptions WHERE project_id = ? AND receipt_key = ?')
      .get(projectId, receiptKey) as SqlRow | undefined
    if (existingReceipt) {
      const ctx = getTeamContext(store, projectId, memberId, contextKey)
      if (!ctx) fail('TEAM_CONTEXT_NOT_FOUND', '消费回执对应的上下文不存在')
      return {
        context: ctx,
        fromChangeSeq: Number(existingReceipt.from_change_seq),
        appliedChangeSeq: Number(existingReceipt.through_change_seq),
        advanced: ctx.lastAppliedChangeSeq > Number(existingReceipt.from_change_seq),
        blockedByDirectedMessageId: null,
        receiptId: String(existingReceipt.id),
        replayed: true
      }
    }

    const ctx = getTeamContext(store, projectId, memberId, contextKey) ??
      ensureTeamContext(store, { projectId, memberId, contextKey })
    const fromSeq = ctx.lastAppliedChangeSeq
    const maxRow = store.db
      .prepare('SELECT COALESCE(MAX(change_seq), 0) AS m FROM team_changes WHERE project_id = ?')
      .get(projectId) as SqlRow
    const maxChangeSeq = Number(maxRow.m ?? 0)
    const targetThrough = Math.min(Math.max(fromSeq, requestedThrough), maxChangeSeq)

    const validProcessed = new Set<string>()
    const projectProcessedIds: string[] = []
    for (const id of processedIds) {
      const m = store.db.prepare('SELECT 1 FROM team_messages WHERE id = ? AND project_id = ?').get(id, projectId)
      if (m) {
        validProcessed.add(id)
        projectProcessedIds.push(id)
      }
    }
    const priorProcessed = getProcessedTeamMessageIds(store, projectId, memberId, contextKey)
    for (const id of priorProcessed) validProcessed.add(id)

    const changes = store.db.prepare(`
      SELECT change_seq, message_id, op FROM team_changes
       WHERE project_id = ? AND change_seq > ? AND change_seq <= ?
       ORDER BY change_seq ASC
    `).all(projectId, fromSeq, targetThrough) as SqlRow[]

    let lastSafeSeq = fromSeq
    let blockedByDirectedMessageId: string | null = null
    for (const change of changes) {
      const changeSeq = Number(change.change_seq)
      const messageId = String(change.message_id)
      const row = String(change.op) === 'remove'
        ? undefined
        : store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
            .get(messageId, projectId) as SqlRow | undefined
      if (row && isDirectedToMember(store, row, memberId, contextKey, ctx.taskId) &&
          isMessageVisibleForDirected(row, memberId, ctx.taskId) &&
          !validProcessed.has(messageId) &&
          !hasMemberAnsweredMessage(store, projectId, memberId, messageId)) {
        blockedByDirectedMessageId = messageId
        break
      }
      lastSafeSeq = changeSeq
    }

    const now = nowIso()
    const receiptId = newId('tccons')
    store.db.prepare(`
      INSERT INTO team_context_consumptions (
        id, project_id, member_id, context_key, from_change_seq, through_change_seq,
        receipt_key, processed_message_ids_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      receiptId,
      projectId,
      memberId,
      contextKey,
      fromSeq,
      lastSafeSeq,
      receiptKey,
      JSON.stringify(projectProcessedIds),
      now
    )
    store.db.prepare(`
      UPDATE team_contexts SET last_applied_change_seq = ?, updated_at = ? WHERE id = ?
    `).run(lastSafeSeq, now, ctx.id)

    return {
      context: getTeamContext(store, projectId, memberId, contextKey)!,
      fromChangeSeq: fromSeq,
      appliedChangeSeq: lastSafeSeq,
      advanced: lastSafeSeq > fromSeq,
      blockedByDirectedMessageId,
      receiptId,
      replayed: false
    }
  })
}

function rowToContinuity(row: SqlRow): TeamContinuityRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    contextKey: String(row.context_key),
    continuityMode: String(row.continuity_mode) as TeamContinuityMode,
    reason: String(row.reason),
    adeSessionId: row.ade_session_id == null ? null : String(row.ade_session_id),
    beforeNativeFingerprint: row.before_native_fingerprint == null ? null : String(row.before_native_fingerprint),
    afterNativeFingerprint: row.after_native_fingerprint == null ? null : String(row.after_native_fingerprint),
    lastAppliedChangeSeq: Number(row.last_applied_change_seq),
    evidenceRefs: parseJsonArray<TeamContextEvidenceRef>(row.evidence_refs_json),
    summaryRef: row.summary_ref == null ? null : String(row.summary_ref),
    summaryIncluded: Number(row.summary_included) === 1,
    nextAction: row.next_action == null ? null : String(row.next_action),
    createdAt: String(row.created_at)
  }
}

export function recordTeamContinuity(store: AdeStore, input: RecordTeamContinuityInput): TeamContinuityRecord {
  if (!TEAM_CONTINUITY_MODES.includes(input.continuityMode)) {
    fail('TEAM_CONTINUITY_INVALID', `非法 continuityMode：${String(input.continuityMode)}`)
  }
  const projectId = cleanId(input.projectId, 'projectId')
  const memberId = cleanId(input.memberId, 'memberId')
  const contextKey = normalizeTeamContextKey(input.contextKey)
  const reason = cleanId(input.reason, 'reason')
  if (reason.length > 1_000) fail('TEAM_CONTINUITY_INVALID', 'reason 超长')
  const id = newId('tcont')
  const now = input.createdAt ?? nowIso()
  const lastSeq = input.lastAppliedChangeSeq ?? getTeamContext(store, projectId, memberId, contextKey)?.lastAppliedChangeSeq ?? 0
  store.db.prepare(`
    INSERT INTO team_continuity_records (
      id, project_id, member_id, context_key, continuity_mode, reason, ade_session_id,
      before_native_fingerprint, after_native_fingerprint, last_applied_change_seq,
      evidence_refs_json, summary_ref, summary_included, next_action, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    projectId,
    memberId,
    contextKey,
    input.continuityMode,
    reason,
    input.adeSessionId ?? null,
    fingerprintNativeSessionId(input.beforeNativeSessionId),
    fingerprintNativeSessionId(input.afterNativeSessionId),
    Math.max(0, Math.floor(lastSeq)),
    JSON.stringify(input.evidenceRefs ?? []),
    input.summaryRef ?? null,
    input.summaryIncluded ? 1 : 0,
    input.nextAction ?? null,
    now
  )
  return rowToContinuity(store.db.prepare('SELECT * FROM team_continuity_records WHERE id = ?').get(id) as SqlRow)
}

export function listTeamContinuity(
  store: AdeStore,
  query: { projectId: string; memberId?: string; contextKey?: string; limit?: number }
): TeamContinuityRecord[] {
  const where = ['project_id = ?']
  const params: Array<string | number> = [query.projectId]
  if (query.memberId !== undefined) {
    where.push('member_id = ?')
    params.push(query.memberId)
  }
  if (query.contextKey !== undefined) {
    where.push('context_key = ?')
    params.push(normalizeTeamContextKey(query.contextKey))
  }
  const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 50)))
  params.push(limit)
  const rows = store.db
    .prepare(`SELECT * FROM team_continuity_records WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...params) as SqlRow[]
  return rows.map(rowToContinuity)
}
