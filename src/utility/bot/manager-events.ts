/**
 * Manager 事件唤醒的批处理、去重与频控（SPEC V1.1 §10）。
 *
 * 三层语义严格分开：
 * - 去重：eventId 在主键上唯一（db/manager-events.ts）。
 * - 批处理：一次回合取走当前全部 pending 事件，渲染时保留每个事件对象。
 * - 频控：距上次成功唤醒不足 windowMs 时只延后（事件保持 pending），绝不丢弃。
 *
 * 同一项目的串行由 ManagerTurnGate 保证，事件状态只是持久化投递记录。
 */
import { randomUUID } from 'node:crypto'
import type { BotMessage } from '../../shared/contracts'
import type { ManagerTurnResult } from './manager-turn'
import type { AdeStore } from '../db/store'
import {
  countPendingManagerEvents,
  getLastManagerEventProcessedAt,
  listPendingManagerEvents,
  markManagerEventsProcessed,
  markManagerEventsProcessing,
  resetManagerEventsToPending,
  type ManagerEventRecord
} from '../db/manager-events'

export const DEFAULT_MANAGER_EVENT_WINDOW_MS = 10 * 60 * 1000

/** 同项目 Manager 回合串行闸门：短信/事件同时到达时排队，不并发。 */
export class ManagerTurnGate {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(projectId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    this.tails.set(projectId, tail)
    return next.finally(() => {
      if (this.tails.get(projectId) === tail) this.tails.delete(projectId)
    })
  }

  isBusy(projectId: string): boolean {
    return this.tails.has(projectId)
  }
}

export interface ManagerEventTurnResult {
  result: ManagerTurnResult
  message: BotMessage
}

export type ManagerEventTurnRunner = (input: {
  projectId: string
  text: string
  events: ManagerEventRecord[]
}) => Promise<ManagerEventTurnResult>

export interface ManagerEventDispatcherOptions {
  store: AdeStore
  runTurn: ManagerEventTurnRunner
  gate?: ManagerTurnGate
  windowMs?: number
  now?: () => number
  /** 每批最多取多少条 pending 事件（多的留在 pending 下一批继续，不丢）。 */
  batchSize?: number
}

export type ManagerEventDrainStatus = 'empty' | 'rate_limited' | 'processed' | 'failed'

export interface ManagerEventDrainResult {
  status: ManagerEventDrainStatus
  eventIds: string[]
  events?: ManagerEventRecord[]
  result?: ManagerTurnResult
  message?: BotMessage
  nextAllowedAt?: string
  error?: string
  remainingPending: number
}

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson)
  } catch {
    return null
  }
}

/** 把整批事件对象原样渲染进 Manager 回合文本；不丢任何一条。 */
export function renderManagerEventBatch(events: readonly ManagerEventRecord[]): string {
  const lines: string[] = [
    '【经营事件唤醒】',
    '以下事件在同一批 Manager 回合中合并处理。必须保留每一条事件（eventId 均在其中），并逐条给出处理结论，不得丢弃：'
  ]
  for (const [index, event] of events.entries()) {
    const payload = parsePayload(event.payloadJson)
    lines.push(
      `${index + 1}. ${JSON.stringify({
        eventId: event.eventId,
        type: event.type,
        ref: event.ref,
        occurredAt: event.occurredAt,
        stateVersion: event.stateVersion,
        ...(payload !== null ? { payload } : {})
      })}`
    )
  }
  lines.push('请结合当前经营上下文判断是否需要管理动作；没有把握时说明未处理问题或请求 CEO 确认。')
  return lines.join('\n')
}

export function createManagerEventDispatcher(options: ManagerEventDispatcherOptions): {
  drain(projectId: string, drainOptions?: { force?: boolean; nowMs?: number }): Promise<ManagerEventDrainResult>
  pendingCount(projectId: string): number
} {
  const { store } = options
  const windowMs = Math.max(0, Math.floor(options.windowMs ?? DEFAULT_MANAGER_EVENT_WINDOW_MS))
  const clock = options.now ?? (() => Date.now())
  const gate = options.gate ?? new ManagerTurnGate()
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 100))

  async function drainNow(
    projectId: string,
    drainOptions: { force?: boolean; nowMs?: number }
  ): Promise<ManagerEventDrainResult> {
    if (!store.getProject(projectId)) {
      return { status: 'empty', eventIds: [], remainingPending: 0, error: '项目不存在' }
    }
    const events = listPendingManagerEvents(store, projectId, batchSize)
    const remainingPending = countPendingManagerEvents(store, projectId)
    if (events.length === 0) {
      return { status: 'empty', eventIds: [], remainingPending: 0 }
    }
    const eventIds = events.map((event) => event.eventId)
    const nowMs = drainOptions.nowMs ?? clock()
    const lastProcessedAt = getLastManagerEventProcessedAt(store, projectId)
    if (!drainOptions.force && windowMs > 0 && lastProcessedAt) {
      const lastMs = Date.parse(lastProcessedAt)
      if (Number.isFinite(lastMs) && nowMs - lastMs < windowMs) {
        return {
          status: 'rate_limited',
          eventIds,
          events,
          nextAllowedAt: new Date(lastMs + windowMs).toISOString(),
          remainingPending
        }
      }
    }

    const turnId = `mgr_event_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    markManagerEventsProcessing(store, projectId, eventIds, turnId)
    try {
      const text = renderManagerEventBatch(events)
      const turn = await options.runTurn({ projectId, text, events })
      if (turn.result.error) {
        resetManagerEventsToPending(store, projectId, eventIds)
        return {
          status: 'failed', eventIds, events, result: turn.result, message: turn.message,
          error: turn.result.error.reason, remainingPending: countPendingManagerEvents(store, projectId)
        }
      }
      markManagerEventsProcessed(store, projectId, eventIds, new Date(nowMs).toISOString())
      return {
        status: 'processed',
        eventIds,
        events,
        result: turn.result,
        message: turn.message,
        remainingPending: countPendingManagerEvents(store, projectId)
      }
    } catch (err) {
      resetManagerEventsToPending(store, projectId, eventIds)
      return {
        status: 'failed',
        eventIds,
        events,
        error: err instanceof Error ? err.message : String(err),
        remainingPending: countPendingManagerEvents(store, projectId)
      }
    }
  }

  return {
    drain(projectId, drainOptions = {}) {
      return gate.run(projectId, () => drainNow(projectId, drainOptions))
    },
    pendingCount(projectId) {
      return countPendingManagerEvents(store, projectId)
    }
  }
}
