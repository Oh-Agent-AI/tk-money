/** 数据库迁移 v35 worker_collaboration_v35：v34 升级、备份、结构/约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v35-migration-'))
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
  collab_worker_scopes: [
    'id', 'project_id', 'order_id', 'task_id', 'run_id', 'worker_id', 'workspace_dir',
    'input_version', 'input_hash', 'input_manifest_json', 'baseline_version',
    'budget_json', 'usage_json', 'status', 'created_at', 'updated_at', 'closed_at'
  ],
  collab_resource_leases: [
    'id', 'project_id', 'order_id', 'scope_id', 'resource_kind', 'resource_key', 'lease_token',
    'fence', 'status', 'acquired_at', 'expires_at', 'released_at', 'created_at', 'updated_at',
    'release_blocked_reason', 'release_blocked_at'
  ],
  collab_artifact_shares: [
    'id', 'project_id', 'order_id', 'source_scope_id', 'source_task_id', 'target_task_id',
    'artifact_id', 'artifact_version_no', 'artifact_sha256', 'series_key', 'status',
    'created_at', 'revoked_at', 'revoked_by', 'revoke_reason'
  ],
  collab_artifact_reads: [
    'id', 'share_id', 'project_id', 'order_id', 'reader_scope_id', 'reader_task_id',
    'artifact_id', 'artifact_version_no', 'sha256', 'observed_sha256', 'byte_length',
    'status', 'error_code', 'error_message', 'read_at'
  ],
  collab_messages: [
    'id', 'request_id', 'seq', 'project_id', 'order_id', 'kind', 'message_version',
    'source_scope_id', 'source_task_id', 'source_worker_id',
    'target_scope_id', 'target_task_id', 'target_worker_id',
    'baseline_version', 'artifact_refs_json', 'question', 'status', 'result',
    'result_json', 'reply_to_request_id', 'fingerprint', 'created_at', 'updated_at',
    'read_at', 'read_by_scope_id', 'completed_at', 'completed_by_scope_id'
  ]
}

const NEW_INDEXES: Record<string, string[]> = {
  collab_worker_scopes: [
    'idx_collab_worker_scopes_order',
    'idx_collab_worker_scopes_project',
    'idx_collab_worker_scopes_task',
    'idx_collab_worker_scopes_workspace'
  ],
  collab_resource_leases: [
    'idx_collab_resource_leases_held',
    'idx_collab_resource_leases_resource',
    'idx_collab_resource_leases_scope'
  ],
  collab_artifact_shares: [
    'idx_collab_artifact_shares_active',
    'idx_collab_artifact_shares_artifact',
    'idx_collab_artifact_shares_source',
    'idx_collab_artifact_shares_target'
  ],
  collab_artifact_reads: [
    'idx_collab_artifact_reads_reader',
    'idx_collab_artifact_reads_share'
  ],
  collab_messages: [
    'idx_collab_messages_order',
    'idx_collab_messages_target_scope',
    'idx_collab_messages_target_task'
  ]
}

const NEW_TABLES = Object.keys(NEW_COLUMNS)

function downgradeToV34(dbPath: string): void {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec(`
      DROP TABLE IF EXISTS collab_messages;
      DROP TABLE IF EXISTS collab_artifact_reads;
      DROP TABLE IF EXISTS collab_artifact_shares;
      DROP TABLE IF EXISTS collab_resource_leases;
      DROP TABLE IF EXISTS collab_worker_scopes;
      DELETE FROM schema_migrations WHERE version >= 35;
    `)
    raw.exec('PRAGMA foreign_keys = ON;')
    expect(migrationRows(raw).at(-1)).toEqual({ version: 34, name: 'work_order_blockers_v34' })
  } finally {
    raw.close()
  }
}

function seedV34ThenDowngrade(): { dbPath: string; projectId: string; taskId: string } {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  let taskId = ''
  try {
    projectId = store.createProject({ name: 'v35 历史项目', category: 'SaaS' }).id
    taskId = store.createTask({ projectId, title: 'v34 就存在的任务', agentRole: 'coordinator' }).id
  } finally {
    store.close()
  }
  downgradeToV34(dbPath)
  return { dbPath, projectId, taskId }
}

describe('数据库迁移 v35：Worker 独立协作表', () => {
  it('v34 升级到 v35：备份、新表/索引/外键正确，旧项目任务保留；删 v35 记录重跑幂等', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const { dbPath, projectId, taskId } = seedV34ThenDowngrade()
    const backupPath = dbPath + '.before-worker-collaboration-v35.sqlite'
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
      expect(upgraded.prepare('SELECT name FROM projects WHERE id = ?').get(projectId)).toMatchObject({ name: 'v35 历史项目' })
      expect(upgraded.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId)).toMatchObject({ title: 'v34 就存在的任务' })

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'collab_worker_scopes')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 34, name: 'work_order_blockers_v34' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(projectId)).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    // 删除 v35 迁移记录后重跑：CREATE ... IF NOT EXISTS 幂等，表里数据不影响。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 35').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 35)).toHaveLength(1)
      expect(tableColumns(reopened.db, 'collab_worker_scopes')).toEqual(NEW_COLUMNS.collab_worker_scopes)
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v35 迁移失败时明确报错并回滚：新表不残留，修复后可继续升级', () => {
    const { dbPath, projectId, taskId } = seedV34ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v35_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 35
        BEGIN SELECT RAISE(FAIL, 'injected v35 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/worker_collaboration_v35.*已回滚.*injected v35 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      for (const table of NEW_TABLES) expect(tableColumns(afterFailure, table)).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 35)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 34, name: 'work_order_blockers_v34' })
      afterFailure.exec('DROP TRIGGER fail_v35_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 35)).toBe(true)
      expect(tableColumns(repaired.db, 'collab_worker_scopes')).toEqual(NEW_COLUMNS.collab_worker_scopes)
      expect(repaired.getProject(projectId)?.name).toBe('v35 历史项目')
      expect(repaired.getTask(taskId)?.title).toBe('v34 就存在的任务')
    } finally {
      repaired.close()
    }
  })
})
