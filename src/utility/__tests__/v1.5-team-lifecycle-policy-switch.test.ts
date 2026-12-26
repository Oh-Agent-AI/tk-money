/**
 * V1.5 管家组队能力可见化 §3 B 类用例：接通策略开关 autoTeamMemberLifecycle。
 *
 * - B1 持久化往返：经 IPC（runtime.handleRequest / MANAGER_SETTINGS_UPDATE）打开开关后
 *   重新读取为 true，revision +1，审计 actor 为 ceo；关闭后为 false。
 * - B2 默认值：新项目读取为 true（V1.5 能力默认解锁）；旧数据（JSON 里没有这个键）缺键读作 true；显式关闭读回 false。
 * - B3 端到端：设置里真实打开（不用 resolveManagerPolicy override 注入）后，执行器对
 *   合法 team_member_invite 返回 applied，team_members 多一行 kind='agent' 且 active，
 *   回执 memberId 非空。
 * - B4 开关关着：同一动作被拒，回执 reason 含「autoTeamMemberLifecycle 关闭」，
 *   data.manualRoutes 存在，且没有任何成员行。
 * - B5 开关打开但其余门禁原样：Manager 关闭 / Runtime 不可用 / 预算不足三个各一条，
 *   都不建成员——打开开关没有绕过任何一道既有门禁。
 * - B7 IPC：带这个键的 patch 被接受；带未知键的 patch 仍被 .strict() 拒绝。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ManagerActionEnvelope,
  ManagerActionProposal,
  ManagerActionReceipt
} from '../../shared/manager-contracts'
import type { TeamMemberInviteResult } from '../../shared/manager-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { ManagerSettingsPatch } from '../../shared/manager-contracts'
import { bindManagerActionProposal } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { ManagerSettingsRevisionConflictError, updateManagerSettingsChecked } from '../bot/manager-settings-service'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { getManagerSettings, managerSettingsKey, updateManagerSettings } from '../db/manager-policy'
import { listTeamMembers } from '../db/team-collaboration'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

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
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-team-switch-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, `${name}.sqlite`))
  stores.push(store)
  return store
}

/** B3–B5 共用：合法的邀请动作信封（targetRef=项目 id、expectedVersion=0，与执行器预检一致） */
function inviteEnvelope(projectId: string, actionId: string, displayName: string): ManagerActionEnvelope {
  const proposal: ManagerActionProposal = {
    actionId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: 'CEO 要求分析视频，邀请研究成员',
    action: {
      kind: 'team_member_invite',
      payload: { displayName, role: 'research', runtimeId: 'cli_codex', mode: 'discuss' }
    }
  }
  return bindManagerActionProposal(projectId, proposal)
}

function inviteData(receipt: ManagerActionReceipt): TeamMemberInviteResult {
  expect(receipt.data).toBeTruthy()
  return receipt.data as TeamMemberInviteResult
}

function agentMemberRows(store: AdeStore, projectId: string) {
  return listTeamMembers(store, projectId).filter((member) => member.kind === 'agent')
}

function settingsAuditRows(store: AdeStore, projectId: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === 'manager.settings_updated')
}

describe('B1 持久化往返（经 IPC）', () => {
  it('MANAGER_SETTINGS_UPDATE 打开开关后重新读取为 true、revision +1、审计 actor 为 ceo；关闭后为 false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-team-ipc-'))
    dirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    runtimes.push({ store: runtime.store, dir })
    const store = runtime.store
    const projectId = store.createProject({ name: '开关往返项目', category: 'SaaS' }).id

    const opened = await runtime.handleRequest({
      id: 'open-switch',
      method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
      params: {
        projectId,
        expectedRevision: 0,
        patch: { policy: { autoTeamMemberLifecycle: true } }
      }
    })
    expect(opened.ok).toBe(true)
    expect(opened.result).toMatchObject({
      revision: 1,
      lastModifiedBy: 'ceo',
      settings: { revision: 1, policy: { autoTeamMemberLifecycle: true } }
    })
    // 重新读取（持久化）与再走一次 IPC 读取都为 true
    expect(getManagerSettings(store, projectId).policy.autoTeamMemberLifecycle).toBe(true)
    const reread = await runtime.handleRequest({
      id: 'reread',
      method: IPC_CHANNELS.MANAGER_SETTINGS_GET,
      params: { projectId }
    })
    expect(reread.ok).toBe(true)
    expect(reread.result).toMatchObject({ settings: { policy: { autoTeamMemberLifecycle: true } } })

    // 审计 actor 为 ceo
    const auditRows = settingsAuditRows(store, projectId)
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]!.actor).toBe('ceo')

    const closed = await runtime.handleRequest({
      id: 'close-switch',
      method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
      params: {
        projectId,
        expectedRevision: 1,
        patch: { policy: { autoTeamMemberLifecycle: false } }
      }
    })
    expect(closed.ok).toBe(true)
    expect(closed.result).toMatchObject({ revision: 2, settings: { policy: { autoTeamMemberLifecycle: false } } })
    expect(getManagerSettings(store, projectId).policy.autoTeamMemberLifecycle).toBe(false)
    expect(settingsAuditRows(store, projectId)).toHaveLength(2)
  })
})

describe('B2 默认值', () => {
  it('新项目读取为 true（默认解锁）；旧设置 JSON 缺这个键也读作 true；显式关闭读回 false', () => {
    const store = newStore('default-true')
    const projectId = store.createProject({ name: '默认开启项目', category: 'SaaS' }).id
    // V1.5 能力默认解锁 §2.1：autoTeamMemberLifecycle 与其余开关一样默认开启
    expect(getManagerSettings(store, projectId).policy.autoTeamMemberLifecycle).toBe(true)

    // 旧版本写出的设置没有 autoTeamMemberLifecycle 键：缺键读作 true（CEO 当时没有机会表态），其余键严格按存值
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        managerSettingsKey(projectId),
        JSON.stringify({
          enabled: true,
          revision: 4,
          updatedAt: '2026-01-01T00:00:00.000Z',
          policy: { autoDispatchApprovedTasks: true, maxRecoveryAttempts: 2 }
        }),
        '2026-01-01T00:00:00.000Z'
      )
    const legacy = getManagerSettings(store, projectId)
    expect(legacy.enabled).toBe(true)
    expect(legacy.policy.autoDispatchApprovedTasks).toBe(true)
    expect(legacy.policy.maxRecoveryAttempts).toBe(2)
    expect(legacy.policy.autoTeamMemberLifecycle).toBe(true)

    // 对照：显式关闭过的项目按存值读回 false，不随默认值翻转
    updateManagerSettings(store, projectId, { policy: { autoTeamMemberLifecycle: false } })
    expect(getManagerSettings(store, projectId).policy.autoTeamMemberLifecycle).toBe(false)
  })
})

describe('B3/B4/B5 执行器端到端', () => {
  function setupProject(store: AdeStore): string {
    const projectId = store.createProject({
      name: '端到端开关项目',
      category: 'SaaS',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 1500
    }).id
    seedPassedMemberDeliveryTest(store, 'cli_codex')
    // 与 v15-05d-d5-e03 相同的费用前提：订阅授权覆盖 cli_codex
    confirmCostAuthorization(store, {
      projectId,
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex', 'cli_agy'],
      extraSpendCapUsd: 0,
      subscriptionSource: 'v15-team-switch-plan',
      subscriptionDailyCallLimit: 50
    })
    return projectId
  }

  it('B3 设置里真实打开开关后，合法邀请 applied，team_members 多一行 kind=agent 且 active，memberId 非空', async () => {
    const store = newStore('b3-applied')
    const projectId = setupProject(store)
    // 不用 resolveManagerPolicy override 注入：策略完全来自持久化设置
    updateManagerSettings(store, projectId, { enabled: true, policy: { autoTeamMemberLifecycle: true } })
    const persistedPolicy = getManagerSettings(store, projectId).policy
    expect(persistedPolicy.autoTeamMemberLifecycle).toBe(true)

    const before = agentMemberRows(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: persistedPolicy })
    const receipt = await tool.execute(inviteEnvelope(projectId, 'act-b3-invite', 'video-analyst'))

    expect(receipt.status).toBe('applied')
    const data = inviteData(receipt)
    expect(data.memberId).not.toBe('')
    expect(data.disposition).toBe('created')
    const after = agentMemberRows(store, projectId)
    expect(after).toHaveLength(before.length + 1)
    const member = after.find((row) => row.id === data.memberId)
    expect(member).toBeTruthy()
    expect(member!.status).toBe('active')
    expect(member!.displayName).toBe('video-analyst')
  })

  it('B4 开关关着：同一动作被拒，reason 含 autoTeamMemberLifecycle 关闭，data.manualRoutes 存在，无成员行', async () => {
    const store = newStore('b4-denied')
    const projectId = setupProject(store)
    // 默认解锁后开关默认开启：这个行为只在 CEO 显式关闭时成立（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, projectId, { enabled: true, policy: { autoTeamMemberLifecycle: false } })
    const persistedPolicy = getManagerSettings(store, projectId).policy
    expect(persistedPolicy.autoTeamMemberLifecycle).toBe(false)

    const before = agentMemberRows(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: persistedPolicy })
    const receipt = await tool.execute(inviteEnvelope(projectId, 'act-b4-denied', '不该出现的成员'))

    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('autoTeamMemberLifecycle 关闭')
    const data = receipt.data as { manualRoutes?: Array<{ action: string }> } | undefined
    expect(data?.manualRoutes).toBeTruthy()
    expect(data!.manualRoutes!.map((route) => route.action)).toContain('manual_invite')
    expect(agentMemberRows(store, projectId)).toHaveLength(before.length)
  })

  it('B5 开关打开但其余门禁原样：Manager 关闭 / Runtime 不可用 / 预算不足都不建成员', async () => {
    // 5a Manager 关闭（TEAM_MANAGER_AUTO_DISABLED）
    const managerOffStore = newStore('b5-manager-off')
    const managerOffProject = setupProject(managerOffStore)
    updateManagerSettings(managerOffStore, managerOffProject, {
      enabled: false,
      policy: { autoTeamMemberLifecycle: true }
    })
    const managerOffPolicy = getManagerSettings(managerOffStore, managerOffProject).policy
    const managerOffTool = createManagerActionTool({
      store: managerOffStore,
      projectId: managerOffProject,
      policy: managerOffPolicy
    })
    const managerOffReceipt = await managerOffTool.execute(
      inviteEnvelope(managerOffProject, 'act-b5-manager-off', 'Manager关闭成员')
    )
    expect(managerOffReceipt.status).toBe('approval_required')
    const managerOffData = managerOffReceipt.data as { reasonCode?: string }
    expect(managerOffData.reasonCode).toBe('TEAM_MANAGER_AUTO_DISABLED')
    expect(agentMemberRows(managerOffStore, managerOffProject)).toEqual([])

    // 5b Runtime 不可用（TEAM_RUNTIME_UNAVAILABLE）：默认探测在测试进程里没有 cli_codex 缓存时可用，
    //    这里直接注入不可用的 lifecycle 端口模拟「Runtime 待配置」的宿主观测
    const runtimeOffStore = newStore('b5-runtime-off')
    const runtimeOffProject = setupProject(runtimeOffStore)
    updateManagerSettings(runtimeOffStore, runtimeOffProject, {
      enabled: true,
      policy: { autoTeamMemberLifecycle: true }
    })
    const runtimeOffPolicy = getManagerSettings(runtimeOffStore, runtimeOffProject).policy
    const runtimeOffTool = createManagerActionTool({
      store: runtimeOffStore,
      projectId: runtimeOffProject,
      policy: runtimeOffPolicy,
      teamMemberLifecyclePorts: {
        runtimeAvailability: () => ({ available: false, reason: 'Runtime cli_codex 未安装（测试观测）' })
      }
    })
    const runtimeOffReceipt = await runtimeOffTool.execute(
      inviteEnvelope(runtimeOffProject, 'act-b5-runtime-off', 'Runtime缺失成员')
    )
    expect(runtimeOffReceipt.status).toBe('approval_required')
    const runtimeOffData = runtimeOffReceipt.data as { reasonCode?: string }
    expect(runtimeOffData.reasonCode).toBe('TEAM_RUNTIME_UNAVAILABLE')
    expect(agentMemberRows(runtimeOffStore, runtimeOffProject)).toEqual([])

    // 5c 预算不足（COST_CAP_ZERO）：按量付费上限为 0 且邀请带预估费用
    const budgetStore = newStore('b5-budget')
    const budgetProject = budgetStore.createProject({
      name: '预算不足项目',
      category: 'SaaS',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 1500
    }).id
    confirmCostAuthorization(budgetStore, {
      projectId: budgetProject,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0,
      perCallCapUsd: 0.5,
      perCallCapEvidenceRef: '外部强制单次上限'
    })
    updateManagerSettings(budgetStore, budgetProject, {
      enabled: true,
      policy: { autoTeamMemberLifecycle: true }
    })
    const budgetPolicy = getManagerSettings(budgetStore, budgetProject).policy
    const budgetTool = createManagerActionTool({ store: budgetStore, projectId: budgetProject, policy: budgetPolicy })
    const proposal: ManagerActionProposal = {
      actionId: 'act-b5-budget',
      targetRef: budgetProject,
      expectedVersion: 0,
      reason: '预算不足时也不该建成员',
      action: {
        kind: 'team_member_invite',
        payload: {
          displayName: '预算不足成员',
          runtimeId: 'cli_codex',
          mode: 'discuss',
          estimatedCostUsd: 0.5
        }
      }
    }
    const budgetReceipt = await budgetTool.execute(bindManagerActionProposal(budgetProject, proposal))
    expect(budgetReceipt.status).toBe('approval_required')
    const budgetData = budgetReceipt.data as { reasonCode?: string }
    expect(budgetData.reasonCode).toBe('COST_CAP_ZERO')
    expect(agentMemberRows(budgetStore, budgetProject)).toEqual([])
  })
})

describe('B7 IPC 校验', () => {
  it('带 autoTeamMemberLifecycle 的 patch 被接受；带未知键的 patch 仍被 .strict() 拒绝', () => {
    const store = newStore('b7-strict')
    const projectId = store.createProject({ name: 'IPC 校验项目', category: 'SaaS' }).id

    const accepted = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoTeamMemberLifecycle: true } },
      { expectedRevision: 0, actor: 'ceo' }
    )
    expect(accepted.revision).toBe(1)
    expect(accepted.settings.policy.autoTeamMemberLifecycle).toBe(true)

    expect(() =>
      updateManagerSettingsChecked(
        store,
        projectId,
        // 未知键在 IPC 边界是任意 JSON：类型层断言绕过，由 zod .strict() 在运行时拒绝
        { policy: { autoTeamMemberLifecycle: false, noSuchPolicyKey: true } } as ManagerSettingsPatch,
        { expectedRevision: 1, actor: 'ceo' }
      )
    ).toThrowError(/noSuchPolicyKey/)
    // 校验失败不写入：版本与取值都不变
    expect(getManagerSettings(store, projectId).revision).toBe(1)
    expect(getManagerSettings(store, projectId).policy.autoTeamMemberLifecycle).toBe(true)
  })

  it('旧版本提交仍按 RevisionConflict 拒绝，行为不变', () => {
    const store = newStore('b7-conflict')
    const projectId = store.createProject({ name: '冲突项目', category: 'SaaS' }).id
    updateManagerSettings(store, projectId, { enabled: true })
    expect(() =>
      updateManagerSettingsChecked(
        store,
        projectId,
        { policy: { autoTeamMemberLifecycle: true } },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrowError(ManagerSettingsRevisionConflictError)
  })
})
