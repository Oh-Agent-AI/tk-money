import {
  approvalRequestSchema,
  type AgentInteractionApprovalDecision,
  type AgentInteractionApprovalRequest
} from '../../shared/agent-interaction-contracts'

export type HostApprovalVerdict =
  | 'allow_once'
  | 'allow_session'
  | 'reject'
  | 'cancel'
  | { decision: 'allow_once' | 'allow_session'; optionId?: string }

export interface ApprovalBridgeContext {
  sessionId: string
  generation: string
  sandboxMode: 'read-only' | 'workspace-write'
}

export interface ApprovalBridgeOptions {
  decide?: (request: AgentInteractionApprovalRequest) => Promise<HostApprovalVerdict> | HostApprovalVerdict
  timeoutMs?: number
  now?: () => number
}

const ZERO_DIGEST = '0'.repeat(64)

/**
 * H2 宿主审批桥：
 * - 缺回调、回调异常/超时、非枚举裁决、过期、generation 漂移一律 fail-closed（reject）。
 * - 返回给 sidecar 的 requestId / generation / paramsDigest 只取原请求字段，绝不取自回调返回值。
 * - 对象裁决仅接受 allow_once / allow_session，可透传非空白 optionId（空串/纯空白省略）；
 *   reject/cancel 及其他非法形态一律 reject 且不携带 optionId。
 */
export class AgentInteractionApprovalBridge {
  private readonly contexts = new Map<string, ApprovalBridgeContext>()
  private readonly timeoutMs: number

  constructor(private readonly options: ApprovalBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  setSessionContext(context: ApprovalBridgeContext): void {
    this.contexts.set(context.sessionId, { ...context })
  }

  clearSessionContext(sessionId: string): void {
    this.contexts.delete(sessionId)
  }

  async handleApproval(params: unknown): Promise<AgentInteractionApprovalDecision> {
    const raw = params && typeof params === 'object' && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {}
    const fallback: AgentInteractionApprovalDecision = {
      decision: 'reject',
      requestId: typeof raw.requestId === 'string' && raw.requestId ? raw.requestId : 'unknown',
      generation: typeof raw.generation === 'string' && raw.generation ? raw.generation : 'unknown',
      paramsDigest: typeof raw.paramsDigest === 'string' && /^[0-9a-f]{64}$/.test(raw.paramsDigest) ? raw.paramsDigest : ZERO_DIGEST
    }

    const parsed = approvalRequestSchema.safeParse(params)
    if (!parsed.success) return fallback
    const req = parsed.data
    const baseDecision = {
      requestId: req.requestId,
      generation: req.generation,
      paramsDigest: req.paramsDigest,
      grantVersion: req.grantVersion
    }

    const now = this.options.now?.() ?? Date.now()
    if (Date.parse(req.expiresAt) <= now) {
      return { ...baseDecision, decision: 'reject' }
    }

    const context = this.contexts.get(req.sessionId)
    if (!context || context.generation !== req.generation) {
      return { ...baseDecision, decision: 'reject' }
    }

    if (!this.options.decide) {
      return { ...baseDecision, decision: 'reject' }
    }

    try {
      const verdict = await this.withTimeout(Promise.resolve(this.options.decide(req)), Math.min(this.timeoutMs, Math.max(1, Date.parse(req.expiresAt) - (this.options.now?.() ?? Date.now()))))
      const current = this.contexts.get(req.sessionId)
      if (!current || current.generation !== req.generation) {
        return { ...baseDecision, decision: 'reject' }
      }
      if (Date.parse(req.expiresAt) <= (this.options.now?.() ?? Date.now())) {
        return { ...baseDecision, decision: 'reject' }
      }
      if (verdict === 'allow_once' || verdict === 'allow_session' || verdict === 'reject' || verdict === 'cancel') {
        return { ...baseDecision, decision: verdict }
      }
      if (verdict && typeof verdict === 'object' && !Array.isArray(verdict)) {
        const record = verdict as Record<string, unknown>
        if (record.decision === 'allow_once' || record.decision === 'allow_session') {
          const optionId = record.optionId
          return {
            ...baseDecision,
            decision: record.decision,
            ...(typeof optionId === 'string' && optionId.trim() ? { optionId } : {})
          }
        }
      }
      return { ...baseDecision, decision: 'reject' }
    } catch {
      return { ...baseDecision, decision: 'reject' }
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('approval decision timeout')), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      promise.then(
        (v) => { clearTimeout(timer); resolve(v) },
        (e) => { clearTimeout(timer); reject(e) }
      )
    })
  }
}
