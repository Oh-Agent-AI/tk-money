import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import { TaskCommentFooterHint, TaskDiscussionPanel } from './TaskDiscussionPanel'
import { MessageRow } from '../chat/MessageRow'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('TaskDiscussionPanel 时间线（统一 MessageRow）', () => {
  it('使用本地紧凑时间与完整 ISO 时间属性，不直接截断 UTC 文本', () => {
    vi.stubEnv('TZ', 'Asia/Shanghai')
    const timestamp = '2026-12-22T05:27:24.127Z'
    const message: ChatMessage = {
      id: 'team:message-1:r1',
      projectId: 'project-1',
      conversationId: 'task:project-1:task-1',
      seq: 1,
      orderKey: `${timestamp}|seq:000000000001`,
      revision: 1,
      author: { kind: 'agent', memberId: 'm-a', displayName: '研发', canInspectProfile: false },
      createdAt: timestamp,
      replyToId: null,
      quotedRef: null,
      mentionIds: [],
      taskId: 'task-1',
      runId: null,
      blocks: [{ kind: 'text', text: '讨论时间', format: 'markdown' }],
      source: { kind: 'team_message', id: 'message-1' }
    }
    const html = renderToStaticMarkup(createElement(MessageRow, { message, compact: true }))
    expect(html).toContain('13:27')
    expect(html).toContain(timestamp)
    expect(html).toContain('讨论时间')
  })
})

describe('TaskDiscussionPanel 挂载初始渲染', () => {
  it('使用共享 Transcript 与唯一 ConversationComposer 静态渲染，无平行输入框或用户气泡', () => {
    const html = renderToStaticMarkup(
      createElement(TaskDiscussionPanel, {
        task: { id: 'task-1', projectId: 'project-1' } as Task
      })
    )
    expect(html).toContain('data-testid="d5d-discussion"')
    expect(html).toContain('讨论与动态')
    expect(html).toContain('aria-label="聊天消息输入"')
    expect(html.split('<textarea').length - 1).toBe(1)
    expect(html).not.toContain('bg-user-bubble')
    expect(html).toContain('同步到项目聊天')
    expect(html).not.toContain('同步到项目群')
  })
})

describe('V1.5 任务卡评论可达性 §2.6：留言框脚注按同步开关区分', () => {
  it('E5 勾选同步与没勾同步各显示对应的那句话；面板默认（勾选）渲染勾选文案', () => {
    const checked = renderToStaticMarkup(createElement(TaskCommentFooterHint, { syncToProject: true }))
    expect(checked).toContain('管家会看到这条留言并处理；同步后也会出现在项目聊天里。')
    expect(checked).not.toContain('不会出现在项目聊天里')

    const unchecked = renderToStaticMarkup(createElement(TaskCommentFooterHint, { syncToProject: false }))
    expect(unchecked).toContain('管家会看到这条留言并处理，不会出现在项目聊天里。')
    expect(unchecked).not.toContain('；同步后也会出现在项目聊天里')

    // 面板脚注由控制器状态驱动：控制器默认勾选同步，挂载初始渲染显示勾选文案
    const html = renderToStaticMarkup(
      createElement(TaskDiscussionPanel, {
        task: { id: 'task-1', projectId: 'project-1' } as Task
      })
    )
    expect(html).toContain('管家会看到这条留言并处理；同步后也会出现在项目聊天里。')
    expect(html).not.toContain('留言保存为讨论')
  })
})
