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

describe('数据库迁移 v66 controlled_publish_v66', () => {
  it('从 schema 65 升级两次：备份停在 v65、旧发布记录保留、新表可用、重复打开幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v66-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')

    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v66 升级项目', category: '社区' }).id
    const account = seed.createAccountTrack({
      projectId, name: 'X 号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
    })
    const task = seed.createTask({
      projectId, title: '旧发布', taskType: 'publish', agentRole: 'channel_x', accountTrackId: account.id
    })
    seed.db.prepare(
      `INSERT INTO publish_records (
        id, project_id, task_id, account_track_id, artifact_id, platform, platform_content_id,
        published_url, source, registered_by, published_at, created_at
      ) VALUES ('pub_old', ?, ?, ?, NULL, 'x', '111', 'https://x.com/a/status/111', 'manual_registration', 'user', ?, ?)`
    ).run(projectId, task.id, account.id, new Date().toISOString(), new Date().toISOString())
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS external_effect_operations;
      DROP TABLE IF EXISTS publish_targets;
      DROP INDEX IF EXISTS idx_publish_connector_site_external;
      DROP TABLE feishu_channel_receipts;
      DELETE FROM schema_migrations WHERE version >= 66;
      PRAGMA foreign_keys = ON;
    `)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 65 })
    raw.close()

    expect(SCHEMA_VERSION).toBe(70)
    const backupPath = `${dbPath}.before-controlled-publish-v66.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 70 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 66').get()).toEqual({
          version: 66,
          name: 'controlled_publish_v66'
        })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(store.getProject(projectId)?.name).toBe('v66 升级项目')
        expect(store.listPublishRecords(projectId)[0]).toMatchObject({
          id: 'pub_old',
          platformContentId: '111',
          source: 'manual_registration'
        })
        const tables = (
          store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('publish_targets', 'external_effect_operations')`).all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(tables.sort()).toEqual(['external_effect_operations', 'publish_targets'])
        const columns = (
          store.db.prepare('PRAGMA table_info(publish_records)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(columns).toEqual(expect.arrayContaining(['connector_id', 'site_namespace', 'post_id', 'operation_key']))
      } finally {
        store.close()
      }

      if (pass === 0) {
        expect(existsSync(backupPath)).toBe(true)
        const backup = new DatabaseSync(backupPath, { readOnly: true })
        try {
          expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 65 })
        } finally {
          backup.close()
        }
      }
    }
  })
})
