/** 数据库迁移 v36 scheduler_hooks_v36：v35 升级、备份、结构/索引、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { enqueueManagerEvent, getManagerEvent } from '../db/manager-events'
import { createSchedule } from '../db/scheduler'
import { createLifecycleHookSource } from '../db/lifecycle-hooks'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v36-migration-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare('PRAGMA table_info(' + table + ')').all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name)
  )
}

function migrationRows(db: DatabaseSync): Array<{ version: number; name: string }> {
  return (
    db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as Array<
      Record<string, unknown>
    >
  ).map((row) => ({ version: Number(row.version), name: String(row.name) }))
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name LIKE 'idx_%' ORDER BY name ASC")
    .all(table) as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
}

const NEW_COLUMNS: Record<string, string[]> = {
  scheduler_schedules: [
    'id', 'project_id', 'order_id', 'name', 'purpose', 'trigger_json', 'timezone', 'rule_version',
    'executor', 'required_scopes_json', 'cost_limit_usd', 'enabled', 'missed_policy', 'next_run_at',
    'last_scheduled_slot', 'last_receipt_json', 'depends_on_schedule_ids_json', 'created_at',
    'updated_at', 'disabled_at', 'precheck_command', 'precheck_timeout_ms', 'missed_run_grace_minutes'
  ],
  scheduler_checks: [
    'check_key', 'project_id', 'order_id', 'order_version', 'purpose', 'window_start', 'window_end',
    'rule_version', 'schedule_id', 'required_scopes_json', 'status', 'missed_count', 'sources_json',
    'queued_event_id', 'last_gate_code', 'last_gate_reason', 'lease_owner', 'lease_version',
    'lease_expires_at', 'created_at', 'updated_at', 'consumed_at'
  ],
  scheduler_occurrences: [
    'id', 'schedule_id', 'slot_key', 'scheduled_for', 'check_key', 'missed', 'created_at', 'skip_status'
  ],
  scheduler_external_receipts: [
    'id', 'project_id', 'schedule_id', 'occurrence_id', 'check_key', 'external_action_key',
    'status', 'amount_usd', 'receipt_json', 'recorded_at'
  ],
  lifecycle_hook_sources: [
    'id', 'project_id', 'label', 'secret', 'enabled', 'created_at', 'updated_at', 'disabled_at'
  ],
  lifecycle_hook_deliveries: [
    'id', 'source_id', 'project_id', 'replay_id', 'received_at', 'decision', 'code', 'reason',
    'payload_hash', 'payload_json', 'check_key'
  ]
}

const NEW_INDEXES: Record<string, string[]> = {
  scheduler_schedules: [
    'idx_scheduler_schedules_due', 'idx_scheduler_schedules_order', 'idx_scheduler_schedules_project'
  ],
  scheduler_checks: [
    'idx_scheduler_checks_event', 'idx_scheduler_checks_lease', 'idx_scheduler_checks_project'
  ],
  scheduler_occurrences: ['idx_scheduler_occurrences_check', 'idx_scheduler_occurrences_schedule'],
  scheduler_external_receipts: [
    'idx_scheduler_external_receipts_check', 'idx_scheduler_external_receipts_schedule'
  ],
  lifecycle_hook_sources: ['idx_lifecycle_hook_sources_project'],
  lifecycle_hook_deliveries: [
    'idx_lifecycle_hook_deliveries_check', 'idx_lifecycle_hook_deliveries_project'
  ]
}

const NEW_TABLES = Object.keys(NEW_COLUMNS)

function downgradeToV35(dbPath: string): void {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec(`
      DROP TABLE IF EXISTS lifecycle_hook_deliveries;
      DROP TABLE IF EXISTS lifecycle_hook_sources;
      DROP TABLE IF EXISTS scheduler_external_receipts;
      DROP TABLE IF EXISTS scheduler_occurrences;
      DROP TABLE IF EXISTS scheduler_checks;
      DROP TABLE IF EXISTS scheduler_schedules;
      DELETE FROM schema_migrations WHERE version >= 36;
    `)
    raw.exec('PRAGMA foreign_keys = ON;')
    expect(migrationRows(raw).at(-1)).toEqual({ version: 35, name: 'worker_collaboration_v35' })
  } finally {
    raw.close()
  }
}

function seedV36ThenDowngrade(): { dbPath: string; projectId: string; taskId: string } {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  let taskId = ''
  try {
    projectId = store.createProject({ name: 'v36 历史项目', category: 'SaaS' }).id
    taskId = store.createTask({ projectId, title: 'v35 就存在的任务', agentRole: 'coordinator' }).id
    enqueueManagerEvent(store, projectId, {
      eventId: 'v35-existing-event',
      type: 'task_failed',
      ref: taskId,
      occurredAt: '2026-03-01T00:00:00.000Z',
      stateVersion: 1
    }, { note: 'v35 事件保留' }, '2026-03-01T00:00:00.000Z')
  } finally {
    store.close()
  }
  downgradeToV35(dbPath)
  return { dbPath, projectId, taskId }
}

describe('数据库迁移 v36：持久化调度与生命周期 Hooks', () => {
  it('v35 升级到 v36：备份、新表/索引/外键正确，既有 manager_events 与项目任务保留；重跑幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const { dbPath, projectId, taskId } = seedV36ThenDowngrade()
    const backupPath = dbPath + '.before-scheduler-hooks-v36.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 72, name: 'workflow_review_snapshot_v72' })
      for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
        expect(tableColumns(upgraded, table)).toEqual(columns)
        expect(indexNames(upgraded, table)).toEqual(NEW_INDEXES[table])
      }
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT name FROM projects WHERE id = ?').get(projectId)).toMatchObject({ name: 'v36 历史项目' })
      expect(upgraded.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId)).toMatchObject({ title: 'v35 就存在的任务' })
      expect(upgraded.prepare("SELECT status, payload_json FROM manager_events WHERE event_id = 'v35-existing-event'").get())
        .toMatchObject({ status: 'pending', payload_json: JSON.stringify({ note: 'v35 事件保留' }) })
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    // 升级后的新表确实能按仓库 API 写入（列名/约束与代码一致）。
    const writable = new AdeStore(dbPath)
    try {
      const schedule = createSchedule(writable, {
        projectId, name: '迁移后调度', purpose: 'verification',
        trigger: { kind: 'daily', localTime: '09:00' }, timezone: 'UTC',
        now: '2026-03-01T00:00:00.000Z'
      })
      expect(schedule.nextRunAt).toBe('2026-03-01T09:00:00.000Z')
    } finally {
      writable.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      for (const table of NEW_TABLES) expect(tableColumns(backup, table)).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 35, name: 'worker_collaboration_v35' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM manager_events WHERE event_id = ?').get('v35-existing-event')).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    // 删除 v36 迁移记录后重跑：CREATE ... IF NOT EXISTS 幂等，表里的数据不影响。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 36').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 36)).toHaveLength(1)
      expect(tableColumns(reopened.db, 'scheduler_schedules')).toEqual(NEW_COLUMNS.scheduler_schedules)
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v36 迁移失败时明确报错并回滚：新表不残留，修复后可继续升级', () => {
    const { dbPath, projectId, taskId } = seedV36ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v36_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 36
        BEGIN SELECT RAISE(FAIL, 'injected v36 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/scheduler_hooks_v36.*已回滚.*injected v36 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      for (const table of NEW_TABLES) expect(tableColumns(afterFailure, table)).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 36)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 35, name: 'worker_collaboration_v35' })
      afterFailure.exec('DROP TRIGGER fail_v36_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 36)).toBe(true)
      expect(tableColumns(repaired.db, 'scheduler_schedules')).toEqual(NEW_COLUMNS.scheduler_schedules)
      expect(repaired.getProject(projectId)?.name).toBe('v36 历史项目')
      expect(repaired.getTask(taskId)?.title).toBe('v35 就存在的任务')
      expect(getManagerEvent(repaired, 'v35-existing-event')?.status).toBe('pending')
      const hook = createLifecycleHookSource(repaired, { projectId, label: '迁移后可写' })
      expect(hook.secret.length).toBeGreaterThanOrEqual(16)
    } finally {
      repaired.close()
    }
  })
})
