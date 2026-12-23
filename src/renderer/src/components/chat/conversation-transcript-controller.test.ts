import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage, ConversationPageResult, ConversationRef } from '@shared/chat/contracts'
import {
  ConversationTranscriptController,
  mergeConversationItems
} from './conversation-transcript-controller'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function item(id: string, orderKey: string, text = id): ChatMessage {
  return {
    id,
    projectId: 'p1',
    conversationId: 'group:p1',
    seq: null,
    orderKey,
    revision: 1,
    author: { kind: 'agent', memberId: 'm1', displayName: '成员', canInspectProfile: false },
    createdAt: '2026-12-23T00:00:00.000Z',
    replyToId: null,
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks: [{ kind: 'text', text, format: 'plain' }],
    source: { kind: 'team_message', id }
  }
}

function page(items: ChatMessage[], nextCursor?: string): ConversationPageResult {
  return {
    items,
    linkedBotMessages: {},
    linkedHandoffs: {},
    hasMore: Boolean(nextCursor),
    ...(nextCursor ? { nextCursor } : {})
  }
}

function groupRef(conversationId: `group:${string}` = 'group:p1'): ConversationRef {
  return { kind: 'project_group', projectId: 'p1', conversationId }
}

describe('ConversationTranscriptController 分页、代际与撤权收敛', () => {
  it('目标快速切换时旧目标迟到响应被丢弃（A→B 只保留 B 内容）', async () => {
    const slowA = deferred<ConversationPageResult>()
    const fastB = deferred<ConversationPageResult>()
    const read = vi.fn(({ conversation }: { conversation: ConversationRef }) =>
      conversation.conversationId === 'group:p1' ? slowA.promise : fastB.promise
    )
    const controller = new ConversationTranscriptController({ read })
    const openA = controller.open({ kind: 'project_group', projectId: 'p1', conversationId: 'group:p1' })
    const openB = controller.open(groupRef('group:p2'))
    fastB.resolve(page([item('b1', '2', 'B 的消息')]))
    await openB
    slowA.resolve(page([item('a1', '1', 'A 的迟到消息')]))
    await openA

    const state = controller.getState()
    expect(state.targetKey).toContain('group:p2')
    expect(state.page.items.map((i) => i.id)).toEqual(['b1'])
    expect(state.loading).toBe(false)
    controller.dispose()
  })

  it('loadMore 使用 nextCursor 合并去重并按 orderKey 排序，保留最新 linkedBotMessages', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        ...page([item('m2', '2'), item('m1', '1')], 'before:1'),
        linkedBotMessages: { b1: { id: 'b1', text: '旧快照' } as never }
      })
      .mockResolvedValueOnce({
        ...page([item('m1', '1', '旧位置正文'), item('m0', '0')], undefined),
        linkedBotMessages: { b1: { id: 'b1', text: '新快照' } as never }
      })
    const controller = new ConversationTranscriptController({ read })
    await controller.open(groupRef())
    expect(controller.getState().page.hasMore).toBe(true)

    await controller.loadMore()
    const state = controller.getState()
    expect(read.mock.calls[1]?.[0].options.cursor).toBe('before:1')
    expect(state.page.items.map((i) => i.id)).toEqual(['m0', 'm1', 'm2'])
    expect(state.page.linkedBotMessages.b1).toMatchObject({ text: '新快照' })
    expect(state.page.hasMore).toBe(false)
    expect(state.loadingMore).toBe(false)
    controller.dispose()
  })

  it('reload 以宿主最新页整体替换，撤权移除的消息正文在本地零残留', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(page([item('secret', '1', '撤权前已显示机密正文'), item('keep', '2')]))
      .mockResolvedValueOnce(page([item('keep', '2')]))
    const controller = new ConversationTranscriptController({ read })
    await controller.open(groupRef())
    expect(JSON.stringify(controller.getState().page)).toContain('撤权前已显示机密正文')

    await controller.reload()
    expect(JSON.stringify(controller.getState().page)).not.toContain('撤权前已显示机密正文')
    expect(controller.getState().page.items.map((i) => i.id)).toEqual(['keep'])
    controller.dispose()
  })

  it('mergeConversationItems 对重复 ID 以新数据为准并稳定排序', () => {
    const merged = mergeConversationItems([item('b', '2'), item('a', '1', 'old')], [item('a', '1', 'new'), item('c', '3')])
    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'c'])
    expect(merged[0].blocks[0]).toMatchObject({ text: 'new' })
  })

  it('复审4：已加载超过 200 条后 reload 跨页拉全且不截断，撤权正文零残留，游标可继续 loadMore', async () => {
    let host: Array<{ n: number; item: ChatMessage }> = Array.from({ length: 540 }, (_, idx) => {
      const n = idx + 1
      return {
        n,
        item: item(`m${n}`, String(n).padStart(5, '0'), `正文-${n}`)
      }
    })
    const order = (it: ChatMessage) => it.orderKey

    const fakeRead = vi.fn(async ({ options }: { options?: { limit?: number; cursor?: string | null } }) => {
      const limit = options?.limit ?? 50
      const sorted = host.slice().sort((a, b) => order(a.item).localeCompare(order(b.item)))
      const cursor = options?.cursor
      if (cursor?.startsWith('before:')) {
        const before = cursor.slice('before:'.length)
        const older = sorted.filter((r) => order(r.item) < before)
        const slice = older.slice(Math.max(0, older.length - limit))
        const hasMore = older.length > slice.length
        return {
          ...page(slice.map((r) => r.item), hasMore ? `before:${slice[0]!.item.orderKey}` : undefined),
          hasMore,
          ...(hasMore ? { nextCursor: `before:${slice[0]!.item.orderKey}` } : {})
        }
      }
      const slice = sorted.slice(Math.max(0, sorted.length - limit))
      const hasMore = sorted.length > slice.length
      return {
        ...page(slice.map((r) => r.item)),
        hasMore,
        ...(hasMore ? { nextCursor: `before:${slice[0]!.item.orderKey}` } : {})
      }
    })

    const controller = new ConversationTranscriptController({ read: fakeRead })
    await controller.open(groupRef(), { limit: 50 })
    while (controller.getState().page.items.length < 400 && controller.getState().page.hasMore) {
      await controller.loadMore()
    }
    expect(controller.getState().page.items.length).toBeGreaterThanOrEqual(400)
    const loadedBeforeReload = controller.getState().page.items.length
    expect(loadedBeforeReload).toBeGreaterThan(200)

    // 撤权 2 条已加载正文，同时新增 10 条底部消息
    host = host.filter((r) => r.n !== 150 && r.n !== 300)
    for (let n = 541; n <= 550; n += 1) {
      host.push({ n, item: item(`m${n}`, String(n).padStart(5, '0'), `正文-${n}`) })
    }
    fakeRead.mockClear()
    const result = await controller.reload()
    expect(result).not.toBeNull()
    expect(fakeRead.mock.calls.length).toBeGreaterThan(1)
    for (const [arg] of fakeRead.mock.calls) {
      expect(arg.options?.limit ?? 0).toBeLessThanOrEqual(200)
    }
    const reloadedItems = controller.getState().page.items
    expect(reloadedItems.length).toBe(host.length)
    expect(reloadedItems.length).toBeGreaterThan(loadedBeforeReload - 2)
    expect(reloadedItems.map((i) => i.id)).not.toContain('m150')
    expect(reloadedItems.map((i) => i.id)).not.toContain('m300')
    expect(JSON.stringify(controller.getState().page)).not.toContain('正文-150')
    expect(JSON.stringify(controller.getState().page)).not.toContain('正文-300')
    expect(controller.getState().page.hasMore).toBe(false)
    controller.dispose()
  })
})
