import { randomUUID } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import { cancelTaskRun, stopTaskRun } from '../executor/task-executor'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import { appendBotMessage } from '../bot/messages'
import { isTaskAuthorizedForManagerDispatch } from './task-execution-authorizations'
import { getManagerSettings } from './manager-policy'
import { getTeamMemberById } from './team-member-lifecycle'
import {
  getMemberWorkTurn,
  listOpenMemberWorkTurnsForTask,
  pumpMemberWorkInquiries,
  type MemberWorkTurn
} from './member-work-turns'
import {
  isMemberExecutionPaused,
  isTaskExecutionPaused,
  listActiveMemberExecutionPauses,
  memberPauseBlockReason,
  queuedInquiryIsPaused,
  type MemberExecutionPauseRow
} from './member-execution-pause-query'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'

export {
  isMemberExecutionPaused,
  isTaskExecutionPaused,
  listActiveMemberExecutionPauses,
  memberPauseBlockReason,
  queuedInquiryIsPaused
}

export type MemberExecutionPauseStatus = MemberExecutionPauseRow['status']
export type MemberExecutionTargetKind = MemberExecutionPauseRow['targetKind']
export type MemberExecutionPause = MemberExecutionPauseRow

export interface MemberExecutionPorts {
  agentSessions?: NativeAgentSessionPort & {
    cancelTurn?: (sessionId: string) => boolean
    hasActiveTurn?: (sessionId: string) => boolean
  }
  startWorkflow?: (projectId: string) => void
  stopTimeoutMs?: number
}

function memberName(store: AdeStore, memberId: string): string {
  return getTeamMemberById(store, memberId)?.displayName?.trim() || '成员'
}

function insertPause(
  store: AdeStore,
  input: Omit<MemberExecutionPause, 'id' | 'createdAt' | 'updatedAt' | 'stopConfirmedAt'> & {
    stopConfirmedAt?: string | null
  }
): MemberExecutionPause {
  const now = nowIso()
  const id = `mep_${randomUUID()}`
  store.db
    .prepare(
      `INSERT INTO member_execution_pauses (
         id, project_id, member_id, target_kind, task_id, turn_id, session_id, run_id,
         action_id, status, stop_confirmed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.memberId,
      input.targetKind,
      input.taskId,
      input.turnId,
      input.sessionId,
      input.runId,
      input.actionId,
      input.status,
      input.stopConfirmedAt ?? null,
      now,
      now
    )
  return listActiveMemberExecutionPauses(store, input.projectId, input.memberId).find((item) => item.id === id)!
}

function updatePause(
  store: AdeStore,
  pauseId: string,
  patch: { status: MemberExecutionPauseStatus; stopConfirmedAt?: string | null }
): void {
  store.db
    .prepare(
      `UPDATE member_execution_pauses
          SET status = ?, stop_confirmed_at = COALESCE(?, stop_confirmed_at), updated_at = ?
        WHERE id = ?`
    )
    .run(patch.status, patch.stopConfirmedAt ?? null, nowIso(), pauseId)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function runStopConfirmed(store: AdeStore, runId: string | null): boolean {
  if (!runId) return true
  const run = store.getAgentRun(runId)
  if (!run) return true
  if (run.status === 'running' || run.status === 'queued') return false
  return !run.stopBlockedReason
}

function sessionTurnStopped(
  ports: MemberExecutionPorts | undefined,
  sessionId: string | null
): boolean {
  if (!sessionId) return true
  if (typeof ports?.agentSessions?.hasActiveTurn === 'function') {
    return !ports.agentSessions.hasActiveTurn(sessionId)
  }
  return true
}

async function waitForStop(
  store: AdeStore,
  pause: MemberExecutionPause,
  ports: MemberExecutionPorts | undefined
): Promise<boolean> {
  const timeoutMs = ports?.stopTimeoutMs ?? 8_000
  const started = Date.now()
  while (Date.now() - started <= timeoutMs) {
    if (runStopConfirmed(store, pause.runId) && sessionTurnStopped(ports, pause.sessionId)) {
      return true
    }
    await sleep(40)
  }
  return runStopConfirmed(store, pause.runId) && sessionTurnStopped(ports, pause.sessionId)
}

function listMemberSessions(store: AdeStore, projectId: string, memberId: string): Array<{ id: string }> {
  return store.db
    .prepare(
      `SELECT id FROM agent_sessions
        WHERE project_id = ? AND member_id = ? AND status != 'closed'`
    )
    .all(projectId, memberId) as Array<{ id: string }>
}

function runningTaskForMember(store: AdeStore, projectId: string, memberId: string, taskId?: string | null): Task | null {
  const tasks = store.listTasks(projectId).filter((task) => {
    if (taskId && task.id !== taskId) return false
    if (task.assigneeMemberId && task.assigneeMemberId !== memberId) return false
    if (!task.assigneeMemberId && taskId == null) return false
    return task.status === 'running'
  })
  return tasks[0] ?? null
}

function openTurnsForMember(store: AdeStore, projectId: string, memberId: string, turnId?: string | null): MemberWorkTurn[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM member_work_turns
        WHERE project_id = ? AND member_id = ? AND status IN ('queued', 'running')
        ORDER BY created_at ASC`
    )
    .all(projectId, memberId) as SqlRow[]
  return rows
    .map((row) => getMemberWorkTurn(store, String(row.id)))
    .filter((turn): turn is MemberWorkTurn => turn != null && (!turnId || turn.id === turnId))
}

function postControlNotice(store: AdeStore, projectId: string, text: string): void {
  appendBotMessage(store, { projectId, kind: 'text', text })
}

function pauseNotice(store: AdeStore, pause: MemberExecutionPause): string {
  const label = pause.targetKind === 'task' ? '任务' : pause.targetKind === 'inquiry' ? '问询' : '会话'
  return `Manager 已暂停「${memberName(store, pause.memberId)}」的${label}。`
}

function rollbackPausingRow(store: AdeStore, pauseId: string): void {
  store.db
    .prepare(`DELETE FROM member_execution_pauses WHERE id = ? AND status = 'pausing'`)
    .run(pauseId)
}

export async function pauseMemberExecution(
  store: AdeStore,
  input: {
    projectId: string
    memberId: string
    taskId?: string | null
    turnId?: string | null
    actionId?: string | null
  },
  ports: MemberExecutionPorts = {}
): Promise<{ pause: MemberExecutionPause; notice: string }> {
  const member = getTeamMemberById(store, input.memberId)
  if (!member || member.projectId !== input.projectId || member.status !== 'active' || member.kind !== 'agent') {
    throw new Error('目标成员不存在、已停用或不属于当前项目')
  }
  if (store.getBotState(input.projectId)?.paused) {
    throw new Error('项目已暂停，成员执行控制保持由 CEO 的项目暂停处理')
  }

  const existingPause = listActiveMemberExecutionPauses(store, input.projectId, input.memberId).find((pause) => {
    if (input.taskId && pause.taskId && pause.taskId !== input.taskId) return false
    if (input.turnId && pause.turnId && pause.turnId !== input.turnId) return false
    return true
  })
  if (existingPause?.status === 'paused') {
    if (input.actionId && existingPause.actionId === input.actionId) {
      return { pause: existingPause, notice: pauseNotice(store, existingPause) }
    }
    throw new Error(`「${member.displayName}」的工作已处于 Manager 暂停`)
  }
  if (existingPause?.status === 'pausing' && input.actionId && existingPause.actionId && existingPause.actionId !== input.actionId) {
    throw new Error(`「${member.displayName}」的工作已处于 Manager 暂停`)
  }

  const runningTask = runningTaskForMember(store, input.projectId, input.memberId, input.taskId)
  const openTurns = openTurnsForMember(store, input.projectId, input.memberId, input.turnId)
  const runningTurn = openTurns.find((turn) => turn.status === 'running') ?? null
  const sessions = listMemberSessions(store, input.projectId, input.memberId)
  const activeSession =
    sessions.find((session) => ports.agentSessions?.hasActiveTurn?.(session.id)) ??
    (runningTurn?.sessionId && ports.agentSessions?.hasActiveTurn?.(runningTurn.sessionId)
      ? { id: runningTurn.sessionId }
      : null)

  if (!runningTask && !runningTurn && !activeSession) {
    throw new Error(`「${member.displayName}」当前没有正在运行的任务、问询或会话`)
  }

  const targetKind: MemberExecutionTargetKind = runningTask ? 'task' : runningTurn ? 'inquiry' : 'session'
  const runningRun = runningTask
    ? store.listAgentRuns(runningTask.id).find((run) => run.status === 'running' || run.status === 'queued') ?? null
    : null

  const pause =
    existingPause ??
    withTransaction(store, () =>
      insertPause(store, {
        projectId: input.projectId,
        memberId: input.memberId,
        targetKind,
        taskId: runningTask?.id ?? runningTurn?.taskId ?? input.taskId ?? null,
        turnId: runningTurn?.id ?? input.turnId ?? null,
        sessionId: activeSession?.id ?? runningTurn?.sessionId ?? null,
        runId: runningRun?.id ?? runningTurn?.runId ?? null,
        actionId: input.actionId ?? null,
        status: 'pausing'
      })
    )

  if (runningRun) {
    if (ports.agentSessions) {
      await stopTaskRun(store, runningRun.id, { agentSessions: ports.agentSessions, timeoutMs: ports.stopTimeoutMs })
    } else {
      cancelTaskRun(store, runningRun.id)
    }
  }
  if (pause.sessionId && typeof ports.agentSessions?.cancelTurn === 'function') {
    ports.agentSessions.cancelTurn(pause.sessionId)
  }

  const confirmed = await waitForStop(store, pause, ports)
  if (!confirmed) {
    rollbackPausingRow(store, pause.id)
    store.recordAudit({
      projectId: input.projectId,
      actor: 'manager',
      action: 'manager.member_pause_unconfirmed',
      eventType: 'manager_action',
      decision: 'blocked',
      reason: '暂停已请求，但停止结果在时限内未确认；已撤回 pausing 记录，成员未被标为已暂停',
      metadataJson: JSON.stringify({
        pauseId: pause.id,
        memberId: input.memberId,
        actionId: input.actionId ?? null,
        taskId: pause.taskId,
        turnId: pause.turnId,
        runId: pause.runId
      })
    })
    throw new Error('已请求暂停，但停止结果尚未确认；本次暂停已撤回，成员未被标为已暂停')
  }

  if (pause.turnId) {
    const turn = getMemberWorkTurn(store, pause.turnId)
    if (turn && (turn.status === 'running' || turn.status === 'queued')) {
      store.db
        .prepare(`UPDATE member_work_turns SET status = 'queued', updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`)
        .run(nowIso(), turn.id)
    }
  }

  updatePause(store, pause.id, { status: 'paused', stopConfirmedAt: nowIso() })
  const paused = listActiveMemberExecutionPauses(store, input.projectId, input.memberId).find((item) => item.id === pause.id)!
  const notice = pauseNotice(store, paused)
  postControlNotice(store, input.projectId, notice)
  return { pause: paused, notice }
}

async function assertDispatchableTask(store: AdeStore, projectId: string, task: Task): Promise<void> {
  const { automaticRunAllowed, dependencySatisfied } = await import('../bot/task-selection')
  if (!getManagerSettings(store, projectId).policy.autoDispatchApprovedTasks) {
    throw new Error('未授权自动派发已批准任务（autoDispatchApprovedTasks 关闭）')
  }
  if (task.status !== 'todo') {
    throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 todo 任务可以启动`)
  }
  if (!isTaskAuthorizedForManagerDispatch(store, projectId, task)) {
    throw new Error(`任务「${task.title}」不在任何已确认计划中，且没有有效执行授权，不能自动派发`)
  }
  if (!dependencySatisfied(store, task)) {
    throw new Error(`任务「${task.title}」的上游任务尚未完成，不能提前派发`)
  }
  if (!automaticRunAllowed(store, task)) {
    throw new Error(`任务「${task.title}」当前不满足自动执行条件`)
  }
}

export async function startMemberExecution(
  store: AdeStore,
  input: { projectId: string; memberId: string; taskId?: string | null; turnId?: string | null },
  ports: MemberExecutionPorts = {}
): Promise<{ notice: string; wakeWorkflow: boolean }> {
  const member = getTeamMemberById(store, input.memberId)
  if (!member || member.projectId !== input.projectId || member.status !== 'active' || member.kind !== 'agent') {
    throw new Error('目标成员不存在、已停用或不属于当前项目')
  }
  if (store.getBotState(input.projectId)?.paused) {
    throw new Error('项目已暂停，不能启动成员工作')
  }
  if (isMemberExecutionPaused(store, input.projectId, input.memberId)) {
    throw new Error(`「${member.displayName}」的工作仍处于 Manager 暂停，请先继续`)
  }

  const turn = input.turnId
    ? getMemberWorkTurn(store, input.turnId)
    : openTurnsForMember(store, input.projectId, input.memberId)[0] ?? null
  if (
    turn &&
    turn.projectId === input.projectId &&
    turn.memberId === input.memberId &&
    turn.status === 'queued' &&
    (!input.taskId || turn.taskId === input.taskId)
  ) {
    if (turn.kind === 'inquiry' && !input.taskId) {
      await pumpMemberWorkInquiries(store, input.projectId)
      const notice = `Manager 已启动「${member.displayName}」的问询「${turn.title}」。`
      postControlNotice(store, input.projectId, notice)
      return { notice, wakeWorkflow: false }
    }
    if (turn.taskId) {
      const task = store.getTask(turn.taskId)
      if (!task || task.projectId !== input.projectId) throw new Error('绑定任务不存在或不属于当前项目')
      await assertDispatchableTask(store, input.projectId, task)
      ports.startWorkflow?.(input.projectId)
      const notice = `Manager 已启动「${member.displayName}」的任务「${task.title}」。`
      postControlNotice(store, input.projectId, notice)
      return { notice, wakeWorkflow: true }
    }
  }

  const taskId = input.taskId ?? turn?.taskId ?? null
  const pendingTask =
    (taskId ? store.getTask(taskId) : null) ??
    store.listTasks(input.projectId).find((task) => task.assigneeMemberId === input.memberId && task.status === 'todo') ??
    null
  if (!pendingTask || pendingTask.projectId !== input.projectId) {
    throw new Error(`「${member.displayName}」没有已安排且可启动的待办工作`)
  }
  if (pendingTask.assigneeMemberId && pendingTask.assigneeMemberId !== input.memberId) {
    throw new Error('该任务未安排给指定成员')
  }
  await assertDispatchableTask(store, input.projectId, pendingTask)
  ports.startWorkflow?.(input.projectId)
  const notice = `Manager 已启动「${member.displayName}」的任务「${pendingTask.title}」。`
  postControlNotice(store, input.projectId, notice)
  return { notice, wakeWorkflow: true }
}

export async function continueMemberExecution(
  store: AdeStore,
  input: { projectId: string; memberId: string; taskId?: string | null; turnId?: string | null },
  ports: MemberExecutionPorts = {}
): Promise<{ notice: string; wakeWorkflow: boolean }> {
  const member = getTeamMemberById(store, input.memberId)
  if (!member || member.projectId !== input.projectId || member.status !== 'active' || member.kind !== 'agent') {
    throw new Error('目标成员不存在、已停用或不属于当前项目')
  }
  if (store.getBotState(input.projectId)?.paused) {
    throw new Error('项目已暂停，继续成员工作前需由 CEO 恢复项目')
  }
  const pauses = listActiveMemberExecutionPauses(store, input.projectId, input.memberId).filter((pause) => {
    if (input.taskId && pause.taskId && pause.taskId !== input.taskId) return false
    if (input.turnId && pause.turnId && pause.turnId !== input.turnId) return false
    return true
  })
  if (pauses.length === 0) {
    throw new Error(`「${member.displayName}」没有由 Manager 暂停、可继续的工作`)
  }
  for (const pause of pauses) {
    if (pause.status !== 'paused' || !pause.stopConfirmedAt) {
      throw new Error('停止结果尚未确认，不能继续这项工作')
    }
    if (!runStopConfirmed(store, pause.runId) || !sessionTurnStopped(ports, pause.sessionId)) {
      throw new Error('停止结果尚未确认，不能继续这项工作')
    }
  }

  let wakeWorkflow = false
  const inquiryTurnIds: string[] = []
  for (const pause of pauses) {
    if (pause.turnId) {
      const turn = getMemberWorkTurn(store, pause.turnId)
      if (turn?.kind === 'inquiry' && turn.status === 'queued') {
        inquiryTurnIds.push(turn.id)
      }
      if (turn?.kind === 'task' && turn.taskId) {
        const task = store.getTask(turn.taskId)
        if (task) {
          await assertDispatchableTask(store, input.projectId, task)
          wakeWorkflow = true
        }
      }
    } else if (pause.taskId) {
      const task = store.getTask(pause.taskId)
      if (task) {
        await assertDispatchableTask(store, input.projectId, task)
        wakeWorkflow = true
      }
    }
  }

  withTransaction(store, () => {
    for (const pause of pauses) {
      updatePause(store, pause.id, { status: 'continued' })
    }
  })

  if (inquiryTurnIds.length > 0) {
    await pumpMemberWorkInquiries(store, input.projectId)
  }
  if (wakeWorkflow) ports.startWorkflow?.(input.projectId)
  const notice = `Manager 已继续「${member.displayName}」先前暂停的工作。`
  postControlNotice(store, input.projectId, notice)
  return { notice, wakeWorkflow }
}

export function listOpenTurnsForTaskPause(store: AdeStore, taskId: string): MemberWorkTurn[] {
  return listOpenMemberWorkTurnsForTask(store, taskId)
}
