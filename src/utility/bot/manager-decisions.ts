import { decideConfigurationPatch, runtimeConfigurationEligible } from './project-configuration-service'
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
import { isProjectMessageReadable } from '../db/team-collaboration'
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
import {
  addObligationLink,
  getObligationById,
  hasPendingDecision,
  markObligationClosed,
  markObligationInProgress,
  markObligationNeedsFollowup
} from '../db/manager-obligations'
import { getCostAuthorization } from '../db/cost-authorization'
import {
  authorizePendingTaskExecution,
  taskProposalDigest,
  getTaskExecutionAuthorization,
  revokeTaskExecutionAuthorization
} from '../db/task-execution-authorizations'
import { createMemberWorkTurn, setMemberWorkTurnDelegationMessage } from '../db/member-work-turns'
import { ensureDefaultTeam, recordManagerDelegationMessage } from '../db/team-collaboration'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { buildRuntimeCapabilityProfile } from '../runtime/runtime-capability-profile'
import { automaticRunAllowed } from './task-selection'
import { managerTaskStateVersion } from './manager-versions'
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
  obligationId?: string | null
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
  if(proposal.kind==='configuration_patch'){
    if(!proposal.proposalId||!/^[a-f0-9]{64}$/.test(proposal.digest)||!['approve','reject'].includes(proposal.decision))throw Error('配置提案凭据无效')
    return
  }
  if (proposal.kind === 'role_binding') {
    if (!(AGENT_ROLES as readonly string[]).includes(proposal.agentRole)) {
      throw new Error(`未知的角色：${String(proposal.agentRole)}`)
    }
    if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(proposal.runtimeId)) {
      throw new Error(`未知的执行引擎：${String(proposal.runtimeId)}`)
    }
    return
  }
  if (proposal.kind === 'confirm_lightweight_task') {
    if (!proposal.taskId.trim() || !proposal.authorizationId.trim() || !proposal.proposalHash.trim()) {
      throw new Error('confirm_lightweight_task 提案缺少必要字段')
    }
    return
  }
  if (proposal.kind === 'reject_lightweight_task') {
    if (!proposal.taskId.trim() || !proposal.authorizationId.trim()) {
      throw new Error('reject_lightweight_task 提案缺少必要字段')
    }
    return
  }
  throw new Error('不支持的决策提案类型')
}

export function isLightweightRuntimeCostAllowed(
  store: AdeStore,
  projectId: string,
  runtimeId: string
): boolean {
  const auth = getCostAuthorization(store, projectId)
  if (auth.status !== 'active') return false
  if (!auth.allowedRuntimeIds.includes(runtimeId)) return false
  if (auth.billingMode === 'pay_as_you_go') {
    return auth.extraSpendCapUsd > 0 && auth.perCallCap != null
  }
  return true
}

/** 角色绑定提案的宿主中文说明（不依赖模型自己写引擎/角色内部 id）。 */
export function describeRoleBindingProposal(proposal: Extract<ManagerApprovalProposal, { kind: 'role_binding' }>): string {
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
    const roleBindingProposal = raw.proposal?.kind === 'role_binding' ? raw.proposal : null
    const resolvedDetail = roleBindingProposal ? describeRoleBindingProposal(roleBindingProposal) : detail
    normalized.push({
      key,
      label: roleBindingProposal
        ? `切换「${agentRoleLabel(roleBindingProposal.agentRole)}」到「${runtimeProviderLabel(roleBindingProposal.runtimeId)}」`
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
      if (!option.proposal || option.proposal.kind !== 'role_binding') continue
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
      ...(input.obligationId ? { obligationId: input.obligationId } : {}),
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
  /** Only supplied by trusted project chat BotAction handler; never from model or generic approval resolution. */
  configurationContext?:{projectId:string;messageId:string;health:()=>boolean}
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
  proposal: ManagerApprovalProposal,
  approvalId: string,
  actor: string
): ManagerDecisionEffect {
  validateProposal(proposal)
  if(proposal.kind==='configuration_patch')throw Error('配置提案仅能通过可信项目聊天裁决')
  if (proposal.kind === 'role_binding') {
    if(!runtimeConfigurationEligible(store,projectId,proposal.agentRole,proposal.runtimeId))throw Error('引擎尚未通过真实运行验证或项目费用授权，请重新核对；不修改绑定')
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

  if (proposal.kind === 'reject_lightweight_task') {
    const auth = getTaskExecutionAuthorization(store, proposal.authorizationId)
    if (!auth || auth.projectId !== projectId || auth.taskId !== proposal.taskId) {
      throw new Error('轻量任务执行授权记录不存在或不属于当前项目')
    }
    revokeTaskExecutionAuthorization(store, {
      authorizationId: auth.id,
      reason: proposal.mode === 'reply_only' ? 'CEO 选择仅在群聊回复' : 'CEO 取消轻量任务提案'
    })
    const task = store.getTask(proposal.taskId)
    if (task && task.projectId === projectId && task.status !== 'cancelled' && task.status !== 'done') {
      store.transitionTask({
        taskId: task.id,
        toStatus: 'cancelled',
        actor,
        reason: proposal.mode === 'reply_only' ? 'CEO 选择仅回复不建任务' : 'CEO 取消任务提案'
      })
    }
    if (task?.obligationId) {
      if (proposal.mode === 'cancel') {
        markObligationClosed(store, task.obligationId, undefined, 'CEO 取消任务提案')
      } else {
        markObligationNeedsFollowup(store, task.obligationId)
      }
    }
    return {
      kind: 'reject_lightweight_task',
      taskId: proposal.taskId,
      authorizationId: auth.id,
      mode: proposal.mode
    }
  }

  // confirm_lightweight_task：在确认提交事务内完整复验版本、摘要、成员、引擎、能力、预算与项目暂停态。
  const task = store.getTask(proposal.taskId)
  if (!task || task.projectId !== projectId) {
    throw new Error('待确认任务不存在或不属于当前项目')
  }
  if (task.status !== 'todo') {
    throw new Error(`待确认任务状态已变化（当前为 ${task.status}），无法确认`)
  }
  if (task.taskType === 'publish') {
    throw new Error('发布类任务不能通过轻量任务确认卡授权自动执行')
  }
  if (managerTaskStateVersion(task) !== proposal.expectedVersion) {
    throw new Error('任务内容或版本已变化，请让管家重新发起确认')
  }
  if (store.getBotState(projectId)?.paused) {
    throw new Error('项目已暂停，暂不能确认启动任务')
  }
  const auth = getTaskExecutionAuthorization(store, proposal.authorizationId)
  if (!auth || auth.projectId !== projectId || auth.taskId !== task.id) {
    throw new Error('任务执行授权记录不存在或不属于当前项目')
  }
  if (auth.status !== 'pending_confirmation' || auth.proposalHash !== proposal.proposalHash) {
    throw new Error('任务确认已失效或提案摘要不匹配，请让管家重新发起')
  }
  let meta: {
    memberId?: string | null
    sourceMessageId?: string | null
    instruction?: string
    expectedResult?: string
    obligationId?: string | null
    managerActionId?: string
    replyToConversation?: boolean
  } = {}
  try {
    meta = JSON.parse(auth.payloadJson || '{}') as typeof meta
  } catch {
    throw new Error('任务执行授权元数据损坏，无法确认')
  }
  const memberId = meta.memberId ?? task.assigneeMemberId
  if (!memberId) throw new Error('待确认任务缺少执行成员')
  if (memberId !== task.assigneeMemberId || !isProjectMessageReadable(store, projectId, task.sourceMessageId ?? '')) {
    throw new Error('任务成员已变更或来源消息不再对项目可见，请重新发起确认')
  }
  const recomputedHash = taskProposalDigest(task, !proposal.proposalHash.startsWith('v2:'))
  if (recomputedHash !== proposal.proposalHash) {
    throw new Error('任务提案内容已被修改（摘要不一致），请让管家重新发起确认')
  }

  const member = store.db
    .prepare("SELECT id, display_name, status, kind FROM team_members WHERE id = ? AND project_id = ?")
    .get(memberId, projectId) as { id?: string; display_name?: string; status?: string; kind?: string } | undefined
  if (!member?.id || String(member.status) !== 'active' || String(member.kind) !== 'agent') {
    throw new Error('原定执行成员已停用或不存在，请让管家更换成员后重新发起')
  }

  const resolvedRuntime = resolveMemberRuntimeForMember(store, { projectId, memberId })
  const runtimeId = task.execution?.runtimeId ?? resolvedRuntime.runtimeId
  if (!runtimeId) {
    throw new Error('执行成员当前没有可用的推理引擎，请先配置或更换引擎')
  }
  const profile = buildRuntimeCapabilityProfile(store, runtimeId)
  if (profile.verdict.member === 'unavailable' || profile.liveTest.status !== 'passed') {
    throw new Error(
      `引擎 ${runtimeId} 当前不可用或未通过有效交付实测（verdict=${profile.verdict.member}, liveTest=${profile.liveTest.status}）`
    )
  }
  if (!isLightweightRuntimeCostAllowed(store, projectId, runtimeId)) {
    throw new Error(`引擎 ${runtimeId} 当前不在项目费用授权范围内或预算不足，无法确认执行`)
  }
  const unblockedTask = { ...task, blockedReason: null }
  if (!automaticRunAllowed(store, unblockedTask)) {
    throw new Error(`任务「${task.title}」当前不满足自动执行条件，请检查引擎能力或执行契约`)
  }

  // 复验全部通过：清除待确认阻塞、写 authorized、建回合与群聊委派消息、更新义务状态。
  store.updateTask({ taskId: task.id, blockedReason: null, actor })
  authorizePendingTaskExecution(store, {
    authorizationId: auth.id,
    expectedProposalHash: proposal.proposalHash,
    grantedBy: 'ceo',
    requestId: approvalId,
    reason: 'CEO 确认轻量任务提案（已完成复验）'
  })

  const instruction = meta.instruction?.trim() || task.deliverable || task.title
  const expectedResult = meta.expectedResult?.trim() || task.deliverable || task.title
  const sourceMessageId = meta.sourceMessageId ?? task.sourceMessageId ?? null
  const obligationId = meta.obligationId ?? task.obligationId ?? null
  const managerActionId = meta.managerActionId ? `${meta.managerActionId}:confirmed` : `decision:${approvalId}`
  const replyToConversation = meta.replyToConversation !== false

  const team = ensureDefaultTeam(store, projectId)
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId,
    managerActionId,
    kind: 'task',
    taskId: task.id,
    title: task.title,
    instructionText: instruction,
    sourceMessageId,
    expectedResult,
    replyToConversation,
    obligationId,
    delegationMessageId: null
  })
  const delegationMsg = recordManagerDelegationMessage(store, {
    projectId,
    managerMemberId: team.manager.id,
    targetMemberId: memberId,
    sourceId: `member_work_turn:${turn.id}`,
    instruction,
    expectedResult,
    replyToId: sourceMessageId,
    taskId: task.id
  })
  setMemberWorkTurnDelegationMessage(store, turn.id, delegationMsg.id)
  if (obligationId) {
    addObligationLink(store, { projectId, obligationId, linkKind: 'delegation_message', linkRef: delegationMsg.id })
    addObligationLink(store, { projectId, obligationId, linkKind: 'member_turn', linkRef: turn.id })
    addObligationLink(store, { projectId, obligationId, linkKind: 'task', linkRef: task.id })
    markObligationInProgress(store, obligationId)
  }

  return {
    kind: 'confirm_lightweight_task',
    taskId: task.id,
    authorizationId: auth.id,
    turnId: turn.id,
    delegationMessageId: delegationMsg.id,
    obligationId: obligationId ?? ''
  }
}

export function formatDecisionEffectText(effect: ManagerDecisionEffect | null): string {
  if (!effect) return ''
  if(effect.kind==='configuration_patch')return effect.summary
  if (effect.kind === 'confirm_lightweight_task') {
    return `已授权并派发正式任务（${effect.taskId}）`
  }
  if (effect.kind === 'reject_lightweight_task') {
    return effect.mode === 'reply_only'
      ? `已取消正式任务提案（${effect.taskId}），改为仅在群聊回复`
      : `已取消正式任务提案（${effect.taskId}）`
  }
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

  const config=option.proposal?.kind==='configuration_patch'?option.proposal:null
  const sealedConfig=store.db.prepare("SELECT 1 FROM audit_logs WHERE project_id=? AND action='manager.configuration_proposed' AND json_extract(metadata_json,'$.approvalId')=?").get(approval.projectId,approval.id)
  if(sealedConfig&&(!config||option.key!==config.decision))throw Error('配置提案选项与原始冻结决策不一致')
  if(config&&(!input.configurationContext||input.configurationContext.projectId!==approval.projectId||input.configurationContext.messageId!==payload.messageId||input.actor!=='ceo'))throw Error('配置裁决必须来自当前项目的原始 CEO 聊天卡片')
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

  if (option.proposal && option.proposal.kind === 'role_binding') {
    validateProposal(option.proposal)
    const role = option.proposal.agentRole
    if (payload.bindingVersions?.[role] !== bindingVersion(store.getRuntimeBinding(role, approval.projectId))) {
      throw new Error('原引擎配置已变化或决策缺少配置快照，请让管家按当前配置重新发起决策')
    }
  }
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null
  const actor = input.actor?.trim() || 'ceo'
  const decidedAt = new Date().toISOString()

  const effect = config ? {kind:'configuration_patch' as const,...decideConfigurationPatch(store,{projectId:approval.projectId,approvalId:approval.id,proposalId:config.proposalId,digest:config.digest,decision:config.decision,cardDetail:payload.detail,health:input.configurationContext?.health})} : option.proposal
    ? applyDecisionProposal(store, approval.projectId, option.proposal, approval.id, actor)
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
      if (effect?.kind === 'confirm_lightweight_task') {
        markObligationInProgress(store, obligation.id)
      } else if (!hasPendingDecision(store, obligation)) {
        markObligationNeedsFollowup(store, obligation.id)
      }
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
