import { describe, expect, it } from 'vitest'
import { PROJECT_MEMORY_LIMITS } from '@shared/contracts'
import type { PromptMemoryEntry } from '@shared/contracts'
import {
  isEntryCarried,
  memoryEntrySourceLabel,
  memorySourceLabel,
  memorySummaryLine,
  sortMemoryEntries
} from './bot-memory-helpers'

function entry(overrides: Partial<PromptMemoryEntry> = {}): PromptMemoryEntry {
  return {
    id: 'm1',
    projectId: 'p1',
    content: '这个客户不要用 AI 口播。',
    source: 'ceo',
    sourceRetrospectiveId: null,
    createdAt: '2026-12-08T10:00:00.000Z',
    inPrompt: true,
    ...overrides
  }
}

describe('memorySourceLabel', () => {
  it('ceo 与 retro 各有一个固定叫法', () => {
    expect(memorySourceLabel('ceo')).toBe('CEO 交代')
    expect(memorySourceLabel('retro')).toBe('复盘经验')
  })

  it('管家记录有自己的叫法，不显示成复盘类文案（V1.5 管家写记忆 §2.4）', () => {
    expect(memorySourceLabel('manager')).toBe('管家记录')
    expect(memorySourceLabel('manager')).not.toContain('复盘')
  })

  it('没有批准哈希的 retro 记忆在列表中显示为待确认；管家记录在列表中显示为管家记录', () => {
    expect(memoryEntrySourceLabel({ source: 'retro' })).toBe('复盘记忆（待确认）')
    expect(memoryEntrySourceLabel({ source: 'retro', approvedContentHash: 'abc' })).toBe('复盘经验')
    expect(memoryEntrySourceLabel({ source: 'ceo' })).toBe('CEO 交代')
    expect(memoryEntrySourceLabel({ source: 'manager' })).toBe('管家记录')
    expect(memoryEntrySourceLabel({ source: 'manager', approvedContentHash: null })).toBe('管家记录')
    expect(memoryEntrySourceLabel({ source: 'manager' })).not.toContain('复盘')
  })
})

describe('isEntryCarried', () => {
  it('inPrompt 为 true 带进，false 没带进', () => {
    expect(isEntryCarried(entry({ inPrompt: true }))).toBe(true)
    expect(isEntryCarried(entry({ inPrompt: false }))).toBe(false)
  })

  it('旧数据缺 inPrompt 字段时按「带进了」处理，不置灰', () => {
    const legacy = entry()
    delete (legacy as Partial<PromptMemoryEntry>).inPrompt
    expect(isEntryCarried(legacy as PromptMemoryEntry)).toBe(true)
  })
})

describe('sortMemoryEntries', () => {
  it('按创建时间从新到旧排，原数组不被改动', () => {
    const older = entry({ id: 'm-old', createdAt: '2026-12-08T10:00:00.000Z' })
    const newer = entry({ id: 'm-new', createdAt: '2026-12-12T10:00:00.000Z' })
    const middle = entry({ id: 'm-mid', createdAt: '2026-12-10T10:00:00.000Z' })
    const source = [older, newer, middle]
    const sorted = sortMemoryEntries(source)
    expect(sorted.map((item) => item.id)).toEqual(['m-new', 'm-mid', 'm-old'])
    // 原数组保持原顺序（不可变更新）
    expect(source.map((item) => item.id)).toEqual(['m-old', 'm-new', 'm-mid'])
  })

  it('同一时间按 id 稳定排序', () => {
    const a = entry({ id: 'm-a', createdAt: '2026-12-12T10:00:00.000Z' })
    const b = entry({ id: 'm-b', createdAt: '2026-12-12T10:00:00.000Z' })
    expect(sortMemoryEntries([b, a]).map((item) => item.id)).toEqual(['m-a', 'm-b'])
  })
})

describe('memorySummaryLine', () => {
  it('全部带进时只有「带进提示词 N 条，共 M 字（上限 2,000 字）」', () => {
    expect(memorySummaryLine({ carriedCount: 20, carriedChars: 1860, omittedCount: 0 })).toBe(
      '带进提示词 20 条，共 1,860 字（上限 2,000 字）'
    )
  })

  it('字数用千分位，上限取契约常量', () => {
    const line = memorySummaryLine({ carriedCount: 1, carriedChars: 1000, omittedCount: 0 })
    expect(line).toContain('共 1,000 字')
    expect(line).toContain(`上限 ${PROJECT_MEMORY_LIMITS.totalChars.toLocaleString('en-US')} 字`)
  })

  it('有没带进的条目时接「另有 K 条因为超出上限没有带」', () => {
    expect(memorySummaryLine({ carriedCount: 20, carriedChars: 1860, omittedCount: 5 })).toBe(
      '带进提示词 20 条，共 1,860 字（上限 2,000 字）；另有 5 条因为超出上限没有带'
    )
  })
})
