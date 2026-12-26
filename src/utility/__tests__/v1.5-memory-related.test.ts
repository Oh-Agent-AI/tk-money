import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RetroReport } from '../../shared/contracts'
import {
  buildManagementContext,
  renderManagementContextAsText,
  type ManagementMemorySummary
} from '../bot/management-context'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { executeManagementTool, type GetProjectStateResult } from '../bot/management-tools'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { AdeStore } from '../db/store'

// ==================== 记忆超窗的宿主代查（V1.5 会话上下文期二 §6.6，W1–W3） ====================
// 「已批准经验」最多带 20 条；管家事件回合走信封车道没有工具通道，被挡在外面的部分
// 由宿主按本回合触发文字代查最相关的 3 条附在列表后面。全部用内存库，不调模型。

let store: AdeStore
let projectId: string

const LISTED_LIMIT = 20 // 「已批准经验」的既有条数上限
const RELATED_LIMIT = 3 // 代查最多附的条数
const RELATED_ENTRY_CHARS = 200 // 每条内容的字数上限（按码点计）
const RELATED_TOTAL_CHARS = 800 // 代查内容的合计字符上限
const RELATED_HEADING_FRAGMENT = '与这条消息最相关'

const REPO_SKILLS_DIR = path.resolve(__dirname, '../../..', 'skills')

/** 造 20 条新一些的常规经验把上限占满，再按传入顺序造更早的经验（createdAt 越小越旧，会被挡在外面） */
function createMemoriesWithHeldOut(heldOut: Array<{ content: string; createdAt: string }>): void {
  for (let i = 1; i <= LISTED_LIMIT; i += 1) {
    store.createProjectMemory({
      projectId,
      content: `常规经验${i}`,
      source: 'ceo',
      createdAt: `2026-12-${String(i).padStart(2, '0')}T00:00:00.000Z`
    })
  }
  for (const memory of heldOut) {
    store.createProjectMemory({
      projectId,
      content: memory.content,
      source: 'ceo',
      createdAt: memory.createdAt
    })
  }
}

function relatedIds(items: readonly ManagementMemorySummary[]): string[] {
  return items.map((item) => item.id)
}

/**
 * 造一条超过 200 字的「已批准复盘经验」并放在指定日期（会被上限挡在外面）。
 * CEO 与管家写入强制 200 字上限，复盘经验不强制——超长的已批准记忆只有这条路。
 */
function createLongApprovedRetroMemory(content: string, createdAt: string): void {
  const objective = store.createObjective({
    projectId,
    title: '首个经营周期',
    cycleStart: '2026-11-01',
    cycleEnd: '2026-11-30',
    source: 'ceo'
  })
  const retro = store.createRetrospective({
    objectiveId: objective.id,
    projectId,
    report: { lessons: [content] } as unknown as RetroReport
  })
  store.setRetrospectiveReview(retro.id, 'approved', '测试确认')
  store.createProjectMemory({
    projectId,
    content,
    sourceRetrospectiveId: retro.id,
    createdAt
  })
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '记忆代查项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
})

afterEach(() => {
  store.close()
})

describe('记忆超窗的宿主代查', () => {
  it('W1 超窗且命中时附最相关的代查记忆：命中多的在前，写明还剩多少条没带', () => {
    createMemoriesWithHeldOut([
      { content: '摆件礼盒的发货经验', createdAt: '2026-11-01T00:00:00.000Z' },
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-02T00:00:00.000Z' },
      { content: '旧版详情页不再使用', createdAt: '2026-11-03T00:00:00.000Z' }
    ])
    const query = '黑曜石摆件要不要补货'

    const ctx = buildManagementContext(store, projectId, { relatedQuery: query })

    expect(ctx.learning.memories).toMatchObject({ total: 23, limit: LISTED_LIMIT, truncated: true })
    expect(ctx.learning.relatedMemories.items.map((item) => item.content)).toEqual([
      '黑曜石摆件补货经验', // 命中 5 个查询词，排前面
      '摆件礼盒的发货经验' // 命中 1 个，排后面
    ])
    const listedIds = new Set(relatedIds(ctx.learning.memories.items))
    for (const id of relatedIds(ctx.learning.relatedMemories.items)) {
      expect(listedIds.has(id)).toBe(false)
    }
    expect(ctx.learning.relatedMemories.remainingCount).toBe(1)

    const text = renderManagementContextAsText(ctx)
    expect(text).toContain('另有 1 条更早的记忆没有带，与这条消息最相关的 2 条如下：')
    expect(text).toContain('- （CEO 交代，2026-11-02T00:00:00.000Z）黑曜石摆件补货经验')
    expect(text).toContain('- （CEO 交代，2026-11-01T00:00:00.000Z）摆件礼盒的发货经验')
    // 代查附在「已批准经验」列表之后
    expect(text.indexOf('已批准经验（共 23 条）：')).toBeLessThan(text.indexOf(RELATED_HEADING_FRAGMENT))
    // 截断说明逐字不变
    expect(text).toContain('已批准经验共 23 条，这里只带最近 20 条，更早的没有带')
  })

  it('W1 代查受上限约束：最多 3 条、每条 200 字（省略号算在内）、合计 800 字符', () => {
    const longContent = `黑曜石摆件断货通知：${'目前全渠道缺货。'.repeat(30)}` // 250 个码点
    const mediumContent = (suffix: string): string => `黑曜石摆件${suffix}${'等补货。'.repeat(38)}` // 158 个码点
    createMemoriesWithHeldOut([
      { content: mediumContent('甲'), createdAt: '2026-11-01T00:00:00.000Z' },
      { content: mediumContent('乙'), createdAt: '2026-11-02T00:00:00.000Z' },
      { content: mediumContent('丙'), createdAt: '2026-11-03T00:00:00.000Z' },
      { content: mediumContent('丁'), createdAt: '2026-11-04T00:00:00.000Z' },
      { content: mediumContent('戊'), createdAt: '2026-11-05T00:00:00.000Z' }
    ])
    createLongApprovedRetroMemory(longContent, '2026-11-06T00:00:00.000Z')

    const ctx = buildManagementContext(store, projectId, { relatedQuery: '黑曜石摆件' })

    expect(ctx.learning.memories.truncated).toBe(true)
    expect(ctx.learning.relatedMemories.items).toHaveLength(RELATED_LIMIT)
    let totalChars = 0
    for (const item of ctx.learning.relatedMemories.items) {
      const chars = Array.from(item.content).length
      expect(chars).toBeLessThanOrEqual(RELATED_ENTRY_CHARS)
      totalChars += chars
    }
    expect(totalChars).toBeLessThanOrEqual(RELATED_TOTAL_CHARS)
    // 命中数一样时新的在前：最旧的甲被挤掉，超长的（最新的）被截断，省略号算在 200 字里
    expect(ctx.learning.relatedMemories.items.map((item) => item.content)).toEqual([
      `${longContent.slice(0, RELATED_ENTRY_CHARS - 1)}…`,
      mediumContent('戊'),
      mediumContent('丁')
    ])
    expect(ctx.learning.relatedMemories.remainingCount).toBe(3)
    // 已批准的复盘经验在代查里的标签是「复盘经验」，日期写法与列表行一致
    expect(renderManagementContextAsText(ctx)).toContain(
      `- （复盘经验，2026-11-06T00:00:00.000Z）${longContent.slice(0, RELATED_ENTRY_CHARS - 1)}…`
    )
  })

  it('W1 命中多的排在前面，哪怕它更旧：排序按命中数，不按新旧', () => {
    createMemoriesWithHeldOut([
      { content: '黑曜石摆件补货要先问供应商', createdAt: '2026-11-01T00:00:00.000Z' }, // 命中 4 个查询词，最旧
      { content: '摆件礼盒的发货经验', createdAt: '2026-11-05T00:00:00.000Z' } // 命中 1 个，最新
    ])
    const ctx = buildManagementContext(store, projectId, { relatedQuery: '黑曜石摆件' })
    expect(ctx.learning.relatedMemories.items.map((item) => item.content)).toEqual([
      '黑曜石摆件补货要先问供应商',
      '摆件礼盒的发货经验'
    ])
  })

  it('W1 被挡在外面的全部附上时不写「另有 0 条」', () => {
    createMemoriesWithHeldOut([
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-01T00:00:00.000Z' }
    ])
    const ctx = buildManagementContext(store, projectId, { relatedQuery: '黑曜石摆件要不要补货' })
    expect(ctx.learning.relatedMemories.remainingCount).toBe(0)
    const text = renderManagementContextAsText(ctx)
    expect(text).toContain('更早的记忆共 1 条，都与这条消息相关，一并列在下面：')
    expect(text).not.toContain('另有 0 条')
    expect(text).toContain('- （CEO 交代，2026-11-01T00:00:00.000Z）黑曜石摆件补货经验')
  })

  it('W2 不超过上限、没有触发文字或一条都不命中时不附，提示词逐字不变', () => {
    // 没有触发文字：结构里是空数组，文本里没有代查段
    createMemoriesWithHeldOut([
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-01T00:00:00.000Z' }
    ])
    const noQuery = buildManagementContext(store, projectId)
    expect(noQuery.learning.relatedMemories.items).toEqual([])
    const noQueryText = renderManagementContextAsText(noQuery)
    expect(noQueryText).not.toContain(RELATED_HEADING_FRAGMENT)

    // 一条都不命中：与不带查询时的文本逐字相同，只有原有的截断说明
    const noHit = buildManagementContext(store, projectId, { relatedQuery: '全然不知' })
    expect(noHit.learning.relatedMemories.items).toEqual([])
    expect(renderManagementContextAsText(noHit)).toBe(noQueryText)
    expect(noQueryText).toContain('已批准经验共 21 条，这里只带最近 20 条，更早的没有带')

    // 没超窗：查询命中了已列出的记忆也不附
    const small = buildManagementContext(
      store,
      projectId,
      { relatedQuery: '黑曜石摆件', memoryLimit: 30 }
    )
    expect(small.learning.memories.truncated).toBe(false)
    expect(small.learning.relatedMemories.items).toEqual([])
    expect(renderManagementContextAsText(small)).not.toContain(RELATED_HEADING_FRAGMENT)

    // 项目里没有任何记忆时同样不附
    const emptyProjectId = store.createProject({
      name: '空记忆项目',
      category: '解压玩具',
      budgetDailyUsd: 1,
      budgetMonthlyUsd: 10
    }).id
    const empty = buildManagementContext(store, emptyProjectId, { relatedQuery: '黑曜石摆件' })
    expect(empty.learning.relatedMemories.items).toEqual([])
  })

  it('W3 已经列出的记忆不进代查；未批准复盘记忆也进不来；reads 再查 get_project_state 不带代查', () => {
    createMemoriesWithHeldOut([
      { content: '摆件礼盒的发货经验', createdAt: '2026-11-01T00:00:00.000Z' },
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-02T00:00:00.000Z' },
      { content: '旧版详情页不再使用', createdAt: '2026-11-03T00:00:00.000Z' }
    ])
    // 已列出（最新一条）的记忆也含查询词：若代查不排除已列出的，它会挤进代查结果
    store.createProjectMemory({
      projectId,
      content: '黑曜石摆件优先做礼盒装',
      source: 'ceo',
      createdAt: '2026-12-20T12:00:00.000Z'
    })
    // 未批准的复盘记忆不在「已批准经验」里，也不能经代查进来
    store.createProjectMemory({
      projectId,
      content: '黑曜石摆件的未批准复盘',
      source: 'retro',
      createdAt: '2026-12-21T00:00:00.000Z'
    })
    const query = '黑曜石摆件要不要补货'

    const ctx = buildManagementContext(store, projectId, { relatedQuery: query })
    const listedIds = new Set(relatedIds(ctx.learning.memories.items))
    expect(ctx.learning.relatedMemories.items.map((item) => item.id)).toEqual(
      expect.not.arrayContaining([...listedIds])
    )
    expect(ctx.learning.relatedMemories.items.map((item) => item.content)).toEqual([
      '黑曜石摆件补货经验',
      '摆件礼盒的发货经验'
    ])
    const text = renderManagementContextAsText(ctx)
    // 已列出的那条只在列表里出现它自己的一行，不再重复出现在代查里
    expect(occurrences(text, '黑曜石摆件优先做礼盒装')).toBe(1)
    expect(text).not.toContain('黑曜石摆件的未批准复盘')

    // 模型经 reads 自己再查时上下文里没有触发文字，自然不带代查
    const read = executeManagerReadCall(store, projectId, {
      callId: 'read-1',
      tool: 'get_project_state',
      input: { includeText: true }
    })
    expect(read.status).toBe('ok')
    const readResult = (read as { status: 'ok'; result: GetProjectStateResult }).result
    expect(readResult.context.learning.relatedMemories.items).toEqual([])
    // 没有触发文字就不附：剩下的 4 条是 24 条已批准记忆里被 20 条上限挡在外面的全部
    expect(readResult.context.learning.relatedMemories.remainingCount).toBe(4)
    expect(readResult.text).not.toContain(RELATED_HEADING_FRAGMENT)
  })

  it('W3 宿主工具上下文带 relatedQuery 时 get_project_state 附代查；触发文字不进工具入参 schema', () => {
    createMemoriesWithHeldOut([
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-01T00:00:00.000Z' }
    ])

    const withQuery = executeManagementTool(
      'get_project_state',
      { includeText: true },
      { store, projectId, relatedQuery: '黑曜石摆件要不要补货' }
    )
    expect(withQuery.ok).toBe(true)
    const result = (withQuery as { ok: true; result: GetProjectStateResult }).result
    // 被挡在外面的只有这一条且命中：全部附上，行文是「一并列在下面」
    expect(result.text).toContain('更早的记忆共 1 条，都与这条消息相关，一并列在下面：')
    expect(result.text).toContain('- （CEO 交代，2026-11-01T00:00:00.000Z）黑曜石摆件补货经验')
    expect(result.context.learning.relatedMemories.items.map((item) => item.content)).toEqual([
      '黑曜石摆件补货经验'
    ])

    // relatedQuery 只走宿主上下文：模型在 options 里给同一个字段会被 strict schema 拒掉
    const smuggled = executeManagementTool(
      'get_project_state',
      { includeText: true, options: { relatedQuery: '黑曜石摆件' } },
      { store, projectId, relatedQuery: '黑曜石摆件要不要补货' }
    )
    expect(smuggled.ok).toBe(false)
    expect((smuggled as { ok: false; code: string }).code).toBe('MANAGEMENT_TOOL_INVALID_INPUT')

    // 上下文里没有 relatedQuery 时，模型给的 options 只管条数上限，不带代查
    const plain = executeManagementTool(
      'get_project_state',
      { includeText: true, options: { memoryLimit: 20 } },
      { store, projectId }
    )
    expect(plain.ok).toBe(true)
    const plainResult = (plain as { ok: true; result: GetProjectStateResult }).result
    expect(plainResult.text).not.toContain(RELATED_HEADING_FRAGMENT)
  })

  it('W1 走真实 buildManagerPrompt：触发文字里的词命中被挡在外面的记忆时附进提示词，无关触发文字不附', () => {
    createMemoriesWithHeldOut([
      { content: '黑曜石摆件补货经验', createdAt: '2026-11-01T00:00:00.000Z' },
      { content: '旧版详情页不再使用', createdAt: '2026-11-02T00:00:00.000Z' }
    ])

    const withHit = buildManagerPrompt({
      store,
      projectId,
      text: '黑曜石摆件要不要补货',
      skillsDir: REPO_SKILLS_DIR
    })
    expect(withHit.prompt).toContain('另有 1 条更早的记忆没有带，与这条消息最相关的 1 条如下：')
    expect(withHit.prompt).toContain('- （CEO 交代，2026-11-01T00:00:00.000Z）黑曜石摆件补货经验')

    const withoutHit = buildManagerPrompt({
      store,
      projectId,
      text: '全然不知',
      skillsDir: REPO_SKILLS_DIR
    })
    expect(withoutHit.prompt).not.toContain(RELATED_HEADING_FRAGMENT)
    expect(withoutHit.prompt).not.toContain('黑曜石摆件补货经验')
  })
})
