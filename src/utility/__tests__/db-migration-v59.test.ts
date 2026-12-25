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

describe('数据库迁移 v59 成员工作简报列', () => {
  it('从 schema 58 升级两次：新列存在、旧行 brief_json 为 NULL、其它数据保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v59-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v59 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const sent = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v59-keep', operationKind: 'message', text: '升级前的群消息', mode: 'discuss' }
    })
    const now = new Date().toISOString()
    // 一条已收口的旧回合：迁移后 brief_json 必须保持 NULL（不回填）
    seed.db.prepare(`
      INSERT INTO member_work_turns (
        id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text,
        prompt_digest, status, result_summary, artifact_refs_json, blocker_text, confirmation_status,
        session_id, run_id, created_at, updated_at, finished_at
      ) VALUES ('mwt-v58-closed', ?, 'member-x', 'task', NULL, 'act-v59-seed', '升级前的回合', '指令',
        'digest', 'succeeded', '旧回合的结果', '[]', NULL, 'manager_confirmed', NULL, NULL, ?, ?, ?)
    `).run(projectId, now, now, now)
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      ALTER TABLE member_work_turns DROP COLUMN brief_json;
      DELETE FROM schema_migrations WHERE version >= 59;
    `)
    raw.close()

    expect(SCHEMA_VERSION).toBe(59)
    const backupPath = `${dbPath}.before-member-work-brief-v59.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 59 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 59').get()).toEqual({
          name: 'member_work_brief_v59'
        })
        const kept = store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(sent.messageId) as { body: string }
        expect(kept.body).toBe('升级前的群消息')
        const columns = (store.db.prepare('PRAGMA table_info(member_work_turns)').all() as Array<{ name: string }>).map(
          (column) => column.name
        )
        expect(columns).toContain('brief_json')
        // 旧回合：其它列不变，简报列保持 NULL
        expect(store.db.prepare('SELECT id, status, result_summary, brief_json FROM member_work_turns WHERE id = ?').get('mwt-v58-closed')).toEqual({
          id: 'mwt-v58-closed',
          status: 'succeeded',
          result_summary: '旧回合的结果',
          brief_json: null
        })
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
    }
  })
})
