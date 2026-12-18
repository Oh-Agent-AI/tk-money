import type { Task } from '../../shared/contracts'
import { isUnresolvedStopBlockReason } from '../agent-session/stop-result'
import { getTaskStopBlockReason, hasUnresolvedStopBlockedRun } from './agent-runs'
import type { AdeStore } from './store'

/** 任务级停止阻断门禁的稳定标识：与租约门禁 STOP_BLOCK_LEASE_GATE 区分，测试可据此断言两道门禁各自生效。 */
export const STOP_BLOCK_TASK_GATE_PREFIX = 'STOP_BLOCK_TASK_GATE'

/** 读取任务当前仍未核实的停止阻断原因：优先展示任务自身的未核实停止文案，其次读持久化在 AgentRun 上的事实。 */
export function getTaskUnresolvedStopBlockReason(store: AdeStore, task: Task): string | null {
  if (isUnresolvedStopBlockReason(task.blockedReason)) return task.blockedReason ?? null
  const runReason = getTaskStopBlockReason(store, task.id)
  if (runReason) return runReason
  return hasUnresolvedStopBlockedRun(store, task.id) ? 'Run 存在未核实的停止阻断' : null
}

export function taskHasUnresolvedStopBlock(store: AdeStore, task: Task): boolean {
  return getTaskUnresolvedStopBlockReason(store, task) !== null
}

export function stopBlockTaskGateMessage(action: string, reason: string): string {
  return `${STOP_BLOCK_TASK_GATE_PREFIX}：任务存在未核实的停止结果（${reason}），${action}被阻断；请先人工核实执行已停止并完成对账`
}
