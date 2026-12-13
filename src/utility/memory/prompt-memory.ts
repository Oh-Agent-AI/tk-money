import {
  PROJECT_MEMORY_LIMITS,
  type ProjectMemoryEntry,
  type PromptMemoryEntry
} from '../../shared/contracts'

/** 按码点计字数，中文与 emoji 均算一个字 */
export function countMemoryChars(text: string): number {
  return Array.from(text).length
}

/**
 * 记忆条目给人看的日期，按本地时间取年月日：界面上的时间显示的是本地时间，
 * MEMORY.md 和提示词里的日期要和它一致（直接截 UTC 时间串的话，本地 0 点到 8 点存的记忆会差一天）。
 * 只有日期没有时间的串原样返回。
 */
export function memoryEntryDate(createdAt: string): string {
  const trimmed = createdAt.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return trimmed.slice(0, 10) || '未知日期'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`
}

/**
 * 选出带进管家提示词的项目记忆（spec §6.2）：
 * - 按创建时间从新到旧排序（创建时间相同时保留调用方顺序）；
 * - 最多取 PROJECT_MEMORY_LIMITS.count 条，合计不超过 PROJECT_MEMORY_LIMITS.totalChars 字；
 * - 条数与字数冲突时以字数上限为准；触及上限后，其余更旧的条目全部标为 inPrompt: false。
 */
export function selectMemoryForPrompt(
  entries: readonly ProjectMemoryEntry[]
): PromptMemoryEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (a.createdAt === b.createdAt) return 0
    return b.createdAt > a.createdAt ? 1 : -1
  })

  let carriedCount = 0
  let carriedChars = 0
  let exhausted = false

  return sorted.map((entry) => {
    if (exhausted) {
      return { ...entry, inPrompt: false }
    }
    const len = countMemoryChars(entry.content)
    if (
      carriedCount + 1 > PROJECT_MEMORY_LIMITS.count ||
      carriedChars + len > PROJECT_MEMORY_LIMITS.totalChars
    ) {
      exhausted = true
      return { ...entry, inPrompt: false }
    }
    carriedCount += 1
    carriedChars += len
    return { ...entry, inPrompt: true }
  })
}
