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

describe('数据库迁移 v56 成员工作回合', () => {
  it('从 schema 55 升级两次：旧消息保留，新表可写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v56-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v56 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const sent = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v56-keep', operationKind: 'message', text: '升级前的群消息', mode: 'discuss' }
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS member_work_turns;
      DELETE FROM schema_migrations WHERE version >= 56;
    `)
    raw.close()

    expect(SCHEMA_VERSION).toBe(59)
    const backupPath = `${dbPath}.before-member-work-turns-v56.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 59 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 56').get()).toEqual({
          name: 'member_work_turns_v56'
        })
        const kept = store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(sent.messageId) as { body: string }
        expect(kept.body).toBe('升级前的群消息')
        store.db.prepare(`
          INSERT INTO member_work_turns (
            id, project_id, member_id, kind, title, instruction_text, prompt_digest, status,
            confirmation_status, created_at, updated_at
          ) VALUES ('mwt-upgrade', ?, 'member-x', 'inquiry', '问询', '只回答', 'digest', 'queued', 'pending_manager', ?, ?)
        `).run(projectId, new Date().toISOString(), new Date().toISOString())
        expect(store.db.prepare('SELECT status FROM member_work_turns WHERE id = ?').get('mwt-upgrade')).toEqual({
          status: 'queued'
        })
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
      if (pass === 0) {
        const reset = new DatabaseSync(dbPath)
        reset.exec(`DELETE FROM member_work_turns WHERE id = 'mwt-upgrade'`)
        reset.close()
      }
    }
  })
})
