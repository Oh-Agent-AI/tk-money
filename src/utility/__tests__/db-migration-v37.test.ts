/** 数据库迁移 v37 agent_session_run_links_v37：v36 升级、用途回填、链接表/索引/外键、幂等与失败回滚。 */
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
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v37-migration-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare('PRAGMA table_info(' + table + ')').all() as Array<Record<string, unknown>>).map(
    (row) => String(row.name)
  )
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name LIKE 'idx_%' ORDER BY name ASC"
      )
      .all(table) as Array<Record<string, unknown>>
  ).map((row) => String(row.name))
}

function migrationRows(db: DatabaseSync): Array<{ version: number; name: string }> {
  return (
    db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as Array<
      Record<string, unknown>
    >
  ).map((row) => ({ version: Number(row.version), name: String(row.name) }))
}

function seedV36ThenDowngrade(): {
  dbPath: string
  projectId: string
  taskId: string
  runId: string
  sessionId: string
} {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let projectId = ''
  let taskId = ''
  let runId = ''
  let sessionId = ''
  try {
    projectId = store.createProject({ name: 'v37 历史项目', category: 'SaaS' }).id
    taskId = store.createTask({ projectId, title: 'v36 就存在的任务', agentRole: 'coordinator' }).id
    sessionId = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    }).id
    runId = store.createAgentRun({
      taskId,
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      status: 'succeeded'
    }).id
  } finally {
    store.close()
  }

  // 把数据库降回 v36：去掉 v37 的链接表与 purpose 列，保留旧会话/任务/Run 数据。
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec(`
      DROP TABLE IF EXISTS agent_session_run_links;
      CREATE TABLE agent_sessions_v36 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_role TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        native_session_id TEXT,
        model_override TEXT,
        effort TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_active_at TEXT NOT NULL,
        surface TEXT NOT NULL DEFAULT 'panel',
        title TEXT,
        title_source TEXT,
        work_dir TEXT
      );
      INSERT INTO agent_sessions_v36 (
        id, project_id, agent_role, runtime_id, native_session_id, model_override, effort,
        status, created_at, updated_at, last_active_at, surface, title, title_source, work_dir
      )
      SELECT id, project_id, agent_role, runtime_id, native_session_id, model_override, effort,
        status, created_at, updated_at, last_active_at, surface, title, title_source, work_dir
      FROM agent_sessions;
      DROP TABLE agent_sessions;
      ALTER TABLE agent_sessions_v36 RENAME TO agent_sessions;
      CREATE INDEX idx_agent_sessions_project
        ON agent_sessions(project_id, last_active_at DESC);
      DELETE FROM schema_migrations WHERE version >= 37;
    `)
    raw.exec('PRAGMA foreign_keys = ON;')
    expect(tableColumns(raw, 'agent_sessions')).not.toContain('purpose')
    expect(migrationRows(raw).at(-1)).toEqual({ version: 36, name: 'scheduler_hooks_v36' })
  } finally {
    raw.close()
  }
  return { dbPath, projectId, taskId, runId, sessionId }
}

describe('数据库迁移 v37：Run ↔ Session 显式归属', () => {
  it('v36 升级到 v37：backup、purpose 回填 interactive、链接表/索引/外键正确，旧数据保留；重跑幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const { dbPath, projectId, taskId, runId, sessionId } = seedV36ThenDowngrade()
    const backupPath = dbPath + '.before-agent-session-links-v37.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 72, name: 'workflow_review_snapshot_v72' })
      expect(tableColumns(upgraded, 'agent_sessions')).toContain('purpose')
      expect(tableColumns(upgraded, 'agent_session_run_links')).toEqual([
        'run_id',
        'session_id',
        'task_id',
        'project_id',
        'input_version',
        'configuration_fingerprint',
        'work_dir',
        'created_at'
      ])
      expect(indexNames(upgraded, 'agent_session_run_links')).toEqual([
        'idx_agent_session_run_links_project',
        'idx_agent_session_run_links_session',
        'idx_agent_session_run_links_task'
      ])
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      // 旧会话迁移后 purpose 回填为 interactive；旧任务/Run 保留
      expect(upgraded.prepare('SELECT status, surface, purpose FROM agent_sessions WHERE id = ?').get(sessionId)).toMatchObject({
        status: 'active',
        surface: 'panel',
        purpose: 'interactive'
      })
      expect(upgraded.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId)).toMatchObject({
        title: 'v36 就存在的任务'
      })
      expect(upgraded.prepare('SELECT runtime_id FROM agent_runs WHERE id = ?').get(runId)).toMatchObject({
        runtime_id: 'cli_dsh'
      })
      // 新列 CHECK 生效：只接受 interactive / task_run
      expect(() =>
        upgraded
          .prepare("UPDATE agent_sessions SET purpose = 'nope' WHERE id = ?")
          .run(sessionId)
      ).toThrow()

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'agent_sessions')).not.toContain('purpose')
      expect(tableColumns(backup, 'agent_session_run_links')).toEqual([])
      expect(migrationRows(backup).at(-1)).toEqual({ version: 36, name: 'scheduler_hooks_v36' })
    } finally {
      backup.close()
    }

    // 升级后可用仓库 API 写入 task_run 会话与链接（列名/约束与代码一致）
    const writable = new AdeStore(dbPath)
    try {
      const session = writable.createAgentSession({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        purpose: 'task_run'
      })
      expect(session.purpose).toBe('task_run')
      const link = writable.createAgentSessionRunLink({
        runId,
        sessionId: session.id,
        inputVersion: 'input-1',
        configurationFingerprint: 'fp-1',
        workDir: '/tmp/work'
      })
      expect(link).toMatchObject({
        runId,
        sessionId: session.id,
        taskId,
        projectId,
        inputVersion: 'input-1',
        configurationFingerprint: 'fp-1',
        workDir: '/tmp/work'
      })
      // FK 约束：不存在的会话不能建链接
      expect(() =>
        writable.createAgentSessionRunLink({ runId: 'run_missing', sessionId: session.id })
      ).toThrow(/Agent run not found/)
    } finally {
      writable.close()
    }

    // 删除 v37 迁移记录后重跑：CREATE/ADD COLUMN IF NOT EXISTS 路径幂等
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 37').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 37)).toHaveLength(1)
      expect(tableColumns(reopened.db, 'agent_sessions')).toContain('purpose')
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  }, 60_000)

  it('v37 迁移失败时明确报错并回滚：不留下 purpose 列/链接表，修复后可继续升级', () => {
    const { dbPath } = seedV36ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v37_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 37
        BEGIN SELECT RAISE(FAIL, 'injected v37 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/agent_session_run_links_v37.*已回滚.*injected v37 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'agent_sessions')).not.toContain('purpose')
      expect(tableColumns(afterFailure, 'agent_session_run_links')).toEqual([])
      expect(migrationRows(afterFailure).some((row) => row.version === 37)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({ version: 36, name: 'scheduler_hooks_v36' })
      afterFailure.exec('DROP TRIGGER fail_v37_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 37)).toBe(true)
      expect(tableColumns(repaired.db, 'agent_sessions')).toContain('purpose')
      expect(tableColumns(repaired.db, 'agent_session_run_links')).toContain('work_dir')
    } finally {
      repaired.close()
    }
  }, 60_000)
})
