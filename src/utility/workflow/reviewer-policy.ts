import type { AgentRole, AgentSession, RuntimeBinding } from '../../shared/contracts'
import { digestOf } from './canonical'
import { PackExecutionError } from './pack-execution'

type SessionRoute = Pick<AgentSession, 'agentRole' | 'runtimeId' | 'modelOverride' | 'endpointId'>
type ReviewerSession = SessionRoute & Pick<AgentSession, 'id' | 'projectId' | 'nativeSessionId'>

export function matchesReviewerRoute(role: AgentRole, binding: RuntimeBinding, session: SessionRoute): boolean {
  return session.agentRole === role && session.runtimeId === binding.runtimeId &&
    session.modelOverride === binding.modelOverride &&
    (session.endpointId ?? null) === (binding.endpointId ?? null)
}

export interface ReviewerScope {
  readonly projectId: string
  readonly runId: string
  readonly nodeId: string
  readonly candidateHash: string
}

export interface AuthorSession {
  readonly sessionId: string
  readonly role: AgentRole
  readonly nativeSessionId?: string
  readonly modelUsed?: string
}

/** Host-owned policy; observed author and reviewer facts come from session receipts. */
export function bindIndependentReviewer(
  scope: ReviewerScope,
  role: AgentRole,
  binding: RuntimeBinding,
  author: AuthorSession,
  requireDistinctModel: boolean
) {
  const model = binding.modelOverride
  if (binding.scope !== 'project' || binding.agentRole !== role || role === author.role ||
      !model?.trim() || !author.sessionId ||
      (requireDistinctModel && (!author.modelUsed || author.modelUsed === model))) {
    throw new PackExecutionError('PACK_REVIEWER_BINDING_REQUIRED')
  }
  const fingerprint = digestOf({ scope, role, binding, author, requireDistinctModel })
  const scopeHash = digestOf(scope)
  const projectId = scope.projectId
  const bindingHash = digestOf(binding)
  const authorSession = author.sessionId
  const authorModel = author.modelUsed
  const authorNativeSession = author.nativeSessionId
  const route = Object.freeze({ ...binding })
  const assertRoute = (actualScope: ReviewerScope, current: RuntimeBinding, session: ReviewerSession) => {
    if (digestOf(actualScope) !== scopeHash || digestOf(current) !== bindingHash ||
        session.projectId !== projectId || !session.id || session.id === authorSession ||
        (authorNativeSession && session.nativeSessionId === authorNativeSession) || !matchesReviewerRoute(role, route, session)) {
      throw new PackExecutionError('PACK_REVIEWER_ROUTE_CHANGED')
    }
  }
  return {
    fingerprint,
    route,
    verifyDispatch(actualScope: ReviewerScope, current: RuntimeBinding, session: ReviewerSession) {
      assertRoute(actualScope, current, session)
      const sessionId = session.id
      const nativeSessionId = session.nativeSessionId
      return {
        verifyResult(scopeAtResult: ReviewerScope, bindingAtResult: RuntimeBinding, observed: ReviewerSession, modelUsed?: string) {
          assertRoute(scopeAtResult, bindingAtResult, observed)
          if (observed.id !== sessionId || (nativeSessionId && observed.nativeSessionId !== nativeSessionId)) {
            throw new PackExecutionError('PACK_REVIEWER_ROUTE_CHANGED')
          }
          if (modelUsed !== model) throw new PackExecutionError('PACK_REVIEWER_MODEL_CHANGED')
          return { fingerprint, sessionId, modelUsed, distinctModel: !!authorModel && authorModel !== modelUsed }
        }
      }
    }
  }
}
