import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentSession } from '../../shared/contracts'
import {
  decideExecutionAuthorization,
  type ExecutionActionRequest,
  type ExecutionAuthorizationDecision,
  type ExecutionGrant,
  type ExecutionResourceContext
} from '../../shared/execution-authorization'
import type { AdeStore } from '../db/store'
import {
  buildSessionExecutionAuthorization,
  recordExecutionAuthorizationAudit
} from '../guardrails/execution-authorization-context'
import {
  ADE_BOT_EXCLUDED_TASK_TOOLS,
  isAdeBotToolName,
  isAdeBotWorkflowToolName
} from './bot-tools'
import { isTeamMcpToolName, resolveMcpTeamPrincipal } from './team-tools'

/**
 * REL-04: every ADE MCP tool call is decided by the single REL-03 entry
 * (decideExecutionAuthorization). This module only assembles the host-bound
 * context/grant from host state; it does not add a second Grant/Permission
 * evaluation branch.
 */
export interface AdeMcpSessionRuntimeState {
  session: AgentSession
  /**
   * turnId 是宿主当前回合记录的回合 id（spec 管家动作化 §5.3）：宿主 MCP 服务按
   * （会话，回合）记账工具调用并设每回合上限；可选是为了直接构造状态的旧调用方。
   */
  activeTurn: { runId: string | null; aborted: boolean; turnId?: string | null } | null
  capabilityPassport: AgentCapabilitySnapshot | null
  workspaceRoot: string | null
  stopBlocked: boolean
}

export interface AdeMcpAuthorizationResult {
  decision: ExecutionAuthorizationDecision
  context: ExecutionResourceContext | null
  grant: ExecutionGrant | null
}

/**
 * 管家动作化（spec §7.4）的工具可见范围：管家级工具只对管家对话的会话
 * （session.surface === 'bot'）开放，且宿主登记了执行器才算真实可用；
 * Workflow 管家工具（05D D4）还要 ADE_WORKFLOW_KIT_TOOLS 开关打开（默认关闭），
 * 开关只管这四个工具对管家对话的可见性，不改变任何旧工具的含义；
 * 写类的三个任务级工具不进管家对话。面板会话与任务运行的会话完全不变。
 * 拒绝理由写给模型看，并随裁决一起进审计。
 */
export function adeMcpToolVisibility(input: {
  toolName: string
  state: AdeMcpSessionRuntimeState | null
  botToolsRegistered: boolean
  /** 05D D4：Workflow 管家工具的开关（ADE_WORKFLOW_KIT_TOOLS）当前是否打开 */
  workflowToolsRegistered?: boolean
  /** E4 团队工具可见范围需要核对会话成员归属与状态 */
  store?: AdeStore
  sessionId?: string
}): { allowed: boolean; reason: string | null } {
  if (input.toolName === 'ade_browser_use') {
    if (!input.state || input.state.session.surface !== 'bot') {
      return {
        allowed: false,
        reason: 'ade_browser_use 只在管家对话的会话里可用；任务运行请使用 ade_browser_research。'
      }
    }
    return { allowed: true, reason: null }
  }
  if (isTeamMcpToolName(input.toolName)) {
    if (!input.store || !input.sessionId) {
      return { allowed: false, reason: '团队工具缺少宿主 store 或 sessionId，无法核对成员归属。' }
    }
    const principal = resolveMcpTeamPrincipal(input.store, input.sessionId, input.state)
    if (!principal.ok) return { allowed: false, reason: principal.reason }
    return { allowed: true, reason: null }
  }
  if (isAdeBotToolName(input.toolName)) {
    if (!input.state || input.state.session.surface !== 'bot') {
      return {
        allowed: false,
        reason:
          '管家级工具只在管家对话的会话里可用；当前会话不是管家对话，请改用该会话可见的任务级工具。'
      }
    }
    if (!input.botToolsRegistered) {
      return {
        allowed: false,
        reason: '宿主还没有登记管家级工具的执行器，这个动作暂时不可用。请改用其它工具或向 CEO 说明。'
      }
    }
    return { allowed: true, reason: null }
  }
  if (isAdeBotWorkflowToolName(input.toolName)) {
    if (!input.state || input.state.session.surface !== 'bot') {
      return {
        allowed: false,
        reason:
          'Workflow 管家工具只在管家对话的会话里可用；当前会话不是管家对话，请改用该会话可见的任务级工具。'
      }
    }
    if (!input.workflowToolsRegistered) {
      return {
        allowed: false,
        reason:
          'Workflow 管家工具的开关（ADE_WORKFLOW_KIT_TOOLS）没有打开，这个动作暂时不在工具面。已有运行的进度可在任务详情里查看，或向 CEO 说明。'
      }
    }
    if (!input.botToolsRegistered) {
      return {
        allowed: false,
        reason: '宿主还没有登记管家级工具的执行器，这个动作暂时不可用。请改用其它工具或向 CEO 说明。'
      }
    }
    return { allowed: true, reason: null }
  }
  if (input.state?.session.surface === 'bot' && ADE_BOT_EXCLUDED_TASK_TOOLS.includes(input.toolName)) {
    return {
      allowed: false,
      reason:
        '写类的任务级工具（ade_workspace_write / ade_delivery_submit / ade_browser_research）只在任务运行的会话里可用，管家对话不能调用。'
    }
  }
  return { allowed: true, reason: null }
}

export function decideAdeMcpToolAuthorization(input: {
  store: AdeStore
  sessionId: string
  state: AdeMcpSessionRuntimeState | null
  action: string
  /** 工具名（host 收到的 tools/call 参数）；给出时先按可见范围核对 */
  toolName?: string
  /** 宿主是否登记了管家级工具执行器（决定管家级工具是否真实可用） */
  botToolsRegistered?: boolean
  /** 05D D4：Workflow 管家工具开关（ADE_WORKFLOW_KIT_TOOLS）是否打开 */
  workflowToolsRegistered?: boolean
  resources?: ExecutionActionRequest['resources']
  requestId?: string | number | null
  nowMs?: number
}): AdeMcpAuthorizationResult {
  const nowMs = input.nowMs ?? Date.now()
  const request: ExecutionActionRequest = {
    kind: 'mcp_tool',
    action: input.action,
    ...(input.resources ? { resources: input.resources } : {})
  }
  if (!input.state) {
    const decision: ExecutionAuthorizationDecision = {
      decision: 'deny',
      allowed: false,
      requiresApproval: false,
      code: 'context_invalid',
      reason: 'ADE MCP 调用没有对应的活动宿主会话，拒绝访问'
    }
    recordExecutionAuthorizationAudit(input.store, {
      actor: 'ade_mcp',
      context: null,
      request,
      decision,
      sessionId: input.sessionId,
      requestId: input.requestId ?? null
    })
    return { decision, context: null, grant: null }
  }

  const bundle = buildSessionExecutionAuthorization(input.store, input.state.session, {
    runId: input.state.activeTurn?.runId ?? null,
    capabilityPassport: input.state.capabilityPassport,
    workspaceRoot: input.state.workspaceRoot
  })
  // 可见范围先于回合/撤销检查：工具对这条会话根本不可用时，拒绝原因不变授权状态。
  const visibility = input.toolName
    ? adeMcpToolVisibility({
        toolName: input.toolName,
        state: input.state,
        botToolsRegistered: input.botToolsRegistered ?? false,
        workflowToolsRegistered: input.workflowToolsRegistered ?? false,
        store: input.store,
        sessionId: input.sessionId
      })
    : { allowed: true, reason: null }
  if (!visibility.allowed) {
    const decision: ExecutionAuthorizationDecision = {
      decision: 'deny',
      allowed: false,
      requiresApproval: false,
      code: 'forbidden',
      reason: visibility.reason ?? '工具对当前会话不可见'
    }
    recordExecutionAuthorizationAudit(input.store, {
      actor: 'ade_mcp',
      context: bundle.context,
      request,
      decision,
      grant: bundle.grant,
      sessionId: input.sessionId,
      requestId: input.requestId ?? null
    })
    return { decision, context: bundle.context, grant: bundle.grant }
  }
  let grant = bundle.grant
  let revokedReason: string | null = null
  if (input.state.session.status !== 'active') {
    revokedReason = '会话状态为 ' + input.state.session.status + '，不能继续获取 MCP 工具授权'
  } else if (input.state.stopBlocked) {
    revokedReason = '会话停止未确认：保留待核实状态，阻断新的 MCP 工具授权'
  } else if (!input.state.activeTurn) {
    revokedReason = '当前会话没有活动回合，MCP 工具只能由活动回合调用'
  } else if (input.state.activeTurn.aborted) {
    revokedReason = '当前回合已取消或正在取消，不能继续获取新的 MCP 工具授权'
  }
  if (grant && revokedReason) {
    grant = { ...grant, status: 'revoked', revokedReason }
  }
  if (grant && input.toolName && isTeamMcpToolName(input.toolName)) {
    // E4 团队工具规则由宿主 MCP 授权模块按会话绑定成员注入；仍统一交给 REL-03 decideExecutionAuthorization 裁决。
    grant = {
      ...grant,
      rules: [
        ...grant.rules.filter((rule) => rule.action !== input.action),
        { action: input.action, decision: 'allow' }
      ]
    }
  }
  const decision = decideExecutionAuthorization({
    context: bundle.context,
    grant,
    request,
    capabilityPassport: bundle.effectivePassport,
    nowMs
  })
  recordExecutionAuthorizationAudit(input.store, {
    actor: 'ade_mcp',
    context: bundle.context,
    request,
    decision,
    grant,
    sessionId: input.sessionId,
    requestId: input.requestId ?? null
  })
  return { decision, context: bundle.context, grant }
}
