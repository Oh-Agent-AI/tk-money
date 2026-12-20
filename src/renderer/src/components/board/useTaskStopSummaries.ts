import { useEffect, useMemo, useState } from 'react'
import type { Task, TaskStopSummaryView } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

/** 停止阻断写在 Run / 租约上时不一定改 task.updatedAt：看板开启期间按间隔复查一次批量摘要 */
export const STOP_SUMMARY_POLL_MS = 5_000

/**
 * 审查 FIX-05：按看板当前可见任务批量读取宿主未解决停止风险摘要（一次 IPC 返回整批结果）。
 * 项目看板与全局看板共用 useAdeStore 里的 taskStopSummaryByTaskId 缓存。
 */
export function useTaskStopSummaries(
  enabled: boolean,
  tasks: readonly Task[]
): Record<string, TaskStopSummaryView> {
  const cache = useAdeStore((s) => s.taskStopSummaryByTaskId)
  const loadTaskStopSummaries = useAdeStore((s) => s.loadTaskStopSummaries)
  const [pollTick, setPollTick] = useState(0)

  const ids = useMemo(() => [...new Set(tasks.map((task) => task.id))].sort(), [tasks])
  const idsKey = ids.join(',')
  const taskEvidence = useMemo(
    () => tasks.map((task) => `${task.id}:${task.status}:${task.updatedAt}:${task.blockedReason ?? ''}`).join('|'),
    [tasks]
  )

  useEffect(() => {
    if (!enabled || ids.length === 0) return
    void loadTaskStopSummaries(ids)
  }, [enabled, idsKey, taskEvidence, pollTick, loadTaskStopSummaries])

  useEffect(() => {
    if (!enabled || ids.length === 0) return
    const timer = setInterval(() => setPollTick((tick) => tick + 1), STOP_SUMMARY_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, idsKey])

  return cache
}
