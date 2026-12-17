import { DshAcpSession, type DshAcpSessionOptions } from '../runtime/dsh-acp-client'
import { CodexAppServerSession, type CodexAppServerSessionOptions } from './codex-app-server-session'
import type { AgentSessionHandle } from './session-handle'

/**
 * 常驻会话的驱动分派：某个运行时归哪种驱动，只在这里决定。
 *
 * 不在这张表里的运行时（目前只有 zcode）走每条消息一个进程的 resume 适配器。
 */
export const SESSION_DRIVER_RUNTIMES = ['cli_dsh', 'cli_mcode', 'cli_codex'] as const

export type SessionDriverRuntime = (typeof SESSION_DRIVER_RUNTIMES)[number]

export function isSessionDriverRuntime(runtimeId: string): runtimeId is SessionDriverRuntime {
  return (SESSION_DRIVER_RUNTIMES as readonly string[]).includes(runtimeId)
}

export type SessionDriverOptions = DshAcpSessionOptions | CodexAppServerSessionOptions

/**
 * REL-04: only the ACP drivers (DSH / MiniMax Code) accept host-issued MCP
 * server declarations. Codex app-server and the zcode resume adapter stay on
 * their existing no-MCP behavior and are recorded as unsupported in the
 * support matrix.
 */
export function sessionDriverSupportsAdeMcp(runtimeId: string): boolean {
  return runtimeId === 'cli_dsh' || runtimeId === 'cli_mcode'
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
