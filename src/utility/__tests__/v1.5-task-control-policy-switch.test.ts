/**
 * V1.5 管家任务级运行控制 §3 E 类用例：策略开关 autoReassignTasks / autoCancelTasks。
 *
 * - E1 持久化往返（经 IPC）：打开 → true、revision +1、审计 actor 为 ceo；关闭 → false。
 * - E2 默认值：没有设置记录的项目读产品默认（true）；旧记录缺键读作 true；
 *   显式关闭按存值 false；记录损坏按最小权限（false）。
 * - E3 IPC `.strict()` 没被放宽：带新键的 patch 被接受，未知键被拒绝且不写入。
 * - E5 MANAGER_ENABLE_META.impact 列出自动动作清单（含改派、取消，不删已有项）。
 * （E4 界面用例在 src/renderer/src/components/settings/v1.5-task-control-manager-settings-ui.test.ts）
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagerSettingsPatch } from '../../shared/manager-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { ManagerSettingsRevisionConflictError, updateManagerSettingsChecked } from '../bot/manager-settings-service'
import { MANAGER_ENABLE_META } from '../../renderer/src/lib/manager-settings-helpers'
import { getManagerSettings, managerSettingsKey, updateManagerSettings } from '../db/manager-policy'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'

const dirs: string[] = []
const stores: AdeStore[] = []
const runtimes: Array<{ store: AdeStore; dir: string }> = []

afterEach(() => {
  for (const { store } of runtimes.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function newStore(name: string): AdeStore {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-task-switch-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, `${name}.sqlite`))
  stores.push(store)
  return store
}

describe('E1 持久化往返（经 IPC）', () => {
  it('两个开关经 MANAGER_SETTINGS_UPDATE 打开后为 true、revision +1、审计 actor 为 ceo；关闭后为 false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-task-ipc-'))
    dirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    runtimes.push({ store: runtime.store, dir })
    const store = runtime.store
    const projectId = store.createProject({ name: '任务开关往返项目', category: 'SaaS' }).id

    const opened = await runtime.handleRequest({
      id: 'open-task-switches',
      method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
      params: {
        projectId,
        expectedRevision: 0,
        patch: { policy: { autoReassignTasks: true, autoCancelTasks: true } }
      }
    })
    expect(opened.ok).toBe(true)
    expect(opened.result).toMatchObject({
      revision: 1,
      lastModifiedBy: 'ceo',
      settings: { revision: 1, policy: { autoReassignTasks: true, autoCancelTasks: true } }
    })
    expect(getManagerSettings(store, projectId).policy.autoReassignTasks).toBe(true)
    expect(getManagerSettings(store, projectId).policy.autoCancelTasks).toBe(true)

    const auditRows = store
      .listAuditLogs(projectId, 500)
      .filter((row) => row.action === 'manager.settings_updated')
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]!.actor).toBe('ceo')

    const closed = await runtime.handleRequest({
      id: 'close-task-switches',
      method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
      params: {
        projectId,
        expectedRevision: 1,
        patch: { policy: { autoReassignTasks: false, autoCancelTasks: false } }
      }
    })
    expect(closed.ok).toBe(true)
    expect(closed.result).toMatchObject({
      revision: 2,
      settings: { policy: { autoReassignTasks: false, autoCancelTasks: false } }
    })
    expect(getManagerSettings(store, projectId).policy.autoReassignTasks).toBe(false)
    expect(getManagerSettings(store, projectId).policy.autoCancelTasks).toBe(false)
  })
})

describe('E2 默认值', () => {
  it('新项目默认 true；旧记录缺键读作 true；显式关闭按存值；损坏记录按最小权限 false', () => {
    const store = newStore('task-switch-defaults')
    const projectId = store.createProject({ name: '任务开关默认项目', category: 'SaaS' }).id
    expect(getManagerSettings(store, projectId).policy.autoReassignTasks).toBe(true)
    expect(getManagerSettings(store, projectId).policy.autoCancelTasks).toBe(true)

    // 旧版本写出的设置没有这两个键：缺键读作 true（CEO 当时没有机会表态），其余键严格按存值
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        managerSettingsKey(projectId),
        JSON.stringify({
          enabled: true,
          revision: 3,
          updatedAt: '2026-01-01T00:00:00.000Z',
          policy: { autoDispatchApprovedTasks: true, maxRecoveryAttempts: 2 }
        }),
        '2026-01-01T00:00:00.000Z'
      )
    const legacy = getManagerSettings(store, projectId)
    expect(legacy.policy.autoDispatchApprovedTasks).toBe(true)
    expect(legacy.policy.maxRecoveryAttempts).toBe(2)
    expect(legacy.policy.autoReassignTasks).toBe(true)
    expect(legacy.policy.autoCancelTasks).toBe(true)

    // 对照：显式关闭过的项目按存值读回 false
    updateManagerSettings(store, projectId, { policy: { autoReassignTasks: false } })
    const closedReassign = getManagerSettings(store, projectId)
    expect(closedReassign.policy.autoReassignTasks).toBe(false)
    expect(closedReassign.policy.autoCancelTasks).toBe(true)

    // 记录损坏：整体回落最小权限，这两个键也是 false
    const brokenProject = store.createProject({ name: '损坏记录项目', category: 'SaaS' }).id
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(managerSettingsKey(brokenProject), '{这不是合法 JSON', '2026-01-01T00:00:00.000Z')
    const broken = getManagerSettings(store, brokenProject)
    expect(broken.enabled).toBe(false)
    expect(broken.policy.autoReassignTasks).toBe(false)
    expect(broken.policy.autoCancelTasks).toBe(false)
    expect(broken.policy).toEqual({
      ...DEFAULT_MANAGER_POLICY,
      autoTeamMemberLifecycle: false,
      autoConfirmPlan: false,
      autoReassignTasks: false,
      autoCancelTasks: false
    })
  })
})

describe('E3 IPC 校验', () => {
  it('带新键的 patch 被接受；未知键仍被 .strict() 拒绝且不写入', () => {
    const store = newStore('task-switch-strict')
    const projectId = store.createProject({ name: '任务开关校验项目', category: 'SaaS' }).id

    const accepted = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoReassignTasks: true, autoCancelTasks: false } },
      { expectedRevision: 0, actor: 'ceo' }
    )
    expect(accepted.revision).toBe(1)
    expect(accepted.settings.policy.autoReassignTasks).toBe(true)
    expect(accepted.settings.policy.autoCancelTasks).toBe(false)

    expect(() =>
      updateManagerSettingsChecked(
        store,
        projectId,
        // 未知键在 IPC 边界是任意 JSON：类型层断言绕过，由 zod .strict() 在运行时拒绝
        { policy: { autoReassignTasks: true, noSuchPolicyKey: true } } as ManagerSettingsPatch,
        { expectedRevision: 1, actor: 'ceo' }
      )
    ).toThrowError(/noSuchPolicyKey/)
    expect(getManagerSettings(store, projectId).revision).toBe(1)
    expect(getManagerSettings(store, projectId).policy.autoCancelTasks).toBe(false)

    // 旧版本提交仍按 RevisionConflict 拒绝，行为不变
    expect(() =>
      updateManagerSettingsChecked(
        store,
        projectId,
        { policy: { autoCancelTasks: true } },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrowError(ManagerSettingsRevisionConflictError)
  })
})

describe('E5 启用说明列出自动动作', () => {
  it('MANAGER_ENABLE_META.impact 列出改派与取消，且不删已有动作', () => {
    const impact = MANAGER_ENABLE_META.impact
    // 已有项不删
    for (const existing of ['派发', '重排', '复审', '恢复', '组队']) {
      expect(impact).toContain(existing)
    }
    // 本包加在末尾的两个动作
    expect(impact).toContain('改派任务')
    expect(impact).toContain('取消任务')
  })
})
