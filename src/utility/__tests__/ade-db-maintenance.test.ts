/** REL-09：数据库备份/校验/恢复（含 v36→v37 升级后的回滚）与 CLI 安全确认。 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

interface MaintModule {
  backupDatabase(options: { dbPath: string; outPath: string; now?: Date }): {
    outPath: string
    sha256: string
    bytes: number
  }
  verifyDatabase(dbPath: string): {
    ok: boolean
    schemaVersion: number | null
    problems: string[]
    foreignKeyViolations: unknown[]
    sha256: string | null
  }
  restoreDatabase(options: {
    dbPath: string
    fromPath: string
    now?: Date
  }): {
    safetyBackupPath: string | null
    safetyBackup: { sha256: string } | null
    verified: { ok: boolean; schemaVersion: number | null }
  }
}

let cachedModule: Promise<MaintModule> | null = null
function loadMaintenance(): Promise<MaintModule> {
  if (!cachedModule) {
    const scriptPath = resolve(process.cwd(), 'scripts', 'ade-db-maintenance.mjs')
    cachedModule = import(pathToFileURL(scriptPath).href) as Promise<MaintModule>
  }
  return cachedModule
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-db-maint-'))
  tempDirs.push(dir)
  return dir
}

function projectNames(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath)
  try {
    return (
      db.prepare('SELECT name FROM projects ORDER BY name ASC').all() as Array<Record<string, unknown>>
    ).map((row) => String(row.name))
  } finally {
    db.close()
  }
}

function downgradeToV36(dbPath: string): void {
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
  } finally {
    raw.close()
  }
}

describe('REL-09 数据库维护：备份、校验、安全恢复', () => {
  it('VACUUM INTO 备份可校验；恢复前自动留安全备份，恢复后回到备份时数据', async () => {
    const maint = await loadMaintenance()
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const backupPath = join(dir, 'backup.sqlite')

    const store = new AdeStore(dbPath)
    try {
      store.createProject({ name: '备份前项目', category: 'SaaS' })
    } finally {
      store.close()
    }

    const backup = maint.backupDatabase({ dbPath, outPath: backupPath })
    expect(backup.outPath).toBe(backupPath)
    expect(backup.bytes).toBeGreaterThan(0)
    expect(backup.sha256).toMatch(/^[0-9a-f]{64}$/)
    // 不覆盖已有备份
    expect(() => maint.backupDatabase({ dbPath, outPath: backupPath })).toThrow()

    const verifiedBackup = maint.verifyDatabase(backupPath)
    expect(verifiedBackup.ok).toBe(true)
    expect(verifiedBackup.schemaVersion).toBe(SCHEMA_VERSION)
    expect(verifiedBackup.foreignKeyViolations).toEqual([])

    // 备份之后继续写入数据
    const later = new AdeStore(dbPath)
    try {
      later.createProject({ name: '备份后项目', category: 'SaaS' })
    } finally {
      later.close()
    }
    expect(projectNames(dbPath)).toEqual(['备份前项目', '备份后项目'])

    const restored = maint.restoreDatabase({
      dbPath,
      fromPath: backupPath,
      now: new Date('2026-12-18T10:00:00.000Z')
    })
    expect(restored.verified.ok).toBe(true)
    expect(restored.verified.schemaVersion).toBe(SCHEMA_VERSION)
    expect(restored.safetyBackupPath).toBeTruthy()
    expect(existsSync(restored.safetyBackupPath as string)).toBe(true)
    const safetyCheck = maint.verifyDatabase(restored.safetyBackupPath as string)
    expect(safetyCheck.ok).toBe(true)
    // 目标库回到备份时状态，安全备份保留恢复前的数据
    expect(projectNames(dbPath)).toEqual(['备份前项目'])
    expect(projectNames(restored.safetyBackupPath as string)).toEqual(['备份前项目', '备份后项目'])
  })

  it('拒绝损坏备份：目标库保持不变且不生成安全备份', async () => {
    const maint = await loadMaintenance()
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const corruptPath = join(dir, 'corrupt.sqlite')
    const store = new AdeStore(dbPath)
    try {
      store.createProject({ name: '保持项目', category: 'SaaS' })
    } finally {
      store.close()
    }
    writeFileSync(corruptPath, 'not a sqlite database', 'utf8')
    const beforeVerify = maint.verifyDatabase(corruptPath)
    expect(beforeVerify.ok).toBe(false)

    expect(() => maint.restoreDatabase({ dbPath, fromPath: corruptPath })).toThrow(/备份校验失败/)
    expect(projectNames(dbPath)).toEqual(['保持项目'])
    expect(existsSync(`${dbPath}.before-restore-`)).toBe(false)
  })

  it('v36→v37 升级后的回滚：用升级前快照恢复回 v36，再次打开可重新升级到 v37', async () => {
    const maint = await loadMaintenance()
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const v36Snapshot = join(dir, 'v36-snapshot.sqlite')

    const store = new AdeStore(dbPath)
    let sessionId = ''
    try {
      const project = store.createProject({ name: 'v36 项目', category: 'SaaS' })
      sessionId = store.createAgentSession({
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'panel'
      }).id
    } finally {
      store.close()
    }
    downgradeToV36(dbPath)
    expect(maint.verifyDatabase(dbPath).schemaVersion).toBe(36)
    maint.backupDatabase({ dbPath, outPath: v36Snapshot })

    // 重新打开触发 v36 → v37 自动迁移与迁移前自动备份
    const upgraded = openDatabase(dbPath)
    try {
      const columns = (
        upgraded.prepare('PRAGMA table_info(agent_sessions)').all() as Array<Record<string, unknown>>
      ).map((row) => String(row.name))
      expect(columns).toContain('purpose')
      expect(upgraded.prepare('SELECT purpose FROM agent_sessions WHERE id = ?').get(sessionId)).toMatchObject({
        purpose: 'interactive'
      })
    } finally {
      upgraded.close()
    }
    expect(existsSync(`${dbPath}.before-agent-session-links-v37.sqlite`)).toBe(true)
    expect(maint.verifyDatabase(dbPath).schemaVersion).toBe(SCHEMA_VERSION)

    // 用升级前快照回滚到 v36
    const rolledBack = maint.restoreDatabase({
      dbPath,
      fromPath: v36Snapshot,
      now: new Date('2026-12-18T10:30:00.000Z')
    })
    expect(rolledBack.verified.ok).toBe(true)
    expect(rolledBack.verified.schemaVersion).toBe(36)
    expect(rolledBack.safetyBackupPath).toBeTruthy()
    expect(maint.verifyDatabase(rolledBack.safetyBackupPath as string).schemaVersion).toBe(SCHEMA_VERSION)

    // 回滚后的 v36 库再次打开仍可正常升级到 v37，旧会话数据保留
    const reUpgraded = openDatabase(dbPath)
    try {
      expect(reUpgraded.prepare('SELECT id FROM agent_sessions WHERE id = ?').get(sessionId)).toBeTruthy()
    } finally {
      reUpgraded.close()
    }
    expect(maint.verifyDatabase(dbPath).schemaVersion).toBe(SCHEMA_VERSION)
  })

  it('CLI：restore 未带 --yes 拒绝执行；verify 对合法库 exit 0', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const backupPath = join(dir, 'backup.sqlite')
    const scriptPath = resolve(process.cwd(), 'scripts', 'ade-db-maintenance.mjs')
    const store = new AdeStore(dbPath)
    try {
      store.createProject({ name: 'CLI 项目', category: 'SaaS' })
    } finally {
      store.close()
    }
    const backupRun = spawnSync(
      process.execPath,
      [scriptPath, 'backup', '--db', dbPath, '--out', backupPath],
      { encoding: 'utf8' }
    )
    expect(backupRun.status).toBe(0)
    const verifyRun = spawnSync(process.execPath, [scriptPath, 'verify', '--db', backupPath], {
      encoding: 'utf8'
    })
    expect(verifyRun.status).toBe(0)
    expect(verifyRun.stdout).toContain('校验通过')
    const refused = spawnSync(
      process.execPath,
      [scriptPath, 'restore', '--db', dbPath, '--from', backupPath],
      { encoding: 'utf8' }
    )
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('--yes')
  })
})
