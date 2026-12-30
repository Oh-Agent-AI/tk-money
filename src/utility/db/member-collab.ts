import { randomUUID } from 'node:crypto'
import type {
  MemberCompletionOutcome,
  MemberNote,
  MemberNoteDelivery,
  MemberNoteReceiptStatus,
  MemberQuestion,
  MemberQuestionOption,
  MemberWaitingPending
} from '../../shared/member-collab'
import { MEMBER_PROGRESS_NOTE_LIMIT } from '../../shared/member-collab'
import type { ManagerEvent } from '../../shared/manager-contracts'
import { enqueueManagerEvent } from './manager-events'
import { getMemberWorkTurn, listOpenMemberWorkTurnsForMember } from './member-work-turns'
import { getManagerSettings } from './manager-policy'
import type { AdeStore } from './store'
import { nowIso, type SqlRow } from './store-shared'

function parseOptions(raw: unknown): MemberQuestionOption[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        key: String(item.key ?? ''),
        label: String(item.label ?? '')
      }))
      .filter((item) => item.key && item.label)
  } catch {
    return []
  }
}

function rowToQuestion(row: SqlRow): MemberQuestion {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    question: String(row.question ?? ''),
    blocking: Number(row.blocking ?? 0) === 1,
    options: parseOptions(row.options_json),
    status: String(row.status) as MemberQuestion['status'],
    answer: row.answer == null ? null : String(row.answer),
    answeredBy: row.answered_by == null ? null : String(row.answered_by),
    decisionId: row.decision_id == null ? null : String(row.decision_id),
    checkpointJson: row.checkpoint_json == null ? null : String(row.checkpoint_json),
    createdAt: String(row.created_at),
    answeredAt: row.answered_at == null ? null : String(row.answered_at)
  }
}

function rowToNote(row: SqlRow): MemberNote {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    text: String(row.text ?? ''),
    requestedDelivery: String(row.requested_delivery) as MemberNoteDelivery,
    receiptStatus: String(row.receipt_status) as MemberNoteReceiptStatus,
    createdAt: String(row.created_at),
    consumedAt: row.consumed_at == null ? null : String(row.consumed_at)
  }
}

export function getMemberQuestion(store: AdeStore, questionId: string): MemberQuestion | null {
  const row = store.db.prepare('SELECT * FROM member_questions WHERE id = ?').get(questionId) as SqlRow | undefined
  return row ? rowToQuestion(row) : null
}

export function listOpenMemberQuestions(store: AdeStore, projectId: string, memberId?: string): MemberQuestion[] {
  const rows = memberId
    ? store.db.prepare(`SELECT * FROM member_questions WHERE project_id = ? AND member_id = ? AND status = 'open' ORDER BY created_at ASC`).all(projectId, memberId)
    : store.db.prepare(`SELECT * FROM member_questions WHERE project_id = ? AND status = 'open' ORDER BY created_at ASC`).all(projectId)
  return (rows as SqlRow[]).map(rowToQuestion)
}

export function askMemberQuestion(
  store: AdeStore,
  input: {
    projectId: string
    memberId: string
    question: string
    blocking?: boolean
    options?: MemberQuestionOption[]
    turnId?: string | null
    taskId?: string | null
    sessionId?: string | null
  }
): MemberQuestion {
  const question = input.question.trim()
  if (!question) throw new Error('问题不能为空')
  const openTurns = listOpenMemberWorkTurnsForMember(store, input.projectId, input.memberId)
  const turn = input.turnId ? getMemberWorkTurn(store, input.turnId) : openTurns[0] ?? null
  if (turn && (turn.projectId !== input.projectId || turn.memberId !== input.memberId)) {
    throw new Error('回合不属于当前成员')
  }
  const id = `mq_${randomUUID()}`
  const now = nowIso()
  const blocking = input.blocking === true
  const checkpoint = blocking
    ? JSON.stringify({
        turnId: turn?.id ?? null,
        sessionId: input.sessionId ?? turn?.sessionId ?? null,
        taskId: input.taskId ?? turn?.taskId ?? null,
        savedAt: now
      })
    : null
  store.db
    .prepare(
      `INSERT INTO member_questions (
         id, project_id, member_id, turn_id, task_id, question, blocking, options_json,
         status, answer, answered_by, decision_id, checkpoint_json, created_at, answered_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, ?, ?, NULL)`
    )
    .run(
      id,
      input.projectId,
      input.memberId,
      turn?.id ?? input.turnId ?? null,
      input.taskId ?? turn?.taskId ?? null,
      question,
      blocking ? 1 : 0,
      JSON.stringify(input.options ?? []),
      checkpoint,
      now
    )
  if (blocking && turn) {
    store.db
      .prepare(`UPDATE member_work_turns SET blocker_text = ?, question_checkpoint_json = ?, updated_at = ? WHERE id = ?`)
      .run(`等待管家回答：${question.slice(0, 200)}`, checkpoint, now, turn.id)
  }
  if (getManagerSettings(store, input.projectId).enabled) {
    const event: ManagerEvent = {
      eventId: `member_question:${id}`,
      type: 'member_question',
      ref: id,
      occurredAt: now,
      stateVersion: 0
    }
    enqueueManagerEvent(store, input.projectId, event, {
      questionId: id,
      memberId: input.memberId,
      turnId: turn?.id ?? null,
      taskId: input.taskId ?? turn?.taskId ?? null,
      blocking,
      question
    })
  }
  return getMemberQuestion(store, id)!
}

export function answerMemberQuestion(
  store: AdeStore,
  input: { projectId: string; questionId: string; answer: string; answeredBy?: string }
): MemberQuestion {
  const current = getMemberQuestion(store, input.questionId)
  if (!current || current.projectId !== input.projectId) throw new Error('问题不存在或不属于当前项目')
  if (current.status !== 'open' && current.status !== 'escalated') {
    throw new Error('问题已经关闭')
  }
  const answer = input.answer.trim()
  if (!answer) throw new Error('回答不能为空')
  const now = nowIso()
  store.db
    .prepare(
      `UPDATE member_questions
          SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
        WHERE id = ?`
    )
    .run(answer, input.answeredBy ?? 'manager', now, current.id)
  if (current.turnId) {
    store.db
      .prepare(`UPDATE member_work_turns SET blocker_text = NULL, updated_at = ? WHERE id = ?`)
      .run(now, current.turnId)
    queueMemberNote(store, {
      projectId: current.projectId,
      memberId: current.memberId,
      turnId: current.turnId,
      text: `管家回答：${answer}`,
      requestedDelivery: 'next_turn',
      receiptStatus: 'queued_next_turn'
    })
  }
  return getMemberQuestion(store, current.id)!
}

/** Wait until a blocking question is answered. Timeout leaves the checkpoint in place. */
export async function waitForMemberQuestionAnswer(
  store: AdeStore,
  questionId: string,
  options: { timeoutMs?: number; pollMs?: number } = {}
): Promise<MemberQuestion> {
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000
  const pollMs = options.pollMs ?? 200
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const current = getMemberQuestion(store, questionId)
    if (!current) throw new Error('问题不存在')
    if (current.status === 'answered' && current.answer) return current
    if (current.status === 'cancelled') return current
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  return getMemberQuestion(store, questionId)!
}

export function escalateMemberQuestion(
  store: AdeStore,
  input: { projectId: string; questionId: string; decisionId: string }
): MemberQuestion {
  const current = getMemberQuestion(store, input.questionId)
  if (!current || current.projectId !== input.projectId) throw new Error('问题不存在或不属于当前项目')
  store.db
    .prepare(`UPDATE member_questions SET status = 'escalated', decision_id = ? WHERE id = ?`)
    .run(input.decisionId, current.id)
  return getMemberQuestion(store, current.id)!
}

export function reportMemberProgress(
  store: AdeStore,
  input: { projectId: string; memberId: string; note: string; stage?: string | null; turnId?: string | null }
): { turnId: string; note: string; stage: string | null; updatedAt: string; wokeManager: false } {
  const note = input.note.trim()
  if (!note) throw new Error('进度说明不能为空')
  if (note.length > MEMBER_PROGRESS_NOTE_LIMIT) throw new Error(`进度说明不能超过 ${MEMBER_PROGRESS_NOTE_LIMIT} 字`)
  const openTurns = listOpenMemberWorkTurnsForMember(store, input.projectId, input.memberId)
  const turn = input.turnId ? getMemberWorkTurn(store, input.turnId) : openTurns[0] ?? null
  if (!turn || turn.projectId !== input.projectId || turn.memberId !== input.memberId) {
    throw new Error('没有可写进度的在办回合')
  }
  const now = nowIso()
  const stage = input.stage?.trim() || null
  store.db
    .prepare(
      `UPDATE member_work_turns
          SET progress_note = ?, progress_stage = ?, progress_updated_at = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(note, stage, now, now, turn.id)
  return { turnId: turn.id, note, stage, updatedAt: now, wokeManager: false }
}

export function getMemberProgress(
  store: AdeStore,
  projectId: string,
  input: { memberId?: string; turnId?: string; taskId?: string }
): Array<{
  turnId: string
  memberId: string
  taskId: string | null
  status: string
  note: string | null
  stage: string | null
  updatedAt: string | null
  completionOutcome: string | null
  pending: MemberWaitingPending | null
}> {
  const clauses = ['project_id = ?']
  const params: string[] = [projectId]
  if (input.turnId) {
    clauses.push('id = ?')
    params.push(input.turnId)
  }
  if (input.memberId) {
    clauses.push('member_id = ?')
    params.push(input.memberId)
  }
  if (input.taskId) {
    clauses.push('task_id = ?')
    params.push(input.taskId)
  }
  const rows = store.db
    .prepare(`SELECT * FROM member_work_turns WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 50`)
    .all(...params) as SqlRow[]
  return rows.map((row) => ({
    turnId: String(row.id),
    memberId: String(row.member_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    status: String(row.status),
    note: row.progress_note == null ? null : String(row.progress_note),
    stage: row.progress_stage == null ? null : String(row.progress_stage),
    updatedAt: row.progress_updated_at == null ? null : String(row.progress_updated_at),
    completionOutcome: row.completion_outcome == null ? null : String(row.completion_outcome),
    pending: parsePending(row.pending_json)
  }))
}

function parsePending(raw: unknown): MemberWaitingPending | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as MemberWaitingPending
    if (!parsed || typeof parsed.waitingOn !== 'string' || !parsed.waitingOn.trim()) return null
    return parsed
  } catch {
    return null
  }
}

export function queueMemberNote(
  store: AdeStore,
  input: {
    projectId: string
    memberId: string
    text: string
    requestedDelivery: MemberNoteDelivery
    receiptStatus?: MemberNoteReceiptStatus
    steerSupported?: boolean
    turnId?: string | null
  }
): MemberNote {
  const text = input.text.trim()
  if (!text) throw new Error('指示不能为空')
  const receiptStatus: MemberNoteReceiptStatus =
    input.receiptStatus ??
    (input.requestedDelivery === 'steer' && input.steerSupported === true ? 'steered' : 'queued_next_turn')
  const id = `mn_${randomUUID()}`
  const now = nowIso()
  const consumedAt = receiptStatus === 'steered' ? now : null
  store.db
    .prepare(
      `INSERT INTO member_notes (
         id, project_id, member_id, turn_id, text, requested_delivery, receipt_status, created_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.memberId,
      input.turnId ?? null,
      text,
      input.requestedDelivery,
      receiptStatus,
      now,
      consumedAt
    )
  return rowToNote(store.db.prepare('SELECT * FROM member_notes WHERE id = ?').get(id) as SqlRow)
}

export function consumeQueuedMemberNotes(store: AdeStore, projectId: string, memberId: string): MemberNote[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM member_notes
        WHERE project_id = ? AND member_id = ? AND consumed_at IS NULL AND receipt_status = 'queued_next_turn'
        ORDER BY created_at ASC`
    )
    .all(projectId, memberId) as SqlRow[]
  const now = nowIso()
  for (const row of rows) {
    store.db.prepare('UPDATE member_notes SET consumed_at = ? WHERE id = ?').run(now, String(row.id))
  }
  return rows.map(rowToNote)
}

export function renderQueuedMemberNotes(notes: MemberNote[]): string {
  if (notes.length === 0) return ''
  return ['【管家追加指示】', ...notes.map((note, index) => `${index + 1}. ${note.text}`)].join('\n')
}

export function recordMemberCompletion(
  store: AdeStore,
  input: {
    turnId: string
    outcome: MemberCompletionOutcome
    pending?: MemberWaitingPending | null
    filesModified?: string[]
  }
): void {
  store.db
    .prepare(
      `UPDATE member_work_turns
          SET completion_outcome = ?, pending_json = ?, files_modified_json = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(
      input.outcome,
      input.pending ? JSON.stringify(input.pending) : null,
      JSON.stringify(input.filesModified ?? []),
      nowIso(),
      input.turnId
    )
}

export function markTaskWaitingExternal(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    turnId?: string | null
    pending: MemberWaitingPending
  }
): void {
  const waitingOn = input.pending.waitingOn.trim()
  if (!waitingOn) throw new Error('waitingOn 不能为空')
  const task = store.getTask(input.taskId)
  if (!task || task.projectId !== input.projectId) throw new Error('任务不存在或不属于当前项目')
  if (input.turnId) {
    recordMemberCompletion(store, {
      turnId: input.turnId,
      outcome: 'waiting_external',
      pending: { ...input.pending, waitingOn }
    })
  }
  if (task.status === 'running' || task.status === 'todo') {
    store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'host',
      reason: `等待外部条件：${waitingOn}`,
      summary: `等待外部条件：${waitingOn}`
    })
  } else {
    store.updateTask({
      taskId: task.id,
      blockedReason: `等待外部条件：${waitingOn}`,
      actor: 'host'
    })
  }
  if (getManagerSettings(store, input.projectId).enabled) {
    const event: ManagerEvent = {
      eventId: `waiting_external_due:${input.taskId}:${input.pending.checkAfter ?? 'open'}`,
      type: 'waiting_external_due',
      ref: input.taskId,
      occurredAt: nowIso(),
      stateVersion: 0
    }
    enqueueManagerEvent(store, input.projectId, event, {
      taskId: input.taskId,
      waitingOn,
      checkAfter: input.pending.checkAfter ?? null,
      resumeTrigger: input.pending.resumeTrigger ?? null
    })
    const checkAfter = input.pending.checkAfter?.trim()
    if (checkAfter) {
      const dueAt = Date.parse(checkAfter)
      if (Number.isFinite(dueAt) && dueAt > Date.now()) {
        store.db
          .prepare(`UPDATE manager_events SET next_attempt_at = ? WHERE event_id = ? AND status = 'pending'`)
          .run(new Date(dueAt).toISOString(), event.eventId)
      }
    }
  }
}

export function taskIsWaitingExternal(store: AdeStore, taskId: string): boolean {
  const row = store.db
    .prepare(
      `SELECT 1 FROM member_work_turns
        WHERE task_id = ? AND completion_outcome = 'waiting_external'
        LIMIT 1`
    )
    .get(taskId)
  if (row) return true
  const task = store.getTask(taskId)
  return Boolean(task?.blockedReason?.startsWith('等待外部条件：'))
}
