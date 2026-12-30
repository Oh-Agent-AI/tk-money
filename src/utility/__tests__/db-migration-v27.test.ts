import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { recoverManagerEvents } from '../bot/manager-events'
import { listManagerActionsByTurns } from '../db/manager-state'
import {
  claimManagerEvents,
  completeManagerEvents,
  enqueueManagerEvent,
  getManagerEvent,
  listManagerEventAttempts,
  MANAGER_EVENT_BACKOFF_MS
} from '../db/manager-events'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v27-migration-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
}

function migrationRows(db: DatabaseSync): Array<{ version: number; name: string }> {
  return (db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as Array<Record<string, unknown>>)
    .map((row) => ({ version: Number(row.version), name: String(row.name) }))
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name ASC")
    .all(table) as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
    .filter((name) => name.startsWith('idx_'))
}

/** v26 的事件收件箱：没有租约、尝试次数、退避与人工阻塞状态。 */
const V26_EVENT_COLUMNS = [
  'event_id', 'project_id', 'type', 'ref', 'occurred_at', 'state_version', 'payload_json',
  'status', 'turn_id', 'received_at', 'processed_at'
]

/**
 * 把当前库里的事件收件箱还原成 v26 结构，并让 schema_migrations 停在 26，模拟真实 v26 数据库。
 */
function downgradeEventsToV26(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    expect(tableColumns(db, 'manager_events')).toContain('lease_version')
    db.exec(`
      DROP TABLE IF EXISTS manager_event_attempts;
      ALTER TABLE manager_events RENAME TO manager_events_v27_new;
      CREATE TABLE manager_events (
        event_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        ref TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        state_version INTEGER NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'processing', 'processed')),
        turn_id TEXT,
        received_at TEXT NOT NULL,
        processed_at TEXT
      );
      INSERT INTO manager_events (
        event_id, project_id, type, ref, occurred_at, state_version, payload_json,
        status, turn_id, received_at, processed_at
      )
      SELECT event_id, project_id, type, ref, occurred_at, state_version, payload_json,
             status, turn_id, received_at, processed_at
        FROM manager_events_v27_new;
      DROP TABLE manager_events_v27_new;
      CREATE INDEX idx_manager_events_pending ON manager_events(project_id, status, occurred_at);
      CREATE INDEX idx_manager_events_processed ON manager_events(project_id, processed_at);
      ALTER TABLE manager_action_ledger DROP COLUMN turn_id;
      DELETE FROM schema_migrations WHERE version > 26;
    `)
  } finally {
    db.close()
  }
}

/** 建一个带历史事件的 v26 库：一条待处理、一条已处理、一条旧版本卡在 processing。 */
function makeV26Database(dbPath: string): { projectId: string } {
  const store = new AdeStore(dbPath)
  let projectId = ''
  try {
    const project = store.createProject({ name: 'v26 历史项目', category: 'SaaS' })
    projectId = project.id
    const at = '2026-12-01T08:00:00.000Z'
    enqueueManagerEvent(store, projectId, { eventId: 'legacy-pending', type: 'task_failed', ref: 'task-1', occurredAt: at, stateVersion: 1 }, { note: '待处理' }, at)
    enqueueManagerEvent(store, projectId, { eventId: 'legacy-processed', type: 'metric_updated', ref: 'metric-1', occurredAt: at, stateVersion: 2 }, undefined, at)
    enqueueManagerEvent(store, projectId, { eventId: 'legacy-stuck', type: 'task_review_ready', ref: 'task-2', occurredAt: at, stateVersion: 3 }, undefined, at)

    const [done] = claimManagerEvents(store, projectId, ['legacy-processed'], 'turn-done', { at })
    completeManagerEvents(store, projectId, [done!], '2026-12-01T08:01:00.000Z')
    // 旧版本的应用在这里退出：事件停在 processing，没有任何租约信息
    claimManagerEvents(store, projectId, ['legacy-stuck'], 'turn-crashed', { at })
    expect(getManagerEvent(store, 'legacy-stuck')?.status).toBe('processing')

    // 旧账本行没有回合信息
    store.db
      .prepare(
        `INSERT INTO manager_action_ledger (
           project_id, action_id, action_kind, target_ref, envelope_json, receipt_json,
           recovery_attempts, added_tasks, created_at, turn_id
         ) VALUES (?, 'legacy-action', 'review_delivery', 'task-9', '{}', '{"actionId":"legacy-action","status":"applied"}', 0, 0, ?, 'turn-legacy')`
      )
      .run(projectId, at)
  } finally {
    store.close()
  }
  downgradeEventsToV26(dbPath)
  return { projectId }
}

describe('数据库迁移 v27：事件租约、有界重试与备份', () => {
  it('真实 v26 事件收件箱升级到 v27：先生成备份，旧事件原样保留，新列取默认值，索引与外键正确且重跑幂等', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV26Database(dbPath)

    const rawV26 = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(rawV26, 'manager_events')).toEqual(V26_EVENT_COLUMNS)
      expect(tableColumns(rawV26, 'manager_action_ledger')).not.toContain('turn_id')
      expect(tableColumns(rawV26, 'manager_event_attempts')).toEqual([])
      expect(migrationRows(rawV26).at(-1)).toEqual({ version: 26, name: 'manager_runtime_state_v26' })
    } finally {
      rawV26.close()
    }
    expect(existsSync(dbPath + '.before-manager-events-v27.sqlite')).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      expect(migrationRows(upgraded).filter((row) => row.version >= 26)).toContainEqual({
        version: 27,
        name: 'manager_event_recovery_v27'
      })
      expect(migrationRows(upgraded)).toHaveLength(SCHEMA_VERSION)
      expect(tableColumns(upgraded, 'manager_events')).toEqual([
        ...V26_EVENT_COLUMNS,
        'attempt_count', 'lease_version', 'lease_expires_at', 'next_attempt_at', 'last_error',
        'priority'
      ])
      expect(tableColumns(upgraded, 'manager_action_ledger')).toContain('turn_id')
      // 每次领取一行的处理记录表：旧库没有历史，从升级后开始记
      expect(tableColumns(upgraded, 'manager_event_attempts')).toEqual([
        'event_id', 'turn_id', 'attempt_count', 'lease_version', 'started_at', 'ended_at', 'outcome', 'error'
      ])
      expect(upgraded.prepare('SELECT COUNT(*) AS n FROM manager_event_attempts').get()).toMatchObject({ n: 0 })
      const attemptForeignKeys = upgraded.prepare('PRAGMA foreign_key_list(manager_event_attempts)').all() as Array<Record<string, unknown>>
      expect(attemptForeignKeys.map((row) => [String(row.table), String(row.on_delete)])).toEqual([['manager_events', 'CASCADE']])
      expect(indexNames(upgraded, 'manager_events')).toEqual([
        'idx_manager_events_pending', 'idx_manager_events_processed', 'idx_manager_events_recovery'
      ])
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      const foreignKeys = upgraded.prepare('PRAGMA foreign_key_list(manager_events)').all() as Array<Record<string, unknown>>
      expect(foreignKeys.map((row) => String(row.table))).toEqual(['projects'])

      const rows = upgraded
        .prepare('SELECT * FROM manager_events ORDER BY event_id ASC')
        .all() as Array<Record<string, unknown>>
      expect(rows.map((row) => [String(row.event_id), String(row.status), row.turn_id, row.processed_at, String(row.payload_json)])).toEqual([
        ['legacy-pending', 'pending', null, null, '{"note":"待处理"}'],
        ['legacy-processed', 'processed', 'turn-done', '2026-12-01T08:01:00.000Z', '{}'],
        ['legacy-stuck', 'processing', 'turn-crashed', null, '{}']
      ])
      for (const row of rows) {
        expect([row.attempt_count, row.lease_version, row.lease_expires_at, row.next_attempt_at, row.last_error, row.priority])
          .toEqual([0, 0, null, null, null, 'normal'])
      }
      // 新状态合法，未知状态仍被拒绝
      expect(() => upgraded.exec("UPDATE manager_events SET status = 'needs_manual' WHERE event_id = 'legacy-pending'"))
        .not.toThrow()
      expect(() => upgraded.exec("UPDATE manager_events SET status = 'bogus' WHERE event_id = 'legacy-pending'"))
        .toThrow(/CHECK/)
      upgraded.prepare("UPDATE manager_events SET status = 'pending' WHERE event_id = 'legacy-pending'").run()

      const ledger = upgraded
        .prepare('SELECT action_id, turn_id FROM manager_action_ledger')
        .all() as Array<Record<string, unknown>>
      expect(ledger).toEqual([{ action_id: 'legacy-action', turn_id: null }])

      // 再次迁移是幂等的
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    const backupPath = dbPath + '.before-manager-events-v27.sqlite'
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'manager_events')).toEqual(V26_EVENT_COLUMNS)
      expect(tableColumns(backup, 'manager_action_ledger')).not.toContain('turn_id')
      expect(backup.prepare('SELECT COUNT(*) AS n FROM manager_events').get()).toMatchObject({ n: 3 })
      expect(backup.prepare('SELECT status FROM manager_events WHERE event_id = ?').get('legacy-stuck'))
        .toMatchObject({ status: 'processing' })
      expect(migrationRows(backup).some((row) => row.version === 27)).toBe(false)
    } finally {
      backup.close()
    }

    // 升级后的库照常工作：第一次启动的检查把旧版本卡住的事件按过期租约恢复，并留下审计
    const store = new AdeStore(dbPath)
    try {
      expect(getManagerEvent(store, 'legacy-stuck')).toMatchObject({
        status: 'processing',
        attemptCount: 0,
        leaseExpiresAt: null,
        turnId: 'turn-crashed'
      })
      const recoveredAt = Date.now()
      const recovered = recoverManagerEvents(store)
      expect(recovered.map((item) => [item.event.eventId, item.outcome, item.crashedTurnId])).toEqual([
        ['legacy-stuck', 'rescheduled', 'turn-crashed']
      ])
      const stuck = getManagerEvent(store, 'legacy-stuck')!
      expect(stuck).toMatchObject({
        status: 'pending',
        attemptCount: 0,
        turnId: 'turn-crashed',
        lastError: expect.stringContaining('过期租约')
      })
      expect(stuck.nextAttemptAt).toBe(recovered[0]!.nextAttemptAt)
      // 旧库的行没有尝试次数：按第 1 档退避（1 分钟）排定
      const backoff = Date.parse(stuck.nextAttemptAt!) - recoveredAt
      expect(backoff).toBeGreaterThanOrEqual(MANAGER_EVENT_BACKOFF_MS[0])
      expect(backoff).toBeLessThan(MANAGER_EVENT_BACKOFF_MS[0] + 60_000)
      expect(store.listAuditLogs(projectId).some((entry) => entry.action === 'manager.event_recovered')).toBe(true)
      // 旧版本处理这条事件的回合补进了处理记录；更早已处理完的事件没有历史
      expect(listManagerEventAttempts(store, 'legacy-stuck').map((attempt) => [attempt.turnId, attempt.outcome, attempt.error])).toEqual([
        ['turn-crashed', 'rescheduled', expect.stringContaining('过期租约')]
      ])
      expect(listManagerEventAttempts(store, 'legacy-processed')).toEqual([])
      expect(listManagerActionsByTurns(store, projectId, ['turn-legacy'])).toEqual([])
    } finally {
      store.close()
    }

    // 删掉 v27 迁移记录后重跑同一迁移：不重建表，行上的尝试次数与退避时间原样保留
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 27').run()
      raw.prepare("UPDATE manager_events SET attempt_count = 2, next_attempt_at = '2026-12-01T09:00:00.000Z' WHERE event_id = ?").run('legacy-stuck')
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      const rows = reopened.db
        .prepare('SELECT event_id, status, attempt_count, next_attempt_at FROM manager_events ORDER BY event_id ASC')
        .all() as Array<Record<string, unknown>>
      expect(rows).toEqual([
        { event_id: 'legacy-pending', status: 'pending', attempt_count: 0, next_attempt_at: null },
        { event_id: 'legacy-processed', status: 'processed', attempt_count: 0, next_attempt_at: null },
        { event_id: 'legacy-stuck', status: 'pending', attempt_count: 2, next_attempt_at: '2026-12-01T09:00:00.000Z' }
      ])
      expect(migrationRows(reopened.db)).toHaveLength(SCHEMA_VERSION)
      expect(indexNames(reopened.db, 'manager_events')).toHaveLength(3)
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v27 迁移失败时给出明确错误并回滚，升级前备份仍可打开、修复后可继续升级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV26Database(dbPath)

    const raw = new DatabaseSync(dbPath)
    let rowsBefore: unknown
    try {
      // 在迁移最后一步（写迁移记录）注入失败：前面重建表、拷贝数据、加列的改动都必须回滚
      raw.exec(`
        CREATE TRIGGER fail_v27_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 27
        BEGIN SELECT RAISE(FAIL, 'injected v27 failure'); END;
      `)
      rowsBefore = raw.prepare('SELECT * FROM manager_events ORDER BY event_id ASC').all()
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/manager_event_recovery_v27.*已回滚.*injected v27 failure/s)
    expect(existsSync(dbPath + '.before-manager-events-v27.sqlite')).toBe(true)

    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'manager_events')).toEqual(V26_EVENT_COLUMNS)
      expect(tableColumns(afterFailure, 'manager_action_ledger')).not.toContain('turn_id')
      expect(tableColumns(afterFailure, 'manager_event_attempts')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 27)).toBe(false)
      expect(afterFailure.prepare('SELECT * FROM manager_events ORDER BY event_id ASC').all()).toEqual(rowsBefore)
      // 重建到一半的表没有留在库里
      expect(afterFailure.prepare("SELECT name FROM sqlite_master WHERE name = 'manager_events_v27'").get()).toBeUndefined()
      afterFailure.exec('DROP TRIGGER fail_v27_record;')
    } finally {
      afterFailure.close()
    }

    const backup = new DatabaseSync(dbPath + '.before-manager-events-v27.sqlite')
    try {
      expect(tableColumns(backup, 'manager_events')).toEqual(V26_EVENT_COLUMNS)
      expect(backup.prepare('SELECT COUNT(*) AS n FROM manager_events').get()).toMatchObject({ n: 3 })
    } finally {
      backup.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 27)).toBe(true)
      expect(tableColumns(repaired.db, 'manager_event_attempts')).toContain('turn_id')
      expect(repaired.db.prepare('SELECT COUNT(*) AS n FROM manager_events').get()).toMatchObject({ n: 3 })
      expect(repaired.getProject(projectId)?.name).toBe('v26 历史项目')
    } finally {
      repaired.close()
    }
  })
})
