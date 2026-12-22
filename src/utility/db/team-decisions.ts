import type { BotMessage } from '../../shared/contracts'
import type {
  TeamDecisionKind,
  TeamDecisionRecord,
  TeamDecisionStatus,
  TeamFeedItemView,
  TeamFeedViewerContext,
  TeamGroupFeedFilter,
  TeamProgressCardView,
  TeamProgressWriteback,
  TeamQualityEvidenceView
} from '../../shared/team-contracts'
import { inspectTeamTextForExecution } from '../bot/messages'
import { confirmPlan } from '../coordinator/planner'
import { applyPlanPatch, type ApplyPlanPatchOptions } from '../coordinator/plan-patch'
import type { PlanPatch } from '../../shared/manager-contracts'
import { getPlanConfirmation, listPlanConfirmations } from './analytics'
import { enqueueManagerEvent } from './manager-events'
import { findConfirmedPlanForTask } from './manager-state'
import {
  listTeamDecisionAuditRows,
  listTeamProgressWritebackAudits,
  recordActionReceiptDecisionAudit,
  appendTeamProgressWritebackAudit,
  teamDecisionAuditId,
  writeTeamDecisionRecord
} from './plan-change-history'
import {
  expirePlanPreviews,
  getPlanPreviewState,
  listPlanPreviews
} from './plan-previews'
import { getTeamContext } from './team-contexts'
import {
  ensureDefaultTeam,
  getTeamMessageById,
  recordTeamSystemEvent,
  touchBotMessageTeamProjection
} from './team-collaboration'
import {
  listTaskReviewInstances,
  reviewCandidateReference,
  taskQualityAcceptanceBlockers
} from './task-quality'
import type { AdeStore } from './store'
import { withTransaction, type SqlRow } from './store-shared'

export class TeamDecisionError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'TeamDecisionError'
  }
}

function fail(code: string, message: string): never {
  throw new TeamDecisionError(code, message)
}

function isoOf(value?: Date | string | null): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value
  return new Date().toISOString()
}

function dateOf(value?: Date | string | null): Date {
  if (value instanceof Date) return value
  if (typeof value === 'string' && value.trim()) return new Date(value)
  return new Date()
}

function cloneDecision(record: TeamDecisionRecord): TeamDecisionRecord {
  return {
    ...record,
    source: { ...record.source },
    scope: {
      ...record.scope,
      taskIds: [...record.scope.taskIds],
      selectedKeys: record.scope.selectedKeys ? [...record.scope.selectedKeys] : record.scope.selectedKeys
    },
    result: record.result ? { ...record.result } : record.result
  }
}

function findDecisionById(store: AdeStore, id: string): TeamDecisionRecord | null {
  const row = store.db.prepare('SELECT metadata_json FROM audit_logs WHERE id = ?').get(id) as SqlRow | undefined
  if (!row) return null
  try {
    return JSON.parse(String(row.metadata_json)) as TeamDecisionRecord
  } catch {
    return null
  }
}

/**
 * 只读决策列表：正式状态从确认记录/已应用回执与计划版本链派生，不从聊天正文或摘要推断。
 * - 建议（suggestion）恒为 proposed，普通成员发言不转生效决定；
 * - 同一线路（planId）仅当前权威 plan_confirmations.version 对应决策为 effective，旧版本为 superseded。
 */
export function listTeamDecisions(
  store: AdeStore,
  projectId: string,
  options: { status?: TeamDecisionStatus; kind?: TeamDecisionKind; planId?: string } = {}
): TeamDecisionRecord[] {
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  const raw = listTeamDecisionAuditRows(store, projectId).map(cloneDecision)
  const currentVersionByPlan = new Map<string, number | null>()
  for (const record of raw) {
    if (!record.planId || currentVersionByPlan.has(record.planId)) continue
    currentVersionByPlan.set(record.planId, getPlanConfirmation(store, record.planId)?.version ?? null)
  }

  const derived = raw.map((record) => ({
    ...record,
    currentPlanVersion: record.planId ? (currentVersionByPlan.get(record.planId) ?? null) : record.currentPlanVersion ?? null
  }))

  const groups = new Map<string, TeamDecisionRecord[]>()
  for (const record of derived) {
    if ((record.kind !== 'plan_confirmation' && record.kind !== 'plan_patch') || !record.planId) continue
    if (record.status !== 'effective') continue
    const list = groups.get(record.planId) ?? []
    list.push(record)
    groups.set(record.planId, list)
  }
  for (const group of groups.values()) {
    group.sort((a, b) => (a.effectiveVersion ?? 0) - (b.effectiveVersion ?? 0))
    const winner = group[group.length - 1]!
    for (const item of group) {
      const currentVersion = item.planId ? currentVersionByPlan.get(item.planId) : null
      const versionStillCurrent = currentVersion === null || item.effectiveVersion === currentVersion
      if (item === winner && versionStillCurrent) {
        item.status = 'effective'
        item.supersededByDecisionId = null
      } else {
        item.status = 'superseded'
        item.supersededByDecisionId = item !== winner ? winner.id : null
      }
    }
  }

  return derived.filter((record) => {
    if (options.status && record.status !== options.status) return false
    if (options.kind && record.kind !== options.kind) return false
    if (options.planId && record.planId !== options.planId) return false
    return true
  })
}

/** 正式结论只来自生效决策（确认计划、生效补丁、applied 动作回执、业务事件决策），排除建议与被替代版本。 */
export function getTeamFormalConclusions(store: AdeStore, projectId: string): TeamDecisionRecord[] {
  return listTeamDecisions(store, projectId, { status: 'effective' })
}

export function recordTeamActionReceiptDecision(
  store: AdeStore,
  input: Parameters<typeof recordActionReceiptDecisionAudit>[1]
) {
  return recordActionReceiptDecisionAudit(store, input)
}

// ==================== §6.2 群文本：只记录/提示，不直接执行 ====================

export interface TeamPlanningTextResult {
  outcome:
    | 'card_hint'
    | 'ambiguous_card'
    | 'no_pending_card'
    | 'ignored_payload'
    | 'suggestion_recorded'
    | 'discussion_recorded'
  executed: false
  guidance: string
  previewToken?: string | null
  decision?: TeamDecisionRecord | null
  candidates: Array<{
    previewToken: string
    previewVersion: number
    summary: string
    expiresAt: string
  }>
}

export function respondToTeamPlanningText(
  store: AdeStore,
  input: { projectId: string; messageId: string; now?: Date | string }
): TeamPlanningTextResult {
  const message = getTeamMessageById(store, input.projectId, input.messageId)
  if (!message) {
    fail('TEAM_DECISION_MESSAGE_NOT_FOUND', `来源群消息不存在或不属于当前项目：${input.messageId}`)
  }
  const body = message.body ?? ''
  const inspection = inspectTeamTextForExecution(body)
  const authorRow = message.authorMemberId
    ? store.db.prepare('SELECT kind FROM team_members WHERE id = ? AND project_id = ?')
      .get(message.authorMemberId, input.projectId) as { kind?: string } | undefined
    : undefined

  // 普通成员（Agent/Manager 或非用户主体）发言只留建议痕迹，不升级为决定、不改计划或 Goal。
  if (message.sourceKind !== 'message' || (authorRow?.kind && authorRow.kind !== 'user')) {
    const decision = recordTeamSuggestionDecision(store, {
      projectId: input.projectId,
      sourceMessageId: message.id,
      content: body || '成员发言',
      createdAt: isoOf(input.now),
      constraintPending: false
    })
    return {
      outcome: 'suggestion_recorded',
      executed: false,
      decision,
      candidates: [],
      guidance: '成员建议已作为「建议」留痕，不会自动转为生效计划或执行动作'
    }
  }

  if (inspection.kind === 'pasted_action_json') {
    return {
      outcome: 'ignored_payload',
      executed: false,
      decision: null,
      candidates: [],
      guidance: '群文本中粘贴的确认/审批 JSON 不会执行；请使用原卡片上的正式按钮'
    }
  }

  if (inspection.kind === 'affirmation' || inspection.kind === 'confirm_keyword') {
    expirePlanPreviews(store, dateOf(input.now))
    const candidates = listPlanPreviews(store, input.projectId)
      .filter((preview) => preview.status === 'pending')
      .map((preview) => ({
        previewToken: preview.previewToken,
        previewVersion: preview.version,
        summary: preview.preview.summary,
        expiresAt: preview.expiresAt
      }))
    if (candidates.length === 1) {
      return {
        outcome: 'card_hint',
        executed: false,
        previewToken: candidates[0]!.previewToken,
        candidates,
        guidance: `“可以”不会代替确认；请在唯一关联的计划卡（版本快照 ${candidates[0]!.previewVersion}）点击确认按钮，宿主将复核权限、预算、绑定与依赖`
      }
    }
    if (candidates.length > 1) {
      return {
        outcome: 'ambiguous_card',
        executed: false,
        candidates,
        guidance: `当前有 ${candidates.length} 张待确认计划卡，请明确选择版本后点击对应卡片按钮`
      }
    }
    return {
      outcome: 'no_pending_card',
      executed: false,
      candidates: [],
      guidance: '当前没有待确认的计划预览，不会执行历史卡或静默改用新版本'
    }
  }

  const constraintPending = /预算|别发布|不要发布|禁止发布|总预算|日预算|月预算/.test(body)
  const decision = recordTeamSuggestionDecision(store, {
    projectId: input.projectId,
    sourceMessageId: message.id,
    content: body,
    createdAt: isoOf(input.now),
    constraintPending
  })
  return {
    outcome: 'discussion_recorded',
    executed: false,
    decision,
    candidates: [],
    guidance: constraintPending
      ? '约束建议已引用原消息留痕，当前仍为「建议」且未覆盖 Goal/预算；涉及预算或发布的高风险动作须正式确认后执行'
      : '讨论建议已引用原消息留痕，未改变已确认计划；确认变更须走原预览/改图确认'
  }
}

export function recordTeamSuggestionDecision(
  store: AdeStore,
  input: {
    projectId: string
    sourceMessageId: string
    content: string
    createdAt: string
    constraintPending?: boolean
  }
): TeamDecisionRecord {
  const message = getTeamMessageById(store, input.projectId, input.sourceMessageId)
  if (!message) fail('TEAM_DECISION_MESSAGE_NOT_FOUND', `来源群消息不存在：${input.sourceMessageId}`)
  const record: TeamDecisionRecord = {
    id: teamDecisionAuditId('suggestion', input.projectId, input.sourceMessageId),
    projectId: input.projectId,
    kind: 'suggestion',
    status: 'proposed',
    title: '讨论建议（未生效）',
    content: input.content,
    source: {
      kind: 'message',
      refId: message.id,
      messageId: message.id
    },
    sourceMessageId: message.id,
    confirmedBy: null,
    confirmerMemberId: null,
    scope: {
      taskIds: message.taskId ? [message.taskId] : [],
      summary: input.content.slice(0, 200)
    },
    planId: null,
    previewVersion: null,
    effectiveVersion: null,
    dedupeKey: `suggestion:${input.projectId}:${message.id}`,
    originSurface: 'chat',
    result: {
      authorMemberId: message.authorMemberId,
      constraintPending: Boolean(input.constraintPending),
      formalDecision: false
    },
    createdAt: input.createdAt
  }
  return writeTeamDecisionRecord(store, record).record
}

// ==================== 正式点击：可信卡片 ID + 当前用户身份 + 原记录 ====================

export type TeamCardActionStatus = 'confirmed' | 'executed' | 'replayed' | 'stale_card' | 'invalidated'

export interface TeamCardDecisionActionResult {
  status: TeamCardActionStatus
  executed: boolean
  deduplicated: boolean
  code?: string
  previewToken?: string | null
  taskIds?: string[]
  planVersion?: number | null
  actedAt?: string | null
  decision: TeamDecisionRecord | null
  botMessages?: BotMessage[]
}

export interface ExecuteTeamCardDecisionInput {
  projectId: string
  /** 原 bot_messages 卡片 ID；与 teamMessageId 二选一，或由群投影行解析 */
  botMessageId?: string
  /** 群投影消息 ID（team_messages.id），解析出原卡并记录为来源 messageId */
  teamMessageId?: string | null
  /** 额外来源消息（如讨论串触发消息）；默认使用 teamMessageId */
  sourceMessageId?: string | null
  actionId: string
  /** 当前点击者成员 ID；必须为本项目 active 的 user 成员，Agent 成员不能冒充确认 */
  actorMemberId?: string | null
  /** 卡片展示时对应的已确认计划版本；换版后拒绝静默使用最新版本 */
  expectedPlanVersion?: number | null
  /** 卡片展示时的预览快照版本（plan_previews.version） */
  expectedPreviewVersion?: number | null
  now?: Date | string
  /** 非 confirm_plan 卡委托原 runtime.act 执行，确保原回执/审批/D4 流程不被绕过 */
  act?: (projectId: string, botMessageId: string, actionId: string) => Promise<BotMessage[]> | BotMessage[]
}

const inFlightCardActions = new Map<string, Promise<TeamCardDecisionActionResult>>()

function resolveFormalUserMember(store: AdeStore, projectId: string, actorMemberId: string | null | undefined) {
  if (actorMemberId === null) {
    fail('TEAM_DECISION_ACTOR_FORBIDDEN', '匿名主体不能执行正式确认或审批动作')
  }
  if (actorMemberId === undefined) return ensureDefaultTeam(store, projectId).user
  const row = store.db.prepare('SELECT * FROM team_members WHERE id = ? AND project_id = ?')
    .get(actorMemberId, projectId) as SqlRow | undefined
  if (!row || String(row.kind) !== 'user' || String(row.status) !== 'active') {
    fail('TEAM_DECISION_ACTOR_FORBIDDEN', '只有本项目的在职用户主体可执行正式确认/审批；普通成员发言或点击不转为用户决定')
  }
  return {
    id: String(row.id),
    projectId,
    kind: 'user' as const,
    displayName: String(row.display_name),
    role: String(row.role ?? ''),
    runtimeBindingRef: row.runtime_binding_ref == null ? null : String(row.runtime_binding_ref),
    status: 'active' as const,
    createdAt: String(row.created_at)
  }
}

async function executeCardDecisionInner(
  store: AdeStore,
  input: ExecuteTeamCardDecisionInput
): Promise<TeamCardDecisionActionResult> {
  const sourceMessageId = input.sourceMessageId ?? input.teamMessageId ?? null
  let botMessageId = input.botMessageId ?? null
  if (input.teamMessageId) {
    const teamMessage = getTeamMessageById(store, input.projectId, input.teamMessageId)
    if (!teamMessage) fail('TEAM_DECISION_MESSAGE_NOT_FOUND', `群消息不存在：${input.teamMessageId}`)
    if (!botMessageId) {
      botMessageId = teamMessage.botMessageId ?? (teamMessage.sourceKind === 'bot_message' ? teamMessage.sourceId : null)
    }
  }
  if (!botMessageId) fail('TEAM_CARD_NOT_FOUND', '未指定可信的原卡片 ID')

  const message = store.getBotMessage(botMessageId)
  if (!message || message.projectId !== input.projectId) {
    fail('TEAM_CARD_NOT_FOUND', `卡片不存在或不属于当前项目：${botMessageId}`)
  }
  const action = message.actions.find((item) => item.id === input.actionId)
  if (!action) fail('TEAM_CARD_ACTION_NOT_FOUND', '按钮不属于该原卡片，拒绝按消息文本或外部载荷执行')
  const actor = resolveFormalUserMember(store, input.projectId, input.actorMemberId)
  const nowDate = dateOf(input.now)
  const nowIso = nowDate.toISOString()

  if (action.type === 'confirm_plan') {
    const token = message.plan?.previewToken
    if (!token) fail('TEAM_CARD_PLAN_MISSING', '原卡片没有计划预览令牌')
    const previewState = getPlanPreviewState(store, token, { now: nowDate })
    const confirmation = store.getPlanConfirmation(token)

    if (
      (input.expectedPlanVersion != null && confirmation && confirmation.version !== input.expectedPlanVersion) ||
      (input.expectedPreviewVersion != null && previewState.version !== input.expectedPreviewVersion)
    ) {
      return {
        status: 'stale_card',
        executed: false,
        deduplicated: false,
        code: 'TEAM_CARD_VERSION_STALE',
        previewToken: token,
        planVersion: confirmation?.version ?? null,
        taskIds: confirmation ? [...confirmation.taskIds] : [],
        actedAt: store.getBotMessage(botMessageId)?.actedAt ?? null,
        decision: findDecisionById(
        store,
        teamDecisionAuditId('plan_confirmation', input.projectId, token)
      )
      }
    }

    if (confirmation) {
      if (!store.getBotMessage(botMessageId)?.actedAt) {
        store.markBotMessageActed(botMessageId)
        touchBotMessageTeamProjection(store, botMessageId)
      }
      const decision = findDecisionById(
        store,
        teamDecisionAuditId('plan_confirmation', input.projectId, token)
      )
      return {
        status: 'replayed',
        executed: false,
        deduplicated: true,
        previewToken: token,
        planVersion: confirmation.version,
        taskIds: [...confirmation.taskIds],
        actedAt: store.getBotMessage(botMessageId)?.actedAt ?? null,
        decision
      }
    }

    if (previewState.status !== 'pending') {
      return {
        status: 'invalidated',
        executed: false,
        deduplicated: false,
        code: `PLAN_PREVIEW_${previewState.status.toUpperCase()}`,
        previewToken: token,
        planVersion: null,
        taskIds: [],
        decision: null
      }
    }

    const result = confirmPlan(store, {
      previewToken: token,
      projectId: input.projectId,
      actor: actor.id,
      sourceMessageId,
      now: nowDate
    })
    if (!store.getBotMessage(botMessageId)?.actedAt) {
      store.markBotMessageActed(botMessageId)
      touchBotMessageTeamProjection(store, botMessageId)
    }
    const decision = findDecisionById(
      store,
      teamDecisionAuditId('plan_confirmation', input.projectId, token)
    )
    return {
      status: 'confirmed',
      executed: true,
      deduplicated: false,
      previewToken: token,
      taskIds: [...result.createdTaskIds],
      planVersion: result.version,
      actedAt: store.getBotMessage(botMessageId)?.actedAt ?? null,
      decision
    }
  }

  if (message.actedAt) {
    return {
      status: 'replayed',
      executed: false,
      deduplicated: true,
      actedAt: message.actedAt,
      decision: findDecisionById(
        store,
        teamDecisionAuditId('action_receipt', input.projectId, cardActionDedupeRef(action, botMessageId))
      )
    }
  }
  if (!input.act) {
    fail('TEAM_CARD_ACT_PORT_REQUIRED', '非计划确认动作必须委托宿主原 bot.act 端口执行')
  }
  const botMessages = await input.act(input.projectId, message.id, action.id)
  const recorded = recordActionReceiptDecisionAudit(store, {
    projectId: input.projectId,
    dedupeRef: cardActionDedupeRef(action, botMessageId),
    actionId: action.id,
    actionKind: action.type,
    receiptStatus: 'applied',
    title: action.label,
    confirmedBy: actor.id,
    confirmerMemberId: actor.id,
    sourceMessageId,
    cardBotMessageId: botMessageId,
    taskIds: action.taskId ? [action.taskId] : action.approvalId && store.getApproval(action.approvalId)?.taskId
      ? [store.getApproval(action.approvalId)!.taskId!]
      : [],
    createdAt: nowIso
  })
  return {
    status: 'executed',
    executed: true,
    deduplicated: false,
    actedAt: store.getBotMessage(botMessageId)?.actedAt ?? null,
    decision: recorded.record,
    botMessages
  }
}

function cardActionDedupeRef(action: { id: string; approvalId?: string | null }, botMessageId: string): string {
  return action.approvalId ? `approval:${action.approvalId}` : `card:${botMessageId}:${action.id}`
}

export function executeTeamCardDecisionAction(
  store: AdeStore,
  input: ExecuteTeamCardDecisionInput
): Promise<TeamCardDecisionActionResult> {
  const key = `${input.projectId}:${input.botMessageId ?? input.teamMessageId ?? ''}:${input.actionId}`
  const existing = inFlightCardActions.get(key)
  if (existing) return existing
  const run = executeCardDecisionInner(store, input).finally(() => {
    inFlightCardActions.delete(key)
  })
  inFlightCardActions.set(key, run)
  return run
}

// ==================== 运行中改图与 Worker 计划版本门禁 ====================

export function applyTeamPlanPatchDecision(
  store: AdeStore,
  projectId: string,
  patch: PlanPatch,
  options: ApplyPlanPatchOptions = {}
) {
  return applyPlanPatch(store, projectId, patch, options)
}

export interface TeamWorkerPlanVersionCheck {
  allowed: boolean
  code: string | null
  planId: string | null
  heldPlanVersion: number | null
  currentPlanVersion: number | null
  reason: string | null
}

export function checkTeamWorkerDispatchPlanVersion(
  store: AdeStore,
  input: {
    projectId: string
    taskId?: string | null
    planId?: string | null
    heldPlanVersion?: number | null
    memberId?: string | null
    contextKey?: string | null
  }
): TeamWorkerPlanVersionCheck {
  const plan = input.planId
    ? getPlanConfirmation(store, input.planId)
    : input.taskId
      ? findConfirmedPlanForTask(store, input.projectId, input.taskId)
      : listPlanConfirmations(store, input.projectId).sort((a, b) => b.version - a.version)[0] ?? null
  if (!plan || plan.projectId !== input.projectId) {
    return {
      allowed: false,
      code: 'TEAM_WORKER_PLAN_NOT_CONFIRMED',
      planId: input.planId ?? null,
      heldPlanVersion: input.heldPlanVersion ?? null,
      currentPlanVersion: null,
      reason: '未找到项目已确认计划，Worker 不得凭未确认讨论派工'
    }
  }
  if (input.taskId && !plan.taskIds.includes(input.taskId)) {
    return {
      allowed: false,
      code: 'TEAM_WORKER_TASK_NOT_IN_PLAN',
      planId: plan.previewToken,
      heldPlanVersion: input.heldPlanVersion ?? null,
      currentPlanVersion: plan.version,
      reason: '目标任务不在当前已确认计划版本内'
    }
  }
  let held = input.heldPlanVersion ?? null
  if (held === null && input.memberId) {
    held = getTeamContext(store, input.projectId, input.memberId, input.contextKey ?? null)?.planVersion ?? null
  }
  if (held === null || held !== plan.version) {
    const stale = held !== null && held < plan.version
    return {
      allowed: false,
      code: stale || held !== null ? 'TEAM_WORKER_PLAN_VERSION_STALE' : 'TEAM_WORKER_PLAN_VERSION_UNKNOWN',
      planId: plan.previewToken,
      heldPlanVersion: held,
      currentPlanVersion: plan.version,
      reason: `Worker 持有计划版本 ${held ?? '未知'}，当前生效版本 ${plan.version}；须先拉取生效约束与最新验收标准`
    }
  }
  return {
    allowed: true,
    code: null,
    planId: plan.previewToken,
    heldPlanVersion: held,
    currentPlanVersion: plan.version,
    reason: null
  }
}

// ==================== T43：业务事件跨面只决策一次，简报不递归 ====================

const ENQUEUEABLE_EVENT_TYPES = new Set(['task_failed', 'task_review_ready', 'task_accepted'])
const NON_DECISION_SOURCE_KINDS = new Set(['team_briefing', 'team_decision_event', 'team_progress_card'])

export interface TeamBusinessEventDecisionInput {
  projectId: string
  causalEventId: string
  eventType: string
  surface: 'chat' | 'board' | 'briefing' | 'writeback' | 'manager'
  body: string
  taskId?: string | null
  runId?: string | null
  stateVersion?: number
  sourceMessageId?: string | null
  occurredAt?: string
  projectToGroup?: boolean
  manualEntry?: { label: string; taskId: string | null } | null
  mentionMemberIds?: string[]
  ownerMemberIds?: string[]
  dependencyMemberIds?: string[]
}

export interface TeamBusinessEventDecisionResult {
  decision: TeamDecisionRecord | null
  created: boolean
  decisionTriggered: boolean
  ignoredProjection: boolean
}

export function processTeamBusinessEvent(
  store: AdeStore,
  input: TeamBusinessEventDecisionInput,
  options: { decide?: () => { content?: string; result?: Record<string, unknown> } | void } = {}
): TeamBusinessEventDecisionResult {
  if (!store.getProject(input.projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)
  const causalId = input.causalEventId.trim()
  if (!causalId) fail('TEAM_CAUSAL_EVENT_REQUIRED', '业务事件必须有稳定 causalEventId，跨聊天/看板/简报共用同一因果键')
  const decisionId = teamDecisionAuditId('business_event', input.projectId, causalId)

  if (input.sourceMessageId) {
    const sourceMessage = getTeamMessageById(store, input.projectId, input.sourceMessageId)
    if (sourceMessage && NON_DECISION_SOURCE_KINDS.has(sourceMessage.sourceKind)) {
      return {
        decision: findDecisionById(store, decisionId),
        created: false,
        decisionTriggered: false,
        ignoredProjection: true
      }
    }
  }

  const occurredAt = input.occurredAt ?? new Date().toISOString()
  const baseRecord: TeamDecisionRecord = {
    id: decisionId,
    projectId: input.projectId,
    kind: 'business_event',
    status: 'proposed',
    title: input.eventType,
    content: input.body,
    source: {
      kind: 'business_event',
      refId: causalId,
      messageId: input.sourceMessageId ?? null,
      revision: input.stateVersion ?? 1
    },
    sourceMessageId: input.sourceMessageId ?? null,
    confirmedBy: null,
    confirmerMemberId: null,
    scope: {
      taskIds: input.taskId ? [input.taskId] : [],
      summary: input.body
    },
    planId: null,
    previewVersion: null,
    effectiveVersion: null,
    dedupeKey: `business_event:${input.projectId}:${causalId}`,
    originSurface: input.surface,
    businessEventType: input.eventType,
    manualEntry: input.manualEntry ?? null,
    result: {},
    createdAt: occurredAt
  }

  const written = writeTeamDecisionRecord(store, baseRecord, () => {
    const outcome = options.decide?.() ?? undefined
    if (input.eventType && ENQUEUEABLE_EVENT_TYPES.has(input.eventType)) {
      enqueueManagerEvent(
        store,
        input.projectId,
        {
          eventId: causalId,
          type: input.eventType as 'task_failed',
          ref: input.taskId ?? input.runId ?? causalId,
          occurredAt,
          stateVersion: input.stateVersion ?? 0
        },
        { causalEventId: causalId, source: 'team_business_event' },
        occurredAt
      )
    }
    if (input.projectToGroup !== false) {
      recordTeamSystemEvent(store, {
        projectId: input.projectId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        sourceKind: 'team_decision_event',
        sourceId: causalId,
        revision: 1,
        body: (outcome?.content ?? input.body).trim() || input.eventType,
        at: occurredAt
      })
    }
    return {
      status: 'effective',
      content: outcome?.content ?? input.body,
      result: {
        ...(outcome?.result ?? {}),
        decisionRuns: 1,
        mentionMemberIds: [...(input.mentionMemberIds ?? [])],
        ownerMemberIds: [...(input.ownerMemberIds ?? [])],
        dependencyMemberIds: [...(input.dependencyMemberIds ?? [])]
      }
    }
  })

  return {
    decision: written.record,
    created: written.created,
    decisionTriggered: written.created,
    ignoredProjection: false
  }
}

export interface TeamBriefingItemView {
  key: string
  sourceKey: string
  kind: 'conclusion' | 'suggestion' | 'progress'
  text: string
  decisionId: string | null
  version: number | null
  sourceMessageId: string | null
}

export interface TeamBriefingView {
  projectId: string
  generatedAt: string
  conclusions: TeamDecisionRecord[]
  suggestions: TeamDecisionRecord[]
  items: TeamBriefingItemView[]
  text: string
}

/**
 * E7/E5 同源团队简报：纯只读、无模型调用、不写审计/群消息/事件队列。
 * 正式结论仅取 listTeamDecisions(status='effective')，建议单列；按来源 ID+版本去重，不回流触发新决策。
 */
export function buildTeamBriefing(
  store: AdeStore,
  projectId: string,
  options: { now?: Date | string; limit?: number } = {}
): TeamBriefingView {
  const decisions = listTeamDecisions(store, projectId)
  const conclusions = decisions.filter((item) => item.status === 'effective')
  const suggestions = decisions.filter((item) => item.status === 'proposed')
  const items: TeamBriefingItemView[] = []
  const seenSource = new Set<string>()
  const pushItem = (item: TeamBriefingItemView) => {
    if (seenSource.has(item.sourceKey)) return
    seenSource.add(item.sourceKey)
    items.push(item)
  }

  for (const record of conclusions) {
    const revision = record.effectiveVersion ?? record.source.revision ?? 1
    pushItem({
      key: `b:${record.id}`,
      sourceKey: `${record.source.kind}:${record.source.refId}:${revision}`,
      kind: 'conclusion',
      text: `[生效] ${record.content}`,
      decisionId: record.id,
      version: revision,
      sourceMessageId: record.sourceMessageId
    })
  }
  for (const card of listTeamProgressCards(store, projectId)) {
    pushItem({
      key: `bp:${card.batchKey}`,
      sourceKey: `progress:${card.batchKey}`,
      kind: 'progress',
      text: `[进度] ${card.progressText}（${card.doneCount}/${card.totalCount}）`,
      decisionId: null,
      version: card.revision,
      sourceMessageId: card.sourceMessageId
    })
  }
  for (const record of suggestions) {
    pushItem({
      key: `bs:${record.id}`,
      sourceKey: `suggestion:${record.id}`,
      kind: 'suggestion',
      text: `[建议·未生效] ${record.content}`,
      decisionId: record.id,
      version: null,
      sourceMessageId: record.sourceMessageId
    })
  }
  const limit = Math.max(1, Math.floor(options.limit ?? 100))
  const limited = items.slice(0, limit)
  const text = [
    `正式结论 ${conclusions.length} 条（来自确认记录与宿主回执）`,
    ...limited.map((item) => item.text)
  ].join('\n')
  return {
    projectId,
    generatedAt: isoOf(options.now),
    conclusions,
    suggestions,
    items: limited,
    text
  }
}

// ==================== T44：高频进度 UI 合并（审计不折叠）与三筛选 ====================

export function recordTeamProgressWriteback(
  store: AdeStore,
  writeback: TeamProgressWriteback
): void {
  if (!store.getProject(writeback.projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${writeback.projectId}`)
  if (!writeback.workflowRunId?.trim()) fail('TEAM_PROGRESS_INVALID', 'workflowRunId 不能为空')
  if (!Number.isInteger(writeback.revision) || writeback.revision < 1) {
    fail('TEAM_PROGRESS_INVALID', '进度 revision 必须是正整数')
  }
  if (!Number.isInteger(writeback.updateVersion) || writeback.updateVersion < 1) {
    fail('TEAM_PROGRESS_INVALID', '进度 updateVersion 必须是正整数')
  }
  appendTeamProgressWritebackAudit(store, writeback)
}

export function recordTeamProgressWritebacks(
  store: AdeStore,
  writebacks: readonly TeamProgressWriteback[]
): number {
  return withTransaction(store, () => {
    for (const writeback of writebacks) recordTeamProgressWriteback(store, writeback)
    return writebacks.length
  })
}

export function mergeTeamProgressWritebacks(
  writebacks: readonly TeamProgressWriteback[]
): TeamProgressCardView[] {
  const groups = new Map<string, Array<{ item: TeamProgressWriteback; index: number }>>()
  writebacks.forEach((item, index) => {
    const batchKey = `${item.projectId}:${item.workflowRunId}:${item.revision}`
    const list = groups.get(batchKey) ?? []
    list.push({ item, index })
    groups.set(batchKey, list)
  })

  const cards: TeamProgressCardView[] = []
  for (const [batchKey, entries] of groups) {
    entries.sort((a, b) => a.item.updateVersion - b.item.updateVersion || a.index - b.index)
    const winner = entries[entries.length - 1]!.item
    const hasException = entries.some((entry) => entry.item.isException === true)
    const manualSource = [...entries].reverse().find((entry) => entry.item.manualEntry)?.item.manualEntry ?? null
    const union = (pick: (w: TeamProgressWriteback) => string[] | undefined): string[] => [
      ...new Set(entries.flatMap((entry) => pick(entry.item) ?? []))
    ]
    cards.push({
      batchKey,
      projectId: winner.projectId,
      workflowRunId: winner.workflowRunId,
      revision: winner.revision,
      updateVersion: winner.updateVersion,
      progressText: winner.progressText,
      doneCount: winner.doneCount,
      totalCount: winner.totalCount,
      hasException,
      manualEntry: manualSource ? { ...manualSource } : null,
      mentionMemberIds: union((w) => w.mentionMemberIds),
      ownerMemberIds: union((w) => w.ownerMemberIds),
      dependencyMemberIds: union((w) => w.dependencyMemberIds),
      writebackCount: entries.length,
      latestAt: entries.reduce((max, entry) => entry.item.occurredAt > max ? entry.item.occurredAt : max, winner.occurredAt),
      sourceMessageId: winner.sourceMessageId
        ?? [...entries].reverse().map((entry) => entry.item.sourceMessageId).find(Boolean)
        ?? null
    })
  }
  return cards.sort((a, b) => a.batchKey.localeCompare(b.batchKey))
}

export function listTeamProgressCards(store: AdeStore, projectId: string): TeamProgressCardView[] {
  return mergeTeamProgressWritebacks(listTeamProgressWritebackAudits(store, projectId))
}

export function listTeamFeedItems(store: AdeStore, projectId: string): TeamFeedItemView[] {
  const items: TeamFeedItemView[] = []
  for (const decision of listTeamDecisions(store, projectId)) {
    const result = decision.result ?? {}
    const mentionMemberIds = Array.isArray(result.mentionMemberIds)
      ? result.mentionMemberIds.filter((id): id is string => typeof id === 'string')
      : []
    const ownerMemberIds = Array.isArray(result.ownerMemberIds)
      ? result.ownerMemberIds.filter((id): id is string => typeof id === 'string')
      : []
    const dependencyMemberIds = Array.isArray(result.dependencyMemberIds)
      ? result.dependencyMemberIds.filter((id): id is string => typeof id === 'string')
      : []
    const isException = decision.kind === 'business_event' && (
      decision.businessEventType === 'task_failed' || Boolean(decision.manualEntry)
    )
    const category = isException
      ? 'exception'
      : decision.status === 'effective'
        ? 'decision'
        : 'discussion'
    const manualEntry = decision.manualEntry
      ?? (isException ? { label: '人工处理异常', taskId: decision.scope.taskIds[0] ?? null } : null)
    items.push({
      key: `d:${decision.id}`,
      category,
      timestamp: decision.createdAt,
      body: decision.content,
      messageId: decision.sourceMessageId,
      decisionId: decision.id,
      taskId: decision.scope.taskIds[0] ?? null,
      mentionMemberIds,
      ownerMemberIds,
      dependencyMemberIds,
      manualEntry
    })
  }
  for (const card of listTeamProgressCards(store, projectId)) {
    items.push({
      key: `p:${card.batchKey}`,
      category: card.hasException ? 'exception' : 'progress',
      timestamp: card.latestAt,
      body: card.progressText,
      messageId: card.sourceMessageId,
      decisionId: null,
      taskId: card.manualEntry?.taskId ?? null,
      mentionMemberIds: card.mentionMemberIds,
      ownerMemberIds: card.ownerMemberIds,
      dependencyMemberIds: card.dependencyMemberIds,
      manualEntry: card.manualEntry,
      progress: card
    })
  }
  return items
}

/**
 * “全部 / 重要动态 / 与我相关”纯只读筛选：不改权限、消费游标或唤醒投递。
 * 重要 = 决定、异常、待确认、交付、交接（异常人工入口随条目原样保留）；与我相关 = 提及、负责人、当前依赖。
 */
export function filterTeamFeedItems(
  items: readonly TeamFeedItemView[],
  filter: TeamGroupFeedFilter,
  viewer: TeamFeedViewerContext
): TeamFeedItemView[] {
  if (filter === 'all') return items.map((item) => ({ ...item }))
  if (filter === 'important') {
    return items
      .filter((item) =>
        item.category === 'decision' ||
        item.category === 'exception' ||
        item.category === 'approval_pending' ||
        item.category === 'delivery' ||
        item.category === 'handoff' ||
        Boolean(item.manualEntry)
      )
      .map((item) => ({ ...item }))
  }
  return items.filter((item) => {
    const memberHit = viewer.memberId
      ? item.mentionMemberIds.includes(viewer.memberId) ||
        item.ownerMemberIds.includes(viewer.memberId) ||
        item.dependencyMemberIds.includes(viewer.memberId)
      : false
    const taskHit = item.taskId
      ? Boolean(viewer.ownedTaskIds?.includes(item.taskId) || viewer.dependencyTaskIds?.includes(item.taskId))
      : false
    return memberHit || taskHit
  })
}

// ==================== T24：质检只读核验视图（缺项/旧候选/冒充均标未验） ====================

export function getTeamQualityEvidenceView(store: AdeStore, targetTaskId: string): TeamQualityEvidenceView {
  const target = store.getTask(targetTaskId)
  if (!target) fail('TEAM_TASK_NOT_FOUND', `目标任务不存在：${targetTaskId}`)
  const currentCandidateRef = reviewCandidateReference(store, target.id)
  const allBlockers = taskQualityAcceptanceBlockers(store, target.id, undefined, { bind: false })
  const reviewers = store.listTasks(target.projectId)
    .filter((task) => task.reviewTarget?.targetTaskId === target.id)
    .map((reviewer) => {
      const expectedChecks = reviewer.reviewTarget?.checkIds?.length
        ? reviewer.reviewTarget.checkIds
        : ['delivery']
      const instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
      const reviewerBlockers = allBlockers.filter((blocker) => blocker.reviewTaskId === reviewer.id)
      const independent = !reviewerBlockers.some((blocker) => blocker.code === 'REVIEWER_NOT_INDEPENDENT')
      const candidateMatches = Boolean(
        instance && currentCandidateRef && instance.candidateRef === currentCandidateRef
      )
      const hasFrozenReport = Boolean(instance?.reportArtifactId && instance.reportSha256)
      let status: 'verified' | 'failed' | 'unverified' = 'unverified'
      let reason: string | null = null
      if (!independent) {
        reason = '检查者与生产者主体不独立，报告不可作为验收依据'
      } else if (!candidateMatches) {
        reason = '质检实例未绑定当前候选或旧报告对应旧版本，当前候选标未验'
      } else if (!hasFrozenReport) {
        reason = '完整报告（含全部必需检查项与证据）尚未登记'
      } else if (reviewerBlockers.length === 0 && instance?.verdict === 'pass') {
        status = 'verified'
      } else if (instance?.verdict === 'changes_required') {
        status = 'failed'
        reason = reviewerBlockers[0]?.reason ?? '质检要求修改'
      } else {
        reason = reviewerBlockers[0]?.reason ?? '报告尚未完成签收，暂标未验'
      }
      const checks = expectedChecks.map((checkId) => ({ checkId, status, reason }))
      const verified = checks.every((check) => check.status === 'verified')
      return {
        reviewTaskId: reviewer.id,
        reviewerTitle: reviewer.title,
        required: reviewer.reviewTarget?.required === true,
        independent,
        candidateRef: instance?.candidateRef ?? null,
        currentCandidateRef,
        reportArtifactId: instance?.reportArtifactId ?? null,
        verdict: instance?.verdict ?? null,
        verified,
        checks,
        blockers: reviewerBlockers.map((blocker) => blocker.code)
      }
    })
  const requiredReviewers = reviewers.filter((reviewer) => reviewer.required)
  const verified = requiredReviewers.length > 0 && requiredReviewers.every((reviewer) => reviewer.verified)
  const unverifiedCheckIds = [...new Set(
    reviewers.flatMap((reviewer) => reviewer.checks)
      .filter((check) => check.status === 'unverified')
      .map((check) => check.checkId)
  )]
  return { targetTaskId, currentCandidateRef, verified, reviewers, unverifiedCheckIds }
}
