import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import { LegacyPrivateChatArchive } from './LegacyPrivateChatArchive'
import {
  hostErrorText,
  selectLegacyPrivateChatArchive
} from './legacy-private-chat-archive'

function bot(partial: Partial<BotMessage> & Pick<BotMessage, 'id' | 'text'>): BotMessage {
  return {
    projectId: 'p1',
    role: 'bot',
    kind: 'text',
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: null,
    conversationKey: null,
    ...partial
  }
}

describe('旧私聊只读归档', () => {
  it('只保留 conversationKey 为空的行，项目聊天行排除', () => {
    const rows = selectLegacyPrivateChatArchive([
      bot({ id: 'legacy-1', text: '旧私聊标记', conversationKey: null }),
      bot({ id: 'group-1', text: '项目聊天', conversationKey: 'group:p1' })
    ])
    expect(rows.map((row) => row.id)).toEqual(['legacy-1'])
  })

  it('打开后面板只读：无发送框，内容与关闭按钮可见', () => {
    const html = renderToStaticMarkup(
      createElement(LegacyPrivateChatArchive, {
        projectId: 'p1',
        open: true,
        onClose: () => undefined,
        listMessages: async () => [bot({ id: 'legacy-1', text: '旧私聊标记' })]
      })
    )
    expect(html).toContain('旧私聊归档')
    expect(html).toContain('只读')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('聊天消息输入')
    expect(html).toContain('关闭旧私聊归档')
  })

  it('关闭时不渲染面板', () => {
    const html = renderToStaticMarkup(
      createElement(LegacyPrivateChatArchive, {
        projectId: 'p1',
        open: false,
        onClose: () => undefined
      })
    )
    expect(html).toBe('')
  })

  it('宿主错误去掉 IPC 前缀', () => {
    expect(
      hostErrorText(
        new Error("Error invoking remote method 'ade:bot:messages:list': Error: 项目不存在"),
        '失败'
      )
    ).toBe('项目不存在')
  })
})
