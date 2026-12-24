import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/chat/contracts'
import type { LiveTurnState } from '@renderer/store/live-turn'
import { MessageRow } from './MessageRow'
import { Transcript } from './Transcript'
import { SystemNoticeLine } from './SystemNoticeLine'
import { ThoughtDisclosure, deriveThoughtSummary } from './ThoughtDisclosure'
import { LiveTurnBlock } from './LiveTurnBlock'

function agentMessage(blocks: ChatMessage['blocks']): ChatMessage {
  return {
    id: 'm1',
    projectId: 'p1',
    conversationId: 'group:p1',
    seq: 1,
    orderKey: '2026-12-24T00:00:00.000Z|seq:000000000001',
    revision: 1,
    author: { kind: 'agent', memberId: 'a1', displayName: '研究员P', canInspectProfile: true },
    createdAt: '2026-12-24T00:00:00.000Z',
    replyToId: null,
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks,
    source: { kind: 'agent_session', id: 's1' }
  }
}

function liveTurn(overrides: Partial<LiveTurnState> = {}): LiveTurnState {
  return {
    sessionId: 's1',
    projectId: 'p1',
    phase: 'interpret',
    stage: 'writing',
    startedAt: Date.now(),
    promptStartedAt: Date.now(),
    thought: '',
    text: '',
    tools: [],
    repair: false,
    ...overrides
  }
}

describe('聊天视觉层级：正文无框、状态是安静文字、卡片才带边框', () => {
  it('系统/状态行不带边框与底色框，不再与卡片混淆', () => {
    const html = renderToStaticMarkup(
      createElement(SystemNoticeLine, { text: '任务动态：计划已确认', label: '任务动态' })
    )
    expect(html).toContain('data-testid="system-notice-line"')
    expect(html).not.toContain('rounded-lg border')
    expect(html).not.toContain('bg-hover')
  })

  it('思考块收起时只占一行：显示摘要且不渲染正文', () => {
    const html = renderToStaticMarkup(
      createElement(ThoughtDisclosure, { text: '第一行推理\n第二行推理' })
    )
    expect(html).toContain('data-testid="thought-disclosure"')
    expect(html).toContain('data-open="false"')
    expect(html).toContain('第一行推理')
    expect(html).not.toContain('第二行推理')
    expect(html).not.toContain('<details')
  })

  it('流式思考块摘要跟随最新一行，标题提示正在生成', () => {
    const html = renderToStaticMarkup(
      createElement(ThoughtDisclosure, { text: '先看数据\n再定结论', streaming: true })
    )
    expect(html).toContain('思考中')
    expect(html).toContain('再定结论')
    expect(html).toContain('data-streaming="true"')
  })

  it('摘要只在换行边界切换并截断超长行', () => {
    expect(deriveThoughtSummary('a\nb\n\nc', true)).toBe('c')
    expect(deriveThoughtSummary('a\nb', false)).toBe('a')
    expect(deriveThoughtSummary('   \n  ', false)).toBe('')
    const long = 'x'.repeat(200)
    expect(deriveThoughtSummary(long, false)).toHaveLength(72)
    expect(deriveThoughtSummary(long, false).endsWith('…')).toBe(true)
  })

  it('消息行把头像、名字、思考与正文绑在同一条左边界上', () => {
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: agentMessage([
          { kind: 'thought', text: '先查数据\n再下结论', collapsedByDefault: true },
          { kind: 'text', text: '今日消耗已复盘', format: 'markdown' }
        ])
      })
    )
    expect(html).toContain('data-testid="message-author-row"')
    expect(html).toContain('data-testid="thought-disclosure"')
    expect(html).toContain('今日消耗已复盘')
    // 头像在左侧头像列，名字行不再自带第二个头像
    expect(html).toContain('size-6')
    expect(html).not.toContain('bg-user-bubble')
  })

  it('连续消息保留空头像列，正文左边界不跳动', () => {
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: agentMessage([{ kind: 'text', text: '第二条', format: 'plain' }]),
        continuedSender: true
      })
    )
    expect(html).not.toContain('data-testid="message-author-row"')
    expect(html).toContain('w-6 shrink-0')
  })

  it('分组以思考开头时，署名顺延到组内第一条正文，整组不再没有 Agent 名字', () => {
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        projectId: 'p1',
        messages: [
          agentMessage([{ kind: 'thought', text: '先查数据', collapsedByDefault: true }]),
          { ...agentMessage([{ kind: 'text', text: '今日消耗已复盘', format: 'markdown' }]), id: 'm2', seq: 2 }
        ]
      })
    )
    expect(html).toContain('data-testid="message-author-row"')
    expect(html).toContain('研究员P')
    // 组内第一条只有思考，占头像列但不署名
    expect(html.split('data-testid="message-author-row"').length - 1).toBe(1)
  })

  it('实时回合块就是一条正在写的消息：署名 + 思考摘要 + 无边框正文', () => {
    const html = renderToStaticMarkup(
      createElement(LiveTurnBlock, {
        turn: liveTurn({ thought: '先想\n再写', text: '正在生成的回复' }),
        authorName: '经营管家'
      })
    )
    expect(html).toContain('data-testid="live-turn"')
    expect(html).toContain('经营管家')
    expect(html).toContain('data-testid="live-turn-thought"')
    expect(html).toContain('data-testid="live-turn-text"')
    expect(html).toContain('正在生成的回复')
    expect(html).not.toContain('rounded-lg border border-border bg-surface')
  })
})
