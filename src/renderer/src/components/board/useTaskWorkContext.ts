import { useCallback, useEffect, useMemo } from 'react'
import type { Task } from '@shared/contracts'
import type {
  PlanPatchHistoryEntryView,
  TaskWorkContextView
} from '@shared/d5d-board-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

import { BOARD_SUMMARY_POLL_MS } from './useTaskBoardSummaries'

const EMPTY_HISTORY: PlanPatchHistoryEntryView[] = []

export function useTaskWorkContext(
  enabled: boolean,
  task: Task | null,
  runId?: string | null
): {
  stale: boolean
  refresh: () => void
  context: TaskWorkContextView | null
  planHistory: PlanPatchHistoryEntryView[]
} {
  const context = useAdeStore((s) => (task ? s.taskWorkContextByTaskId[task.id] ?? null : null))
  const planHistory = useAdeStore((s) => (task ? s.taskPlanChangeHistoryByTaskId[task.id] ?? EMPTY_HISTORY : EMPTY_HISTORY))
  const loadTaskWorkContext = useAdeStore((s) => s.loadTaskWorkContext)
  const loadTaskPlanChangeHistory = useAdeStore((s) => s.loadTaskPlanChangeHistory)

  const tasks = useAdeStore((s) => s.tasks)
  const id = task?.id
  const projectId = task?.projectId
  const stale = useAdeStore((s) => Boolean(id && (s.contextReadFailed[id] || s.historyReadFailed[id])))
  const evidence = useMemo(() => tasks
    .filter((item) => item.projectId === projectId)
    .map((item) => [item.id, item.updatedAt, item.status, item.targetArtifactId, item.blockedReason].join(':'))
    .join('|'), [tasks, projectId])

  const refresh = useCallback(() => {
    if (!enabled || !id || !projectId) return
    void loadTaskWorkContext(projectId, id, runId)
    void loadTaskPlanChangeHistory(projectId, id)
  }, [enabled, id, projectId, runId, loadTaskWorkContext, loadTaskPlanChangeHistory])

  useEffect(refresh, [refresh, evidence])
  useEffect(() => {
    if (!enabled || !id) return
    const timer = setInterval(refresh, BOARD_SUMMARY_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, id, refresh])

  return { context, planHistory, stale, refresh }
}
