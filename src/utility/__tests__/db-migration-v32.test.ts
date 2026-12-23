/** 数据库迁移 v32 work_order_core_v32：v31 升级、备份、结构/约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  getOrderSummary,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v32-migration-'))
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
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name ASC")
    .all(table) as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
    .filter((name) => name.startsWith('idx_'))
}

function triggerNames(db: DatabaseSync): string[] {
  return (db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_work_order%' ORDER BY name ASC")
    .all() as Array<Record<string, unknown>>).map((row) => String(row.name))
}

const EXPECTED_COLUMNS: Record<string, string[]> = {
  work_orders: [
    'id', 'project_id', 'title', 'owner_id', 'state', 'revision', 'baseline_version', 'plan_id',
    'created_at', 'updated_at', 'confirmed_at', 'last_transition_at', 'closed_at', 'cancelled_at', 'paused_at'
  ],
  work_order_proposals: [
    'id', 'order_id', 'project_id', 'status', 'target_baseline_version', 'content_json', 'content_hash',
    'created_at', 'updated_at', 'submitted_at', 'confirmed_at', 'confirmed_by'
  ],
  work_order_baselines: [
    'order_id', 'version', 'project_id', 'title', 'owner_id', 'original_ref_json', 'intent_json',
    'constraints_json', 'plan_id', 'deadline', 'timezone', 'pending_authorizations_json',
    'approved_by', 'approved_at', 'source_proposal_id', 'created_at'
  ],
  work_order_criteria: [
    'order_id', 'baseline_version', 'id', 'ordinal', 'required', 'statement', 'method', 'scope',
    'source', 'target_json', 'window_json', 'verifier', 'weight'
  ],
  work_order_task_links: [
    'id', 'task_id', 'order_id', 'project_id', 'baseline_version', 'purpose', 'criterion_ids_json',
    'supports_json', 'purpose_note', 'question', 'stop_condition', 'review_at', 'resource_limit',
    'created_at', 'updated_at'
  ],
  work_order_transitions: [
    'id', 'order_id', 'seq', 'action', 'from_state', 'to_state', 'from_revision', 'to_revision',
    'baseline_version', 'actor', 'reason', 'metadata_json', 'created_at'
  ],
  work_order_requests: [
    'request_id', 'order_id', 'proposal_id', 'project_id', 'request_kind', 'fingerprint',
    'response_json', 'created_at'
  ]
}

const EXPECTED_INDEXES: Record<string, string[]> = {
  work_orders: ['idx_work_orders_project_state'],
  work_order_proposals: ['idx_work_order_proposals_order'],
  work_order_baselines: ['idx_work_order_baselines_order_project'],
  work_order_criteria: ['idx_work_order_criteria_order'],
  work_order_task_links: ['idx_work_order_task_links_order', 'idx_work_order_task_links_task'],
  work_order_transitions: ['idx_work_order_transitions_order'],
  work_order_requests: ['idx_work_order_requests_order']
}

function makeV31Database(dbPath: string): { projectId: string } {
  const store = new AdeStore(dbPath)
  let projectId = ''
  try {
    projectId = store.createProject({ name: 'v31 历史项目', category: 'SaaS' }).id
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER IF EXISTS trg_work_order_acceptances_no_update;
      DROP TRIGGER IF EXISTS trg_work_order_acceptances_no_delete;
      DROP TRIGGER IF EXISTS trg_work_order_criteria_no_update;
      DROP TRIGGER IF EXISTS trg_work_order_criteria_no_delete;
      DROP TRIGGER IF EXISTS trg_work_order_baselines_no_update;
      DROP TRIGGER IF EXISTS trg_work_order_baselines_no_delete;
      DROP TABLE IF EXISTS work_order_acceptance_reviews;
      DROP TABLE IF EXISTS work_order_acceptance_disputes;
      DROP TABLE IF EXISTS work_order_acceptances;
      DROP TABLE IF EXISTS work_order_evidence;
      DROP TABLE IF EXISTS work_order_metric_observations;
      ALTER TABLE work_order_criteria DROP COLUMN weight;
      DROP TABLE IF EXISTS work_order_requests;
      DROP TABLE IF EXISTS work_order_transitions;
      DROP TABLE IF EXISTS work_order_task_links;
      DROP TABLE IF EXISTS work_order_criteria;
      DROP TABLE IF EXISTS work_order_baselines;
      DROP TABLE IF EXISTS work_order_proposals;
      DROP TABLE IF EXISTS work_orders;
      DELETE FROM schema_migrations WHERE version >= 32;
      PRAGMA foreign_keys = ON;
    `)
    expect(migrationRows(raw).at(-1)).toEqual({ version: 31, name: 'long_run_checkpoints_v31' })
    expect(tableColumns(raw, 'work_orders')).toEqual([])
    expect(triggerNames(raw)).toEqual([])
  } finally {
    raw.close()
  }
  return { projectId }
}

function migrationContent(): WorkOrderProposalContent {
  return {
    title: 'v32 迁移后的工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '迁移后用真实服务创建一张工单。' },
    intent: { summary: '验证迁移后的工单可写可读', expectedOutcome: '一条已确认基线的工单' },
    constraints: [{ id: 'c1', kind: 'scope', statement: '仅限迁移测试项目' }],
    criteria: [
      {
        id: 'deliverable',
        statement: '交付一份可读取的报告',
        required: true,
        method: '读取并核对报告内容哈希',
        scope: '迁移测试项目',
        source: '宿主文件核验',
        target: { kind: 'artifact', deliverable: '报告文件' },
        window: null,
        verifier: 'manager-1'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

describe('数据库迁移 v32：需求工单主链', () => {
  it('v31 升级到 v32：先备份，表/索引/外键/约束/触发器正确，可写可读且重跑幂等', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV31Database(dbPath)
    const backupPath = dbPath + '.before-work-orders-v32.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      for (const [table, columns] of Object.entries(EXPECTED_COLUMNS)) {
        expect(tableColumns(upgraded, table)).toEqual(columns)
        expect(indexNames(upgraded, table)).toEqual(EXPECTED_INDEXES[table])
      }
      expect(triggerNames(upgraded)).toEqual([
        'trg_work_order_acceptances_no_delete',
        'trg_work_order_acceptances_no_update',
        'trg_work_order_baselines_no_delete',
        'trg_work_order_baselines_no_update',
        'trg_work_order_criteria_no_delete',
        'trg_work_order_criteria_no_update'
      ])
      const baselineForeignKey = upgraded
        .prepare('PRAGMA foreign_key_list(work_order_criteria)')
        .all() as Array<Record<string, unknown>>
      expect(
        baselineForeignKey.map((row) => [String(row.table), String(row.from), String(row.to), String(row.on_delete)])
      ).toEqual([['work_order_baselines', 'order_id', 'order_id', 'CASCADE'], ['work_order_baselines', 'baseline_version', 'version', 'CASCADE']])
      const linkForeignKeys = upgraded
        .prepare('PRAGMA foreign_key_list(work_order_task_links)')
        .all() as Array<Record<string, unknown>>
      expect(
        linkForeignKeys
          .map((row) => [String(row.table), String(row.from), String(row.on_delete)])
          .sort()
      ).toEqual([
        ['projects', 'project_id', 'CASCADE'],
        ['tasks', 'task_id', 'CASCADE'],
        ['work_order_baselines', 'baseline_version', 'CASCADE'],
        ['work_order_baselines', 'order_id', 'CASCADE'],
        ['work_orders', 'order_id', 'CASCADE']
      ])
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
      expect(tableColumns(backup, 'work_orders')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 31, name: 'long_run_checkpoints_v31' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(projectId)).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    // 升级后可写可读；CHECK 约束与不可变触发器真实生效。
    const store = new AdeStore(dbPath)
    let orderId = ''
    try {
      const created = createWorkOrderProposal(store, { projectId, content: migrationContent() })
      orderId = created.order.id
      const submitted = submitWorkOrderProposal(store, {
        proposalId: created.proposal.id,
        expectedRevision: created.order.revision
      })
      const receipt = confirmOrder(store, {
        proposalId: created.proposal.id,
        expectedRevision: submitted.order.revision,
        requestId: 'migration-request-1'
      })
      expect(receipt.baselineVersion).toBe(1)
      const task = store.createTask({ projectId, title: '迁移后任务', agentRole: 'research' })
      const link = linkTask(store, {
        taskId: task.id,
        orderId,
        purpose: 'direct',
        criterionIds: ['deliverable']
      })
      expect(link.baselineVersion).toBe(1)
      expect(getOrderSummary(store, orderId)?.counts.taskLinks).toBe(1)

      expect(() =>
        store.db.prepare("UPDATE work_orders SET state = 'bogus' WHERE id = ?").run(orderId)
      ).toThrow(/CHECK/)
      expect(() =>
        store.db.prepare("UPDATE work_order_task_links SET purpose = 'bogus' WHERE id = ?").run(link.id)
      ).toThrow(/CHECK/)
      expect(() =>
        store.db.prepare("UPDATE work_order_baselines SET title = 'tampered' WHERE order_id = ? AND version = 1").run(orderId)
      ).toThrow(/append-only/)
      expect(() =>
        store.db.prepare('UPDATE work_order_criteria SET method = ? WHERE order_id = ?').run('tampered', orderId)
      ).toThrow(/append-only/)
      expect(() =>
        store.db.prepare('DELETE FROM work_order_baselines WHERE order_id = ?').run(orderId)
      ).toThrow(/append-only/)
    } finally {
      store.close()
    }

    // 删掉 v32 迁移记录后重跑：不重复建表也不清空已保存行。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 32').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 32)).toHaveLength(1)
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE id = ?').get(orderId)).toMatchObject({ n: 1 })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v32 迁移失败时明确报错并回滚：新表不残留、迁移记录不写入，修复后可继续升级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV31Database(dbPath)
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v32_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 32
        BEGIN SELECT RAISE(FAIL, 'injected v32 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/work_order_core_v32.*已回滚.*injected v32 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'work_orders')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_requests')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 32)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 31, name: 'long_run_checkpoints_v31' })
      expect(triggerNames(afterFailure)).toEqual([])
      afterFailure.exec('DROP TRIGGER fail_v32_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 32)).toBe(true)
      expect(tableColumns(repaired.db, 'work_orders')).toEqual(EXPECTED_COLUMNS.work_orders)
      expect(repaired.getProject(projectId)?.name).toBe('v31 历史项目')
    } finally {
      repaired.close()
    }
  }, 15_000)
})
