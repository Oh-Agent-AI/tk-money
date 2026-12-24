/** 数据库迁移 v31 long_run_checkpoints_v31：v29 升级、备份、约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { saveRunCheckpoint } from '../db/run-checkpoints'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v31-migration-'))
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

const CHECKPOINT_COLUMNS = [
  'id', 'project_id', 'task_id', 'run_id', 'scope', 'scope_key', 'seq', 'attempt_key',
  'status', 'input_version', 'baseline_version', 'accepted_outputs_json', 'usage_json',
  'budget_json', 'external_requests_json', 'pending_actions_json', 'next_action',
  'progress_json', 'policy_fingerprint', 'config_fingerprint', 'reason', 'lease_owner',
  'lease_version', 'lease_expires_at', 'created_at', 'updated_at', 'finished_at'
]

/** 用当前代码建库后去掉 v31 的表/索引并删掉迁移记录，模拟真实的 v29 结构。 */
function makeV29Database(dbPath: string): { projectId: string } {
  const store = new AdeStore(dbPath)
  let projectId = ''
  try {
    projectId = store.createProject({ name: 'v29 历史项目', category: 'SaaS' }).id
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      DROP INDEX IF EXISTS idx_runtime_adapter_observations_runtime;
      DROP TABLE IF EXISTS runtime_adapter_observations;
      DROP INDEX IF EXISTS idx_run_checkpoints_scope;
      DROP INDEX IF EXISTS idx_run_checkpoints_project;
      DROP INDEX IF EXISTS idx_run_checkpoints_task;
      DROP TABLE IF EXISTS run_checkpoints;
      DELETE FROM schema_migrations WHERE version > 29;
    `)
    expect(migrationRows(raw).at(-1)).toEqual({ version: 29, name: 'plan_preview_persistence_v29' })
    expect(tableColumns(raw, 'run_checkpoints')).toEqual([])
  } finally {
    raw.close()
  }
  return { projectId }
}

describe('数据库迁移 v31：长程检查点表', () => {
  it('v29 升级到 v31：先备份，表/索引/外键/约束正确，可写可读且重跑幂等', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV29Database(dbPath)
    const backupPath = dbPath + '.before-run-checkpoints-v31.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      expect(tableColumns(upgraded, 'run_checkpoints')).toEqual(CHECKPOINT_COLUMNS)
      expect(indexNames(upgraded, 'run_checkpoints')).toEqual([
        'idx_run_checkpoints_project',
        'idx_run_checkpoints_scope',
        'idx_run_checkpoints_task'
      ])
      const foreignKeys = upgraded.prepare('PRAGMA foreign_key_list(run_checkpoints)').all() as Array<Record<string, unknown>>
      expect(foreignKeys.map((row) => [String(row.table), String(row.from), String(row.on_delete)]).sort()).toEqual([
        ['agent_runs', 'run_id', 'SET NULL'],
        ['projects', 'project_id', 'CASCADE'],
        ['tasks', 'task_id', 'CASCADE']
      ])
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      const now = new Date().toISOString()
      upgraded
        .prepare(
          `INSERT INTO run_checkpoints (
             id, project_id, task_id, run_id, scope, scope_key, seq, attempt_key, status,
             usage_json, budget_json, created_at, updated_at
           ) VALUES ('raw_check', ?, NULL, NULL, 'manager_event', 'scope', 1, 'attempt', 'active', '{}', '{}', ?, ?)`
        )
        .run(projectId, now, now)
      expect(() => upgraded.exec("UPDATE run_checkpoints SET status = 'bogus' WHERE id = 'raw_check'"))
        .toThrow(/CHECK/)
      expect(() => upgraded.exec("UPDATE run_checkpoints SET scope = 'bogus' WHERE id = 'raw_check'"))
        .toThrow(/CHECK/)
      // 同一 scope_key + attempt_key 只能有一行：幂等键是数据库约束，不只是应用层约定
      expect(() => upgraded
        .prepare(
          `INSERT INTO run_checkpoints (
             id, project_id, scope, scope_key, seq, attempt_key, status, created_at, updated_at
           ) VALUES ('raw_check_2', ?, 'manager_event', 'scope', 2, 'attempt', 'active', ?, ?)`
        )
        .run(projectId, now, now)).toThrow(/UNIQUE/)
      upgraded.exec("DELETE FROM run_checkpoints WHERE id = 'raw_check'")

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    // 升级前的备份是 v29：没有 run_checkpoints，项目仍在
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'run_checkpoints')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 29, name: 'plan_preview_persistence_v29' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(projectId)).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    // 升级后的库可正常保存检查点；删掉 v31 迁移记录重跑不会清空已保存行
    let savedId = ''
    let savedScopeKey = ''
    const store = new AdeStore(dbPath)
    try {
      const saved = saveRunCheckpoint(store, {
        projectId,
        scope: 'manager_event',
        scopeKey: 'after-upgrade',
        attemptKey: 'attempt-1',
        usage: { modelCalls: 3 },
        budget: { maxModelCalls: 8 }
      })
      savedId = saved.checkpoint.id
      savedScopeKey = saved.checkpoint.scopeKey
    } finally {
      store.close()
    }
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 31').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 31)).toHaveLength(1)
      expect(reopened.db.prepare('SELECT id, scope_key, usage_json FROM run_checkpoints WHERE id = ?').get(savedId))
        .toMatchObject({ id: savedId, scope_key: savedScopeKey })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v31 迁移失败时明确报错并回滚：run_checkpoints 不残留、迁移记录不写入，修复后可继续升级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV29Database(dbPath)
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v31_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 31
        BEGIN SELECT RAISE(FAIL, 'injected v31 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/long_run_checkpoints_v31.*已回滚.*injected v31 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'run_checkpoints')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 31)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 30, name: 'runtime_adapter_observations_v30' })
      afterFailure.exec('DROP TRIGGER fail_v31_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 31)).toBe(true)
      expect(tableColumns(repaired.db, 'run_checkpoints')).toEqual(CHECKPOINT_COLUMNS)
      expect(repaired.getProject(projectId)?.name).toBe('v29 历史项目')
    } finally {
      repaired.close()
    }
  })
})
