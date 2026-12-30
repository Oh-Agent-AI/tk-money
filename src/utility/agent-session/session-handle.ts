import type { AgentTurnUsage } from '../../shared/contracts'
import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionRequest } from './driver-events'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import type { AgentStopResult } from './stop-result'

/**
 * service / session-manager 依赖的最小会话面。
 *
 * 生产常驻驱动都在结构上满足它：
 * - `DshAcpSession`：常驻 ACP 进程，多轮流式事件（DSH、MiniMax Code、agy、Kimi）；
 * - `AgentInteractionSessionDriver`：AIE sidecar 上的常驻会话（`cli_codex`、四种 ACP 与 `cli_zcode` 业务现行驱动）。
 */

/** 一回合里交给驱动的选项；驱动不支持的部分（如原生 outputSchema 参数）由会话服务转成 prompt 契约 */
/**
 * 宿主传给 Codex 会话驱动的中立选项类型（不依赖 legacy 驱动文件）。
 * 业务现行 AIE sidecar 驱动在 service 内映射为本驱动选项子集。
 */
export interface CodexSessionDriverOptions {
  workDir: string
  modelOverride?: string | null
  effort?: string | null
  /** 已落库的原生会话 id；有则优先续接 */
  resumeSessionId?: string | null
  logPath: string
  onEvent?: (event: AgentDriverEvent) => void
  onPermission?: (
    request: DshPermissionRequest
  ) => Promise<DshPermissionDecision> | DshPermissionDecision
  /** 通用宿主持久化策略；默认 ephemeral */
  sessionPersistence?: SessionPersistenceMode
  /** 兼容别名（优先读取 sessionPersistence）；默认 ephemeral */
  threadPersistence?: SessionPersistenceMode
  /** 宿主签发的 HTTP MCP 声明（线程级内存配置） */
  hostMcpServer?: AcpMcpHttpServer | null
  /** 线程建立后等宿主 MCP 就绪的上限毫秒数 */
  hostMcpSettleTimeoutMs?: number
}

export interface AgentPromptOptions {
  timeoutMs?: number
  signal?: AbortSignal
  onEvent?: (event: AgentDriverEvent) => void
  /** 驱动支持时下发给 Agent 的输出结构；不支持时由会话服务把 JSON Schema 拼进 prompt 文本 */
  outputSchema?: Record<string, unknown>
  /**
   * 这一次发送是同一条会话上对前一次（不合格输出）的格式修复（spec 5.3）。
   * 驱动目前不读它；会话服务用它标记回合记录，界面据此显示「正在让 Agent 修正格式」。
   */
  repair?: boolean
  /** 宿主分配的本次派发标识；驱动应把它回填到事件元数据里，便于过滤迟到事件 */
  attemptId?: string
}

export interface AgentPromptResult {
  stopReason: string
  text: string
  /** 驱动能给到时的本回合用量 */
  usage?: AgentTurnUsage | null
  /** Present only when the engine reported a rateLimit observation. Missing stays unknown. */
  rateLimit?: import('../../shared/aie-host-observation').RateLimitObservation | null
}

/**
 * 旧的驱动自报布尔值，保留给现有调用方（UI/会话服务）。
 * 它们不是宿主验证记录，不能作为任务分派、授权或预算准入依据；
 * 能力准入请看 `capabilityPassport`（SPEC V0.1 EQ-03）。
 */
export interface AgentSessionCapabilities {
  /** streams：回合里会不会流式发事件 */
  streams: boolean
  /** structuredOutput：能不能按输出结构返回 */
  structuredOutput: boolean
}

/**
 * 宿主 MCP（ADE）在这条会话上的连接状态，由驱动按协议通知或宿主握手观测如实更新：
 * `pending` = 配置已交给 Agent 还没收到可核对就绪证据；`ready` = 已核实挂载就绪；
 * `failed` = 就绪失败；`null` = 没挂宿主工具或已退挂无 MCP。
 */
export type HostMcpAttachState = 'pending' | 'ready' | 'failed'

/**
 * 宿主统一的原生会话持久化策略（与具体 Agent 协议解耦）：
 * - `ephemeral`：临时/隔离模式（默认，适用于未开启工作记忆、未验证适配器、task_run、探测）；
 * - `persistent`：允许长期持久化原生线程（需项目开启工作记忆、交互线程且适配器指纹验证通过）。
 * 各协议驱动的真实映射（不伪造原生能力）：
 * - Codex：`thread/start` / `thread/resume` 的 `ephemeral` 原生字段；
 * - ACP：协议没有 ephemeral 会话参数；临时模式忽略旧 resumeSessionId、总是 session/new，并在本地
 *   close 时发出 session/close 请求。只有 closeSession 等到对端确认后才算原生删除完成；
 *   persistent 模式保留原生续接。
 * - ZCode app-server：`session/create` 的 `persistence` 字段是 `'immediate'|'deferred'` 落盘时机，
 *   不是 ephemeral 开关；临时模式同样禁止续接并在 close 时请求 session/close，persistent 保留续接。
 */
export type SessionPersistenceMode = 'ephemeral' | 'persistent'

export interface AgentSessionHandle {
  /** Driver evidence from the actual resume RPC. Older drivers report only the native ID. */
  readonly resumedNativeSession?: boolean
  /** 常驻驱动在此 spawn 并建立/续接原生会话 */
  start(): Promise<{
    sessionId: string
    modelUsed?: string | null
    launch?: import('../../shared/aie-host-observation').LaunchReceipt | null
  }>
  prompt(text: string, options?: AgentPromptOptions): Promise<AgentPromptResult>
  close(): void
  waitForExit(timeoutMs?: number): Promise<void>
  readonly isClosed: boolean
  /** 当前已知的原生会话 id；续接或恢复后可能更新 */
  readonly sessionId: string
  /** 旧字段：驱动自报，不是已验证能力（见 AgentSessionCapabilities） */
  readonly capabilities: AgentSessionCapabilities
  /**
   * SPEC V0.1 EQ-03 能力护照（可选，旧 handle/mock 不必实现）。
   * 驱动在这里只能声明 `unverified` / `unsupported`；`verified` 只能来自宿主
   * 可核对的验证记录（如 HC-16 映射），不能由驱动自报。
   */
  readonly capabilityPassport?: AgentCapabilitySnapshot
  /**
   * 可选：驱动是否支持按 `AgentPromptOptions.signal` 取消当前正在运行的根回合。
   * 缺省 / false 视为不支持；服务对这类驱动取消会返回 false，
   * 不会假装成功。只表示根回合可取消，不代表能停止已派生的后代。
   */
  readonly supportsTurnCancel?: boolean
  /** Mid-turn steer. Missing means unsupported; callers must queue next-turn delivery. */
  steer?(text: string): Promise<{ delivered: boolean; reason?: string }>
  /** Last engine-reported rateLimit observation. Missing stays unknown. */
  readonly lastRateLimit?: import('../../shared/aie-host-observation').RateLimitObservation | null
  /** 可选：只读读取引擎自带的原生会话标题（仅 MiniMax Code 等支持 session/list 标题的驱动实现） */
  readNativeTitle?(timeoutMs?: number): Promise<string | null>
  /**
   * 可选：宿主 MCP（ADE）挂载状态的只读快照（规格 §7.2/§9.2，握手探测用，不发提示词）。
   * 只有把宿主声明交给 Agent 的驱动实现它；没挂时恒为 null。
   */
  readonly hostMcpStatus?: HostMcpAttachState | null
  /** 可选：驱动最近一次取消/超时/中断尝试的诊断；没有发生返回 null */
  getStopDiagnostic?(): AgentStopResult | null
  /**
   * 可选：显式关闭原生会话并等待对端确认（例如 ACP session/close），随后释放本句柄拥有的进程。
   * 不得用进程 kill 或 stdin EOF 冒充原生关闭；不支持显式关闭的驱动可缺省，由服务按能力降级。
   */
  closeSession?(options?: { timeoutMs?: number }): Promise<AgentStopResult>
  /**
   * 可选：回收本句柄自己 spawn 的宿主自有进程树并确认退出；不触碰用户外部运行时。
   * 用于无法取消根回合的驱动（如 zcode 的业务 Stop Run）或显式关闭失败后的可靠隔离兜底。
   */
  stopOwnedProcess?(options?: { timeoutMs?: number }): Promise<AgentStopResult>
  /** 可选：等待本句柄子进程退出并确认是否已退出；缺省时退回 waitForExit + isClosed 判断 */
  waitForExitConfirmed?(timeoutMs?: number): Promise<boolean>
}
