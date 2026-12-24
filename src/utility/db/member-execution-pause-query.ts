import type { Task } from '../../shared/contracts'
import type { AdeStore } from './store'
import { nowIso, type SqlRow } from './store-shared'

export interface MemberExecutionPauseRow {
  id: string
  projectId: string
  memberId: string
  targetKind: 'task' | 'inquiry' | 'session'
  taskId: string | null
  turnId: string | null
  sessionId: string | null
  runId: string | null
  actionId: string | null
  status: 'pausing' | 'paused' | 'continued'
  stopConfirmedAt: string | null
  createdAt: string
  updatedAt: string
}

export function rowToMemberExecutionPause(row: SqlRow): MemberExecutionPauseRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    targetKind: String(row.target_kind) as MemberExecutionPauseRow['targetKind'],
    taskId: row.task_id == null ? null : String(row.task_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    sessionId: row.session_id == null ? null : String(row.session_id),
    runId: row.run_id == null ? null : String(row.run_id),
    actionId: row.action_id == null ? null : String(row.action_id),
    status: String(row.status) as MemberExecutionPauseRow['status'],
    stopConfirmedAt: row.stop_confirmed_at == null ? null : String(row.stop_confirmed_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

function pausesTableReady(store: AdeStore): boolean {
  const row = store.db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'member_execution_pauses'`)
    .get() as { ok?: number } | undefined
  return Boolean(row?.ok)
}

export function listActiveMemberExecutionPauses(
  store: AdeStore,
  projectId: string,
  memberId?: string
): MemberExecutionPauseRow[] {
  if (!pausesTableReady(store)) return []
  const rows = (
    memberId
      ? store.db
          .prepare(
            `SELECT * FROM member_execution_pauses
              WHERE project_id = ? AND member_id = ? AND status IN ('pausing', 'paused')
              ORDER BY created_at ASC`
          )
          .all(projectId, memberId)
      : store.db
          .prepare(
            `SELECT * FROM member_execution_pauses
              WHERE project_id = ? AND status IN ('pausing', 'paused')
              ORDER BY created_at ASC`
          )
          .all(projectId)
  ) as SqlRow[]
  return rows.map(rowToMemberExecutionPause)
}

export function isMemberExecutionPaused(store: AdeStore, projectId: string, memberId: string): boolean {
  return listActiveMemberExecutionPauses(store, projectId, memberId).length > 0
}

export function isTaskExecutionPaused(
  store: AdeStore,
  task: Pick<Task, 'id' | 'projectId' | 'assigneeMemberId'>
): boolean {
  const pauses = listActiveMemberExecutionPauses(store, task.projectId)
  return pauses.some(
    (pause) =>
      pause.taskId === task.id ||
      (Boolean(pause.memberId) && Boolean(task.assigneeMemberId) && pause.memberId === task.assigneeMemberId)
  )
}

export function memberPauseBlockReason(store: AdeStore, projectId: string, memberId: string): string | null {
  if (!isMemberExecutionPaused(store, projectId, memberId)) return null
  return 'MEMBER_WORK_PAUSED'
}

export function markPausedInquiryQueued(store: AdeStore, turnId: string): void {
  store.db
    .prepare(`UPDATE member_work_turns SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'running'`)
    .run(nowIso(), turnId)
}

export function queuedInquiryIsPaused(
  store: AdeStore,
  turn: { projectId: string; memberId: string; id: string }
): boolean {
  return listActiveMemberExecutionPauses(store, turn.projectId, turn.memberId).some(
    (pause) => !pause.turnId || pause.turnId === turn.id
  )
}
