import { genericDocumentExecution } from '../../shared/execution'
import { describe, expect, it } from 'vitest'
import type { PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import { DEFAULT_MANAGER_POLICY, type PlanPatch } from '../../shared/manager-contracts'
import { confirmPlan, rememberPlanPreview } from '../coordinator/planner'
import { applyPlanPatch, PlanPatchError } from '../coordinator/plan-patch'
import { AdeStore } from '../db/store'
import { getPlanConfirmation, getLatestPlanConfirmation } from '../db/analytics'
import { getPlanTaskKeyMap, readManagerActionUsage, listManagerActionLedger } from '../db/manager-state'
import { createManagerActionTool } from '../bot/manager-executor'

function item(
  partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>
): PlanPreviewItem {
  return {
    deliverable: '交付物',
    description: '说明',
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

function setupPlan(token = 'plan_patch'): {
  store: AdeStore
  projectId: string
  planId: string
  taskIds: Record<string, string>
} {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'PlanPatch 测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  const preview: PlanPreview = {
    previewToken: token,
    projectId: project.id,
    prompt: '测试计划',
    scope: {},
    summary: '测试计划',
    items: [
      item({ key: 'content', title: '内容任务' }),
      item({ key: 'publish', title: '发布任务', dependsOnKey: 'content' })
    ],
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  }
  rememberPlanPreview(preview)
  const confirmed = confirmPlan(store, { previewToken: token, projectId: project.id })
  expect(confirmed.createdTasks).toHaveLength(2)
  const byTitle = new Map(confirmed.createdTasks.map((task) => [task.title, task.id]))
  return {
    store,
    projectId: project.id,
    planId: token,
    taskIds: { content: byTitle.get('内容任务')!, publish: byTitle.get('发布任务')! }
  }
}

describe('MGR-07 PlanPatch 守门（SPEC V1.1 §7.4）', () => {
  it('确认计划持久化 version=1 与任务 key 映射；四种变更在同一事务内生效且版本 +1', () => {
    const { store, projectId, planId, taskIds } = setupPlan('plan_four_changes')
    try {
      const confirmation = getPlanConfirmation(store, planId)!
      expect(confirmation.version).toBe(1)
      expect(getPlanTaskKeyMap(store, planId).get('content')).toBe(taskIds.content)
      expect(getLatestPlanConfirmation(store, projectId)?.previewToken).toBe(planId)

      const patch: PlanPatch = {
        planId,
        expectedVersion: 1,
        reason: '按新信息调整计划',
        changes: [
          { type: 'update_priority', taskKey: 'content', priority: 'P0' },
          {
            type: 'update_pending_task',
            taskKey: 'content',
            patch: {
              title: '内容任务（修订）',
              description: '更具体的要求',
              acceptanceCriteria: ['有明确来源'],
              priority: 'P2',
              inputRefs: ['asset_brief_1']
            }
          },
          {
            type: 'add_task',
            item: item({
              key: 'extra',
              title: '新增调研',
              dependsOnKey: 'content',
              priority: 'P1'
            })
          },
          { type: 'cancel_pending_task', taskKey: 'publish', reason: '暂不发布' }
        ]
      }
      const result = applyPlanPatch(store, projectId, patch)
      expect(result.previousVersion).toBe(1)
      expect(result.version).toBe(2)
      expect(getPlanConfirmation(store, planId)?.version).toBe(2)
      const content = store.getTask(taskIds.content)!
      expect(content.title).toBe('内容任务（修订）')
      expect(content.priority).toBe('P2')
      expect(content.description).toBe('更具体的要求')
      expect(content.acceptanceCriteria).toEqual(['有明确来源'])
      expect(content.inputRefs).toEqual(['asset_brief_1'])
      expect(store.getTask(taskIds.publish)?.status).toBe('cancelled')

      const added = store.listTasks(projectId).find((task) => task.title === '新增调研')!
      expect(added.parentTaskId).toBe(taskIds.content)
      expect(getPlanConfirmation(store, planId)?.taskIds).toContain(added.id)
      expect(getPlanTaskKeyMap(store, planId).get('extra')).toBe(added.id)
    } finally {
      store.close()
    }
  })

  it('版本冲突、已启动任务、非白名单字段和变更失败都整体拒绝且不改版本或任务', () => {
    const { store, projectId, planId, taskIds } = setupPlan('plan_patch_guards')
    try {
      const stale = PlanPatchError
      try {
        applyPlanPatch(store, projectId, {
          planId,
          expectedVersion: 99,
          reason: '过期',
          changes: [{ type: 'update_priority', taskKey: 'content', priority: 'P0' }]
        })
        expect.unreachable('应拒绝过期版本')
      } catch (err) {
        expect(err).toBeInstanceOf(stale)
        expect((err as PlanPatchError).code).toBe('PLAN_PATCH_STALE_VERSION')
      }

      const running = store.transitionTask({
        taskId: taskIds.content,
        toStatus: 'running',
        actor: 'bot'
      })
      expect(running.status).toBe('running')
      expect(() =>
        applyPlanPatch(store, projectId, {
          planId,
          expectedVersion: 1,
          reason: '尝试改已启动任务',
          changes: [{ type: 'update_priority', taskKey: 'content', priority: 'P0' }]
        })
      ).toThrow(/PlanPatch 只能改尚未启动/)

      // 白名单之外的 taskId 字段不能被偷偷覆盖
      const illegalFieldChange = {
        type: 'update_pending_task',
        taskKey: 'publish',
        patch: { taskId: 'hijacked' }
      } as unknown as PlanPatch['changes'][number]
      expect(() =>
        applyPlanPatch(store, projectId, {
          planId,
          expectedVersion: 1,
          reason: '尝试越权字段',
          changes: [illegalFieldChange]
        })
      ).toThrow(/不允许通过 PlanPatch 修改字段/)

      // 第一条合法、第二条失败 → 事务回滚，优先级与版本不变
      expect(() =>
        applyPlanPatch(store, projectId, {
          planId,
          expectedVersion: 1,
          reason: '混合成功与失败',
          changes: [
            { type: 'update_priority', taskKey: 'publish', priority: 'P0' },
            { type: 'update_priority', taskKey: 'missing-key', priority: 'P2' }
          ]
        })
      ).toThrow(/不在计划/)
      expect(store.getTask(taskIds.publish)?.priority).toBe('P1')
      expect(getPlanConfirmation(store, planId)?.version).toBe(1)
    } finally {
      store.close()
    }
  })

  it('经管理动作工具应用：宿主版本冲突回执、成功后唤醒执行循环；新增任务上限跨回合累计', async () => {
    const { store, projectId, planId, taskIds } = setupPlan('plan_patch_tool')
    try {
      let starts = 0
      const tool = createManagerActionTool({
        store,
        projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 1 },
        startWorkflow: () => {
          starts += 1
        }
      })
      const actionEnvelope = (actionId: string, expectedVersion: number, changes: PlanPatch['changes']) => ({
        actionId,
        projectId,
        targetRef: planId,
        expectedVersion,
        reason: '调整计划',
        action: { kind: 'propose_plan_patch' as const, payload: { planId, expectedVersion, reason: '调整计划', changes } }
      })
      const conflict = await tool.execute(
        actionEnvelope('patch-conflict', 99, [
          { type: 'update_priority', taskKey: 'publish', priority: 'P0' }
        ])
      )
      expect(conflict.status).toBe('conflict')
      expect(conflict.reason).toContain('ACTION_STALE_VERSION')
      expect(starts).toBe(0)

      const applied = await tool.execute(
        actionEnvelope('patch-1', 1, [
          { type: 'update_priority', taskKey: 'publish', priority: 'P0' },
          {
            type: 'add_task',
            item: item({ key: 'extra1', title: '新增任务一', dependsOnKey: taskIds.content })
          }
        ])
      )
      expect(applied.status).toBe('applied')
      expect(applied.reason).toContain('版本 1 → 2')
      expect(starts).toBe(1)
      expect(store.getTask(taskIds.publish)?.priority).toBe('P0')
      expect(getPlanConfirmation(store, planId)?.version).toBe(2)
      expect(readManagerActionUsage(store, projectId).additionalTasksUsed).toBe(1)
      expect(listManagerActionLedger(store, projectId)).toHaveLength(1)

      const secondAdd = await tool.execute(
        actionEnvelope('patch-2', 2, [
          { type: 'add_task', item: item({ key: 'extra2', title: '新增任务二' }) }
        ])
      )
      expect(secondAdd.status).toBe('rejected')
      expect(secondAdd.reason).toContain('新增任务数超过上限')
      expect(getPlanConfirmation(store, planId)?.version).toBe(2)
      expect(starts).toBe(1)
    } finally {
      store.close()
    }
  })
})
