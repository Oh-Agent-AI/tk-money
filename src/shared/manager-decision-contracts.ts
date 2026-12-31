import type { ProjectConfigurationDomain } from './project-configuration'
/**
 * 管家决策卡（ZCode 式 pending interaction）的共享契约。
 *
 * 一次决策是一等持久化记录（approvals 表 kind = manager_decision）：
 * - 请求带结构化选项（key / label / detail / recommended / 可选宿主执行 proposal）；
 * - 消息卡片锚定到一条 needs_you 消息，动作只是选项的投影（approvalId + decisionKey）；
 * - 第一次裁决为准；宿主把选择、备注与执行结果写回 payload_json.response，并唤醒管家。
 */
import type { AgentRole } from './contracts'
import type { RuntimeProviderId } from './runtime-descriptors'

export const MANAGER_DECISION_APPROVAL_KIND = 'manager_decision' as const

/** 选项可携带的结构化变更：CEO 选中该项后由宿主执行。 */
export type ManagerApprovalProposal =
  | { kind:'configuration_patch';proposalId:string;digest:string;decision:'approve'|'reject' }
  | {
      kind: 'role_binding'
      agentRole: AgentRole
      runtimeId: RuntimeProviderId
    }
  | {
      kind: 'confirm_lightweight_task'
      taskId: string
      authorizationId: string
      proposalHash: string
      expectedVersion: number
    }
  | {
      kind: 'reject_lightweight_task'
      taskId: string
      authorizationId: string
      mode: 'reply_only' | 'cancel'
    }

export interface ManagerDecisionOption {
  /** 选项稳定 key（同一决策内唯一） */
  key: string
  /** 按钮上的动作名称（中文，写清动作与对象） */
  label: string
  /** 选项说明：影响、代价、后果（界面显示在选项下方） */
  detail?: string
  /** 推荐项（界面主按钮样式） */
  recommended?: boolean
  /** 选中该选项后由宿主执行的结构化变更；只记录选择时省略 */
  proposal?: ManagerApprovalProposal
}

export interface RequestDecisionPayload {
  subject: string
  detail: string
  options: ManagerDecisionOption[]
  /** 成员提问升级时关联原 questionId */
  questionId?: string
}

export interface RequestApprovalPayload {
  subject: string
  detail: string
  proposal?: ManagerApprovalProposal
}

export type ManagerDecisionKind = 'request_decision' | 'request_approval'

export type ManagerDecisionEffect =
  | {kind:'configuration_patch';domain:ProjectConfigurationDomain;summary:string;receiptId:string;decision:'approve'|'reject'}
  | {
      kind: 'role_binding'
      agentRole: AgentRole
      runtimeId: RuntimeProviderId
      from: string
      to: string
    }
  | {
      kind: 'confirm_lightweight_task'
      taskId: string
      authorizationId: string
      turnId: string
      delegationMessageId: string
      obligationId: string
    }
  | {
      kind: 'reject_lightweight_task'
      taskId: string
      authorizationId: string
      mode: 'reply_only' | 'cancel'
    }

export interface ManagerDecisionResponse {
  optionKey: string
  optionLabel: string
  optionDetail?: string
  note: string | null
  decidedAt: string
  actor: string
  effect: ManagerDecisionEffect | null
}

export interface ManagerDecisionApprovalPayload {
  v: 1
  decisionKind: ManagerDecisionKind
  /** 仅宿主写入，按角色保存制卡时的绑定版本，旧卡缺失时拒绝执行变更。 */
  bindingVersions?: Partial<Record<AgentRole, string>>
  obligationId?: string
  managerActionId: string
  reason: string
  subject: string
  detail: string
  options: ManagerDecisionOption[]
  messageId?: string | null
  response?: ManagerDecisionResponse
  /** 选中选项的 proposal 在执行前缓存，便于对账时还原原始请求（不来自模型） */
  selectedProposal?: ManagerApprovalProposal | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseProposal(raw: unknown): ManagerApprovalProposal | undefined | null {
  if (raw == null) return undefined
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null
  if(raw.kind==='configuration_patch'){
    if(typeof raw.proposalId!=='string'||typeof raw.digest!=='string'||!/^[a-f0-9]{64}$/.test(raw.digest)||(raw.decision!=='approve'&&raw.decision!=='reject'))return null
    return {kind:'configuration_patch',proposalId:raw.proposalId,digest:raw.digest,decision:raw.decision}
  }
  if (raw.kind === 'role_binding') {
    if (typeof raw.agentRole !== 'string' || typeof raw.runtimeId !== 'string') return null
    return {
      kind: 'role_binding',
      agentRole: raw.agentRole as AgentRole,
      runtimeId: raw.runtimeId as RuntimeProviderId
    }
  }
  if (raw.kind === 'confirm_lightweight_task') {
    if (
      typeof raw.taskId !== 'string' ||
      typeof raw.authorizationId !== 'string' ||
      typeof raw.proposalHash !== 'string' ||
      typeof raw.expectedVersion !== 'number'
    ) {
      return null
    }
    return {
      kind: 'confirm_lightweight_task',
      taskId: raw.taskId,
      authorizationId: raw.authorizationId,
      proposalHash: raw.proposalHash,
      expectedVersion: raw.expectedVersion
    }
  }
  if (raw.kind === 'reject_lightweight_task') {
    if (
      typeof raw.taskId !== 'string' ||
      typeof raw.authorizationId !== 'string' ||
      (raw.mode !== 'reply_only' && raw.mode !== 'cancel')
    ) {
      return null
    }
    return {
      kind: 'reject_lightweight_task',
      taskId: raw.taskId,
      authorizationId: raw.authorizationId,
      mode: raw.mode
    }
  }
  return null
}

/** 解析决策卡审批记录的负载；形状不完整返回 null（不当作可执行决策）。 */
export function parseManagerDecisionApprovalPayload(
  payloadJson: string | null | undefined
): ManagerDecisionApprovalPayload | null {
  if (!payloadJson) return null
  let raw: unknown
  try {
    raw = JSON.parse(payloadJson) as unknown
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.v !== 1) return null
  if (raw.decisionKind !== 'request_decision' && raw.decisionKind !== 'request_approval') return null
  if (typeof raw.subject !== 'string' || typeof raw.detail !== 'string') return null
  if (typeof raw.managerActionId !== 'string') return null
  if (typeof raw.reason !== 'string') return null
  if (!Array.isArray(raw.options)) return null
  const options: ManagerDecisionOption[] = []
  const seen = new Set<string>()
  for (const item of raw.options) {
    if (!isRecord(item)) return null
    if (typeof item.key !== 'string' || !item.key.trim()) return null
    if (typeof item.label !== 'string' || !item.label.trim()) return null
    if (seen.has(item.key)) return null
    seen.add(item.key)
    if (item.detail !== undefined && typeof item.detail !== 'string') return null
    if (item.recommended !== undefined && typeof item.recommended !== 'boolean') return null
    const proposal = parseProposal(item.proposal)
    if (proposal === null) return null
    options.push({
      key: item.key,
      label: item.label,
      ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
      ...(typeof item.recommended === 'boolean' ? { recommended: item.recommended } : {}),
      ...(proposal ? { proposal } : {})
    })
  }
  if (options.length === 0) return null

  let response: ManagerDecisionResponse | undefined
  if (raw.response !== undefined) {
    if (!isRecord(raw.response)) return null
    const r = raw.response
    if (typeof r.optionKey !== 'string' || typeof r.optionLabel !== 'string') return null
    if (typeof r.decidedAt !== 'string' || typeof r.actor !== 'string') return null
    const effectRaw = r.effect
    let effect: ManagerDecisionEffect | null = null
    if (effectRaw != null) {
      if (!isRecord(effectRaw) || typeof effectRaw.kind !== 'string') return null
      if(effectRaw.kind==='configuration_patch'){
        if(!['night_shift','runtime_binding','manager_policy'].includes(String(effectRaw.domain))||typeof effectRaw.summary!=='string'||typeof effectRaw.receiptId!=='string'||(effectRaw.decision!=='approve'&&effectRaw.decision!=='reject'))return null
        effect={kind:'configuration_patch',domain:effectRaw.domain as ProjectConfigurationDomain,summary:effectRaw.summary,receiptId:effectRaw.receiptId,decision:effectRaw.decision}
      } else if (effectRaw.kind === 'role_binding') {
        if (
          typeof effectRaw.agentRole !== 'string' ||
          typeof effectRaw.runtimeId !== 'string' ||
          typeof effectRaw.from !== 'string' ||
          typeof effectRaw.to !== 'string'
        ) {
          return null
        }
        effect = {
          kind: 'role_binding',
          agentRole: effectRaw.agentRole as AgentRole,
          runtimeId: effectRaw.runtimeId as RuntimeProviderId,
          from: effectRaw.from,
          to: effectRaw.to
        }
      } else if (effectRaw.kind === 'confirm_lightweight_task') {
        if (
          typeof effectRaw.taskId !== 'string' ||
          typeof effectRaw.authorizationId !== 'string' ||
          typeof effectRaw.turnId !== 'string' ||
          typeof effectRaw.delegationMessageId !== 'string' ||
          typeof effectRaw.obligationId !== 'string'
        ) {
          return null
        }
        effect = {
          kind: 'confirm_lightweight_task',
          taskId: effectRaw.taskId,
          authorizationId: effectRaw.authorizationId,
          turnId: effectRaw.turnId,
          delegationMessageId: effectRaw.delegationMessageId,
          obligationId: effectRaw.obligationId
        }
      } else if (effectRaw.kind === 'reject_lightweight_task') {
        if (
          typeof effectRaw.taskId !== 'string' ||
          typeof effectRaw.authorizationId !== 'string' ||
          (effectRaw.mode !== 'reply_only' && effectRaw.mode !== 'cancel')
        ) {
          return null
        }
        effect = {
          kind: 'reject_lightweight_task',
          taskId: effectRaw.taskId,
          authorizationId: effectRaw.authorizationId,
          mode: effectRaw.mode
        }
      } else {
        return null
      }
    }
    response = {
      optionKey: r.optionKey,
      optionLabel: r.optionLabel,
      ...(typeof r.optionDetail === 'string' ? { optionDetail: r.optionDetail } : {}),
      note: typeof r.note === 'string' ? r.note : null,
      decidedAt: r.decidedAt,
      actor: r.actor,
      effect
    }
  }

  const selectedProposal = parseProposal(raw.selectedProposal)
  if (selectedProposal === null) return null

  return {
    v: 1,
    decisionKind: raw.decisionKind,
    ...(isRecord(raw.bindingVersions) ? { bindingVersions: raw.bindingVersions as Partial<Record<AgentRole, string>> } : {}),
    ...(typeof raw.obligationId === 'string' ? { obligationId: raw.obligationId } : {}),
    managerActionId: raw.managerActionId,
    reason: raw.reason,
    subject: raw.subject,
    detail: raw.detail,
    options,
    ...(typeof raw.messageId === 'string' || raw.messageId === null
      ? { messageId: raw.messageId }
      : {}),
    ...(response ? { response } : {}),
    ...(selectedProposal ? { selectedProposal } : {})
  }
}
