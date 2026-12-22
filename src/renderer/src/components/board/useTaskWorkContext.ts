import { useEffect, useMemo } from 'react'
import type { Task } from '@shared/contracts'
import type {
  PlanPatchHistoryEntryView,
  TaskWorkContextView
} from '@shared/d5d-board-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

const EMPTY_HISTORY: PlanPatchHistoryEntryView[] = []

export function useTaskWorkContext(
  enabled: boolean,
  task: Task | null,
  runId?: string | null
): {
  context: TaskWorkContextView | null
  planHistory: PlanPatchHistoryEntryView[]
} {
  const context = useAdeStore((s) => (task ? s.taskWorkContextByTaskId[task.id] ?? null : null))
  const planHistory = useAdeStore((s) => (task ? s.taskPlanChangeHistoryByTaskId[task.id] ?? EMPTY_HISTORY : EMPTY_HISTORY))
  const loadTaskWorkContext = useAdeStore((s) => s.loadTaskWorkContext)
  const loadTaskPlanChangeHistory = useAdeStore((s) => s.loadTaskPlanChangeHistory)

  const taskEvidence = useMemo(
    () => (task ? `${task.id}:${task.status}:${task.updatedAt}:${task.targetArtifactId ?? ''}:${task.blockedReason ?? ''}` : ''),
    [task]
  )

  useEffect(() => {
    if (!enabled || !task) return
    void loadTaskWorkContext(task.projectId, task.id, runId ?? null)
    void loadTaskPlanChangeHistory(task.projectId, task.id)
  }, [enabled, task?.id, task?.projectId, runId, taskEvidence, loadTaskWorkContext, loadTaskPlanChangeHistory])

  return { context, planHistory }
}
