/**
 * 数据库迁移 v42 workflow_item_outputs_v42：
 * - 升级 v41 -> v42 前备份；
 * - 新增 workflow_item_outputs（工作流条目输出的运行交付表：(run, item, output_key) 唯一、
 *   摘要与字节数受控、asset 回填可空）；
 * - 既有业务数据一行不少（含 v41 的运行与启动记录）；foreign_key_check 干净；幂等；
 *   中断后重跑不丢数据；表级约束真的生效。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConfirmedPlan, RunItemSpec } from '../workflow/confirmation'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import {
  listWorkflowItemOutputs,
  listWorkflowItemOutputsOfItem,
  linkWorkflowItemOutputAsset,
  persistWorkflowItemOutputs,
  registerWorkflowRun
} from '../db/workflow-runs'
import { insertWorkflowTaskStart } from '../db/workflow-task-starts'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v42-migration-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare('PRAGMA table_info(' + table + ')').all() as Array<Record<string, unknown>>).map(
    (row) => String(row.name)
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
  return (
    db.prepare('PRAGMA index_list(' + table + ')').all() as Array<Record<string, unknown>>
  ).map((row) => String(row.name))
}

function scalar(db: DatabaseSync, sql: string): number {
  return Number(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0])
}

/** 存储层用到的最小 Kit 快照与确认快照；迁移测试只关心它们能被原样存取。 */
const kit: WorkflowKit = {
  id: 'demo-kit',
  version: '0.1.0',
  inputs: { greeting: 'string' },
  steps: [],
  outputs: { text: 'line.text' },
  acceptance: { required: ['text'], mustPass: [] }
}
const confirmed: ConfirmedPlan = {
  kitId: kit.id,
  kitVersion: kit.version,
  planHash: 'plan-hash-v42',
  sections: { template: 't', dependencies: 'd', modelConfig: 'm', inputs: 'i', budget: 'b', goal: 'g' }
}
const items: RunItemSpec[] = [{ itemId: 'A', input: { greeting: '你好' } }]

/** 建一个带既有业务数据（项目、任务、v40 运行记录、v41 启动记录）的现版库，返回库文件路径。 */
function makeCurrentDatabase(): string {
  const dbPath = join(makeTempDir(), 'store.sqlite')
  const before = new AdeStore(dbPath)
  before.db
    .prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('proj-v42', 'v42 迁移夹具项目', '夹具', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
  before.db
    .prepare(
      'INSERT INTO tasks (id, project_id, title, agent_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run('task-v42', 'proj-v42', 'v42 迁移夹具任务', 'manager', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
  const registered = registerWorkflowRun(before, {
    id: 'proj-v42:demo-kit:abcd1234',
    projectId: 'proj-v42',
    taskId: 'task-v42',
    requestId: 'req-1',
    requestDigest: 'digest-1',
    kitId: kit.id,
    kitVersion: kit.version,
    planHash: confirmed.planHash,
    revision: 1,
    leaseOwner: 'coord_before',
    kit,
    items,
    modelConfig: null,
    budget: null,
    confirmed,
    goal: '迁移夹具'
  })
  expect(registered.ok).toBe(true)
  expect(
    insertWorkflowTaskStart(before, {
      id: 'wfstart-v42',
      projectId: 'proj-v42',
      taskId: 'task-v42',
      requestDigest: 'digest-1',
      attempt: 1,
      kitId: kit.id,
      kitVersion: kit.version,
      planHash: confirmed.planHash,
      confirmed,
      goal: '迁移夹具'
    }).ok
  ).toBe(true)
  before.close()
  return dbPath
}

describe('数据库迁移 v42：工作流条目输出表（运行交付）', () => {
  it('v41 升级到 v42：备份、表的列与索引齐全、旧数据保留、幂等、约束生效', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const dbPath = makeCurrentDatabase()

    // 降回 v41：删掉 v42 的表与迁移记录，既有业务数据（含 v41 的运行与启动记录）保留
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('PRAGMA foreign_keys = OFF;')
      raw.exec('DROP TABLE workflow_item_outputs; DELETE FROM schema_migrations WHERE version >= 42;')
      raw.exec('PRAGMA foreign_keys = ON;')
      expect(migrationRows(raw).at(-1)).toEqual({ version: 41, name: 'workflow_task_starts_v41' })
      expect(scalar(raw, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v42'")).toBe(1)
      expect(scalar(raw, "SELECT COUNT(*) FROM workflow_runs WHERE id = 'proj-v42:demo-kit:abcd1234'")).toBe(1)
      expect(scalar(raw, "SELECT COUNT(*) FROM workflow_task_starts WHERE id = 'wfstart-v42'")).toBe(1)
      expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_item_outputs'").get()).toBeUndefined()
    } finally {
      raw.close()
    }

    const backupPath = dbPath + '.before-workflow-item-outputs-v42.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })

      // 列：运行与条目、修订、输出键、端口 Schema、摘要与字节数、规范化值、资产回填、时间戳齐全
      expect(tableColumns(upgraded, 'workflow_item_outputs')).toEqual([
        'run_id',
        'revision',
        'item_id',
        'output_key',
        'port_schema',
        'sha256',
        'byte_length',
        'value_json',
        'asset_id',
        'asset_version',
        'created_at',
        'updated_at'
      ])
      expect(indexNames(upgraded, 'workflow_item_outputs')).toEqual(
        expect.arrayContaining([
          'idx_workflow_item_outputs_run',
          'idx_workflow_item_outputs_asset'
        ])
      )
      // 同一（运行、条目、输出键）只能有一行：这是唯一索引
      const uniqueIndex = upgraded
        .prepare("PRAGMA index_list('workflow_item_outputs')")
        .all()
        .find(
          (row) =>
            !['idx_workflow_item_outputs_run', 'idx_workflow_item_outputs_asset'].includes(
              String((row as Record<string, unknown>).name)
            ) && Number((row as Record<string, unknown>).unique) === 1
        ) as Record<string, unknown> | undefined
      expect(uniqueIndex).toBeDefined()

      // 旧数据一行不少；foreign_key_check 干净
      expect(scalar(upgraded, "SELECT COUNT(*) FROM projects WHERE id = 'proj-v42'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v42'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM workflow_runs WHERE id = 'proj-v42:demo-kit:abcd1234'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM workflow_task_starts WHERE id = 'wfstart-v42'")).toBe(1)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // 升级后的表能承载条目输出；写入、幂等重放、冲突、资产回填、按运行与条目读出
      const store = new AdeStore(dbPath)
      try {
        const runId = 'proj-v42:demo-kit:abcd1234'
        const first = persistWorkflowItemOutputs(store, runId, 1, 'A', [
          { outputKey: 'text', portSchema: 'string', sha256: 'a'.repeat(64), byteLength: 12, valueJson: '"你好，世界。"' }
        ])
        expect(first).toEqual({ written: ['text'], unchanged: [] })
        expect(listWorkflowItemOutputs(store, runId)).toHaveLength(1)
        expect(listWorkflowItemOutputsOfItem(store, runId, 'A')[0]).toMatchObject({
          outputKey: 'text',
          portSchema: 'string',
          assetId: null,
          assetVersion: null
        })
        // 同一候选重放：摘要一致时跳过，不写第二行
        const replay = persistWorkflowItemOutputs(store, runId, 1, 'A', [
          { outputKey: 'text', portSchema: 'string', sha256: 'a'.repeat(64), byteLength: 12, valueJson: '"你好，世界。"' }
        ])
        expect(replay).toEqual({ written: [], unchanged: ['text'] })
        expect(listWorkflowItemOutputs(store, runId)).toHaveLength(1)
        // 同键不同摘要：冲突，定位到条目与输出键
        expect(() =>
          persistWorkflowItemOutputs(store, runId, 1, 'A', [
            { outputKey: 'text', portSchema: 'string', sha256: 'b'.repeat(64), byteLength: 9, valueJson: '"别的"' }
          ])
        ).toThrow(/条目 A 输出「text」/)
        // 资产回填：只写没有关联的行；已有关联的行重放不覆盖。外键指向真实资产行
        const asset = store.createAsset({
          projectId: 'proj-v42',
          taskId: 'task-v42',
          kind: 'text',
          filePath: '/tmp/v42-fixture-report.txt',
          sha256: 'f'.repeat(64)
        })
        expect(linkWorkflowItemOutputAsset(store, runId, 'A', 'text', asset.id, 1)).toBe(true)
        const second = store.createAsset({
          projectId: 'proj-v42',
          taskId: 'task-v42',
          kind: 'text',
          filePath: '/tmp/v42-fixture-report-2.txt',
          sha256: '0'.repeat(64)
        })
        expect(linkWorkflowItemOutputAsset(store, runId, 'A', 'text', second.id, 2)).toBe(false)
        expect(listWorkflowItemOutputsOfItem(store, runId, 'A')[0]).toMatchObject({ assetId: asset.id, assetVersion: 1 })
        // 外键真的生效：指向不存在的运行或资产都拒绝
        expect(() =>
          persistWorkflowItemOutputs(store, 'run-missing', 1, 'A', [
            { outputKey: 'text', portSchema: 'string', sha256: 'c'.repeat(64), byteLength: 1, valueJson: '"x"' }
          ])
        ).toThrow(/FOREIGN KEY constraint failed/)
        expect(() =>
          store.db
            .prepare(
              `INSERT INTO workflow_item_outputs (
                run_id, revision, item_id, output_key, port_schema, sha256, byte_length, value_json,
                asset_id, asset_version, created_at, updated_at
              ) VALUES ('proj-v42:demo-kit:abcd1234', 1, 'A', 'other', 'string', 'd', 1, '"x"', 'ast-missing', 1, 't', 't')`
            )
            .run()
        ).toThrow(/FOREIGN KEY constraint failed/)
      } finally {
        store.close()
      }

      // 重复执行幂等：迁移行数、索引与数据都不变
      const beforeCount = migrationRows(upgraded).length
      const beforeOutputs = scalar(upgraded, 'SELECT COUNT(*) FROM workflow_item_outputs')
      const beforeIndexes = indexNames(upgraded, 'workflow_item_outputs').sort()
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(beforeCount)
      expect(scalar(upgraded, 'SELECT COUNT(*) FROM workflow_item_outputs')).toBe(beforeOutputs)
      expect(indexNames(upgraded, 'workflow_item_outputs').sort()).toEqual(beforeIndexes)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    // 备份清单里有这一版：备份里没有新表，最后一条迁移是 v41，业务数据在
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(migrationRows(backup).at(-1)).toEqual({ version: 41, name: 'workflow_task_starts_v41' })
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_item_outputs'").get()).toBeUndefined()
      expect(scalar(backup, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v42'")).toBe(1)
    } finally {
      backup.close()
    }
  })

  it('迁移中断后重跑：表已建好但迁移记录没写入，再打开不报错、不丢已写入的条目输出', () => {
    const dbPath = makeCurrentDatabase()
    const store = new AdeStore(dbPath)
    try {
      expect(
        persistWorkflowItemOutputs(store, 'proj-v42:demo-kit:abcd1234', 1, 'A', [
          { outputKey: 'text', portSchema: 'string', sha256: 'e'.repeat(64), byteLength: 12, valueJson: '"中断前的输出"' }
        ]).written
      ).toEqual(['text'])
    } finally {
      store.close()
    }
    // 模拟「DDL 已执行、迁移记录没落」就中断
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('DELETE FROM schema_migrations WHERE version = 42;')
      expect(migrationRows(raw).at(-1)?.version).toBe(55)
    } finally {
      raw.close()
    }

    const reopened = openDatabase(dbPath)
    try {
      expect(migrationRows(reopened).at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      expect(scalar(reopened, 'SELECT COUNT(*) FROM workflow_item_outputs')).toBe(1)
      expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('空库：全新路径上直接建到 v42，条目输出表与索引都在', () => {
    const dbPath = join(makeTempDir(), 'fresh.sqlite')
    const fresh = openDatabase(dbPath)
    try {
      expect(migrationRows(fresh)).toHaveLength(SCHEMA_VERSION)
      expect(indexNames(fresh, 'workflow_item_outputs')).toEqual(
        expect.arrayContaining(['idx_workflow_item_outputs_run', 'idx_workflow_item_outputs_asset'])
      )
      expect(scalar(fresh, 'SELECT COUNT(*) FROM workflow_item_outputs')).toBe(0)
    } finally {
      fresh.close()
    }
  })
})
