import { useEffect, useMemo, useState } from 'react'
import type { Asset, Task, TaskCandidateCheckSummaryView } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

export const CANDIDATE_CHECK_POLL_MS = 5_000

export function useTaskCandidateChecks(
  enabled: boolean,
  tasks: readonly Task[],
  assets: readonly Asset[]
): Record<string, TaskCandidateCheckSummaryView> {
  const cache = useAdeStore((s) => s.taskCandidateCheckByTaskId)
  const loadTaskCandidateChecks = useAdeStore((s) => s.loadTaskCandidateChecks)
  const [pollTick, setPollTick] = useState(0)

  const ids = useMemo(() => [...new Set(tasks.map((task) => task.id))].sort(), [tasks])
  const idsKey = ids.join(',')
  const taskEvidence = useMemo(
    () => tasks.map((task) => `${task.id}:${task.status}:${task.updatedAt}:${task.targetArtifactId ?? ''}`).join('|'),
    [tasks]
  )
  const assetEvidence = useMemo(() => {
    const visible = new Set(ids)
    return assets
      .filter((asset) => asset.taskId && visible.has(asset.taskId))
      .map((asset) => `${asset.id}:${asset.taskId}:${asset.runId ?? ''}:${asset.verificationStatus}:${asset.filePath}`)
      .join('|')
  }, [assets, idsKey])

  useEffect(() => {
    if (!enabled || ids.length === 0) return
    void loadTaskCandidateChecks(ids)
  }, [enabled, idsKey, taskEvidence, assetEvidence, pollTick, loadTaskCandidateChecks])

  useEffect(() => {
    if (!enabled || ids.length === 0) return
    const timer = setInterval(() => setPollTick((tick) => tick + 1), CANDIDATE_CHECK_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, idsKey])

  return cache
}
