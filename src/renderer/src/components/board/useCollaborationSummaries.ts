import { useEffect, useMemo, useState } from 'react'
import type { Task } from '@shared/contracts'
import type { TaskCollaborationSummaryView } from '@shared/task-collaboration-view-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  CollaborationSummaryTracker,
  collaborationEvidence,
  hasActiveRun
} from './board-collaboration'

/** 有任务在跑时的复查间隔：到了刷新间隔就重读，活跃数跟着实际证据更新 */
const STALE_CHECK_INTERVAL_MS = 5_000

// 项目看板、全局看板、任务详情共用一份读取记录：同一任务的摘要谁读过都算数
const tracker = new CollaborationSummaryTracker()

/**
 * V1.5-02 AT44：按任务取协作摘要。开关关闭时不发请求；开启后把缺的补上，
 * 运行证据变了、或有任务在跑且缓存过了刷新间隔，就按 CollaborationSummaryTracker 的规则重读。
 */
export function useCollaborationSummaries(
  enabled: boolean,
  tasks: readonly Task[]
): Record<string, TaskCollaborationSummaryView> {
  const cache = useAdeStore((s) => s.taskCollaborationByTaskId)
  const runsByTaskId = useAdeStore((s) => s.taskRunsByTaskId)
  const runningTaskIds = useAdeStore((s) => s.runningTaskIds)
  const loadTaskCollaboration = useAdeStore((s) => s.loadTaskCollaboration)
  const [now, setNow] = useState(() => Date.now())

  const facts = useMemo(
    () =>
      tasks.map((task) => {
        const runs = runsByTaskId[task.id]
        return {
          taskId: task.id,
          evidence: collaborationEvidence(task, runs, runningTaskIds[task.id]),
          active: hasActiveRun(runs, runningTaskIds[task.id])
        }
      }),
    [tasks, runsByTaskId, runningTaskIds]
  )
  // 有任务在跑时定时复查；空闲时不起定时器，也不重渲染
  const anyActive = enabled && facts.some((fact) => fact.active)

  useEffect(() => {
    if (!anyActive) return
    const timer = setInterval(() => setNow(Date.now()), STALE_CHECK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [anyActive])

  useEffect(() => {
    if (!enabled) return
    for (const fact of facts) {
      if (!tracker.due(fact.taskId, fact.evidence, cache[fact.taskId], fact.active, now)) continue
      void loadTaskCollaboration(fact.taskId, (summary) => tracker.markLoaded(fact.taskId, fact.evidence))
    }
  }, [enabled, facts, cache, now, loadTaskCollaboration])

  return cache
}
