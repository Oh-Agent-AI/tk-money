import type { Task, TaskStopSummaryView } from '../../shared/contracts'
import { isUnresolvedStopBlockReason } from '../agent-session/stop-result'
import { getTaskStopBlockReason, hasUnresolvedStopBlockedRun } from './agent-runs'
import type { AdeStore } from './store'
import type { SqlRow } from './store-shared'

const STOP_SUMMARY_CHUNK_SIZE = 500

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

/**
 * 审查 FIX-05：批量计算一组任务的未解决停止风险摘要（看板一次读取，不逐卡发 IPC）。
 * 口径与宿主门禁一致：
 * - 任务 / 运行门禁 = getTaskUnresolvedStopBlockReason（task.blockedReason 停止前缀，或任意 agent_runs
 *   行上尚未清除的 stop_blocked_reason，不只看最近一次 run）；
 * - 另叠加 runTaskExecutor 同样强制的 Worker 租约停止阻断（listStopBlockedWorkerLeases 的批量 SQL 同条件）。
 */
export function getTasksStopSummary(store: AdeStore, taskIds: readonly string[]): TaskStopSummaryView[] {
  const uniqueIds = [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  const byId = new Map<string, TaskStopSummaryView>()

  for (let start = 0; start < uniqueIds.length; start += STOP_SUMMARY_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + STOP_SUMMARY_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const tasks = store.db
      .prepare(`SELECT id, project_id, blocked_reason FROM tasks WHERE id IN (${placeholders})`)
      .all(...chunk) as SqlRow[]
    if (tasks.length === 0) continue

    const presentIds = tasks.map((row) => String(row.id))
    const presentPlaceholders = presentIds.map(() => '?').join(', ')
    const runRows = store.db
      .prepare(
        `SELECT task_id, stop_blocked_reason FROM agent_runs
         WHERE task_id IN (${presentPlaceholders}) AND stop_blocked_reason IS NOT NULL
         ORDER BY started_at DESC, rowid DESC`
      )
      .all(...presentIds) as SqlRow[]
    const hasBlockedRun = new Set<string>()
    const latestRunReason = new Map<string, string>()
    for (const row of runRows) {
      const taskId = String(row.task_id)
      hasBlockedRun.add(taskId)
      if (!latestRunReason.has(taskId)) {
        const text = String(row.stop_blocked_reason ?? '')
        if (text) latestRunReason.set(taskId, text)
      }
    }

    const leaseRows = store.db
      .prepare(
        `SELECT DISTINCT s.task_id AS task_id FROM collab_resource_leases l
         JOIN collab_worker_scopes s ON s.id = l.scope_id
         LEFT JOIN agent_runs r ON r.id = s.run_id
         WHERE l.status = 'held' AND (l.release_blocked_reason IS NOT NULL OR r.stop_blocked_reason IS NOT NULL)
           AND s.task_id IN (${presentPlaceholders})`
      )
      .all(...presentIds) as SqlRow[]
    const leaseBlockedTaskIds = new Set(leaseRows.map((row) => String(row.task_id)))

    for (const row of tasks) {
      const taskId = String(row.id)
      const taskBlockedReason = row.blocked_reason == null ? null : String(row.blocked_reason)
      const taskReason = isUnresolvedStopBlockReason(taskBlockedReason) ? taskBlockedReason : null
      const runReason = latestRunReason.get(taskId) ?? (hasBlockedRun.has(taskId) ? 'Run 存在未核实的停止阻断' : null)
      const leaseBlocked = leaseBlockedTaskIds.has(taskId)
      const stopUnverified = Boolean(taskReason || runReason || leaseBlocked)
      const reason = taskReason ?? runReason ?? (leaseBlocked ? 'Worker 资源租约停止结果未核实' : null)
      byId.set(taskId, {
        taskId,
        projectId: String(row.project_id),
        stopUnverified,
        reason
      })
    }
  }

  return uniqueIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}
