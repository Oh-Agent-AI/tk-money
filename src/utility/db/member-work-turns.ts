import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import {
  parseWorkBrief,
  WORK_BRIEF_OUTCOME_LABELS,
  type SanitizedWorkBriefSelfReport,
  type WorkBrief,
  type WorkBriefOutcome
} from '../../shared/work-brief'
import type { ManagerEvent } from '../../shared/manager-contracts'
import {
  classifyEngineFailure,
  detectEngineFailureInReply,
  readAttachedEngineFailure,
  toEngineFailureSummary,
  type EngineFailureSummary
} from '../../shared/engine-failure'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { getManagerSettings } from './manager-policy'
import { enqueueManagerEvent } from './manager-events'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import { syncContextIndexForBriefRow } from '../search/context-index'
import { isTeamWorkMemoryEnabled } from './team-contexts'
import { isRowAllowedInProjectAudience, authorInfo, listTaskCommentRowsForMember, recordMemberReplyMessage, recordTeamSystemEvent } from './team-collaboration'
import { findManagerActionRecord } from './manager-state'
import { getCostAuthorization } from './cost-authorization'
import { authorizeTeamDeliveryCall, recordTeamDeliveryCallResult, type ManagerCallSpend } from '../bot/manager-cost-gate'
import { inquiryRuntimeAllowed } from '../members/inquiry-runtime'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { TeamDeliveryDispatchError } from './team-delivery-error'
import type { TeamDeliveryDriver } from './team-deliveries'
import { markPausedInquiryQueued, queuedInquiryIsPaused } from './member-execution-pause-query'
import { syncObligationsForTurn } from './manager-obligations'
import { buildMinimalWorkBrief, buildWorkBrief, existingSelfReportOf, listBriefRowsForTask } from './work-brief'
import { requiresHumanArtifactReview } from './task-lifecycle'
import { consumeQueuedMemberNotes, renderQueuedMemberNotes } from './member-collab'
import { collectLearningCandidates } from '../memory/organization-learning'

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
  /** 收口时落下的结构化工作简报（JSON）；未收口或迁移前的旧回合为 null */
  briefJson: string | null
  /** V1.5 §5.6：来源 CEO 消息 id（委派触发时）；旧回合为 null */
  sourceMessageId: string | null
  /** V1.5 §5.4：委派的预期结果（进入成员提示词）；旧回合为 null */
  expectedResult: string | null
  /** V1.5 §5.4：收口后是否由宿主把成员回复写回群聊（旧回合缺省 0 / false） */
  replyToConversation: boolean
  /** V1.5 §5.6：关联的 CEO 请求义务 id；旧回合为 null */
  obligationId: string | null
  /** V1.5 §5.4：委派消息 id（成员回复 / 失败消息的 reply_to_id）；旧回合为 null */
  delegationMessageId: string | null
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
  sourceMessageId?: string | null
  expectedResult?: string | null
  replyToConversation?: boolean
  obligationId?: string | null
  delegationMessageId?: string | null
}

const TERMINAL = new Set<MemberWorkTurnStatus>(['succeeded', 'failed', 'cancelled', 'uncertain'])

let memberWorkDriver: TeamDeliveryDriver | null = null

export function setMemberWorkDriver(driver: TeamDeliveryDriver | null): void {
  memberWorkDriver = driver
}

type MemberTurnFinishedWake = (projectId: string) => void
let memberTurnFinishedWake: MemberTurnFinishedWake | null = null
const memberTurnWakeTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 成员问询回合终态后的宿主唤醒回调（生产接 bot.processManagerEvents）；传 null 注销并清理未触发定时器。 */
export function setMemberTurnFinishedWake(wake: MemberTurnFinishedWake | null): void {
  memberTurnFinishedWake = wake
  if (wake === null) {
    for (const timer of memberTurnWakeTimers.values()) clearTimeout(timer)
    memberTurnWakeTimers.clear()
  }
}

function scheduleMemberTurnFinishedWake(projectId: string): void {
  if (!memberTurnFinishedWake || memberTurnWakeTimers.has(projectId)) return
  const timer = setTimeout(() => {
    memberTurnWakeTimers.delete(projectId)
    try {
      memberTurnFinishedWake?.(projectId)
    } catch {
      // 唤醒失败不改变已提交的回合终态，周期兜底轮询仍会处理
    }
  }, 100)
  timer.unref?.()
  memberTurnWakeTimers.set(projectId, timer)
}

export function memberTurnFinishedEventId(turnId: string): string {
  return `member_turn_finished:${turnId}`
}

export function buildMemberWorkPrompt(input: {
  projectName: string
  kind: MemberWorkTurnKind
  title: string
  instructionText: string
  expectedResult?: string | null
  task?: Pick<Task, 'deliverable' | 'description' | 'acceptanceCriteria' | 'reviewFeedback'> | null
}): string {
  const lines = [
    `项目：${input.projectName}`,
    input.kind === 'inquiry' ? `问询：${input.title}` : `任务：${input.title}`,
    `目标与范围：${input.instructionText}`,
    input.expectedResult ? `预期结果：${input.expectedResult}` : '',
    input.task?.deliverable ? `交付物：${input.task.deliverable}` : '',
    input.task?.description ? `说明：${input.task.description}` : '',
    input.task?.acceptanceCriteria?.length
      ? `验收标准：${input.task.acceptanceCriteria.join('；')}`
      : '',
    input.task?.reviewFeedback ? `上次退回意见：${input.task.reviewFeedback}` : '',
    '权限边界：发布、花费、未授权来源仍由宿主拦截。提示词中的说明不会放宽这些限制。',
    input.kind === 'inquiry'
      ? '这是一次问询。你只能回答，不能借这次提示词改工作区、发布、花费或把任务标成完成。直接基于当前已知信息作答，不要调用 shell/命令行或写文件，也不要调用其他工具，把完整答案直接作为回复正文返回。'
      : '只完成本任务范围内的工作。不要读取完整群聊，不要处理其他成员的会话。',
    input.kind === 'inquiry'
      ? ''
      : '需要管家决定时调用 ade_work_ask；进度用 ade_work_report_progress 被动上报，不要指望进度会唤醒管家。完工时 outcome 只能是 failed、succeeded 或 waiting_external；等待外部条件时必须写 pending.waitingOn，可选 checkAfter 与 resumeTrigger。结果不理想走验收，不要把差结果报成执行失败。'
  ]
  return lines.filter(Boolean).join('\n')
}

function withQueuedMemberNotes(store: AdeStore, projectId: string, memberId: string, prompt: string): string {
  const notes = consumeQueuedMemberNotes(store, projectId, memberId)
  const rendered = renderQueuedMemberNotes(notes)
  return rendered ? `${prompt}\n${rendered}` : prompt
}

function promptDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function briefOutcomeForTurn(
  store: AdeStore,
  turn: MemberWorkTurn,
  status: Exclude<MemberWorkTurnStatus, 'queued' | 'running'>
): WorkBriefOutcome {
  const row = store.db
    .prepare('SELECT completion_outcome FROM member_work_turns WHERE id = ?')
    .get(turn.id) as { completion_outcome?: string | null } | undefined
  if (row?.completion_outcome === 'waiting_external') return 'waiting_external'
  if (row?.completion_outcome === 'failed') return 'failed'
  if (row?.completion_outcome === 'succeeded') return 'succeeded'
  return status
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
    briefJson: row.brief_json == null ? null : String(row.brief_json),
    sourceMessageId: row.source_message_id == null ? null : String(row.source_message_id),
    expectedResult: row.expected_result == null ? null : String(row.expected_result),
    replyToConversation: Number(row.reply_to_conversation ?? 0) === 1,
    obligationId: row.obligation_id == null ? null : String(row.obligation_id),
    delegationMessageId: row.delegation_message_id == null ? null : String(row.delegation_message_id),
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

/** 某项目某成员的全部未结束回合（任务与问询一起）。停用收口用：成员停用后不会再回来收尾。 */
export function listOpenMemberWorkTurnsForMember(store: AdeStore, projectId: string, memberId: string): MemberWorkTurn[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM member_work_turns
        WHERE project_id = ? AND member_id = ? AND status IN ('queued', 'running')
        ORDER BY created_at ASC`
    )
    .all(projectId, memberId) as SqlRow[]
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

/**
 * 收口后的群聊可见结果（V1.5 规格 §5.4 末段 / §5.5）：
 * - reply_to_conversation = 1 且成功：写成员回复（author_kind=agent + memberId），不再发通用系统提示；
 * - reply_to_conversation = 1 且失败 / 取消 / 结果不明：不发冒充成员的回复，发宿主系统消息 delegation_failed；
 * - reply_to_conversation = 0：保持既有 postTurnNotice 系统消息，不写成员回复。
 * 两类写入都按 source_kind + source_id + revision 幂等。
 */
function postConversationOutcome(store: AdeStore, turn: MemberWorkTurn, extra = ''): void {
  if (!turn.replyToConversation) {
    postTurnNotice(store, turn, extra)
    return
  }
  if (turn.status === 'succeeded') {
    const summary = (turn.resultSummary ?? '').trim() || turn.status
    const task = turn.taskId ? store.getTask(turn.taskId) : null
    const lines = [summary]
    if (turn.kind === 'task' && task) {
      lines.push(`任务：${task.title}`)
    }
    const extraText = extra.trim()
    if (extraText) lines.push(extraText)
    recordMemberReplyMessage(store, {
      projectId: turn.projectId,
      memberId: turn.memberId,
      sourceId: `member_work_turn:${turn.id}:reply`,
      replyToId: turn.delegationMessageId,
      taskId: turn.taskId,
      body: lines.join('\n'),
      mode: 'discuss'
    })
    return
  }
  const reasonText =
    [turn.blockerText?.trim(), extra.trim()].filter(Boolean).join('；') ||
    (turn.resultSummary ?? '').trim() ||
    turn.status
  recordTeamSystemEvent(store, {
    projectId: turn.projectId,
    taskId: turn.taskId,
    sourceKind: 'delegation_failed',
    sourceId: `member_work_turn:${turn.id}:failed`,
    revision: 1,
    body: `「${memberName(store, turn.memberId)}」的委派「${turn.title}」未完成（${turn.status}）：${reasonText}`,
    replyToId: turn.delegationMessageId
  })
}

/**
 * 成员回合收口时推进关联义务（V1.5 §5.6）：问询回合 succeeded 且无其它未结束关联 → satisfied；
 * 失败 / 取消 / 结果不明且无其它未结束关联 → needs_followup；任务型回合成功由任务状态同步判定。
 */
function advanceObligationOnTurnClosure(store: AdeStore, turn: MemberWorkTurn): void {
  if (!turn.obligationId) return
  syncObligationsForTurn(store, turn)
}

function memberTurnRuntimeId(store: AdeStore, memberId: string): string | null {
  const row = store.db
    .prepare('SELECT runtime_binding_ref FROM team_members WHERE id = ?')
    .get(memberId) as { runtime_binding_ref?: string | null } | undefined
  return row?.runtime_binding_ref ?? null
}

/**
 * 成员回合失败的结构化分类摘要（P2）：不改动 turn.status。
 * uncertain 保持「结果未确认」语义：分类不出具体原因时归 result_unknown（retryable=false），
 * 只有停止确认后才可能收口为其它状态；这里绝不把 uncertain 改成 failed。
 */
function memberTurnFailureSummary(
  store: AdeStore,
  turn: MemberWorkTurn,
  override?: EngineFailureSummary | null
): EngineFailureSummary | null {
  if (turn.status === 'succeeded') return override ?? null
  if (override) return override
  const runtime = memberTurnRuntimeId(store, turn.memberId)
  const text = [turn.blockerText, turn.resultSummary].filter(Boolean).join('：') || turn.status
  const classified = classifyEngineFailure({ message: text, runtime, source: 'member_work_turn' })
  if (
    turn.status === 'uncertain' &&
    (classified.kind === 'unknown' || classified.kind === 'agent_execution_failed' || classified.kind === 'cancelled')
  ) {
    return toEngineFailureSummary({
      ...classified,
      kind: 'result_unknown',
      retryable: false,
      message: text
    })
  }
  if (turn.status === 'cancelled' && classified.kind === 'unknown') {
    return toEngineFailureSummary({ ...classified, kind: 'cancelled', retryable: false, message: text })
  }
  return toEngineFailureSummary(classified)
}

function enqueueTurnFinished(
  store: AdeStore,
  turn: MemberWorkTurn,
  failureOverride?: EngineFailureSummary | null
): void {
  if (!getManagerSettings(store, turn.projectId).enabled) return
  const event: ManagerEvent = {
    eventId: memberTurnFinishedEventId(turn.id),
    type: 'member_turn_finished',
    ref: turn.id,
    occurredAt: turn.finishedAt ?? nowIso(),
    stateVersion: 0
  }
  const failure = memberTurnFailureSummary(store, turn, failureOverride)
  const memberRuntime = resolveMemberRuntimeForMember(store, { projectId: turn.projectId, memberId: turn.memberId })
  const boundTask = turn.taskId ? store.getTask(turn.taskId) : null
  const requiresHumanReview = turn.kind === 'task' && boundTask !== null
    ? boundTask.taskType === 'publish' || requiresHumanArtifactReview(store, boundTask)
    : false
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
    requiresHumanReview,
    runtimeId: memberRuntime.runtimeId,
    memberModelOverride: memberRuntime.modelOverride,
    failure,
    failureKind: failure?.kind ?? null,
    // V1.5 §5.7：失败再入时把原请求与预期结果带到事件里（来自回合列，可能为 null）
    obligationId: turn.obligationId,
    sourceMessageId: turn.sourceMessageId,
    expectedResult: turn.expectedResult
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
    expectedResult: input.expectedResult ?? null,
    task
  })
  const now = nowIso()
  const id = `mwt_${randomUUID()}`
  store.db
    .prepare(
      `INSERT INTO member_work_turns (
         id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text,
         prompt_digest, status, result_summary, artifact_refs_json, blocker_text, confirmation_status,
         session_id, run_id, source_message_id, expected_result, reply_to_conversation,
         obligation_id, delegation_message_id, created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, '[]', NULL, 'pending_manager', NULL, NULL,
         ?, ?, ?, ?, ?, ?, ?, NULL)`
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
      input.sourceMessageId ?? null,
      input.expectedResult ?? null,
      input.replyToConversation === true ? 1 : 0,
      input.obligationId ?? null,
      input.delegationMessageId ?? null,
      now,
      now
    )
  return getMemberWorkTurn(store, id)!
}

/** 委派消息与回合互指：消息已写完（source_id 用回合 id）后回填回合上的委派消息 id。 */
export function setMemberWorkTurnDelegationMessage(
  store: AdeStore,
  turnId: string,
  delegationMessageId: string
): void {
  store.db
    .prepare('UPDATE member_work_turns SET delegation_message_id = ?, updated_at = ? WHERE id = ?')
    .run(delegationMessageId, nowIso(), turnId)
}

/**
 * 收口时生成简报并写入 brief_json（规格 §2.3）。唯一收口函数的每个收口路径都经这里留简报。
 * 兜底：生成简报出任何错都不能让收口失败——写一条只有 outcome 和「简报生成失败」的最小简报，
 * 并记审计 work_brief.build_failed（带回合 id 与错误信息）。
 */
function writeBriefJson(
  store: AdeStore,
  turn: MemberWorkTurn,
  input: {
    status: Exclude<MemberWorkTurnStatus, 'queued' | 'running'>
    finishedAt: string | null
    selfReport?: SanitizedWorkBriefSelfReport | null
    selfReportNotApplicable?: boolean
    hostNote?: string | null
    managerNote?: string | null
  }
): void {
  let briefJson: string
  try {
    const brief = buildWorkBrief(store, {
      turnId: turn.id,
      taskId: turn.taskId,
      projectId: turn.projectId,
      memberId: turn.memberId,
      outcome: briefOutcomeForTurn(store, turn, input.status),
      startedAt: turn.createdAt,
      finishedAt: input.finishedAt,
      closure: {
        status: briefOutcomeForTurn(store, turn, input.status),
        ...(input.selfReport !== undefined ? { selfReport: input.selfReport } : {}),
        ...(input.selfReportNotApplicable ? { selfReportNotApplicable: true } : {}),
        hostNote: input.hostNote ?? null,
        managerNote: input.managerNote ?? null
      }
    })
    briefJson = JSON.stringify(brief)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    try {
      store.recordAudit({
        projectId: turn.projectId,
        taskId: turn.taskId,
        actor: 'host',
        action: 'work_brief.build_failed',
        eventType: 'work_brief',
        decision: 'allowed',
        reason: `成员回合 ${turn.id} 的工作简报生成失败，已落最小简报，收口不受影响：${detail}`,
        metadataJson: JSON.stringify({ turnId: turn.id, error: detail })
      })
    } catch {
      // 审计也失败时不再抛：收口不能被简报拖垮
    }
    briefJson = JSON.stringify(
      buildMinimalWorkBrief({
        turnId: turn.id,
        taskId: turn.taskId,
        projectId: turn.projectId,
        memberId: turn.memberId,
        outcome: briefOutcomeForTurn(store, turn, input.status),
        finishedAt: input.finishedAt
      })
    )
  }
  store.db.prepare('UPDATE member_work_turns SET brief_json = ? WHERE id = ?').run(briefJson, turn.id)
  // 简报与检索索引同事务写入（规格 §6.8）：唯一收口函数的事务里补索引行
  syncContextIndexForBriefRow(store, {
    id: turn.id,
    project_id: turn.projectId,
    brief_json: briefJson,
    task_id: turn.taskId,
    member_id: turn.memberId,
    created_at: turn.createdAt,
    updated_at: turn.updatedAt,
    finished_at: input.finishedAt
  })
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
    /** 本轮成员自述（清洗后）；不传按 missing 处理。改派/冲突收口沿用旧回合已有的自述。 */
    selfReport?: SanitizedWorkBriefSelfReport | null
    /** 问询回合不采集自述（规格 §2.2） */
    selfReportNotApplicable?: boolean
    /** 宿主说明（被挡下、改派、停用等） */
    hostNote?: string | null
    /** 管家附言（改派时的 handoffNote） */
    managerNote?: string | null
    /** P2：已挂接失败分类摘要时优先随事件带出（不改回合 status） */
    failure?: EngineFailureSummary | null
  }
): MemberWorkTurn {
  let notifyWake = false
  const result = withTransaction(store, () => {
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
      writeBriefJson(store, conflicted, {
        status: 'uncertain',
        finishedAt: conflicted.finishedAt,
        selfReport: input.selfReport ?? existingSelfReportOf(conflicted.briefJson),
        hostNote: input.hostNote ?? '同一回合收到互相冲突的完成回执，先对账',
        managerNote: input.managerNote ?? null,
        ...(conflicted.kind === 'inquiry' ? { selfReportNotApplicable: true } : {})
      })
      const withBrief = getMemberWorkTurn(store, turnId)!
      postConversationOutcome(store, withBrief, '结果不明，先对账')
      advanceObligationOnTurnClosure(store, withBrief)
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
    // 没有新填的自述时沿用旧回合已有的（如冲突二次收口）；正常收口旧回合是打开状态，通常为 null。
    const selfReport = input.selfReport !== undefined ? input.selfReport : existingSelfReportOf(current.briefJson)
    writeBriefJson(store, finished, {
      status: input.status,
      finishedAt: now,
      selfReport,
      ...(input.selfReportNotApplicable ? { selfReportNotApplicable: true } : {}),
      hostNote: input.hostNote ?? null,
      managerNote: input.managerNote ?? null
    })
    postConversationOutcome(store, finished, finished.blockerText ?? '')
    advanceObligationOnTurnClosure(store, finished)
    const shouldEmit = finished.kind === 'inquiry' || input.emitInquiryEvent === true
    if (shouldEmit) {
      enqueueTurnFinished(store, finished, input.failure)
      notifyWake = true
    }
    return finished
  })
  if (result.status === 'failed' && result.taskId) {
    try {
      collectLearningCandidates(
        store,
        {
          projectId: result.projectId,
          taskId: result.taskId,
          turnId: result.id
        },
        {
          triggerSource: 'task_failed'
        }
      )
    } catch {
      // 组织学习候选采集失败不影响成员回合收口
    }
  }
  if (notifyWake) scheduleMemberTurnFinishedWake(result.projectId)
  return result
}

export function noteTaskMemberWork(store: AdeStore, task: Task, memberBrief?: SanitizedWorkBriefSelfReport | null): void {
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
  let backfilled = false
  if (turns.length === 0) {
    const prior = store.db.prepare('SELECT 1 FROM member_work_turns WHERE task_id = ? LIMIT 1').get(task.id)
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
    backfilled = true
  }
  const outcome: Exclude<MemberWorkTurnStatus, 'queued' | 'running'> =
    task.status === 'cancelled' ? 'cancelled' : task.status === 'failed' || task.status === 'needs_you' ? 'failed' : 'succeeded'
  const now = nowIso()
  for (const turn of turns) {
    // 任务还没开始跑就被挡下（回合窗口内没有运行）→ 宿主说明写被挡下的原因；跑过的失败路径按规格 hostNote 留空，原因走 stopReason。
    let hostNote: string | null = null
    if (!backfilled && (outcome === 'failed' || outcome === 'cancelled')) {
      const sawRun = store.db
        .prepare(
          'SELECT 1 FROM agent_runs WHERE task_id = ? AND started_at >= ? AND started_at <= ? LIMIT 1'
        )
        .get(task.id, turn.createdAt, now)
      if (!sawRun) hostNote = task.blockedReason || task.errorMessage || null
    } else if (backfilled) {
      hostNote = task.blockedReason || task.errorMessage || null
    }
    finishMemberWorkTurn(store, turn.id, {
      status: outcome,
      resultSummary: task.outputSummary || task.blockedReason || task.errorMessage || task.status,
      blockerText: task.status === 'needs_you' || task.status === 'failed' ? task.blockedReason || task.errorMessage : null,
      emitInquiryEvent: false,
      // 补建的回合也带自述：交付真实发生过，简报跟着输出摘要走（同生同灭）
      selfReport: memberBrief,
      hostNote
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

// 只有公开、无任务的问询可共享成员工作线程。并发和临时引擎仍使用独立上下文。
function canShareInquiryContext(store: AdeStore, turn: MemberWorkTurn): boolean {
  if (turn.taskId || !turn.replyToConversation || !turn.sourceMessageId || !turn.delegationMessageId ||
      !isTeamWorkMemoryEnabled(store, turn.projectId)) return false
  const rows = store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND id IN (?, ?) AND audience = 'team' AND task_id IS NULL
  `).all(turn.projectId, turn.sourceMessageId, turn.delegationMessageId)
  return rows.length === 2 && rows.every((row) => isRowAllowedInProjectAudience(store, row))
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
    const prompt = withQueuedMemberNotes(store, projectId, turn.memberId, buildMemberWorkPrompt({
      projectName: project.name,
      kind: 'inquiry',
      title: turn.title,
      instructionText: turn.instructionText,
      expectedResult: turn.expectedResult,
      task
    }))
    const claimed = store.db
      .prepare(`UPDATE member_work_turns SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`)
      .run(nowIso(), turn.id)
    if (!claimed.changes) continue
    let spend: ManagerCallSpend | undefined
    try {
      const action = turn.managerActionId
        ? findManagerActionRecord(store, projectId, turn.managerActionId)?.envelope.action : null
      const temporaryRuntimeId = action?.kind === 'delegate_member_work' ? action.payload.temporaryRuntimeId : undefined
      if (temporaryRuntimeId) {
        if (!inquiryRuntimeAllowed(store, projectId, temporaryRuntimeId)) throw new TeamDeliveryDispatchError('before_send', '临时问询授权或引擎状态已变化')
        const auth = authorizeTeamDeliveryCall(store, {
          projectId, deliveryId: turn.id, attempt: 1, memberId: turn.memberId, runtimeId: temporaryRuntimeId
        })
        if (!auth.ok) throw new TeamDeliveryDispatchError('before_send', auth.reason)
        spend = auth.spend
      }
      const shared = !temporaryRuntimeId && canShareInquiryContext(store, turn) &&
        !store.db.prepare(`SELECT 1 FROM member_work_turns WHERE project_id = ? AND member_id = ?
          AND id != ? AND status = 'running' LIMIT 1`).get(projectId, turn.memberId, turn.id)
      const contextKey = shared ? 'member-work:team' : `member-work:${turn.id}`
      const receipt = await memberWorkDriver.dispatch({
        ...(shared ? {
          recheckGate: () => canShareInquiryContext(store, turn)
            ? null : { outcome: 'block' as const, reasonCode: 'INQUIRY_CONTEXT_CHANGED' }
        } : {}),
        ...(temporaryRuntimeId ? {
          temporaryRuntimeId,
          recheckGate: () => inquiryRuntimeAllowed(store, projectId, temporaryRuntimeId) &&
            getCostAuthorization(store, projectId).authorizationId === spend?.authorizationId
            ? null : { outcome: 'block' as const, reasonCode: 'INQUIRY_AUTH_CHANGED' }
        } : {}),
        deliveryId: turn.id,
        projectId,
        memberId: turn.memberId,
        contextKey,
        onSessionReady(sessionId) {
          const bound = store.db.prepare(`
            UPDATE member_work_turns SET session_id = ?, updated_at = ?
             WHERE id = ? AND project_id = ? AND member_id = ? AND status = 'running'
               AND EXISTS (SELECT 1 FROM agent_sessions WHERE id = ? AND project_id = ?
                 AND member_id = ? AND context_key = ?)
          `).run(sessionId, nowIso(), turn.id, projectId, turn.memberId,
            sessionId, projectId, turn.memberId, contextKey)
          if (!bound.changes) throw new TeamDeliveryDispatchError('before_send', '委派已结束或工作会话归属发生变化')
        },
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
      if (spend) {
        recordTeamDeliveryCallResult(store, spend, { outcome: 'returned' })
        spend = undefined
      }
      const stop = receipt.stopReason
      if (queuedInquiryIsPaused(store, getMemberWorkTurn(store, turn.id) ?? turn)) {
        markPausedInquiryQueued(store, turn.id)
      } else if (stop === 'cancelled') {
        finishMemberWorkTurn(store, turn.id, {
          status: 'cancelled',
          resultSummary: receipt.replyText ?? '问询已取消',
          sessionId: receipt.adeSessionId ?? null,
          selfReportNotApplicable: true
        })
      } else if (stop === 'error') {
        // 驱动明确回报 error 是已确认的回合失败（区别于 timeout/unknown 的停止未确认），按 failed 收尾
        finishMemberWorkTurn(store, turn.id, {
          status: 'failed',
          resultSummary: receipt.replyText?.trim() || '问询失败：引擎回合返回 error',
          sessionId: receipt.adeSessionId ?? null,
          selfReportNotApplicable: true
        })
      } else if (stop === 'timeout' || stop === 'unknown' || !receipt.replyText?.trim()) {
        finishMemberWorkTurn(store, turn.id, {
          status: 'uncertain',
          resultSummary: receipt.replyText?.trim() || `问询结果未确认（${stop ?? '空回复'}）`,
          sessionId: receipt.adeSessionId ?? null,
          selfReportNotApplicable: true
        })
      } else {
        const replyRuntime = receipt.adeSessionId ? store.getAgentSession(receipt.adeSessionId)?.runtimeId ?? null : null
        const warningFailure = detectEngineFailureInReply(replyRuntime, receipt.replyText)
        if (warningFailure) {
          const warningText = receipt.replyText?.trim() ?? '引擎返回错误提示'
          finishMemberWorkTurn(store, turn.id, {
            status: 'failed',
            resultSummary: warningText,
            blockerText: `${warningFailure.kind}：${warningText}`.slice(0, 600),
            sessionId: receipt.adeSessionId ?? null,
            selfReportNotApplicable: true,
            failure: toEngineFailureSummary(warningFailure)
          })
        } else {
          finishMemberWorkTurn(store, turn.id, {
            status: 'succeeded',
            resultSummary: receipt.replyText ?? '问询已回复',
            sessionId: receipt.adeSessionId ?? null,
            selfReportNotApplicable: true
          })
        }
      }
    } catch (err) {
      const notSent = err instanceof TeamDeliveryDispatchError && err.phase === 'before_send'
      if (spend) recordTeamDeliveryCallResult(store, spend, { outcome: notSent ? 'not_charged' : 'unknown' })
      const failure = readAttachedEngineFailure(err) ?? classifyEngineFailure({
        message: err instanceof Error ? err.message : String(err),
        error: err,
        source: 'member_work_inquiry'
      })
      // 模型不存在、缺登录、额度尽、限流、引擎未安装/不可用、schema/权限拒绝都是确定的调用失败（没有已执行
      // 而结果不明的外部副作用），必须落 failed 才能走 canRetryInquiry 的 retryOfTurnId 替补接手；
      // timeout / result_unknown / unknown / agent_execution_failed 仍保守落 uncertain 先对账。
      const deterministicEngineFailure =
        failure.kind === 'model_unavailable' ||
        failure.kind === 'auth_required' ||
        failure.kind === 'quota_exhausted' ||
        failure.kind === 'rate_limited' ||
        failure.kind === 'engine_not_installed' ||
        failure.kind === 'engine_unavailable' ||
        failure.kind === 'schema_incompatible' ||
        failure.kind === 'permission_denied'
      const failedTurn = notSent || deterministicEngineFailure
      finishMemberWorkTurn(store, turn.id, {
        status: failedTurn ? 'failed' : 'uncertain',
        blockerText: err instanceof TeamDeliveryDispatchError
          ? (err.reasonCode ? `${err.reasonCode}：${err.message}` : err.message)
          : failedTurn
            ? `${failure.kind}：${err instanceof Error ? err.message : String(err)}`
            : null,
        resultSummary: err instanceof Error ? err.message : String(err),
        selfReportNotApplicable: true,
        ...(failedTurn ? { failure: toEngineFailureSummary(failure) } : {})
      })
    }
  }
}

/** 接手提示词里最多带最近 3 条简报（规格 §2.5），总长不超过 2000 字，超了从最旧的开始丢。 */
const BRIEF_PROMPT_MAX_ITEMS = 3
const BRIEF_PROMPT_TOTAL_LIMIT = 2000

/** 结果的措辞取 shared 的同一份标签（唤醒渲染、任务摘要与复盘统计共用），不在这里另写一套。 */
function workBriefOutcomeLabel(outcome: string): string {
  return WORK_BRIEF_OUTCOME_LABELS[outcome as WorkBriefOutcome] ?? '结果不确定'
}

/**
 * 一条简报的提示词片段：结果、事实里的停止原因与宿主说明、自述全文、管家附言。
 * 不带成员姓名（只标「上一轮成员自述」）、不带任何聊天内容、不带旧回合的指令原文（规格 §2.5 / 不变量 4）。
 */
function briefPromptItem(brief: WorkBrief): string {
  const facts = brief.facts
  const lines = [`结果：${workBriefOutcomeLabel(brief.outcome)}`]
  if (facts.stopReason) lines.push(`停止原因：${facts.stopReason}`)
  if (facts.hostNote) lines.push(`宿主说明：${facts.hostNote}`)
  if (brief.managerNote) lines.push(`管家附言：${brief.managerNote}`)
  const report = brief.selfReport
  if (report) {
    const reportParts: string[] = [`做成了什么：${report.done}`]
    if (report.remaining) reportParts.push(`还剩什么：${report.remaining}`)
    for (const issue of report.issues) reportParts.push(`问题（${issue.type}）：${issue.text}`)
    if (report.needsDecision) reportParts.push(`需要谁决定：${report.needsDecision}`)
    if (report.nextStep) reportParts.push(`建议下一步：${report.nextStep}`)
    lines.push(`上一轮成员自述：${reportParts.join('；')}`)
  }
  else if (brief.selfReportStatus === 'not_applicable') {
    lines.push('上一轮没有成员自述（问询回合不采集）')
  }
  else {
    lines.push('上一轮成员没有留下自述')
  }
  return lines.join('\n')
}

function recentBriefsPromptSection(store: AdeStore, taskId: string): string {
  const rows = listBriefRowsForTask(store, taskId, BRIEF_PROMPT_MAX_ITEMS)
  if (rows.length === 0) return ''
  const items: string[] = []
  for (const row of rows) {
    const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    if (!brief) continue
    items.push(briefPromptItem(brief))
  }
  if (items.length === 0) return ''
  const header = '这个任务最近的工作简报：'
  const kept: string[] = []
  let total = header.length
  for (const item of items) {
    if (total + item.length > BRIEF_PROMPT_TOTAL_LIMIT) {
      // 单条就超限时截断最新一条；多条超限从最旧的开始丢（不进入 kept）
      if (kept.length === 0 && BRIEF_PROMPT_TOTAL_LIMIT > total) {
        kept.push(item.slice(0, BRIEF_PROMPT_TOTAL_LIMIT - total))
      }
      break
    }
    kept.push(item)
    total += item.length
  }
  if (kept.length === 0) return ''
  return `${header}\n${kept.map((item, index) => `[${index + 1}] ${item}`).join('\n')}`
}

/** 接手提示词里最多带最近 5 条任务卡评论（V1.5 任务卡评论可达性 §2.4）。 */
const COMMENT_PROMPT_MAX_ITEMS = 5
/** 单条评论正文截到 500 字，超出加「…（已截断）」 */
const COMMENT_PROMPT_TEXT_LIMIT = 500
/** 评论段总长上限；超出从最旧的开始丢 */
const COMMENT_PROMPT_TOTAL_LIMIT = 1500

/** 评论时间戳按宿主本地时间渲染成 YYYY-MM-DD HH:mm。 */
function commentPromptTimestamp(createdAt: string): string {
  const at = new Date(createdAt)
  if (Number.isNaN(at.getTime())) return createdAt
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/**
 * 接手成员的默认任务卡评论段（V1.5 任务卡评论可达性 §2.4）：行来自 listTaskCommentRows，
 * 成员可见性只走 canMemberSeeMessageRow 的既有口径（listTaskCommentRowsForMember，boundTaskId 传本任务）；
 * control 与 private 永不进提示词。没有可带的评论时返回空串，提示词与改动前逐字一致。
 */
function recentCommentsPromptSection(store: AdeStore, projectId: string, taskId: string, memberId: string): string {
  const rows = listTaskCommentRowsForMember(store, projectId, taskId, memberId, { boundTaskId: taskId })
  if (rows.length === 0) return ''
  const header = '这个任务上的评论（从旧到新）：'
  const renderLine = (row: SqlRow): string => {
    const author = authorInfo(store, row)
    const body = String(row.body ?? '')
    const text = body.length > COMMENT_PROMPT_TEXT_LIMIT
      ? body.slice(0, COMMENT_PROMPT_TEXT_LIMIT) + '…（已截断）'
      : body
    return `${commentPromptTimestamp(String(row.created_at))} ${author.name}：${text}`
  }
  // 从最新的往回收集（最多 5 条、总长不超上限），输出仍从旧到新
  const kept: string[] = []
  let total = header.length
  for (let index = rows.length - 1; index >= 0 && kept.length < COMMENT_PROMPT_MAX_ITEMS; index -= 1) {
    const line = renderLine(rows[index]!)
    if (total + line.length + 1 > COMMENT_PROMPT_TOTAL_LIMIT) break
    kept.unshift(line)
    total += line.length + 1
  }
  if (kept.length === 0) return ''
  return `${header}\n${kept.map((line, index) => `[${index + 1}] ${line}`).join('\n')}`
}

export function assignedTaskPromptSuffix(store: AdeStore, taskId: string): string {
  const turns = listOpenMemberWorkTurnsForTask(store, taskId)
  const turn = turns[0]
  if (!turn) return ''
  const project = store.getProject(turn.projectId)
  const base = buildMemberWorkPrompt({
    projectName: project?.name ?? turn.projectId,
    kind: 'task',
    title: turn.title,
    instructionText: turn.instructionText,
    expectedResult: turn.expectedResult,
    task: store.getTask(taskId)
  })
  // 派工指令之后追加「这个任务最近的工作简报」；没有简报时提示词与改动前逐字一致（规格 §2.5）
  const briefs = recentBriefsPromptSection(store, taskId)
  // 简报之后再追加「这个任务上的评论」；没有可带的评论时同样逐字一致（V1.5 任务卡评论可达性 §2.4）
  const comments = recentCommentsPromptSection(store, turn.projectId, taskId, turn.memberId)
  return withQueuedMemberNotes(store, turn.projectId, turn.memberId, [base, briefs, comments].filter(Boolean).join('\n'))
}

export function taskStateVersionForTurn(store: AdeStore, taskId: string): number {
  const task = store.getTask(taskId)
  return task ? managerTaskStateVersion(task) : 0
}
