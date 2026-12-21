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
import { listManagerActionLedger, savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'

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

  it('项目预算内新增正成本任务与已授权能力不重复要求人工确认', async () => {
    fx.store.createTask({
      projectId: fx.projectId,
      title: '已有工作区任务',
      agentRole: 'coordinator',
      execution: {
        ...genericDocumentExecution(),
        runtimeMode: 'workspace'
      }
    })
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
