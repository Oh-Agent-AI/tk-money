import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolSpec } from '../../shared/contracts'
import { listActualCosts, recordActualCost, setProductionBudget } from '../db/actual-costs'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v23-migration-'))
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

function backupFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes('.before-')).sort()
}

/**
 * 把当前 v23 库里的预占表还原成 v22 结构（没有 status/expires 等列，保留旧表级 UNIQUE），
 * 并让 schema_migrations 停在 22，模拟真实 v22 数据库。
 */
function downgradeReservationsToV22(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    expect(tableColumns(db, 'production_cost_reservations')).toContain('status')
    db.exec(`
      DROP INDEX IF EXISTS idx_cost_reservation_project;
      DROP INDEX IF EXISTS idx_cost_reservation_project_status;
      DROP INDEX IF EXISTS idx_cost_reservation_scope;
      DROP INDEX IF EXISTS idx_cost_reservation_active_operation;
      ALTER TABLE production_cost_reservations RENAME TO production_cost_reservations_v23_old;
      CREATE TABLE production_cost_reservations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
        account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
        sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
        tool_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        operation_key TEXT NOT NULL,
        max_usd REAL NOT NULL CHECK (max_usd > 0),
        estimate_usd REAL,
        cap_evidence_ref TEXT NOT NULL,
        receipt_id TEXT UNIQUE REFERENCES cost_entries(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (project_id, provider, operation_key)
      );
      INSERT INTO production_cost_reservations (
        id, project_id, task_id, run_id, account_track_id, sku_id, tool_name, provider,
        operation_key, max_usd, estimate_usd, cap_evidence_ref, receipt_id, created_at
      )
      SELECT id, project_id, task_id, run_id, account_track_id, sku_id, tool_name, provider,
             operation_key, max_usd, estimate_usd, cap_evidence_ref, receipt_id, created_at
        FROM production_cost_reservations_v23_old;
      DROP TABLE production_cost_reservations_v23_old;
      CREATE INDEX idx_cost_reservation_project ON production_cost_reservations(project_id);
      DELETE FROM schema_migrations WHERE version = 23;
    `)
  } finally {
    db.close()
  }
}

function makeCostGuard(store: AdeStore) {
  const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
  return new GuardrailEngine(store, (name) => name === tool.name ? tool : getToolSpec(name))
}

describe('数据库迁移 v23：预占生命周期、备份与兼容', () => {
  it('真实 v20 结构可一步升级到 v23：先生成备份，历史记忆与成本保留，外键/索引正确且重复打开幂等', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const first = new AdeStore(dbPath)
    let projectId = ''
    let memoryContent = ''
    try {
      const project = first.createProject({ name: 'v20 历史项目', category: '推广' })
      projectId = project.id
      memoryContent = '历史记忆：首帧必须展示产品主体'
      first.createProjectMemory({ projectId, content: memoryContent, source: 'ceo' })
      recordActualCost(first, {
        projectId, provider: '历史供应商', category: 'production', amount: 3.5, currency: 'USD',
        source: 'manual', occurredAt: new Date(Date.now() - 2000).toISOString(), evidenceRef: 'legacy-v20-cost'
      })
    } finally {
      first.close()
    }

    // 去掉 v21 的 approved_content_hash 与 v22 的预占表，把版本号停回 v20。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        DROP TABLE production_cost_reservations;
        ALTER TABLE project_memory DROP COLUMN approved_content_hash;
        DELETE FROM schema_migrations WHERE version > 20;
      `)
      expect(tableColumns(raw, 'production_cost_reservations')).toEqual([])
      expect(tableColumns(raw, 'project_memory')).not.toContain('approved_content_hash')
    } finally {
      raw.close()
    }
    expect(existsSync(dbPath + '.before-memory-v21.sqlite')).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const migrations = migrationRows(upgraded)
      expect(migrations.filter((row) => row.version >= 21)).toEqual([
        { version: 21, name: 'approved_memory_snapshot_v21' },
        { version: 22, name: 'production_cost_reservations_v22' },
        { version: 23, name: 'cost_reservation_lifecycle_v23' },
        { version: 24, name: 'manager_task_contract_v24' },
        { version: 25, name: 'agent_run_cost_unknown_v25' },
        { version: 26, name: 'manager_runtime_state_v26' },
        { version: 27, name: 'manager_event_recovery_v27' },
        { version: 28, name: 'cost_authorization_v28' },
        { version: 29, name: 'plan_preview_persistence_v29' },
        { version: 30, name: 'runtime_adapter_observations_v30' },
        { version: 31, name: 'long_run_checkpoints_v31' },
        { version: 32, name: 'work_order_core_v32' },
        { version: 33, name: 'work_order_acceptance_v33' },
        { version: 34, name: 'work_order_blockers_v34' },
        { version: 35, name: 'worker_collaboration_v35' },
        { version: 36, name: 'scheduler_hooks_v36' },
        { version: 37, name: 'agent_session_run_links_v37' },
        { version: 38, name: 'worker_lease_stop_gate_v38' },
        { version: 39, name: 'run_stop_block_v39' },
        { version: 40, name: 'workflow_run_records_v40' },
        { version: 41, name: 'workflow_task_starts_v41' },
        { version: 42, name: 'workflow_item_outputs_v42' },
        { version: 43, name: 'task_dependencies_v43' },
        { version: 44, name: 'artifact_input_snapshots_v44' },
        { version: 45, name: 'task_quality_reviews_v45' },
        { version: 46, name: 'task_quality_report_evidence_v46' },
        { version: 47, name: 'team_discussion_and_handoff_v47' },
        { version: 48, name: 'team_memory_index_v48' },
        { version: 49, name: 'team_contexts_v49' },
        { version: 50, name: 'team_deliveries_v50' },
        { version: 51, name: 'chat_send_requests_v51' },
        { version: 52, name: 'team_member_authority_v52' },
        { version: 53, name: 'bot_message_quoted_refs_v53' },
        { version: 54, name: 'project_chat_audience_v54' },
        { version: 55, name: 'session_ownership_and_associations_v55' },
        { version: 56, name: 'member_work_turns_v56' },
        { version: 57, name: 'member_execution_pauses_v57' },
        { version: 58, name: 'member_execution_pause_action_v58' },
        { version: 59, name: 'member_work_brief_v59' },
        { version: 60, name: 'context_search_index_v60' },
        { version: 61, name: 'manager_autonomous_operations_v61' },
        { version: 62, name: 'agent_interaction_receipts_v62' },
        { version: 63, name: 'project_execution_unification_v63' },
        { version: 64, name: 'scheduler_precheck_grace_v64' },
        { version: 65, name: 'member_collab_aie_match_v65' },
        { version: 66, name: 'controlled_publish_v66' },
        { version: 67, name: 'night_shift_v67' },
        { version: 68, name: 'feishu_channel_v68' },
        { version: 69, name: 'publish_after_approval_v69' },

        { version: 70, name: 'dual_dsh_engine_v70' },
        { version: 71, name: 'knowledge_sync_outbox_v71' },
        { version: 72, name: 'workflow_review_snapshot_v72' }
      ])
      expect(migrations).toHaveLength(SCHEMA_VERSION)
      expect(tableColumns(upgraded, 'project_memory')).toContain('approved_content_hash')
      expect(tableColumns(upgraded, 'production_cost_reservations')).toEqual(expect.arrayContaining([
        'status', 'expires_at', 'resolved_at', 'release_reason', 'updated_at',
        'account_track_id', 'sku_id', 'tool_name', 'estimate_usd', 'cap_evidence_ref'
      ]))
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT name FROM projects WHERE id = ?').get(projectId)).toMatchObject({
        name: 'v20 历史项目'
      })
      expect(upgraded.prepare('SELECT content FROM project_memory WHERE project_id = ?').get(projectId))
        .toMatchObject({ content: memoryContent })
      expect(upgraded.prepare('SELECT amount_usd FROM cost_entries WHERE project_id = ?').all(projectId))
        .toEqual([{ amount_usd: 3.5 }])
      const indexes = (upgraded.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'production_cost_reservations'"
      ).all() as Array<Record<string, unknown>>).map((row) => String(row.name))
      expect(indexes).toEqual(expect.arrayContaining([
        'idx_cost_reservation_project', 'idx_cost_reservation_project_status',
        'idx_cost_reservation_scope', 'idx_cost_reservation_active_operation'
      ]))

      // 再次迁移是幂等的
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    const backupPath = dbPath + '.before-memory-v21.sqlite'
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'production_cost_reservations')).toEqual([])
      expect(tableColumns(backup, 'project_memory')).not.toContain('approved_content_hash')
      expect(backup.prepare('SELECT content FROM project_memory WHERE project_id = ?').get(projectId))
        .toMatchObject({ content: memoryContent })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM cost_entries WHERE project_id = ?').get(projectId))
        .toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    const filesBefore = backupFiles(dir)
    const store = new AdeStore(dbPath)
    try {
      expect(store.getProject(projectId)?.name).toBe('v20 历史项目')
      expect(store.listProjectMemory(projectId)[0]?.content).toBe(memoryContent)
      expect(listActualCosts(store, projectId)).toHaveLength(1)
      expect(store.getMonthlySpend({ projectId })).toBe(3.5)
      expect(tableColumns(store.db, 'production_cost_reservations')).toContain('expires_at')
    } finally {
      store.close()
    }
    expect(backupFiles(dir)).toEqual(filesBefore)
  })

  it('真实 v22 预占表升级到 v23：回填 settled/reserved 与 TTL、备份可打开、重建后约束/索引/外键保留且可重跑', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const store = new AdeStore(dbPath)
    let projectId = ''
    let taskId = ''
    let settledReceiptId = ''
    let settledReceiptCreatedAt = ''
    let pendingReceiptId = ''
    let legacyCreatedAt = ''
    const reservationIds: Record<string, string> = {}
    try {
      const project = store.createProject({ name: 'v22 预占项目', category: '推广' })
      projectId = project.id
      setProductionBudget(store, { projectId, dailyUsd: 100, monthlyUsd: 500 })
      const task = store.createTask({
        projectId, taskType: 'general', agentRole: 'coordinator', title: '历史预占任务'
      })
      taskId = task.id
      const guard = makeCostGuard(store)
      const toolName = 'charged_fixture'
      const reserve = (operationKey: string, maxUsd: number) => guard.reserveProduction({
        projectId, taskId, agentRole: 'coordinator', toolName, productionCharge: { maxUsd }
      }, { provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap' })

      const settled = reserve('legacy-settled', 2)
      expect(settled.allowed).toBe(true)
      reservationIds.settled = settled.reservationId!
      const settledReceipt = recordActualCost(store, {
        projectId, taskId, provider: '供应商', category: 'production', amount: 1.25, currency: 'USD',
        source: 'manual', evidenceRef: 'legacy-settled-receipt',
        reservationId: settled.reservationId, occurredAt: new Date(Date.now() - 2000).toISOString()
      })
      settledReceiptId = settledReceipt.id
      settledReceiptCreatedAt = settledReceipt.createdAt

      const pending = reserve('legacy-pending', 1.5)
      expect(pending.allowed).toBe(true)
      reservationIds.pending = pending.reservationId!
      const pendingReceipt = recordActualCost(store, {
        projectId, taskId, provider: '供应商', category: 'production', amount: null, currency: undefined,
        source: 'manual', evidenceRef: 'legacy-pending-receipt', reason: '账单未出',
        reservationId: pending.reservationId, occurredAt: new Date(Date.now() - 2000).toISOString()
      })
      pendingReceiptId = pendingReceipt.id

      const open = reserve('legacy-open', 1)
      expect(open.allowed).toBe(true)
      reservationIds.open = open.reservationId!

      // 旧库行创建于 1 小时前，便于验证默认 24h TTL 回填且不会立即过期。
      legacyCreatedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
      store.db.prepare('UPDATE production_cost_reservations SET created_at = ?').run(legacyCreatedAt)
    } finally {
      store.close()
    }
    downgradeReservationsToV22(dbPath)
    const rawV22 = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(rawV22, 'production_cost_reservations')).not.toContain('status')
      expect(tableColumns(rawV22, 'production_cost_reservations')).toEqual([
        'id', 'project_id', 'task_id', 'run_id', 'account_track_id', 'sku_id', 'tool_name', 'provider',
        'operation_key', 'max_usd', 'estimate_usd', 'cap_evidence_ref', 'receipt_id', 'created_at'
      ])
      expect(rawV22.prepare('SELECT COUNT(*) AS n FROM production_cost_reservations').get())
        .toMatchObject({ n: 3 })
    } finally {
      rawV22.close()
    }

    const upgraded = new AdeStore(dbPath)
    try {
      const rows = upgraded.db.prepare(
        'SELECT * FROM production_cost_reservations ORDER BY operation_key ASC'
      ).all() as Array<Record<string, unknown>>
      expect(rows.map((row) => [String(row.operation_key), String(row.status)])).toEqual([
        ['legacy-open', 'reserved'],
        ['legacy-pending', 'reserved'],
        ['legacy-settled', 'settled']
      ])
      const byKey = new Map(rows.map((row) => [String(row.operation_key), row]))
      const settledRow = byKey.get('legacy-settled')!
      const pendingRow = byKey.get('legacy-pending')!
      const openRow = byKey.get('legacy-open')!
      expect(String(settledRow.receipt_id)).toBe(settledReceiptId)
      expect(String(pendingRow.receipt_id)).toBe(pendingReceiptId)
      expect(pendingRow.receipt_id).not.toBeNull()
      expect(openRow.receipt_id).toBeNull()
      expect(settledRow.resolved_at).toBe(settledReceiptCreatedAt)
      expect(pendingRow.resolved_at).toBeNull()
      expect(openRow.resolved_at).toBeNull()
      for (const row of rows) {
        expect(String(row.expires_at)).toBe(
          new Date(Date.parse(String(row.created_at)) + 24 * 60 * 60 * 1000).toISOString()
        )
        expect(String(row.updated_at).length).toBeGreaterThan(10)
      }
      expect(String(settledRow.updated_at)).toBe(settledReceiptCreatedAt)
      expect(String(openRow.updated_at)).toBe(String(openRow.created_at))

      const activeIndex = upgraded.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_cost_reservation_active_operation'"
      ).get() as Record<string, unknown> | undefined
      expect(String(activeIndex?.sql)).toContain('WHERE status IN')
      const foreignKeys = upgraded.db.prepare('PRAGMA foreign_key_list(production_cost_reservations)').all() as Array<Record<string, unknown>>
      expect(foreignKeys.map((row) => String(row.table))).toEqual(expect.arrayContaining([
        'projects', 'tasks', 'agent_runs', 'account_tracks', 'skus', 'cost_entries'
      ]))
      expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      expect(upgraded.getProductionReservation(reservationIds.settled!)?.status).toBe('settled')
      expect(upgraded.getProductionReservation(reservationIds.settled!)?.receipt?.amountUsd).toBe(1.25)
      expect(upgraded.getProductionReservation(reservationIds.pending!)?.receipt?.amountUsd).toBeNull()
      expect(upgraded.listProductionReservations(projectId)).toHaveLength(3)
      expect(upgraded.pendingProductionUsd({ projectId })).toBe(2.5)
      expect(upgraded.getMonthlySpend({ projectId })).toBe(1.25)
      expect(upgraded.getTask(taskId)?.actualCostUsd).toBe(1.25)

      const beforeCount = migrationRows(upgraded.db).length
      applyMigrations(upgraded.db)
      expect(migrationRows(upgraded.db)).toHaveLength(beforeCount)
    } finally {
      upgraded.close()
    }

    const backupPath = dbPath + '.before-reservations-v23.sqlite'
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'production_cost_reservations')).toEqual([
        'id', 'project_id', 'task_id', 'run_id', 'account_track_id', 'sku_id', 'tool_name', 'provider',
        'operation_key', 'max_usd', 'estimate_usd', 'cap_evidence_ref', 'receipt_id', 'created_at'
      ])
      expect(backup.prepare('SELECT COUNT(*) AS n FROM production_cost_reservations').get())
        .toMatchObject({ n: 3 })
    } finally {
      backup.close()
    }

    // 删掉 v23 迁移记录后重跑同一迁移：应重建/回填幂等且不丢状态与原因列。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 23').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      const rows = reopened.db.prepare(
        'SELECT operation_key, status, expires_at, receipt_id FROM production_cost_reservations ORDER BY operation_key ASC'
      ).all() as Array<Record<string, unknown>>
      expect(rows.map((row) => [String(row.operation_key), String(row.status)])).toEqual([
        ['legacy-open', 'reserved'],
        ['legacy-pending', 'reserved'],
        ['legacy-settled', 'settled']
      ])
      expect(rows).toHaveLength(3)
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({
        n: SCHEMA_VERSION
      })
      expect(reopened.getTask(taskId)?.actualCostUsd).toBe(1.25)
    } finally {
      reopened.close()
    }
  })

  it('v23 迁移失败时给出明确错误并回滚，升级前备份仍可打开、修复后可继续升级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const store = new AdeStore(dbPath)
    let projectId = ''
    let reservationId = ''
    try {
      const project = store.createProject({ name: '迁移失败项目', category: '推广' })
      projectId = project.id
      setProductionBudget(store, { projectId, dailyUsd: 10, monthlyUsd: 100 })
      const guard = makeCostGuard(store)
      const result = guard.reserveProduction({
        projectId, agentRole: 'coordinator', toolName: 'charged_fixture', productionCharge: { maxUsd: 2 }
      }, { provider: '供应商', operationKey: 'failure-op', capEvidenceRef: 'fixture-cap' })
      expect(result.allowed).toBe(true)
      reservationId = result.reservationId!
    } finally {
      store.close()
    }
    downgradeReservationsToV22(dbPath)

    const raw = new DatabaseSync(dbPath)
    let rowBefore: Record<string, unknown> | undefined
    try {
      raw.exec(`
        CREATE TRIGGER fail_v23_update BEFORE UPDATE ON production_cost_reservations
        BEGIN SELECT RAISE(FAIL, 'injected v23 failure'); END;
      `)
      rowBefore = raw.prepare('SELECT * FROM production_cost_reservations WHERE id = ?').get(reservationId) as
        Record<string, unknown> | undefined
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/cost_reservation_lifecycle_v23.*失败.*已回滚/s)
    expect(existsSync(dbPath + '.before-reservations-v23.sqlite')).toBe(true)

    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'production_cost_reservations')).not.toContain('status')
      expect(migrationRows(afterFailure).some((row) => row.version === 23)).toBe(false)
      expect(afterFailure.prepare('SELECT * FROM production_cost_reservations WHERE id = ?').get(reservationId))
        .toEqual(rowBefore)
      afterFailure.exec('DROP TRIGGER fail_v23_update;')
    } finally {
      afterFailure.close()
    }

    const backup = new DatabaseSync(dbPath + '.before-reservations-v23.sqlite')
    try {
      expect(tableColumns(backup, 'production_cost_reservations')).not.toContain('status')
      expect(backup.prepare('SELECT COUNT(*) AS n FROM production_cost_reservations').get()).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(repaired.getProductionReservation(reservationId)?.status).toBe('reserved')
      expect(migrationRows(repaired.db).some((row) => row.version === 23)).toBe(true)
      expect(repaired.getProject(projectId)?.name).toBe('迁移失败项目')
      expect(repaired.listProductionReservations(projectId)).toHaveLength(1)
    } finally {
      repaired.close()
    }
  })
})
