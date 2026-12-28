import { describe, expect, it } from 'vitest'
import type { ChatMessage } from './contracts'
import { requestProgress } from './request-progress'

function delegation(id: string, status: string, retryOfTurnId: string | null = null): ChatMessage {
  return {
    id, projectId: 'project', conversationId: 'team', audience: 'team',
    seq: null, orderKey: id, revision: 0, author: { kind: 'system', displayName: '系统' },
    createdAt: '2026-01-01T00:00:00Z', replyToId: null, quotedRef: null,
    mentionIds: [], taskId: null, runId: null, blocks: [],
    source: { kind: 'team_message', id },
    presentationAnchor: { kind: 'obligation', id: 'request', role: 'delegation' },
    delegatedWork: { id, status, retryOfTurnId, memberId: id, hasResult: true, taskId: null, finishedAt: null }
  }
}

describe('requestProgress', () => {
  it('joins recorded retries and keeps parallel work on the same request separate', () => {
    const original = delegation('original', 'failed')
    const sibling = delegation('parallel', 'running')
    const retry = delegation('retry', 'succeeded', 'original')
    const { chains } = requestProgress([original, sibling, retry])
    expect(chains.get('original')?.map(step => step.id)).toEqual(['original', 'retry'])
    expect(chains.get('parallel')?.map(step => step.id)).toEqual(['parallel'])
    expect(chains.has('retry')).toBe(false)
  })

  it('keeps attempts with different audiences separate', () => {
    const original = delegation('original', 'failed')
    const retry = { ...delegation('retry', 'succeeded', 'original'), audience: 'private' as const }
    const { chains } = requestProgress([original, retry])
    expect(chains.get('original')).toHaveLength(1)
    expect(chains.get('retry')).toHaveLength(1)
  })
})
