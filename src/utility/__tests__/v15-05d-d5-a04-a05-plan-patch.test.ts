import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CreateTaskInput, PlanPreviewItem, Task, TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { DEFAULT_MANAGER_POLICY, type ManagerActionEnvelope, type PlanPatch } from '../../shared/manager-contracts'
import { createManagerActionTool } from '../bot/manager-executor'
import { applyPlanPatch, PlanPatchError } from '../coordinator/plan-patch'
import { PlanValidationError } from '../coordinator/plan-graph'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { bumpPlanConfirmation, getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { savePlanTaskKeys, readManagerActionUsage, listManagerActionLedger } from '../db/manager-state'
import { AdeStore } from '../db/store'

interface Fixture {
  store: AdeStore
  projectId: string
  planId: string
  tasks: Record<'A' | 'B' | 'X', Task>
}

function planItem(partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>): PlanPreviewItem {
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

function genericTextExecution(): TaskExecution {
  const execution = genericDocumentExecution()
  return {
    ...execution,
    expectedOutputs: execution.expectedOutputs.map((output) => ({ ...output, kind: 'text' as const }))
  }
}

function workflowExecution(upstreamKey: string, outputKey = 'delivery'): TaskExecution {
  return {
    mode: 'builtin',
    executorId: 'workflow_kit',
    runtimeBindingId: null,
    skillIds: [],
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'task', taskKey: upstreamKey, outputKey } },
      selectionReason: 'D5 A04：保留输入隐含边'
    }
  }
}

function asPlanPatch(planId: string, expectedVersion: number, changes: PlanPatch['changes']): PlanPatch {
  return {
    planId,
    expectedVersion,
    reason: 'D5 A04/A05 动态改边',
    changes
  }
}

function createTask(store: AdeStore, input: CreateTaskInput & { dependsOnTaskIds?: string[] }): Task {
  return store.createTask(input)
}

function setup(planId: string, dbPath = ':memory:'): Fixture {
  const store = new AdeStore(dbPath)
  const project = store.createProject({
    name: 'D5 A04/A05',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  const A = createTask(store, {
    projectId: project.id,
    title: 'A',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const X = createTask(store, {
    projectId: project.id,
    title: 'X',
    agentRole: 'coordinator',
    execution: genericTextExecution()
  })
  const B = createTask(store, {
    projectId: project.id,
    title: 'B',
    agentRole: 'coordinator',
    dependsOnTaskIds: [A.id, X.id],
    execution: genericDocumentExecution()
  })
  store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?').run(JSON.stringify(workflowExecution('X')), B.id)
  if (typeof store.replaceTaskDependencies === 'function') {
    store.replaceTaskDependencies({
      projectId: project.id,
      taskId: B.id,
      dependencies: [
        { upstreamTaskId: A.id, sourceMask: 1 },
        { upstreamTaskId: X.id, sourceMask: 2 }
      ]
    })
  }
  savePlanConfirmation(store, planId, project.id, [A.id, B.id, X.id])
  savePlanTaskKeys(store, planId, [
    { taskKey: 'A', taskId: A.id },
    { taskKey: 'B', taskId: B.id },
    { taskKey: 'X', taskId: X.id }
  ])
  return { store, projectId: project.id, planId, tasks: { A, B, X } }
}

function dependencySnapshot(store: AdeStore, taskId: string): Array<{ upstreamTaskId: string; sourceMask: number }> {
  return store.listTaskDependencies(taskId).map((dependency) => ({
    upstreamTaskId: dependency.upstreamTaskId,
    sourceMask: dependency.sourceMask
  }))
}

function addC(dependsOnKeys: string[] = ['A']): PlanPatch['changes'][number] {
  return {
    type: 'add_task',
    item: planItem({
      key: 'C',
      title: 'C',
      ...({ dependsOnKeys } as Partial<PlanPreviewItem>)
    })
  }
}

function updateDependencies(taskKey: string, dependsOnKeys: string[]): PlanPatch['changes'][number] {
  return { type: 'update_dependencies', taskKey, dependsOnKeys }
}

describe('D5 A04 · applyPlanPatch 动态改边', () => {
  it('补丁新增任务允许合法的 from=task 计划期绑定并写输入依赖', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const fx = setup('d5-a04-valid-task-binding')
    try {
      const result = applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [{
        type: 'add_task',
        item: planItem({ key: 'C', title: 'C', execution: workflowExecution('X') })
      }]))

      expect(result.version).toBe(2)
      expect(result.addedTaskIds).toHaveLength(1)
      expect(dependencySnapshot(fx.store, result.addedTaskIds[0]!)).toEqual([
        { upstreamTaskId: fx.tasks.X.id, sourceMask: 2 }
      ])
      expect(fx.store.getTask(result.addedTaskIds[0]!)?.execution?.workflow?.bindings).toEqual(
        workflowExecution('X').workflow?.bindings
      )
    } finally {
      delete process.env[WORKFLOW_KIT_PLANNING_ENV]
      fx.store.close()
    }
  })

  it.each([
    { name: '未声明输出', upstreamKey: 'X', outputKey: 'missing', reason: '没有声明输出' },
    { name: '类型不符', upstreamKey: 'A', outputKey: 'delivery', reason: '类型不符' }
  ])('补丁新增任务的$name绑定时拒绝且零副作用', ({ upstreamKey, outputKey, reason }) => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const fx = setup(`d5-a04-invalid-${upstreamKey}-${outputKey}`)
    try {
      const beforeTasks = fx.store.listTasks(fx.projectId).map((task) => task.id)
      const beforeDependencies = dependencySnapshot(fx.store, fx.tasks.B.id)
      let failure: unknown
      try {
        applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [{
          type: 'add_task',
          item: planItem({ key: 'C', title: 'C', execution: workflowExecution(upstreamKey, outputKey) })
        }]))
      } catch (error) {
        failure = error
      }

      expect(failure).toBeInstanceOf(PlanPatchError)
      expect((failure as PlanPatchError).code).toBe('WORKFLOW_BINDING_INVALID')
      expect((failure as PlanPatchError).issues).toEqual([
        expect.objectContaining({
          code: 'WORKFLOW_BINDING_INVALID',
          taskKey: 'C',
          reason: expect.stringContaining(reason)
        })
      ])
      expect(fx.store.listTasks(fx.projectId).map((task) => task.id)).toEqual(beforeTasks)
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toEqual(beforeDependencies)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
    } finally {
      delete process.env[WORKFLOW_KIT_PLANNING_ENV]
      fx.store.close()
    }
  })

  it('新增 C 后替换 B 的显式依赖，保留 X 输入隐含边且版本只加一', () => {
    const fx = setup('d5-a04-success')
    try {
      const result = applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [
        addC(),
        updateDependencies('B', ['C'])
      ]))

      expect(result.version).toBe(2)
      expect(result.addedTaskIds).toHaveLength(1)
      const C = fx.store.getTask(result.addedTaskIds[0]!)!
      expect(dependencySnapshot(fx.store, C.id)).toEqual([
        { upstreamTaskId: fx.tasks.A.id, sourceMask: 1 }
      ])
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toHaveLength(2)
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toEqual(expect.arrayContaining([
        { upstreamTaskId: C.id, sourceMask: 1 },
        { upstreamTaskId: fx.tasks.X.id, sourceMask: 2 }
      ]))
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).not.toContainEqual({
        upstreamTaskId: fx.tasks.A.id,
        sourceMask: 1
      })
      expect(getPlanConfirmation(fx.store, fx.planId)).toMatchObject({ version: 2 })
      expect(getPlanConfirmation(fx.store, fx.planId)?.taskIds).toContain(C.id)
    } finally {
      fx.store.close()
    }
  })

  it('最后一项故意失败时新增卡、改边、版本与追加额度全部回滚', async () => {
    const fx = setup('d5-a04-rollback')
    try {
      const beforeTasks = fx.store.listTasks(fx.projectId).map((task) => task.id).sort()
      const beforeDependencies = dependencySnapshot(fx.store, fx.tasks.B.id)
      const beforeAuditCount = fx.store.listAuditLogs(fx.projectId).length
      let starts = 0
      const tool = createManagerActionTool({
        store: fx.store,
        projectId: fx.projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 1 },
        startWorkflow: () => {
          starts += 1
        }
      })
      const patch = asPlanPatch(fx.planId, 1, [
        addC(),
        updateDependencies('B', ['A', 'C']),
        { type: 'update_priority', taskKey: 'missing', priority: 'P0' }
      ])
      const envelope: ManagerActionEnvelope = {
        actionId: 'd5-a04-rollback-action',
        projectId: fx.projectId,
        targetRef: fx.planId,
        expectedVersion: 1,
        reason: patch.reason,
        action: { kind: 'propose_plan_patch', payload: patch }
      }

      const receipt = await tool.execute(envelope)
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('不在计划')
      expect(fx.store.listTasks(fx.projectId).map((task) => task.id).sort()).toEqual(beforeTasks)
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toEqual(beforeDependencies)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
      expect(readManagerActionUsage(fx.store, fx.projectId).additionalTasksUsed).toBe(0)
      expect(listManagerActionLedger(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAuditLogs(fx.projectId)).toHaveLength(beforeAuditCount)
      expect(starts).toBe(0)
    } finally {
      fx.store.close()
    }
  })

  it('先收集全部 key，新增任务可以依赖同补丁后面声明的任务', () => {
    const fx = setup('d5-a04-forward-reference')
    try {
      const result = applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [
        {
          type: 'add_task',
          item: planItem({
            key: 'C',
            title: 'C',
            ...({ dependsOnKeys: ['D'] } as Partial<PlanPreviewItem>)
          })
        },
        {
          type: 'add_task',
          item: planItem({
            key: 'D',
            title: 'D',
            ...({ dependsOnKeys: ['A'] } as Partial<PlanPreviewItem>)
          })
        },
        updateDependencies('B', ['C'])
      ]))

      const byTitle = new Map(fx.store.listTasks(fx.projectId).map((task) => [task.title, task]))
      expect(result.version).toBe(2)
      expect(dependencySnapshot(fx.store, byTitle.get('C')!.id)).toEqual([
        { upstreamTaskId: byTitle.get('D')!.id, sourceMask: 1 }
      ])
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toEqual(expect.arrayContaining([
        { upstreamTaskId: byTitle.get('C')!.id, sourceMask: 1 },
        { upstreamTaskId: fx.tasks.X.id, sourceMask: 2 }
      ]))
    } finally {
      fx.store.close()
    }
  })

  it('最终图自环使用计划任务 key 报错且不改变版本或关系', () => {
    const fx = setup('d5-a04-self-cycle')
    try {
      const before = dependencySnapshot(fx.store, fx.tasks.B.id)
      let failure: unknown
      try {
        applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [
          updateDependencies('B', ['B'])
        ]))
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(PlanValidationError)
      expect((failure as PlanValidationError).issues[0]).toMatchObject({
        code: 'INVALID_DEPENDENCY_GRAPH',
        taskKey: 'B',
        field: 'dependsOnKeys'
      })
      expect(dependencySnapshot(fx.store, fx.tasks.B.id)).toEqual(before)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
    } finally {
      fx.store.close()
    }
  })

  it('todo 但已有历史 AgentRun 的任务仍禁止改边', () => {
    const fx = setup('d5-a04-historical-run')
    try {
      fx.store.createAgentRun({
        taskId: fx.tasks.B.id,
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        status: 'succeeded',
        costUsd: 0
      })
      expect(() => applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [
        updateDependencies('B', ['A'])
      ]))).toThrow(/已有执行记录/)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
    } finally {
      fx.store.close()
    }
  })

  it('todo 但存在 claiming Workflow 启动记录时禁止改边', () => {
    const fx = setup('d5-a04-claiming-workflow')
    try {
      const now = new Date().toISOString()
      fx.store.db.prepare(
        `INSERT INTO workflow_task_starts (
          id, project_id, task_id, request_digest, attempt, kit_id, kit_version, plan_hash,
          confirmed_json, goal, state, run_id, failure_reason, settled_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, 'research-report', '1.0.0', 'plan', '{}', '', 'claiming',
          NULL, NULL, NULL, ?, ?)`
      ).run('wfstart-d5-a04', fx.projectId, fx.tasks.B.id, 'digest-d5-a04', now, now)

      expect(() => applyPlanPatch(fx.store, fx.projectId, asPlanPatch(fx.planId, 1, [
        updateDependencies('B', ['A'])
      ]))).toThrow(/Workflow/)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
    } finally {
      fx.store.close()
    }
  })
})

describe('D5 A05 · 计划版本条件写', () => {
  it('两个连接持同一 expectedVersion 时只有一次写入，另一次映射为 stale version', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tk-money-d5-a05-'))
    const dbPath = join(directory, 'ade.sqlite')
    const first = setup('d5-a05-cas', dbPath)
    const second = new AdeStore(dbPath)
    try {
      const applied = applyPlanPatch(first.store, first.projectId, asPlanPatch(first.planId, 1, [
        updateDependencies('B', ['A'])
      ]))
      expect(applied.version).toBe(2)

      let conflict: unknown
      try {
        applyPlanPatch(second, first.projectId, asPlanPatch(first.planId, 1, [
          updateDependencies('B', [])
        ]))
      } catch (error) {
        conflict = error
      }
      expect(conflict).toBeInstanceOf(PlanPatchError)
      expect((conflict as PlanPatchError).code).toBe('PLAN_PATCH_STALE_VERSION')
      expect(getPlanConfirmation(second, first.planId)?.version).toBe(2)
      expect(bumpPlanConfirmation(
        second,
        first.planId,
        first.projectId,
        getPlanConfirmation(second, first.planId)?.taskIds,
        1
      )).toBeNull()
      expect(getPlanConfirmation(second, first.planId)?.version).toBe(2)
      expect(dependencySnapshot(second, first.tasks.B.id)).toEqual(expect.arrayContaining([
        { upstreamTaskId: first.tasks.A.id, sourceMask: 1 },
        { upstreamTaskId: first.tasks.X.id, sourceMask: 2 }
      ]))
    } finally {
      second.close()
      first.store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('相同 actionId 与规范化内容重投返回首次原回执，不重复执行、唤醒或消耗追加额度', async () => {
    const fx = setup('d5-a05-replay-same')
    try {
      let starts = 0
      const tool = createManagerActionTool({
        store: fx.store,
        projectId: fx.projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 1 },
        startWorkflow: () => {
          starts += 1
        }
      })
      const patch = asPlanPatch(fx.planId, 1, [addC(), updateDependencies('B', ['A', 'C'])])
      const action: ManagerActionEnvelope = {
        actionId: 'd5-a05-replay-action',
        projectId: fx.projectId,
        targetRef: fx.planId,
        expectedVersion: 1,
        reason: patch.reason,
        action: { kind: 'propose_plan_patch', payload: patch }
      }
      const applied = await tool.execute(action)
      expect(applied.status).toBe('applied')
      const originalLedger = listManagerActionLedger(fx.store, fx.projectId)
      const originalAudit = fx.store.listAuditLogs(fx.projectId)
      const reordered: ManagerActionEnvelope = {
        action: {
          kind: 'propose_plan_patch',
          payload: {
            changes: patch.changes,
            reason: patch.reason,
            expectedVersion: patch.expectedVersion,
            planId: patch.planId
          }
        },
        reason: action.reason,
        expectedVersion: action.expectedVersion,
        targetRef: action.targetRef,
        projectId: action.projectId,
        actionId: action.actionId
      }

      const replayed = await tool.execute(reordered)

      expect(replayed).toEqual(applied)
      expect(replayed).toEqual(originalLedger[0]!.receipt)
      expect(starts).toBe(1)
      expect(readManagerActionUsage(fx.store, fx.projectId).additionalTasksUsed).toBe(1)
      expect(listManagerActionLedger(fx.store, fx.projectId)).toEqual(originalLedger)
      expect(fx.store.listAuditLogs(fx.projectId)).toEqual(originalAudit)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
    } finally {
      fx.store.close()
    }
  })

  it('相同 actionId 异内容重投返回明确冲突，保留首次账本、计划与额度', async () => {
    const fx = setup('d5-a05-replay-conflict')
    try {
      let starts = 0
      const tool = createManagerActionTool({
        store: fx.store,
        projectId: fx.projectId,
        policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 1 },
        startWorkflow: () => {
          starts += 1
        }
      })
      const patch = asPlanPatch(fx.planId, 1, [addC()])
      const action: ManagerActionEnvelope = {
        actionId: 'd5-a05-conflict-action',
        projectId: fx.projectId,
        targetRef: fx.planId,
        expectedVersion: 1,
        reason: patch.reason,
        action: { kind: 'propose_plan_patch', payload: patch }
      }
      expect((await tool.execute(action)).status).toBe('applied')
      const originalLedger = listManagerActionLedger(fx.store, fx.projectId)
      const originalTasks = fx.store.listTasks(fx.projectId).map((task) => task.id)

      const conflict = await tool.execute({
        ...action,
        action: {
          kind: 'propose_plan_patch',
          payload: { ...patch, changes: [addC(['X'])] }
        }
      })

      expect(conflict.status).toBe('conflict')
      expect(conflict.reason).toContain('内容冲突')
      expect(conflict.reason).toContain('MANAGER_ACTION_DUPLICATE')
      expect(conflict.reason).not.toContain('STALE_VERSION')
      expect(starts).toBe(1)
      expect(readManagerActionUsage(fx.store, fx.projectId).additionalTasksUsed).toBe(1)
      expect(listManagerActionLedger(fx.store, fx.projectId)).toEqual(originalLedger)
      expect(fx.store.listTasks(fx.projectId).map((task) => task.id)).toEqual(originalTasks)
      expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
    } finally {
      fx.store.close()
    }
  })
})
