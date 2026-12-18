import {
  DshAcpSession,
  DSH_ACP_SESSION_ADAPTER_VERSION,
  type DshAcpSessionOptions
} from '../runtime/dsh-acp-client'
import {
  CODEX_APP_SERVER_SESSION_ADAPTER_VERSION,
  CodexAppServerSession,
  type CodexAppServerSessionOptions
} from './codex-app-server-session'
import type { AgentSessionHandle } from './session-handle'
import {
  isSessionDriverRuntime,
  runtimeToolChannel,
  SESSION_DRIVER_RUNTIMES,
  type SessionDriverRuntime
} from '../../shared/runtime-descriptors'

/**
 * 常驻会话的驱动分派：某个运行时归哪种驱动，只在这里决定。
 * CLEANUP-02：常驻 Runtime 列表来自共享描述表（src/shared/runtime-descriptors.ts），
 * 不再各自手写；不在常驻列表里的会话型运行时（zcode）走每条消息一个进程的 resume 适配器。
 */
export { isSessionDriverRuntime, SESSION_DRIVER_RUNTIMES, type SessionDriverRuntime }

export type SessionDriverOptions = DshAcpSessionOptions | CodexAppServerSessionOptions

/**
 * REL-04: only the ACP drivers (DSH / MiniMax Code) accept host-issued MCP
 * server declarations, so the gate follows the descriptor table's
 * `toolChannel === 'session'`. Codex app-server (thread_config) and the zcode
 * resume adapter stay on their existing no-MCP behavior and are recorded as
 * unsupported in the support matrix.
 */
export function sessionDriverSupportsAdeMcp(runtimeId: string): boolean {
  return runtimeToolChannel(runtimeId) === 'session'
}

/**
 * Host-owned MCP config gate: strip any caller-supplied mcpServers and only
 * attach the host-issued declaration for supported runtimes. Models never
 * configure arbitrary MCP commands/URLs.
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
  if (runtimeId === 'cli_codex') {
    return new CodexAppServerSession({
      ...options,
      threadPersistence: (options as CodexAppServerSessionOptions).threadPersistence ?? 'ephemeral'
    })
  }
  // DSH 与 MiniMax Code 共用 ACP 驱动；显式传运行时，启动参数与模型/强度下发按它区分
  return new DshAcpSession({
    ...(options as DshAcpSessionOptions),
    runtimeId: runtimeId === 'cli_mcode' ? 'cli_mcode' : 'cli_dsh'
  })
}

/**
 * Adapter version the session driver of a Runtime declares in its passport.
 * A host session-adapter verification is recorded against this value, so the
 * recorded fingerprint and the driver that will actually run stay the same
 * contract; bump the driver constant when its behavior changes.
 */
export function sessionAdapterVersion(runtimeId: SessionDriverRuntime): string {
  return runtimeId === 'cli_codex'
    ? CODEX_APP_SERVER_SESSION_ADAPTER_VERSION
    : DSH_ACP_SESSION_ADAPTER_VERSION
}
