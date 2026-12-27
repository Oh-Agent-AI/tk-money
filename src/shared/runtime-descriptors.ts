/**
 * CLEANUP-02: single static source of truth for Runtime connection topology.
 *
 * Pure and serializable on purpose: planner, renderer and utility code all
 * import it without pulling in Node/Electron driver implementations. The table
 * only answers "how can this Runtime be attached and which driver protocol
 * carries it" — never "is it verified / allowed". Capability states come from
 * the driver declaration plus host-owned HC-16 verification records
 * (src/shared/agent-capabilities.ts); admission/authorization stays in the
 * execution and guardrail layers.
 *
 * Persisted runtime_id and native_session_id values are unchanged: every key
 * below is the existing canonical Runtime id string.
 */

export type RuntimeSessionAttachment = 'persistent' | 'resumable_cli' | 'none'

export type RuntimeDriverKind =
  | 'acp'
  | 'codex_app_server'
  | 'zcode_app_server'
  | 'resume_cli'
  | 'structured_cli'
  | 'builtin'

/**
 * 宿主工具（ADE MCP）按哪种协议挂到这条会话上（spec-管家动作化与Agent通道 §7.2、§9.1）：
 * session = 开会话和续接的请求里带 mcpServers（ACP）；thread_config = 写在线程配置里（Codex app-server）；
 * sdk = 启动选项里的 MCP 配置（Claude Agent SDK）；none = 这条通道上没有可以挂的会话。
 * 它只说明协议上怎么挂，不说明已经接好或已验证——那由驱动和宿主验证记录回答。
 */
export type RuntimeToolChannel = 'session' | 'thread_config' | 'sdk' | 'none'

export interface RuntimeDescriptor {
  /** persistent = resident process (ACP / Codex app-server / ZCode app-server); resumable_cli = legacy union member, currently unused; none = no Agent session. */
  readonly sessionAttachment: RuntimeSessionAttachment
  /** Which host driver protocol carries an Agent session for this Runtime. */
  readonly driverKind: RuntimeDriverKind
  /** Display/derivation order for session-capable Runtimes. */
  readonly sessionOrder?: number
  /** How host tools are mounted onto this Runtime's session protocol. */
  readonly toolChannel: RuntimeToolChannel
}

/**
 * Canonical Runtime provider ids, in the historical display/enum order.
 * toolChannel：Claude 的 sdk 驱动和 ZCode 的 app-server 驱动都还没有。
 */
export const RUNTIME_DESCRIPTORS = Object.freeze({
  cli_agy: {
    sessionAttachment: 'persistent',
    driverKind: 'acp',
    sessionOrder: 5,
    toolChannel: 'session'
  },
  cli_codex: {
    sessionAttachment: 'persistent',
    driverKind: 'codex_app_server',
    sessionOrder: 3,
    toolChannel: 'thread_config'
  },
  cli_claude: { sessionAttachment: 'none', driverKind: 'structured_cli', toolChannel: 'none' },
  cli_gemini: { sessionAttachment: 'none', driverKind: 'structured_cli', toolChannel: 'none' },
  cli_dsh: { sessionAttachment: 'persistent', driverKind: 'acp', sessionOrder: 1, toolChannel: 'session' },
  cli_mcode: { sessionAttachment: 'persistent', driverKind: 'acp', sessionOrder: 2, toolChannel: 'session' },
  cli_zcode: {
    sessionAttachment: 'persistent',
    driverKind: 'zcode_app_server',
    // 排在末尾以保持原 AGENT_SESSION_RUNTIMES / NATIVE_SESSION_RUNTIME_IDS 候选遍历顺序不变
    sessionOrder: 7,
    toolChannel: 'none'
  },
  cli_kimi: {
    sessionAttachment: 'persistent',
    driverKind: 'acp',
    sessionOrder: 6,
    toolChannel: 'session'
  },
  cli_mmx: { sessionAttachment: 'none', driverKind: 'builtin', toolChannel: 'none' },
  local_builtin: { sessionAttachment: 'none', driverKind: 'builtin', toolChannel: 'none' }
} as const satisfies Record<string, RuntimeDescriptor>)

export type RuntimeProviderId = keyof typeof RUNTIME_DESCRIPTORS

/** CEO 界面显示的引擎名称（宿主生成的决策卡/回执共用，避免直接暴露内部 id）。 */
export const RUNTIME_PROVIDER_LABELS: Record<RuntimeProviderId, string> = {
  cli_agy: 'Antigravity agy',
  cli_codex: 'Codex CLI',
  cli_claude: 'Claude Code',
  cli_gemini: 'Gemini CLI',
  cli_dsh: 'DeepSeek Harness',
  cli_mcode: 'MiniMax Code',
  cli_zcode: 'ZCode CLI',
  cli_kimi: 'Kimi Code CLI',
  cli_mmx: 'MiniMax mmx',
  local_builtin: '内置本地引擎'
}

export function runtimeProviderLabel(runtimeId: string): string {
  return (RUNTIME_PROVIDER_LABELS as Record<string, string>)[runtimeId] ?? runtimeId
}

export const RUNTIME_PROVIDER_IDS: readonly RuntimeProviderId[] = Object.freeze(
  Object.keys(RUNTIME_DESCRIPTORS) as RuntimeProviderId[]
)

export type SessionDriverRuntime = {
  [K in RuntimeProviderId]: (typeof RUNTIME_DESCRIPTORS)[K]['sessionAttachment'] extends 'persistent'
    ? K
    : never
}[RuntimeProviderId]

/**
 * @deprecated 保留导出类型兼容旧调用方；生产已无 resumable_cli Runtime（ZCode 为常驻 zcode_app_server），
 * `CLI_RESUME_RUNTIMES` 为空、`isResumableCliRuntime` 恒返回 false。
 */
export type ResumableCliRuntime = 'cli_zcode'

function runtimesWithAttachment(
  ...attachments: readonly RuntimeSessionAttachment[]
): RuntimeProviderId[] {
  return (Object.keys(RUNTIME_DESCRIPTORS) as RuntimeProviderId[])
    .filter((id) => attachments.includes(RUNTIME_DESCRIPTORS[id].sessionAttachment))
    .sort(
      (a, b) =>
        ((RUNTIME_DESCRIPTORS[a] as RuntimeDescriptor).sessionOrder ?? Number.MAX_SAFE_INTEGER) -
        ((RUNTIME_DESCRIPTORS[b] as RuntimeDescriptor).sessionOrder ?? Number.MAX_SAFE_INTEGER)
    )
}

/** Runtimes with a resident session process (ACP / Codex app-server / ZCode app-server). */
export const SESSION_DRIVER_RUNTIMES: readonly SessionDriverRuntime[] = Object.freeze(
  runtimesWithAttachment('persistent') as SessionDriverRuntime[]
)

/** Legacy empty set (kept exported for import compatibility; ZCode uses persistent app-server). */
export const CLI_RESUME_RUNTIMES: readonly ResumableCliRuntime[] = Object.freeze(
  runtimesWithAttachment('resumable_cli') as ResumableCliRuntime[]
)

/** All Runtimes the Agent session service can open. */
export const AGENT_SESSION_RUNTIMES: readonly RuntimeProviderId[] = Object.freeze([
  ...SESSION_DRIVER_RUNTIMES,
  ...CLI_RESUME_RUNTIMES
])

/**
 * Structural session-capable Runtimes (host-only runtimeMode=native_session).
 * Membership here only says the connection shape exists; production admission
 * additionally requires the host-verified native_session capability passport.
 */
export const NATIVE_SESSION_RUNTIME_IDS: readonly RuntimeProviderId[] = Object.freeze([
  ...AGENT_SESSION_RUNTIMES
])

export function isSessionCapableRuntime(runtimeId: string): runtimeId is RuntimeProviderId {
  return (RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId) &&
    RUNTIME_DESCRIPTORS[runtimeId as RuntimeProviderId].sessionAttachment !== 'none'
}

export function isSessionDriverRuntime(runtimeId: string): runtimeId is SessionDriverRuntime {
  return (SESSION_DRIVER_RUNTIMES as readonly string[]).includes(runtimeId)
}

/** @deprecated Always false for current descriptors; kept so legacy imports compile. */
export function isResumableCliRuntime(runtimeId: string): runtimeId is ResumableCliRuntime {
  return (CLI_RESUME_RUNTIMES as readonly string[]).includes(runtimeId)
}

/** Which session attachment a Runtime uses; unknown ids are 'none' (fail closed). */
export function runtimeSessionAttachment(runtimeId: string): RuntimeSessionAttachment {
  return (RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId)
    ? RUNTIME_DESCRIPTORS[runtimeId as RuntimeProviderId].sessionAttachment
    : 'none'
}

/** How host tools are mounted for a Runtime; unknown ids are 'none' (fail closed). */
export function runtimeToolChannel(runtimeId: string): RuntimeToolChannel {
  return (RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId)
    ? RUNTIME_DESCRIPTORS[runtimeId as RuntimeProviderId].toolChannel
    : 'none'
}
