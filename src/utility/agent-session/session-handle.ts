/**
 * service / session-manager 依赖的最小会话面。
 *
 * 两种实现都在结构上满足它：
 * - `DshAcpSession`：常驻 ACP 进程，多轮流式事件；
 * - `CliResumeSession`：按消息一个进程的 resume 型适配器（zcode / mcode）。
 */
export interface AgentSessionHandle {
  /** 常驻型在此 spawn+握手；resume 型只确认初始会话 id（可能为空串） */
  start(): Promise<{ sessionId: string }>
  prompt(text: string, options?: { timeoutMs?: number }): Promise<{ stopReason: string; text: string }>
  close(): void
  waitForExit(timeoutMs?: number): Promise<void>
  readonly isClosed: boolean
  /** 当前已知的原生会话 id；resume 型在每条消息后可能更新 */
  readonly sessionId: string
}
