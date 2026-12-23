import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shared/chat/contracts'
import type { TeamMessageView, TeamReceipt } from '@shared/team-contracts'
import { MessageRow } from '../chat/MessageRow'
import {
  canPublishTaskDiscussionMessage,
  describePublishReceipt,
  loadTaskDiscussionMessageIndex,
  publishTargetMessageId,
  publishTaskDiscussionMessage
} from './task-discussion-publish'

function teamView(partial: Partial<TeamMessageView> & Pick<TeamMessageView, 'id'>): TeamMessageView {
  return {
    projectId: 'p1',
    seq: 1,
    authorMemberId: null,
    authorKind: 'user',
    authorName: '用户',
    originSurface: 'task',
    sourceKind: 'message',
    sourceId: null,
    revision: 1,
    mode: 'discuss',
    visibility: 'task',
    body: '仅任务内',
    replyToId: null,
    mentionIds: [],
    taskId: 'task-1',
    runId: null,
    artifactRefs: [],
    publishedToProjectAt: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    ...partial
  }
}

describe('任务讨论公开到项目聊天', () => {
  it('只允许任务内尚未公开的 source_kind=message 行', () => {
    expect(canPublishTaskDiscussionMessage(teamView({ id: 'm1' }), 'task-1')).toBe(true)
    expect(
      canPublishTaskDiscussionMessage(teamView({ id: 'm2', publishedToProjectAt: '2026-12-23T01:00:00.000Z' }), 'task-1')
    ).toBe(false)
    expect(canPublishTaskDiscussionMessage(teamView({ id: 'm3', sourceKind: 'system' }), 'task-1')).toBe(false)
    expect(canPublishTaskDiscussionMessage(teamView({ id: 'm4', taskId: 'other' }), 'task-1')).toBe(false)
    expect(canPublishTaskDiscussionMessage(null, 'task-1')).toBe(false)
  })

  it('聊天行只取 team_message 源 id', () => {
    const message = {
      id: 'team:m1:r1',
      source: { kind: 'team_message', id: 'm1' }
    } as ChatMessage
    expect(publishTargetMessageId(message)).toBe('m1')
    expect(
      publishTargetMessageId({ ...message, source: { kind: 'task_event', id: 'audit:1' } })
    ).toBeNull()
  })

  it('宿主 blocked 回执把 reasonCode 原文交给界面', () => {
    const blocked: TeamReceipt = {
      messageId: '',
      seq: 0,
      status: 'blocked',
      deliveryIds: [],
      reasonCode: 'PUBLISH_RESTRICTED'
    }
    expect(describePublishReceipt(blocked)).toBe('PUBLISH_RESTRICTED')
    expect(
      describePublishReceipt({ messageId: 'm1', seq: 1, status: 'stored', deliveryIds: [] })
    ).toBeNull()
  })

  it('调用现有 publishReference，失败时保留宿主抛出的文本', async () => {
    const publish = vi.fn(async () => {
      throw new Error("Error invoking remote method 'ade:team:publishReference': Error: TEAM_PUBLISH_INVALID: 系统事件不能作为评论重新公开")
    })
    const result = await publishTaskDiscussionMessage({
      projectId: 'p1',
      taskId: 'task-1',
      messageId: 'm1',
      publish
    })
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        taskId: 'task-1',
        messageId: 'm1',
        operationKind: 'publish'
      })
    )
    expect(result).toEqual({
      ok: false,
      error: 'TEAM_PUBLISH_INVALID: 系统事件不能作为评论重新公开'
    })
  })

  it('分页读取任务消息索引', async () => {
    const list = vi.fn(async (input: { cursor?: string | null }) => {
      if (!input.cursor) {
        return {
          items: [teamView({ id: 'm1' })],
          hasMore: true,
          nextCursor: '50'
        }
      }
      return {
        items: [teamView({ id: 'm2', publishedToProjectAt: '2026-12-23T01:00:00.000Z' })],
        hasMore: false
      }
    })
    const index = await loadTaskDiscussionMessageIndex(list, 'p1', 'task-1')
    expect(Object.keys(index)).toEqual(['m1', 'm2'])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('MessageRow 可挂上公开按钮', () => {
    const message: ChatMessage = {
      id: 'm1',
      projectId: 'p1',
      conversationId: 'task:p1:task-1',
      seq: 1,
      orderKey: '2026-12-23T00:00:00.000Z|seq:1',
      revision: 1,
      author: { kind: 'user', memberId: null, displayName: '用户', canInspectProfile: false },
      createdAt: '2026-12-23T00:00:00.000Z',
      replyToId: null,
      quotedRef: null,
      mentionIds: [],
      taskId: 'task-1',
      runId: null,
      blocks: [{ kind: 'text', text: '仅任务内评论', format: 'markdown' }],
      source: { kind: 'team_message', id: 'm1' }
    }
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message,
        compact: true,
        extraFooter: createElement('button', { 'data-testid': 'task-publish-m1' }, '公开到项目聊天')
      })
    )
    expect(html).toContain('公开到项目聊天')
    expect(html).toContain('data-testid="task-publish-m1"')
  })
})
