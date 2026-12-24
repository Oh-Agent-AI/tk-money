/**
 * 数据库迁移 v41 workflow_task_starts_v41：
 * - 升级 v40 -> v41 前备份；
 * - 新增 workflow_task_starts（工作流任务的启动记录：请求号在项目内唯一、同一任务同一内容按 attempt 区分、状态取值受控）；
 * - 既有业务数据一行不少（含 v40 的运行记录）；foreign_key_check 干净；幂等；中断后重跑不丢数据；表级约束真的生效。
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
  getWorkflowTaskStart,
  insertWorkflowTaskStart,
  listClaimingWorkflowTaskStarts,
  markWorkflowTaskStartFailed,
  markWorkflowTaskStartRegistered,
  markWorkflowTaskStartSettled
} from '../db/workflow-task-starts'
import { registerWorkflowRun } from '../db/workflow-runs'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v41-migration-'))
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
  planHash: 'plan-hash-v41',
  sections: { template: 't', dependencies: 'd', modelConfig: 'm', inputs: 'i', budget: 'b', goal: 'g' }
}
const items: RunItemSpec[] = [{ itemId: 'A', input: { greeting: '你好' } }]

/** 建一个带既有业务数据（项目、两张任务、一条 v40 运行记录）的现版库，返回库文件路径。 */
function makeCurrentDatabase(): string {
  const dbPath = join(makeTempDir(), 'store.sqlite')
  const before = new AdeStore(dbPath)
  before.db
    .prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('proj-v41', 'v41 迁移夹具项目', '夹具', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
  before.db
    .prepare(
      'INSERT INTO tasks (id, project_id, title, agent_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run('task-v41', 'proj-v41', 'v41 迁移夹具任务', 'manager', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
  // 没有执行契约的旧任务：升级前后都应原样读出
  before.db
    .prepare(
      'INSERT INTO tasks (id, project_id, title, agent_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run('task-plain', 'proj-v41', '没有执行契约的旧任务', 'research', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
  const registered = registerWorkflowRun(before, {
    id: 'proj-v41:demo-kit:abcd1234',
    projectId: 'proj-v41',
    taskId: 'task-v41',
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
  before.close()
  return dbPath
}

describe('数据库迁移 v41：工作流任务的启动记录表', () => {
  it('v40 升级到 v41：备份、表的列与索引齐全、旧数据保留、幂等、约束生效', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const dbPath = makeCurrentDatabase()

    // 降回 v40：删掉 v41 的表与迁移记录，既有业务数据（含 v40 的运行记录）保留
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('PRAGMA foreign_keys = OFF;')
      raw.exec('DROP TABLE workflow_task_starts; DELETE FROM schema_migrations WHERE version >= 41;')
      raw.exec('PRAGMA foreign_keys = ON;')
      expect(migrationRows(raw).at(-1)).toEqual({ version: 40, name: 'workflow_run_records_v40' })
      expect(scalar(raw, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v41'")).toBe(1)
      expect(scalar(raw, "SELECT COUNT(*) FROM workflow_runs WHERE id = 'proj-v41:demo-kit:abcd1234'")).toBe(1)
      expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_task_starts'").get()).toBeUndefined()
    } finally {
      raw.close()
    }

    const backupPath = dbPath + '.before-workflow-task-starts-v41.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })

      // 列：启动请求号、任务关联、内容摘要与次数、Kit 与确认快照、状态、运行关联、回写键、时间戳齐全
      expect(tableColumns(upgraded, 'workflow_task_starts')).toEqual([
        'id',
        'project_id',
        'task_id',
        'request_digest',
        'attempt',
        'kit_id',
        'kit_version',
        'plan_hash',
        'confirmed_json',
        'goal',
        'state',
        'run_id',
        'failure_reason',
        'settled_key',
        'created_at',
        'updated_at'
      ])
      expect(indexNames(upgraded, 'workflow_task_starts')).toEqual(
        expect.arrayContaining(['idx_workflow_task_starts_attempt', 'idx_workflow_task_starts_project'])
      )
      // 同一任务同一内容的第 N 次启动只能有一行：这是唯一索引
      const attemptIndex = upgraded
        .prepare("PRAGMA index_list('workflow_task_starts')")
        .all()
        .find((row) => String((row as Record<string, unknown>).name) === 'idx_workflow_task_starts_attempt') as
        | Record<string, unknown>
        | undefined
      expect(attemptIndex?.unique).toBe(1)

      // 旧数据一行不少；foreign_key_check 干净
      expect(scalar(upgraded, "SELECT COUNT(*) FROM projects WHERE id = 'proj-v41'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v41'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM tasks WHERE id = 'task-plain'")).toBe(1)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM workflow_runs WHERE id = 'proj-v41:demo-kit:abcd1234'")).toBe(1)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // 升级后的表能承载启动记录；旧任务原样读出
      const store = new AdeStore(dbPath)
      try {
        expect(store.getTask('task-plain')).toMatchObject({ title: '没有执行契约的旧任务', execution: null })
        const input = {
          projectId: 'proj-v41',
          taskId: 'task-v41',
          requestDigest: 'digest-start',
          kitId: kit.id,
          kitVersion: kit.version,
          planHash: confirmed.planHash,
          confirmed,
          goal: '迁移夹具'
        }
        const first = insertWorkflowTaskStart(store, { ...input, id: 'wfstart-1', attempt: 1 })
        expect(first.ok).toBe(true)
        expect(getWorkflowTaskStart(store, 'wfstart-1')).toMatchObject({
          taskId: 'task-v41',
          requestDigest: 'digest-start',
          attempt: 1,
          state: 'claiming',
          runId: null,
          settledKey: null
        })
        // 撞唯一约束：同一任务同一内容同一第 1 次启动第二次写入，读出已有那一行
        expect(insertWorkflowTaskStart(store, { ...input, id: 'wfstart-clash', attempt: 1 })).toEqual({
          ok: false,
          existing: expect.objectContaining({ id: 'wfstart-1' })
        })
        // 不同内容的第 1 次可以并存；同一内容第 2 次另起一行
        expect(insertWorkflowTaskStart(store, { ...input, id: 'wfstart-2', requestDigest: 'digest-other', attempt: 1 }).ok).toBe(true)
        expect(insertWorkflowTaskStart(store, { ...input, id: 'wfstart-3', attempt: 2 }).ok).toBe(true)

        // 状态推进：登记 → 标失败 → 记回写键，都能原样读回
        expect(markWorkflowTaskStartRegistered(store, 'wfstart-1', 'run-1')).toBe(true)
        expect(getWorkflowTaskStart(store, 'wfstart-1')).toMatchObject({ state: 'registered', runId: 'run-1' })
        expect(markWorkflowTaskStartSettled(store, 'wfstart-1', 'succeeded|A:completed:1')).toBe(true)
        expect(getWorkflowTaskStart(store, 'wfstart-1')?.settledKey).toBe('succeeded|A:completed:1')
        expect(markWorkflowTaskStartFailed(store, 'wfstart-1', '测试：确定性拒绝')).toBe(true)
        expect(getWorkflowTaskStart(store, 'wfstart-1')).toMatchObject({
          state: 'failed',
          failureReason: '测试：确定性拒绝'
        })
        expect(listClaimingWorkflowTaskStarts(store, 'proj-v41').map((row) => row.id)).toEqual(['wfstart-2', 'wfstart-3'])

        // 状态取值受控：三种之外进不来
        expect(() =>
          store.db
            .prepare(
              `INSERT INTO workflow_task_starts (
                id, project_id, task_id, request_digest, kit_id, kit_version, plan_hash, confirmed_json,
                state, created_at, updated_at
              ) VALUES ('wfstart-bogus', 'proj-v41', 'task-v41', 'd', 'k', '1.0.0', 'h', '{}', 'bogus', 't', 't')`
            )
            .run()
        ).toThrow(/CHECK constraint failed/)
        // 外键真的生效：指向不存在的项目或任务都拒绝
        expect(() =>
          insertWorkflowTaskStart(store, {
            ...input,
            id: 'wfstart-no-project',
            projectId: 'proj-missing',
            attempt: 4
          })
        ).toThrow(/FOREIGN KEY constraint failed/)
        expect(() =>
          insertWorkflowTaskStart(store, {
            ...input,
            id: 'wfstart-no-task',
            taskId: 'task-missing',
            attempt: 4
          })
        ).toThrow(/FOREIGN KEY constraint failed/)
      } finally {
        store.close()
      }

      // 重复执行幂等：迁移行数、索引与数据都不变
      const beforeCount = migrationRows(upgraded).length
      const beforeStarts = scalar(upgraded, 'SELECT COUNT(*) FROM workflow_task_starts')
      const beforeIndexes = indexNames(upgraded, 'workflow_task_starts').sort()
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(beforeCount)
      expect(scalar(upgraded, 'SELECT COUNT(*) FROM workflow_task_starts')).toBe(beforeStarts)
      expect(indexNames(upgraded, 'workflow_task_starts').sort()).toEqual(beforeIndexes)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    // 备份清单里有这一版：备份里没有新表，最后一条迁移是 v40，业务数据在
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(migrationRows(backup).at(-1)).toEqual({ version: 40, name: 'workflow_run_records_v40' })
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_task_starts'").get()).toBeUndefined()
      expect(scalar(backup, "SELECT COUNT(*) FROM tasks WHERE id = 'task-v41'")).toBe(1)
    } finally {
      backup.close()
    }
  })

  it('迁移中断后重跑：表已建好但迁移记录没写入，再打开不报错、不丢已写入的启动记录', () => {
    const dbPath = makeCurrentDatabase()
    const store = new AdeStore(dbPath)
    try {
      expect(
        insertWorkflowTaskStart(store, {
          id: 'wfstart-interrupted',
          projectId: 'proj-v41',
          taskId: 'task-v41',
          requestDigest: 'digest-interrupted',
          attempt: 1,
          kitId: kit.id,
          kitVersion: kit.version,
          planHash: confirmed.planHash,
          confirmed,
          goal: ''
        }).ok
      ).toBe(true)
    } finally {
      store.close()
    }
    // 模拟「DDL 已执行、迁移记录没落」就中断（库已到 v42：被删的是 v41 那一条记录，v42 在场）
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec('DELETE FROM schema_migrations WHERE version = 41;')
      expect(migrationRows(raw).map((row) => row.version)).not.toContain(41)
    } finally {
      raw.close()
    }

    const reopened = openDatabase(dbPath)
    try {
      // 中断的那条 v41 记录被补回来；在场的 v42 不受影响，也没有重复记录
      const restored = migrationRows(reopened)
      expect(restored.filter((row) => row.version === 41)).toEqual([
        { version: 41, name: 'workflow_task_starts_v41' }
      ])
      expect(restored.filter((row) => row.version === 42)).toEqual([
        { version: 42, name: 'workflow_item_outputs_v42' }
      ])
      expect(restored).toHaveLength(SCHEMA_VERSION)
      expect(scalar(reopened, "SELECT COUNT(*) FROM workflow_task_starts WHERE id = 'wfstart-interrupted'")).toBe(1)
      expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('空库：全新路径上直接建到 v41，启动记录表与索引都在', () => {
    const dbPath = join(makeTempDir(), 'fresh.sqlite')
    const fresh = openDatabase(dbPath)
    try {
      expect(migrationRows(fresh)).toHaveLength(SCHEMA_VERSION)
      expect(indexNames(fresh, 'workflow_task_starts')).toEqual(
        expect.arrayContaining(['idx_workflow_task_starts_attempt', 'idx_workflow_task_starts_project'])
      )
      expect(scalar(fresh, 'SELECT COUNT(*) FROM workflow_task_starts')).toBe(0)
    } finally {
      fresh.close()
    }
  })
})
