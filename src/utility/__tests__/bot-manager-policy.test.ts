import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MANAGER_POLICY,
  MANAGER_ERROR_CODES,
  type ManagerAction,
  type ManagerActionEnvelope,
  type ManagerPolicy
} from '../../shared/manager-contracts'
import type { PlanChange, PlanPatch } from '../../shared/manager-contracts'
import { defaultManagerPolicy } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  authorizeManagerAction,
  authorizeManagerActionForTier,
  resolveManagerPolicy,
  type ManagerAuthorizationContext,
  type ManagerProtectedOperation
} from '../bot/manager-policy'

// ==================== 经营型 Manager 授权模型（SPEC V1.1 §5） ====================
//
// 覆盖：产品默认（能力解锁）与最小权限基底、override 合并与清洗、三档授权（auto / pre_authorized / ceo_confirm+host_gate）、
// maxRecoveryAttempts 与 maxAdditionalTasks 上限、受保护操作永不被自动/预授权。

let store: AdeStore
let projectId: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '授权模型测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
})

afterEach(() => {
  store.close()
})

const ALL_ON: ManagerPolicy = {
  autoDispatchApprovedTasks: true,
  autoReprioritizePendingTasks: true,
  autoReviewInternalDeliveries: true,
  autoRecoverFailedTasks: true,
  maxRecoveryAttempts: 10,
  maxAdditionalTasks: 10
}

function envelope(action: ManagerAction, overrides?: Partial<ManagerActionEnvelope>): ManagerActionEnvelope {
  return {
    actionId: 'act-1',
    targetRef: 'task-1',
    expectedVersion: 1,
    reason: '测试动作',
    projectId,
    action,
    ...overrides
  }
}

function addTaskPatch(count: number): PlanPatch {
  const changes: PlanChange[] = []
  for (let i = 0; i < count; i += 1) {
    changes.push({
      type: 'add_task',
      item: {
        key: 'k' + i,
        title: '新增任务 ' + i,
        deliverable: '交付物',
        description: '描述',
        taskType: 'content',
        agentRole: 'creative',
        accountTrackId: null,
        accountName: null,
        accountStage: null,
        skuId: null,
        skuCode: null,
        skills: [],
        estimatedCostUsd: 1,
        requiresHumanConfirm: false,
        humanConfirmNote: null,
        dependsOnKey: null,
        executorSupported: true
      }
    })
  }
  return {
    planId: 'plan-1',
    expectedVersion: 1,
    reason: '调整计划',
    changes
  }
}

function updatePriorityPatch(): PlanPatch {
  return {
    planId: 'plan-1',
    expectedVersion: 1,
    reason: '调整优先级',
    changes: [{ type: 'update_priority', taskKey: 't1', priority: 'P0' }]
  }
}

describe('resolveManagerPolicy', () => {
  it('合法项目不传 override 时返回产品默认（能力解锁）；显式关闭的对照按 override 收紧', () => {
    // V1.5 能力默认解锁 §2.1：合并基底是产品默认策略，不是 DEFAULT_MANAGER_POLICY
    const policy = resolveManagerPolicy(store, projectId)
    expect(policy).toEqual(defaultManagerPolicy())
    expect(policy.autoDispatchApprovedTasks).toBe(true)
    expect(policy.autoReprioritizePendingTasks).toBe(true)
    expect(policy.autoReviewInternalDeliveries).toBe(true)
    expect(policy.autoRecoverFailedTasks).toBe(true)
    expect(policy.maxRecoveryAttempts).toBe(3)
    expect(policy.maxAdditionalTasks).toBe(20)

    // 对照：显式关闭派发开关时按 override 收紧，其余保持产品默认
    const closed = resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: false })
    expect(closed.autoDispatchApprovedTasks).toBe(false)
    expect(closed.autoRecoverFailedTasks).toBe(true)
    expect(closed.maxAdditionalTasks).toBe(20)
  })

  it('合并显式 override，并清洗非法开关与上限', () => {
    const policy = resolveManagerPolicy(store, projectId, {
      autoDispatchApprovedTasks: true,
      autoRecoverFailedTasks: false,
      maxRecoveryAttempts: 2.9,
      maxAdditionalTasks: -3
    })
    expect(policy.autoDispatchApprovedTasks).toBe(true)
    expect(policy.autoRecoverFailedTasks).toBe(false)
    expect(policy.maxRecoveryAttempts).toBe(2)
    expect(policy.maxAdditionalTasks).toBe(0)

    const nanPolicy = resolveManagerPolicy(store, projectId, {
      maxRecoveryAttempts: Number.NaN,
      maxAdditionalTasks: Number.POSITIVE_INFINITY
    })
    expect(nanPolicy.maxRecoveryAttempts).toBe(0)
    expect(nanPolicy.maxAdditionalTasks).toBe(0)
  })

  it('项目不存在时忽略任何 override，固定返回最小权限默认值', () => {
    const policy = resolveManagerPolicy(store, 'missing-project', ALL_ON)
    expect(policy).toEqual(DEFAULT_MANAGER_POLICY)
  })
})

describe('authorizeManagerAction 三档授权', () => {
  it('auto 档位（提案/请求审批/提交记忆）在最小权限策略下也直接允许', () => {
    const policy: ManagerPolicy = { ...DEFAULT_MANAGER_POLICY, autoTeamMemberLifecycle: false }
    const cases: ManagerAction[] = [
      { kind: 'propose_plan', payload: { summary: '计划', items: [] } },
      { kind: 'request_approval', payload: { subject: '发布审批', detail: '等待 CEO 确认' } },
      { kind: 'propose_memory', payload: { content: '经验', rationale: '复盘' } }
    ]
    for (const action of cases) {
      const decision = authorizeManagerAction(policy, envelope(action))
      expect(decision.tier).toBe('auto')
      expect(decision.allowed).toBe(true)
      expect(decision.outcome).toBe('allowed')
    }
  })

  it('pre_authorized 档位在最小权限策略（全关、上限 0）下全部拒绝', () => {
    // 显式构造「全关」夹具：默认解锁后 resolveManagerPolicy 不再返回最小权限（§2.6 处置）
    const policy: ManagerPolicy = { ...DEFAULT_MANAGER_POLICY, autoTeamMemberLifecycle: false }
    const cases: ManagerAction[] = [
      { kind: 'propose_plan_patch', payload: updatePriorityPatch() },
      { kind: 'dispatch_task', payload: { taskId: 'task-1' } },
      {
        kind: 'review_delivery',
        payload: { taskId: 'task-1', decision: 'accept', feedback: '通过' }
      },
      { kind: 'resolve_blocker', payload: { taskId: 'task-1', strategy: 'retry' } }
    ]
    for (const action of cases) {
      const decision = authorizeManagerAction(policy, envelope(action))
      expect(decision.tier).toBe('pre_authorized')
      expect(decision.allowed).toBe(false)
      expect(decision.outcome).toBe('denied')
      expect(decision.code).toBe(MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
      expect(decision.reason).toBeTruthy()
    }
  })

  it('开启对应开关后 pre_authorized 档位允许（上限内）', () => {
    const dispatch = authorizeManagerAction(
      { ...ALL_ON },
      envelope({ kind: 'dispatch_task', payload: { taskId: 'task-1' } })
    )
    expect(dispatch.allowed).toBe(true)

    const review = authorizeManagerAction(
      { ...ALL_ON },
      envelope({
        kind: 'review_delivery',
        payload: { taskId: 'task-1', decision: 'accept', feedback: '通过' }
      })
    )
    expect(review.allowed).toBe(true)

    const recover = authorizeManagerAction(
      { ...ALL_ON },
      envelope({ kind: 'resolve_blocker', payload: { taskId: 'task-1', strategy: 'retry' } }),
      { recoveryAttemptsUsed: 2 }
    )
    expect(recover.allowed).toBe(true)

    const patch = authorizeManagerAction(
      { ...ALL_ON, maxAdditionalTasks: 0 },
      envelope({ kind: 'propose_plan_patch', payload: updatePriorityPatch() })
    )
    expect(patch.allowed).toBe(true)
  })

  it('maxRecoveryAttempts 上限生效', () => {
    const policy: ManagerPolicy = { ...ALL_ON, maxRecoveryAttempts: 2 }
    const action: ManagerAction = { kind: 'resolve_blocker', payload: { taskId: 't', strategy: 'retry' } }
    const within = authorizeManagerAction(policy, envelope(action), { recoveryAttemptsUsed: 1 })
    expect(within.allowed).toBe(true)

    const atLimit = authorizeManagerAction(policy, envelope(action), { recoveryAttemptsUsed: 2 })
    expect(atLimit.allowed).toBe(false)
    expect(atLimit.code).toBe(MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
    expect(atLimit.reason).toContain('上限')
  })

  it('maxAdditionalTasks 上限生效：新增任务计入上限，普通调整不计', () => {
    const policy: ManagerPolicy = { ...ALL_ON, maxAdditionalTasks: 2 }
    const addOne = envelope({ kind: 'propose_plan_patch', payload: addTaskPatch(1) })

    const allowed = authorizeManagerAction(policy, addOne, { additionalTasksUsed: 1 })
    expect(allowed.allowed).toBe(true)

    const over = authorizeManagerAction(policy, addOne, { additionalTasksUsed: 2 })
    expect(over.allowed).toBe(false)
    expect(over.reason).toContain('新增任务数超过上限')

    const addThree = authorizeManagerAction(
      policy,
      envelope({ kind: 'propose_plan_patch', payload: addTaskPatch(3) }),
      { additionalTasksUsed: 0 }
    )
    expect(addThree.allowed).toBe(false)
    expect(addThree.reason).toContain('新增任务数超过上限')

    const update = authorizeManagerAction(
      { ...ALL_ON, maxAdditionalTasks: 0 },
      envelope({ kind: 'propose_plan_patch', payload: updatePriorityPatch() }),
      { additionalTasksUsed: 0 }
    )
    expect(update.allowed).toBe(true)
  })
})

describe('受保护操作永不被自动/预授权', () => {
  const protectedCases: Array<{ op: ManagerProtectedOperation; label: string }> = [
    { op: 'publish', label: '对外发布' },
    { op: 'spend', label: '实际扣费' },
    { op: 'budget_change', label: '预算变更' },
    { op: 'goal_change', label: '主要经营目标变更' }
  ]

  const actions: ManagerAction[] = [
    { kind: 'dispatch_task', payload: { taskId: 'task-1' } },
    { kind: 'resolve_blocker', payload: { taskId: 'task-1', strategy: 'retry' } },
    { kind: 'review_delivery', payload: { taskId: 'task-1', decision: 'accept', feedback: '通过' } },
    { kind: 'propose_plan_patch', payload: updatePriorityPatch() },
    { kind: 'propose_memory', payload: { content: '经验', rationale: '复盘' } }
  ]

  it('即使所有开关打开、上限很大，受保护操作仍被拒绝', () => {
    for (const { op, label } of protectedCases) {
      for (const action of actions) {
        const decision = authorizeManagerAction({ ...ALL_ON }, envelope(action), {
          protectedOperations: [op]
        })
        expect(decision.allowed).toBe(false)
        expect(decision.code).toBe(MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
        expect(decision.reason).toContain(label)
      }
    }
  })

  it('request_approval 本身只是登记审批请求，允许提交', () => {
    const decision = authorizeManagerAction(
      { ...DEFAULT_MANAGER_POLICY },
      envelope({
        kind: 'request_approval',
        payload: { subject: '对外发布', detail: '申请发布一条视频' }
      }),
      { protectedOperations: ['publish', 'spend'] }
    )
    expect(decision.allowed).toBe(true)
    expect(decision.tier).toBe('auto')
  })
})

describe('ceo_confirm 与 host_gate 档位', () => {
  it('一律返回 approval_required（allowed=false）', () => {
    const action: ManagerAction = {
      kind: 'request_approval',
      payload: { subject: '预算变更', detail: '申请增加预算' }
    }
    const ctx: ManagerAuthorizationContext = {}
    for (const tier of ['ceo_confirm', 'host_gate'] as const) {
      const decision = authorizeManagerActionForTier(
        tier,
        { ...ALL_ON },
        envelope(action),
        ctx
      )
      expect(decision.tier).toBe(tier)
      expect(decision.allowed).toBe(false)
      expect(decision.outcome).toBe('approval_required')
    }
  })
})
