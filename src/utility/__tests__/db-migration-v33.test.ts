/** 数据库迁移 v33 work_order_acceptance_v33：v32 升级、备份、结构/约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { evaluateOrder, submitWorkOrderEvidence } from '../db/work-order-acceptance'
import {
  closeOrder,
  confirmOrder,
  createWorkOrderProposal,
  listWorkOrderCriteria,
  startOrderReview,
  submitWorkOrderProposal
} from '../db/work-orders'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v33-migration-'))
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

function triggerNames(db: DatabaseSync): string[] {
  return (db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_work_order%' ORDER BY name ASC")
    .all() as Array<Record<string, unknown>>).map((row) => String(row.name))
}

const NEW_COLUMNS: Record<string, string[]> = {
  work_order_evidence: [
    'id', 'order_id', 'project_id', 'baseline_version', 'criterion_id', 'version', 'source_event_key',
    'kind', 'evidence_hash', 'scope', 'source', 'unit', 'window_json', 'query_json', 'actual_value_json',
    'artifact_id', 'signed_by', 'observed_at', 'note', 'status', 'revoked_at', 'revoked_by',
    'revocation_reason', 'superseded_by', 'created_at', 'updated_at'
  ],
  work_order_metric_observations: [
    'id', 'project_id', 'order_id', 'criterion_id', 'source_event_key', 'metric_key', 'value', 'unit',
    'observed_at', 'window_start', 'window_end', 'attribution', 'source', 'source_ref', 'payload_json',
    'created_at', 'updated_at'
  ],
  work_order_acceptances: [
    'id', 'order_id', 'project_id', 'baseline_version', 'verdict', 'results_json', 'evidence_refs_json',
    'checks_json', 'signed_by', 'signed_at', 'reason', 'snapshot_hash', 'created_at'
  ],
  work_order_acceptance_reviews: [
    'id', 'acceptance_id', 'order_id', 'code', 'detail', 'evidence_id', 'notified_to', 'created_at',
    'resolved_at', 'resolved_by', 'resolution'
  ],
  work_order_acceptance_disputes: [
    'id', 'order_id', 'criterion_id', 'required', 'statement', 'raised_by', 'status', 'created_at',
    'resolved_at', 'resolved_by', 'resolution'
  ]
}

const NEW_INDEXES: Record<string, string[]> = {
  work_order_evidence: ['idx_work_order_evidence_order'],
  work_order_metric_observations: [
    'idx_work_order_metric_observations_order',
    'idx_work_order_metric_observations_project'
  ],
  work_order_acceptances: ['idx_work_order_acceptances_order'],
  work_order_acceptance_reviews: [
    'idx_work_order_acceptance_reviews_acceptance',
    'idx_work_order_acceptance_reviews_order'
  ],
  work_order_acceptance_disputes: ['idx_work_order_acceptance_disputes_order']
}

const EXPECTED_TRIGGERS = [
  'trg_work_order_acceptances_no_delete',
  'trg_work_order_acceptances_no_update',
  'trg_work_order_baselines_no_delete',
  'trg_work_order_baselines_no_update',
  'trg_work_order_criteria_no_delete',
  'trg_work_order_criteria_no_update'
]

function migrationContent(): WorkOrderProposalContent {
  return {
    title: 'v33 迁移后的工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '迁移后用真实服务写验收证据并签收。' },
    intent: { summary: '验证 v33 验收链可写可读', expectedOutcome: '一份有证据的验收快照' },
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

function downgradeToV32(dbPath: string): void {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER IF EXISTS trg_work_order_acceptances_no_update;
      DROP TRIGGER IF EXISTS trg_work_order_acceptances_no_delete;
      DROP TABLE IF EXISTS work_order_acceptance_reviews;
      DROP TABLE IF EXISTS work_order_acceptance_disputes;
      DROP TABLE IF EXISTS work_order_acceptances;
      DROP TABLE IF EXISTS work_order_evidence;
      DROP TABLE IF EXISTS work_order_metric_observations;
      ALTER TABLE work_order_criteria DROP COLUMN weight;
      DELETE FROM schema_migrations WHERE version >= 33;
      PRAGMA foreign_keys = ON;
    `)
    expect(migrationRows(raw).at(-1)).toEqual({ version: 32, name: 'work_order_core_v32' })
    expect(tableColumns(raw, 'work_order_evidence')).toEqual([])
  } finally {
    raw.close()
  }
}

function seedV33ThenDowngrade(): { dbPath: string; projectId: string; orderId: string } {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  let orderId = ''
  try {
    projectId = store.createProject({ name: 'v33 历史项目', category: 'SaaS' }).id
    const created = createWorkOrderProposal(store, { projectId, content: migrationContent() })
    orderId = created.order.id
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision
    })
    confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'v33-migration-request'
    })
  } finally {
    store.close()
  }
  downgradeToV32(dbPath)
  return { dbPath, projectId, orderId }
}

describe('数据库迁移 v33：验收、归因与快照', () => {
  it('v32 升级到 v33：备份、新表/索引/触发器/约束正确，旧条件权重回填 1 且可写可读', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const { dbPath, projectId, orderId } = seedV33ThenDowngrade()
    const backupPath = dbPath + '.before-work-order-acceptance-v33.sqlite'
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
      expect(tableColumns(upgraded, 'work_order_criteria')).toContain('weight')
      expect(triggerNames(upgraded)).toEqual(EXPECTED_TRIGGERS)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT weight FROM work_order_criteria WHERE order_id = ?').get(orderId)).toMatchObject({ weight: 1 })
      expect(
        (upgraded.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE id = ?').get(orderId) as Record<string, unknown>).n
      ).toBe(1)

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'work_order_evidence')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 32, name: 'work_order_core_v32' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE id = ?').get(orderId)).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    const store = new AdeStore(dbPath)
    try {
      // 旧条件权重缺省为 1（rowToCriterion 只在非 1 时返回该字段）。
      expect(listWorkOrderCriteria(store, orderId, 1)[0].weight).toBeUndefined()
      const review = startOrderReview(store, { orderId, expectedRevision: 3, actor: 'manager-1' })
      expect(review.state).toBe('in_review')
      const submitted = submitWorkOrderEvidence(store, {
        orderId,
        criterionId: 'registered',
        sourceEventKey: 'v33-evidence-1',
        observedAt: '2026-12-17T00:00:00.000Z',
        submittedBy: 'growth_analyst',
        actualValue: 120
      })
      expect(submitted.inserted).toBe(true)
      const evaluation = evaluateOrder(store, { orderId, checks: { permissionsVerified: true, costsVerified: true } })
      expect(evaluation.outcome).toBe('achieved')
      expect(evaluation.canSignAchieved).toBe(true)

      const closed = closeOrder(store, {
        orderId,
        expectedRevision: review.revision,
        verdict: 'achieved',
        checks: { permissionsVerified: true, costsVerified: true },
        actor: 'ceo-1',
        signedBy: 'ceo-1'
      })
      expect(closed.order.state).toBe('closed')
      expect(closed.acceptance.verdict).toBe('achieved')
      expect(closed.acceptance.baselineVersion).toBe(1)
      expect(closed.acceptance.signedBy).toBe('ceo-1')

      // 验收快照只追加：触发器直接拒绝 UPDATE / DELETE；CHECK 约束拒绝未知 verdict。
      expect(() =>
        store.db.prepare("UPDATE work_order_acceptances SET verdict = 'partial' WHERE order_id = ?").run(orderId)
      ).toThrow(/append-only/)
      expect(() =>
        store.db.prepare('DELETE FROM work_order_acceptances WHERE order_id = ?').run(orderId)
      ).toThrow(/append-only/)
      expect(() =>
        store.db
          .prepare(
            "INSERT INTO work_order_acceptances (id, order_id, project_id, baseline_version, verdict, results_json, snapshot_hash, signed_by, signed_at, created_at) VALUES ('bad', ?, ?, 1, 'bogus', '[]', 'h', 'x', 'now', 'now')"
          )
          .run(orderId, projectId)
      ).toThrow(/CHECK/)
      expect(() =>
        store.db
          .prepare(
            "INSERT INTO work_order_evidence (id, order_id, project_id, baseline_version, criterion_id, version, source_event_key, kind, evidence_hash, scope, source, signed_by, observed_at, created_at, updated_at) VALUES ('bad', ?, ?, 1, 'registered', 99, 'bad-key', 'bogus', 'h', 's', 's', 'x', 'now', 'now', 'now')"
          )
          .run(orderId, projectId)
      ).toThrow(/CHECK/)
    } finally {
      store.close()
    }

    // 删掉 v33 记录后重跑：addColumnIfMissing + IF NOT EXISTS 保证幂等，快照仍在。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 33').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 33)).toHaveLength(1)
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM work_order_acceptances WHERE order_id = ?').get(orderId)).toMatchObject({ n: 1 })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  }, 60_000)

  it('v33 迁移失败时明确报错并回滚：新表与 weight 列不残留，修复后可继续升级', () => {
    const { dbPath, projectId } = seedV33ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v33_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 33
        BEGIN SELECT RAISE(FAIL, 'injected v33 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/work_order_acceptance_v33.*已回滚.*injected v33 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'work_order_evidence')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_acceptances')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_metric_observations')).toEqual([])
      expect(tableColumns(afterFailure, 'work_order_criteria')).not.toContain('weight')
      expect(migrationRows(afterFailure).some((row) => row.version === 33)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 32, name: 'work_order_core_v32' })
      expect(triggerNames(afterFailure)).toEqual([
        'trg_work_order_baselines_no_delete',
        'trg_work_order_baselines_no_update',
        'trg_work_order_criteria_no_delete',
        'trg_work_order_criteria_no_update'
      ])
      afterFailure.exec('DROP TRIGGER fail_v33_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 33)).toBe(true)
      expect(tableColumns(repaired.db, 'work_order_evidence')).toEqual(NEW_COLUMNS.work_order_evidence)
      expect(tableColumns(repaired.db, 'work_order_criteria')).toContain('weight')
      expect(repaired.getProject(projectId)?.name).toBe('v33 历史项目')
    } finally {
      repaired.close()
    }
  }, 60_000)
})
