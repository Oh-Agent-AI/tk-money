import { useMemo } from 'react'
import { buildNeedsYouItems, type NeedsYouItem } from '@renderer/lib/needs-you-items'
import { useAdeStore } from '@renderer/store/useAdeStore'

// Shared source for the 待你处理 badge, sidebar count and NeedsYouPanel so
// all three always show the same open item count.
export function useNeedsYouItems(): NeedsYouItem[] {
  const {
    workbench,
    accounts,
    skus,
    executorCapabilities,
    runningTaskIds,
    resolveApproval,
    selectTask,
    runTaskExecutor,
    reviewTask,
    setPrimaryView
  } = useAdeStore()

  return useMemo(
    () =>
      buildNeedsYouItems({
        workbench,
        accounts,
        skus,
        executorCapabilities,
        runningTaskIds,
        actions: {
          resolveApproval,
          selectTask,
          runTaskExecutor,
          reviewTask,
          setPrimaryView
        }
      }),
    [
      workbench,
      accounts,
      skus,
      executorCapabilities,
      runningTaskIds,
      resolveApproval,
      selectTask,
      runTaskExecutor,
      reviewTask,
      setPrimaryView
    ]
  )
}
