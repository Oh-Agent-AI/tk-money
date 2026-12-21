import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { DEFAULT_MANAGER_POLICY, type ManagerActionEnvelope, type PlanPatch } from '../../shared/manager-contracts'
import { createManagerActionTool, type ManagerActionToolOptions } from '../bot/manager-executor'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { listManagerActionLedger, savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'

interface Fixture {
  store: AdeStore
  projectId: string
  planId: string
  tasks: Record<'upstream' | 'required', Task>
}

let directory: string
let first: Fixture
let second: AdeStore

function setup(dbPath: string): Fixture {
  const store = new AdeStore(dbPath)
  const project = store.createProject({
    name: 'D5 N1 Manager 补丁竞态',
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
    acceptanceCriteria: ['基础验收'],
    execution: genericDocumentExecution()
  })
  const planId = 'd5-n1-race'
  savePlanConfirmation(store, planId, project.id, [upstream.id, required.id])
  savePlanTaskKeys(store, planId, [
    { taskKey: 'upstream', taskId: upstream.id },
    { taskKey: 'required', taskId: required.id }
  ])
  return { store, projectId: project.id, planId, tasks: { upstream, required } }
}

function action(changes: PlanPatch['changes']): ManagerActionEnvelope {
  const payload: PlanPatch = {
    planId: first.planId,
    expectedVersion: 1,
    reason: 'N1 双连接竞态',
    changes
  }
  return {
    actionId: 'n1-race-action',
    projectId: first.projectId,
    targetRef: first.planId,
    expectedVersion: 1,
    reason: payload.reason,
    action: { kind: 'propose_plan_patch', payload }
  }
}

function state(store: AdeStore): unknown {
  return {
    plan: getPlanConfirmation(store, first.planId),
    tasks: store.listTasks(first.projectId),
    dependencies: store.listTasks(first.projectId).map((task) => ({
      taskId: task.id,
      dependencies: store.listTaskDependencies(task.id)
    })),
    ledger: listManagerActionLedger(store, first.projectId),
    audit: store.listAuditLogs(first.projectId)
  }
}

function toolWithHooks(hooks: {
  afterPlanPatchAuthorization?: () => void
  afterPlanPatchGraphValidation?: () => void
}, startWorkflow: () => void) {
  const options: ManagerActionToolOptions = {
    store: first.store,
    projectId: first.projectId,
    policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true },
    startWorkflow
  }
  return createManagerActionTool(Object.assign(options, hooks))
}

function acceptancePatch(): PlanPatch['changes'] {
  return [{
    type: 'update_pending_task',
    taskKey: 'required',
    patch: { acceptanceCriteria: ['基础验收', 'Manager 补充验收'] }
  }]
}

describe('D5 N1 · Manager 补丁双连接竞态', () => {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tk-money-d5-n1-'))
    first = setup(join(directory, 'ade.sqlite'))
    second = new AdeStore(first.store.dbPath)
  })

  afterEach(() => {
    second.close()
    first.store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('授权后另一连接新增验收约束，事务内重授权为人工确认且不覆盖', async () => {
    let starts = 0
    let hooks = 0
    let afterExternalWrite: unknown
    const tool = toolWithHooks({
      afterPlanPatchAuthorization: () => {
        hooks += 1
        second.updateTask({
          taskId: first.tasks.required.id,
          acceptanceCriteria: ['基础验收', '另一连接新增验收'],
          actor: 'user'
        })
        afterExternalWrite = state(second)
      }
    }, () => {
      starts += 1
    })

    const receipt = await tool.execute(action(acceptancePatch()))

    expect(hooks).toBe(1)
    expect(receipt.status, receipt.reason).toBe('approval_required')
    expect(receipt.reason).toContain('验收标准')
    expect(state(second)).toEqual(afterExternalWrite)
    expect(second.getTask(first.tasks.required.id)?.acceptanceCriteria).toEqual(['基础验收', '另一连接新增验收'])
    expect(getPlanConfirmation(second, first.planId)?.version).toBe(1)
    expect(listManagerActionLedger(second, first.projectId)).toHaveLength(0)
    expect(starts).toBe(0)
  })

  it('最终图后另一连接改任务内容，快照冲突且不覆盖新验收', async () => {
    let starts = 0
    let hooks = 0
    let afterExternalWrite: unknown
    const tool = toolWithHooks({
      afterPlanPatchGraphValidation: () => {
        hooks += 1
        second.updateTask({
          taskId: first.tasks.required.id,
          acceptanceCriteria: ['基础验收', '最终图后的新验收'],
          actor: 'user'
        })
        afterExternalWrite = state(second)
      }
    }, () => {
      starts += 1
    })

    const receipt = await tool.execute(action(acceptancePatch()))

    expect(hooks).toBe(1)
    expect(receipt.status, receipt.reason).toBe('conflict')
    expect(receipt.reason).toContain('PLAN_PATCH_TASK_SNAPSHOT_CONFLICT')
    expect(state(second)).toEqual(afterExternalWrite)
    expect(second.getTask(first.tasks.required.id)?.acceptanceCriteria).toEqual(['基础验收', '最终图后的新验收'])
    expect(getPlanConfirmation(second, first.planId)?.version).toBe(1)
    expect(listManagerActionLedger(second, first.projectId)).toHaveLength(0)
    expect(starts).toBe(0)
  })

  it('最终图后另一连接改依赖关系，快照冲突且不用旧边覆盖', async () => {
    let starts = 0
    let hooks = 0
    let afterExternalWrite: unknown
    const tool = toolWithHooks({
      afterPlanPatchGraphValidation: () => {
        hooks += 1
        second.replaceTaskDependencies({
          projectId: first.projectId,
          taskId: first.tasks.required.id,
          dependencies: []
        })
        afterExternalWrite = state(second)
      }
    }, () => {
      starts += 1
    })

    const receipt = await tool.execute(action([
      { type: 'update_dependencies', taskKey: 'required', dependsOnKeys: ['upstream'] }
    ]))

    expect(hooks).toBe(1)
    expect(receipt.status, receipt.reason).toBe('conflict')
    expect(receipt.reason).toContain('PLAN_PATCH_TASK_SNAPSHOT_CONFLICT')
    expect(state(second)).toEqual(afterExternalWrite)
    expect(second.listTaskDependencies(first.tasks.required.id)).toEqual([])
    expect(getPlanConfirmation(second, first.planId)?.version).toBe(1)
    expect(listManagerActionLedger(second, first.projectId)).toHaveLength(0)
    expect(starts).toBe(0)
  })
})
