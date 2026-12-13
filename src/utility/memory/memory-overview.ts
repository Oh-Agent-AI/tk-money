import { PROJECT_MEMORY_LIMITS, type ProjectMemoryOverview } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { memoryFileError } from './memory-file'
import { countMemoryChars, selectMemoryForPrompt } from './prompt-memory'

/**
 * 汇总项目的记忆列表、提示词带入计数与 MEMORY.md 上一次写入状态。
 */
export function memoryOverview(store: AdeStore, projectId: string): ProjectMemoryOverview {
  const entries = selectMemoryForPrompt(store.listProjectMemory(projectId))
  let carriedCount = 0
  let carriedChars = 0
  for (const entry of entries) {
    if (entry.inPrompt) {
      carriedCount += 1
      carriedChars += countMemoryChars(entry.content)
    }
  }
  return {
    entries,
    carriedCount,
    carriedChars,
    omittedCount: entries.length - carriedCount,
    limitCount: PROJECT_MEMORY_LIMITS.count,
    limitChars: PROJECT_MEMORY_LIMITS.totalChars,
    memoryFileError: memoryFileError(projectId)
  }
}
