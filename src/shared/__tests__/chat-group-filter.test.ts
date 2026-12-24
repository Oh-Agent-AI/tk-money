import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../chat/contracts'
import { filterProjectGroupMessages, projectGroupFilterEmptyLabel } from '../chat/group-filter'

function message(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, projectId: 'p1', conversationId: 'group:p1', seq: 1, orderKey: id, revision: 1,
    author: { kind: 'agent', memberId: 'agent-1', displayName: 'Agent', canInspectProfile: true },
    createdAt: '2026-12-23T00:00:00.000Z', replyToId: null, quotedRef: null, mentionIds: [],
    taskId: null, runId: null, blocks: [{ kind: 'text', text: '普通讨论', format: 'plain' }],
    source: { kind: 'team_message', id }, ...overrides
  }
}

describe('项目群消息筛选', () => {
  const items = [
    message('normal'),
    message('card', { blocks: [{ kind: 'approval', sourceMessageId: 'bot-1' }] }),
    message('progress', { blocks: [{ kind: 'progress', sourceMessageId: 'bot-progress' }] }),
    message('report', { blocks: [{ kind: 'report', sourceMessageId: 'bot-report' }] }),
    message('update', { blocks: [{ kind: 'status', text: '执行失败，等待处理' }] }),
    message('system', { author: { kind: 'system', displayName: '系统' }, blocks: [{ kind: 'status', text: '进度更新' }] })
  ]

  it('讨论筛选只保留有正文的对话，进展汇报归任务动态、正式卡片只留决策与交付结构', () => {
    expect(filterProjectGroupMessages(items, 'all').map(item => item.id)).toEqual(['normal', 'card', 'progress', 'report', 'update', 'system'])
    expect(filterProjectGroupMessages(items, 'discuss').map(item => item.id)).toEqual(['normal'])
    expect(filterProjectGroupMessages(items, 'cards').map(item => item.id)).toEqual(['card'])
    expect(filterProjectGroupMessages(items, 'updates').map(item => item.id)).toEqual(['progress', 'report', 'update', 'system'])
  })

  it('欢迎语只留在全部消息里，不进入任务动态', () => {
    const welcome = message('twelcome_p1', {
      author: { kind: 'manager', memberId: 'm-mgr', displayName: '项目管家', canInspectProfile: true },
      blocks: [{ kind: 'status', text: '欢迎来到项目工作群。' }]
    })
    expect(filterProjectGroupMessages([welcome, ...items], 'all').map(item => item.id)[0]).toBe('twelcome_p1')
    expect(filterProjectGroupMessages([welcome, ...items], 'updates').map(item => item.id)).toEqual(['progress', 'report', 'update', 'system'])
    expect(projectGroupFilterEmptyLabel('updates')).toBe('当前没有任务动态。')
  })
})
