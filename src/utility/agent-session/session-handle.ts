import type { AgentTurnUsage } from '../../shared/contracts'
import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentDriverEvent } from './driver-events'

/**
 * service / session-manager 依赖的最小会话面。
 *
 * 三种实现都在结构上满足它：
 * - `DshAcpSession`：常驻 ACP 进程，多轮流式事件（DSH、MiniMax Code）；
 * - `CodexAppServerSession`：常驻 `codex app-server` 进程；
 * - `CliResumeSession`：按消息一个进程的 resume 型适配器（zcode）。
 */

/** 一回合里交给驱动的选项；驱动不支持的部分（如输出结构）原样忽略 */
export interface AgentPromptOptions {
  timeoutMs?: number
  signal?: AbortSignal
  onEvent?: (event: AgentDriverEvent) => void
  /** 驱动支持时下发给 Agent 的输出结构；不支持时忽略 */
  outputSchema?: Record<string, unknown>
  /** 宿主分配的本次派发标识；驱动应把它回填到事件元数据里，便于过滤迟到事件 */
  attemptId?: string
}

export interface AgentPromptResult {
  stopReason: string
  text: string
  /** 驱动能给到时的本回合用量 */
  usage?: AgentTurnUsage | null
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

export interface AgentSessionHandle {
  /** 常驻型在此 spawn+握手；resume 型只确认初始会话 id（可能为空串） */
  start(): Promise<{ sessionId: string; modelUsed?: string | null }>
  prompt(text: string, options?: AgentPromptOptions): Promise<AgentPromptResult>
  close(): void
  waitForExit(timeoutMs?: number): Promise<void>
  readonly isClosed: boolean
  /** 当前已知的原生会话 id；resume 型在每条消息后可能更新 */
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
   * 缺省 / false 视为不支持（zcode 的 resume 适配器就没有）；服务对这类驱动取消会返回 false，
   * 不会假装成功。只表示根回合可取消，不代表能停止已派生的后代。
   */
  readonly supportsTurnCancel?: boolean
  /** 可选：只读读取引擎自带的原生会话标题（仅 MiniMax Code 等支持 session/list 标题的驱动实现） */
  readNativeTitle?(timeoutMs?: number): Promise<string | null>
}
