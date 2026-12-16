/**
 * TK-Money V1.4 R4 M5-E：工单状态写入 → 确定性 Manager 复查。
 *
 * 写入路径（任务 failed/cancelled、验收退回、覆盖补丁、证据撤销/换版/基线改版）
 * 在同一事务内调用这里的触发函数：runWorkOrderRecheck 读取写入后的状态，幂等落
 * blocker，并通过既有 manager_events 的 work_order_recheck 事件进入原租约 / 退避重试 /
 * needs_manual 路径。不新增事件类型，也不新增队列。
 *
 * 批量延后：applyWorkOrderPatch 在一个事务里会连续 transitionTask。
 * withDeferredWorkOrderRechecks 把同一事务中的多次写入合并为事务末尾的一次复查，
 * 避免用补丁执行到一半的状态生成错误的事件键。
 */
import type { AdeStore } from './store'
import { getWorkOrder } from './work-orders'
import { nowIso, type SqlRow } from './store-shared'
import { runWorkOrderRecheck, type RunWorkOrderRecheckResult } from './work-order-recheck'

export interface TriggerWorkOrderRecheckOptions {
  /** 与触发写入同一时刻的时间（时间来自调用方，不在触发层另取时钟）。缺省取当前时间。 */
  now?: string
}

interface DeferredRecheckState {
  depth: number
  pending: Map<string, string>
}

const deferredByStore = new WeakMap<AdeStore, DeferredRecheckState>()

function linkedOrderId(store: AdeStore, taskId: string): string | null {
  const row = store.db
    .prepare('SELECT order_id FROM work_order_task_links WHERE task_id = ?')
    .get(taskId) as SqlRow | undefined
  return row ? String(row.order_id) : null
}

function runRecheckIfEligible(store: AdeStore, orderId: string, now: string): RunWorkOrderRecheckResult | null {
  const order = getWorkOrder(store, orderId)
  if (!order) return null
  if (order.baselineVersion < 1) return null
  // 关闭 / 取消的工单不再自动派工。已入队的事件在消费前门禁里还会再复核一遍关闭状态。
  if (order.state === 'closed' || order.state === 'cancelled') return null
  return runWorkOrderRecheck(store, { orderId, now })
}

/**
 * 在工单写入事务里触发确定性复查。不在 deferral 中时立即 runWorkOrderRecheck；
 * 在 deferral 中时只登记 orderId，由 withDeferredWorkOrderRechecks 在末尾统一 flush。
 */
export function triggerWorkOrderRecheckForOrder(
  store: AdeStore,
  orderId: string,
  options: TriggerWorkOrderRecheckOptions = {}
): RunWorkOrderRecheckResult | null {
  const now = options.now ?? nowIso()
  const active = deferredByStore.get(store)
  if (active) {
    active.pending.set(orderId, now)
    return null
  }
  return runRecheckIfEligible(store, orderId, now)
}

/** 任务通过唯一 TaskLink 归属一张工单；未关联工单的任务不产生工单复查事件。 */
export function triggerWorkOrderRecheckForTask(
  store: AdeStore,
  taskId: string,
  options: TriggerWorkOrderRecheckOptions = {}
): RunWorkOrderRecheckResult | null {
  const orderId = linkedOrderId(store, taskId)
  if (!orderId) return null
  return triggerWorkOrderRecheckForOrder(store, orderId, options)
}

/**
 * 同一事务里的多次写入只在末尾 flush 一次（同一工单只登记一次）。
 * 回调抛出时不 flush，由外层事务回滚。
 */
export function withDeferredWorkOrderRechecks<T>(store: AdeStore, fn: () => T): T {
  const active = deferredByStore.get(store)
  if (active) {
    active.depth += 1
    try {
      return fn()
    } finally {
      active.depth -= 1
    }
  }
  const state: DeferredRecheckState = { depth: 1, pending: new Map<string, string>() }
  deferredByStore.set(store, state)
  try {
    const value = fn()
    for (const [orderId, now] of state.pending) {
      runRecheckIfEligible(store, orderId, now)
    }
    return value
  } finally {
    deferredByStore.delete(store)
  }
}
