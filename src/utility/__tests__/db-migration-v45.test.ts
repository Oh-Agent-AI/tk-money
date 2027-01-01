import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function v44Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v45-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  try {
    projectId = store.createProject({ name: 'v45 保留项目', category: 'SaaS' }).id
    store.createTask({ projectId, title: '旧普通任务', agentRole: 'coordinator' })
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('DROP TABLE task_review_instances;')
    raw.exec('ALTER TABLE tasks DROP COLUMN review_target_json;')
    raw.exec('DELETE FROM schema_migrations WHERE version >= 45;')
  } finally {
    raw.close()
  }
  return { dbPath, projectId, backupPath: `${dbPath}.before-task-quality-reviews-v45.sqlite` }
}

describe('数据库迁移 v45 task_quality_reviews_v45', () => {
  it('V44 旧库升级前备份、字段和索引完整、普通任务无质检定义，重复打开幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const { dbPath, projectId, backupPath } = v44Database()
    expect(existsSync(backupPath)).toBe(false)
    const upgraded = openDatabase(dbPath)
    try {
      expect(existsSync(backupPath)).toBe(true)
      expect((upgraded.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(72)
      const taskColumns = (upgraded.prepare('PRAGMA table_info(tasks)').all() as Array<Record<string, unknown>>).map((row) => String(row.name))
      expect(taskColumns).toContain('review_target_json')
      const reviewColumns = (upgraded.prepare('PRAGMA table_info(task_review_instances)').all() as Array<Record<string, unknown>>).map((row) => String(row.name))
      expect(reviewColumns).toEqual(expect.arrayContaining([
        'review_task_id', 'target_task_id', 'target_run_id', 'target_revision', 'candidate_ref',
        'candidate_artifact_id', 'candidate_version_no', 'artifacts_json', 'artifacts_sha256', 'reviewer_run_id'
      ]))
      const indexes = (upgraded.prepare('PRAGMA index_list(task_review_instances)').all() as Array<Record<string, unknown>>).map((row) => String(row.name))
      expect(indexes).toEqual(expect.arrayContaining(['idx_task_review_active', 'idx_task_review_target', 'idx_task_review_project']))
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    const store = new AdeStore(dbPath)
    try {
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.listTasks(projectId)[0]!.reviewTarget).toBeNull()
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM task_review_instances').get()).toMatchObject({ n: 0 })
    } finally {
      store.close()
    }
  }, 60_000)
})
