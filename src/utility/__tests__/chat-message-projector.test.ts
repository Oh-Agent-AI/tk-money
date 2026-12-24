import { describe, expect, it } from 'vitest'
import type { AgentSessionEvent, BotMessage, BotMessageKind, PlanPreview } from '../../shared/contracts'
import type { ChatBlock } from '../../shared/chat/contracts'
import type { TaskHandoffRecordView } from '../../shared/d5d-handoff-contracts'
import {
  ChatMessageProjector,
  runtimePermissionKey,
  type ProjectorContext
} from '../chat/chat-message-projector'

function bot(kind: BotMessageKind, id: string): BotMessage {
  const plan: PlanPreview = {
    previewToken: `ptok_${id}`,
    projectId: 'p1',
    prompt: '做一季童鞋计划',
    scope: { taskIds: [], selectedKeys: [] } as unknown as PlanPreview['scope'],
    summary: '计划摘要',
    items: [],
    totalEstimatedCostUsd: 12.5,
    accountStageSnapshot: {},
    warnings: [],
    createdAt: '2026-12-23T00:00:00.000Z',
    okrDraft: null
  }
  return {
    id,
    projectId: 'p1',
    role: kind === 'text' ? 'user' : 'bot',
    kind,
    text: `${kind} 正文`,
    plan: kind === 'plan' ? plan : null,
    preFlight: [],
    actions: [{ id: `act-${id}`, label: '确认', recommended: true, type: 'confirm_plan', taskId: 't1', approvalId: null }],
    taskId: 't1',
    runId: 'run1',
    createdAt: '2026-12-23T01:00:00.000Z',
    actedAt: kind === 'needs_you' ? '2026-12-23T01:05:00.000Z' : null,
    retrospectiveId: kind === 'retro' ? 'retro-doc-1' : null,
    generatedBy: kind === 'summary' || kind === 'report' ? 'Agent · model-x' : null
  }
}

function ctx(overrides: Partial<ProjectorContext> = {}): ProjectorContext {
  return {
    projectId: 'p1',
    conversationId: 'group:p1',
    linkedBotMessages: {},
    linkedHandoffs: {},
    ...overrides
  }
}

function ev(seq: number, type: AgentSessionEvent['type'], payload: unknown): AgentSessionEvent {
  return {
    id: `evt_${type}_${seq}`,
    sessionId: 'sess-1',
    seq,
    type,
    payload,
    createdAt: new Date(1_767_200_000_000 + seq * 1000).toISOString()
  }
}

describe('ChatMessageProjector', () => {
  const projector = new ChatMessageProjector()

  it('BotMessage 七种 kind 全部映射到对应块并保留 linked 原卡 action/actedAt/plan/generatedBy', () => {
    const kinds: Array<{ kind: BotMessageKind; blockKind: string }> = [
      { kind: 'text', blockKind: 'text' },
      { kind: 'plan', blockKind: 'plan' },
      { kind: 'needs_you', blockKind: 'approval' },
      { kind: 'progress', blockKind: 'progress' },
      { kind: 'report', blockKind: 'report' },
      { kind: 'retro', blockKind: 'retrospective' },
      { kind: 'summary', blockKind: 'summary' },
      { kind: 'work_order', blockKind: 'work_order' }
    ]
    for (const entry of kinds) {
      const message = bot(entry.kind, `bm_${entry.kind}`)
      const messageCtx = ctx({
        conversationId: 'direct:p1:manager1',
        linkedBotMessages: { [message.id]: message }
      })
      const projected = projector.projectBotMessage(message, messageCtx)
      expect(projected.blocks.map((b) => b.kind)).toEqual([entry.blockKind])
      expect(projected.seq).toBeNull()
      expect(projected.source).toEqual({ kind: 'bot_message', id: message.id })
      const linked = messageCtx.linkedBotMessages[message.id]!
      expect(linked).toEqual(message)
      if (entry.kind === 'plan') expect(linked.plan?.previewToken).toBe(message.plan?.previewToken)
      if (entry.kind === 'needs_you') {
        expect(linked.actions[0]?.id).toBe(`act-${message.id}`)
        expect(linked.actedAt).toBe('2026-12-23T01:05:00.000Z')
      }
      if (entry.kind === 'report' || entry.kind === 'summary') expect(linked.generatedBy).toBe('Agent · model-x')
    }
  })

  it('linkedBotMessages 缺失原卡时降级为不可操作 status，不伪造卡片', () => {
    const card = bot('approval' === 'approval' ? 'needs_you' : 'plan', 'bm_missing')
    const projected = projector.projectTeamMessage(
      {
        id: 'tm-1',
        seq: 3,
        revision: 2,
        createdAt: card.createdAt,
        body: null,
        sourceKind: 'bot_message',
        sourceId: card.id,
        mode: 'notice',
        originSurface: 'project',
        authorMemberId: 'm-boss',
        replyToId: null,
        mentionIds: [],
        taskId: 't1',
        runId: null,
        artifactRefs: []
      },
      ctx()
    )
    expect(projected.blocks).toEqual([{ kind: 'status', text: '原管家消息不存在或当前不可见' }])
    expect(projected.blocks.some((b) => b.kind === 'approval' || b.kind === 'plan')).toBe(false)
  })

  it('AgentSessionEvent 覆盖 thought/tool/runtime_permission/user quote/notice/error/turn-end，流式 seq<0 丢弃', () => {
    const sessionCtx = ctx({
      conversationId: 'direct:p1:m-a',
      session: { memberId: 'm-a', displayName: '研发甲', status: 'active' },
      members: {
        'm-a': { kind: 'agent', displayName: '研发甲' },
        u1: { kind: 'user', displayName: 'CEO' }
      },
      defaultUserMemberId: 'u1',
      runtimePermissions: {
        [runtimePermissionKey('sess-1', 'req-9')]: { state: 'answered', decision: 'allow_once' }
      },
      quotes: {
        'tm-orig': {
          messageId: 'tm-orig',
          authorized: true,
          authorLabel: '分析员',
          excerpt: '原群消息摘要',
          taskId: null
        }
      }
    })

    const thought = projector.projectAgentSessionEvent(ev(1, 'thought', { text: '先查数据' }), sessionCtx)!
    expect(thought.blocks).toEqual([{ kind: 'thought', text: '先查数据', collapsedByDefault: true }])
    expect(thought.author).toMatchObject({ kind: 'agent', memberId: 'm-a', displayName: '研发甲' })

    const tool = projector.projectAgentSessionEvent(
      ev(2, 'tool', { id: 'tool-1', title: '读取文件 Bearer abcdefgh12345678', status: 'completed', input: { token: 'tok_secret_99999' }, output: { secret: 'raw-out' } }),
      sessionCtx
    )!
    expect(tool.blocks[0]).toMatchObject({ kind: 'tool_activity', sourceKind: 'agent_session', toolId: 'tool-1', status: 'completed' })
    expect(JSON.stringify(tool.blocks)).not.toContain('raw-out')
    expect(JSON.stringify(tool.blocks)).not.toContain('tok_secret_99999')
    expect(JSON.stringify(tool.blocks)).not.toContain('abcdefgh12345678')

    const perm = projector.projectAgentSessionEvent(
      ev(3, 'permission', { requestId: 'req-9', sessionId: 'sess-1', title: '允许写入文件？', options: [{ optionId: 'allow_once', name: '允许' }] }),
      sessionCtx
    )!
    expect(perm.blocks).toEqual([
      expect.objectContaining({
        kind: 'runtime_permission',
        sessionId: 'sess-1',
        requestId: 'req-9',
        state: 'answered',
        decision: 'allow_once'
      })
    ])

    const userQuoted = projector.projectAgentSessionEvent(
      ev(4, 'user', { text: '继续讨论', quotedMessageRef: { sourceKind: 'team_message', messageId: 'tm-orig', projectId: 'p1' } }),
      sessionCtx
    )!
    expect(userQuoted.author.kind).toBe('user')
    expect(userQuoted.quotedRef?.authorized).toBe(true)
    expect(userQuoted.blocks.map((b) => b.kind)).toEqual(['quoted_message', 'text'])

    expect(projector.projectAgentSessionEvent(ev(-1, 'text', { text: 'LIVE_CHUNK' }), sessionCtx)).toBeNull()
    expect(projector.projectAgentSessionEvent(ev(-2, 'thought', { text: 'LIVE_THOUGHT' }), sessionCtx)).toBeNull()
    expect(projector.projectAgentSessionEvent(ev(5, 'usage', { usage: { inputTokens: 1 } }), sessionCtx)).toBeNull()
    expect(projector.projectAgentSessionEvent(ev(6, 'turn-end', { stopReason: 'end_turn' }), sessionCtx)).toBeNull()
    expect(projector.projectAgentSessionEvent(ev(7, 'turn-end', { stopReason: 'cancelled' }), sessionCtx)?.blocks[0]).toEqual({
      kind: 'status',
      text: '已取消当前回合（会话未关闭）'
    })
  })

  it('批量会话投影把 permission-answer 合并进原权限卡，不重复出两张卡', () => {
    const events = [
      ev(1, 'permission', { requestId: 42, sessionId: 'sess-1', title: '执行命令', options: [] }),
      ev(2, 'permission-answer', { requestId: 42, optionId: 'allow_once' })
    ]
    const items = projector.projectAgentSessionEvents(
      events,
      ctx({
        conversationId: 'direct:p1:m-a',
        session: { memberId: 'm-a', status: 'active' },
        runtimePermissions: {
          [runtimePermissionKey('sess-1', 42)]: { state: 'answered', decision: 'allow_once' }
        }
      })
    )
    expect(items).toHaveLength(1)
    expect(items[0]!.blocks[0]).toMatchObject({ kind: 'runtime_permission', requestId: '42', state: 'answered' })
  })

  it('未识别 team 事件映射为 status 而非可批准卡片；notice 作者与成员解耦；孤儿保留快照名', () => {
    const baseFact = {
      id: 'tm-x',
      seq: 8,
      revision: 1,
      createdAt: '2026-12-23T02:00:00Z',
      body: '系统状态文本',
      sourceKind: 'task_progress',
      sourceId: null,
      mode: 'notice',
      originSurface: 'system',
      authorMemberId: null,
      replyToId: null,
      mentionIds: [],
      taskId: null,
      runId: null,
      artifactRefs: []
    }
    const sysItem = projector.projectTeamMessage(baseFact, ctx())
    expect(sysItem.author).toEqual({ kind: 'system', displayName: '系统' })
    expect(sysItem.blocks[0]!.kind).toBe('status')

    const orphanNotice = projector.projectTeamMessage(
      {
        ...baseFact,
        sourceKind: 'message',
        originSurface: 'project',
        body: '停用成员发的通知样式发言',
        authorMemberId: null,
        authorKindSnapshot: 'agent',
        authorNameSnapshot: '旧成员快照名'
      },
      ctx()
    )
    expect(orphanNotice.author).toMatchObject({ kind: 'agent', memberId: null, displayName: '旧成员快照名', canInspectProfile: false })
    expect(orphanNotice.blocks[0]).toMatchObject({ kind: 'text', text: '停用成员发的通知样式发言' })
  })

  it('handoff 与 timeline_event 块只在 linkedHandoffs 有权存在时生成 handoff 卡', () => {
    const fakeHandoff = { id: 'h-1' } as unknown as TaskHandoffRecordView
    const timelineItem = projector.projectTaskTimelineItem(
      {
        sourceKey: 'audit:a1',
        kind: 'quality',
        timestamp: '2026-12-23T03:00:00Z',
        authorLabel: '管家',
        authorMemberId: null,
        body: '质检通过',
        taskId: 't1',
        messageId: null,
        replyToId: null,
        originSurface: 'activity',
        sourceKind: 'task.quality_review',
        sourceId: 'a1',
        artifactRefs: []
      },
      ctx()
    )
    expect(timelineItem.blocks).toEqual([
      { kind: 'timeline_event', eventKind: 'quality', sourceKey: 'audit:a1', summary: '质检通过' }
    ])

    const handoffMsg = projector.projectTaskTimelineItem(
      {
        sourceKey: 'handoff:h-1',
        kind: 'handoff',
        timestamp: '2026-12-23T03:01:00Z',
        authorLabel: '系统',
        authorMemberId: null,
        body: '交接',
        taskId: 't1',
        messageId: null,
        replyToId: null,
        originSurface: 'activity',
        sourceKind: 'task_handoff',
        sourceId: 'h-1',
        artifactRefs: []
      },
      ctx({ linkedHandoffs: { 'h-1': fakeHandoff } })
    )
    expect(handoffMsg.blocks).toEqual([{ kind: 'handoff', handoffId: 'h-1' }])
    expect((handoffMsg.blocks[0] as Extract<ChatBlock, { kind: 'handoff' }>).handoffId).toBe('h-1')
  })
})

describe('§13.7 parseQuotedMessageRef JSON/外部输入运行时守卫', () => {
  it('拒绝 JSON 字符串伪指针、缺 projectId、空 messageId、非对象，只接受规范化结构指针', async () => {
    const { parseQuotedMessageRef } = await import('../chat/chat-message-projector')
    expect(parseQuotedMessageRef('{"sourceKind":"team_message","messageId":"tm1","projectId":"p1"}')).toBeNull()
    expect(parseQuotedMessageRef({ sourceKind: 'team_message', messageId: 'tm1' })).toBeNull()
    expect(parseQuotedMessageRef({ sourceKind: 'team_message', messageId: '  ', projectId: 'p1' })).toBeNull()
    expect(parseQuotedMessageRef({ sourceKind: 'bot_message', messageId: 'tm1', projectId: 'p1' })).toBeNull()
    expect(parseQuotedMessageRef(null)).toBeNull()
    expect(parseQuotedMessageRef([{ sourceKind: 'team_message', messageId: 'tm1', projectId: 'p1' }])).toBeNull()
    expect(parseQuotedMessageRef({
      sourceKind: 'team_message',
      messageId: ' tm1 ',
      projectId: ' p1 ',
      text: '不可信附带正文'
    })).toEqual({ sourceKind: 'team_message', messageId: 'tm1', projectId: 'p1' })
  })
})

describe('ChatMessageProjector 思考回合投影', () => {
  it('相邻同回合 thought 合并为一个折叠块，显式 unknown 的迟到思考不混入正文', () => {
    const projector = new ChatMessageProjector()
    const context = ctx({
      conversationId: 'direct:p1:m-a',
      session: { memberId: 'm-a', displayName: '研发甲', status: 'active' },
      members: {
        'm-a': { displayName: '研发甲', kind: 'agent', status: 'active' }
      }
    })
    const items = projector.projectAgentSessionEvents([
      ev(1, 'thought', { text: '先查数据', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known' }),
      ev(2, 'thought', { text: '再核对约束', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known' }),
      ev(3, 'text', { text: '最终答案' }),
      ev(4, 'thought', { text: '迟到碎片', attribution: 'unknown' })
    ], context)

    expect(items).toHaveLength(2)
    expect(items[0]?.blocks).toEqual([{
      kind: 'thought',
      text: '先查数据\n再核对约束',
      collapsedByDefault: true
    }])
    expect(items[1]?.blocks).toEqual([{ kind: 'text', text: '最终答案', format: 'markdown' }])
  })
})

describe('ChatMessageProjector 回合锚点投影（P1-2）', () => {
  const projector = new ChatMessageProjector()
  const sessionCtx = ctx({
    conversationId: 'direct:p1:m-a',
    session: { memberId: 'm-a', displayName: '研发甲', status: 'active' },
    members: { 'm-a': { displayName: '研发甲', kind: 'agent', status: 'active' } }
  })

  it('从 payload 填 turnAnchor：attemptId / turnId / attribution 完整保留', () => {
    const item = projector.projectAgentSessionEvent(
      ev(1, 'text', {
        text: '正文',
        turnId: 'turn-1',
        attemptId: 'attempt-1',
        attribution: 'known',
        protocolTurnId: 'native-1'
      }),
      sessionCtx
    )
    expect(item?.turnAnchor).toEqual({
      turnId: 'turn-1',
      attemptId: 'attempt-1',
      attribution: 'known'
    })
  })

  it('payload 完全缺少锚点字段时 turnAnchor 为 null；仅 attribution=unknown 时按 unknown 投影', () => {
    const legacy = projector.projectAgentSessionEvent(ev(2, 'text', { text: '无锚点正文' }), sessionCtx)
    expect(legacy?.turnAnchor).toBeNull()

    const lateFragment = projector.projectAgentSessionEvent(
      ev(3, 'thought', { text: '迟到碎片', attribution: 'unknown' }),
      sessionCtx
    )
    expect(lateFragment?.turnAnchor).toEqual({
      turnId: null,
      attemptId: null,
      attribution: 'unknown'
    })

    // 只有 turnId 缺 attribution 时保守按 unknown，不冒充可核对
    const partial = projector.projectAgentSessionEvent(
      ev(4, 'text', { text: '部分锚点', turnId: 'turn-9' }),
      sessionCtx
    )
    expect(partial?.turnAnchor).toEqual({
      turnId: 'turn-9',
      attemptId: null,
      attribution: 'unknown'
    })
  })

  it('其它投影（bot / team / task timeline）不填写 turnAnchor', () => {
    const card = bot('text', 'bm_anchor')
    const botItem = projector.projectBotMessage(
      card,
      ctx({ conversationId: 'direct:p1:manager1', linkedBotMessages: { [card.id]: card } })
    )
    expect('turnAnchor' in botItem).toBe(false)

    const teamItem = projector.projectTeamMessage(
      {
        id: 'tm-anchor',
        seq: 1,
        revision: 1,
        createdAt: '2026-12-23T00:00:00Z',
        body: '群消息',
        sourceKind: 'message',
        sourceId: null,
        mode: 'chat',
        originSurface: 'project',
        authorMemberId: null,
        replyToId: null,
        mentionIds: [],
        taskId: null,
        runId: null,
        artifactRefs: []
      },
      ctx()
    )
    expect('turnAnchor' in teamItem).toBe(false)

    const taskItem = projector.projectTaskTimelineItem(
      {
        sourceKey: 'audit:anchor-1',
        kind: 'quality',
        timestamp: '2026-12-23T03:00:00Z',
        authorLabel: '管家',
        authorMemberId: null,
        body: '质检通过',
        taskId: 't1',
        messageId: null,
        replyToId: null,
        originSurface: 'activity',
        sourceKind: 'task.quality_review',
        sourceId: 'anchor-1',
        artifactRefs: []
      },
      ctx()
    )
    expect('turnAnchor' in taskItem).toBe(false)
  })
})

describe('ChatMessageProjector 正文分片合并（一条回答 = 一条消息）', () => {
  const projector = new ChatMessageProjector()
  const context = ctx({
    conversationId: 'direct:p1:m-a',
    session: { memberId: 'm-a', displayName: '研发甲', status: 'active' },
    members: { 'm-a': { displayName: '研发甲', kind: 'agent', status: 'active' } }
  })

  it('同回合连续 text 碎片合并为一条消息，正文逐字拼接、replyToId 只留在合并后的那一条', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'user', { text: '读一下项目', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known' }),
      ev(2, 'text', { text: '我先读项目', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(3, 'text', { text: '，再核对约束', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(4, 'text', { text: ' 最后给结论。', turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known', replyToId: 'evt_user_1' })
    ], context)

    expect(items).toHaveLength(2)
    const answer = items[1]!
    // 不加分隔符、不 trim：第三片以空格开头必须原样保留
    expect(answer.blocks).toEqual([
      { kind: 'text', text: '我先读项目，再核对约束 最后给结论。', format: 'markdown' }
    ])
    // 身份与引用条都保留首片
    expect(answer.id).toBe('evt_text_2')
    expect(answer.seq).toBe(2)
    expect(answer.replyToId).toBe('evt_user_1')
    expect(answer.source).toEqual({ kind: 'agent_session', id: 'evt_text_2' })
    expect(answer.turnAnchor).toEqual({ turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known' })
    expect(answer.author).toMatchObject({ kind: 'agent', memberId: 'm-a' })
  })

  it('夹着可见思考时仍是一条消息：思考块留在同一条消息内，引用条只有一个', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'user', { text: '读一下项目', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'text', { text: '我先读项目', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(3, 'thought', { text: '再核对约束', turnId: 'turn-1', attribution: 'known' }),
      ev(4, 'text', { text: '，最后给结论。', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_1' })
    ], context)

    expect(items).toHaveLength(2)
    const answer = items[1]!
    expect(answer.id).toBe('evt_text_2')
    expect(answer.replyToId).toBe('evt_user_1')
    expect(answer.blocks).toEqual([
      { kind: 'text', text: '我先读项目', format: 'markdown' },
      { kind: 'thought', text: '再核对约束', collapsedByDefault: true },
      { kind: 'text', text: '，最后给结论。', format: 'markdown' }
    ])
    // 正文顺序与逐字内容不变：思考夹在中间也不改写正文
    expect(answer.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('')).toBe('我先读项目，最后给结论。')
  })

  it('先思考后正文也并成一条消息，引用条取自正文碎片', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'thought', { text: '先查数据', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'text', { text: '结论是甲。', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_9' })
    ], context)

    expect(items).toHaveLength(1)
    expect(items[0]!.id).toBe('evt_thought_1')
    expect(items[0]!.replyToId).toBe('evt_user_9')
    expect(items[0]!.blocks).toEqual([
      { kind: 'thought', text: '先查数据', collapsedByDefault: true },
      { kind: 'text', text: '结论是甲。', format: 'markdown' }
    ])
  })

  it('工具等其它可见内容仍打断正文段；打断后的思考并入新的正文段', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '第一段', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'tool', { id: 'tool-1', title: '读取文件', status: 'completed', turnId: 'turn-1', attribution: 'known' }),
      ev(3, 'text', { text: '第二段', turnId: 'turn-1', attribution: 'known' }),
      ev(4, 'thought', { text: '再想想', turnId: 'turn-1', attribution: 'known' }),
      ev(5, 'text', { text: '第三段', turnId: 'turn-1', attribution: 'known' })
    ], context)

    expect(items.map((item) => item.id)).toEqual(['evt_text_1', 'evt_tool_2', 'evt_text_3'])
    expect(items[0]!.blocks).toEqual([{ kind: 'text', text: '第一段', format: 'markdown' }])
    expect(items[2]!.blocks).toEqual([
      { kind: 'text', text: '第二段', format: 'markdown' },
      { kind: 'thought', text: '再想想', collapsedByDefault: true },
      { kind: 'text', text: '第三段', format: 'markdown' }
    ])
  })

  it('被后续回复引用的思考不被吸收，引用预览仍能找到父消息', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'thought', { text: '想想', turnId: 'turn-1', attribution: 'known' }),
      ev(3, 'user', { text: '追问', turnId: 'turn-2', attribution: 'known', replyToId: 'evt_thought_2' })
    ], context)

    expect(items.map((item) => item.id)).toEqual(['evt_text_1', 'evt_thought_2', 'evt_user_3'])
  })

  it('不产生可见条目的事件（usage / 空正文）不打断正文段', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'usage', { usage: { inputTokens: 1 }, turnId: 'turn-1', attribution: 'known' }),
      ev(3, 'text', { text: '', turnId: 'turn-1', attribution: 'known' }),
      ev(4, 'text', { text: '乙', turnId: 'turn-1', attribution: 'known' })
    ], context)

    expect(items).toHaveLength(1)
    expect(items[0]!.blocks).toEqual([{ kind: 'text', text: '甲乙', format: 'markdown' }])
  })

  it('replyToId 不同的碎片不合并：引用条不会挂错父消息', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(2, 'text', { text: '乙', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_2' })
    ], context)

    expect(items).toHaveLength(2)
    expect(items[0]!.replyToId).toBe('evt_user_1')
    expect(items[1]!.replyToId).toBe('evt_user_2')
  })

  it('attribution=unknown 的碎片既不并入已知回合消息，也不作为合并基', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'text', { text: '乙', turnId: 'turn-1', attribution: 'unknown' }),
      ev(3, 'text', { text: '丙', turnId: 'turn-1', attribution: 'known' })
    ], context)

    expect(items.map((item) => item.blocks[0])).toEqual([
      { kind: 'text', text: '甲', format: 'markdown' },
      { kind: 'text', text: '乙', format: 'markdown' },
      { kind: 'text', text: '丙', format: 'markdown' }
    ])
  })

  it('被后续回复引用的碎片不被吸收，引用预览仍能找到父消息', () => {
    const items = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(2, 'text', { text: '乙', turnId: 'turn-1', attribution: 'known', replyToId: 'evt_user_1' }),
      ev(3, 'user', { text: '追问', turnId: 'turn-2', attribution: 'known', replyToId: 'evt_text_2' })
    ], context)

    expect(items.map((item) => item.id)).toEqual(['evt_text_1', 'evt_text_2', 'evt_user_3'])
    expect(items[2]!.replyToId).toBe('evt_text_2')
  })

  it('不同回合的碎片不合并；两侧都没有锚点时沿用既有 sameTurn 规则', () => {
    const differentTurns = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲', turnId: 'turn-1', attribution: 'known' }),
      ev(2, 'text', { text: '乙', turnId: 'turn-2', attribution: 'known' })
    ], context)
    expect(differentTurns).toHaveLength(2)

    const legacy = projector.projectAgentSessionEvents([
      ev(1, 'text', { text: '甲' }),
      ev(2, 'text', { text: '乙' })
    ], context)
    expect(legacy).toHaveLength(1)
    expect(legacy[0]!.blocks).toEqual([{ kind: 'text', text: '甲乙', format: 'markdown' }])
  })
})
