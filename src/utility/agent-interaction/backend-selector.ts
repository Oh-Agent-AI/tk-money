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

/** 已接入 AIE sidecar 的常驻会话 runtime（Codex、四种 ACP 与 ZCode app-server）。 */
export const AIE_SESSION_SUPPORTED_RUNTIMES: readonly string[] = Object.freeze([
  'cli_codex', 'cli_dsh', 'cli_dsh_external', 'cli_kimi', 'cli_mcode', 'cli_agy', 'cli_zcode'
])

/** 未显式配置策略时的默认 backend：cli_codex 固定 AIE（T2-c），支持的 ACP 默认 AIE，其余 runtime 默认 legacy。 */
export function defaultSessionBackendForRuntime(runtimeId: string): AgentInteractionBackend {
  return AIE_SESSION_SUPPORTED_RUNTIMES.includes(runtimeId) ? 'agent-interaction-ts' : 'legacy'
}

/**
 * 预检、能力验证、指纹与派工共用的纯路由解析（规格 4.2.1）：
 * - 显式 requestedBackend > projectBackends > runtimeBackends > defaultBackend > defaultSessionBackendForRuntime；
 * - agent-interaction-rs 本构建不可用，直接拒绝；
 * - agent-interaction-ts 仅对 AIE_SESSION_SUPPORTED_RUNTIMES 开放；显式 requestedBackend 请求未迁移 runtime 时报错，
 *   非显式策略命中未迁移 runtime 时回落 legacy（与既有隔离策略语义一致）。
 */
export function resolveSessionBackendChoice(input: {
  runtimeId: string
  policy?: BackendSelectionPolicy | null
  projectId?: string
  requestedBackend?: AgentInteractionBackend
}): AgentInteractionBackend {
  const policy = input.policy ?? {}
  const candidate = input.requestedBackend
    ?? (input.projectId ? policy.projectBackends?.[input.projectId] : undefined)
    ?? policy.runtimeBackends?.[input.runtimeId]
    ?? policy.defaultBackend
    ?? defaultSessionBackendForRuntime(input.runtimeId)

  if (candidate === 'legacy') return 'legacy'
  if (candidate === 'agent-interaction-rs') {
    throw new BackendSelectionError('BACKEND_UNAVAILABLE', 'agent-interaction-rs is not available in this build')
  }
  if (candidate === 'agent-interaction-ts') {
    if (AIE_SESSION_SUPPORTED_RUNTIMES.includes(input.runtimeId)) {
      return 'agent-interaction-ts'
    }
    if (input.requestedBackend === 'agent-interaction-ts') {
      throw new BackendSelectionError('RUNTIME_UNSUPPORTED_BY_SIDECAR', `runtime ${input.runtimeId} is not migrated to agent-interaction-ts; use legacy`)
    }
    return 'legacy'
  }
  return 'legacy'
}

/**
 * Backend 选择规则（迁移规格 §13 / 4.2.1）：
 * - 默认值由 defaultSessionBackendForRuntime 给出（与 AgentSessionService 同源，不再单独硬编码 legacy）；
 * - 首次 dispatch 后禁止切换 backend；dispatch 出错绝不自动换 backend 重发。
 */
export class BackendSelector {
  private readonly bindings = new Map<string, SessionBackendBinding>()
  private readonly policy: BackendSelectionPolicy

  constructor(policy: BackendSelectionPolicy = {}) {
    this.policy = { ...policy }
  }

  selectBackend(input: {
    runtimeId: string
    projectId?: string
    requestedBackend?: AgentInteractionBackend
  }): AgentInteractionBackend {
    return resolveSessionBackendChoice({
      runtimeId: input.runtimeId,
      policy: this.policy,
      projectId: input.projectId,
      requestedBackend: input.requestedBackend
    })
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
