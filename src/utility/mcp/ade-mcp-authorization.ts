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

/**
 * REL-04: every ADE MCP tool call is decided by the single REL-03 entry
 * (decideExecutionAuthorization). This module only assembles the host-bound
 * context/grant from host state; it does not add a second Grant/Permission
 * evaluation branch.
 */
export interface AdeMcpSessionRuntimeState {
  session: AgentSession
  activeTurn: { runId: string | null; aborted: boolean } | null
  capabilityPassport: AgentCapabilitySnapshot | null
  workspaceRoot: string | null
  stopBlocked: boolean
}

export interface AdeMcpAuthorizationResult {
  decision: ExecutionAuthorizationDecision
  context: ExecutionResourceContext | null
  grant: ExecutionGrant | null
}

export function decideAdeMcpToolAuthorization(input: {
  store: AdeStore
  sessionId: string
  state: AdeMcpSessionRuntimeState | null
  action: string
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
