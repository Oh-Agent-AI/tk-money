import { AIE_SESSION_DRIVER_ADAPTER_VERSION as AIE_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import { defaultSessionBackendForRuntime } from '../agent-interaction/backend-selector'
import {
  DshAcpSession,
  DSH_ACP_SESSION_ADAPTER_VERSION,
  type DshAcpSessionOptions
} from '../runtime/dsh-acp-client'
import {
  ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
  ZCodeAppServerSession,
  type ZCodeAppServerSessionOptions
} from './zcode-app-server-session'
import type { AgentSessionHandle, CodexSessionDriverOptions } from './session-handle'
import {
  isSessionDriverRuntime,
  RUNTIME_DESCRIPTORS,
  runtimeToolChannel,
  SESSION_DRIVER_RUNTIMES,
  type SessionDriverRuntime
} from '../../shared/runtime-descriptors'

/**
 * 常驻会话的驱动分派：某个运行时归哪种驱动，只在这里决定。
 * CLEANUP-02：常驻 Runtime 列表来自共享描述表（src/shared/runtime-descriptors.ts），
 * 不再各自手写；zcode 使用独立的 ZCode Protocol app-server 会话适配器。
 */
export { isSessionDriverRuntime, SESSION_DRIVER_RUNTIMES, type SessionDriverRuntime }

export type SessionDriverOptions = DshAcpSessionOptions | CodexSessionDriverOptions

/**
 * REL-04（规格「管家动作化与 Agent 通道」§7.2）：宿主签发的 MCP 声明按描述表的
 * `toolChannel` 挂载——`session`（ACP 开会话/续接的请求里带 mcpServers）和
 * `thread_config`（Codex 写进 thread/start 的线程配置）都算支持，函数名保留（调用方多）。
 * 怎么挂由 buildSessionDriver 按通道分；`sdk` / `none`（含 zcode app-server）不挂宿主 MCP。
 */
export function sessionDriverSupportsAdeMcp(runtimeId: string): boolean {
  const channel = runtimeToolChannel(runtimeId)
  return channel === 'session' || channel === 'thread_config'
}

/**
 * Host-owned MCP config gate for the ACP `session` channel: strip any
 * caller-supplied mcpServers and only attach the host-issued declaration for
 * supported runtimes. Models never configure arbitrary MCP commands/URLs.
 * The Codex `thread_config` channel does not go through here; its host
 * declaration rides the neutral `hostMcpServer` option (sidecar thread config) instead.
 */
export function withHostMcpServers<T extends object>(
  runtimeId: string,
  options: T,
  mcpServers: readonly import('../runtime/dsh-acp-client').AcpMcpServer[] | undefined
): T {
  const { mcpServers: _discarded, ...rest } = options as T & { mcpServers?: unknown }
  if (!mcpServers || mcpServers.length === 0 || !sessionDriverSupportsAdeMcp(runtimeId)) {
    return rest as T
  }
  return { ...(rest as T), mcpServers: [...mcpServers] }
}

export function createSessionDriver(
  runtimeId: SessionDriverRuntime,
  options: SessionDriverOptions
): AgentSessionHandle {
  const driverKind = RUNTIME_DESCRIPTORS[runtimeId].driverKind
  const persistence =
    options.sessionPersistence ??
    (options as CodexSessionDriverOptions).threadPersistence ??
    'ephemeral'
  if (driverKind === 'codex_app_server') {
    throw new Error('cli_codex 会话驱动已切换为 agent-interaction-ts sidecar（零 legacy 回退），请经 AgentSessionService 构造')
  }
  if (driverKind === 'zcode_app_server') {
    return new ZCodeAppServerSession({
      ...(options as unknown as ZCodeAppServerSessionOptions),
      sessionPersistence: persistence
    })
  }
  // DSH、MiniMax Code、Antigravity 与 Kimi 共用 ACP 驱动；显式传运行时，启动参数与模型/强度下发按它区分
  return new DshAcpSession({
    ...(options as DshAcpSessionOptions),
    sessionPersistence: persistence,
    runtimeId: runtimeId as Exclude<SessionDriverRuntime, 'cli_codex' | 'cli_zcode'>
  })
}

/**
 * Adapter version the session driver of a Runtime declares in its passport.
 * A host session-adapter verification is recorded against this value, so the
 * recorded fingerprint and the driver that will actually run stay the same
 * contract; bump the driver constant when its behavior changes.
 */
export function sessionAdapterVersion(
  runtimeId: SessionDriverRuntime,
  backend?: 'legacy' | 'agent-interaction-ts'
): string {
  const useAie = backend === 'agent-interaction-ts' ||
    (backend === undefined && defaultSessionBackendForRuntime(runtimeId) === 'agent-interaction-ts')
  if (useAie) {
    // 独立字符串，旧 legacy verified 观测记录不会跨 backend 借用到 sidecar（迁移规格 §13）
    return AIE_ADAPTER_VERSION
  }
  if (runtimeId === 'cli_codex') {
    throw new Error('cli_codex 不再提供 legacy 会话适配器版本')
  }
  const driverKind = RUNTIME_DESCRIPTORS[runtimeId].driverKind
  if (driverKind === 'zcode_app_server') return ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION
  return DSH_ACP_SESSION_ADAPTER_VERSION
}
