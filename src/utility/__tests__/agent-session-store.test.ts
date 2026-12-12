import { describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'

function setupProject(store: AdeStore): string {
  const project = store.createProject({
    name: '会话测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  return project.id
}

describe('agent session store', () => {
  it('creates, lists and updates a session with its native session id', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const session = store.createAgentSession({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        modelOverride: 'deepseek-account/deepseek-flash',
        effort: 'high'
      })

      expect(session.id.startsWith('sess_')).toBe(true)
      expect(session.status).toBe('active')
      expect(session.nativeSessionId).toBeNull()
      expect(store.listAgentSessions(projectId)).toHaveLength(1)

      const updated = store.updateAgentSession(session.id, {
        nativeSessionId: '8bb201ee-6f65-4ee7-a248-fe4264a672b0',
        status: 'active'
      })
      expect(updated.nativeSessionId).toBe('8bb201ee-6f65-4ee7-a248-fe4264a672b0')
      expect(updated.modelOverride).toBe('deepseek-account/deepseek-flash')
      expect(updated.effort).toBe('high')
      expect(updated.updatedAt >= session.updatedAt).toBe(true)
    } finally {
      store.close()
    }
  })

  it('rejects a session for a project that does not exist', () => {
    const store = new AdeStore(':memory:')
    try {
      expect(() =>
        store.createAgentSession({
          projectId: 'proj_missing',
          agentRole: 'coordinator',
          runtimeId: 'cli_dsh'
        })
      ).toThrow(/Project not found/)
    } finally {
      store.close()
    }
  })

  it('appends events with increasing seq and replays after a cursor', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const session = store.createAgentSession({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh'
      })

      const first = store.appendAgentSessionEvent(session.id, 'text', { text: 'hello' })
      const second = store.appendAgentSessionEvent(session.id, 'tool', {
        id: 'call-1',
        title: 'Read file'
      })
      const third = store.appendAgentSessionEvent(session.id, 'turn-end', {
        stopReason: 'end_turn'
      })

      expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3])
      expect(second.payload).toEqual({ id: 'call-1', title: 'Read file' })

      const all = store.listAgentSessionEvents(session.id)
      expect(all.map((event) => event.type)).toEqual(['text', 'tool', 'turn-end'])

      const afterFirst = store.listAgentSessionEvents(session.id, 1)
      expect(afterFirst.map((event) => event.seq)).toEqual([2, 3])

      expect(store.getAgentSession(session.id)!.lastActiveAt >= session.lastActiveAt).toBe(true)
    } finally {
      store.close()
    }
  })

  it('rejects events for an unknown session', () => {
    const store = new AdeStore(':memory:')
    try {
      expect(() => store.appendAgentSessionEvent('sess_missing', 'text', {})).toThrow(
        /Agent session not found/
      )
    } finally {
      store.close()
    }
  })
})
