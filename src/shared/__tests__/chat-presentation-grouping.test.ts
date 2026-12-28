import { describe, expect, it } from 'vitest'
import type { BotMessage } from '../contracts'
import { assertNever, type ChatBlock, type ChatMessage, type MessageAuthor } from '../chat/contracts'
import {
  blockMeta,
  canDiscussMessageInDirect,
  canReplyToMessage,
  getBlockPresentation,
  messageBreaksSenderGroup,
  shouldShowAuthorHeader
} from '../chat/presentation'
import {
  buildTranscriptDisplayRows,
  continuedSenderIds,
  dateSeparatorIds,
  formatMessageTime,
  toGroupableMessage,
  type GroupableMessage
} from '../chat/grouping'
import { messagePreviewText } from '../chat/preview'
import type { WorkBrief } from '../work-brief'

const agentAuthor: MessageAuthor = {
  kind: 'agent',
  memberId: 'm-a',
  displayName: '分析员甲',
  canInspectProfile: true
}

function allBlocks(): ChatBlock[] {
  return [
    { kind: 'text', text: '正文', format: 'plain' },
    { kind: 'thought', text: '推理', collapsedByDefault: true },
    { kind: 'plan', sourceMessageId: 'b-plan' },
    { kind: 'approval', sourceMessageId: 'b-appr' },
    { kind: 'work_order', sourceMessageId: 'b-wo' },
    {
      kind: 'runtime_permission',
      sessionId: 's1',
      requestId: 'r1',
      title: '写文件',
      summary: null,
      state: 'pending'
    },
    { kind: 'progress', sourceMessageId: 'b-prog' },
    { kind: 'report', sourceMessageId: 'b-rep' },
    { kind: 'retrospective', sourceMessageId: 'b-retro' },
    { kind: 'summary', sourceMessageId: 'b-sum' },
    { kind: 'artifact_refs', refs: [] },
    { kind: 'handoff', handoffId: 'h1' },
    { kind: 'tool_activity', sourceKind: 'agent_session', sourceId: 'e1', toolId: 't1', label: '读取', status: 'ok' },
    { kind: 'timeline_event', eventKind: 'change', sourceKey: 'audit:1', summary: '改图' },
    {
      kind: 'quoted_message',
      quote: { messageId: 'q1', authorized: false, authorLabel: null, excerpt: null, taskId: null }
    },
    { kind: 'status', text: '已在新会话中继续' },
    { kind: 'work_brief', brief: workBriefSample() },
    {
      kind: 'activity_group',
      title: { id: 'chat.activity.groupTitle' },
      items: [],
      collapsedByDefault: true
    },
    {
      kind: 'failure_notice',
      failure: {
        failureKind: 'model_unavailable',
        title: { id: 'chat.failure.model_unavailable.title' },
        summary: { id: 'chat.failure.model_unavailable.summary' },
        nextAction: { id: 'chat.failure.model_unavailable.nextAction' },
        detail: null
      },
      diagnosticCollapsedByDefault: true
    }
  ]
}

function workBriefSample(): WorkBrief {
  return {
    schemaVersion: 1,
    turnId: 'mwt-sample',
    taskId: 'task-sample',
    projectId: 'proj-sample',
    memberId: 'mem-sample',
    outcome: 'succeeded',
    facts: {
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      runIds: [],
      stopReason: null,
      artifacts: [],
      outputSummary: null,
      costUsd: null,
      modelCalls: null,
      toolActions: null,
      hostNote: null
    },
    selfReport: null,
    selfReportStatus: 'missing',
    managerNote: null,
    createdAt: '2026-12-23T08:05:00.000Z'
  }
}

function gm(
  id: string,
  memberId: string | null,
  createdAt: string,
  overrides: Partial<GroupableMessage> = {},
  kind: MessageAuthor['kind'] = 'agent'
): GroupableMessage {
  const author: MessageAuthor =
    kind === 'system'
      ? { kind: 'system', displayName: '系统' }
      : { kind, memberId, displayName: memberId ?? '未知', canInspectProfile: memberId !== null }
  return { id, author, createdAt, breaksSenderGroup: false, ...overrides }
}

describe('chat presentation 纯函数', () => {
  it('blockMeta 穷尽覆盖全部 ChatBlock 判别分支，呈现由 author.kind + block.kind 决定', () => {
    const blocks = allBlocks()
    expect(Object.keys(blockMeta).sort()).toEqual(blocks.map((b) => b.kind).sort())

    expect(getBlockPresentation({ kind: 'user', memberId: 'u1', displayName: 'CEO', canInspectProfile: true }, blocks[0]!)).toBe('user_bubble')
    expect(getBlockPresentation(agentAuthor, blocks[0]!)).toBe('document_flow')
    expect(getBlockPresentation({ kind: 'system', displayName: '系统' }, blocks[0]!)).toBe('compact_status')
    expect(getBlockPresentation(agentAuthor, blocks[2]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[3]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[4]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[5]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[6]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[7]!)).toBe('document_flow')
    expect(getBlockPresentation(agentAuthor, blocks[8]!)).toBe('document_flow')
    expect(getBlockPresentation(agentAuthor, blocks[9]!)).toBe('summary_divider')
    expect(getBlockPresentation(agentAuthor, blocks[10]!)).toBe('artifact_row')
    expect(getBlockPresentation(agentAuthor, blocks[11]!)).toBe('structured_card')
    expect(getBlockPresentation(agentAuthor, blocks[1]!)).toBe('tool_disclosure')
    expect(getBlockPresentation(agentAuthor, blocks[12]!)).toBe('tool_disclosure')
    expect(getBlockPresentation(agentAuthor, blocks[13]!)).toBe('compact_status')
    expect(getBlockPresentation(agentAuthor, blocks[14]!)).toBe('artifact_row')
    expect(getBlockPresentation(agentAuthor, blocks[15]!)).toBe('compact_status')
    expect(getBlockPresentation(agentAuthor, blocks[16]!)).toBe('structured_card')
  })

  it('计划/审批/运行时权限/摘要/交接/系统时间线打断连续署名；气泡与回复能力统一声明', () => {
    const blocks = allBlocks()
    for (const index of [2, 3, 4, 5, 9, 11, 13, 15, 16]) {
      expect(messageBreaksSenderGroup({ blocks: [blocks[index]!] })).toBe(true)
    }
    expect(messageBreaksSenderGroup({ blocks: [blocks[0]!] })).toBe(false)
    expect(canReplyToMessage({ blocks: [blocks[0]!] })).toBe(true)
    expect(canReplyToMessage({ blocks: [blocks[4]!] })).toBe(true)
    expect(canReplyToMessage({ blocks: [blocks[5]!] })).toBe(false)
    expect(canDiscussMessageInDirect({ blocks: [blocks[1]!] })).toBe(false)
    expect(shouldShowAuthorHeader(agentAuthor, blocks[0]!, true)).toBe(false)
    expect(shouldShowAuthorHeader(agentAuthor, blocks[0]!, false)).toBe(true)
    expect(shouldShowAuthorHeader({ kind: 'system', displayName: '系统' }, blocks[0]!, false)).toBe(false)
  })

  it('assertNever 对未知分支抛错', () => {
    expect(() => assertNever({ kind: 'unexpected' } as never)).toThrow('Unhandled chat contract variant')
  })
})

describe('chat grouping 连续署名与日期/未读分隔', () => {
  it('仅相邻同 kind、非 system 且 memberId 相同非空时省略署名', () => {
    const messages = [
      gm('1', 'm-a', '2026-12-22T09:00:00Z'),
      gm('2', 'm-a', '2026-12-22T09:01:00Z'),
      gm('3', 'm-b', '2026-12-22T09:02:00Z'),
      gm('4', 'm-a', '2026-12-22T09:03:00Z'),
      gm('5', null, '2026-12-22T09:04:00Z'),
      gm('6', null, '2026-12-22T09:05:00Z')
    ]
    expect([...continuedSenderIds(messages, new Set(), null)]).toEqual(['2'])
  })

  it('中断卡片、日期分隔、未读线和跨天都打断连续署名', () => {
    const base = [
      gm('1', 'm-a', '2026-12-22T09:00:00Z'),
      gm('2', 'm-a', '2026-12-22T09:01:00Z', { breaksSenderGroup: true }),
      gm('3', 'm-a', '2026-12-22T09:02:00Z'),
      gm('4', 'm-a', '2026-12-22T09:03:00Z')
    ]
    expect([...continuedSenderIds(base, new Set(), null)]).toEqual(['4'])
    expect(continuedSenderIds(base, new Set(), null).has('3')).toBe(false)
    expect(continuedSenderIds(base, new Set(['3']), null).has('3')).toBe(false)
    expect(continuedSenderIds(base, new Set(), '3').has('4')).toBe(false)
    expect(continuedSenderIds(base, new Set(), '4').has('4')).toBe(false)

    const crossDay = [
      gm('d1', 'm-a', '2026-12-22T23:59:00'),
      gm('d2', 'm-a', '2026-12-23T00:01:00')
    ]
    expect(continuedSenderIds(crossDay, new Set(), null).size).toBe(0)
  })

  it('buildTranscriptDisplayRows 按天插入日期分隔、HH:mm 与未读线，消息 ID 原样保留', () => {
    const localNoon = new Date(2026, 11, 23, 12, 0, 0)
    const d1 = new Date(2026, 11, 22, 23, 50, 0).toISOString()
    const d2 = new Date(2026, 11, 23, 9, 5, 0).toISOString()
    const d3 = new Date(2026, 11, 23, 9, 10, 0).toISOString()
    const messages = [gm('1', 'm-a', d1), gm('2', 'm-a', d2), gm('3', 'm-a', d3)].map((item) =>
      toGroupableMessage({ ...item, blocks: [{ kind: 'text', text: item.id, format: 'plain' }] })
    )

    expect(formatMessageTime(d2)).toBe('09:05')
    const separators = dateSeparatorIds(messages)
    expect([...separators]).toEqual(['1', '2'])

    const rows = buildTranscriptDisplayRows(messages, {
      unreadDividerId: '3',
      now: localNoon
    })
    const dateLabels = rows.filter((r) => r.kind === 'date').map((r) => (r.kind === 'date' ? r.label : ''))
    expect(dateLabels).toEqual(['昨天', '今天'])
    expect(rows.filter((r) => r.kind === 'unread')).toHaveLength(1)
    const messageRows = rows.filter((r) => r.kind === 'message')
    expect(messageRows.map((r) => (r.kind === 'message' ? r.message.id : ''))).toEqual(['1', '2', '3'])
    expect(messageRows.map((r) => (r.kind === 'message' ? r.continuedSender : true))).toEqual([false, false, false])
    const lastRow = messageRows[2]!
    expect(lastRow.kind === 'message' && lastRow.fullTimestamp).toBe(d3)
  })
})

describe('chat preview 安全摘要', () => {
  function botMessage(id: string, text: string): BotMessage {
    return {
      id,
      projectId: 'p1',
      role: 'bot',
      kind: 'report',
      text,
      plan: null,
      preFlight: [],
      actions: [],
      taskId: null,
      runId: null,
      createdAt: '2026-12-23T00:00:00Z',
      actedAt: null,
      retrospectiveId: null,
      generatedBy: 'Agent · model-x'
    }
  }

  it('跳过 thought，使用 linkedBotMessages 原卡正文并截断', () => {
    const blocks: ChatBlock[] = [
      { kind: 'thought', text: 'PRIVATE_REASONING_SHOULD_NOT_APPEAR', collapsedByDefault: true },
      { kind: 'report', sourceMessageId: 'bm-1' }
    ]
    const preview = messagePreviewText(
      { blocks, quotedRef: null },
      { linkedBotMessages: { 'bm-1': botMessage('bm-1', '第一阶段报告完成') }, maxChars: 30 }
    )
    expect(preview).toBe('第一阶段报告完成')
    expect(preview).not.toContain('PRIVATE_REASONING')
  })

  it('未授权引用只输出固定占位，不泄露 authorLabel/excerpt 或额外挂载的标题路径', () => {
    const maliciousQuote = {
      messageId: 'secret-msg',
      authorized: false,
      authorLabel: null,
      excerpt: null,
      taskId: null,
      title: '机密产物标题',
      path: '/tmp/secret-file.md'
    }
    const blocks: ChatBlock[] = [
      { kind: 'quoted_message', quote: maliciousQuote },
      { kind: 'text', text: '我的追问', format: 'plain' }
    ]
    const msg: Pick<ChatMessage, 'blocks' | 'quotedRef'> = { blocks, quotedRef: maliciousQuote }
    const preview = messagePreviewText(msg)
    expect(preview).toContain('引用内容不可用')
    expect(preview).toContain('我的追问')
    expect(preview).not.toContain('机密产物标题')
    expect(preview).not.toContain('/tmp/secret-file.md')
  })
})
