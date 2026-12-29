import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { recordTaskHandoff } from '../db/task-handoffs'
import { markTeamDigestsStale, saveTeamDigest } from '../db/team-memory'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { createProjectMemory } from '../db/okr'
import { withTransaction } from '../db/store-shared'
import {
  CONTEXT_TOKENIZER_ID,
  tokenize,
  contextQueryTerms,
  setContextTokenizer
} from '../search/tokenize'
import {
  CONTEXT_INDEX_KINDS,
  CONTEXT_INDEX_VERSION_KEY,
  countContextIndexRows,
  readContextIndexVersion,
  readContextIndexKey,
  rebuildContextIndex,
  removeContextIndexRow,
  renderDigestIndexText,
  renderHandoffIndexText,
  renderWorkBriefIndexText,
  upsertContextIndexRow,
  upsertContextIndexRowRaw
} from '../search/context-index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  // 适配点复位：个别用例换过分词器，不能带出去污染后面的用例
  setContextTokenizer(undefined)
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-context-index-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: '检索索引测试项目', category: '玩具' })
  ensureDefaultTeam(store, project.id)
  const invited = inviteTeamMember(store, {
    projectId: project.id,
    displayName: '索引研究员',
    role: 'research',
    runtimeId: 'cli_codex'
  })
  return { dir, store, project, memberId: invited.memberId! }
}

interface IndexRow {
  kind: string
  ref_id: string
  project_id: string
  audience: string
  text: string
}

function indexRows(store: AdeStore, projectId: string): IndexRow[] {
  return store.db
    .prepare('SELECT kind, ref_id, project_id, audience, text FROM context_search WHERE project_id = ? ORDER BY kind, ref_id')
    .all(projectId) as unknown as IndexRow[]
}

/** 摘要种子的公共字段：sourceRefs 必须指向库里真实存在的来源（宿主校验），这里用一条群消息 */
function digestInput(projectId: string, messageId: string, topic: string, factText: string, expectedRevision?: number) {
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
    authorizationVersion: 'test-auth-v1',
    ...(expectedRevision === undefined ? {} : { expectedRevision })
  }
}

function sendIndexedMessage(store: AdeStore, projectId: string, clientRequestId: string, text: string): string {
  const receipt = sendTeamMessage(store, {
    send: { projectId, clientRequestId, operationKind: 'message', text, mode: 'discuss' }
  })
  return receipt.messageId
}

describe('分词纯函数（§6.2）', () => {
  it('含中文切成二元词组，不含中文原样返回，两端共用同一份', () => {
    expect(tokenize('玩具厂在澄海')).toBe('玩具 具厂 厂在 在澄 澄海')
    expect(tokenize('product_intro.txt')).toBe('product_intro.txt')
    expect(tokenize('TikTok 美国区')).toBe('TikTok 美国 国区')
    expect(tokenize('单')).toBe('单')
    // 查询侧：中文段出二元词，ASCII 段整段一个短语词
    expect(contextQueryTerms('玩具')).toEqual(['玩具'])
    expect(contextQueryTerms('玩具厂')).toEqual(['玩具', '具厂'])
    expect(contextQueryTerms('TikTok 预算')).toEqual(['TikTok', '预算'])
    expect(contextQueryTerms('SKU-2048')).toEqual(['SKU-2048'])
    // 中英粘在一起的一段两半都算词；纯标点不算词（复核补充）
    expect(contextQueryTerms('SKU-2048库存')).toEqual(['SKU-2048', '库存'])
    expect(contextQueryTerms('达人-合作')).toEqual(['达人', '合作'])
    expect(contextQueryTerms('3.5万')).toEqual(['3.5', '万'])
  })

  it('适配点：换分词器后 tokenize 跟着变，复位后回到二元词组', () => {
    setContextTokenizer({ id: 'reverse-test', tokenize: (text) => [...text].reverse().join('') })
    expect(tokenize('玩具')).toBe('具玩')
    setContextTokenizer(undefined)
    expect(tokenize('玩具')).toBe('玩具')
    expect(CONTEXT_TOKENIZER_ID).toBe('bigram-v1')
  })
})

describe('索引行的写入与文本渲染（§6.1/§6.8）', () => {
  it('I1 六个种类写入源记录后索引出现对应行，text 是分词后的文本', () => {
    const { store, project, memberId } = setup()
    try {
      // memory
      const memory = createProjectMemory(store, {
        projectId: project.id,
        content: '玩具厂的账期谈到六十天',
        source: 'ceo'
      })
      // team_message
      const sent = sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'i1-team', operationKind: 'message', text: '挂车视频要加前五秒钩子', mode: 'discuss' }
      })
      // bot_message（项目聊天里的行才进索引）
      const botInChat = store.createBotMessage({
        projectId: project.id,
        role: 'bot',
        kind: 'text',
        text: '达人分销的佣金改了',
        audience: 'team',
        conversationKey: `group:${project.id}`
      })
      store.createBotMessage({ projectId: project.id, role: 'bot', kind: 'text', text: '不进项目聊天的行不进索引', audience: 'private' })
      // brief
      const turn = createMemberWorkTurn(store, {
        projectId: project.id,
        memberId,
        managerActionId: 'i1-assign',
        kind: 'inquiry',
        title: '问询标题',
        instructionText: '只回答这一句'
      })
      finishMemberWorkTurn(store, turn.id, { status: 'succeeded', selfReportNotApplicable: true })
      // handoff
      const task = store.createTask({ projectId: project.id, title: '史莱姆补货', agentRole: 'research' })
      const handoff = recordTaskHandoff(store, { projectId: project.id, taskId: task.id, eventId: 'i1-handoff' })
      // digest
      saveTeamDigest(store, digestInput(project.id, sent.messageId, '物流主题', '海运时效稳定在十二天'))

      const rows = indexRows(store, project.id)
      const rowOf = (kind: string, refId?: string): IndexRow | undefined =>
        rows.find((row) => row.kind === kind && (refId === undefined || row.ref_id === refId))
      expect(new Set(rows.map((row) => row.kind))).toEqual(new Set(CONTEXT_INDEX_KINDS))
      expect(rowOf('memory', memory.id)).toMatchObject({ audience: 'team' })
      expect(rowOf('memory')!.text).toContain('玩具 具厂')
      expect(rowOf('memory')!.text).not.toContain('玩具厂在')
      expect(rowOf('team_message', sent.messageId)).toMatchObject({ audience: 'team' })
      expect(rowOf('team_message', sent.messageId)!.text).toContain('挂车')
      expect(rowOf('bot_message', botInChat.id)).toMatchObject({ audience: 'team' })
      expect(rows.find((row) => row.ref_id !== botInChat.id && row.kind === 'bot_message')).toBeUndefined()
      expect(rowOf('brief', turn.id)).toMatchObject({ audience: 'team' })
      expect(rowOf('handoff', handoff.id)).toMatchObject({ audience: 'team' })
      expect(rowOf('handoff')!.text).toContain('从任')
      expect(rowOf('digest')).toMatchObject({ audience: 'team' })
      expect(rowOf('digest')!.text).toContain('海运')
    } finally {
      store.close()
    }
  })

  it('I2 源记录的写入事务回滚：索引里没有行', () => {
    const { store, project } = setup()
    try {
      expect(() =>
        withTransaction(store, () => {
          createProjectMemory(store, { projectId: project.id, content: '回滚后不该出现的记忆', source: 'ceo' })
          throw new Error('模拟源事务失败')
        })
      ).toThrow('模拟源事务失败')
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM project_memory WHERE project_id = ?').get(project.id)).toMatchObject({ n: 0 })
      expect(indexRows(store, project.id)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('I3 重建两次：行数不变、内容相同', () => {
    const { store, project } = setup()
    try {
      createProjectMemory(store, { projectId: project.id, content: '玩具租赁的会员续费率不错', source: 'ceo' })
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'i3-team', operationKind: 'message', text: '达人档期排到下周三', mode: 'discuss' }
      })
      const first = rebuildContextIndex(store)
      const rowsAfterFirst = indexRows(store, project.id)
      expect(first).toBe(rowsAfterFirst.length)
      expect(readContextIndexVersion(store.db)).toBe(CONTEXT_TOKENIZER_ID)
      const second = rebuildContextIndex(store)
      expect(second).toBe(first)
      expect(indexRows(store, project.id)).toEqual(rowsAfterFirst)
    } finally {
      store.close()
    }
  })

  it('I4 源记录删除或被取代：索引行消失或不再可搜', () => {
    const { store, project, memberId } = setup()
    try {
      const memory = createProjectMemory(store, { projectId: project.id, content: '起泡胶停止投放', source: 'ceo' })
      const task = store.createTask({ projectId: project.id, title: '史莱姆配件清点', agentRole: 'research' })
      const firstHandoff = recordTaskHandoff(store, { projectId: project.id, taskId: task.id, eventId: 'i4-first' })
      const digestSourceMessage = sendIndexedMessage(store, project.id, 'i4-digest-source', '物流群里说下午的流量便宜')
      saveTeamDigest(store, digestInput(project.id, digestSourceMessage, '直播排期主题', '下午的流量便宜'))
      expect(indexRows(store, project.id).filter((row) => row.kind === 'handoff')).toHaveLength(1)

      // 记忆删除：索引行消失
      store.deleteProjectMemory(memory.id)
      expect(indexRows(store, project.id).find((row) => row.kind === 'memory')).toBeUndefined()

      // 交接被新交接取代：旧行撤出索引，新行进索引
      const secondHandoff = recordTaskHandoff(store, { projectId: project.id, taskId: task.id, eventId: 'i4-second' })
      const handoffRows = indexRows(store, project.id).filter((row) => row.kind === 'handoff')
      expect(handoffRows).toHaveLength(1)
      expect(handoffRows[0]!.ref_id).toBe(secondHandoff.id)
      expect(handoffRows[0]!.ref_id).not.toBe(firstHandoff.id)

      // 摘要被新摘要取代（同 logical_key）：旧 current 行撤出索引
      const digestRowsBefore = indexRows(store, project.id).filter((row) => row.kind === 'digest')
      expect(digestRowsBefore).toHaveLength(1)
      saveTeamDigest(store, digestInput(project.id, digestSourceMessage, '直播排期主题', '晚上八点开播转化更好', 1))
      const digestRowsAfter = indexRows(store, project.id).filter((row) => row.kind === 'digest')
      expect(digestRowsAfter).toHaveLength(1)
      expect(digestRowsAfter[0]!.text).toContain('八点')

      // 简报重写（冲突收口走 uncertain 简报）：索引行跟着 brief_json 更新
      const turn = createMemberWorkTurn(store, {
        projectId: project.id,
        memberId,
        managerActionId: 'i4-assign',
        kind: 'inquiry',
        title: '问询',
        instructionText: '只回答'
      })
      finishMemberWorkTurn(store, turn.id, { status: 'succeeded', resultSummary: '第一批完成了', selfReportNotApplicable: true })
      expect(indexRows(store, project.id).find((row) => row.ref_id === turn.id)!.text).toContain('完成')
    } finally {
      store.close()
    }
  })

  it('I5 旧版数据库升级：回填行数等于可索引源行数、源表逐字节不变、schema_migrations 末行是新版本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v60-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v60 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const invited = inviteTeamMember(seed, {
      projectId,
      displayName: '升级研究员',
      role: 'research',
      runtimeId: 'cli_codex'
    })
    createProjectMemory(seed, { projectId, content: '升级前的记忆：玩具厂账期六十天', source: 'ceo' })
    createProjectMemory(seed, { projectId, content: '第二条记忆：达人佣金百分之十五', source: 'ceo' })
    const teamMessageId = sendIndexedMessage(seed, projectId, 'v60-team-a', '挂车链接点击率上来了')
    seed.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '升级前的管家消息，在项目聊天里', audience: 'team', conversationKey: `group:${projectId}` })
    seed.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '不在项目聊天里，不进索引', audience: 'private' })
    const turn = createMemberWorkTurn(seed, {
      projectId,
      memberId: invited.memberId!,
      managerActionId: 'v60-assign',
      kind: 'inquiry',
      title: '升级问询',
      instructionText: '只回答'
    })
    finishMemberWorkTurn(seed, turn.id, { status: 'succeeded', selfReportNotApplicable: true })
    const task = seed.createTask({ projectId, title: '升级交接任务', agentRole: 'research' })
    recordTaskHandoff(seed, { projectId, taskId: task.id, eventId: 'v60-handoff' })
    saveTeamDigest(seed, digestInput(projectId, teamMessageId, '库存主题', '升级前的摘要：分开盘点'))
    seed.close()

    // 升级前先取源表快照（逐字节比对的基准），再把 v60 的表与版本键抹掉
    const raw = new DatabaseSync(dbPath)
    const sourceTableNames = ['project_memory', 'team_messages', 'bot_messages', 'member_work_turns', 'task_handoffs', 'team_memory_digests']
    const snapshotBefore = Object.fromEntries(
      sourceTableNames.map((table) => [
        table,
        JSON.stringify(raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
      ])
    ) as Record<string, string>
    raw.exec('DROP TABLE context_search')
    raw.prepare('DELETE FROM app_settings WHERE key = ?').run(CONTEXT_INDEX_VERSION_KEY)
    raw.prepare('DELETE FROM schema_migrations WHERE version >= 60').run()
    raw.close()

    expect(SCHEMA_VERSION).toBe(63)
    const backupPath = `${dbPath}.before-context-search-index-v60.sqlite`
    const reopened = new AdeStore(dbPath)
    try {
      const last = reopened.db
        .prepare('SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1')
        .get() as Record<string, unknown>
      expect(last).toEqual({ version: 63, name: 'project_execution_unification_v63' })
      expect(existsSync(backupPath)).toBe(true)

      // 源表逐字节不变
      for (const table of sourceTableNames) {
        const after = JSON.stringify(reopened.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
        expect(after, table).toBe(snapshotBefore[table])
      }

      // 回填行数 = 可索引源行数：
      // 2 记忆 + 1 群消息 + 1 项目聊天管家消息 + 1 简报 + 1 交接 + 1 摘要；第二条件口径见 readIndexableRows
      const expected =
        2 /* memory */ +
        Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE body IS NOT NULL AND TRIM(body) <> ''").get() as { n: number }).n) +
        Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM bot_messages WHERE conversation_key = 'group:' || project_id AND TRIM(text) <> ''").get() as { n: number }).n) +
        Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE brief_json IS NOT NULL').get() as { n: number }).n) +
        Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM task_handoffs WHERE status = 'current'").get() as { n: number }).n) +
        Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM team_memory_digests WHERE state = 'current'").get() as { n: number }).n)
      expect(countContextIndexRows(reopened)).toBe(expected)
      expect(readContextIndexVersion(reopened.db)).toBe(CONTEXT_TOKENIZER_ID)
    } finally {
      reopened.close()
    }
  })
})

describe('索引文本的渲染（§6.1）', () => {
  it('简报渲染事实段与自述段；交接渲染快照标签；摘要渲染主题与正文；解析失败返回空串', () => {
    const briefText = renderWorkBriefIndexText(JSON.stringify({
      schemaVersion: 1,
      turnId: 't1',
      taskId: 'task1',
      projectId: 'p1',
      memberId: 'm1',
      outcome: 'succeeded',
      facts: { startedAt: null, finishedAt: null, durationMs: null, runIds: [], stopReason: null, artifacts: [], outputSummary: '发完三条视频', costUsd: null, modelCalls: null, toolActions: null, hostNote: null },
      selfReport: { done: '剪完两条素材', remaining: '还差封面', issues: [{ type: 'quality', text: '第二条音量偏小' }], needsDecision: null, nextStep: '明天补封面', outputs: [], truncated: false, outputsDropped: 0 },
      selfReportStatus: 'provided',
      managerNote: '先别投',
      createdAt: '2026-12-26T00:00:00Z'
    }))
    expect(briefText).toContain('结果：完成')
    expect(briefText).toContain('产出：发完三条视频')
    expect(briefText).toContain('做成了什么：剪完两条素材')
    expect(briefText).toContain('问题（质量）：第二条音量偏小')
    expect(briefText).toContain('管家附言：先别投')

    const handoffText = renderHandoffIndexText(JSON.stringify({
      completed: [{ kind: 'run', id: 'r1', label: '已完成运行 r1', versionNo: null, artifactRef: null }],
      unknownInFlight: [{ kind: 'stop', id: 's1', label: '停止结果未核实', reason: '先对账' }],
      remaining: [{ kind: 'decision', id: 'd1', label: '等待人工确认失败原因' }],
      nextSteps: [{ kind: 'formal', label: '等待人工确认后决定重试或改派', sourceRef: 'task:1' }]
    }))
    expect(handoffText).toContain('已完成：已完成运行 r1')
    expect(handoffText).toContain('待核对：停止结果未核实：先对账')
    expect(handoffText).toContain('待办：等待人工确认失败原因')
    expect(handoffText).toContain('下一步：等待人工确认后决定重试或改派')

    const digestText = renderDigestIndexText('物流主题', JSON.stringify({
      facts: [{ text: '海运十二天', refs: [] }],
      suggestions: ['提前两周订舱'],
      openQuestions: ['旺季舱位要不要锁'],
      nextActions: ['问货代'],
      why: '上次延误了五天',
      appliesWhen: '大批量补货时'
    }))
    expect(digestText).toContain('主题：物流主题')
    expect(digestText).toContain('海运十二天')
    expect(digestText).toContain('提前两周订舱')
    expect(digestText).toContain('旺季舱位要不要锁')
    expect(digestText).toContain('缘由：上次延误了五天')

    expect(renderWorkBriefIndexText('不是 JSON')).toBe('')
    expect(renderHandoffIndexText(null)).toBe('')
    expect(renderDigestIndexText('', '也不是 JSON')).toBe('')
  })
})

describe('索引行的定位（复核补充）', () => {
  it('I6 （种类，记录 id）经映射表按行号定位，不扫描 FTS 表；映射表与索引行一一对应，删除与重建都成对', () => {
    const { store, project } = setup()
    try {
      const ids = ['a', 'b', 'c'].map((suffix) => sendIndexedMessage(store, project.id, `key-${suffix}`, `达人合作进展 ${suffix}`))
      const memory = createProjectMemory(store, { projectId: project.id, content: '玩具厂的账期', source: 'ceo' })
      expect(countContextIndexRows(store)).toBe(4)
      const keys = store.db
        .prepare('SELECT kind, ref_id, source_hash, fts_rowid FROM context_index_keys ORDER BY kind, ref_id')
        .all() as Array<{ kind: string; ref_id: string; source_hash: string; fts_rowid: number }>
      expect(keys).toHaveLength(4)
      // 每个映射行都指向索引表里同一条记录
      for (const key of keys) {
        const indexRow = store.db
          .prepare('SELECT kind, ref_id, source_hash FROM context_search WHERE rowid = ?')
          .get(key.fts_rowid) as { kind: string; ref_id: string; source_hash: string } | undefined
        expect(indexRow).toEqual({ kind: key.kind, ref_id: key.ref_id, source_hash: key.source_hash })
      }
      expect(readContextIndexKey(store.db, 'memory', memory.id)?.source_hash).toBe(keys.find((key) => key.ref_id === memory.id)!.source_hash)

      // 源文本没变：哈希相同，不重写（行号不变）
      const before = readContextIndexKey(store.db, 'team_message', ids[0]!)!.fts_rowid
      expect(
        upsertContextIndexRowRaw(store.db, {
          kind: 'team_message',
          refId: ids[0]!,
          projectId: project.id,
          audience: 'team',
          at: '2026-12-26T00:00:00.000Z',
          text: '达人合作进展 a'
        })
      ).toBe('unchanged')
      expect(readContextIndexKey(store.db, 'team_message', ids[0]!)!.fts_rowid).toBe(before)

      // 删除：索引行与映射行一起消失
      store.db.prepare('DELETE FROM project_memory WHERE id = ?').run(memory.id)
      removeContextIndexRow(store, 'memory', memory.id)
      expect(readContextIndexKey(store.db, 'memory', memory.id)).toBeUndefined()
      expect(countContextIndexRows(store)).toBe(3)
      expect((store.db.prepare('SELECT COUNT(*) AS n FROM context_index_keys').get() as { n: number }).n).toBe(3)

      // 重建：映射表同步重建，行数一致
      rebuildContextIndex(store)
      expect(countContextIndexRows(store)).toBe(3)
      expect((store.db.prepare('SELECT COUNT(*) AS n FROM context_index_keys').get() as { n: number }).n).toBe(3)

      // 定位与删除都按行号走映射表：实现里不许出现按 kind / ref_id 找 FTS 表行的语句
      //（那是全表扫描，每写一条消息都要付一次）。监听实现真正准备的语句，而不是另写一条查询来看它的计划。
      const spy = vi.spyOn(store.db, 'prepare')
      let prepared: string[] = []
      try {
        removeContextIndexRow(store, 'team_message', ids[1]!)
        upsertContextIndexRow(store, {
          kind: 'team_message',
          refId: ids[2]!,
          projectId: project.id,
          audience: 'team',
          at: '2026-12-26T00:00:00.000Z',
          text: '达人合作进展 c（改）'
        })
        prepared = spy.mock.calls.map((call) => String(call[0]))
      } finally {
        spy.mockRestore()
      }
      const ftsStatements = prepared.filter((sql) => /context_search\b/.test(sql))
      expect(ftsStatements.length).toBeGreaterThan(0)
      expect(ftsStatements.filter((sql) => /WHERE (kind|ref_id)/.test(sql))).toEqual([])
      expect(ftsStatements.every((sql) => !/WHERE/.test(sql) || /WHERE rowid = \?/.test(sql))).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe('摘要标记过期时的索引撤出（复核补充）', () => {
  it('I7 来源变化的摘要标记过期后撤出索引；撤出中途失败时状态更新一并回滚，重试后两者一致', () => {
    const { store, project } = setup()
    try {
      const messageId = sendIndexedMessage(store, project.id, 'i7-digest-source', '供货商说周五之前能到货')
      saveTeamDigest(store, digestInput(project.id, messageId, '到货主题', '周五之前能到货'))
      const digestRow = () => indexRows(store, project.id).find((row) => row.kind === 'digest')
      const digestId = String(digestRow()!.ref_id)
      const digestState = () =>
        String((store.db.prepare('SELECT state FROM team_memory_digests WHERE id = ?').get(digestId) as { state: string }).state)
      expect(digestState()).toBe('current')

      // 撤出中途失败：索引行删掉之后、映射表删除时中止
      store.db.exec(
        "CREATE TRIGGER i7_fail_withdraw BEFORE DELETE ON context_index_keys BEGIN SELECT RAISE(ABORT, '模拟撤出失败'); END"
      )
      store.db.prepare("UPDATE team_messages SET body = body || '（已修改）' WHERE id = ?").run(messageId)
      expect(() => markTeamDigestsStale(store, { projectId: project.id })).toThrow('模拟撤出失败')
      // 状态更新没有单独生效：摘要仍是 current，索引行与映射行都还在
      expect(digestState()).toBe('current')
      expect(digestRow()).toBeDefined()
      expect(readContextIndexKey(store.db, 'digest', digestId)).toBeDefined()

      store.db.exec('DROP TRIGGER i7_fail_withdraw')
      const staleIds = markTeamDigestsStale(store, { projectId: project.id })
      expect(staleIds).toEqual([digestId])
      expect(digestState()).toBe('stale')
      expect(digestRow()).toBeUndefined()
      expect(readContextIndexKey(store.db, 'digest', digestId)).toBeUndefined()
    } finally {
      store.close()
    }
  })
})
