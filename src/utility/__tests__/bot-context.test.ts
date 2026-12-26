import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotMessageKind } from '../../shared/contracts'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import { buildConversationPrompt } from '../bot/conversation'
import { BRIEF_END_LINE_FALLBACK, BRIEF_END_LINE_WITH_TOOLS } from '../bot/opening-brief'
import {
  buildConversationContext,
  collectRecentConversationSlice,
  collectRecentWindow,
  renderContextAsText
} from '../bot/context'
import { AdeStore } from '../db/store'

// ==================== 上下文装配：摘录、项目记忆、上一段摘要（spec 5.1 / 5.3 / 5.4 / 6.2） ====================
//
// 全部直接用内存库装配，不做模型调用。对话行用显式 createdAt 铺进去，保证顺序稳定。

let store: AdeStore
let projectId: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  const project = store.createProject({
    name: '上下文测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  projectId = project.id
})

afterEach(() => {
  store.close()
})

let seq = 0
function seedMessage(
  text: string,
  options?: { role?: 'user' | 'bot'; kind?: BotMessageKind; generatedBy?: string | null; audience?: MessageAudience }
): { id: string } {
  seq += 1
  const createdAt = new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString()
  const message = store.createBotMessage({
    projectId,
    role: options?.role ?? 'user',
    kind: options?.kind ?? 'text',
    text,
    generatedBy: options?.generatedBy ?? null,
    createdAt,
    audience: options?.audience ?? 'team',
    conversationKey: `group:${projectId}`
  })
  return { id: message.id }
}

function seedSummary(text: string, generatedBy: string | null): void {
  seedMessage(text, { role: 'bot', kind: 'summary', generatedBy })
}

function seedMemory(content: string, source: 'ceo' | 'retro', createdAt: string): void {
  store.createProjectMemory({ projectId, content, source, createdAt })
}

describe('第一回合的原文摘录（spec 5.3）', () => {
  it('至少 20 条：预算用不完就继续往前取，带全时没有省略标记', () => {
    for (let i = 1; i <= 25; i++) {
      seedMessage(`第${i}条消息`)
    }
    const ctx = buildConversationContext(store, projectId, { recent: 'excerpt' })
    expect(ctx.recentMessages).toHaveLength(25)
    expect(ctx.recentIncluded).toBe(true)
    expect(ctx.recentOmittedEarlier).toBe(false)
    expect(ctx.recentMessages[0].text).toBe('第1条消息')
    expect(ctx.recentMessages[24].text).toBe('第25条消息')

    const text = renderContextAsText(ctx)
    expect(text).toContain('【最近对话】')
    // 摘录开头写明这是新会话、之前的内容以这里为准
    expect(text).toContain(
      '【最近对话】\n以下是你和 CEO 在这个项目里之前的对话。你现在在一个新的会话里，之前的内容只有这里带的这些\n'
    )
    expect(text).not.toContain('[更早的对话没有带]')
    expect(text).toContain('CEO：第1条消息')
  })

  it('合计不超过 8000 字：装不下就停，开头写明更早的对话没有带', () => {
    // 每条 400 字，截到 300 字后带省略号是 301 字；26 条共 7826 字，第 27 条就超 8000
    for (let i = 1; i <= 40; i++) {
      seedMessage(`长消息${i}：${'内'.repeat(400)}`)
    }
    const ctx = buildConversationContext(store, projectId, { recent: 'excerpt' })
    expect(ctx.recentMessages).toHaveLength(26)
    expect(ctx.recentOmittedEarlier).toBe(true)
    for (const message of ctx.recentMessages) {
      expect(message.text.length).toBeLessThanOrEqual(301)
    }

    const text = renderContextAsText(ctx)
    const section = text.slice(text.indexOf('【最近对话】'))
    // 先写明这是新会话里带到的之前对话，再写没带全
    expect(
      section.startsWith(
        '【最近对话】\n以下是你和 CEO 在这个项目里之前的对话。你现在在一个新的会话里，之前的内容只有这里带的这些\n[更早的对话没有带]\n'
      )
    ).toBe(true)
  })

  it('跨页翻历史：超过一页（50 条）时摘录无重复、无遗漏、顺序正确（2026-12-14 审查 P0）', () => {
    // 每条 5 + 85 = 90 字：预算 8000 能带 88 条（88×90=7920，第 89 条超），跨两页
    for (let i = 1; i <= 120; i++) {
      seedMessage(`M${String(i).padStart(3, '0')}：${'内'.repeat(85)}`)
    }
    const ctx = buildConversationContext(store, projectId, { recent: 'excerpt' })
    const texts = ctx.recentMessages.map((m) => m.text)
    // 无重复：旧的切片式分页会把最新一页反复读进来
    expect(new Set(texts).size).toBe(texts.length)
    expect(texts).toHaveLength(88)
    expect(ctx.recentOmittedEarlier).toBe(true)
    // 时间正序：最早带上的是 M033，最新的是 M120
    expect(texts[0]).toContain('M033：')
    expect(texts[texts.length - 1]).toContain('M120：')
    // 中间断点正好落在页边界两侧，两页的内容都在
    expect(texts.some((t) => t.startsWith('M081：'))).toBe(true)
    expect(texts.some((t) => t.startsWith('M050：'))).toBe(true)
  })

  it('window 模式跨页：固定最近 20 条对话，无重复（2026-12-14 审查 P0）', () => {
    for (let i = 1; i <= 70; i++) seedMessage(`第${i}条消息`)
    seedSummary('上一段摘要', 'Codex · gpt-5.5')
    const ctx = buildConversationContext(store, projectId)
    expect(ctx.recentMessages).toHaveLength(20)
    const texts = ctx.recentMessages.map((m) => m.text)
    expect(new Set(texts).size).toBe(20)
    // 最新的摘要在 20 条之外要补足：跳过摘要行后是 51–70
    expect(texts[0]).toBe('第51条消息')
    expect(texts[19]).toBe('第70条消息')
  })

  it('跨页摘录无重复无遗漏；深处的旧摘要行不进摘录也不再注入（2026-12-14 审查 P0 → L9）', () => {
    for (let i = 1; i <= 40; i++) seedMessage(`早期对话${i}`)
    seedSummary('旧的摘要：定了预算与投放地区', 'DSH · deepseek')
    for (let i = 41; i <= 95; i++) seedMessage(`中期对话${i}`)
    seedSummary('这一段没有生成摘要（超时 30 秒）', null)
    for (let i = 96; i <= 110; i++) seedMessage(`近期对话${i}`)
    const ctx = buildConversationContext(store, projectId, { recent: 'excerpt' })
    // 摘要行不进摘录：两条 summary 之外的全部对话都装得下预算，一条不少
    expect(ctx.recentMessages).toHaveLength(110)
    expect(new Set(ctx.recentMessages.map((m) => m.text)).size).toBe(110)
    expect(ctx.recentOmittedEarlier).toBe(false)
    expect(ctx.recentMessages[0].text).toBe('早期对话1')
    expect(ctx.recentMessages.some((m) => m.text.includes('摘要'))).toBe(false)
    // 旧摘要行不再注入（L9）：首回合带的是开场简报
    const text = renderContextAsText(ctx)
    expect(text).not.toContain('旧的摘要：定了预算与投放地区')
    expect(text).not.toContain('没有生成摘要')
    expect(text).toContain('【开场简报】')
  })

  it('L9 首回合带开场简报取代旧摘要：成功与失败的 summary 行既不进摘录也不注入', () => {
    seedMessage('更早的一条')
    seedSummary('这一段没有生成摘要（超时 30 秒）', null)
    seedMessage('中间的一条')
    seedSummary('上一段摘要：定了预算，还在等素材。', 'Codex · gpt-5.5')
    seedMessage('最新的一条', { role: 'bot' })

    const ctx = buildConversationContext(store, projectId, { recent: 'excerpt' })
    // 成功与失败的 summary 行都不进摘录
    expect(ctx.recentMessages.map((m) => m.text)).toEqual([
      '更早的一条',
      '中间的一条',
      '最新的一条'
    ])

    const text = renderContextAsText(ctx)
    // 旧摘要行不再注入；首回合改带开场简报
    expect(text).not.toContain('【上一段对话的摘要】')
    expect(text).not.toContain('上一段摘要：定了预算，还在等素材。')
    expect(text).not.toContain('没有生成摘要')
    expect(text).toContain('【开场简报】')
    // 简报节在最近对话节之前（原来摘要的位置）
    expect(text.indexOf('【开场简报】')).toBeLessThan(text.indexOf('【最近对话】'))
    // 末行按调用方所在的车道写（§6.7）：缺省是没有工具通道的信封车道，指只读查询 reads；
    // 挂上了宿主工具的会话（动作模式）指检索工具。简报其余部分两种写法逐字相同
    expect(ctx.openingBrief!.endsWith(BRIEF_END_LINE_FALLBACK)).toBe(true)
    const withTools = buildConversationContext(store, projectId, {
      recent: 'excerpt',
      openingBriefToolChannel: true
    })
    expect(withTools.openingBrief!.endsWith(BRIEF_END_LINE_WITH_TOOLS)).toBe(true)
    expect(
      withTools.openingBrief!.slice(0, -BRIEF_END_LINE_WITH_TOOLS.length)
    ).toBe(ctx.openingBrief!.slice(0, -BRIEF_END_LINE_FALLBACK.length))
  })

  it('window 模式照旧固定 20 条、不带简报；none 模式整节不带', () => {
    for (let i = 1; i <= 25; i++) {
      seedMessage(`第${i}条消息`)
    }
    seedSummary('上一段摘要', 'Codex · gpt-5.5')

    // 一次性调用的取法不变：固定最近 20 条对话，不带开场简报
    const windowCtx = buildConversationContext(store, projectId)
    expect(windowCtx.recentMessages).toHaveLength(20)
    expect(windowCtx.openingBrief).toBeNull()
    expect(windowCtx.recentIsExcerpt).toBe(false)
    // 「你现在在一个新的会话里」只出现在第一回合的摘录里
    expect(renderContextAsText(windowCtx)).not.toContain('你现在在一个新的会话里')
    // 摘要行不是对话：不占这 20 条的名额，跳过后往前补足
    expect(windowCtx.recentMessages.some((m) => m.text.includes('上一段摘要'))).toBe(false)
    expect(windowCtx.recentMessages[0].text).toBe('第6条消息')
    expect(windowCtx.recentMessages[19].text).toBe('第25条消息')

    // 常驻会话的后续回合：整节不带（原生会话里已有）
    const noneCtx = buildConversationContext(store, projectId, { recent: 'none' })
    expect(noneCtx.recentIncluded).toBe(false)
    expect(noneCtx.recentMessages).toHaveLength(0)
    const noneText = renderContextAsText(noneCtx)
    expect(noneText).not.toContain('【最近对话】')
    expect(noneText).not.toContain('【开场简报】')
  })
})

describe('项目记忆进提示词（spec 6.2）', () => {
  it('每回合都带：一条一行，标来源和日期，标题写明是 CEO 交代和复盘确认的事', () => {
    seedMemory('这个客户不要用 AI 口播', 'ceo', '2026-12-08T10:00:00.000Z')
    seedMemory('起号期先做内容不发广告', 'retro', '2026-12-12T10:00:00.000Z')

    const ctx = buildConversationContext(store, projectId)
    const text = renderContextAsText(ctx)
    expect(text).toContain('【CEO 交代和复盘确认的事】')
    expect(text).toContain('- （CEO 交代，2026-12-08）这个客户不要用 AI 口播')
    expect(text).toContain('- （复盘记忆（待确认），2026-12-12）起号期先做内容不发广告')
    // 后续回合（不带最近对话）同样带记忆
    const noneCtx = buildConversationContext(store, projectId, { recent: 'none' })
    expect(renderContextAsText(noneCtx)).toContain('【CEO 交代和复盘确认的事】')
  })

  it('遵守 30 条上限：最多带 30 条', () => {
    for (let i = 1; i <= 35; i++) {
      seedMemory(`短记忆${i}`, 'retro', `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`)
    }
    const ctx = buildConversationContext(store, projectId)
    const rendered = ctx.memory.filter((entry) => entry.inPrompt)
    expect(rendered).toHaveLength(30)
    const text = renderContextAsText(ctx)
    expect(text.split('- （复盘记忆（待确认）').length - 1).toBe(30)
  })

  it('遵守 2000 字上限：条数没到 30 也停，超出的旧条目不带', () => {
    // 25 条 × 90 字 = 2250 字；按从新到旧带 22 条（1980 字）后超限
    for (let i = 1; i <= 25; i++) {
      seedMemory(`经验${i}：`.padEnd(90, '忆'), 'retro', `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`)
    }
    const ctx = buildConversationContext(store, projectId)
    const rendered = ctx.memory.filter((entry) => entry.inPrompt)
    expect(rendered).toHaveLength(22)
    let chars = 0
    for (const entry of rendered) {
      chars += [...entry.content].length
    }
    expect(chars).toBeLessThanOrEqual(2000)
    // 最旧的几条被 2000 字上限挡住（i=1..3 是最旧的）
    expect(ctx.memory.filter((entry) => !entry.inPrompt).map((entry) => entry.id)).toHaveLength(3)
    const text = renderContextAsText(ctx)
    expect(text).not.toContain('经验1：')
    expect(text).toContain('经验25：')
  })

  it('没有记忆时写「暂无」', () => {
    const ctx = buildConversationContext(store, projectId)
    expect(renderContextAsText(ctx)).toContain('【CEO 交代和复盘确认的事】\n（暂无）')
  })
})

describe('输出约定（spec 5.1）', () => {
  it('写明项目事实以本回合的上下文为准', () => {
    const ctx = buildConversationContext(store, projectId)
    const prompt = buildConversationPrompt(
      renderContextAsText(ctx),
      ctx.profile.name,
      ctx.profile.instructions,
      '你好'
    )
    expect(prompt).toContain('项目事实以本回合的上下文为准，之前回合里出现过的数字可能已经变了')
  })
})

describe('会话车道的对话增量起点（会话上下文注入规格 §5.8 → H5/H6）', () => {
  it('H5 team 回合的增量窗口不含 private 与 control 消息；private 回合都能读到', () => {
    const teamIds = [
      seedMessage('团队1').id,
      seedMessage('团队2').id,
      seedMessage('机密1', { audience: 'control' }).id,
      seedMessage('悄悄话1', { audience: 'private' }).id,
      seedMessage('团队3').id
    ]
    const teamSlice = collectRecentConversationSlice(store, projectId, 'team', null)
    expect(teamSlice.messages.map((m) => m.text)).toEqual(['团队1', '团队2', '团队3'])
    expect(teamSlice.lastMessageId).toBe(teamIds[4])

    const privateSlice = collectRecentConversationSlice(store, projectId, 'private', null)
    expect(privateSlice.messages.map((m) => m.text)).toEqual(['团队1', '团队2', '机密1', '悄悄话1', '团队3'])
  })

  it('H6 起点按消息的先后顺序比较：起点之后的新消息只发一次，不漏发也不多算', () => {
    const ids = [
      seedMessage('第1条').id,
      seedMessage('第2条').id,
      seedMessage('第3条').id,
      seedMessage('第4条').id
    ]
    // 起点是第 2 条：只带第 3、4 条；lastMessageId 是第 4 条
    const slice = collectRecentConversationSlice(store, projectId, 'team', ids[1])
    expect(slice.messages.map((m) => m.text)).toEqual(['第3条', '第4条'])
    expect(slice.lastMessageId).toBe(ids[3])
    // 起点是最新一条：没有新消息
    const emptySlice = collectRecentConversationSlice(store, projectId, 'team', ids[3])
    expect(emptySlice.messages).toEqual([])
    expect(emptySlice.lastMessageId).toBeNull()
    // 起点比 20 条窗口还旧，或新消息比 20 条多：从最新往旧走满 20 条就停，
    // 起点没走到就照旧发完整窗口（最近 20 条），不会漏发也不会重复
    for (let i = 5; i <= 25; i++) seedMessage(`第${i}条`)
    const deepSlice = collectRecentConversationSlice(store, projectId, 'team', ids[0])
    const texts = deepSlice.messages.map((m) => m.text)
    expect(texts).toHaveLength(20)
    expect(new Set(texts).size).toBe(20)
    expect(texts[0]).toBe('第6条')
    expect(texts[19]).toBe('第25条')
    const midSlice = collectRecentConversationSlice(store, projectId, 'team', ids[1])
    expect(midSlice.messages.map((m) => m.text)).toEqual(texts)
  })

  it('H6 已发的最后一条不在本次受众可读的窗口里（受众变了）：发完整窗口', () => {
    seedMessage('团队1')
    seedMessage('团队2')
    const privateId = seedMessage('悄悄话1', { audience: 'private' }).id
    seedMessage('团队3')
    // 起点是 private 消息，team 回合读不到它（可读集合里没有这条），照旧发完整窗口
    const teamSlice = collectRecentConversationSlice(store, projectId, 'team', privateId)
    expect(teamSlice.messages.map((m) => m.text)).toEqual(['团队1', '团队2', '团队3'])
    // collectRecentWindow 的起点参数同一套语义（§5.8）
    expect(collectRecentWindow(store, projectId, 'team', privateId).map((m) => m.text)).toEqual([
      '团队1',
      '团队2',
      '团队3'
    ])
    // 同一个起点，private 回合能读到：只发它之后的新消息，不漏发也不多算
    const privateSlice = collectRecentConversationSlice(store, projectId, 'private', privateId)
    expect(privateSlice.messages.map((m) => m.text)).toEqual(['团队3'])
    expect(privateSlice.lastMessageId).toBe(teamSlice.lastMessageId)
  })
})
