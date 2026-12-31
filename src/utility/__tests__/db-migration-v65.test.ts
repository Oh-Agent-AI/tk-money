import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v65 member_collab_aie_match_v65', () => {
  it('从 schema 64 升级两次：备份停在 v64、旧项目保留、新表新列可用、重复打开幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v65-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')

    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v65 升级项目', category: '解压玩具' }).id
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS member_questions;
      DROP TABLE IF EXISTS member_notes;
      ALTER TABLE member_work_turns DROP COLUMN progress_note;
      ALTER TABLE member_work_turns DROP COLUMN progress_stage;
      ALTER TABLE member_work_turns DROP COLUMN progress_updated_at;
      ALTER TABLE member_work_turns DROP COLUMN completion_outcome;
      ALTER TABLE member_work_turns DROP COLUMN pending_json;
      ALTER TABLE member_work_turns DROP COLUMN files_modified_json;
      ALTER TABLE member_work_turns DROP COLUMN question_checkpoint_json;
      ALTER TABLE manager_events DROP COLUMN priority;
      ALTER TABLE agent_runs DROP COLUMN launch_requested_json;
      ALTER TABLE agent_runs DROP COLUMN launch_effective_json;
      DELETE FROM schema_migrations WHERE version >= 65;
      PRAGMA foreign_keys = ON;
    `)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 64 })
    raw.close()

    expect(SCHEMA_VERSION).toBe(68)
    const backupPath = `${dbPath}.before-member-collab-aie-match-v65.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 68 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 65').get()).toEqual({
          version: 65,
          name: 'member_collab_aie_match_v65'
        })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(store.getProject(projectId)?.name).toBe('v65 升级项目')

        const questionTables = (
          store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('member_questions', 'member_notes')`).all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(questionTables.sort()).toEqual(['member_notes', 'member_questions'])

        const turnColumns = (
          store.db.prepare('PRAGMA table_info(member_work_turns)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(turnColumns).toEqual(expect.arrayContaining([
          'progress_note',
          'completion_outcome',
          'pending_json',
          'question_checkpoint_json'
        ]))
        const eventColumns = (
          store.db.prepare('PRAGMA table_info(manager_events)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(eventColumns).toContain('priority')
        const runColumns = (
          store.db.prepare('PRAGMA table_info(agent_runs)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(runColumns).toEqual(expect.arrayContaining(['launch_requested_json', 'launch_effective_json']))
      } finally {
        store.close()
      }

      if (pass === 0) {
        expect(existsSync(backupPath)).toBe(true)
        const backup = new DatabaseSync(backupPath, { readOnly: true })
        try {
          expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 64 })
        } finally {
          backup.close()
        }
      }
    }
  })
})
