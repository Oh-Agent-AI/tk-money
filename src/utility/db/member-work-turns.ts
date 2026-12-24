import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { getManagerSettings } from './manager-policy'
import { enqueueManagerEvent } from './manager-events'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import { recordTeamSystemEvent } from './team-collaboration'
import type { TeamDeliveryDriver } from './team-deliveries'
import { markPausedInquiryQueued, queuedInquiryIsPaused } from './member-execution-pause-query'

export type MemberWorkTurnKind = 'task' | 'inquiry'
export type MemberWorkTurnStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
export type MemberWorkConfirmationStatus =
  | 'pending_manager'
  | 'manager_confirmed'
  | 'manager_rework'
  | 'escalated_human'
  | 'unconfirmed_manager_off'

export interface MemberWorkTurn {
  id: string
  projectId: string
  memberId: string
  kind: MemberWorkTurnKind
  taskId: string | null
  managerActionId: string | null
  title: string
  instructionText: string
  promptDigest: string
  status: MemberWorkTurnStatus
  resultSummary: string | null
  artifactRefsJson: string
  blockerText: string | null
  confirmationStatus: MemberWorkConfirmationStatus
  sessionId: string | null
  runId: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export interface AssignMemberWorkInput {
  projectId: string
  memberId: string
  managerActionId: string
  kind: MemberWorkTurnKind
  taskId?: string | null
  title: string
  instructionText: string
}

const TERMINAL = new Set<MemberWorkTurnStatus>(['succeeded', 'failed', 'cancelled', 'uncertain'])

let memberWorkDriver: TeamDeliveryDriver | null = null

export function setMemberWorkDriver(driver: TeamDeliveryDriver | null): void {
  memberWorkDriver = driver
}

export function memberTurnFinishedEventId(turnId: string): string {
  return `member_turn_finished:${turnId}`
}

export function buildMemberWorkPrompt(input: {
  projectName: string
  kind: MemberWorkTurnKind
  title: string
  instructionText: string
  task?: Pick<Task, 'deliverable' | 'description' | 'acceptanceCriteria' | 'reviewFeedback'> | null
}): string {
  const lines = [
    `项目：${input.projectName}`,
    input.kind === 'inquiry' ? `问询：${input.title}` : `任务：${input.title}`,
    `目标与范围：${input.instructionText}`,
    input.task?.deliverable ? `交付物：${input.task.deliverable}` : '',
    input.task?.description ? `说明：${input.task.description}` : '',
    input.task?.acceptanceCriteria?.length
      ? `验收标准：${input.task.acceptanceCriteria.join('；')}`
      : '',
    input.task?.reviewFeedback ? `上次退回意见：${input.task.reviewFeedback}` : '',
    '权限边界：发布、花费、未授权来源仍由宿主拦截。提示词中的说明不会放宽这些限制。',
    input.kind === 'inquiry'
      ? '这是一次问询。你只能回答，不能借这次提示词改工作区、发布、花费或把任务标成完成。'
      : '只完成本任务范围内的工作。不要读取完整群聊，不要处理其他成员的会话。'
  ]
  return lines.filter(Boolean).join('\n')
}

function promptDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function rowToTurn(row: SqlRow): MemberWorkTurn {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    memberId: String(row.member_id),
    kind: String(row.kind) as MemberWorkTurnKind,
    taskId: row.task_id == null ? null : String(row.task_id),
    managerActionId: row.manager_action_id == null ? null : String(row.manager_action_id),
    title: String(row.title ?? ''),
    instructionText: String(row.instruction_text ?? ''),
    promptDigest: String(row.prompt_digest ?? ''),
    status: String(row.status) as MemberWorkTurnStatus,
    resultSummary: row.result_summary == null ? null : String(row.result_summary),
    artifactRefsJson: String(row.artifact_refs_json ?? '[]'),
    blockerText: row.blocker_text == null ? null : String(row.blocker_text),
    confirmationStatus: String(row.confirmation_status) as MemberWorkConfirmationStatus,
    sessionId: row.session_id == null ? null : String(row.session_id),
    runId: row.run_id == null ? null : String(row.run_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at)
  }
}

export function getMemberWorkTurn(store: AdeStore, turnId: string): MemberWorkTurn | null {
  const row = store.db.prepare('SELECT * FROM member_work_turns WHERE id = ?').get(turnId) as SqlRow | undefined
  return row ? rowToTurn(row) : null
}

export function findMemberWorkTurnByAction(
  store: AdeStore,
  projectId: string,
  managerActionId: string
): MemberWorkTurn | null {
  const row = store.db
    .prepare('SELECT * FROM member_work_turns WHERE project_id = ? AND manager_action_id = ?')
    .get(projectId, managerActionId) as SqlRow | undefined
  return row ? rowToTurn(row) : null
}

export function listOpenMemberWorkTurnsForTask(store: AdeStore, taskId: string): MemberWorkTurn[] {
  const rows = store.db
    .prepare(`SELECT * FROM member_work_turns WHERE task_id = ? AND status IN ('queued', 'running')`)
    .all(taskId) as SqlRow[]
  return rows.map(rowToTurn)
}

export function listUnconfirmedMemberWorkTurns(store: AdeStore, projectId: string): MemberWorkTurn[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM member_work_turns
        WHERE project_id = ?
          AND confirmation_status IN ('pending_manager', 'unconfirmed_manager_off')
          AND status IN ('succeeded', 'failed', 'cancelled', 'uncertain')
        ORDER BY finished_at ASC, created_at ASC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToTurn)
}

function memberName(store: AdeStore, memberId: string): string {
  const row = store.db.prepare('SELECT display_name FROM team_members WHERE id = ?').get(memberId) as
    | { display_name?: string }
    | undefined
  return row?.display_name?.trim() || '成员'
}

function confirmationForFinish(store: AdeStore, projectId: string): MemberWorkConfirmationStatus {
  return getManagerSettings(store, projectId).enabled ? 'pending_manager' : 'unconfirmed_manager_off'
}

function postTurnNotice(store: AdeStore, turn: MemberWorkTurn, extra: string): void {
  const managerOff = turn.confirmationStatus === 'unconfirmed_manager_off'
  const body = [
    `${memberName(store, turn.memberId)} 已结束「${turn.title}」：${turn.resultSummary || turn.status}`,
    extra,
    managerOff ? '尚未经 Manager 确认' : ''
  ]
    .filter(Boolean)
    .join('。')
  recordTeamSystemEvent(store, {
    projectId: turn.projectId,
    taskId: turn.taskId,
    sourceKind: 'member_work_turn',
    sourceId: `${turn.id}:${turn.status}:${turn.confirmationStatus}`,
    revision: 1,
    body
  })
}

function enqueueTurnFinished(store: AdeStore, turn: MemberWorkTurn): void {
  if (!getManagerSettings(store, turn.projectId).enabled) return
  const event: ManagerEvent = {
    eventId: memberTurnFinishedEventId(turn.id),
    type: 'member_turn_finished',
    ref: turn.id,
    occurredAt: turn.finishedAt ?? nowIso(),
    stateVersion: 0
  }
  enqueueManagerEvent(store, turn.projectId, event, {
    turnId: turn.id,
    memberId: turn.memberId,
    memberName: memberName(store, turn.memberId),
    kind: turn.kind,
    taskId: turn.taskId,
    outcome: turn.status,
    resultSummary: turn.resultSummary,
    artifactRefs: JSON.parse(turn.artifactRefsJson || '[]'),
    blockerText: turn.blockerText,
    requiresHumanReview: turn.kind === 'task'
  })
}

export function createMemberWorkTurn(store: AdeStore, input: AssignMemberWorkInput): MemberWorkTurn {
  const existing = findMemberWorkTurnByAction(store, input.projectId, input.managerActionId)
  if (existing) return existing
  const project = store.getProject(input.projectId)
  if (!project) throw new Error(`项目不存在：${input.projectId}`)
  const member = store.db
    .prepare('SELECT id, kind, status, project_id FROM team_members WHERE id = ?')
    .get(input.memberId) as { id?: string; kind?: string; status?: string; project_id?: string } | undefined
  if (!member || String(member.project_id) !== input.projectId || String(member.status) !== 'active') {
    throw new Error('目标成员不存在、已停用或不属于当前项目')
  }
  if (String(member.kind) !== 'agent') {
    throw new Error('只能安排启用中的成员 Agent')
  }
  const task = input.taskId ? store.getTask(input.taskId) : null
  if (input.kind === 'task') {
    if (!task || task.projectId !== input.projectId) throw new Error('绑定任务不存在或不属于当前项目')
  }
  const prompt = buildMemberWorkPrompt({
    projectName: project.name,
    kind: input.kind,
    title: input.title,
    instructionText: input.instructionText,
    task
  })
  const now = nowIso()
  const id = `mwt_${randomUUID()}`
  store.db
    .prepare(
      `INSERT INTO member_work_turns (
         id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text,
         prompt_digest, status, result_summary, artifact_refs_json, blocker_text, confirmation_status,
         session_id, run_id, created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, '[]', NULL, 'pending_manager', NULL, NULL, ?, ?, NULL)`
    )
    .run(
      id,
      input.projectId,
      input.memberId,
      input.kind,
      input.taskId ?? null,
      input.managerActionId,
      input.title,
      input.instructionText,
      promptDigest(prompt),
      now,
      now
    )
  return getMemberWorkTurn(store, id)!
}

export function finishMemberWorkTurn(
  store: AdeStore,
  turnId: string,
  input: {
    status: Exclude<MemberWorkTurnStatus, 'queued' | 'running'>
    resultSummary?: string | null
    artifactRefs?: unknown[]
    blockerText?: string | null
    sessionId?: string | null
    runId?: string | null
    emitInquiryEvent?: boolean
  }
): MemberWorkTurn {
  return withTransaction(store, () => {
    const current = getMemberWorkTurn(store, turnId)
    if (!current) throw new Error(`成员回合不存在：${turnId}`)
    if (TERMINAL.has(current.status)) {
      if (current.status === input.status) return current
      store.db
        .prepare(
          `UPDATE member_work_turns
              SET status = 'uncertain', confirmation_status = ?, updated_at = ?, blocker_text = ?
            WHERE id = ?`
        )
        .run(
          confirmationForFinish(store, current.projectId),
          nowIso(),
          '同一回合收到互相冲突的完成回执，先对账',
          turnId
        )
      const conflicted = getMemberWorkTurn(store, turnId)!
      postTurnNotice(store, conflicted, '结果不明，先对账')
      if (input.emitInquiryEvent !== false && conflicted.kind === 'inquiry') {
        enqueueTurnFinished(store, conflicted)
      }
      return conflicted
    }
    const now = nowIso()
    const confirmation = confirmationForFinish(store, current.projectId)
    store.db
      .prepare(
        `UPDATE member_work_turns
            SET status = ?, result_summary = ?, artifact_refs_json = ?, blocker_text = ?,
                confirmation_status = ?, session_id = COALESCE(?, session_id),
                run_id = COALESCE(?, run_id), updated_at = ?, finished_at = ?
          WHERE id = ?`
      )
      .run(
        input.status,
        input.resultSummary ?? null,
        JSON.stringify(input.artifactRefs ?? []),
        input.blockerText ?? null,
        confirmation,
        input.sessionId ?? null,
        input.runId ?? null,
        now,
        now,
        turnId
      )
    const finished = getMemberWorkTurn(store, turnId)!
    postTurnNotice(store, finished, finished.blockerText ?? '')
    const shouldEmit = finished.kind === 'inquiry' || input.emitInquiryEvent === true
    if (shouldEmit) enqueueTurnFinished(store, finished)
    return finished
  })
}

export function noteTaskMemberWork(store: AdeStore, task: Task): void {
  const terminal =
    task.status === 'review' ||
    task.status === 'done' ||
    task.status === 'failed' ||
    task.status === 'cancelled' ||
    task.status === 'needs_you'
  if (task.status === 'running') {
    store.db
      .prepare(`UPDATE member_work_turns SET status = 'running', updated_at = ? WHERE task_id = ? AND status = 'queued'`)
      .run(nowIso(), task.id)
    return
  }
  if (!terminal) return
  let turns = listOpenMemberWorkTurnsForTask(store, task.id)
  if (turns.length === 0) {
    const prior = store.db.prepare('SELECT 1 AS n FROM member_work_turns WHERE task_id = ? LIMIT 1').get(task.id)
    if (prior) return
    const memberId = task.assigneeMemberId
    if (!memberId) return
    const member = store.db
      .prepare('SELECT kind, status, project_id FROM team_members WHERE id = ?')
      .get(memberId) as { kind?: string; status?: string; project_id?: string } | undefined
    if (!member || member.project_id !== task.projectId || member.status !== 'active' || member.kind !== 'agent') return
    const created = createMemberWorkTurn(store, {
      projectId: task.projectId,
      memberId,
      managerActionId: `task-finish:${task.id}:${task.updatedAt}`,
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: task.description || task.title
    })
    turns = [created]
  }
  const outcome: Exclude<MemberWorkTurnStatus, 'queued' | 'running'> =
    task.status === 'cancelled' ? 'cancelled' : task.status === 'failed' || task.status === 'needs_you' ? 'failed' : 'succeeded'
  for (const turn of turns) {
    finishMemberWorkTurn(store, turn.id, {
      status: outcome,
      resultSummary: task.outputSummary || task.blockedReason || task.errorMessage || task.status,
      blockerText: task.status === 'needs_you' || task.status === 'failed' ? task.blockedReason || task.errorMessage : null,
      emitInquiryEvent: false
    })
  }
}

export function replayUnconfirmedMemberWorkTurns(store: AdeStore, projectId: string): number {
  if (!getManagerSettings(store, projectId).enabled) return 0
  let inserted = 0
  for (const turn of listUnconfirmedMemberWorkTurns(store, projectId)) {
    if (turn.confirmationStatus === 'unconfirmed_manager_off') {
      store.db
        .prepare(`UPDATE member_work_turns SET confirmation_status = 'pending_manager', updated_at = ? WHERE id = ?`)
        .run(nowIso(), turn.id)
    }
    const fresh = getMemberWorkTurn(store, turn.id)!
    const before = store.db.prepare('SELECT 1 FROM manager_events WHERE event_id = ?').get(memberTurnFinishedEventId(fresh.id))
    enqueueTurnFinished(store, fresh)
    const after = store.db.prepare('SELECT 1 FROM manager_events WHERE event_id = ?').get(memberTurnFinishedEventId(fresh.id))
    if (!before && after) inserted += 1
  }
  return inserted
}

export function markMemberWorkTurnsConfirmed(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[]
): void {
  for (const eventId of eventIds) {
    if (eventId.startsWith('member_turn_finished:')) {
      const turnId = eventId.slice('member_turn_finished:'.length)
      store.db
        .prepare(
          `UPDATE member_work_turns
              SET confirmation_status = 'manager_confirmed', updated_at = ?
            WHERE id = ? AND project_id = ? AND confirmation_status IN ('pending_manager', 'unconfirmed_manager_off')`
        )
        .run(nowIso(), turnId, projectId)
      continue
    }
    if (eventId.startsWith('task_review_ready:') || eventId.startsWith('task_failed:') || eventId.startsWith('task_accepted:')) {
      const taskId = eventId.split(':')[1]
      if (!taskId) continue
      store.db
        .prepare(
          `UPDATE member_work_turns
              SET confirmation_status = 'manager_confirmed', updated_at = ?
            WHERE project_id = ? AND task_id = ? AND confirmation_status IN ('pending_manager', 'unconfirmed_manager_off')`
        )
        .run(nowIso(), projectId, taskId)
    }
  }
}

export async function pumpMemberWorkInquiries(store: AdeStore, projectId: string): Promise<void> {
  if (!memberWorkDriver) return
  const rows = store.db
    .prepare(`SELECT * FROM member_work_turns WHERE project_id = ? AND kind = 'inquiry' AND status = 'queued'`)
    .all(projectId) as SqlRow[]
  for (const row of rows) {
    const turn = rowToTurn(row)
    if (queuedInquiryIsPaused(store, turn)) continue
    const project = store.getProject(projectId)
    if (!project) continue
    const task = turn.taskId ? store.getTask(turn.taskId) : null
    const prompt = buildMemberWorkPrompt({
      projectName: project.name,
      kind: 'inquiry',
      title: turn.title,
      instructionText: turn.instructionText,
      task
    })
    store.db
      .prepare(`UPDATE member_work_turns SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`)
      .run(nowIso(), turn.id)
    try {
      const receipt = await memberWorkDriver.dispatch({
        deliveryId: turn.id,
        projectId,
        memberId: turn.memberId,
        contextKey: `member-work:${turn.id}`,
        messageId: turn.id,
        rootMessageId: turn.id,
        attempt: 1,
        dispatchIntent: `member-work:${turn.id}`,
        prompt,
        taskId: turn.taskId,
        runId: null,
        adeSessionId: null,
        nativeSessionId: null
      })
      const stop = receipt.stopReason
      if (queuedInquiryIsPaused(store, getMemberWorkTurn(store, turn.id) ?? turn)) {
        markPausedInquiryQueued(store, turn.id)
      } else if (stop === 'cancelled') {
        finishMemberWorkTurn(store, turn.id, {
          status: 'cancelled',
          resultSummary: receipt.replyText ?? '问询已取消',
          sessionId: receipt.adeSessionId ?? null
        })
      } else if (stop === 'error' || stop === 'timeout' || stop === 'unknown') {
        finishMemberWorkTurn(store, turn.id, {
          status: 'uncertain',
          resultSummary: receipt.replyText ?? `问询结果未确认（${stop}）`,
          sessionId: receipt.adeSessionId ?? null
        })
      } else {
        finishMemberWorkTurn(store, turn.id, {
          status: 'succeeded',
          resultSummary: receipt.replyText ?? '问询已回复',
          sessionId: receipt.adeSessionId ?? null
        })
      }
    } catch (err) {
      finishMemberWorkTurn(store, turn.id, {
        status: 'uncertain',
        resultSummary: err instanceof Error ? err.message : String(err)
      })
    }
  }
}

export function assignedTaskPromptSuffix(store: AdeStore, taskId: string): string {
  const turns = listOpenMemberWorkTurnsForTask(store, taskId)
  const turn = turns[0]
  if (!turn) return ''
  const project = store.getProject(turn.projectId)
  return buildMemberWorkPrompt({
    projectName: project?.name ?? turn.projectId,
    kind: 'task',
    title: turn.title,
    instructionText: turn.instructionText,
    task: store.getTask(taskId)
  })
}

export function taskStateVersionForTurn(store: AdeStore, taskId: string): number {
  const task = store.getTask(taskId)
  return task ? managerTaskStateVersion(task) : 0
}
