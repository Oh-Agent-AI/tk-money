/** 数据库迁移 v38 worker_lease_stop_gate_v38：v37 升级、备份、既有租约数据保留、幂等与失败回滚。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import { claimWorkerResourceLease, createWorkerScope } from '../db/worker-collaboration'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v38-migration-'))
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

function orderContent(): WorkOrderProposalContent {
  return {
    title: 'v38 迁移工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '保留既有租约数据并增加停止阻断列。' },
    intent: { summary: 'v38 迁移测试', expectedOutcome: '租约数据保留' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交一份可核验的报告',
        required: true,
        method: '本地研究与写作',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'report.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

function seedV37ThenDowngrade(): {
  dbPath: string
  leaseId: string
  leaseToken: string
  scopeId: string
} {
  const dir = makeTempDir()
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  let leaseId = ''
  let leaseToken = ''
  let scopeId = ''
  try {
    const project = store.createProject({ name: 'v38 历史项目', category: 'SaaS' })
    const created = createWorkOrderProposal(store, {
      projectId: project.id,
      content: orderContent()
    })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision
    })
    confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'v38-init'
    })
    const task = store.createTask({
      projectId: project.id,
      title: 'v37 就存在的任务',
      agentRole: 'coordinator'
    })
    linkTask(store, {
      taskId: task.id,
      orderId: created.order.id,
      purpose: 'direct',
      criterionIds: ['report']
    })
    const scope = createWorkerScope(store, {
      orderId: created.order.id,
      taskId: task.id,
      workerId: 'worker-v38',
      workspaceDir: join(dir, 'workers', 'v38'),
      now: '2026-12-17T01:00:00.000Z'
    })
    scopeId = scope.id
    const claimed = claimWorkerResourceLease(store, {
      scopeId: scope.id,
      resourceKind: 'publish_target',
      resourceKey: 'target-v38',
      now: '2026-12-17T01:00:01.000Z'
    })
    expect(claimed.acquired).toBe(true)
    if (!claimed.acquired) throw new Error('unexpected lease failure')
    leaseId = claimed.lease.id
    leaseToken = claimed.lease.leaseToken
  } finally {
    store.close()
  }

  // 降回 v37：删掉 v38 新增列与迁移记录，保留既有 scope/lease 数据。
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec(`
      ALTER TABLE collab_resource_leases DROP COLUMN release_blocked_reason;
      ALTER TABLE collab_resource_leases DROP COLUMN release_blocked_at;
      DELETE FROM schema_migrations WHERE version >= 38;
    `)
    raw.exec('PRAGMA foreign_keys = ON;')
    expect(tableColumns(raw, 'collab_resource_leases')).not.toContain('release_blocked_reason')
    expect(tableColumns(raw, 'collab_resource_leases')).not.toContain('release_blocked_at')
    expect(migrationRows(raw).at(-1)).toEqual({
      version: 37,
      name: 'agent_session_run_links_v37'
    })
  } finally {
    raw.close()
  }
  return { dbPath, leaseId, leaseToken, scopeId }
}

describe('数据库迁移 v38：停止未核实时的租约释放阻断列', () => {
  it('v37 升级到 v38：备份、新增列、既有租约保留；删 v38 记录重跑幂等', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const { dbPath, leaseId, leaseToken, scopeId } = seedV37ThenDowngrade()
    const backupPath = dbPath + '.before-worker-lease-stop-gate-v38.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      const columns = tableColumns(upgraded, 'collab_resource_leases')
      expect(columns).toContain('release_blocked_reason')
      expect(columns).toContain('release_blocked_at')
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      // 既有租约保留且新列为空（默认不阻断释放）
      expect(
        upgraded
          .prepare(
            'SELECT scope_id, lease_token, status, release_blocked_reason, release_blocked_at FROM collab_resource_leases WHERE id = ?'
          )
          .get(leaseId)
      ).toMatchObject({
        scope_id: scopeId,
        lease_token: leaseToken,
        status: 'held',
        release_blocked_reason: null,
        release_blocked_at: null
      })

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'collab_resource_leases')).not.toContain('release_blocked_reason')
      expect(migrationRows(backup).at(-1)).toEqual({
        version: 37,
        name: 'agent_session_run_links_v37'
      })
      expect(
        backup.prepare('SELECT COUNT(*) AS n FROM collab_resource_leases WHERE id = ?').get(leaseId)
      ).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }

    // 删除 v38 迁移记录后重跑：ADD COLUMN IF NOT EXISTS 路径幂等
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('DELETE FROM schema_migrations WHERE version = 38').run()
    } finally {
      raw.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(migrationRows(reopened.db).filter((row) => row.version === 38)).toHaveLength(1)
      const columns = tableColumns(reopened.db, 'collab_resource_leases')
      expect(columns.filter((col) => col === 'release_blocked_reason')).toHaveLength(1)
      expect(columns.filter((col) => col === 'release_blocked_at')).toHaveLength(1)
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('v38 迁移失败时明确报错并回滚：不留下新列，修复后可继续升级', () => {
    const { dbPath, leaseId } = seedV37ThenDowngrade()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TRIGGER fail_v38_record BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 38
        BEGIN SELECT RAISE(FAIL, 'injected v38 failure'); END;
      `)
    } finally {
      raw.close()
    }

    expect(() => new AdeStore(dbPath)).toThrow(/worker_lease_stop_gate_v38.*已回滚.*injected v38 failure/s)
    const afterFailure = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(afterFailure, 'collab_resource_leases')).not.toContain('release_blocked_reason')
      expect(tableColumns(afterFailure, 'collab_resource_leases')).not.toContain('release_blocked_at')
      expect(migrationRows(afterFailure).some((row) => row.version === 38)).toBe(false)
      expect(migrationRows(afterFailure).at(-1)).toEqual({
        version: 37,
        name: 'agent_session_run_links_v37'
      })
      afterFailure.exec('DROP TRIGGER fail_v38_record;')
    } finally {
      afterFailure.close()
    }

    const repaired = new AdeStore(dbPath)
    try {
      expect(migrationRows(repaired.db).some((row) => row.version === 38)).toBe(true)
      expect(tableColumns(repaired.db, 'collab_resource_leases')).toContain('release_blocked_reason')
      expect(repaired.db.prepare('SELECT COUNT(*) AS n FROM collab_resource_leases WHERE id = ?').get(leaseId)).toMatchObject({ n: 1 })
    } finally {
      repaired.close()
    }
  })
})
