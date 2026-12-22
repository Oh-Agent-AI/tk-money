import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskTimelineItemView } from '@shared/team-contracts'
import { TimelineRow } from './TaskDiscussionPanel'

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
