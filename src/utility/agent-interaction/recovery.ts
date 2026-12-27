import type { AgentInteractionHostMcpServer } from '../../shared/agent-interaction-contracts'
import type { AgentInteractionClient } from './client'
import type { AgentInteractionEventBridge } from './event-bridge'
import { randomUUID } from 'node:crypto'

export interface SessionRecoveryPlan {
  status: 'resumed' | 'recreated' | 'unrecoverable'
  continuityVerified: boolean
  requiresContextRebuild: boolean
  generation: string
  nativeSessionId: string | null
  resumeProofMethod: 'thread_resume_rpc' | 'session_load_rpc' | 'journal_cursor' | 'none'
  replayFromSeq: number
  openToolReconciliation: Array<{
    providerToolCallId: string
    toolName: string
    reconciliationState: 'result_unknown' | 'in_progress_requires_check'
  }>
  mustNotAutoResend: true
}

/**
 * Sidecar 崩溃或宿主重启后的会话恢复协调（迁移规格 §8.1 / §9.3）：
 * - 每次恢复使用新 generation 隔离旧 epoch 事件；
 * - openToolCalls 中的 unknown 映射为 `result_unknown` 对账，绝不自动重发外部动作；
 * - `recreated` 明确标记记忆连续性未证明、需要宿主重建上下文，不冒充 resume 成功。
 */
export async function recoverAgentInteractionSession(input: {
  client: AgentInteractionClient
  eventBridge: AgentInteractionEventBridge
  sessionId: string
  previousGeneration: string
  nextGeneration?: string
  cwd: string
  nativeSessionId?: string | null
  resumeToken?: string | null
  model?: string | null
  hostMcpServers?: AgentInteractionHostMcpServer[]
  allowRecreate?: boolean
}): Promise<SessionRecoveryPlan> {
  if (!input.nativeSessionId && !input.resumeToken) {
    throw new Error('recoverAgentInteractionSession requires nativeSessionId or resumeToken')
  }
  const nextGeneration = input.nextGeneration ?? `gen_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const replayFromSeq = input.eventBridge.getReplayFromSeq(input.sessionId, input.previousGeneration)
  const result = await input.client.recoverSession({
    sessionId: input.sessionId,
    generation: nextGeneration,
    attemptId: `recover_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    resumeToken: input.resumeToken ?? null,
    nativeSessionId: input.nativeSessionId ?? null,
    replayFromSeq,
    ...(input.hostMcpServers ? { hostMcpServers: input.hostMcpServers } : {}),
    cwd: input.cwd,
    model: input.model ?? null,
    allowRecreate: input.allowRecreate ?? false
  })

  input.eventBridge.setSessionBinding({ sessionId: input.sessionId, generation: nextGeneration })

  const openToolReconciliation = result.openToolCalls.map((call) => ({
    providerToolCallId: call.providerToolCallId,
    toolName: call.toolName,
    reconciliationState: call.status === 'unknown' ? 'result_unknown' as const : 'in_progress_requires_check' as const
  }))

  if (result.outcome === 'resumed' && result.resumeProof.method !== 'none') {
    return {
      status: 'resumed',
      continuityVerified: true,
      requiresContextRebuild: false,
      generation: nextGeneration,
      nativeSessionId: result.nativeSessionId,
      resumeProofMethod: result.resumeProof.method,
      replayFromSeq: result.replayFromSeq,
      openToolReconciliation,
      mustNotAutoResend: true
    }
  }

  if (result.outcome === 'recreated') {
    return {
      status: 'recreated',
      continuityVerified: false,
      requiresContextRebuild: true,
      generation: nextGeneration,
      nativeSessionId: result.nativeSessionId,
      resumeProofMethod: 'none',
      replayFromSeq: result.replayFromSeq,
      openToolReconciliation,
      mustNotAutoResend: true
    }
  }

  return {
    status: 'unrecoverable',
    continuityVerified: false,
    requiresContextRebuild: true,
    generation: nextGeneration,
    nativeSessionId: result.nativeSessionId,
    resumeProofMethod: 'none',
    replayFromSeq: result.replayFromSeq,
    openToolReconciliation,
    mustNotAutoResend: true
  }
}
