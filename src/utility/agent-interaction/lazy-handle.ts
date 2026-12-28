import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionRequest } from '../agent-session/driver-events'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionCapabilities,
  AgentSessionHandle,
  HostMcpAttachState
} from '../agent-session/session-handle'
import type { AgentStopResult } from '../agent-session/stop-result'
import {
  AIE_SESSION_DRIVER_ADAPTER_VERSION,
  aieSessionDriverCapabilitySnapshot,
  type AgentInteractionSessionDriver
} from './session-driver'
import type { AgentInteractionProcessManagerOptions } from './process-manager'

export interface AgentInteractionServiceBackendOptions {
  /** `cli_codex` 已固定走 sidecar（不受此项控制）；四种 ACP 默认 AIE，可显式指定 legacy */
  defaultBackend?: 'legacy' | 'agent-interaction-ts'
  runtimeBackends?: Record<string, 'legacy' | 'agent-interaction-ts'>
  projectBackends?: Record<string, 'legacy' | 'agent-interaction-ts'>
  /** sidecar 进程参数（entryPath / codexExecutable / extraEnv 等） */
  processManagerOptions?: AgentInteractionProcessManagerOptions
}

/**
 * 从环境变量解析显式 AIE runtime 路由（用于隔离验收与灰度配置）：
 * TK_MONEY_AGENT_INTERACTION_RUNTIMES="cli_codex,cli_kimi" → 这些 runtime 走 AIE，其余仍为 legacy。
 * 未设置或空串返回 undefined（`cli_codex` 默认仍为 AIE sidecar，四种 ACP 默认 AIE，ZCode 默认 legacy）。
 */
export function agentInteractionPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env
): AgentInteractionServiceBackendOptions | undefined {
  const raw = env.TK_MONEY_AGENT_INTERACTION_RUNTIMES
  if (!raw || !raw.trim()) return undefined
  const ids = Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)))
  if (ids.length === 0) return undefined
  const runtimeBackends: Record<string, 'legacy' | 'agent-interaction-ts'> = {}
  for (const id of ids) runtimeBackends[id] = 'agent-interaction-ts'
  return { defaultBackend: 'legacy', runtimeBackends }
}

/**
 * 将异步创建的 sidecar 会话驱动包装成同步可得的 AgentSessionHandle：
 * - `service.ts` 在 `start()` 前就会同步读取 `capabilityPassport` 与 `capabilities`，因此这些字段预先计算；
 * - `onEvent` / `promptOptions` 原样透传给内部驱动一次，不重复回调；
 * - `close()` 在内部驱动就绪前调用也会先标关闭、就绪后立即关闭会话。
 */
export class LazyAgentInteractionSessionHandle implements AgentSessionHandle {
  readonly capabilityPassport: AgentCapabilitySnapshot
  readonly capabilities: AgentSessionCapabilities
  readonly supportsTurnCancel = true

  private inner: AgentInteractionSessionDriver | null = null
  private locallyClosed = false
  private readonly hostMcpConfigured: boolean

  constructor(
    runtimeId: string,
    private readonly innerPromise: Promise<AgentInteractionSessionDriver>,
    init: { structuredOutput: boolean; hostMcpConfigured: boolean; acpUsageReportingSupported?: boolean }
  ) {
    this.hostMcpConfigured = init.hostMcpConfigured
    this.capabilities = { streams: true, structuredOutput: init.structuredOutput }
    this.capabilityPassport = aieSessionDriverCapabilitySnapshot({
      runtimeId,
      adapterVersion: AIE_SESSION_DRIVER_ADAPTER_VERSION,
      structuredOutput: init.structuredOutput,
      supportsTurnCancel: true,
      hostMcpConfigured: init.hostMcpConfigured,
      acpUsageReportingSupported: init.acpUsageReportingSupported
    })
    innerPromise.then((driver) => {
      this.inner = driver
      if (this.locallyClosed) driver.close()
    }).catch(() => undefined)
  }

  get sessionId(): string {
    return this.inner?.sessionId ?? ''
  }

  get isClosed(): boolean {
    return this.locallyClosed || (this.inner?.isClosed ?? false)
  }

  get resumedNativeSession(): boolean {
    return this.inner?.resumedNativeSession ?? false
  }

  get hostMcpStatus(): HostMcpAttachState | null {
    if (this.inner) return this.inner.hostMcpStatus ?? null
    return this.hostMcpConfigured ? 'pending' : null
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    if (this.isClosed) throw new Error('agent-interaction session closed before start')
    const inner = await this.innerPromise
    if (this.locallyClosed) throw new Error('agent-interaction session closed before start completed')
    return inner.start()
  }

  async prompt(text: string, options?: AgentPromptOptions): Promise<AgentPromptResult> {
    const inner = await this.innerPromise
    return inner.prompt(text, options)
  }

  close(): void {
    this.locallyClosed = true
    void this.innerPromise.then((inner) => inner.close()).catch(() => undefined)
  }

  async waitForExit(timeoutMs = 5_000): Promise<void> {
    await this.innerPromise.then((inner) => inner.waitForExit(timeoutMs)).catch(() => undefined)
  }

  async waitForExitConfirmed(timeoutMs = 5_000): Promise<boolean> {
    return this.innerPromise.then((inner) => inner.waitForExitConfirmed(timeoutMs)).catch(() => false)
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.inner?.getStopDiagnostic() ?? null
  }

  closeSession(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    return this.innerPromise.then((inner) => inner.closeSession(options))
  }

  stopOwnedProcess(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    return this.innerPromise.then((inner) => inner.stopOwnedProcess(options))
  }
}

/**
 * 把宿主 ACP MCP 声明（含 HTTP headers Bearer）或已是协议的条目转换为协议 hostMcpServers 数组。
 * stdio 型宿主 MCP 当前会话切片只接 HTTP，非 HTTP 条目忽略（不静默改写成可执行命令）。
 */
export function toProtocolMcpServersFromAcp(
  raw: unknown
): Array<{ name: string; url: string; token?: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Array<{ name: string; url: string; token?: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.name !== 'string' || typeof rec.url !== 'string') continue
    if (typeof rec.token === 'string') {
      out.push({ name: rec.name, url: rec.url, token: rec.token })
      continue
    }
    const headers = Array.isArray(rec.headers) ? rec.headers : []
    let token: string | undefined
    for (const h of headers) {
      if (h && typeof h === 'object') {
        const hr = h as { name?: unknown; value?: unknown }
        if (typeof hr.name === 'string' && hr.name.toLowerCase() === 'authorization' && typeof hr.value === 'string') {
          token = hr.value.replace(/^Bearer\s+/i, '').trim() || undefined
        }
      }
    }
    out.push({ name: rec.name, url: rec.url, ...(token ? { token } : {}) })
  }
  return out
}
