/**
 * 数据库迁移 v40 workflow_run_records_v40：
 * - 升级 v39 -> v40 前备份；
 * - 新增 workflow_runs（项目内请求幂等的唯一约束、租约登记、启动快照）与 workflow_items（状态投影）；
 * - 既有业务数据一行不少；foreign_key_check 干净；幂等；表级约束真的生效。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConfirmedPlan, RunItemSpec } from '../workflow/confirmation'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { registerWorkflowRun } from '../db/workflow-runs'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v40-migration-'))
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
  planHash: 'plan-hash-v40',
  sections: { template: 't', dependencies: 'd', modelConfig: 'm', inputs: 'i', budget: 'b', goal: 'g' }
}
const items: RunItemSpec[] = [
  { itemId: 'A', input: { greeting: '你好' } },
  { itemId: 'B', input: { greeting: '早上好' } }
]

describe('数据库迁移 v40：Workflow 运行关联与条目清单表', () => {
  it('v39 升级到 v40：备份、两张表的列与约束齐全、旧数据保留、幂等、约束生效', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const dbPath = join(makeTempDir(), 'store.sqlite')

    // 先建一个 v40 库并写入既有业务数据，再降回 v39 造出「升级前」的状态
    const before = new AdeStore(dbPath)
    before.db
      .prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('proj-v40', 'v40 迁移夹具项目', '夹具', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
    before.db
      .prepare(
        'INSERT INTO tasks (id, project_id, title, agent_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('task-v40', 'proj-v40', 'v40 迁移夹具任务', 'manager', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
    const registered = registerWorkflowRun(before, {
      id: 'proj-v40:demo-kit:abcd1234',
      projectId: 'proj-v40',
      taskId: 'task-v40',
      requestId: 'req-1',
      requestDigest: 'digest-1',
      kitId: kit.id,
      kitVersion: kit.version,
      planHash: confirmed.planHash,
      revision: 1,
      leaseOwner: 'coord_before',
      kit,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      confirmed,
      goal: '迁移夹具'
    })
    expect(registered.ok).toBe(true)
    before.close()

    // 降回 v39：删掉 v40 的两张表与迁移记录，既有业务数据保留
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('PRAGMA foreign_keys = OFF;')
      raw.exec(
        'DROP TABLE workflow_items;' +
          'DROP TABLE workflow_runs;' +
          'DELETE FROM schema_migrations WHERE version >= 40;'
      )
      raw.exec('PRAGMA foreign_keys = ON;')
      expect(migrationRows(raw).at(-1)).toEqual({ version: 39, name: 'run_stop_block_v39' })
      expect(raw.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = 'task-v40'").get()).toMatchObject({ n: 1 })
    } finally {
      raw.close()
    }

    const backupPath = dbPath + '.before-workflow-run-records-v40.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })

      // 列：运行表的任务关联、请求幂等、租约、控制意图、启动快照、时间戳齐全
      const runColumns = tableColumns(upgraded, 'workflow_runs')
      for (const column of [
        'id',
        'project_id',
        'task_id',
        'parent_run_id',
        'request_id',
        'request_digest',
        'kit_id',
        'kit_version',
        'plan_hash',
        'revision',
        'cancel_requested_at',
        'lease_owner',
        'lease_version',
        'lease_expires_at',
        'kit_json',
        'items_json',
        'model_config_json',
        'budget_json',
        'confirmed_json',
        'goal',
        'created_at',
        'updated_at'
      ]) {
        expect(runColumns, column).toContain(column)
      }
      // 列：条目表的业务键、冻结顺序、线程引用、状态投影、时间戳齐全
      const itemColumns = tableColumns(upgraded, 'workflow_items')
      for (const column of ['run_id', 'item_id', 'position', 'thread_id', 'state', 'created_at', 'updated_at']) {
        expect(itemColumns, column).toContain(column)
      }
      expect(indexNames(upgraded, 'workflow_runs')).toEqual(
        expect.arrayContaining(['idx_workflow_runs_project', 'idx_workflow_runs_task'])
      )
      expect(indexNames(upgraded, 'workflow_items')).toContain('idx_workflow_items_run')

      // 旧数据一行不少；foreign_key_check 干净
      expect(upgraded.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = 'proj-v40'").get()).toMatchObject({ n: 1 })
      expect(upgraded.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = 'task-v40'").get()).toMatchObject({ n: 1 })
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // 升级后的表能承载运行关联：登记成功，条目按冻结顺序落行
      const store = new AdeStore(dbPath)
      try {
        const registeredNow = registerWorkflowRun(store, {
          id: 'proj-v40:demo-kit:efgh5678',
          projectId: 'proj-v40',
          requestId: 'req-2',
          requestDigest: 'digest-2',
          kitId: kit.id,
          kitVersion: kit.version,
          planHash: confirmed.planHash,
          revision: 1,
          leaseOwner: 'coord_after',
          kit,
          items,
          modelConfig: null,
          budget: null,
          confirmed,
          goal: ''
        })
        expect(registeredNow.ok).toBe(true)
        expect(store.listWorkflowItems('proj-v40:demo-kit:efgh5678').map((item) => item.itemId)).toEqual(['A', 'B'])
        // 租约只登记：持有者是登记方、版本 1；这一轮没有续期与接管，所以不设到期时间
        expect(store.getWorkflowRun('proj-v40:demo-kit:efgh5678')).toMatchObject({
          leaseOwner: 'coord_after',
          leaseVersion: 1,
          leaseExpiresAt: null
        })
        // 空的 requestId 在库层就进不来：它是项目内请求幂等的业务键，不能是空串或纯空白
        const insertRunWith = (requestId: string): void => {
          store.db
            .prepare(
              `INSERT INTO workflow_runs (
                id, project_id, request_id, request_digest, kit_id, kit_version, plan_hash, revision,
                kit_json, items_json, confirmed_json, created_at, updated_at
              ) VALUES (?, ?, ?, 'digest', ?, '1.0.0', 'hash', 1, '[]', '[]', '{}', ?, ?)`
            )
            .run(
              `proj-v40:demo-kit:${requestId.length}`,
              'proj-v40',
              requestId,
              kit.id,
              '2026-12-19T00:00:00.000Z',
              '2026-12-19T00:00:00.000Z'
            )
        }
        expect(() => insertRunWith('')).toThrow(/CHECK constraint failed/)
        expect(() => insertRunWith('   ')).toThrow(/CHECK constraint failed/)
        expect(store.listWorkflowRuns({ projectId: 'proj-v40' })).toHaveLength(1)
        // 项目内请求幂等：同一（项目、requestId）第二次登记读出已有那一行，而不是写出第二行
        const again = registerWorkflowRun(store, {
          id: 'proj-v40:demo-kit:other',
          projectId: 'proj-v40',
          requestId: 'req-2',
          requestDigest: 'digest-3',
          kitId: kit.id,
          kitVersion: kit.version,
          planHash: confirmed.planHash,
          revision: 1,
          leaseOwner: 'coord_other',
          kit,
          items,
          modelConfig: null,
          budget: null,
          confirmed,
          goal: ''
        })
        expect(again).toEqual({
          ok: false,
          code: 'REQUEST_ALREADY_BOUND',
          existing: expect.objectContaining({ id: 'proj-v40:demo-kit:efgh5678', requestId: 'req-2' })
        })
        // 外键真的生效：指向不存在的项目拒绝
        expect(() =>
          registerWorkflowRun(store, {
            id: 'no-such-project:demo-kit:aaaa1111',
            projectId: 'proj-missing',
            requestId: 'req-3',
            requestDigest: 'digest-3',
            kitId: kit.id,
            kitVersion: kit.version,
            planHash: confirmed.planHash,
            revision: 1,
            leaseOwner: 'coord_x',
            kit,
            items,
            modelConfig: null,
            budget: null,
            confirmed,
            goal: ''
          })
        ).toThrow(/FOREIGN KEY constraint failed/)
        // 状态投影的取值收在六个状态里
        expect(() =>
          store.db
            .prepare(
              "INSERT INTO workflow_items (run_id, item_id, position, thread_id, state, created_at, updated_at) VALUES ('proj-v40:demo-kit:efgh5678', 'X', 9, 't', 'bogus', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')"
            )
            .run()
        ).toThrow(/CHECK constraint failed/)
      } finally {
        store.close()
      }

      // 重复执行幂等：行数不变，约束与数据不变
      const beforeCount = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(beforeCount)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    // 备份清单里有这一版：备份里没有新表，最后一条迁移是 v39，业务数据在
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(migrationRows(backup).at(-1)).toEqual({ version: 39, name: 'run_stop_block_v39' })
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_runs'").get()).toBeUndefined()
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_items'").get()).toBeUndefined()
      expect(backup.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = 'task-v40'").get()).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }
  })
})
