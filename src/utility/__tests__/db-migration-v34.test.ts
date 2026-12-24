/** 数据库迁移 v34 work_order_blockers_v34：v33 升级、备份、结构/约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { createWorkOrderBlocker, getWorkOrderBlocker } from '../db/work-order-blockers'
import {
  confirmOrder,
  createWorkOrderProposal,
  submitWorkOrderProposal
} from '../db/work-orders'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v34-migration-'))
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
  work_order_blockers: [
    'id', 'project_id', 'order_id', 'source_event_id', 'source_task_id', 'kind', 'facts_json',
    'reason', 'criterion_ids_json', 'task_ids_json', 'owner', 'decide_by', 'next_check', 'state',
    'merge_key', 'alternatives_json', 'resolution_ref', 'resolution_kind', 'resolution_note',
    'resolution_json', 'resolved_at', 'resolved_by', 'created_at', 'updated_at'
  ],
  work_order_blocker_events: ['source_event_id', 'blocker_id', 'kind', 'occurred_at', 'payload_json', 'created_at'],
  work_order_recheck_runs: [
    'order_id', 'project_id', 'last_checked_at', 'last_plan_hash', 'last_event_keys_json', 'run_count', 'updated_at'
  ]
}

const NEW_INDEXES: Record<string, string[]> = {
  work_order_blockers: [
    'idx_work_order_blockers_merge',
    'idx_work_order_blockers_next_check',
    'idx_work_order_blockers_order_state',
    'idx_work_order_blockers_source_event'
  ],
  work_order_blocker_events: ['idx_work_order_blocker_events_blocker'],
  work_order_recheck_runs: ['idx_work_order_recheck_runs_project']
}

function migrationContent(): WorkOrderProposalContent {
  return {
    title: 'v34 迁移后的工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '迁移后用真实服务写阻塞并关闭。' },
    intent: { summary: '验证 v34 阻塞链可写可读', expectedOutcome: '一条可关闭的 blocker' },
    constraints: [],
    criteria: [
      {
        id: 'registered',
        statement: '获得 100 名新注册',
        required: true,
        method: '注册后台按账号去重导出',
        scope: '指定渠道 14 天',
        source: '注册后台',
        target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
        window: null,
        verifier: 'growth_analyst'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

function downgradeToV33(dbPath: string): void {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS work_order_recheck_runs;
      DROP TABLE IF EXISTS work_order_blocker_events;
      DROP TABLE IF EXISTS work_order_blockers;
      DELETE FROM schema_migrations WHERE version >= 34;
      PRAGMA foreign_keys = ON;
    `)
    expect(migrationRows(raw).at(-1)).toEqual({ version: 33, name: 'work_order_acceptance_v33' })
    expect(tableColumns(raw, 'work_order_blockers')).toEqual([])
  } finally {
    raw.close()
  }
}

function seedV34ThenDowngrade(): { dbPath: string; projectId: string; orderId: string } {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  let orderId = ''
  try {
    projectId = store.createProject({ name: 'v34 历史项目', category: 'SaaS' }).id
    const created = createWorkOrderProposal(store, { projectId, content: migrationContent() })
    orderId = created.order.id
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision
    })
    confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'v34-migration-request'
    })
  } finally {
    store.close()
  }
  downgradeToV33(dbPath)
  return { dbPath, projectId, orderId }
}

describe('数据库迁移 v34：工单阻塞与复查', () => {
  it('v33 升级到 v34：备份、新表/索引/约束正确，可写可读；删 v34 记录重跑幂等', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const { dbPath, projectId, orderId } = seedV34ThenDowngrade()
    const backupPath = dbPath + '.before-work-order-blockers-v34.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
        expect(tableColumns(upgraded, table)).toEqual(columns)
        expect(indexNames(upgraded, table)).toEqual(NEW_INDEXES[table])
      }
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'work_order_blockers')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 33, name: 'work_order_acceptance_v33' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE id = ?').get(orderId)).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    const store = new AdeStore(dbPath)
    try {
      const created = createWorkOrderBlocker(store, {
        orderId,
        sourceEventId: 'v34-blocker-1',
        kind: 'manual',
        reason: '迁移后验证 blocker 可写',
        criterionIds: ['registered'],
        nextCheck: '2026-12-18T00:00:00.000Z'
      })
      expect(created.inserted).toBe(true)
      expect(getWorkOrderBlocker(store, created.blocker.id)?.sourceEventIds).toEqual(['v34-blocker-1'])

      // CHECK：未知 kind 被拒绝。
      expect(() =>
        store.db.prepare(
          "INSERT INTO work_order_blockers (id, project_id, order_id, source_event_id, kind, reason, owner, next_check, state, merge_key, created_at, updated_at) VALUES ('bad-kind', ?, ?, 'bad-kind-event', 'bogus', 'r', 'o', '2026-12-18T00:00:00.000Z', 'open', 'm', 't', 't')"
        ).run(projectId, orderId)
      ).toThrow(/CHECK/)
      // CHECK：resolved 必须有 resolution_ref。
      expect(() =>
        store.db.prepare(
          "INSERT INTO work_order_blockers (id, project_id, order_id, source_event_id, kind, reason, owner, next_check, state, merge_key, created_at, updated_at) VALUES ('bad-resolved', ?, ?, 'bad-resolved-event', 'manual', 'r', 'o', '2026-12-18T00:00:00.000Z', 'resolved', 'm', 't', 't')"
        ).run(projectId, orderId)
      ).toThrow(/CHECK/)
      // UNIQUE：同一 source_event_id 不能插入两次。
      expect(() =>
        store.db.prepare(
          "INSERT INTO work_order_blockers (id, project_id, order_id, source_event_id, kind, reason, owner, next_check, state, merge_key, created_at, updated_at) VALUES ('dup-src', ?, ?, 'v34-blocker-1', 'manual', 'r', 'o', '2026-12-18T00:00:00.000Z', 'open', 'm2', 't', 't')"
        ).run(projectId, orderId)
      ).toThrow(/UNIQUE/)
    } finally {
      store.close()
    }

    // 删掉 v34 的 schema_migrations 记录后重跑：CREATE ... IF NOT EXISTS 幂等，已有 blocker 保留。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 34').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 34)).toHaveLength(1)
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM work_order_blockers WHERE order_id = ?').get(orderId)).toMatchObject({ n: 1 })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v34 迁移失败时明确报错并回滚：新表不残留，修复后可继续升级', () => {
    const { dbPath, projectId } = seedV34ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v34_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 34
        BEGIN SELECT RAISE(FAIL, 'injected v34 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/work_order_blockers_v34.*已回滚.*injected v34 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'work_order_blockers')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_blocker_events')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_recheck_runs')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 34)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 33, name: 'work_order_acceptance_v33' })
      afterFailure.exec('DROP TRIGGER fail_v34_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 34)).toBe(true)
      expect(tableColumns(repaired.db, 'work_order_blockers')).toEqual(NEW_COLUMNS.work_order_blockers)
      expect(repaired.getProject(projectId)?.name).toBe('v34 历史项目')
    } finally {
      repaired.close()
    }
  })
})
