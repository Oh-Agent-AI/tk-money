import type {
  BotAction,
  BotActionType,
  BotMessage,
  BotMessageKind,
  BotPreFlightIssue,
  PlanPreview
} from '../../shared/contracts'
import type { ManagerDecisionOption } from '../../shared/manager-decision-contracts'
import {
  audienceAtLeast,
  parseMessageAudience,
  projectConversationKey,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import type { AdeStore } from '../db/store'
import { newId, withTransaction } from '../db/store-shared'
import { projectBotMessagesToTeam } from '../db/team-collaboration'
import { getWorkOrderTaskLink } from '../db/work-orders'
import { currentTurnAudience, currentTurnReplyToId } from './turn-audience'

export interface BuildActionInput {
  type: BotActionType
  label: string
  recommended?: boolean
  taskId?: string | null
  approvalId?: string | null
  orderId?: string | null
  decisionKey?: string | null
  decisionDetail?: string | null
}

export function buildAction(input: BuildActionInput): BotAction {
  return {
    id: newId(input.type),
    label: input.label,
    recommended: input.recommended ?? false,
    type: input.type,
    taskId: input.taskId ?? null,
    approvalId: input.approvalId ?? null,
    ...(input.orderId ? { orderId: input.orderId } : {}),
    ...(input.decisionKey ? { decisionKey: input.decisionKey } : {}),
    ...(input.decisionDetail ? { decisionDetail: input.decisionDetail } : {})
  }
}

export function confirmPlanAction(): BotAction {
  return buildAction({
    type: 'confirm_plan',
    label: '确认并开始执行',
    recommended: true
  })
}

export function rerunTaskAction(taskId: string): BotAction {
  return buildAction({
    type: 'rerun_task',
    label: '素材已补齐，继续执行',
    recommended: true,
    taskId
  })
}

export function cancelTaskAction(taskId: string, label = '跳过这项任务'): BotAction {
  return buildAction({ type: 'cancel_task', label, taskId })
}

export function openTaskAction(taskId: string, label = '查看任务'): BotAction {
  return buildAction({ type: 'open_task', label, taskId })
}

export function approvePublishAction(approvalId: string): BotAction {
  return buildAction({ type: 'approve_publish', label: '批准发布', recommended: true, approvalId })
}

export function rejectPublishAction(approvalId: string): BotAction {
  return buildAction({ type: 'reject_publish', label: '驳回', approvalId })
}

export function resumeAction(): BotAction {
  return buildAction({ type: 'resume', label: '恢复执行', recommended: true })
}

export function approveRetroAction(): BotAction {
  return buildAction({ type: 'approve_retro', label: '确认复盘', recommended: true })
}

export function rejectRetroAction(): BotAction {
  return buildAction({ type: 'reject_retro', label: '需要修改' })
}

/** 管家决策卡的选项动作：选择写到 approvalId 对应的决策记录上，由宿主统一裁决。 */
export function chooseDecisionAction(
  approvalId: string,
  option: ManagerDecisionOption,
  recommended = option.recommended === true
): BotAction {
  return buildAction({
    type: 'choose_decision',
    label: option.label,
    recommended,
    approvalId,
    decisionKey: option.key,
    decisionDetail: option.detail ?? null
  })
}

export interface AppendBotMessageInput {
  projectId: string
  kind: BotMessageKind
  text: string
  plan?: PlanPreview | null
  preFlight?: BotPreFlightIssue[]
  actions?: BotAction[]
  taskId?: string | null
  runId?: string | null
  /** kind === 'retro' 时指向对应的复盘报告 */
  retrospectiveId?: string | null
  /** 由外部 Agent 生成时写“Agent · 模型”；内置规则生成的消息不传（null） */
  generatedBy?: string | null
  audience?: MessageAudience
  sourceMessageId?: string | null
  /** 投影到项目群时引用的用户消息；缺省沿用本回合的 replyToId */
  replyToId?: string | null
}

export interface AppendManagerMessageInput extends AppendBotMessageInput {
  role?: 'user' | 'bot'
  audience: MessageAudience
}

function kindAudienceFloor(kind: BotMessageKind, taskRestricted: boolean): MessageAudience {
  if (kind === 'needs_you' || taskRestricted) return 'control'
  return 'team'
}

function taskIsRestricted(store: AdeStore, taskId: string | null | undefined): boolean {
  if (!taskId) return false
  return Boolean(getWorkOrderTaskLink(store, taskId))
}

function sourceAudience(store: AdeStore, sourceMessageId: string | null | undefined): MessageAudience | null {
  if (!sourceMessageId) return null
  const bot = store.getBotMessage(sourceMessageId)
  if (bot) return parseMessageAudience(bot.audience, 'private')
  const team = store.db.prepare('SELECT audience FROM team_messages WHERE id = ?').get(sourceMessageId) as
    | { audience?: string }
    | undefined
  if (!team) return null
  return team.audience === 'control' || team.audience === 'private' || team.audience === 'team'
    ? team.audience
    : null
}

export function resolveManagerWriteAudience(
  store: AdeStore,
  input: {
    projectId: string
    kind: BotMessageKind
    taskId?: string | null
    audience?: MessageAudience
    sourceMessageId?: string | null
  }
): MessageAudience {
  const floor = kindAudienceFloor(input.kind, taskIsRestricted(store, input.taskId))
  const turn = currentTurnAudience(input.projectId)
  const source = sourceAudience(store, input.sourceMessageId)
  let audience = input.audience ?? turn ?? floor
  audience = audienceAtLeast(audience, floor)
  if (source) audience = audienceAtLeast(audience, source)
  if (turn) audience = audienceAtLeast(audience, turn)
  return audience
}

/** 同一事务写入 bot_messages 与项目聊天指针。summary 只落 bot 行，由分隔线展示。 */
export function appendManagerMessage(store: AdeStore, input: AppendManagerMessageInput): BotMessage {
  const audience = resolveManagerWriteAudience(store, input)
  return withTransaction(store, () => {
    const message = store.createBotMessage({
      projectId: input.projectId,
      role: input.role ?? 'bot',
      kind: input.kind,
      text: input.text,
      plan: input.plan ?? null,
      preFlight: input.preFlight ?? [],
      actions: input.actions ?? [],
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      retrospectiveId: input.retrospectiveId ?? null,
      generatedBy: input.generatedBy ?? null,
      audience,
      conversationKey: projectConversationKey(input.projectId)
    })
    if (message.kind !== 'summary' && message.role === 'bot') {
      const replyToId = input.replyToId ?? currentTurnReplyToId(input.projectId)
      projectBotMessagesToTeam(store, input.projectId, [message], replyToId ? { replyToId } : undefined)
    }
    return message
  })
}

export function appendUserMessage(
  store: AdeStore,
  projectId: string,
  text: string,
  audience?: MessageAudience
): BotMessage {
  const resolved = audience ?? currentTurnAudience(projectId) ?? 'private'
  return store.createBotMessage({
    projectId,
    role: 'user',
    kind: 'text',
    text,
    audience: resolved,
    conversationKey: projectConversationKey(projectId)
  })
}

export function appendBotMessage(
  store: AdeStore,
  input: AppendBotMessageInput
): BotMessage {
  return appendManagerMessage(store, {
    ...input,
    audience: resolveManagerWriteAudience(store, input)
  })
}

export function appendBotText(
  store: AdeStore,
  projectId: string,
  text: string,
  actions?: BotAction[],
  generatedBy?: string | null,
  audience?: MessageAudience
): BotMessage {
  return appendBotMessage(store, { projectId, kind: 'text', text, actions, generatedBy, audience })
}

export function appendNeedsYou(
  store: AdeStore,
  projectId: string,
  input: { text: string; actions?: BotAction[]; taskId?: string | null; runId?: string | null; audience?: MessageAudience }
): BotMessage {
  const requested = input.audience ?? 'control'
  return appendBotMessage(store, {
    projectId,
    kind: 'needs_you',
    text: input.text,
    actions: input.actions ?? [],
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    audience: audienceAtLeast(requested, 'control')
  })
}

export type TeamTextActionIntent =
  | 'affirmation'
  | 'confirm_keyword'
  | 'pasted_action_json'
  | 'suggestion_or_discussion'

export interface TeamTextActionInspection {
  kind: TeamTextActionIntent
  /** 群文本永不直接触发确认/审批/付款/发布/验收；正式执行只走可信卡片按钮 */
  executesAction: false
  containsActionJson: boolean
  normalizedText: string
}

const AFFIRMATION_TEXT = /^(可以|行|好的?|嗯+|没问题|同意|ok(?:ay)?|yes)[!！。.,，\s]*$/i
const CONFIRM_KEYWORD_TEXT = /^(确认|确认计划|确认执行|确认并开始执行|按计划执行|开始执行吧?)[!！。.,，\s]*$/i
// 仅命中明确带审批/计划确认动作语义的 JSON 片段，避免误拦包含 { type: 'video' } / { action: 'play' } 等普通技术描述
const STRICT_ACTION_JSON_KEY_PATTERN =
  /["'](actionId|action_id|previewToken|preview_token|approvalId|approval_id|confirmPlan|confirm_plan)["']\s*:/i
const APPROVAL_BOOL_JSON_PATTERN =
  /["'](approve|approved|confirmed|confirm)["']\s*:\s*(true|false|1|"true"|"yes")/i
const ACTION_VERB_JSON_PATTERN =
  /["'](type|action|decision)["']\s*:\s*["'](confirm_plan|approve_publish|approve_budget|approve_cost|approve|approved|confirm|confirmed|reject|rejected|cancel_plan|execute_plan|apply_patch)["']/i

/** E5 §6.2：只分类与提示，不解析执行消息内 JSON，也不把“可以”当成确认回执。 */
export function inspectTeamTextForExecution(text: string): TeamTextActionInspection {
  const normalizedText = String(text ?? '').trim()
  const braceMatch = normalizedText.match(/\{[\s\S]*\}/)
  const jsonCandidate = braceMatch?.[0] ?? (normalizedText.startsWith('{') || normalizedText.startsWith('[') ? normalizedText : '')
  const containsActionJson = Boolean(
    jsonCandidate && (
      STRICT_ACTION_JSON_KEY_PATTERN.test(jsonCandidate) ||
      APPROVAL_BOOL_JSON_PATTERN.test(jsonCandidate) ||
      ACTION_VERB_JSON_PATTERN.test(jsonCandidate)
    )
  )
  if (containsActionJson) {
    return { kind: 'pasted_action_json', executesAction: false, containsActionJson: true, normalizedText }
  }
  if (AFFIRMATION_TEXT.test(normalizedText)) {
    return { kind: 'affirmation', executesAction: false, containsActionJson: false, normalizedText }
  }
  if (CONFIRM_KEYWORD_TEXT.test(normalizedText)) {
    return { kind: 'confirm_keyword', executesAction: false, containsActionJson: false, normalizedText }
  }
  return {
    kind: 'suggestion_or_discussion',
    executesAction: false,
    containsActionJson: false,
    normalizedText
  }
}
