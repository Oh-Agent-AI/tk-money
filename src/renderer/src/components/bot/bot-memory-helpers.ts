import { PROJECT_MEMORY_LIMITS } from '@shared/contracts'
import type {
  ProjectMemoryOverview,
  ProjectMemorySource,
  PromptMemoryEntry
} from '@shared/contracts'

// ==================== Bot 设置面板「记忆」一节的纯逻辑 ====================
//
// 来源标签、条目排序、「有没有带进提示词」的判断和一节顶部的汇总文案
// （spec §6.5）。全部无副作用，方便单测。

/** 记忆来源的界面文案（spec §6.1：ceo = CEO 交代，retro = 复盘经验；V1.5 管家写记忆加 manager = 管家记录） */
export function memorySourceLabel(source: ProjectMemorySource): string {
  return source === 'ceo' ? 'CEO 交代' : source === 'manager' ? '管家记录' : '复盘经验'
}

/** 列表里的来源文案：没有有效批准哈希的 retro 记忆不能显示为已确认复盘经验；管家记录不是复盘类文案。 */
export function memoryEntrySourceLabel(entry: {
  source: ProjectMemorySource
  approvedContentHash?: string | null
}): string {
  if (entry.source === 'ceo') return 'CEO 交代'
  if (entry.source === 'manager') return '管家记录'
  return entry.approvedContentHash ? '复盘经验' : '复盘记忆（待确认）'
}

/**
 * 这条记忆有没有被带进管家提示词：inPrompt 由后端按上限算好（spec §6.2）。
 * 旧数据缺这个字段时按「带进了」处理，不置灰。
 */
export function isEntryCarried(entry: PromptMemoryEntry): boolean {
  return entry.inPrompt !== false
}

/** 列表排序：按创建时间从新到旧（与提示词的选取顺序一致），同一时间按 id 稳定排序 */
export function sortMemoryEntries(entries: PromptMemoryEntry[]): PromptMemoryEntry[] {
  return [...entries].sort((a, b) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : b.createdAt.localeCompare(a.createdAt)
  )
}

/** 字数千分位（spec §6.5 的示例写法：1,860 / 2,000） */
function formatChars(value: number): string {
  return value.toLocaleString('en-US')
}

/** 一节顶部的那一行（spec §6.5 的原话）；另有 K 条超出上限时接在后面 */
export function memorySummaryLine(
  overview: Pick<ProjectMemoryOverview, 'carriedCount' | 'carriedChars' | 'omittedCount'>
): string {
  const base = `带进提示词 ${overview.carriedCount} 条，共 ${formatChars(overview.carriedChars)} 字（上限 ${formatChars(PROJECT_MEMORY_LIMITS.totalChars)} 字）`
  if (overview.omittedCount > 0) {
    return `${base}；另有 ${overview.omittedCount} 条因为超出上限没有带`
  }
  return base
}

/** 没带进提示词的条目在列表里的说明文字 */
export const MEMORY_OMITTED_NOTE = '超出上限，没有带进提示词'
