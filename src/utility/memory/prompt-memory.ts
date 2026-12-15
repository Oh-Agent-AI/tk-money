import {
  PROJECT_MEMORY_LIMITS,
  type ProjectMemoryEntry,
  type PromptMemoryEntry
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { promptContentHash } from '../executor/skill-prompt'

/** 严格批准判定只需要读取复盘；真实 AdeStore 满足这个最小接口 */
export type RetrospectiveReader = Pick<AdeStore, 'getRetrospective'>

export type ApprovedRetroMemory = {
  source: 'retro'
  sourceRetrospectiveId: string
  approvedContentHash: string
}

/**
 * 一条 retro 记忆只有在“有效批准”时才算已确认经验（FIX-05.1）：
 * source === 'retro'、有来源复盘 ID、来源复盘存在且同项目、复盘 reviewStatus === 'approved'、
 * approvedContentHash 非空且严格等于当前 content 的 sha256。
 * 编辑记忆会清空 hash；改回原文也保持未批准，必须显式重新确认（reconfirmProjectMemoryContent）。
 */
export function isApprovedRetroMemory<T extends ProjectMemoryEntry>(
  store: RetrospectiveReader,
  projectId: string,
  memory: T
): memory is T & ApprovedRetroMemory {
  if (memory.projectId !== projectId || memory.source !== 'retro') return false
  if (!memory.sourceRetrospectiveId || !memory.approvedContentHash) return false
  const retro = store.getRetrospective(memory.sourceRetrospectiveId)
  if (!retro || retro.projectId !== projectId || retro.reviewStatus !== 'approved') return false
  return promptContentHash(memory.content) === memory.approvedContentHash
}

/**
 * 给会跨函数传递的记忆条目盖上严格判定结果（例如对话上下文经 renderContextAsText 再渲染）。
 * 只附加内存标记，不写库、不改动 shared/contracts.ts 的 ProjectMemoryEntry。
 */
export function withMemoryApproval<T extends ProjectMemoryEntry>(
  store: RetrospectiveReader,
  entries: readonly T[]
): Array<T & { approvedRetro: boolean }> {
  return entries.map((entry) => ({
    ...entry,
    approvedRetro: isApprovedRetroMemory(store, entry.projectId, entry)
  }))
}

export interface RenderMemoryPromptOptions {
  /**
   * 提供时按 isApprovedRetroMemory 现算每条 retro 记忆的批准状态。
   * 不提供时只认 withMemoryApproval 盖出的 approvedRetro:true；
   * 两者都没有时 retro 一律按“待确认”渲染（fail-closed）。
   */
  store?: RetrospectiveReader
}

/** 按码点计字数，中文与 emoji 均算一个字 */
export function countMemoryChars(text: string): number {
  return Array.from(text).length
}

/**
 * 记忆段进提示词的统一渲染（2026-12-14 审查 P1：同一套 Loader，对话与制定计划共用）：
 * 标题 + 一条一行，标来源和日期；只取 inPrompt 的条目，没有时写「（暂无）」。
 * 两处提示词里的这一段必须一模一样——改文案只改这里。
 */
export const MEMORY_PROMPT_HEADING = '【CEO 交代和复盘确认的事】'

export function renderMemoryPromptSection(
  entries: readonly (PromptMemoryEntry & { approvedRetro?: boolean })[],
  options?: RenderMemoryPromptOptions
): string {
  const lines: string[] = [MEMORY_PROMPT_HEADING]
  const inPrompt = entries.filter((entry) => entry.inPrompt)
  if (inPrompt.length === 0) {
    lines.push('（暂无）')
    return lines.join('\n')
  }
  for (const entry of inPrompt) {
    const approvedRetro = options?.store
      ? isApprovedRetroMemory(options.store, entry.projectId, entry)
      : entry.approvedRetro === true
    const sourceLabel = entry.source === 'ceo'
      ? 'CEO 交代'
      : approvedRetro
        ? '复盘经验'
        : '复盘记忆（待确认）'
    lines.push(`- （${sourceLabel}，${memoryEntryDate(entry.createdAt)}）${entry.content}`)
  }
  return lines.join('\n')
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
