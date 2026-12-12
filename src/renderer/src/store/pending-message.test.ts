import { describe, expect, it } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import { PENDING_MESSAGE_ID_PREFIX } from './pending-message'
import {
  appendPendingUserMessage,
  createPendingUserMessage,
  isPendingMessage,
  reconcilePendingAfterFetch,
  removePendingUserMessages,
  settlePendingUserMessages
} from './pending-message'

function serverMessage(id: string, overrides: Partial<BotMessage> = {}): BotMessage {
  return {
    id,
    projectId: 'p1',
    role: 'bot',
    kind: 'text',
    text: `回复 ${id}`,
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    createdAt: '2026-12-12T00:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: 'Codex · gpt-5.5',
    ...overrides
  }
}

function userMessage(id: string, text: string): BotMessage {
  return serverMessage(id, { role: 'user', kind: 'text', text, generatedBy: null })
}

describe('createPendingUserMessage', () => {
  it('looks like a real user message so the bubble style matches', () => {
    const pending = createPendingUserMessage('p1', '你好')
    expect(pending.role).toBe('user')
    expect(pending.kind).toBe('text')
    expect(pending.text).toBe('你好')
    expect(pending.projectId).toBe('p1')
    expect(pending.plan).toBeNull()
    expect(pending.actions).toEqual([])
    expect(pending.generatedBy).toBeNull()
  })

  it('is recognizable as pending and sorts after existing messages', () => {
    const pending = createPendingUserMessage('p1', '你好')
    expect(isPendingMessage(pending)).toBe(true)
    expect(pending.id.startsWith(PENDING_MESSAGE_ID_PREFIX)).toBe(true)
    expect(pending.createdAt > '2026-12-12T00:00:59.000Z').toBe(true)
    expect(isPendingMessage(userMessage('m1', '你好'))).toBe(false)
  })
})

describe('appendPendingUserMessage', () => {
  it('appends at the end without reordering existing messages', () => {
    const existing = [userMessage('m1', '第一条'), serverMessage('m2')]
    const pending = createPendingUserMessage('p1', '第二条')
    const next = appendPendingUserMessage(existing, pending)
    expect(next.map((m) => m.id)).toEqual(['m1', 'm2', pending.id])
    expect(existing.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('replaces a leftover pending message instead of stacking two', () => {
    const oldPending = createPendingUserMessage('p1', '旧的')
    const newPending = createPendingUserMessage('p1', '新的')
    const next = appendPendingUserMessage([serverMessage('m1'), oldPending], newPending)
    expect(next.filter(isPendingMessage)).toHaveLength(1)
    expect(next[next.length - 1].text).toBe('新的')
  })
})

describe('removePendingUserMessages', () => {
  it('drops only pending messages and keeps server messages', () => {
    const pending = createPendingUserMessage('p1', '你好')
    const messages = [userMessage('m1', '你好'), pending, serverMessage('m2')]
    const next = removePendingUserMessages(messages)
    expect(next.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('returns an empty list when only a pending message exists', () => {
    const pending = createPendingUserMessage('p1', '你好')
    expect(removePendingUserMessages([pending])).toEqual([])
  })
})

describe('settlePendingUserMessages', () => {
  it('removes the pending bubble and merges server messages in time order', () => {
    const existing = [
      userMessage('m1', '进度如何？'),
      serverMessage('m2', { createdAt: '2026-12-12T00:00:05.000Z' })
    ]
    const pending = createPendingUserMessage('p1', '你好')
    const incoming = [
      userMessage('m3', '你好'),
      serverMessage('m4', { createdAt: '2026-12-12T00:00:20.000Z' })
    ].map((m) => (m.id === 'm3' ? { ...m, createdAt: '2026-12-12T00:00:10.000Z' } : m))
    const next = settlePendingUserMessages([...existing, pending], incoming)
    expect(next.filter(isPendingMessage)).toHaveLength(0)
    expect(next.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('prefers the server copy when ids collide', () => {
    const pending = createPendingUserMessage('p1', '你好')
    const incoming = [userMessage('m1', '你好')]
    const next = settlePendingUserMessages([serverMessage('m1'), pending], incoming)
    expect(next).toHaveLength(1)
    expect(next[0].role).toBe('user')
    expect(next[0].text).toBe('你好')
  })

  it('keeps working like a plain merge when there is no pending message', () => {
    const incoming = [serverMessage('m2', { createdAt: '2026-12-12T00:00:01.000Z' })]
    const next = settlePendingUserMessages([serverMessage('m1')], incoming)
    expect(next.map((m) => m.id)).toEqual(['m1', 'm2'])
  })
})

describe('reconcilePendingAfterFetch', () => {
  it('keeps showing the pending bubble while the server has not persisted it yet', () => {
    const pending = createPendingUserMessage('p1', '你好')
    const next = reconcilePendingAfterFetch([serverMessage('m1')], pending)
    expect(next.filter(isPendingMessage)).toHaveLength(1)
    expect(next[next.length - 1].id).toBe(pending.id)
  })

  it('drops the pending bubble once the server list contains the same user text', () => {
    const pending = createPendingUserMessage('p1', '你好')
    const next = reconcilePendingAfterFetch(
      [userMessage('m2', '你好'), serverMessage('m3')],
      pending
    )
    expect(next.filter(isPendingMessage)).toHaveLength(0)
    expect(next.map((m) => m.id)).toEqual(['m2', 'm3'])
  })

  it('ignores bot messages with the same text', () => {
    const pending = createPendingUserMessage('p1', '好的')
    const next = reconcilePendingAfterFetch([serverMessage('m1', { text: '好的' })], pending)
    expect(next.filter(isPendingMessage)).toHaveLength(1)
  })

  it('returns the server list untouched when nothing is pending', () => {
    const messages = [serverMessage('m1'), userMessage('m2', '你好')]
    expect(reconcilePendingAfterFetch(messages, null)).toBe(messages)
  })
})
