import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PlanPreviewItem, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  DEFAULT_MANAGER_POLICY,
  type ManagerActionEnvelope,
  type ManagerPolicy,
  type PlanPatch
} from '../../shared/manager-contracts'
import { createManagerActionTool } from '../bot/manager-executor'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { listManagerActionLedger, savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

interface Fixture {
  store: AdeStore
  projectId: string
  planId: string
  tasks: Record<'upstream' | 'required' | 'publish', Task>
}

const AUTO_REPRIORITIZE: ManagerPolicy = {
  ...DEFAULT_MANAGER_POLICY,
  autoReprioritizePendingTasks: true,
  maxAdditionalTasks: 2
}

function planItem(partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>): PlanPreviewItem {
  return {
    deliverable: '检查报告',
    description: '补充独立检查',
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
    executorSupported: true,
    execution: genericDocumentExecution(),
    ...partial
  }
}

function setup(): Fixture {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'D5 A1 Manager 补丁授权',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  const upstream = store.createTask({
    projectId: project.id,
    title: '上游交付',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const required = store.createTask({
    projectId: project.id,
    title: '必需检查',
    agentRole: 'coordinator',
    dependsOnTaskIds: [upstream.id],
    acceptanceCriteria: ['覆盖全部场景', '证据可追踪'],
    execution: genericDocumentExecution()
  })
  const publish = store.createTask({
    projectId: project.id,
    title: '人工发布门禁',
    taskType: 'publish',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const planId = 'd5-a1-manager-policy'
  savePlanConfirmation(store, planId, project.id, [upstream.id, required.id, publish.id])
  savePlanTaskKeys(store, planId, [
    { taskKey: 'upstream', taskId: upstream.id },
    { taskKey: 'required', taskId: required.id },
    { taskKey: 'publish', taskId: publish.id }
  ])
  return { store, projectId: project.id, planId, tasks: { upstream, required, publish } }
}

function patch(fx: Fixture, changes: PlanPatch['changes']): PlanPatch {
  return { planId: fx.planId, expectedVersion: 1, reason: 'D5 A1 自动补丁授权', changes }
}

function envelope(fx: Fixture, actionId: string, changes: PlanPatch['changes']): ManagerActionEnvelope {
  const payload = patch(fx, changes)
  return {
    actionId,
    projectId: fx.projectId,
    targetRef: fx.planId,
    expectedVersion: 1,
    reason: payload.reason,
    action: { kind: 'propose_plan_patch', payload }
  }
}

function snapshot(fx: Fixture): unknown {
  return {
    plan: getPlanConfirmation(fx.store, fx.planId),
    tasks: fx.store.listTasks(fx.projectId),
    dependencies: fx.store.listTasks(fx.projectId).map((task) => ({
      taskId: task.id,
      dependencies: fx.store.listTaskDependencies(task.id)
    })),
    ledger: listManagerActionLedger(fx.store, fx.projectId),
    audit: fx.store.listAuditLogs(fx.projectId)
  }
}

describe('D5 A1 · Manager 自动计划补丁授权', () => {
  let fx: Fixture

  beforeEach(() => {
    fx = setup()
  })

  afterEach(() => {
    fx.store.close()
  })

  it.each([
    {
      name: '取消发布门禁',
      changes: [{ type: 'cancel_pending_task', taskKey: 'publish', reason: '跳过发布' }] as PlanPatch['changes']
    },
    {
      name: '取消普通必需卡',
      changes: [{ type: 'cancel_pending_task', taskKey: 'required', reason: '跳过检查' }] as PlanPatch['changes']
    },
    {
      name: '清空必需依赖',
      changes: [{ type: 'update_dependencies', taskKey: 'required', dependsOnKeys: [] }] as PlanPatch['changes']
    },
    {
      name: '清空验收标准',
      changes: [{ type: 'update_pending_task', taskKey: 'required', patch: { acceptanceCriteria: [] } }] as PlanPatch['changes']
    },
    {
      name: '改写既有验收标准',
      changes: [{
        type: 'update_pending_task',
        taskKey: 'required',
        patch: { acceptanceCriteria: ['覆盖全部场景', '改写后的宽松标准'] }
      }] as PlanPatch['changes']
    },
    {
      name: '新增超出预算的正成本任务',
      changes: [{
        type: 'add_task',
        item: planItem({ key: 'paid-check', title: '付费检查', estimatedCostUsd: 100 })
      }] as PlanPatch['changes']
    },
    {
      name: '新增能力范围',
      changes: [{
        type: 'add_task',
        item: planItem({ key: 'new-capability', title: '新能力检查', requiredCapabilities: ['agent_read_input'] })
      }] as PlanPatch['changes']
    }
  ])('$name 必须等待人工确认且零副作用', async ({ changes }) => {
    let starts = 0
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE,
      startWorkflow: () => {
        starts += 1
      }
    })
    const before = snapshot(fx)

    const receipt = await tool.execute(envelope(fx, `approval-${changes[0]!.type}`, changes))

    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('人工确认')
    expect(snapshot(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('安全的新增、依赖加强和验收加强保留自动路径，重投不重复副作用', async () => {
    let starts = 0
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE,
      startWorkflow: () => {
        starts += 1
      }
    })
    const action = envelope(fx, 'safe-strengthening', [
      { type: 'add_task', item: planItem({ key: 'extra', title: '补充检查' }) },
      { type: 'update_dependencies', taskKey: 'required', dependsOnKeys: ['extra', 'upstream'] },
      {
        type: 'update_pending_task',
        taskKey: 'required',
        patch: { acceptanceCriteria: ['证据可追踪', '覆盖全部场景', '检查结论明确'] }
      }
    ])

    const applied = await tool.execute(action)
    const afterFirst = snapshot(fx)
    const replayed = await tool.execute(action)

    expect(applied.status).toBe('applied')
    expect(replayed).toEqual(applied)
    expect(snapshot(fx)).toEqual(afterFirst)
    expect(starts).toBe(1)
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
    expect(fx.store.getTask(fx.tasks.required.id)?.acceptanceCriteria).toEqual([
      '证据可追踪',
      '覆盖全部场景',
      '检查结论明确'
    ])
  })

  it('A2-R01 已有任务声明能力但无真实授权记录时，不自动认定为已授权', async () => {
    fx.store.createTask({
      projectId: fx.projectId,
      title: '仅声明 workspace 的任务',
      agentRole: 'coordinator',
      execution: {
        ...genericDocumentExecution(),
        runtimeMode: 'workspace'
      }
    })
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE
    })
    const before = snapshot(fx)
    const receipt = await tool.execute(envelope(fx, 'declared-not-authorized', [{
      type: 'add_task',
      item: planItem({
        key: 'declared-check',
        title: '需要真实授权的检查',
        requiredCapabilities: ['agent_read_input']
      })
    }]))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('新的能力范围')
    expect(snapshot(fx)).toEqual(before)
  })

  it('A2-R02 真实有效授权范围内追加任务无需重复确认（预算内 + 已验证工作区能力）', async () => {
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0
    })
    seedVerifiedCodexObservation(fx.store)
    let starts = 0
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE,
      startWorkflow: () => {
        starts += 1
      }
    })
    const receipt = await tool.execute(envelope(fx, 'within-budget-authorized-capability', [{
      type: 'add_task',
      item: planItem({
        key: 'budget-check',
        title: '预算内已授权检查',
        estimatedCostUsd: 1,
        requiredCapabilities: ['agent_read_input']
      })
    }]))
    expect(receipt.status, receipt.reason).toBe('applied')
    expect(starts).toBe(1)
    expect(fx.store.listTasks(fx.projectId).some((task) => task.title === '预算内已授权检查')).toBe(true)
  })

  it('A2-R03 项目能力授权撤销后重新要求人工确认', async () => {
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0
    })
    seedVerifiedCodexObservation(fx.store)
    revokeCostAuthorization(fx.store, fx.projectId, 'CEO 撤销自动化授权')
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE
    })
    const before = snapshot(fx)
    const receipt = await tool.execute(envelope(fx, 'capability-revoked', [{
      type: 'add_task',
      item: planItem({
        key: 'revoked-check',
        title: '撤销后需确认的检查',
        requiredCapabilities: ['agent_read_input']
      })
    }]))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('新的能力范围')
    expect(snapshot(fx)).toEqual(before)
  })

  it('A2-R09 已结算费用与待执行估价不重复扣减可规划预算', async () => {
    fx.store.db.prepare('UPDATE projects SET budget_daily_usd = 100, budget_monthly_usd = 100 WHERE id = ?')
      .run(fx.projectId)
    fx.store.recordCost({
      projectId: fx.projectId,
      provider: 'test-provider',
      model: 'test-model',
      amountUsd: 40
    })
    const completed = fx.store.createTask({
      projectId: fx.projectId,
      title: '已完成历史任务',
      agentRole: 'coordinator',
      estimatedCostUsd: 40,
      execution: genericDocumentExecution()
    })
    fx.store.transitionTask({ taskId: completed.id, toStatus: 'done', actor: 'user', reason: '历史完成' })
    fx.store.createTask({
      projectId: fx.projectId,
      title: '待执行任务',
      agentRole: 'coordinator',
      estimatedCostUsd: 10,
      execution: genericDocumentExecution()
    })
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE
    })
    const receipt = await tool.execute(envelope(fx, 'budget-not-double-counted', [{
      type: 'add_task',
      item: planItem({
        key: 'budget-ok',
        title: '可规划余额内任务',
        estimatedCostUsd: 40
      })
    }]))
    expect(receipt.status, receipt.reason).toBe('applied')
  })

  it('A2-R10 当日预算已接近耗尽时新增任务会被正确拒绝为待确认', async () => {
    fx.store.db.prepare('UPDATE projects SET budget_daily_usd = 20, budget_monthly_usd = 1000 WHERE id = ?')
      .run(fx.projectId)
    fx.store.recordCost({
      projectId: fx.projectId,
      provider: 'test-provider',
      model: 'test-model',
      amountUsd: 15
    })
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: AUTO_REPRIORITIZE
    })
    const before = snapshot(fx)
    const receipt = await tool.execute(envelope(fx, 'daily-budget-exhausted', [{
      type: 'add_task',
      item: planItem({
        key: 'daily-over',
        title: '超出当日剩余预算任务',
        estimatedCostUsd: 6
      })
    }]))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('预算范围')
    expect(snapshot(fx)).toEqual(before)
  })

  it('默认全关时仍拒绝自动补丁', async () => {
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: DEFAULT_MANAGER_POLICY
    })
    const before = snapshot(fx)

    const receipt = await tool.execute(envelope(fx, 'default-off', [
      { type: 'update_priority', taskKey: 'required', priority: 'P0' }
    ]))

    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('autoReprioritizePendingTasks 关闭')
    expect(snapshot(fx)).toEqual(before)
  })
})
