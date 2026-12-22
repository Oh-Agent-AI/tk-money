import { useEffect, useMemo, useState } from 'react'
import type { Task } from '@shared/contracts'
import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

export const BOARD_SUMMARY_POLL_MS = 5_000

/** D5-D 只读看板摘要：按项目分组批量读取（每批最多 100 张），旧响应不覆盖新状态。 */
export function useTaskBoardSummaries(
  enabled: boolean,
  tasks: readonly Task[]
): Record<string, TaskBoardSummaryView> {
  const cache = useAdeStore((s) => s.taskBoardSummaryByTaskId)
  const loadTaskBoardSummaries = useAdeStore((s) => s.loadTaskBoardSummaries)
  const [pollTick, setPollTick] = useState(0)

  const groups = useMemo(() => {
    const byProject = new Map<string, string[]>()
    for (const task of tasks) {
      const list = byProject.get(task.projectId) ?? []
      list.push(task.id)
      byProject.set(task.projectId, list)
    }
    return [...byProject.entries()].map(([projectId, ids]) => ({
      projectId,
      ids: [...new Set(ids)].sort(),
      key: [...new Set(ids)].sort().join(',')
    }))
  }, [tasks])
  const groupsKey = groups.map((group) => `${group.projectId}:${group.key}`).join('|')
  const evidence = useMemo(
    () => tasks.map((task) => `${task.id}:${task.status}:${task.updatedAt}:${task.targetArtifactId ?? ''}:${task.blockedReason ?? ''}`).join('|'),
    [tasks]
  )

  useEffect(() => {
    if (!enabled) return
    for (const group of groups) {
      if (group.ids.length > 0) void loadTaskBoardSummaries(group.projectId, group.ids)
    }
  }, [enabled, groupsKey, evidence, pollTick, loadTaskBoardSummaries])

  useEffect(() => {
    if (!enabled || groups.length === 0) return
    const timer = setInterval(() => setPollTick((tick) => tick + 1), BOARD_SUMMARY_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, groupsKey])

  return cache
}
