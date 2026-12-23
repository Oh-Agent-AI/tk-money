/**
 * 数据库迁移 v39 run_stop_block_v39：
 * - 升级 v38 -> v39 前备份；
 * - AgentRun 新增停止阻断事实列；
 * - 回填：任务带未核实停止阻断文案的最新 Run；active scope(run_id 非空) 关联的 Run 与 held 租约；
 * - run_id 为空的 v38 遗留 scope/held 租约保持不阻断释放（兼容旧执行/测试夹具）；
 * - 幂等与 foreign_key_check。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import {
  claimWorkerResourceLease,
  createWorkerScope
} from '../db/worker-collaboration'
import {
  cleanupStopGateFixtures,
  createStopGateFixture
} from './helpers/stop-gate-fixture'

const LEGACY_REASON =
  '升级前遗留 active scope + held 租约：停止/崩溃后的执行状态未核实，需人工对账'

afterEach(() => {
  cleanupStopGateFixtures()
})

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

describe('数据库迁移 v39：AgentRun 停止阻断事实与遗留 active scope 回填', () => {
  it('v38 升级到 v39：备份、新列、回填各场景、runId=null 遗留不阻断、幂等', () => {
    expect(SCHEMA_VERSION).toBe(55)
    const fx = createStopGateFixture()
    const t0 = '2026-12-18T01:00:00.000Z'

    // 场景 A：任务 blockedReason 为未核实停止阻断，只回填该任务最新的 Run
    const taskA = fx.createLinkedTask('v39 任务文案回填最新 Run')
    const olderRun = fx.store.createAgentRun({
      taskId: taskA.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'failed'
    })
    const latestRun = fx.store.createAgentRun({
      taskId: taskA.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'failed'
    })
    fx.store.db
      .prepare('UPDATE agent_runs SET started_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', olderRun.id)
    fx.store.transitionTask({
      taskId: taskA.id,
      toStatus: 'needs_you',
      actor: 'user',
      reason: '停止未确认（timeout）：v39 迁移回填测试'
    })

    // 场景 B：active scope 关联了 Run 且持有 held 租约 -> Run 与租约都回填阻断
    const taskB = fx.createLinkedTask('v39 遗留 active scope 关联 Run')
    const runB = fx.store.createAgentRun({
      taskId: taskB.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'failed'
    })
    const scopeB = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: taskB.id,
      workerId: 'worker-v39-run-backfill',
      workspaceDir: join(fx.dir, 'ws-v39-b'),
      runId: runB.id,
      now: t0
    })
    const leaseBClaim = claimWorkerResourceLease(fx.store, {
      scopeId: scopeB.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:v39-b',
      now: t0
    })
    expect(leaseBClaim.acquired).toBe(true)
    if (!leaseBClaim.acquired) throw new Error('unexpected lease claim failure')
    expect(fx.store.getAgentRun(runB.id)?.stopBlockedReason ?? null).toBeNull()

    // 场景 C：run_id 为空的 v38 遗留 active scope + held 租约保持不阻断释放
    const taskC = fx.createLinkedTask('v39 旧夹具 runId=null')
    const scopeC = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: taskC.id,
      workerId: 'worker-v39-legacy-null',
      workspaceDir: join(fx.dir, 'ws-v39-c'),
      now: t0
    })
    const leaseCClaim = claimWorkerResourceLease(fx.store, {
      scopeId: scopeC.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:v39-c',
      now: t0
    })
    expect(leaseCClaim.acquired).toBe(true)
    if (!leaseCClaim.acquired) throw new Error('unexpected lease claim failure')

    fx.store.close()

    // 降回 v38：删掉 v39 新增列与迁移记录，保留既有业务数据
    const raw = new DatabaseSync(fx.dbPath)
    try {
      raw.exec('PRAGMA foreign_keys = OFF;')
      raw.exec(
        'ALTER TABLE agent_runs DROP COLUMN stop_blocked_reason;' +
          'ALTER TABLE agent_runs DROP COLUMN stop_blocked_at;' +
          'DELETE FROM schema_migrations WHERE version >= 39;'
      )
      raw.exec('PRAGMA foreign_keys = ON;')
      expect(tableColumns(raw, 'agent_runs')).not.toContain('stop_blocked_reason')
      expect(tableColumns(raw, 'agent_runs')).not.toContain('stop_blocked_at')
      expect(migrationRows(raw).at(-1)).toEqual({
        version: 38,
        name: 'worker_lease_stop_gate_v38'
      })
    } finally {
      raw.close()
    }

    const backupPath = fx.dbPath + '.before-run-stop-block-v39.sqlite'
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(fx.dbPath)
    try {
      const rows = migrationRows(upgraded)
      expect(rows).toHaveLength(SCHEMA_VERSION)
      expect(rows.at(-1)).toEqual({ version: 55, name: 'session_ownership_and_associations_v55' })
      const columns = tableColumns(upgraded, 'agent_runs')
      expect(columns).toContain('stop_blocked_reason')
      expect(columns).toContain('stop_blocked_at')
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      const taskARow = upgraded
        .prepare('SELECT blocked_reason, updated_at FROM tasks WHERE id = ?')
        .get(taskA.id) as Record<string, unknown>
      const olderRow = upgraded
        .prepare('SELECT stop_blocked_reason, stop_blocked_at FROM agent_runs WHERE id = ?')
        .get(olderRun.id) as Record<string, unknown>
      expect(olderRow.stop_blocked_reason).toBeNull()
      expect(olderRow.stop_blocked_at).toBeNull()
      const latestRow = upgraded
        .prepare('SELECT stop_blocked_reason, stop_blocked_at FROM agent_runs WHERE id = ?')
        .get(latestRun.id) as Record<string, unknown>
      expect(latestRow.stop_blocked_reason).toBe(String(taskARow.blocked_reason))
      expect(latestRow.stop_blocked_at).toBe(String(taskARow.updated_at))

      const runBRow = upgraded
        .prepare('SELECT stop_blocked_reason, stop_blocked_at FROM agent_runs WHERE id = ?')
        .get(runB.id) as Record<string, unknown>
      expect(runBRow.stop_blocked_reason).toBe(LEGACY_REASON)
      expect(runBRow.stop_blocked_at).toBeTruthy()

      const leaseBRow = upgraded
        .prepare(
          'SELECT release_blocked_reason, release_blocked_at FROM collab_resource_leases WHERE id = ?'
        )
        .get(leaseBClaim.lease.id) as Record<string, unknown>
      expect(leaseBRow.release_blocked_reason).toBe(LEGACY_REASON)
      expect(leaseBRow.release_blocked_at).toBeTruthy()

      const leaseCRow = upgraded
        .prepare(
          'SELECT release_blocked_reason, release_blocked_at FROM collab_resource_leases WHERE id = ?'
        )
        .get(leaseCClaim.lease.id) as Record<string, unknown>
      expect(leaseCRow.release_blocked_reason).toBeNull()
      expect(leaseCRow.release_blocked_at).toBeNull()
      const scopeCRow = upgraded
        .prepare('SELECT status, run_id FROM collab_worker_scopes WHERE id = ?')
        .get(scopeC.id) as Record<string, unknown>
      expect(scopeCRow.status).toBe('active')
      expect(scopeCRow.run_id).toBeNull()

      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
      const columnsAfter = tableColumns(upgraded, 'agent_runs')
      expect(columnsAfter.filter((col) => col === 'stop_blocked_reason')).toHaveLength(1)
      expect(columnsAfter.filter((col) => col === 'stop_blocked_at')).toHaveLength(1)
      expect(
        (
          upgraded
            .prepare('SELECT stop_blocked_reason FROM agent_runs WHERE id = ?')
            .get(runB.id) as Record<string, unknown>
        ).stop_blocked_reason
      ).toBe(LEGACY_REASON)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'agent_runs')).not.toContain('stop_blocked_reason')
      expect(tableColumns(backup, 'agent_runs')).not.toContain('stop_blocked_at')
      expect(migrationRows(backup).at(-1)).toEqual({
        version: 38,
        name: 'worker_lease_stop_gate_v38'
      })
      expect(
        backup.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE id = ?').get(latestRun.id)
      ).toMatchObject({ n: 1 })
    } finally {
      backup.close()
    }
  })
})
