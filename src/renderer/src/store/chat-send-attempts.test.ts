import { describe, expect, it } from 'vitest'
import { ChatSendAttemptRegistry } from './chat-send-attempts'

describe('ChatSendAttemptRegistry', () => {
  it('reuses an unchanged failed attempt and rotates after editing', () => {
    const registry = new ChatSendAttemptRegistry()
    const first = registry.resolve('bot:p1', 'first', 'bot')
    expect(registry.resolve('bot:p1', 'first', 'bot')).toEqual(first)
    expect(registry.resolve('bot:p1', 'edited', 'bot').clientRequestId).not.toBe(first.clientRequestId)
  })

  it('isolates targets and rotates after completion', () => {
    const registry = new ChatSendAttemptRegistry()
    const a = registry.resolve('direct:p1:a', 'same', 'agent')
    const b = registry.resolve('direct:p1:b', 'same', 'agent')
    expect(b.clientRequestId).not.toBe(a.clientRequestId)
    registry.complete('direct:p1:a', a.clientRequestId)
    expect(registry.resolve('direct:p1:a', 'same', 'agent').clientRequestId).not.toBe(a.clientRequestId)
    expect(registry.resolve('direct:p1:b', 'same', 'agent')).toEqual(b)
  })
})
