import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/contracts'
import type { TaskTimelineItemView } from '@shared/team-contracts'
import { TaskDiscussionPanel, TimelineRow } from './TaskDiscussionPanel'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('TaskDiscussionPanel 时间线', () => {
  it('将 ISO UTC 时间转换为本地时间，不直接截断 UTC 文本', () => {
    vi.stubEnv('TZ', 'Asia/Shanghai')
    const timestamp = '2026-12-22T05:27:24.127Z'
    const item: TaskTimelineItemView = {
      sourceKey: 'team:message-1:r1',
      kind: 'comment',
      timestamp,
      authorLabel: '用户',
      authorMemberId: null,
      body: '讨论时间',
      taskId: 'task-1',
      messageId: 'message-1',
      replyToId: null,
      originSurface: 'task',
      sourceKind: 'message',
      sourceId: null,
      artifactRefs: []
    }

    const html = renderToStaticMarkup(createElement(TimelineRow, { item }))
    expect(html).toContain(new Date(timestamp).toLocaleString())
    expect(html).not.toContain('2026-12-22 05:27:24')
  })
})

describe('TaskDiscussionPanel 挂载初始渲染', () => {
  it('使用 controller 初始状态静态渲染讨论区，不依赖 window.ade 同步返回', () => {
    const html = renderToStaticMarkup(
      createElement(TaskDiscussionPanel, {
        task: { id: 'task-1', projectId: 'project-1' } as Task
      })
    )
    expect(html).toContain('data-testid="d5d-discussion"')
    expect(html).toContain('讨论与动态')
    expect(html).toContain('aria-label="任务评论输入"')
  })
})
