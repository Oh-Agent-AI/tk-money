import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ActualCostInput } from '../../shared/contracts'
import { recordActualCost } from '../db/actual-costs'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-manager-cost-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): Array<{ name: string; notnull: number }> {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map(
    (row) => ({ name: String(row.name), notnull: Number(row.notnull) })
  )
}

describe('MGR-07/M-S11 成本未知与零区分（SPEC V1.1 §9.3）', () => {
  it('未提供 costUsd 时运行成本为 null（库里也是 NULL），显式 0 才是 0', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '成本未知测试', category: '推广' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '内容'
      })

      const unknown = store.createAgentRun({ taskId: task.id, status: 'running' })
      expect(unknown.costUsd).toBeNull()
      const rawUnknown = store.db
        .prepare('SELECT cost_usd, actual_cost_recorded FROM agent_runs WHERE id = ?')
        .get(unknown.id) as Record<string, unknown>
      expect(rawUnknown.cost_usd).toBeNull()
      expect(rawUnknown.actual_cost_recorded).toBe(0)

      const explicitZero = store.createAgentRun({ taskId: task.id, costUsd: 0 })
      expect(explicitZero.costUsd).toBe(0)
      const rawZero = store.db
        .prepare('SELECT cost_usd FROM agent_runs WHERE id = ?')
        .get(explicitZero.id) as Record<string, unknown>
      expect(rawZero.cost_usd).toBe(0)

      expect(store.updateAgentRun(unknown.id, { costUsd: 0 }).costUsd).toBe(0)
      expect(store.updateAgentRun(unknown.id, { costUsd: null }).costUsd).toBeNull()
      // 不传 costUsd 的更新保持未知，不会顺手写成 0
      expect(store.updateAgentRun(unknown.id, { status: 'succeeded' }).costUsd).toBeNull()
      expect(store.listAgentRuns(task.id).find((run) => run.id === unknown.id)?.costUsd).toBeNull()
    } finally {
      store.close()
    }
  })

  it('从 null 起算的真实成本登记能正常累加，未知本身不会被当作 0 或漏记', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '真实成本登记', category: '推广' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '内容'
      })
      const run = store.createAgentRun({ taskId: task.id, status: 'succeeded' })
      expect(run.costUsd).toBeNull()
      const input: ActualCostInput = {
        projectId: project.id,
        taskId: task.id,
        runId: run.id,
        provider: '供应商',
        category: 'production',
        amount: 2.5,
        currency: 'USD',
        source: 'manual',
        occurredAt: new Date(Date.now() - 1000).toISOString(),
        evidenceRef: 'unknown-cost-invoice'
      }
      recordActualCost(store, input)
      const updated = store.getAgentRun(run.id)!
      expect(updated.costUsd).toBe(2.5)
      expect(updated.actualCostRecorded).toBe(true)
    } finally {
      store.close()
    }
  })

  it('v24 旧库升到 v25：旧的未知 0 还原为 NULL，真实成本、外键、索引与重试链保持', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    expect(SCHEMA_VERSION).toBe(70)

    let projectId = ''
    let taskId = ''
    let unknownId = ''
    let recordedId = ''
    let retryId = ''
    let billedId = ''
    const first = new AdeStore(dbPath)
    try {
      projectId = first.createProject({ name: 'v24 成本迁移', category: '推广' }).id
      taskId = first.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '历史运行'
      }).id
      unknownId = first.createAgentRun({ taskId, status: 'failed' }).id
      recordedId = first.createAgentRun({ taskId, status: 'succeeded' }).id
      first.updateAgentRun(recordedId, { costUsd: 5 })
      first.db.prepare('UPDATE agent_runs SET actual_cost_recorded = 1 WHERE id = ?').run(recordedId)

      retryId = first.createAgentRun({ taskId, retryOfRunId: recordedId, status: 'succeeded' }).id
      first.updateAgentRun(retryId, { costUsd: 9 })

      billedId = first.createAgentRun({ taskId, status: 'succeeded' }).id
      recordActualCost(first, {
        projectId,
        taskId,
        runId: billedId,
        provider: '供应商',
        category: 'production',
        amount: 2,
        currency: 'USD',
        source: 'manual',
        occurredAt: new Date(Date.now() - 1000).toISOString(),
        evidenceRef: 'v24-cost-invoice'
      })
    } finally {
      first.close()
    }

    // 把 agent_runs 还原成 v24 的 NOT NULL DEFAULT 0 结构：未知成本用 0 表示、没有记录的标记为 0。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('PRAGMA foreign_keys = OFF')
      raw.exec(`
        CREATE TABLE agent_runs_v24 (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          agent_role TEXT NOT NULL,
          triggered_by TEXT NOT NULL DEFAULT 'user',
          status TEXT NOT NULL DEFAULT 'queued',
          input_version TEXT,
          summary TEXT,
          artifact_ids_json TEXT NOT NULL DEFAULT '[]',
          error_message TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          retry_of_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          runtime_id TEXT NOT NULL DEFAULT 'local_builtin',
          model_used TEXT,
          log_path TEXT,
          actual_cost_recorded INTEGER NOT NULL DEFAULT 0,
          prompt_references_json TEXT
        );
        INSERT INTO agent_runs_v24 (
          id, task_id, project_id, agent_role, triggered_by, status, input_version, summary,
          artifact_ids_json, error_message, cost_usd, retry_of_run_id, started_at, finished_at,
          runtime_id, model_used, log_path, actual_cost_recorded, prompt_references_json
        )
        SELECT id, task_id, project_id, agent_role, triggered_by, status, input_version, summary,
               artifact_ids_json, error_message, COALESCE(cost_usd, 0), retry_of_run_id,
               started_at, finished_at, runtime_id, model_used, log_path,
               actual_cost_recorded, prompt_references_json
          FROM agent_runs;
        DROP TABLE agent_runs;
        ALTER TABLE agent_runs_v24 RENAME TO agent_runs;
        CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id, started_at);
        DELETE FROM schema_migrations WHERE version >= 25;
      `)
      expect(tableColumns(raw, 'agent_runs').find((column) => column.name === 'cost_usd')?.notnull).toBe(1)
      expect(
        (raw.prepare('SELECT cost_usd FROM agent_runs WHERE id = ?').get(unknownId) as { cost_usd: number })
          .cost_usd
      ).toBe(0)
    } finally {
      raw.close()
    }
    expect(existsSync(dbPath + '.before-agent-run-cost-v25.sqlite')).toBe(false)

    const upgraded = new AdeStore(dbPath)
    try {
      expect(
        upgraded.db.prepare('SELECT name FROM schema_migrations WHERE version = 25').get()
      ).toMatchObject({ name: 'agent_run_cost_unknown_v25' })
      expect(tableColumns(upgraded.db, 'agent_runs').find((column) => column.name === 'cost_usd')?.notnull).toBe(0)
      expect(upgraded.getAgentRun(unknownId)?.costUsd).toBeNull()
      expect(upgraded.getAgentRun(recordedId)).toMatchObject({ costUsd: 5, actualCostRecorded: true })
      expect(upgraded.getAgentRun(retryId)).toMatchObject({
        costUsd: 9,
        retryOfRunId: recordedId
      })
      expect(upgraded.getAgentRun(billedId)).toMatchObject({ costUsd: 2, actualCostRecorded: true })
      const entry = upgraded.db
        .prepare('SELECT run_id FROM cost_entries WHERE evidence_ref = ?')
        .get('v24-cost-invoice') as Record<string, unknown>
      expect(entry.run_id).toBe(billedId)
      expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 })
      const indexes = (
        upgraded.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_runs' ORDER BY name"
          )
          .all() as Array<Record<string, unknown>>
      ).map((row) => String(row.name))
      expect(indexes).toEqual(expect.arrayContaining(['idx_agent_runs_task', 'idx_agent_runs_project']))
      expect(
        Number((upgraded.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n)
      ).toBe(SCHEMA_VERSION)
      // 新的写入语义：未提供成本不再写 0
      const fresh = upgraded.createAgentRun({ taskId, status: 'running' })
      expect(fresh.costUsd).toBeNull()
    } finally {
      upgraded.close()
    }
    expect(existsSync(dbPath + '.before-agent-run-cost-v25.sqlite')).toBe(true)

    // 重复打开幂等
    const reopened = new DatabaseSync(dbPath)
    try {
      expect(
        Number((reopened.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n)
      ).toBe(SCHEMA_VERSION)
      expect(tableColumns(reopened, 'agent_runs').find((column) => column.name === 'cost_usd')?.notnull).toBe(0)
    } finally {
      reopened.close()
    }
  }, 20_000)
})
