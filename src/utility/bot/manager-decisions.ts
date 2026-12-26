/**
 * 管家决策卡（ZCode 式 pending interaction）的宿主实现。
 *
 * 与 ZCode 的对应关系：
 * - 决策请求 = 一条 approvals 记录（kind = manager_decision），带 interactionId(id)、
 *   锚点（chat messageId / taskId）、创建时间与结构化 options；卡片只是它的投影。
 * - 选项动作 = choose_decision（approvalId + decisionKey）；宿主不信任界面传来的自由文本。
 * - 响应 = 第一次选中的 optionKey + 可选备注；宿主在同一事务里执行该选项的结构化 proposal、
 *   把 response 写回 payload_json、写审计，并投递 decision_resolved 事件把结果交还管家。
 */
import { createHash } from 'node:crypto'
import type { Approval, AgentRole, BotMessage } from '../../shared/contracts'
import { AGENT_ROLES } from '../../shared/contracts'
import { agentRoleLabel } from '../../shared/agent-role-label'
import {
  MANAGER_DECISION_APPROVAL_KIND,
  parseManagerDecisionApprovalPayload,
  type ManagerApprovalProposal,
  type ManagerDecisionApprovalPayload,
  type ManagerDecisionEffect,
  type ManagerDecisionKind,
  type ManagerDecisionOption,
  type ManagerDecisionResponse
} from '../../shared/manager-decision-contracts'
import { RUNTIME_PROVIDER_IDS, runtimeProviderLabel } from '../../shared/runtime-descriptors'
import {
  createApproval,
  getApproval,
  mergeApprovalPayload,
  resolveApproval
} from '../db/approvals'
import { getObligationById, hasPendingDecision, markObligationNeedsFollowup } from '../db/manager-obligations'
import { enqueueManagerEvent } from '../db/manager-events'
import { getManagerSettings } from '../db/manager-policy'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { appendNeedsYou, chooseDecisionAction, openTaskAction } from './messages'

export { MANAGER_DECISION_APPROVAL_KIND } from '../../shared/manager-decision-contracts'

export const MANAGER_DECISION_OPTION_MIN = 2
export const MANAGER_DECISION_OPTION_MAX = 4

export interface CreateManagerDecisionCardInput {
  store: AdeStore
  projectId: string
  taskId: string | null
  decisionKind: ManagerDecisionKind
  subject: string
  detail: string
  reason: string
  options: readonly ManagerDecisionOption[]
  managerActionId: string
}

export interface CreateManagerDecisionCardResult {
  approval: Approval
  message: BotMessage
}

function bindingVersion(binding: ReturnType<AdeStore['getRuntimeBinding']>): string {
  // 包括来源、更新时间和模型配置，审批负载不需要保存整份绑定。
  return createHash('sha256').update(JSON.stringify(binding)).digest('hex')
}

function normalizeSubject(subject: string): string {
  return subject.replace(/\s+/g, ' ').trim()
}

function validateProposal(proposal: ManagerApprovalProposal | undefined): void {
  if (!proposal) return
  if ((proposal as { kind?: unknown }).kind !== 'role_binding') {
    throw new Error('不支持的决策提案类型')
  }
  if (!(AGENT_ROLES as readonly string[]).includes(proposal.agentRole)) {
    throw new Error(`未知的角色：${String(proposal.agentRole)}`)
  }
  if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(proposal.runtimeId)) {
    throw new Error(`未知的执行引擎：${String(proposal.runtimeId)}`)
  }
}

/** 角色绑定提案的宿主中文说明（不依赖模型自己写引擎/角色内部 id）。 */
export function describeRoleBindingProposal(proposal: ManagerApprovalProposal): string {
  return `将「${agentRoleLabel(proposal.agentRole)}」角色的执行引擎切换为「${runtimeProviderLabel(proposal.runtimeId)}」；只影响执行引擎绑定，不改目标、预算或对外发布。`
}

/** 校验并规范化选项：2–4 个、key 唯一、带 proposal 的补齐宿主中文说明。 */
export function normalizeDecisionOptions(
  options: readonly ManagerDecisionOption[]
): ManagerDecisionOption[] {
  if (options.length < MANAGER_DECISION_OPTION_MIN || options.length > MANAGER_DECISION_OPTION_MAX) {
    throw new Error(
      `决策选项必须是 ${MANAGER_DECISION_OPTION_MIN}–${MANAGER_DECISION_OPTION_MAX} 个（当前 ${options.length} 个）`
    )
  }
  const seen = new Set<string>()
  const normalized: ManagerDecisionOption[] = []
  for (const raw of options) {
    const key = raw.key.trim()
    const label = raw.label.trim()
    if (!key) throw new Error('决策选项缺少 key')
    if (key.length > 64) throw new Error(`决策选项 key 过长：${key}`)
    if (seen.has(key)) throw new Error(`决策选项 key 重复：${key}`)
    seen.add(key)
    if (!label) throw new Error(`决策选项 ${key} 缺少 label`)
    if (label.length > 80) throw new Error(`决策选项 ${key} 的 label 过长`)
    const detail = typeof raw.detail === 'string' && raw.detail.trim()
      ? raw.detail.trim()
      : undefined
    validateProposal(raw.proposal)
    // 两个界面共用此投影。带副作用的按钮和说明都由宿主生成。
    const resolvedDetail = raw.proposal ? describeRoleBindingProposal(raw.proposal) : detail
    normalized.push({
      key,
      label: raw.proposal
        ? `切换「${agentRoleLabel(raw.proposal.agentRole)}」到「${runtimeProviderLabel(raw.proposal.runtimeId)}」`
        : label,
      ...(resolvedDetail ? { detail: resolvedDetail } : {}),
      ...(raw.recommended === true ? { recommended: true } : {}),
      ...(raw.proposal ? { proposal: raw.proposal } : {})
    })
  }
  return normalized
}

/**
 * 创建一张决策卡：先落 approvals 记录，再写 needs_you 消息与选项动作，最后把消息 id 写回记录。
 * 消息正文第一行是 subject（卡片作为标题渲染），其后是 detail 与理由。
 */
export function createManagerDecisionCard(
  input: CreateManagerDecisionCardInput
): CreateManagerDecisionCardResult {
  const { store, projectId, taskId, decisionKind, reason, managerActionId } = input
  const subject = normalizeSubject(input.subject)
  if (!subject) throw new Error('决策缺少 subject')
  if (subject.length > 200) throw new Error('决策 subject 过长')
  const detail = input.detail.trim()
  const options = normalizeDecisionOptions(input.options)
  const reviewerReason = reason.trim() || '需要 CEO 决策'

  return withTransaction(store, () => {
    const bindingVersions: ManagerDecisionApprovalPayload['bindingVersions'] = {}
    for (const option of options) {
      if (!option.proposal) continue
      const { agentRole, runtimeId } = option.proposal
      const before = store.getRuntimeBinding(agentRole, projectId)
      bindingVersions[agentRole] = bindingVersion(before)
      option.detail = `本项目「${agentRoleLabel(agentRole)}」角色的执行引擎：${runtimeProviderLabel(before.runtimeId)} → 「${runtimeProviderLabel(runtimeId)}」。` +
        (before.runtimeId === runtimeId ? '保留当前模型和推理强度。' : '后续调用将使用新引擎的默认模型和推理强度。')
    }
    const payload: ManagerDecisionApprovalPayload = {
      bindingVersions,
      v: 1,
      decisionKind,
      managerActionId,
      reason: reviewerReason,
      subject,
      detail,
      options
    }
    const approval = createApproval(store, {
      projectId,
      taskId,
      kind: MANAGER_DECISION_APPROVAL_KIND,
      title: subject,
      detail,
      payloadJson: JSON.stringify(payload)
    })
    const actions = options.map((option) => chooseDecisionAction(approval.id, option))
    if (taskId) actions.push(openTaskAction(taskId))
    const message = appendNeedsYou(store, projectId, {
      text: `${subject}\n${detail}\n理由：${reviewerReason}`,
      actions,
      taskId
    })
    const updated = mergeApprovalPayload(store, approval.id, { messageId: message.id }) ?? approval
    return { approval: updated, message }
  })
}

export interface RespondManagerDecisionInput {
  approvalId: string
  optionKey: string
  note?: string | null
  actor?: string
}

export interface RespondManagerDecisionResult {
  approval: Approval
  response: ManagerDecisionResponse
  eventEnqueued: boolean
  alreadyDecided: boolean
  subject: string
  detail: string
}

function applyDecisionProposal(
  store: AdeStore,
  projectId: string,
  proposal: ManagerApprovalProposal
): ManagerDecisionEffect {
  validateProposal(proposal)
  if (proposal.kind !== 'role_binding') {
    throw new Error('不支持的决策提案类型')
  }
  const before = store.getRuntimeBinding(proposal.agentRole, projectId)
  const updated = store.setRuntimeBinding({
    projectId,
    agentRole: proposal.agentRole,
    runtimeId: proposal.runtimeId,
    modelOverride: before.runtimeId === proposal.runtimeId ? before.modelOverride : null,
    effort: before.runtimeId === proposal.runtimeId ? before.effort : null
  })
  return {
    kind: 'role_binding',
    agentRole: proposal.agentRole,
    runtimeId: proposal.runtimeId,
    from: before.runtimeId,
    to: updated.runtimeId
  }
}

export function formatDecisionEffectText(effect: ManagerDecisionEffect | null): string {
  if (!effect) return ''
  if (effect.kind !== 'role_binding') return ''
  if (effect.from === effect.to) {
    return `「${agentRoleLabel(effect.agentRole)}」角色执行引擎保持「${runtimeProviderLabel(effect.to)}」`
  }
  return `「${agentRoleLabel(effect.agentRole)}」角色执行引擎从「${runtimeProviderLabel(effect.from)}」切换为「${runtimeProviderLabel(effect.to)}」`
}

/**
 * 统一裁决入口（聊天决策卡动作与「待你处理」共用）：
 * 第一次选择为准；同一选项重复提交幂等返回原结果，改判与未知选项被拒。
 * 选中项带 proposal 时在同一事务里执行；裁决与执行结果随 decision_resolved 事件交还管家。
 */
export function respondManagerDecision(
  store: AdeStore,
  input: RespondManagerDecisionInput
): RespondManagerDecisionResult {
  return withTransaction(store, () => resolveDecisionInTransaction(store, input))
}

function resolveDecisionInTransaction(
  store: AdeStore,
  input: RespondManagerDecisionInput
): RespondManagerDecisionResult {
  const approval = getApproval(store, input.approvalId)
  if (!approval) throw new Error(`决策记录不存在：${input.approvalId}`)
  if (approval.kind !== MANAGER_DECISION_APPROVAL_KIND) {
    throw new Error('该记录不是管家决策卡')
  }
  const payload = parseManagerDecisionApprovalPayload(approval.payloadJson)
  if (!payload) throw new Error('决策记录损坏，无法裁决')

  const optionKey = input.optionKey.trim()
  const option = payload.options.find((item) => item.key === optionKey)
  if (!option) {
    throw new Error(
      `决策「${payload.subject}」没有选项「${optionKey}」；可选：${payload.options.map((item) => item.key).join(' / ')}`
    )
  }

  if (approval.status !== 'pending') {
    if (approval.status === 'resolved') {
      const existingResponse = payload.response
      if (existingResponse && existingResponse.optionKey === optionKey) {
        return {
          approval,
          response: existingResponse,
          eventEnqueued: false,
          alreadyDecided: true,
          subject: payload.subject,
          detail: payload.detail
        }
      }
      throw new Error(
        `该决策已裁决为「${existingResponse?.optionLabel ?? '其他选项'}」，不能改判；如需变更请让管家重新发起`
      )
    }
    if (approval.status === 'invalidated') {
      throw new Error(
        `该决策已失效${approval.invalidatedReason ? `（${approval.invalidatedReason}）` : ''}，请让管家重新发起`
      )
    }
    throw new Error('该决策已裁决，不能重复裁决')
  }

  if (option.proposal) {
    validateProposal(option.proposal)
    const role = option.proposal.agentRole
    if (payload.bindingVersions?.[role] !== bindingVersion(store.getRuntimeBinding(role, approval.projectId))) {
      throw new Error('原引擎配置已变化或决策缺少配置快照，请让管家按当前配置重新发起决策')
    }
  }
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null
  const actor = input.actor?.trim() || 'ceo'
  const decidedAt = new Date().toISOString()

  const effect = option.proposal
    ? applyDecisionProposal(store, approval.projectId, option.proposal)
    : null
  const response: ManagerDecisionResponse = {
    optionKey: option.key,
    optionLabel: option.label,
    ...(option.detail ? { optionDetail: option.detail } : {}),
    note,
    decidedAt,
    actor,
    effect
  }
  resolveApproval(store, approval.id, 'resolved', note ?? undefined)
  mergeApprovalPayload(store, approval.id, {
    response,
    ...(option.proposal ? { selectedProposal: option.proposal } : {})
  })
  store.recordActivity({
    projectId: approval.projectId,
    taskId: approval.taskId,
    actor,
    action: 'manager.decision_resolved',
    eventType: 'manager_decision_resolved',
    decision: 'allowed',
    reason: `决策「${payload.subject}」选择「${option.label}」${
      effect ? `：${formatDecisionEffectText(effect)}` : ''
    }`,
    metadata: {
      approvalId: approval.id,
      messageId: payload.messageId ?? null,
      decisionKind: payload.decisionKind,
      managerActionId: payload.managerActionId,
      optionKey: option.key,
      optionLabel: option.label,
      note,
      effect
    }
  })

  if (payload.obligationId) {
    const obligation = getObligationById(store, payload.obligationId)
    if (obligation?.projectId === approval.projectId && obligation.state === 'waiting_ceo') {
      if (!hasPendingDecision(store, obligation)) markObligationNeedsFollowup(store, obligation.id)
    }
  }
  let eventEnqueued = false
  if (getManagerSettings(store, approval.projectId).enabled) {
    const enqueued = enqueueManagerEvent(
      store,
      approval.projectId,
      {
        eventId: `decision_resolved:${approval.id}`,
        type: 'decision_resolved',
        ref: approval.id,
        occurredAt: decidedAt,
        stateVersion: 0
      },
      {
        decisionId: approval.id,
        obligationId: payload.obligationId,
        decisionKind: payload.decisionKind,
        managerActionId: payload.managerActionId,
        messageId: payload.messageId ?? null,
        taskId: approval.taskId,
        subject: payload.subject,
        detail: payload.detail,
        optionKey: option.key,
        optionLabel: option.label,
        optionDetail: option.detail ?? null,
        note,
        effect: response.effect,
        decidedAt,
        actor
      },
      decidedAt
    )
    eventEnqueued = enqueued.inserted
  }

  return {
    approval: getApproval(store, approval.id)!,
    response,
    eventEnqueued,
    alreadyDecided: false,
    subject: payload.subject,
    detail: payload.detail
  }
}
