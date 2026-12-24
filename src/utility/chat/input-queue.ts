import { randomUUID } from 'node:crypto'
import type {
  InputQueueView,
  QueuedInputDispatchError,
  QueuedInputItem,
  QueuedInputReceipt
} from '../../shared/chat/input-queue'
import type { QuotedMessageRef } from '../../shared/chat/contracts'

export interface ScopeInputQueueMeta {
  /** 用户原话 */
  text: string
  /** 幂等键：同一范围内重复提交同一个键不会排两次 */
  clientRequestId?: string | null
  quotedMessageRef?: QuotedMessageRef | null
}

export interface ScopeInputQueueOptions<TPayload> {
  /** 队列范围：面板按 sessionId，群聊 / 项目群按 projectId */
  scopeOf: (payload: TPayload) => string
  /** 真正派发一项；排队项的失败只记录，不阻塞后面的项 */
  dispatch: (payload: TPayload, context: { queueItemId: string }) => Promise<unknown>
  now?: () => number
}

interface QueueEntry<TPayload> {
  queueItemId: string
  payload: TPayload
  text: string
  clientRequestId: string | null
  quotedMessageRef: QuotedMessageRef | null
  queuedAt: number
}

interface ScopeState<TPayload> {
  running: boolean
  entries: QueueEntry<TPayload>[]
  lastDispatchError: QueuedInputDispatchError | null
}

export type ScopeInputSubmitResult =
  | { queued: false; promise: Promise<unknown> }
  | { queued: true; receipt: QueuedInputReceipt }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 按范围串行的用户输入队列（宿主权威）。
 *
 * - 空闲时提交立即派发，调用方拿到 promise，可以像以前一样等结果、让错误原样抛出去；
 * - 有在途回合时提交只入队并立即返回回执，前面的回合结束后按 FIFO 逐条派发；
 * - 排队项派发失败只记进 lastDispatchError，不卡住后面的项（对齐 ZCode 的 autoDrain）；
 * - 队列不持久化：进程退出即丢，客户端对账后由用户决定是否重发。
 */
export class ScopeInputQueue<TPayload> {
  private readonly states = new Map<string, ScopeState<TPayload>>()
  private readonly now: () => number

  constructor(private readonly options: ScopeInputQueueOptions<TPayload>) {
    this.now = options.now ?? (() => Date.now())
  }

  submit(payload: TPayload, meta: ScopeInputQueueMeta): ScopeInputSubmitResult {
    const scopeId = this.options.scopeOf(payload)
    const state = this.ensure(scopeId)
    // 新的一次提交开始：上一条排队项的失败说明到此为止，不让它一直挂在界面上
    state.lastDispatchError = null
    const clientRequestId = meta.clientRequestId ?? null

    if (clientRequestId) {
      const existingIndex = state.entries.findIndex((entry) => entry.clientRequestId === clientRequestId)
      if (existingIndex >= 0) {
        return {
          queued: true,
          receipt: { queueItemId: state.entries[existingIndex].queueItemId, position: existingIndex + 1 }
        }
      }
    }

    if (!state.running && state.entries.length === 0) {
      state.running = true
      const queueItemId = `qin_${randomUUID()}`
      return { queued: false, promise: this.dispatchNow(scopeId, state, payload, queueItemId) }
    }

    const entry: QueueEntry<TPayload> = {
      queueItemId: `qin_${randomUUID()}`,
      payload,
      text: meta.text,
      clientRequestId,
      quotedMessageRef: meta.quotedMessageRef ?? null,
      queuedAt: this.now()
    }
    state.entries.push(entry)
    return { queued: true, receipt: { queueItemId: entry.queueItemId, position: state.entries.length } }
  }

  list(scopeId: string): InputQueueView {
    const state = this.states.get(scopeId)
    if (!state) return { items: [], lastDispatchError: null }
    const items: QueuedInputItem[] = state.entries.map((entry, index) => ({
      queueItemId: entry.queueItemId,
      position: index + 1,
      text: entry.text,
      clientRequestId: entry.clientRequestId,
      quotedMessageRef: entry.quotedMessageRef,
      queuedAt: entry.queuedAt
    }))
    return { items, lastDispatchError: state.lastDispatchError }
  }

  /** 取消一项仍在排队的输入；已经在途的项取消不了（走各自的取消回合接口） */
  cancel(scopeId: string, queueItemId: string): boolean {
    const state = this.states.get(scopeId)
    if (!state) return false
    const index = state.entries.findIndex((entry) => entry.queueItemId === queueItemId)
    if (index < 0) return false
    state.entries.splice(index, 1)
    return true
  }

  private ensure(scopeId: string): ScopeState<TPayload> {
    const existing = this.states.get(scopeId)
    if (existing) return existing
    const created: ScopeState<TPayload> = { running: false, entries: [], lastDispatchError: null }
    this.states.set(scopeId, created)
    return created
  }

  private async dispatchNow(
    scopeId: string,
    state: ScopeState<TPayload>,
    payload: TPayload,
    queueItemId: string
  ): Promise<unknown> {
    try {
      return await this.options.dispatch(payload, { queueItemId })
    } catch (error) {
      state.lastDispatchError = { queueItemId, message: messageOf(error), at: this.now() }
      throw error
    } finally {
      void this.drain(scopeId, state)
    }
  }

  private async drain(scopeId: string, state: ScopeState<TPayload>): Promise<void> {
    while (state.entries.length > 0) {
      const entry = state.entries.shift()
      if (!entry) continue
      try {
        await this.options.dispatch(entry.payload, { queueItemId: entry.queueItemId })
      } catch (error) {
        state.lastDispatchError = {
          queueItemId: entry.queueItemId,
          message: messageOf(error),
          at: this.now()
        }
      }
    }
    state.running = false
    if (state.lastDispatchError === null) this.states.delete(scopeId)
  }
}

