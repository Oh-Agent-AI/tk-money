/**
 * V1.5 Manager 能力默认解锁 §3 用例。
 *
 * 凡是「默认项目」，用例里不出现任何启用 Manager 或打开策略开关的步骤：
 * 默认值只来自「没有 manager_settings 记录」这一事实（规格 §2.1）。
 *
 * - A 默认值与读取规则（含 IPC 与显式关闭对照）。
 * - B 最小权限回落（损坏记录、policy 容器非法、enabled 非法、DEFAULT_MANAGER_POLICY 基底）。
 * - C 门禁与护栏（费用、调度器、派发/复审/恢复/新增任务、受保护操作、组队、显式关闭对照）。
 * - D 行为变化（Manager 回合、事件入队、成员回报确认、补确认、全项目处理、显式关闭对照）。
 * - E4 宿主核对说明逐字钉死为默认解锁规格 §2.2 原文（界面渲染断言在 renderer 用例里）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduleTrigger } from '../../shared/scheduler-contracts'
import type { RuntimeBinding, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  DEFAULT_MANAGER_POLICY,
  MANAGER_ERROR_CODES,
  type ManagerActionEnvelope,
  type ManagerActionProposal,
  type ManagerPolicy,
  type ManagerTurn
} from '../../shared/manager-contracts'
import type { ManagerPlanItem, PlanPatch } from '../../shared/manager-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { authorizeManagerAction, resolveManagerPolicy } from '../bot/manager-policy'
import { bindManagerActionProposal } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { evaluateProjectIdle } from '../bot/project-idle'
import { createBotRuntime } from '../bot/runtime'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { listActualCosts } from '../db/actual-costs'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import {
  createMemberWorkTurn,
  finishMemberWorkTurn,
  getMemberWorkTurn,
  memberTurnFinishedEventId,
  replayUnconfirmedMemberWorkTurns
} from '../db/member-work-turns'
import { enqueueManagerEvent, getManagerEvent } from '../db/manager-events'
import { emitManagerDomainEvent } from '../db/manager-event-emit'
import {
  DEFAULT_MANAGER_ENABLED,
  DEFAULT_MAX_ADDITIONAL_TASKS,
  DEFAULT_MAX_RECOVERY_ATTEMPTS,
  defaultManagerPolicy,
  getManagerSettings,
  managerSettingsKey,
  updateManagerSettings
} from '../db/manager-policy'
import { bindTaskReviewCandidates, qualityReworkLimitReason } from '../db/task-quality'
import { listTeamMembers } from '../db/team-collaboration'
import { createSchedule, type CreateScheduleInput } from '../db/scheduler'
import { runSchedulerTick } from '../scheduler/service'
import { AdeStore } from '../db/store'
import { MEMBER_CLAIM_HOST_NOTE } from '../bot/creation-claim'
import { createUtilityRuntime } from '../index'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'

const dirs: string[] = []
const stores: AdeStore[] = []
let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'v15-manager-defaults-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function track(store: AdeStore): AdeStore {
  stores.push(store)
  return store
}

/** 默认项目：只创建项目与费用前提，绝不写 manager_settings 记录（费用授权不是能力开关，规格 §2.4.1） */
function defaultProject(store: AdeStore, name = '默认解锁项目'): string {
  const project = store.createProject({
    name,
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  confirmCostAuthorization(store, {
    projectId: project.id,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
  return project.id
}

/** 不写费用授权的项目：V1.5 默认放开后读取为默认授权；需要「被拒」前提的用例再显式撤销 */
function plainProject(store: AdeStore, name = '默认费用项目'): string {
  return store.createProject({ name, category: 'SaaS', budgetDailyUsd: 50, budgetMonthlyUsd: 500 }).id
}

function minimalPolicy(): ManagerPolicy {
  // 计划自动确认（V1.5）同样按最小权限回落：损坏/无效记录不放宽（plan-auto-confirm 规格 §2.1）
  // 任务级改派/取消（V1.5 运行控制）同理：损坏/无效记录一律 false（task-control 规格 §2.4）
  // 管家写记忆（V1.5）同理：损坏/无效记录一律 false（manager-memory-write 规格 §2.1）
  return {
    ...DEFAULT_MANAGER_POLICY,
    autoTeamMemberLifecycle: false,
    autoConfirmPlan: false,
    autoReassignTasks: false,
    autoCancelTasks: false,
    autoWriteMemory: false,
    autoCreateLightweightTasks: false
    // maxConcurrentTaskRuns 随基底为 1（蜂群调度包 B）
  }
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project' as const,
  updatedAt: new Date().toISOString()
}

function bindRole(store: AdeStore, projectId: string, role: 'coordinator' | 'research' = 'coordinator'): void {
  store.setRuntimeBinding({ agentRole: role, runtimeId: 'cli_codex', projectId })
}

/** 记录每次提示词的模型桩 */
function cliScript(script: ManagerTurn[], prompts: string[] = []): typeof runStructuredCli {
  let index = 0
  return (async (request: { prompt: string }) => {
    prompts.push(request.prompt)
    const turn = script[Math.min(index, script.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'stub-model' }
  }) as unknown as typeof runStructuredCli
}

function envelopeFor(
  projectId: string,
  actionId: string,
  action: ManagerActionEnvelope['action'],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  const proposal: ManagerActionProposal = {
    actionId,
    targetRef: overrides.targetRef ?? projectId,
    expectedVersion: overrides.expectedVersion ?? 0,
    reason: '默认解锁用例',
    action
  }
  return bindManagerActionProposal(projectId, proposal)
}

/** 直接插入一行 agent 成员（成员回合夹具用） */
function insertAgentMember(store: AdeStore, projectId: string, id: string, displayName: string): void {
  const now = new Date().toISOString()
  store.db
    .prepare(
      "INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at) VALUES (?, ?, 'agent', ?, 'research', 'active', ?, ?)"
    )
    .run(id, projectId, displayName, now, now)
}

function agentMemberRows(store: AdeStore, projectId: string) {
  return listTeamMembers(store, projectId).filter((member) => member.kind === 'agent')
}

function settingsAuditRows(store: AdeStore, projectId: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === 'manager.settings_updated')
}

function planItem(key: string, overrides: Partial<ManagerPlanItem> = {}): ManagerPlanItem {
  return {
    key,
    title: key,
    deliverable: '可核验交付',
    description: key,
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericDocumentExecution(),
    executorSupported: true,
    ...overrides
  }
}

/** 预排必需质检并确认计划（C8 用）：review 卡 required 作用于 develop，目标带候选进入 review */
function createConfirmedWithReview(store: AdeStore, projectId: string, dir: string): { target: Task; reviewer: Task } {
  bindRole(store, projectId)
  const preview = buildPlanPreviewFromManagerProposal({
    store,
    projectId,
    proposal: {
      summary: '预排质检',
      items: [
        planItem('review', {
          reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true, checkDefinitionId: 'defaults-v1', checkIds: ['delivery'] }
        }),
        planItem('develop')
      ]
    }
  })
  expect(preview.items.map((entry) => entry.key)).toEqual(['review', 'develop'])
  confirmPlan(store, { previewToken: preview.previewToken, projectId })
  const tasks = store.listTasks(projectId)
  const target = tasks.find((task) => task.title === 'develop')!
  const reviewer = tasks.find((task) => task.title === 'review')!
  expect(reviewer.reviewTarget).toMatchObject({ targetTaskId: target.id, required: true })
  const run = store.createAgentRun({ taskId: target.id, projectId: target.projectId, status: 'succeeded' })
  const path = join(dir, 'candidate.txt')
  writeFileSync(path, 'candidate')
  const asset = store.createAsset({
    projectId: target.projectId,
    taskId: target.id,
    runId: run.id,
    kind: 'document',
    filePath: path,
    sha256: 'candidate-sha',
    verificationStatus: 'verified'
  })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(asset.id, target.id)
  bindTaskReviewCandidates(store, target.id)
  return { target: store.getTask(target.id)!, reviewer }
}

// ==================== A. 默认值与读取规则 ====================

describe('A 默认值与读取规则', () => {
  it('A1 新项目（无记录）读到启用、六开关全开、上限 3/20、revision 0；IPC 读到 true', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    const settings = getManagerSettings(store, projectId)
    expect(settings.enabled).toBe(true)
    expect(settings.policy).toEqual(defaultManagerPolicy())
    expect(settings.policy.autoDispatchApprovedTasks).toBe(true)
    expect(settings.policy.autoReprioritizePendingTasks).toBe(true)
    expect(settings.policy.autoReviewInternalDeliveries).toBe(true)
    expect(settings.policy.autoRecoverFailedTasks).toBe(true)
    expect(settings.policy.autoTeamMemberLifecycle).toBe(true)
    expect(settings.policy.maxRecoveryAttempts).toBe(DEFAULT_MAX_RECOVERY_ATTEMPTS)
    expect(settings.policy.maxAdditionalTasks).toBe(DEFAULT_MAX_ADDITIONAL_TASKS)
    expect(settings.revision).toBe(0)
    expect(settings.updatedAt).toBe('')
    expect(DEFAULT_MANAGER_ENABLED).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), 'v15-defaults-ipc-'))
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const ipcProject = runtime.store.createProject({ name: 'IPC 默认项目', category: 'SaaS' })
      const enabled = await runtime.handleRequest({
        id: 'enabled-get',
        method: IPC_CHANNELS.PROJECT_MANAGER_ENABLED_GET,
        params: { projectId: ipcProject.id }
      })
      expect(enabled.ok).toBe(true)
      expect(enabled.result).toBe(true)
      // 默认值不需要写任何设置行
      expect(
        runtime.store.db.prepare('SELECT COUNT(*) AS n FROM app_settings WHERE key = ?').get(managerSettingsKey(ipcProject.id))
      ).toMatchObject({ n: 0 })
    } finally {
      runtime.store.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
    }
  })

  it('A3 显式关闭读回 false、revision 1、审计 actor 为 ceo；再打开后 revision 2', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const closed = updateManagerSettings(store, projectId, { enabled: false })
    expect(closed.enabled).toBe(false)
    expect(closed.revision).toBe(1)
    expect(getManagerSettings(store, projectId).enabled).toBe(false)
    const rows = settingsAuditRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actor).toBe('ceo')
    const reopened = updateManagerSettings(store, projectId, { enabled: true })
    expect(reopened.enabled).toBe(true)
    expect(reopened.revision).toBe(2)
  })

  it('A4 默认项目只改一个开关：其余五个开关与两个上限、enabled 保持默认并写回整行', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const next = updateManagerSettings(store, projectId, { policy: { autoReviewInternalDeliveries: false } })
    expect(next.policy.autoReviewInternalDeliveries).toBe(false)
    expect(next.policy.autoDispatchApprovedTasks).toBe(true)
    expect(next.policy.autoReprioritizePendingTasks).toBe(true)
    expect(next.policy.autoRecoverFailedTasks).toBe(true)
    expect(next.policy.autoTeamMemberLifecycle).toBe(true)
    expect(next.policy.maxRecoveryAttempts).toBe(3)
    expect(next.policy.maxAdditionalTasks).toBe(20)
    expect(next.enabled).toBe(true)
    expect(getManagerSettings(store, projectId)).toEqual(next)
  })

  it('A5 旧记录缺 autoTeamMemberLifecycle 键：读作 true，其余键严格按存值', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        managerSettingsKey(projectId),
        JSON.stringify({
          enabled: true,
          revision: 3,
          updatedAt: '2026-01-01T00:00:00.000Z',
          policy: {
            autoDispatchApprovedTasks: false,
            autoReprioritizePendingTasks: true,
            autoReviewInternalDeliveries: false,
            autoRecoverFailedTasks: true,
            maxRecoveryAttempts: 1,
            maxAdditionalTasks: 7
          }
        }),
        '2026-01-01T00:00:00.000Z'
      )
    const legacy = getManagerSettings(store, projectId)
    expect(legacy.revision).toBe(3)
    expect(legacy.enabled).toBe(true)
    expect(legacy.policy.autoTeamMemberLifecycle).toBe(true)
    expect(legacy.policy.autoDispatchApprovedTasks).toBe(false)
    expect(legacy.policy.autoReprioritizePendingTasks).toBe(true)
    expect(legacy.policy.autoReviewInternalDeliveries).toBe(false)
    expect(legacy.policy.autoRecoverFailedTasks).toBe(true)
    expect(legacy.policy.maxRecoveryAttempts).toBe(1)
    expect(legacy.policy.maxAdditionalTasks).toBe(7)
  })

  it('A6 显式关闭组队或派发：该键读回 false，其余保持默认', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    updateManagerSettings(store, projectId, { policy: { autoTeamMemberLifecycle: false } })
    const afterTeam = getManagerSettings(store, projectId)
    expect(afterTeam.policy.autoTeamMemberLifecycle).toBe(false)
    expect(afterTeam.policy.autoDispatchApprovedTasks).toBe(true)
    expect(afterTeam.policy.maxRecoveryAttempts).toBe(3)

    updateManagerSettings(store, projectId, { policy: { autoDispatchApprovedTasks: false } })
    const afterDispatch = getManagerSettings(store, projectId)
    expect(afterDispatch.policy.autoDispatchApprovedTasks).toBe(false)
    expect(afterDispatch.policy.autoTeamMemberLifecycle).toBe(false)
    expect(afterDispatch.policy.autoReviewInternalDeliveries).toBe(true)
    expect(afterDispatch.policy.maxAdditionalTasks).toBe(20)
  })

  it('A7 项目不存在或 projectId 为空：返回最小权限（现状行为，钉住）', () => {
    const store = track(new AdeStore(':memory:'))
    const missing = getManagerSettings(store, 'no-such-project')
    expect(missing.enabled).toBe(false)
    expect(missing.policy).toEqual(minimalPolicy())
    expect(missing.policy.maxRecoveryAttempts).toBe(0)
    const empty = getManagerSettings(store, '   ')
    expect(empty.enabled).toBe(false)
    expect(empty.policy).toEqual(minimalPolicy())
  })
})

// ==================== B. 最小权限回落 ====================

describe('B 最小权限回落', () => {
  it('B1 损坏记录（空白、非 JSON、数组、JSON 字符串）各自退回最小权限', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    const damaged = ['', '   ', '{这不是合法 JSON', '[1,2,3]', '"只是一个字符串"']
    for (const raw of damaged) {
      const caseProject = plainProject(store)
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(managerSettingsKey(caseProject), raw, '2026-01-01T00:00:00.000Z')
      const settings = getManagerSettings(store, caseProject)
      expect(settings.enabled).toBe(false)
      expect(settings.policy).toEqual(minimalPolicy())
      expect(settings.policy.maxRecoveryAttempts).toBe(0)
      expect(settings.policy.maxAdditionalTasks).toBe(0)
      expect(settings.revision).toBe(0)
    }
  })

  it('B2 policy 容器非法（数组、字符串、数字）：策略最小权限，enabled 仍按存值', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    const containers: unknown[] = [[], 'nope', 42]
    for (const container of containers) {
      const caseProject = plainProject(store)
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(
          managerSettingsKey(caseProject),
          JSON.stringify({ enabled: true, revision: 2, policy: container }),
          '2026-01-01T00:00:00.000Z'
        )
      const settings = getManagerSettings(store, caseProject)
      expect(settings.enabled).toBe(true)
      expect(settings.policy).toEqual(minimalPolicy())
    }
  })

  it('B3 enabled 非法取值（字符串、数字、null）读作 false，策略按存值', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    const invalid: unknown[] = ['yes', 1, null]
    for (const enabled of invalid) {
      const caseProject = plainProject(store)
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(
          managerSettingsKey(caseProject),
          JSON.stringify({ enabled, revision: 1, policy: { autoTeamMemberLifecycle: false, maxRecoveryAttempts: 2 } }),
          '2026-01-01T00:00:00.000Z'
        )
      const settings = getManagerSettings(store, caseProject)
      expect(settings.enabled).toBe(false)
      expect(settings.policy.autoTeamMemberLifecycle).toBe(false)
      expect(settings.policy.maxRecoveryAttempts).toBe(2)
    }
  })

  it('B4 DEFAULT_MANAGER_POLICY 仍是全关与 0（并发上限为 1）；resolveManagerPolicy 对不存在的项目返回最小权限', () => {
    expect(DEFAULT_MANAGER_POLICY).toEqual({
      autoDispatchApprovedTasks: false,
      autoReprioritizePendingTasks: false,
      autoReviewInternalDeliveries: false,
      autoRecoverFailedTasks: false,
      maxRecoveryAttempts: 0,
      maxAdditionalTasks: 0,
      maxConcurrentTaskRuns: 1
    })
    const store = track(new AdeStore(':memory:'))
    const policy = resolveManagerPolicy(store, 'missing-project')
    expect(policy).toEqual(DEFAULT_MANAGER_POLICY)
    expect(policy.autoTeamMemberLifecycle ?? false).toBe(false)
  })

  it('B5 resolveManagerPolicy 对合法项目、不传 override 时返回解锁后的默认策略', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    expect(resolveManagerPolicy(store, projectId)).toEqual(defaultManagerPolicy())
    // 对照：显式关闭某个开关时按 override 收紧，其余保持产品默认
    const closed = resolveManagerPolicy(store, projectId, { autoRecoverFailedTasks: false })
    expect(closed.autoRecoverFailedTasks).toBe(false)
    expect(closed.autoDispatchApprovedTasks).toBe(true)
    expect(closed.maxAdditionalTasks).toBe(20)
  })
})

// ==================== C. 门禁与护栏 ====================

describe('C 费用门禁不变（默认项目）', () => {
  it('C1 撤销费用授权后：Manager 回合不产生模型调用，拒绝原因含 AUTHORIZATION_REVOKED（V1.5 费用默认放开：未确认计费方式不再拒绝，拒绝夹具改为显式撤销）', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    bindRole(store, projectId)
    revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')
    const prompts: string[] = []
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliScript([{ reply: '不该出现的回复' }], prompts)
    })
    const { result, message } = await runner.run({ projectId, text: '分析一下', binding: BINDING })
    expect(prompts).toEqual([])
    expect(result.error?.code).toBe(MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED)
    const denied = store.listAuditLogs(projectId, 500).find((row) => row.action === 'cost.manager_call_denied')
    expect(denied?.reason).toContain('COST_AUTHORIZATION_REVOKED')
    expect(message.text).toContain('费用授权已撤销')
    expect(listActualCosts(store, projectId)).toEqual([])
    expect(store.listProductionReservations(projectId)).toEqual([])
  })

  it('C2 确认费用授权后：同样的回合产生且只产生一次模型调用并记账', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    bindRole(store, projectId)
    const prompts: string[] = []
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliScript([{ reply: '默认项目里的一次调用' }], prompts)
    })
    const { result } = await runner.run({ projectId, text: '分析一下', binding: BINDING })
    expect(result.error).toBeUndefined()
    expect(result.reply).toContain('一次调用')
    expect(prompts).toHaveLength(1)
    const allowed = store.listAuditLogs(projectId, 500).filter((row) => row.action === 'cost.manager_call_allowed')
    expect(allowed).toHaveLength(1)
    expect(listActualCosts(store, projectId)).toHaveLength(1)
  })

  it('C3 撤销授权后再次被拒，不产生新的模型调用', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    bindRole(store, projectId)
    const prompts: string[] = []
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliScript([{ reply: '第一回合' }], prompts)
    })
    await runner.run({ projectId, text: '第一回合', binding: BINDING })
    expect(prompts).toHaveLength(1)

    revokeCostAuthorization(store, projectId, 'CEO 撤销')
    const { result } = await runner.run({ projectId, text: '第二回合', binding: BINDING })
    expect(prompts).toHaveLength(1)
    expect(result.error?.code).toBe(MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED)
    const deniedRows = store.listAuditLogs(projectId, 500).filter((row) => row.action === 'cost.manager_call_denied')
    expect(deniedRows).toHaveLength(1)
    expect(deniedRows[0]!.reason).toContain('COST_AUTHORIZATION_REVOKED')
  })

  it('C4 撤销费用授权的默认项目：调度门禁按费用拒绝，不是 MANAGER_DISABLED（V1.5 默认放开后拒绝夹具改为显式撤销）', () => {
    const DAILY_09: ScheduleTrigger = { kind: 'daily', localTime: '09:00' }
    const daily = (projectId: string): CreateScheduleInput => ({
      projectId,
      name: '每日检查',
      purpose: 'verification',
      trigger: DAILY_09,
      timezone: 'UTC',
      now: '2026-03-01T00:00:00.000Z'
    })
    const store = track(new AdeStore(':memory:'))
    const projectId = plainProject(store)
    bindRole(store, projectId)
    revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')
    createSchedule(store, daily(projectId))
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    // 默认项目不再被 MANAGER_DISABLED 拦下，走到后面的运行时 / 费用门禁
    expect(tick.dispatch.waiting[0]!.code).toBe('SCHEDULER_COST_NOT_AUTHORIZED')
    expect(tick.dispatch.waiting[0]!.reason).toContain('费用门禁拒绝')
  })
})

describe('C 默认可用但其余门禁原样', () => {
  function dispatchableTask(store: AdeStore, projectId: string, title: string): Task {
    bindRole(store, projectId, 'research')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title,
      execution: genericDocumentExecution()
    })
    store.savePlanConfirmation(`plan-${task.id}`, projectId, [task.id])
    return store.getTask(task.id)!
  }

  it('C5 默认项目派发不再因策略被拒；不在已确认计划 / 上游未完成 / 版本不符仍被拒', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const task = dispatchableTask(store, projectId, '已确认计划中的调研任务')
    const policy = getManagerSettings(store, projectId).policy
    let starts = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy,
      startWorkflow: () => { starts += 1 }
    })
    const ok = await tool.execute(
      envelopeFor(projectId, 'c5-dispatch', { kind: 'dispatch_task', payload: { taskId: task.id } }, {
        targetRef: task.id,
        expectedVersion: managerTaskStateVersion(task)
      })
    )
    expect(ok.status).toBe('applied')
    expect(ok.reason).toContain('已请求唤醒项目调度器')
    expect(starts).toBe(1)

    // 不在已确认计划中
    const loose = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '不在任何计划里的任务',
      execution: genericDocumentExecution()
    })
    const looseReceipt = await tool.execute(
      envelopeFor(projectId, 'c5-no-plan', { kind: 'dispatch_task', payload: { taskId: loose.id } }, {
        targetRef: loose.id,
        expectedVersion: managerTaskStateVersion(store.getTask(loose.id)!)
      })
    )
    expect(looseReceipt.status).toBe('rejected')
    expect(looseReceipt.reason).toContain('不在任何已确认计划中')

    // 上游未完成
    const upstream = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '未完成的上游',
      execution: genericDocumentExecution()
    })
    const downstream = dispatchableTask(store, projectId, '有上游的待办')
    store.replaceTaskDependencies({
      projectId,
      taskId: downstream.id,
      dependencies: [{ upstreamTaskId: upstream.id, sourceMask: 1 }]
    })
    const depReceipt = await tool.execute(
      envelopeFor(projectId, 'c5-dep', { kind: 'dispatch_task', payload: { taskId: downstream.id } }, {
        targetRef: downstream.id,
        expectedVersion: managerTaskStateVersion(store.getTask(downstream.id)!)
      })
    )
    expect(depReceipt.status).toBe('rejected')
    expect(depReceipt.reason).toContain('上游任务尚未完成')

    // 版本不符
    const stale = await tool.execute(
      envelopeFor(projectId, 'c5-stale', { kind: 'dispatch_task', payload: { taskId: task.id } }, {
        targetRef: task.id,
        expectedVersion: managerTaskStateVersion(store.getTask(task.id)!) + 5
      })
    )
    expect(stale.status).toBe('conflict')
    expect(stale.reason).toContain('版本冲突')
  })

  it('C6 默认项目内部交付复审可用；发布类与需人工验收的交付仍被拒', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const policy = getManagerSettings(store, projectId).policy
    const tool = createManagerActionTool({ store, projectId, policy })

    const internal = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '内部交付',
      execution: genericDocumentExecution()
    })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(internal.id)
    const accepted = await tool.execute(
      envelopeFor(projectId, 'c6-review', {
        kind: 'review_delivery',
        payload: { taskId: internal.id, decision: 'accept', feedback: '符合验收契约' }
      }, { targetRef: internal.id, expectedVersion: managerTaskStateVersion(store.getTask(internal.id)!) })
    )
    expect(accepted.status).toBe('applied')
    expect(accepted.reason).toContain('已验收')
    expect(store.getTask(internal.id)!.status).toBe('done')

    // 发布类：即使默认解锁也不自动验收
    const publish = store.createTask({
      projectId,
      taskType: 'publish',
      agentRole: 'creative',
      title: '发布任务',
      execution: genericDocumentExecution()
    })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(publish.id)
    const publishReceipt = await tool.execute(
      envelopeFor(projectId, 'c6-publish', {
        kind: 'review_delivery',
        payload: { taskId: publish.id, decision: 'accept', feedback: '想自动发布' }
      }, { targetRef: publish.id, expectedVersion: managerTaskStateVersion(store.getTask(publish.id)!) })
    )
    expect(publishReceipt.status).toBe('rejected')
    // 授权层先把发布类交付标注为受保护操作并拒绝（执行器内的发布门禁检查是第二道）
    expect(publishReceipt.reason).toContain('受保护操作（对外发布）')

    // 需要 CEO 人工验收：结构化交付 → requiresHumanArtifactReview
    const humanOnly = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '结构化交付',
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeBindingId: null,
        skillIds: [],
        inputArtifactIds: [],
        expectedOutputs: [
          { key: 'report', kind: 'structured_data', required: true, acceptanceCriteria: ['字段齐全'] }
        ]
      }
    })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(humanOnly.id)
    const humanReceipt = await tool.execute(
      envelopeFor(projectId, 'c6-human', {
        kind: 'review_delivery',
        payload: { taskId: humanOnly.id, decision: 'accept', feedback: '想代人工验收' }
      }, { targetRef: humanOnly.id, expectedVersion: managerTaskStateVersion(store.getTask(humanOnly.id)!) })
    )
    expect(humanReceipt.status).toBe('rejected')
    expect(humanReceipt.reason).toContain('需要 CEO 人工验收')
  })

  it('C7 默认项目自动恢复受上限：已用 0–2 放行，已用 3（第 4 次）被拒且理由含已用/上限', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const policy = getManagerSettings(store, projectId).policy
    const action: ManagerActionEnvelope['action'] = { kind: 'resolve_blocker', payload: { taskId: 'task-1', strategy: 'retry' } }
    for (const used of [0, 1, 2]) {
      const decision = authorizeManagerAction(policy, envelopeFor(projectId, `c7-used-${used}`, action), { recoveryAttemptsUsed: used })
      expect(decision.allowed).toBe(true)
    }
    const denied = authorizeManagerAction(policy, envelopeFor(projectId, 'c7-used-3', action), { recoveryAttemptsUsed: 3 })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toContain('已用 3 / 上限 3')
  })

  it('C8 默认上限（3）下必需质检的自动返工：2 次时退回放行，3 次时停止并进 needs_you', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const { target } = createConfirmedWithReview(store, projectId, tempDir)
    const policy = getManagerSettings(store, projectId).policy
    const tool = createManagerActionTool({ store, projectId, policy })

    const rework = (actionId: string) =>
      tool.execute(
        envelopeFor(projectId, actionId, {
          kind: 'review_delivery',
          payload: { taskId: target.id, decision: 'rework', feedback: '相同缺陷仍需修复' }
        }, {
          targetRef: target.id,
          expectedVersion: managerTaskStateVersion(store.getTask(target.id)!)
        })
      )

    // 上限以内：retry_count=2 < 3，退回放行（回 todo 重做）
    store.db.prepare('UPDATE tasks SET retry_count = 2 WHERE id = ?').run(target.id)
    const within = await rework('c8-within')
    expect(within.status).toBe('applied')
    expect(within.reason).toContain('已退回')
    expect(store.getTask(target.id)!.status).toBe('todo')
    expect(qualityReworkLimitReason(store, target.id, 3)).toBeNull()

    // 达到上限：retry_count=3 >= 3，停止自动返工并升级人工
    store.db.prepare("UPDATE tasks SET status = 'review', retry_count = 3 WHERE id = ?").run(target.id)
    const atLimit = await rework('c8-limit')
    expect(atLimit.status).toBe('applied')
    expect(atLimit.reason).toContain('停止')
    expect(store.getTask(target.id)!.status).toBe('needs_you')
    expect(store.getTask(target.id)!.blockedReason).toContain('自动返工上限 3')
  })

  it('C9 默认项目新增任务受上限：累计 20 个以内放行，第 21 个被拒', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const policy = getManagerSettings(store, projectId).policy
    const patch = (count: number, version = 1): PlanPatch => ({
      planId: 'plan-defaults',
      expectedVersion: version,
      reason: '补齐缺口',
      changes: Array.from({ length: count }, (_, index) => ({
        type: 'add_task' as const,
        item: planItem(`extra-${index}`)
      }))
    })
    // 已用 19 + 本次 1 = 20：仍在上限内
    const atEdge = authorizeManagerAction(policy, envelopeFor(projectId, 'c9-edge', { kind: 'propose_plan_patch', payload: patch(1) }), {
      additionalTasksUsed: 19
    })
    expect(atEdge.allowed).toBe(true)
    // 已用 20 + 本次 1 = 21：超上限
    const over = authorizeManagerAction(policy, envelopeFor(projectId, 'c9-over', { kind: 'propose_plan_patch', payload: patch(1, 2) }), {
      additionalTasksUsed: 20
    })
    expect(over.allowed).toBe(false)
    expect(over.reason).toContain('新增任务数超过上限')
    // 一次补丁加 3 个、已用 17：合计 20，仍在上限内
    const bulk = authorizeManagerAction(policy, envelopeFor(projectId, 'c9-bulk', { kind: 'propose_plan_patch', payload: patch(3, 3) }), {
      additionalTasksUsed: 17
    })
    expect(bulk.allowed).toBe(true)
  })

  it('C10 受保护操作不变：发布 / 扣费 / 改预算 / 改目标在默认项目下仍是 denied', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const policy = getManagerSettings(store, projectId).policy
    const cases: Array<{ actionId: string; protectedOperations: Array<'publish' | 'spend' | 'budget_change' | 'goal_change'> }> = [
      { actionId: 'c10-publish', protectedOperations: ['publish'] },
      { actionId: 'c10-spend', protectedOperations: ['spend'] },
      { actionId: 'c10-budget', protectedOperations: ['budget_change'] },
      { actionId: 'c10-goal', protectedOperations: ['goal_change'] }
    ]
    for (const item of cases) {
      const decision = authorizeManagerAction(
        policy,
        envelopeFor(projectId, item.actionId, { kind: 'propose_plan', payload: { summary: '想自动做受保护的事', items: [] } }),
        { protectedOperations: item.protectedOperations }
      )
      expect(decision.allowed).toBe(false)
      expect(decision.outcome).toBe('denied')
      expect(decision.code).toBe(MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
      expect(decision.reason).toContain('永远不在自动/预授权范围内')
    }
  })

  it('C11 组队默认可用：默认项目 + Runtime 可用 + 预算充足，合法邀请 applied 且成员多一行', async () => {
    const store = track(new AdeStore(':memory:'))
    const project = store.createProject({
      name: '默认组队项目',
      category: 'SaaS',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 1500
    })
    seedPassedMemberDeliveryTest(store, 'cli_codex')
    // 订阅授权覆盖 cli_codex（与组队包 B3 相同的费用前提；不是 Manager 能力开关）
    confirmCostAuthorization(store, {
      projectId: project.id,
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex', 'cli_agy'],
      extraSpendCapUsd: 0,
      subscriptionSource: 'v15-defaults-team',
      subscriptionDailyCallLimit: 50
    })
    const projectId = project.id
    // 关键：没有任何 updateManagerSettings 调用，策略完全来自默认
    const persistedPolicy = getManagerSettings(store, projectId).policy
    expect(persistedPolicy.autoTeamMemberLifecycle).toBe(true)
    const before = agentMemberRows(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: persistedPolicy })
    const receipt = await tool.execute(
      envelopeFor(projectId, 'c11-invite', {
        kind: 'team_member_invite',
        payload: { displayName: 'default-analyst', role: 'research', runtimeId: 'cli_codex', mode: 'discuss' }
      }, { targetRef: projectId })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { memberId?: string }
    expect(data.memberId).not.toBe('')
    const after = agentMemberRows(store, projectId)
    expect(after).toHaveLength(before.length + 1)
    expect(after.find((row) => row.id === data.memberId)?.status).toBe('active')
  })

  it('C12 显式关闭的对照：关掉派发/复审后动作被拒；上限调成 0 后恢复与新增任务被拒', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    updateManagerSettings(store, projectId, {
      policy: { autoDispatchApprovedTasks: false, autoReviewInternalDeliveries: false, autoRecoverFailedTasks: false, maxRecoveryAttempts: 0, maxAdditionalTasks: 0 }
    })
    const closedPolicy = getManagerSettings(store, projectId).policy
    const tool = createManagerActionTool({ store, projectId, policy: closedPolicy })

    bindRole(store, projectId, 'research')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '已确认计划中的任务',
      execution: genericDocumentExecution()
    })
    store.savePlanConfirmation(`plan-${task.id}`, projectId, [task.id])
    const dispatch = await tool.execute(
      envelopeFor(projectId, 'c12-dispatch', { kind: 'dispatch_task', payload: { taskId: task.id } }, {
        targetRef: task.id,
        expectedVersion: managerTaskStateVersion(store.getTask(task.id)!)
      })
    )
    expect(dispatch.status).toBe('rejected')
    expect(dispatch.reason).toContain('autoDispatchApprovedTasks')

    const review = await tool.execute(
      envelopeFor(projectId, 'c12-review', {
        kind: 'review_delivery',
        payload: { taskId: task.id, decision: 'accept', feedback: '开关关着' }
      }, { targetRef: task.id, expectedVersion: managerTaskStateVersion(store.getTask(task.id)!) })
    )
    expect(review.status).toBe('rejected')
    expect(review.reason).toContain('autoReviewInternalDeliveries')

    const recover = authorizeManagerAction(
      closedPolicy,
      envelopeFor(projectId, 'c12-recover', { kind: 'resolve_blocker', payload: { taskId: task.id, strategy: 'retry' } }),
      { recoveryAttemptsUsed: 0 }
    )
    expect(recover.allowed).toBe(false)
    expect(recover.reason).toContain('autoRecoverFailedTasks 关闭')

    const limitPatch: PlanPatch = {
      planId: 'plan-defaults',
      expectedVersion: 1,
      reason: '上限为零',
      changes: [{ type: 'add_task', item: planItem('blocked-extra') }]
    }
    const addTask = authorizeManagerAction(
      closedPolicy,
      envelopeFor(projectId, 'c12-add', { kind: 'propose_plan_patch', payload: limitPatch }),
      { additionalTasksUsed: 0 }
    )
    expect(addTask.allowed).toBe(false)
    expect(addTask.reason).toContain('上限 0')
  })
})

// ==================== D. 行为变化 ====================

describe('D 默认项目行为变化', () => {
  it('D1 默认项目 CEO 消息走 Manager 回合（ceo_request 事件），不进经典意图路径', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    bindRole(store, projectId)
    const interpret = vi.fn(async () => ({
      intent: 'chat' as const,
      reply: '经典路径不该出现',
      goalText: null,
      control: null,
      modelUsed: null
    }))
    const prompts: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      interpretConversation: interpret,
      cliRunnerOverride: cliScript([{ reply: 'Manager 已接管这条消息' }], prompts)
    })
    const created = await bot.send(projectId, '分析一下推广效果')
    expect(prompts).toHaveLength(1)
    expect(created.at(-1)?.text).toContain('Manager 已接管')
    expect(interpret).not.toHaveBeenCalled()
    const userMessage = created[0]
    expect(getManagerEvent(store, `ceo_request:${userMessage.id}`)).toMatchObject({
      type: 'ceo_request',
      status: 'processed'
    })
  })

  it('D2 默认项目 emitManagerDomainEvent 返回 true，manager_events 多一行', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const inserted = emitManagerDomainEvent(store, projectId, {
      eventId: 'metric_updated:defaults-1',
      type: 'metric_updated',
      ref: 'metric-1',
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    }, { views: 1 })
    expect(inserted).toBe(true)
    expect(getManagerEvent(store, 'metric_updated:defaults-1')).toMatchObject({ type: 'metric_updated', status: 'pending' })
  })

  it('D3 默认项目成员回合结束标 pending_manager，系统事件不带「尚未经 Manager 确认」', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    insertAgentMember(store, projectId, 'tmm-d3', '成员D3')
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId: 'tmm-d3',
      managerActionId: 'act-d3-1',
      kind: 'inquiry',
      title: '默认项目问询',
      instructionText: '只回答是否可行'
    })
    const finished = finishMemberWorkTurn(store, turn.id, { status: 'succeeded', resultSummary: '可行' })
    expect(finished.confirmationStatus).toBe('pending_manager')
    expect(getMemberWorkTurn(store, turn.id)?.confirmationStatus).toBe('pending_manager')
    const notice = store.db
      .prepare("SELECT body FROM team_messages WHERE source_kind = 'member_work_turn' ORDER BY seq DESC LIMIT 1")
      .get() as { body: string }
    expect(notice.body).toContain('已结束')
    expect(notice.body).not.toContain('尚未经 Manager 确认')
    expect(getManagerEvent(store, memberTurnFinishedEventId(turn.id))?.type).toBe('member_turn_finished')
  })

  it('D4 补确认：直接插入 unconfirmed_manager_off 的成员回合行，replay 后返回 1 并变 pending_manager', () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    const now = new Date().toISOString()
    store.db
      .prepare(
        `INSERT INTO member_work_turns (
           id, project_id, member_id, kind, title, instruction_text, prompt_digest, status,
           result_summary, confirmation_status, finished_at, created_at, updated_at
         ) VALUES ('mwt-defaults-legacy', ?, 'member-legacy', 'inquiry', '升级前的问询', '只回答', 'digest', 'succeeded',
           '可行', 'unconfirmed_manager_off', ?, ?, ?)`
      )
      .run(projectId, now, now, now)
    expect(getMemberWorkTurn(store, 'mwt-defaults-legacy')?.confirmationStatus).toBe('unconfirmed_manager_off')
    expect(replayUnconfirmedMemberWorkTurns(store, projectId)).toBe(1)
    expect(getMemberWorkTurn(store, 'mwt-defaults-legacy')?.confirmationStatus).toBe('pending_manager')
    // 幂等：再跑一遍返回 0
    expect(replayUnconfirmedMemberWorkTurns(store, projectId)).toBe(0)
    expect(getManagerEvent(store, memberTurnFinishedEventId('mwt-defaults-legacy'))?.type).toBe('member_turn_finished')
  })

  it('D5 默认项目被纳入 processManagerEventsForAllProjects；项目暂停时不处理', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    bindRole(store, projectId)
    const task = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '失败待恢复任务' })
    const failed = store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-defaults-due',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: managerTaskStateVersion(failed)
    })
    const prompts: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      cliRunnerOverride: cliScript([{ reply: '已评估失败任务' }], prompts)
    })
    const results = await bot.processManagerEventsForAllProjects()
    expect(results).toEqual([
      { projectId, result: expect.objectContaining({ status: 'processed', eventIds: ['ev-defaults-due'] }) }
    ])
    expect(prompts).toHaveLength(1)

    // 暂停时不处理
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-defaults-paused',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: managerTaskStateVersion(failed)
    })
    store.setBotPaused(projectId, true)
    const paused = await bot.processManagerEvents(projectId)
    expect(paused).toMatchObject({ status: 'empty', error: '项目已暂停，Manager 的自动处理已暂停' })
    expect(getManagerEvent(store, 'ev-defaults-paused')).toMatchObject({ status: 'pending' })
  })

  it('D6 显式关闭的对照：经典路径、事件不入队、unconfirmed_manager_off、空闲评估 MANAGER_DISABLED', async () => {
    const store = track(new AdeStore(':memory:'))
    const projectId = defaultProject(store)
    updateManagerSettings(store, projectId, { enabled: false })
    bindRole(store, projectId)

    // D1 对照：走经典四意图路径
    const interpret = vi.fn(async () => ({
      intent: 'chat' as const,
      reply: '经典路径回复',
      goalText: null,
      control: null,
      modelUsed: null
    }))
    const prompts: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      interpretConversation: interpret,
      cliRunnerOverride: cliScript([{ reply: '不该被调用' }], prompts)
    })
    const created = await bot.send(projectId, '分析一下推广效果')
    expect(created.at(-1)?.text).toBe('经典路径回复')
    expect(interpret).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual([])
    expect(getManagerEvent(store, `ceo_request:${created[0].id}`)).toBeNull()

    // D2 对照：管理事件不入队
    expect(emitManagerDomainEvent(store, projectId, {
      eventId: 'metric_updated:off-1',
      type: 'metric_updated',
      ref: 'metric-1',
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    })).toBe(false)
    expect(getManagerEvent(store, 'metric_updated:off-1')).toBeNull()

    // D3 对照：成员回报标 unconfirmed_manager_off，提示带「尚未经 Manager 确认」
    insertAgentMember(store, projectId, 'tmm-d6-off', '成员D6')
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId: 'tmm-d6-off',
      managerActionId: 'act-d6-1',
      kind: 'inquiry',
      title: '关闭项目的问询',
      instructionText: '只回答是否可行'
    })
    const finished = finishMemberWorkTurn(store, turn.id, { status: 'succeeded', resultSummary: '可行' })
    expect(finished.confirmationStatus).toBe('unconfirmed_manager_off')
    expect(getManagerEvent(store, memberTurnFinishedEventId(turn.id))).toBeNull()
    const notice = store.db
      .prepare("SELECT body FROM team_messages WHERE source_kind = 'member_work_turn' ORDER BY seq DESC LIMIT 1")
      .get() as { body: string }
    expect(notice.body).toContain('尚未经 Manager 确认')

    // D5 对照：不纳入全项目处理；空闲评估 MANAGER_DISABLED
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-off-due',
      type: 'task_failed',
      ref: 'task-off',
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    })
    const results = await bot.processManagerEventsForAllProjects()
    expect(results).toEqual([])
    expect(getManagerEvent(store, 'ev-off-due')).toMatchObject({ status: 'pending' })
    const idle = evaluateProjectIdle(store, projectId)
    expect(idle).toMatchObject({ idle: false, code: 'MANAGER_DISABLED' })
  })
})

// ==================== E4. 宿主核对说明逐字钉死 ====================

describe('E4 宿主核对说明逐字等于默认解锁规格 §2.2 原文', () => {
  it('MEMBER_CLAIM_HOST_NOTE 逐字等于新原文（改一个字都会失败）', () => {
    expect(MEMBER_CLAIM_HOST_NOTE).toBe(
      '【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。'
    )
  })
})
