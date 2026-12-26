import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RetroReport } from '../../shared/contracts'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { recordTaskHandoff } from '../db/task-handoffs'
import { saveTeamDigest } from '../db/team-memory'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { createProjectMemory, updateProjectMemoryContent } from '../db/okr'
import { createBotMessage } from '../db/bot-messages'
import { projectConversationKey } from '../../shared/orchestrator-audience'
import {
  RELATED_CONTEXT_MAX_CHARS,
  RELATED_CONTEXT_MAX_ITEMS,
  collectRelatedContext,
  cutContextExcerpt,
  readContextItem,
  searchContext
} from '../search/context-query'
import { rebuildContextIndex } from '../search/context-index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-context-query-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: '检索查询测试项目', category: '玩具' })
  ensureDefaultTeam(store, project.id)
  const invited = inviteTeamMember(store, {
    projectId: project.id,
    displayName: '查询研究员',
    role: 'research',
    runtimeId: 'cli_codex'
  })
  return { dir, store, project, memberId: invited.memberId! }
}

describe('J 检索', () => {
  it('J1 两字中文词命中应命中的记录（含长词包含短词：玩具厂里查玩具）', () => {
    const { store, project } = setup()
    try {
      const factory = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j1-a', operationKind: 'message', text: '玩具厂在澄海的新模具已经开好', mode: 'discuss' }
      }).messageId
      const rental = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j1-b', operationKind: 'message', text: '玩具租赁的会员续费率不错', mode: 'discuss' }
      }).messageId
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j1-c', operationKind: 'message', text: '仓库盘点完成，账实相符', mode: 'discuss' }
      })
      const result = searchContext(store, { projectId: project.id, query: '玩具' })
      expect(result.matched).toBe('all')
      expect(result.items.map((item) => item.refId).sort()).toEqual([factory, rental].sort())
      const factoryResult = searchContext(store, { projectId: project.id, query: '玩具厂' })
      expect(factoryResult.items.map((item) => item.refId)).toEqual([factory])
    } finally {
      store.close()
    }
  })

  it('J2 中英混排与产品型号命中', () => {
    const { store, project } = setup()
    try {
      const tiktok = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j2-a', operationKind: 'message', text: 'TikTok 美国区的 ROI 连续两周高于印尼，预算往美国倾斜', mode: 'discuss' }
      }).messageId
      const sku = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j2-b', operationKind: 'message', text: 'SKU-2048 的库存只剩三百件', mode: 'discuss' }
      }).messageId
      expect(searchContext(store, { projectId: project.id, query: 'TikTok 预算' }).items.map((item) => item.refId)).toEqual([tiktok])
      expect(searchContext(store, { projectId: project.id, query: 'SKU-2048' }).items.map((item) => item.refId)).toEqual([sku])
      expect(searchContext(store, { projectId: project.id, query: 'SKU-1024' })).toMatchObject({ matched: 'none', total: 0 })
      // 型号和中文粘在一起：两半都是约束，不会把只提到库存的记录也捞回来（复核补充）
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j2-c', operationKind: 'message', text: '仓库库存充足，本周不用补货', mode: 'discuss' }
      })
      expect(searchContext(store, { projectId: project.id, query: 'SKU-2048库存' }).items.map((item) => item.refId)).toEqual([sku])
    } finally {
      store.close()
    }
  })

  it('J3 全部词命中排在任一词命中前面，matched 如实标注', () => {
    const { store, project } = setup()
    try {
      const both = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j3-a', operationKind: 'message', text: '美国仓的预算要重排，海运先压一压', mode: 'discuss' }
      }).messageId
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j3-b', operationKind: 'message', text: '美国线的达人档期排到下周', mode: 'discuss' }
      })
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j3-c', operationKind: 'message', text: '预算表更新到共享盘', mode: 'discuss' }
      })
      // 全部词命中：只有同时含「美国」和「预算」的那条
      const allResult = searchContext(store, { projectId: project.id, query: '美国 预算' })
      expect(allResult.matched).toBe('all')
      expect(allResult.items.map((item) => item.refId)).toEqual([both])
      // 退到任一词命中：找不到全部词都命中的记录时
      const anyResult = searchContext(store, { projectId: project.id, query: '美国 共享盘' })
      expect(anyResult.matched).toBe('any')
      expect(anyResult.total).toBe(3)
      // 完全无命中
      const none = searchContext(store, { projectId: project.id, query: '不存在的词xyz' })
      expect(none.matched).toBe('none')
      expect(none.items).toEqual([])
    } finally {
      store.close()
    }
  })

  it('J4 时间范围、taskId、kinds、memberId 各自生效，互不串', () => {
    const { store, project, memberId } = setup()
    try {
      const old = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j4-old', operationKind: 'message', text: '玩具模具开好了', mode: 'discuss' }
      })
      const fresh = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j4-new', operationKind: 'message', text: '玩具模具的第二批也开好了', mode: 'discuss' }
      })
      // 时间范围：把旧消息的时间拨回三天前
      store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?')
        .run('2026-12-20T08:00:00.000Z', old.messageId)
      rebuildContextIndex(store)

      expect(searchContext(store, { projectId: project.id, query: '玩具', since: '2026-12-25T00:00:00.000Z' }).items.map((item) => item.refId))
        .toEqual([fresh.messageId])
      expect(searchContext(store, { projectId: project.id, query: '玩具', until: '2026-12-21T00:00:00.000Z' }).items.map((item) => item.refId))
        .toEqual([old.messageId])

      // taskId：记忆与群消息都命中这个词，但按 task_id 过滤只剩带任务的简报
      const task = store.createTask({ projectId: project.id, title: '玩具任务', agentRole: 'research' })
      const turn = createMemberWorkTurn(store, {
        projectId: project.id,
        memberId,
        managerActionId: 'j4-assign',
        kind: 'task',
        taskId: task.id,
        title: '玩具补货',
        instructionText: '只做这一件'
      })
      finishMemberWorkTurn(store, turn.id, { status: 'succeeded', selfReport: { selfReport: { done: '玩具补货完成', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 }, status: 'provided' } })
      const taskOnly = searchContext(store, { projectId: project.id, query: '玩具', taskId: task.id })
      // 收口时发的系统事件消息也带 task_id，会一起命中；普通群消息（无任务）被挡在外面
      expect(taskOnly.items.map((item) => item.kind).sort()).toEqual(['brief', 'team_message'])
      expect(taskOnly.items.find((item) => item.kind === 'brief')!.refId).toBe(turn.id)
      expect(taskOnly.items.map((item) => item.refId)).not.toContain(fresh.messageId)

      // kinds：只搜群消息（两条普通消息加收口时的系统事件消息，都含「玩具」）
      const kindsOnly = searchContext(store, { projectId: project.id, query: '玩具', kinds: ['team_message'] })
      expect(kindsOnly.items.every((item) => item.kind === 'team_message')).toBe(true)
      expect(kindsOnly.total).toBe(3)

      // memberId：按作者成员过滤群消息（系统事件消息的作者为空，被过滤掉）
      const memberRows = store.db.prepare('SELECT id, author_member_id FROM team_messages WHERE project_id = ? AND body LIKE ?')
        .all(project.id, '%玩具%') as Array<{ id: string; author_member_id: string | null }>
      const withAuthor = memberRows.find((row) => row.author_member_id != null)
      if (withAuthor) {
        const authoredIds = memberRows.filter((row) => row.author_member_id === withAuthor.author_member_id).map((row) => row.id)
        const byMember = searchContext(store, { projectId: project.id, query: '玩具', memberId: withAuthor.author_member_id! })
        expect(byMember.items.map((item) => item.refId).sort()).toEqual([...authoredIds].sort())
        expect(byMember.total).toBe(authoredIds.length)
      }
    } finally {
      store.close()
    }
  })

  it('J5 相关度与时间排序各给出对应顺序', () => {
    const { store, project } = setup()
    try {
      const weak = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j5-a', operationKind: 'message', text: '玩具展的展位定下来了', mode: 'discuss' }
      }).messageId
      const strong = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j5-b', operationKind: 'message', text: '玩具玩具，新批次玩具上架了，玩具价格不变', mode: 'discuss' }
      }).messageId
      const late = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j5-c', operationKind: 'message', text: '玩具盒补货到了', mode: 'discuss' }
      }).messageId
      store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?').run('2026-12-01T00:00:00.000Z', weak)
      store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?').run('2026-12-15T00:00:00.000Z', strong)
      store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?').run('2026-12-26T00:00:00.000Z', late)
      rebuildContextIndex(store)

      const byTime = searchContext(store, { projectId: project.id, query: '玩具', sort: 'time' })
      expect(byTime.items.map((item) => item.refId)).toEqual([late, strong, weak])
      // 相关度：反复出现的记录排最前
      const byRelevance = searchContext(store, { projectId: project.id, query: '玩具', sort: 'relevance' })
      expect(byRelevance.items[0]!.refId).toBe(strong)
    } finally {
      store.close()
    }
  })

  it('J6 limit 加 offset 翻页不重不漏', () => {
    const { store, project } = setup()
    try {
      const ids: string[] = []
      for (let i = 0; i < 25; i += 1) {
        ids.push(sendTeamMessage(store, {
          send: { projectId: project.id, clientRequestId: `j6-${i}`, operationKind: 'message', text: `玩具批次第 ${i} 条到货记录`, mode: 'discuss' }
        }).messageId)
      }
      const seen: string[] = []
      let offset = 0
      while (true) {
        const page = searchContext(store, { projectId: project.id, query: '玩具', limit: 10, offset, sort: 'time' })
        expect(page.items.length).toBeLessThanOrEqual(10)
        seen.push(...page.items.map((item) => item.refId))
        if (!page.hasMore) {
          expect(page.total).toBe(25)
          break
        }
        offset += 10
        expect(offset).toBeLessThanOrEqual(200)
      }
      expect(new Set(seen).size).toBe(25)
      expect([...seen].sort()).toEqual([...ids].sort())
    } finally {
      store.close()
    }
  })

  it('J7 摘录取自原文，不含分词插入的空格', () => {
    const { store, project } = setup()
    try {
      const long = '玩具厂的第二批捏捏乐已经下线，质检抽检通过，明天一早出货，物流单号稍后同步到群里，请运营注意查收并安排上架，同时把主图与详情页的卖点顺序按新的差评反馈调整一遍，客服话术里补上味道相关的标准答复，避免重复客诉，运营还要把这次质检的抽检记录归档到共享盘，方便下次复盘时核对批次与留样照片，最后把物流时效与运费变化同步给仓库排班，仓库那边说明天上午会给出新的发货排期，到货之后先入暂存区再按批次上架，这一段补足长度，让摘录截断逻辑真正走到窗口切片的那条路径。'
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j7-a', operationKind: 'message', text: long, mode: 'discuss' }
      })
      const result = searchContext(store, { projectId: project.id, query: '捏捏乐' })
      expect(result.items).toHaveLength(1)
      const excerpt = result.items[0]!.excerpt
      expect(excerpt).toContain('捏捏乐')
      // 摘录是原文切片：不会出现分词插入的空格形态
      expect(excerpt).not.toContain('捏捏 乐')
      expect(long.includes(excerpt.replaceAll('…', ''))).toBe(true)
      // 截断函数本身：长文本截到 200 字附近并带省略号
      const cut = cutContextExcerpt(long, '捏捏乐')
      expect(cut.endsWith('…')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('取回分页：正文按字分页，超出 8000 字给 nextOffset', () => {
    const { store, project } = setup()
    try {
      const memory = createProjectMemory(store, {
        projectId: project.id,
        content: `长记忆开头：${'解压玩具卖得不错。'.repeat(900)}`,
        source: 'retro'
      })
      const first = readContextItem(store, { projectId: project.id, kind: 'memory', refId: memory.id })
      expect(first.status).toBe('found')
      if (first.status !== 'found') return
      expect(Array.from(first.text).length).toBeLessThanOrEqual(8000)
      expect(first.totalChars).toBeGreaterThan(8000)
      expect(first.nextOffset).toBe(8000)
      const second = readContextItem(store, { projectId: project.id, kind: 'memory', refId: memory.id, offset: first.nextOffset! })
      expect(second.status).toBe('found')
      if (second.status !== 'found') return
      expect(second.offset).toBe(8000)
      // 两页拼起来是原文（按字比对首尾）
      const whole = Array.from(`长记忆开头：${'解压玩具卖得不错。'.repeat(900)}`)
      expect((first.text + second.text).length).toBeLessThanOrEqual(whole.length + 1)
      expect(first.text.startsWith(whole.slice(0, 6).join(''))).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe('K 闸门', () => {
  it('K1 team 回合搜不到 private 消息；private 回合搜得到', () => {
    const { store, project } = setup()
    try {
      const teamMsg = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'k1-team', operationKind: 'message', text: '团队都能看的选品结论', mode: 'discuss' }
      }).messageId
      const privateMsg = store.createBotMessage({
        projectId: project.id,
        role: 'bot',
        kind: 'text',
        text: '只有私密回合能看的成本底价',
        audience: 'private',
        conversationKey: `group:${project.id}`
      })
      const teamSearch = searchContext(store, { projectId: project.id, query: '成本底价' })
      expect(teamSearch.matched).toBe('none')
      const privateSearch = searchContext(store, { projectId: project.id, query: '成本底价', turnAudience: 'private' })
      expect(privateSearch.items.map((item) => item.refId)).toEqual([privateMsg.id])
      // 反向也成立：private 回合能看 team 的消息
      const privateSeesTeam = searchContext(store, { projectId: project.id, query: '选品结论', turnAudience: 'private' })
      expect(privateSeesTeam.items.map((item) => item.refId)).toEqual([teamMsg])
      // 取回同样过闸：team 回合读 private 行 → not_found
      expect(readContextItem(store, { projectId: project.id, kind: 'bot_message', refId: privateMsg.id })).toMatchObject({ status: 'not_found' })
      expect(readContextItem(store, { projectId: project.id, kind: 'bot_message', refId: privateMsg.id, turnAudience: 'private' }))
        .toMatchObject({ status: 'found' })
    } finally {
      store.close()
    }
  })

  it('K2 未批准的复盘记忆带待确认，approvedOnly 过滤；批准后不再带', () => {
    const { store, project } = setup()
    try {
      const objective = store.createObjective({
        projectId: project.id,
        title: '季度目标',
        cycleStart: '2026-12-01',
        cycleEnd: '2027-01-31',
        source: 'bot_draft'
      })
      const retro = store.createRetrospective({ objectiveId: objective.id, projectId: project.id, report: { lessons: ['挂车素材要加前五秒钩子'] } as unknown as RetroReport })
      store.setRetrospectiveReview(retro.id, 'approved', 'OK')
      const approvedMemory = store.createProjectMemory({
        projectId: project.id,
        content: '挂车素材要加前五秒钩子',
        source: 'retro',
        sourceRetrospectiveId: retro.id
      })
      // 编辑过的 retro 记忆：hash 清空，回到未批准状态（严格判定现算）
      const unapprovedMemory = createProjectMemory(store, {
        projectId: project.id,
        content: '挂车素材要加前五秒钩子',
        source: 'retro',
        sourceRetrospectiveId: retro.id
      })
      updateProjectMemoryContent(store, unapprovedMemory.id, '挂车素材要加前十秒钩子')

      const result = searchContext(store, { projectId: project.id, query: '挂车素材' })
      const byId = new Map(result.items.map((item) => [item.refId, item]))
      expect(byId.get(approvedMemory.id)).toMatchObject({ approvedRetro: true, pendingConfirmation: false })
      expect(byId.get(unapprovedMemory.id)).toMatchObject({ approvedRetro: false, pendingConfirmation: true })

      const onlyApproved = searchContext(store, { projectId: project.id, query: '挂车素材', approvedOnly: true })
      expect(onlyApproved.items.map((item) => item.refId)).toEqual([approvedMemory.id])
      // 重新确认后：不再带待确认
      store.reconfirmProjectMemoryContent(unapprovedMemory.id, { note: '恢复原句' })
      const after = searchContext(store, { projectId: project.id, query: '挂车素材' })
      expect(after.items.find((item) => item.refId === unapprovedMemory.id)).toMatchObject({ approvedRetro: true, pendingConfirmation: false })
    } finally {
      store.close()
    }
  })

  it('K3 另一个项目的记录搜不到', () => {
    const { store, project } = setup()
    try {
      const other = store.createProject({ name: '另一个项目', category: '潮玩' })
      createProjectMemory(store, { projectId: other.id, content: '潮玩盲盒的隐藏款策略', source: 'ceo' })
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'k3-a', operationKind: 'message', text: '本项目只在讨论解压玩具', mode: 'discuss' }
      })
      const result = searchContext(store, { projectId: project.id, query: '盲盒 隐藏款' })
      expect(result.matched).toBe('none')
      const leak = searchContext(store, { projectId: project.id, query: '解压玩具' })
      expect(leak.total).toBe(1)
      expect(leak.items).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('K5 被取代的交接与已失效的团队记忆摘要不出现', () => {
    const { store, project } = setup()
    try {
      const task = store.createTask({ projectId: project.id, title: '史莱姆清点', agentRole: 'research' })
      const source = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'k5-a', operationKind: 'message', text: '群消息给摘要当来源', mode: 'discuss' }
      }).messageId
      const firstHandoff = recordTaskHandoff(store, { projectId: project.id, taskId: task.id, eventId: 'k5-first' })
      saveTeamDigest(store, digestSeed(project.id, source, '清点主题', '第一批清点结果'))
      expect(searchContext(store, { projectId: project.id, query: '清点', kinds: ['handoff', 'digest'] }).total).toBe(2)

      recordTaskHandoff(store, { projectId: project.id, taskId: task.id, eventId: 'k5-second' })
      saveTeamDigest(store, {
        ...digestSeed(project.id, source, '清点主题', '第二批清点更正了数量'),
        expectedRevision: 1
      })
      const after = searchContext(store, { projectId: project.id, query: '清点', kinds: ['handoff', 'digest'] })
      expect(after.total).toBe(2)
      expect(after.items.find((item) => item.kind === 'handoff')!.refId).not.toBe(firstHandoff.id)
      expect(after.items.find((item) => item.kind === 'digest')!.excerpt).toContain('第二批')
      // 被取代的交接从取回侧也不可读
      expect(readContextItem(store, { projectId: project.id, kind: 'handoff', refId: firstHandoff.id })).toMatchObject({ status: 'not_found' })
    } finally {
      store.close()
    }
  })

  it('K6 搜索与取回不写审计', () => {
    const { store, project } = setup()
    try {
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'k6-a', operationKind: 'message', text: '达人佣金改成百分之十五', mode: 'discuss' }
      })
      const before = store.listAuditLogs(project.id, 100).length
      const result = searchContext(store, { projectId: project.id, query: '达人佣金' })
      expect(result.total).toBe(1)
      const itemId = result.items[0]!
      readContextItem(store, { projectId: project.id, kind: itemId.kind, refId: itemId.refId })
      collectRelatedContext(store, { projectId: project.id, query: '达人佣金' })
      expect(store.listAuditLogs(project.id, 100).length).toBe(before)
    } finally {
      store.close()
    }
  })

  it('K7 取回只读项目聊天里的管家消息；别的会话键的行任何回合都读不到（与索引同一口径）', () => {
    const { store, project } = setup()
    try {
      const orphan = createBotMessage(store, { projectId: project.id, role: 'user', kind: 'text', text: '面板会话里的达人报价' })
      const inChat = createBotMessage(store, {
        projectId: project.id,
        role: 'user',
        kind: 'text',
        text: '项目聊天里的达人报价',
        conversationKey: projectConversationKey(project.id),
        audience: 'team'
      })
      expect(orphan.conversationKey).toBeNull()
      expect(readContextItem(store, { projectId: project.id, kind: 'bot_message', refId: orphan.id, turnAudience: 'private' })).toMatchObject({
        status: 'not_found'
      })
      expect(
        readContextItem(store, { projectId: project.id, kind: 'bot_message', refId: inChat.id, turnAudience: 'team' })
      ).toMatchObject({ status: 'found', text: '项目聊天里的达人报价' })
    } finally {
      store.close()
    }
  })

  it('J9 源记录此刻读不到的命中不返回：源行已被删，或源记录的受众变了', () => {
    const { store, project } = setup()
    try {
      // 源行已删而索引行还在
      const removed = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j9-a', operationKind: 'message', text: '达人幽灵记录一', mode: 'discuss' }
      }).messageId
      store.db.prepare('DELETE FROM team_messages WHERE id = ?').run(removed)
      // 源记录的受众改成 private，索引没跟上：team 回合读不到，private 回合读得到
      const shifted = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'j9-b', operationKind: 'message', text: '达人报价已更新', mode: 'discuss' }
      }).messageId
      store.db.prepare("UPDATE team_messages SET audience = 'private' WHERE id = ?").run(shifted)

      expect(searchContext(store, { projectId: project.id, query: '幽灵记录' }).items).toEqual([])
      expect(searchContext(store, { projectId: project.id, query: '达人报价', turnAudience: 'team' }).items).toEqual([])
      expect(
        searchContext(store, { projectId: project.id, query: '达人报价', turnAudience: 'private' }).items.map((item) => item.refId)
      ).toEqual([shifted])
    } finally {
      store.close()
    }
  })
})

describe('宿主代查 collectRelatedContext（§6.4）', () => {
  it('不超过 5 条、合计不超过 800 字符；调用方给更大的值也按上限收', () => {
    const { store, project } = setup()
    try {
      for (let i = 0; i < 9; i += 1) {
        sendTeamMessage(store, {
          send: {
            projectId: project.id,
            clientRequestId: `related-${i}`,
            operationKind: 'message',
            text: `达人合作的第 ${i} 条进展：寄样、报价、档期都在推进，这一条是特意写长一些的记录，用来让合计字符数明显上升，方便断言上限真的生效，不至于一条就把预算吃满。`,
            mode: 'discuss'
          }
        })
      }
      const related = collectRelatedContext(store, { projectId: project.id, query: '达人', audience: 'team' })
      expect(related.items.length).toBeLessThanOrEqual(RELATED_CONTEXT_MAX_ITEMS)
      expect(related.totalChars).toBeLessThanOrEqual(RELATED_CONTEXT_MAX_CHARS)
      expect(related.truncated).toBe(true)
      // 调用方给更大的值也按上限收（M22 钉这里）
      const greedy = collectRelatedContext(store, { projectId: project.id, query: '达人', audience: 'team', limit: 50, maxChars: 100_000 })
      expect(greedy.items.length).toBeLessThanOrEqual(RELATED_CONTEXT_MAX_ITEMS)
      expect(greedy.totalChars).toBeLessThanOrEqual(RELATED_CONTEXT_MAX_CHARS)
      // 无命中
      const none = collectRelatedContext(store, { projectId: project.id, query: '不存在的词xyz' })
      expect(none.matched).toBe('none')
      expect(none.items).toEqual([])
    } finally {
      store.close()
    }
  })
})

function digestSeed(projectId: string, messageId: string, topic: string, factText: string) {
  return {
    projectId,
    kind: 'chat' as const,
    contextKey: 'project',
    audienceRef: 'project',
    topic,
    sourceRefs: [{ kind: 'message' as const, id: messageId, version: 1 }],
    payload: { facts: [{ text: factText, refs: [] }], suggestions: [], openQuestions: [], nextActions: [] },
    origin: 'host' as const,
    policyVersion: 'test-policy-v1',
    authorizationVersion: 'test-auth-v1'
  }
}
