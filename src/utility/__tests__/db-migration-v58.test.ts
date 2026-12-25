import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v58 成员暂停动作幂等', () => {
  it('从 schema 57 升级两次：旧暂停行保留，并补上 action_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v58-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v58 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const sent = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v58-keep', operationKind: 'message', text: '升级前的群消息', mode: 'discuss' }
    })
    const now = new Date().toISOString()
    seed.db.prepare(`
      INSERT INTO member_execution_pauses (
        id, project_id, member_id, target_kind, status, created_at, updated_at
      ) VALUES ('mep-v57', ?, 'member-x', 'inquiry', 'paused', ?, ?)
    `).run(projectId, now, now)
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP INDEX IF EXISTS idx_member_execution_pauses_action;
      ALTER TABLE member_execution_pauses DROP COLUMN action_id;
      DELETE FROM schema_migrations WHERE version >= 58;
    `)
    raw.close()

    expect(SCHEMA_VERSION).toBe(59)
    const backupPath = `${dbPath}.before-member-execution-pause-action-v58.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 59 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 58').get()).toEqual({
          name: 'member_execution_pause_action_v58'
        })
        const kept = store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(sent.messageId) as { body: string }
        expect(kept.body).toBe('升级前的群消息')
        const columns = (store.db.prepare('PRAGMA table_info(member_execution_pauses)').all() as Array<{ name: string }>).map(
          (column) => column.name
        )
        expect(columns).toContain('action_id')
        expect(store.db.prepare('SELECT status, action_id FROM member_execution_pauses WHERE id = ?').get('mep-v57')).toEqual({
          status: 'paused',
          action_id: null
        })
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
    }
  })
})
