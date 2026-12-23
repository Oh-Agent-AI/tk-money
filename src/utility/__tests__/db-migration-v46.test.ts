import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function v45Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v46-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  try {
    store.createProject({ name: 'v46 保留项目', category: 'SaaS' })
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('ALTER TABLE task_review_instances DROP COLUMN report_sha256;')
    raw.exec('ALTER TABLE task_review_instances DROP COLUMN evidence_json;')
    raw.exec('DELETE FROM schema_migrations WHERE version >= 46;')
  } finally {
    raw.close()
  }
  return { dbPath, backupPath: `${dbPath}.before-task-quality-report-evidence-v46.sqlite` }
}

describe('数据库迁移 v46 task_quality_report_evidence_v46', () => {
  it('V45 旧库升级前备份、新增冻结字段、旧数据保留、重复打开幂等', () => {
    expect(SCHEMA_VERSION).toBe(53)
    const { dbPath, backupPath } = v45Database()
    expect(existsSync(backupPath)).toBe(false)
    const upgraded = openDatabase(dbPath)
    try {
      expect(existsSync(backupPath)).toBe(true)
      expect((upgraded.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(53)
      const columns = (upgraded.prepare('PRAGMA table_info(task_review_instances)').all() as Array<Record<string, unknown>>).map((row) => String(row.name))
      expect(columns).toEqual(expect.arrayContaining(['report_sha256', 'evidence_json']))
      expect((upgraded.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n).toBe(1)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(reopened.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toMatchObject({ version: 53 })
    } finally {
      reopened.close()
    }
  })
})
