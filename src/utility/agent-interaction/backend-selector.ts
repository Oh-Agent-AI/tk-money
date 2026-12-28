import { createHash } from 'node:crypto'
import type { AgentInteractionBackend } from '../../shared/agent-interaction-contracts'

export interface BackendSelectionPolicy {
  defaultBackend?: AgentInteractionBackend
  runtimeBackends?: Record<string, AgentInteractionBackend>
  projectBackends?: Record<string, AgentInteractionBackend>
}

export interface BackendVersions {
  protocolVersion: string
  coreVersion: string
  adapterVersion: string
}

export interface SessionBackendBinding {
  sessionKey: string
  backend: AgentInteractionBackend
  versions: BackendVersions
  configDigest: string
  firstDispatchedAt: string | null
  dispatchCount: number
}

export class BackendSelectionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BackendSelectionError'
    this.code = code
  }
}

export function computeBackendConfigDigest(backend: AgentInteractionBackend, versions: BackendVersions): string {
  const canonical = JSON.stringify({
    adapterVersion: versions.adapterVersion,
    backend,
    coreVersion: versions.coreVersion,
    protocolVersion: versions.protocolVersion
  })
  return createHash('sha256').update(canonical).digest('hex')
}

export function verificationRecordsReusable(sourceBackend: AgentInteractionBackend, targetBackend: AgentInteractionBackend): boolean {
  return sourceBackend === targetBackend
}

/**
 * Backend 选择规则（迁移规格 §13）：
 * - 默认 `legacy`；仅显式策略/白名单可为隔离项目 + runtime 启用 `agent-interaction-ts`（且当前只开放 `cli_codex`）。
 * - 首次 dispatch 后禁止切换 backend；dispatch 出错绝不自动换 backend 重发。
 */
export class BackendSelector {
  private readonly bindings = new Map<string, SessionBackendBinding>()
  private readonly policy: Required<Pick<BackendSelectionPolicy, 'defaultBackend'>> & Omit<BackendSelectionPolicy, 'defaultBackend'>

  constructor(policy: BackendSelectionPolicy = {}) {
    this.policy = {
      defaultBackend: policy.defaultBackend ?? 'legacy',
      ...(policy.runtimeBackends ? { runtimeBackends: policy.runtimeBackends } : {}),
      ...(policy.projectBackends ? { projectBackends: policy.projectBackends } : {})
    }
  }

  selectBackend(input: {
    runtimeId: string
    projectId?: string
    requestedBackend?: AgentInteractionBackend
  }): AgentInteractionBackend {
    const candidate = input.requestedBackend
      ?? (input.projectId ? this.policy.projectBackends?.[input.projectId] : undefined)
      ?? this.policy.runtimeBackends?.[input.runtimeId]
      ?? this.policy.defaultBackend

    if (candidate === 'legacy') return 'legacy'
    if (candidate === 'agent-interaction-rs') {
      throw new BackendSelectionError('BACKEND_UNAVAILABLE', 'agent-interaction-rs is not available in this build')
    }
    if (candidate === 'agent-interaction-ts') {
      if (input.runtimeId !== 'cli_codex') {
        if (input.requestedBackend === 'agent-interaction-ts') {
          throw new BackendSelectionError('RUNTIME_UNSUPPORTED_BY_SIDECAR', `runtime ${input.runtimeId} is not migrated to agent-interaction-ts; use legacy`)
        }
        return 'legacy'
      }
      return 'agent-interaction-ts'
    }
    return 'legacy'
  }

  getBinding(sessionKey: string): SessionBackendBinding | undefined {
    const existing = this.bindings.get(sessionKey)
    return existing ? { ...existing, versions: { ...existing.versions } } : undefined
  }

  bindSession(sessionKey: string, backend: AgentInteractionBackend, versions: BackendVersions): SessionBackendBinding {
    const existing = this.bindings.get(sessionKey)
    if (existing && existing.firstDispatchedAt !== null) {
      if (existing.backend !== backend) {
        throw new BackendSelectionError('BACKEND_SWITCH_AFTER_DISPATCH', `session ${sessionKey} already dispatched on ${existing.backend}`)
      }
      return this.getBinding(sessionKey)!
    }
    const binding: SessionBackendBinding = {
      sessionKey,
      backend,
      versions: { ...versions },
      configDigest: computeBackendConfigDigest(backend, versions),
      firstDispatchedAt: existing?.firstDispatchedAt ?? null,
      dispatchCount: existing?.dispatchCount ?? 0
    }
    this.bindings.set(sessionKey, binding)
    return this.getBinding(sessionKey)!
  }

  selectBackendForDispatch(input: {
    sessionKey: string
    runtimeId: string
    projectId?: string
    requestedBackend?: AgentInteractionBackend
    versions: BackendVersions
  }): SessionBackendBinding {
    const existing = this.bindings.get(input.sessionKey)
    if (existing) return this.getBinding(existing.sessionKey)!
    const backend = this.selectBackend(input)
    return this.bindSession(input.sessionKey, backend, input.versions)
  }

  switchBackendBeforeDispatch(sessionKey: string, nextBackend: AgentInteractionBackend, versions: BackendVersions): SessionBackendBinding {
    const existing = this.bindings.get(sessionKey)
    if (!existing) throw new BackendSelectionError('SESSION_BINDING_NOT_FOUND', `no binding for ${sessionKey}`)
    if (existing.firstDispatchedAt !== null || existing.dispatchCount > 0) {
      throw new BackendSelectionError('BACKEND_SWITCH_AFTER_DISPATCH', `cannot switch backend after first dispatch for ${sessionKey}`)
    }
    return this.bindSession(sessionKey, nextBackend, versions)
  }

  recordDispatch(sessionKey: string, nowIso = new Date().toISOString()): SessionBackendBinding {
    const binding = this.bindings.get(sessionKey)
    if (!binding) throw new BackendSelectionError('SESSION_BINDING_NOT_FOUND', `no binding for ${sessionKey}`)
    binding.dispatchCount += 1
    if (binding.firstDispatchedAt === null) binding.firstDispatchedAt = nowIso
    return this.getBinding(sessionKey)!
  }

  planAfterDispatchError(sessionKey: string, err: unknown): {
    backend: AgentInteractionBackend
    outcome: 'result_unknown' | 'failed'
    allowBackendSwitch: false
    allowAutomaticResend: false
  } {
    const binding = this.bindings.get(sessionKey)
    if (!binding) throw new BackendSelectionError('SESSION_BINDING_NOT_FOUND', `no binding for ${sessionKey}`)
    const mayHaveReachedEngine = Boolean(
      err && typeof err === 'object' && 'outcomeUnknown' in err && (err as { outcomeUnknown: unknown }).outcomeUnknown === true
    )
    return {
      backend: binding.backend,
      outcome: mayHaveReachedEngine ? 'result_unknown' : 'failed',
      allowBackendSwitch: false,
      allowAutomaticResend: false
    }
  }

  clearSession(sessionKey: string): void {
    this.bindings.delete(sessionKey)
  }
}
