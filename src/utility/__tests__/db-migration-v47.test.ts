import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function v46Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v47-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  try {
    store.createProject({ name: 'v47 保留项目', category: 'SaaS' })
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec('DROP TABLE IF EXISTS task_handoffs;')
    raw.exec('DROP TABLE IF EXISTS team_changes;')
    raw.exec('DROP TABLE IF EXISTS team_messages;')
    raw.exec('DROP TABLE IF EXISTS team_project_settings;')
    raw.exec('DROP TABLE IF EXISTS team_members;')
    raw.exec('DROP TABLE IF EXISTS team_memory_digests; DROP TABLE IF EXISTS team_contexts; DROP TABLE IF EXISTS team_continuity_records; DROP TABLE IF EXISTS team_context_consumptions; DELETE FROM schema_migrations WHERE version >= 47;')
    raw.exec('PRAGMA foreign_keys = ON;')
  } finally {
    raw.close()
  }
  return { dbPath, backupPath: `${dbPath}.before-team-discussion-and-handoff-v47.sqlite` }
}

describe('数据库迁移 v47 team_discussion_and_handoff_v47', () => {
  it('V46 旧库升级前备份、创建共享成员消息与交接表、旧数据保留、重复打开幂等', () => {
    expect(SCHEMA_VERSION).toBe(71)
    const { dbPath, backupPath } = v46Database()
    expect(existsSync(backupPath)).toBe(false)
    const upgraded = openDatabase(dbPath)
    try {
      expect(existsSync(backupPath)).toBe(true)
      expect((upgraded.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(71)
      const tables = (upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
      expect(tables).toEqual(expect.arrayContaining([
        'team_members', 'team_project_settings', 'team_messages', 'team_changes', 'task_handoffs'
      ]))
      const indexes = (upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name)
      expect(indexes).toEqual(expect.arrayContaining([
        'idx_team_members_single_principal',
        'idx_team_messages_idempotency',
        'idx_team_messages_source',
        'idx_team_changes_project_seq',
        'idx_task_handoffs_task'
      ]))
      expect((upgraded.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n).toBe(1)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(reopened.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toMatchObject({ version: 70 })
    } finally {
      reopened.close()
    }
  }, 60_000)
})
