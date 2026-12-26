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

describe('数据库迁移 v57 成员执行暂停', () => {
  it('从 schema 56 升级两次：旧消息保留，暂停表可写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v57-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v57 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const sent = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v57-keep', operationKind: 'message', text: '升级前的群消息', mode: 'discuss' }
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS member_execution_pauses;
      DELETE FROM schema_migrations WHERE version >= 57;
    `)
    raw.close()

    expect(SCHEMA_VERSION).toBe(60)
    const backupPath = `${dbPath}.before-member-execution-pauses-v57.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 60 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 57').get()).toEqual({
          name: 'member_execution_pauses_v57'
        })
        const kept = store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(sent.messageId) as { body: string }
        expect(kept.body).toBe('升级前的群消息')
        store.db.prepare(`
          INSERT INTO member_execution_pauses (
            id, project_id, member_id, target_kind, status, created_at, updated_at
          ) VALUES ('mep-upgrade', ?, 'member-x', 'inquiry', 'paused', ?, ?)
        `).run(projectId, new Date().toISOString(), new Date().toISOString())
        expect(store.db.prepare('SELECT status FROM member_execution_pauses WHERE id = ?').get('mep-upgrade')).toEqual({
          status: 'paused'
        })
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
      if (pass === 0) {
        const reset = new DatabaseSync(dbPath)
        reset.exec(`DELETE FROM member_execution_pauses WHERE id = 'mep-upgrade'`)
        reset.close()
      }
    }
  })
})
