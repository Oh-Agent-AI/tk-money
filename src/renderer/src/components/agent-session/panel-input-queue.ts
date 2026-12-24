import type { InputQueueView, QueuedInputDispatchError } from '@shared/chat/input-queue'

export const INPUT_QUEUE_POLL_MS = 2000

export const EMPTY_INPUT_QUEUE_VIEW: InputQueueView = { items: [], lastDispatchError: null }

/** 排队项在列表里的摘要：折叠换行与多余空白，太长截断并加省略号 */
export function summarizeQueuedInputText(text: string, maxLength = 48): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return normalized.slice(0, Math.max(1, maxLength - 1)) + '…'
}

export function queuedInputCountLabel(count: number): string {
  return '已排队 ' + count + ' 条'
}

export function queuedDispatchErrorText(error: QueuedInputDispatchError | null | undefined): string | null {
  if (!error) return null
  const message = (error.message ?? '').trim() || '宿主未给出失败原因'
  return '排队项派发失败：' + message
}

export interface InputQueueClient {
  listQueuedInputs: (sessionId: string) => Promise<InputQueueView>
  cancelQueuedInput: (sessionId: string, queueItemId: string) => Promise<boolean>
}

type TimerHandle = ReturnType<typeof setTimeout>

export interface PanelInputQueueDeps {
  client: InputQueueClient
  pollMs?: number
  setTimer?: (fn: () => void, ms: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}

/**
 * 面板输入队列的渲染层投影控制器。
 * 宿主是唯一事实源；这里只做按会话的读取、取消与低频轮询（仍有排队项时才跑）。
 * 排队项不写进消息流，也不归属当前回合。
 */
export class PanelInputQueueController {
  private readonly client: InputQueueClient
  private readonly pollMs: number
  private readonly setTimerFn: (fn: () => void, ms: number) => TimerHandle
  private readonly clearTimerFn: (handle: TimerHandle) => void
  private sessionId: string | null = null
  private view: InputQueueView = EMPTY_INPUT_QUEUE_VIEW
  private seq = 0
  private pollTimer: TimerHandle | null = null
  private readonly listeners = new Set<(view: InputQueueView) => void>()

  constructor(deps: PanelInputQueueDeps) {
    this.client = deps.client
    this.pollMs = deps.pollMs ?? INPUT_QUEUE_POLL_MS
    this.setTimerFn = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimerFn = deps.clearTimer ?? ((handle) => clearTimeout(handle))
  }

  getSessionId(): string | null {
    return this.sessionId
  }

  getView(): InputQueueView {
    return this.view
  }

  subscribe(listener: (view: InputQueueView) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(view: InputQueueView): void {
    this.view = view
    for (const listener of [...this.listeners]) listener(view)
  }

  /** 切换当前查看的会话：清空旧投影、停止旧轮询，并立刻读取新会话的队列 */
  setSession(sessionId: string | null): void {
    if (this.sessionId === sessionId) {
      if (sessionId !== null) void this.refresh()
      else this.stopPolling()
      return
    }
    this.sessionId = sessionId
    this.seq += 1
    this.stopPolling()
    this.emit(EMPTY_INPUT_QUEUE_VIEW)
    if (sessionId !== null) void this.refresh()
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      this.clearTimerFn(this.pollTimer)
      this.pollTimer = null
    }
  }

  private schedulePolling(): void {
    if (this.sessionId === null || this.view.items.length === 0) {
      this.stopPolling()
      return
    }
    if (this.pollTimer !== null) return
    this.pollTimer = this.setTimerFn(() => {
      this.pollTimer = null
      void this.refresh()
    }, this.pollMs)
  }

  async refresh(sessionId: string | null = this.sessionId): Promise<void> {
    if (sessionId === null || sessionId !== this.sessionId) return
    const seq = this.seq
    let view: InputQueueView
    try {
      view = await this.client.listQueuedInputs(sessionId)
    } catch {
      // 读取失败保持上一次投影；下一个事件或轮询再对账
      if (seq === this.seq && sessionId === this.sessionId) this.schedulePolling()
      return
    }
    if (seq !== this.seq || sessionId !== this.sessionId) return
    this.emit(view)
    this.schedulePolling()
  }

  async cancel(queueItemId: string): Promise<boolean> {
    const sessionId = this.sessionId
    if (sessionId === null) return false
    try {
      const cancelled = await this.client.cancelQueuedInput(sessionId, queueItemId)
      await this.refresh(sessionId)
      return cancelled
    } catch (err) {
      await this.refresh(sessionId)
      throw err
    }
  }

  dispose(): void {
    this.seq += 1
    this.sessionId = null
    this.stopPolling()
    this.listeners.clear()
    this.view = EMPTY_INPUT_QUEUE_VIEW
  }
}
