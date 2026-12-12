import type {
  BotAction,
  BotActionType,
  BotMessage,
  BotMessageKind,
  BotPreFlightIssue,
  PlanPreview
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { newId } from '../db/store-shared'

export interface BuildActionInput {
  type: BotActionType
  label: string
  recommended?: boolean
  taskId?: string | null
  approvalId?: string | null
}

export function buildAction(input: BuildActionInput): BotAction {
  return {
    id: newId(input.type),
    label: input.label,
    recommended: input.recommended ?? false,
    type: input.type,
    taskId: input.taskId ?? null,
    approvalId: input.approvalId ?? null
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
}

export function appendUserMessage(store: AdeStore, projectId: string, text: string): BotMessage {
  return store.createBotMessage({ projectId, role: 'user', kind: 'text', text })
}

export function appendBotMessage(
  store: AdeStore,
  input: AppendBotMessageInput
): BotMessage {
  return store.createBotMessage({
    projectId: input.projectId,
    role: 'bot',
    kind: input.kind,
    text: input.text,
    plan: input.plan ?? null,
    preFlight: input.preFlight ?? [],
    actions: input.actions ?? [],
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    retrospectiveId: input.retrospectiveId ?? null,
    generatedBy: input.generatedBy ?? null
  })
}

export function appendBotText(
  store: AdeStore,
  projectId: string,
  text: string,
  actions?: BotAction[],
  generatedBy?: string | null
): BotMessage {
  return appendBotMessage(store, { projectId, kind: 'text', text, actions, generatedBy })
}

export function appendNeedsYou(
  store: AdeStore,
  projectId: string,
  input: { text: string; actions?: BotAction[]; taskId?: string | null; runId?: string | null }
): BotMessage {
  return appendBotMessage(store, {
    projectId,
    kind: 'needs_you',
    text: input.text,
    actions: input.actions ?? [],
    taskId: input.taskId ?? null,
    runId: input.runId ?? null
  })
}
