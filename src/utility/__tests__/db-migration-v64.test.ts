import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { createSchedule, getSchedule } from '../db/scheduler'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v64 scheduler_precheck_grace_v64', () => {
  it('从 schema 63 升级两次：备份停在 v63、旧调度数据保留、新列默认空、重复打开幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v64-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')

    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v64 升级项目', category: '解压玩具' }).id
    const schedule = createSchedule(seed, {
      projectId,
      name: '升级前调度',
      purpose: 'verification',
      trigger: { kind: 'daily', localTime: '09:00' },
      timezone: 'UTC',
      now: '2026-03-01T00:00:00.000Z'
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      ALTER TABLE scheduler_schedules DROP COLUMN precheck_command;
      ALTER TABLE scheduler_schedules DROP COLUMN precheck_timeout_ms;
      ALTER TABLE scheduler_schedules DROP COLUMN missed_run_grace_minutes;
      ALTER TABLE scheduler_occurrences DROP COLUMN skip_status;
      DELETE FROM schema_migrations WHERE version >= 64;
      PRAGMA foreign_keys = ON;
    `)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 63 })
    raw.close()

    expect(SCHEMA_VERSION).toBe(71)
    const backupPath = `${dbPath}.before-scheduler-precheck-grace-v64.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 70 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 64').get()).toEqual({
          version: 64,
          name: 'scheduler_precheck_grace_v64'
        })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        const restored = getSchedule(store, schedule.id)!
        expect(restored.name).toBe('升级前调度')
        expect(restored.purpose).toBe('verification')
        expect(restored.timezone).toBe('UTC')
        expect(restored.precheck).toBeNull()
        expect(restored.missedRunGraceMinutes).toBeNull()
        expect(store.getProject(projectId)?.name).toBe('v64 升级项目')

        const scheduleColumns = (
          store.db.prepare('PRAGMA table_info(scheduler_schedules)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(scheduleColumns).toEqual(expect.arrayContaining([
          'precheck_command',
          'precheck_timeout_ms',
          'missed_run_grace_minutes'
        ]))
        const occurrenceColumns = (
          store.db.prepare('PRAGMA table_info(scheduler_occurrences)').all() as Array<{ name: string }>
        ).map((column) => column.name)
        expect(occurrenceColumns).toContain('skip_status')

        store.db
          .prepare(
            `INSERT OR IGNORE INTO scheduler_checks (
               check_key, project_id, purpose, window_start, window_end, status, sources_json, created_at, updated_at
             ) VALUES ('chk-skip-v64', ?, 'verification', '2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z',
                       'skipped_precheck', '[]', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`
          )
          .run(projectId)
        expect(
          store.db.prepare('SELECT status FROM scheduler_checks WHERE check_key = ?').get('chk-skip-v64')
        ).toEqual({ status: 'skipped_precheck' })
      } finally {
        store.close()
      }

      if (pass === 0) {
        expect(existsSync(backupPath)).toBe(true)
        const backup = new DatabaseSync(backupPath, { readOnly: true })
        try {
          expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 63 })
        } finally {
          backup.close()
        }
      }
    }
  })
})
