import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { SCHEMA_VERSION } from '../db/schema'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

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

  it('persists surface on create, defaults to panel and leaves it untouched on update', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const bot = store.createAgentSession({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'bot'
      })
      expect(bot.surface).toBe('bot')
      // 没传按 panel
      const panel = store.createAgentSession({
        projectId,
        agentRole: 'research',
        runtimeId: 'cli_dsh'
      })
      expect(panel.surface).toBe('panel')

      // 更新语句不动 surface 这一列
      const updated = store.updateAgentSession(bot.id, { status: 'closed' })
      expect(updated.status).toBe('closed')
      expect(updated.surface).toBe('bot')

      expect(store.listAgentSessions(projectId).map((session) => session.surface).sort()).toEqual([
        'bot',
        'panel'
      ])
    } finally {
      store.close()
    }
  })

  it('upgrades a v10 database to v11 and reads legacy sessions as panel', () => {
    expect(SCHEMA_VERSION).toBe(60)
    const dbPath = join(makeTempDir('agent-session-store-'), 'ade.db')

    const first = new AdeStore(dbPath)
    let sessionId = ''
    try {
      const projectId = setupProject(first)
      const session = first.createAgentSession({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'bot'
      })
      sessionId = session.id
      first.appendAgentSessionEvent(sessionId, 'text', { text: '升级前' })
      // 把库降回 v10：去掉 surface 列和 v11 迁移记录，模拟旧版应用留下的库
      first.db.exec('DROP INDEX IF EXISTS ux_agent_sessions_active_owner')
      first.db.exec('DROP INDEX IF EXISTS idx_agent_sessions_owner')
      first.db.exec('ALTER TABLE agent_sessions DROP COLUMN surface')
      first.db.prepare('DELETE FROM schema_migrations WHERE version = 11').run()
    } finally {
      first.close()
    }

    const reopened = new AdeStore(dbPath)
    try {
      // v11 迁移补上了 surface 列，旧记录统一按 panel 读
      const session = reopened.getAgentSession(sessionId)!
      expect(session.surface).toBe('panel')
      expect(session.agentRole).toBe('coordinator')
      expect(session.status).toBe('active')

      // 事件数据没丢
      expect(reopened.listAgentSessionEvents(sessionId).map((event) => event.payload)).toEqual([
        { text: '升级前' }
      ])

      // 迁移记录补上了
      const applied = reopened.db
        .prepare('SELECT version FROM schema_migrations WHERE version = 11')
        .all()
      expect(applied).toHaveLength(1)

      // 新建记录可以显式写 surface
      const fresh = reopened.createAgentSession({
        projectId: session.projectId,
        agentRole: 'research',
        runtimeId: 'cli_dsh',
        surface: 'bot'
      })
      expect(fresh.surface).toBe('bot')
    } finally {
      reopened.close()
    }
  })
})
