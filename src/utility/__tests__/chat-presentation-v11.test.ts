import { describe, expect, it } from 'vitest'
import type { BotMessage, BotMessageKind } from '../../shared/contracts'
import type { ChatBlock } from '../../shared/chat/contracts'
import { presentEngineFailure } from '../../shared/chat/engine-failure-copy'
import { projectManagerTextBlocks } from '../chat/manager-turn-presentation'
import {
  ChatMessageProjector,
  type ProjectorContext,
  type TeamMessageFact
} from '../chat/chat-message-projector'

function makeBot(kind: BotMessageKind, id: string, text: string, role: 'user' | 'bot' = 'bot'): BotMessage {
  return {
    id,
    projectId: 'proj_s9',
    role,
    kind,
    text,
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    createdAt: '2026-12-27T08:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: null
  }
}

function makeTeamFact(
  sourceKind: string,
  overrides: Partial<TeamMessageFact> = {}
): TeamMessageFact {
  return {
    id: `tmsg_${Math.random().toString(36).slice(2, 9)}`,
    seq: 1,
    revision: 1,
    createdAt: '2026-12-27T08:00:00.000Z',
    body: null,
    sourceKind,
    sourceId: null,
    mode: 'notice',
    originSurface: 'project',
    authorMemberId: 'tmm_member',
    authorKindSnapshot: 'agent',
    authorNameSnapshot: '文案替补',
    replyToId: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    artifactRefs: [],
    ...overrides
  }
}

function makeContext(overrides: Partial<ProjectorContext> = {}): ProjectorContext {
  return {
    projectId: 'proj_s9',
    conversationId: 'group:proj_s9',
    linkedBotMessages: {},
    linkedHandoffs: {},
    members: {
      tmm_member: { kind: 'agent', displayName: '文案替补' },
      tmm_sub: { kind: 'agent', displayName: '新文案替补' },
      tmm_mgr: { kind: 'manager', displayName: '项目管家' }
    },
    managerMemberId: 'tmm_mgr',
    ...overrides
  }
}

const LEDGER_MANAGER_TEXT = [
  '已邀请文案替补接手并完成群内派工，原请求继续跟进。',
  '',
  '【本回合宿主记录】',
  '- team_member_invite → role:creative：已生效（已创建文案替补成员 tmm_sub，project=proj_s9）',
  '- delegate_member_work → tmm_sub：已生效（已创建回合 mwt_123456 与消息 tmsg_987，Authorization: Bearer supersecretbearertoken123）'
].join('\n')

describe('Manager 宿主段落拆分 (CP-0 / AC-01 / AC-02)', () => {
  it('AC-01：默认正文只留自然语言结论，无动作 kind 与内部 ID；活动组两项可展开核对', () => {
    const blocks = projectManagerTextBlocks(LEDGER_MANAGER_TEXT)
    expect(blocks).toHaveLength(2)
    const first = blocks[0]!
    expect(first.kind).toBe('text')
    if (first.kind === 'text') {
      expect(first.text).toContain('文案替补')
      for (const forbidden of ['team_member_invite', 'delegate_member_work', 'proj_', 'tmm_', 'mwt_']) {
        expect(first.text).not.toContain(forbidden)
      }
    }
    const group = blocks[1]!
    expect(group.kind).toBe('activity_group')
    if (group.kind === 'activity_group') {
      expect(group.collapsedByDefault).toBe(true)
      expect(group.items).toHaveLength(2)
      expect(group.items[0]!.label.id).toBe('chat.activity.memberInvite.label')
      expect(group.items[1]!.label.id).toBe('chat.activity.delegateWork.label')
      expect(group.items[0]!.status).toBe('succeeded')
      expect(group.items[0]!.detail).toContain('tmm_sub')
      expect(group.items[1]!.detail).not.toContain('supersecretbearertoken123')
      expect(group.items[1]!.detail).toContain('mwt_123456')
    }
  })

  it('活动状态映射：等你确认 pending、未执行 failed、无法识别 unknown，unknown 用专用摘要', () => {
    const text = [
      '结论',
      '【本回合宿主记录】',
      '- request_approval → budget_1：等你确认（请确认预算）',
      '- delegate_member_work → mwt_9：未执行（成员已停用）',
      '- 未知动作 → ref_1：状态不明'
    ].join('\n')
    const blocks = projectManagerTextBlocks(text)
    const group = blocks.find((b) => b.kind === 'activity_group')
    expect(group && group.kind === 'activity_group').toBe(true)
    if (group?.kind === 'activity_group') {
      expect(group.items.map((i) => i.status)).toEqual(['pending', 'failed', 'unknown'])
      expect(group.items[0]!.summary.id).toBe('chat.activity.waitingCeo')
      expect(group.items[2]!.summary.id).toBe('chat.activity.status.unknown')
      expect(group.items[1]!.summary.id).toBe('chat.activity.status.failed')
    }
  })

  it('AC-02：截断/空段/非 bullet 未知内容整条原文回退，不产空消息，普通 Markdown 标题不触发', () => {
    const cases = [
      '自然语言\n\n【本回合宿主记录】',
      '自然语言\n\n【本回合宿主记录】\n\n【需要你确认】\n- 问题一',
      '自然语言\n\n【本回合宿主记录】\n未加横线的未知行内容',
      '【本回合宿主记录】\n- team_member_invite → x：已生效'
    ]
    for (const input of cases) {
      const blocks = projectManagerTextBlocks(input)
      expect(blocks.length).toBeGreaterThan(0)
      expect(blocks).toEqual([{ kind: 'text', text: input, format: 'markdown' }])
    }

    const fenced = ['说明', '', '```', '【本回合宿主记录】', '- team_member_invite → x：已生效', '```'].join('\n')
    expect(projectManagerTextBlocks(fenced)).toEqual([{ kind: 'text', text: fenced, format: 'markdown' }])

    const plain = '普通结论，没有任何段落'
    expect(projectManagerTextBlocks(plain)).toEqual([{ kind: 'text', text: plain, format: 'markdown' }])
  })

  it('回合中止 / 预算耗尽段落转 failure_notice，预算未完成事项仍保持可见 text', () => {
    const abortText = [
      '本次自动处理未完成。',
      '',
      '【回合中止】MODEL_NOT_FOUND：The model gpt-nonexistent is not available, api_key=sk-1234567890abcdef'
    ].join('\n')
    const abortBlocks = projectManagerTextBlocks(abortText)
    const failure = abortBlocks.find((b) => b.kind === 'failure_notice')
    expect(failure && failure.kind === 'failure_notice').toBe(true)
    if (failure?.kind === 'failure_notice') {
      expect(failure.diagnosticCollapsedByDefault).toBe(true)
      expect(failure.failure.detail).not.toContain('sk-1234567890abcdef')
    }

    const budgetText = [
      '先完成了一部分。',
      '【本回合预算耗尽：toolActions 已达上限】',
      '- 未完成：第二篇文案',
      '- 建议：确认预算后继续'
    ].join('\n')
    const budgetBlocks = projectManagerTextBlocks(budgetText)
    expect(budgetBlocks.some((b) => b.kind === 'failure_notice')).toBe(true)
    const visibleText = budgetBlocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n')
    expect(visibleText).toContain('第二篇文案')
  })

  it('projectBotMessage 与 projectTeamMessage：用户文本即使含宿主标题也绝不拆分', () => {
    const projector = new ChatMessageProjector()
    const userBot = makeBot('text', 'bot_user_1', LEDGER_MANAGER_TEXT, 'user')
    const directProjected = projector.projectBotMessage(userBot, makeContext({
      linkedBotMessages: { [userBot.id]: userBot }
    }))
    expect(directProjected.blocks).toEqual([{ kind: 'text', text: LEDGER_MANAGER_TEXT, format: 'markdown' }])

    const mgrBot = makeBot('text', 'bot_mgr_1', LEDGER_MANAGER_TEXT, 'bot')
    const groupProjected = projector.projectTeamMessage(
      makeTeamFact('bot_message', { sourceId: mgrBot.id, authorMemberId: 'tmm_mgr', authorKindSnapshot: 'manager' }),
      makeContext({ linkedBotMessages: { [mgrBot.id]: mgrBot } })
    )
    expect(groupProjected.blocks.some((b) => b.kind === 'activity_group')).toBe(true)
  })
})

describe('Team sourceKind 显式投影 (CP-1 / AC-03 / AC-04)', () => {
  const projector = new ChatMessageProjector()

  it('member_reply 投影为真实 Agent 的 markdown text + artifact refs，不是 status', () => {
    const ref = { artifactId: 'art_1', versionNo: 1, sha256: 'abc', shareId: null }
    const projected = projector.projectTeamMessage(
      makeTeamFact('member_reply', {
        body: '这是完整的文案交付正文',
        replyToId: 'tmsg_delegation',
        artifactRefs: [ref],
        mentionIds: ['tmm_member']
      }),
      makeContext()
    )
    expect(projected.author).toMatchObject({ kind: 'agent', memberId: 'tmm_member', displayName: '文案替补' })
    expect(projected.blocks[0]).toEqual({ kind: 'text', text: '这是完整的文案交付正文', format: 'markdown' })
    expect(projected.blocks.some((b) => b.kind === 'artifact_refs')).toBe(true)
    expect(projected.blocks.some((b) => b.kind === 'status')).toBe(false)
    expect(projected.replyToId).toBe('tmsg_delegation')
    expect(projected.mentionIds).toEqual(['tmm_member'])
  })

  it('manager_delegation 投影为 Manager 作者的精简委派活动组，@目标可见且完整 instruction 在 detail', () => {
    const instruction = '请写一篇夏季冰感解压玩具的小红书推广文案，突出便携与降温卖点'
    const body = `@新文案替补 ${instruction}\n预期结果：500 字以内成稿`
    const projected = projector.projectTeamMessage(
      makeTeamFact('manager_delegation', {
        id: 'tmsg_del_1',
        body,
        sourceId: 'member_work_turn:mwt_77',
        authorMemberId: 'tmm_mgr',
        authorKindSnapshot: 'manager',
        authorNameSnapshot: '项目管家',
        mentionIds: ['tmm_sub'],
        replyToId: 'tmsg_ceo'
      }),
      makeContext()
    )
    expect(projected.author.kind).toBe('manager')
    expect(projected.mentionIds).toEqual(['tmm_sub'])
    expect(projected.replyToId).toBe('tmsg_ceo')
    expect(projected.blocks.some((b) => b.kind === 'status')).toBe(false)
    const group = projected.blocks.find((b) => b.kind === 'activity_group')
    expect(group?.kind).toBe('activity_group')
    if (group?.kind === 'activity_group') {
      expect(group.items[0]!.summary).toEqual({
        id: 'chat.delegation.summary',
        values: { target: '新文案替补' }
      })
      expect(group.items[0]!.detail).toContain(instruction)
      expect(group.items[0]!.source).toEqual({ kind: 'member_turn', id: 'mwt_77' })
    }
  })

  it('delegation_failed 使用宿主结构化失败摘要投影 failure_notice，作者为系统且 replyToId 不变', () => {
    const id = 'tmsg_fail_1'
    const failure = {
      runtime: 'cli_codex',
      kind: 'model_unavailable' as const,
      message: 'model gpt-nonexistent is not supported',
      code: 'model_not_found',
      retryable: false
    }
    const projected = projector.projectTeamMessage(
      makeTeamFact('delegation_failed', {
        id,
        body: '「文案写手」的委派未完成（failed）：model gpt-nonexistent is not supported',
        replyToId: 'tmsg_del_1'
      }),
      makeContext({ teamFailureByMessageId: { [id]: failure } })
    )
    expect(projected.author).toEqual({ kind: 'system', displayName: '系统' })
    expect(projected.replyToId).toBe('tmsg_del_1')
    expect(projected.blocks.some((b) => b.kind === 'failure_notice')).toBe(true)
    const fn = projected.blocks.find((b) => b.kind === 'failure_notice')
    if (fn?.kind === 'failure_notice') {
      expect(fn.failure.failureKind).toBe('model_unavailable')
    }
  })

  it('其它系统事实保持安静 status，不升级为成员发言；未知 body 不为空时也不产空消息', () => {
    const projected = projector.projectTeamMessage(
      makeTeamFact('task_progress', { body: '进度快照更新', authorMemberId: null, authorKindSnapshot: null }),
      makeContext()
    )
    expect(projected.author.kind).toBe('system')
    expect(projected.blocks[0]?.kind).toBe('status')
  })
})
