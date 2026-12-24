/** 数据库迁移 v30 runtime_adapter_observations_v30：v29 升级、备份、CHECK 约束、重跑幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { listRuntimeAdapterObservations, recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { seedVerifiedCodexObservation, verifiedCodexObservationInput } from './helpers/runtime-adapter-observation-fixtures'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v30-migration-'))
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

const OBSERVATION_COLUMNS = [
  'id', 'runtime', 'adapter_version', 'os', 'config_digest', 'verified_at',
  'result', 'reason', 'source', 'recorded_at'
]

/** 用当前结构建库后删掉 v30 新表/索引并把 schema_migrations 停到 29，得到真实 v29 结构。 */
function makeV29Database(dbPath: string): { projectId: string } {
  const store = new AdeStore(dbPath)
  let projectId = ''
  try {
    const project = store.createProject({ name: 'v29 历史项目', category: 'SaaS' })
    projectId = project.id
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    expect(tableColumns(raw, 'runtime_adapter_observations').length).toBeGreaterThan(0)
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
    expect(tableColumns(raw, 'runtime_adapter_observations')).toEqual([])
    expect(tableColumns(raw, 'run_checkpoints')).toEqual([])
  } finally {
    raw.close()
  }
  return { projectId }
}

describe('数据库迁移 v30：宿主 Runtime 适配器观测指纹表', () => {
  it('v29 升级到 v30：先备份，旧数据保留，新表/索引/CHECK 正确，重跑幂等且记录持久化', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { projectId } = makeV29Database(dbPath)
    const backupPath = dbPath + '.before-runtime-adapter-observations-v30.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.find((row) => row.version === 30)).toEqual({ version: 30, name: 'runtime_adapter_observations_v30' })
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      expect(tableColumns(upgraded, 'runtime_adapter_observations')).toEqual(OBSERVATION_COLUMNS)
      expect(indexNames(upgraded, 'runtime_adapter_observations')).toEqual([
        'idx_runtime_adapter_observations_runtime'
      ])
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT name FROM projects WHERE id = ?').get(projectId))
        .toMatchObject({ name: 'v29 历史项目' })

      // CHECK 约束真实生效：未知 result 被拒绝。
      upgraded.prepare(
        `INSERT INTO runtime_adapter_observations
           (id, runtime, adapter_version, os, config_digest, verified_at, result, reason, source, recorded_at)
         VALUES ('raw_check', 'cli_codex', 'v', 'win32', 'd', ?, 'verified', NULL, 'host:test', ?)`
      ).run(new Date().toISOString(), new Date().toISOString())
      expect(() => upgraded.exec("UPDATE runtime_adapter_observations SET result = 'bogus' WHERE id = 'raw_check'"))
        .toThrow(/CHECK/)
      upgraded.exec("DELETE FROM runtime_adapter_observations WHERE id = 'raw_check'")

      // 再次 applyMigrations 是幂等的。
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'runtime_adapter_observations')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 29, name: 'plan_preview_persistence_v29' })
      expect(backup.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: 29 })
    } finally {
      backup.close()
    }

    // 通过宿主 API 写入后关闭/重开仍可读；删掉 v30 迁移记录再跑也不清空已有观测。
    let observationId = ''
    const store = new AdeStore(dbPath)
    try {
      observationId = recordRuntimeAdapterObservation(store, verifiedCodexObservationInput()).id ?? ''
    } finally {
      store.close()
    }
    const rawAgain = new DatabaseSync(dbPath)
    try {
      rawAgain.prepare('DELETE FROM schema_migrations WHERE version = 30').run()
    } finally {
      rawAgain.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 30)).toHaveLength(1)
      expect(migrationRows(reopened.db)).toHaveLength(SCHEMA_VERSION)
      const listed = listRuntimeAdapterObservations(reopened, 'cli_codex')
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({ id: observationId, result: 'verified' })
      expect(reopened.getProject(projectId)?.name).toBe('v29 历史项目')
    } finally {
      reopened.close()
    }
  })

  it('v30 迁移失败时明确报错并回滚：不残留观测表，不写迁移记录，备份仍可打开', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    makeV29Database(dbPath)
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v30_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 30
        BEGIN SELECT RAISE(FAIL, 'injected v30 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/runtime_adapter_observations_v30.*已回滚.*injected v30 failure/s)
    expect(existsSync(dbPath + '.before-runtime-adapter-observations-v30.sqlite')).toBe(true)

    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'runtime_adapter_observations')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 30)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 29, name: 'plan_preview_persistence_v29' })
      afterFailure.exec('DROP TRIGGER fail_v30_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 30)).toBe(true)
      expect(tableColumns(repaired.db, 'runtime_adapter_observations')).toEqual(OBSERVATION_COLUMNS)
      seedVerifiedCodexObservation(repaired)
      expect(listRuntimeAdapterObservations(repaired, 'cli_codex')).toHaveLength(1)
    } finally {
      repaired.close()
    }
  })
})
