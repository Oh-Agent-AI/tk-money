/** 数据库迁移 v29 plan_preview_persistence_v29：上一版结构升级、保留、备份、重跑幂等、失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlanPreview } from '../../shared/contracts'
import { savePlanPreview } from '../db/plan-previews'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v29-migration-'))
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

const PLAN_PREVIEW_COLUMNS = [
  'preview_token', 'project_id', 'version', 'content_hash', 'preview_json', 'source',
  'input_versions_json', 'authorization_revision', 'created_at', 'expires_at', 'status',
  'superseded_by', 'confirm_result_json'
]

const PLAN_CONFIRMATION_COLUMNS = [
  'preview_token', 'project_id', 'task_ids_json', 'version', 'created_at'
]

/**
 * 建一个带历史确认记录的 v28 库：用当前代码建库后删掉 v29 才有的表/索引，
 * 并把 schema_migrations 里 version > 28 的记录删除（降级用 version > 上一版）。
 * v29 只新增 plan_previews 表与索引，所以其余结构与真实 v28 一致。
 */
function makeV28Database(dbPath: string): { projectId: string; legacyTaskId: string } {
  const store = new AdeStore(dbPath)
  let projectId = ''
  let legacyTaskId = ''
  try {
    const project = store.createProject({ name: 'v28 历史项目', category: 'SaaS' })
    projectId = project.id
    const task = store.createTask({
      projectId,
      title: 'v28 已确认计划创建的任务',
      taskType: 'research',
      agentRole: 'research'
    })
    legacyTaskId = task.id
    // 历史确认记录：保留 task_ids 与 version（bumped 到 2，模拟应用过 Plan Patch）
    store.savePlanConfirmation('legacy_plan_v28', projectId, [task.id])
    store.db.prepare('UPDATE plan_confirmations SET version = 2 WHERE preview_token = ?').run('legacy_plan_v28')
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    expect(tableColumns(raw, 'plan_previews').length).toBeGreaterThan(0)
    raw.exec(`
      DROP INDEX IF EXISTS idx_plan_previews_project_status;
      DROP INDEX IF EXISTS idx_plan_previews_expiry;
      DROP TABLE IF EXISTS plan_previews;
      DROP INDEX IF EXISTS idx_run_checkpoints_scope;
      DROP INDEX IF EXISTS idx_run_checkpoints_project;
      DROP INDEX IF EXISTS idx_run_checkpoints_task;
      DROP TABLE IF EXISTS run_checkpoints;
      DELETE FROM schema_migrations WHERE version > 28;
    `)
    expect(migrationRows(raw).at(-1)).toEqual({ version: 28, name: 'cost_authorization_v28' })
    expect(tableColumns(raw, 'run_checkpoints')).toEqual([])
    expect(tableColumns(raw, 'plan_confirmations')).toEqual(PLAN_CONFIRMATION_COLUMNS)
    expect(tableColumns(raw, 'plan_previews')).toEqual([])
  } finally {
    raw.close()
  }
  return { projectId, legacyTaskId }
}

describe('数据库迁移 v29：计划预览持久化与备份', () => {
  it('真实 v28 结构升级到 v29：先备份，历史确认记录原样保留，新表/索引/外键/约束正确且重跑幂等', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId, legacyTaskId } = makeV28Database(dbPath)
    const backupPath = dbPath + '.before-plan-previews-v29.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 72, name: 'workflow_review_snapshot_v72' })
      expect(rows.filter((row) => row.version >= 28)).toEqual([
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
      expect(tableColumns(upgraded, 'plan_previews')).toEqual(PLAN_PREVIEW_COLUMNS)
      expect(tableColumns(upgraded, 'plan_confirmations')).toEqual(PLAN_CONFIRMATION_COLUMNS)
      expect(indexNames(upgraded, 'plan_previews')).toEqual([
        'idx_plan_previews_expiry',
        'idx_plan_previews_project_status'
      ])
      const foreignKeys = upgraded.prepare('PRAGMA foreign_key_list(plan_previews)').all() as Array<Record<string, unknown>>
      expect(foreignKeys.map((row) => [String(row.table), String(row.from), String(row.on_delete)])).toEqual([
        ['projects', 'project_id', 'CASCADE']
      ])
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // 新状态的 CHECK 约束真实生效：合法状态可写，未知状态被拒绝
      upgraded
        .prepare(
          `INSERT INTO plan_previews (
             preview_token, project_id, version, content_hash, preview_json, source,
             input_versions_json, authorization_revision, created_at, expires_at, status
           ) VALUES ('raw_check', ?, 1, 'hash', '{}', 'coordinator', '[]', NULL, ?, ?, 'pending')`
        )
        .run(projectId, new Date().toISOString(), new Date().toISOString())
      expect(() => upgraded.exec("UPDATE plan_previews SET status = 'bogus' WHERE preview_token = 'raw_check'"))
        .toThrow(/CHECK/)
      expect(() => upgraded.exec("UPDATE plan_previews SET source = 'bogus' WHERE preview_token = 'raw_check'"))
        .toThrow(/CHECK/)
      upgraded.exec("DELETE FROM plan_previews WHERE preview_token = 'raw_check'")

      // 历史 plan_confirmations 原样保留：task_ids、version 都不变
      const legacy = upgraded
        .prepare('SELECT * FROM plan_confirmations WHERE preview_token = ?')
        .get('legacy_plan_v28') as Record<string, unknown>
      expect(legacy).toMatchObject({
        preview_token: 'legacy_plan_v28',
        project_id: projectId,
        task_ids_json: JSON.stringify([legacyTaskId]),
        version: 2
      })

      // 再次 applyMigrations 是幂等的
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    // 升级前备份可打开，仍是 v28：没有 plan_previews，历史确认记录在备份里
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'plan_previews')).toEqual([])
      expect(tableColumns(backup, 'plan_confirmations')).toEqual(PLAN_CONFIRMATION_COLUMNS)
      expect(migrationRows(backup).at(-1)).toEqual({ version: 28, name: 'cost_authorization_v28' })
      expect(backup.prepare('SELECT version FROM plan_confirmations WHERE preview_token = ?').get('legacy_plan_v28'))
        .toMatchObject({ version: 2 })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: 28 })
    } finally {
      backup.close()
    }

    // 升级后的库照常工作：历史确认记录可读；新预览可保存；随后删掉 v29 迁移记录重跑不丢数据
    let persistedToken = ''
    const store = new AdeStore(dbPath)
    try {
      const legacy = store.getPlanConfirmation('legacy_plan_v28')
      expect(legacy).toMatchObject({ projectId, taskIds: [legacyTaskId], version: 2 })
      const preview: PlanPreview = {
        previewToken: 'plan_after_upgrade',
        projectId,
        prompt: '升级后保存的预览',
        scope: {},
        summary: '升级后保存的预览',
        items: [],
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        okrDraft: null,
        createdAt: new Date().toISOString()
      }
      savePlanPreview(store, { preview, source: 'coordinator' })
      persistedToken = preview.previewToken
    } finally {
      store.close()
    }
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 29').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 29)).toHaveLength(1)
      expect(migrationRows(reopened.db)).toHaveLength(SCHEMA_VERSION)
      // 重跑迁移用的是 IF NOT EXISTS，不会清空 plan_previews
      expect(reopened.db.prepare('SELECT preview_token, status FROM plan_previews WHERE preview_token = ?').get(persistedToken))
        .toMatchObject({ preview_token: persistedToken, status: 'pending' })
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations WHERE preview_token = ?').get('legacy_plan_v28'))
        .toMatchObject({ n: 1 })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  }, 60_000)

  it('v29 迁移失败时明确报错并回滚：plan_previews 不残留、迁移记录不写入、备份仍可打开；修复后可继续升级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV28Database(dbPath)
    const raw = new DatabaseSync(dbPath)
    let confirmationsBefore: unknown
    try {
      confirmationsBefore = raw.prepare('SELECT * FROM plan_confirmations ORDER BY preview_token').all()
      raw.exec(`
        CREATE TRIGGER fail_v29_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 29
        BEGIN SELECT RAISE(FAIL, 'injected v29 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/plan_preview_persistence_v29.*已回滚.*injected v29 failure/s)
    expect(existsSync(dbPath + '.before-plan-previews-v29.sqlite')).toBe(true)

    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'plan_previews')).toEqual([])
      expect(afterFailure.prepare("SELECT name FROM sqlite_master WHERE name = 'plan_previews'").get()).toBeUndefined()
      expect(migrationRows(afterFailure).some((row) => row.version === 29)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 28, name: 'cost_authorization_v28' })
      expect(afterFailure.prepare('SELECT * FROM plan_confirmations ORDER BY preview_token').all())
        .toEqual(confirmationsBefore)
      afterFailure.exec('DROP TRIGGER fail_v29_record;')
    } finally {
      afterFailure.close()
    }

    const backup = new DatabaseSync(dbPath + '.before-plan-previews-v29.sqlite')
    try {
      expect(tableColumns(backup, 'plan_previews')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 28, name: 'cost_authorization_v28' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 29)).toBe(true)
      expect(tableColumns(repaired.db, 'plan_previews')).toEqual(PLAN_PREVIEW_COLUMNS)
      expect(repaired.getProject(projectId)?.name).toBe('v28 历史项目')
      expect(repaired.getPlanConfirmation('legacy_plan_v28')?.version).toBe(2)
    } finally {
      repaired.close()
    }
  }, 60_000)
})
