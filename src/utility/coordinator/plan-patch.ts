/**
 * 已确认计划的有界变更（SPEC V1.1 §7.4、V1.5 D5 §3）。
 *
 * 只能修改尚未启动、没有执行痕迹或活动领取的 todo 任务。补丁先收集全部任务 key，
 * 在内存中形成最终依赖图并完成校验，再在一个事务内写入；每次成功只递增一次计划版本。
 * 新增任务沿用统一计划校验，补丁本身不能扩大浏览器来源授权。
 */
import type { PlanPatch, GoalRef, ManagerPlanItem } from '../../shared/manager-contracts'
import type {
  CreateTaskInput,
  SkillMeta,
  Task,
  UpdateTaskInput
} from '../../shared/contracts'
import { stampPreviewItem } from '../../shared/execution'
import { normalizeDependencyKeys, workflowInputDependencyKeys } from '../../shared/dependency-keys'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { withDeferredWorkOrderRechecks } from '../db/work-order-recheck-wiring'
import { bumpPlanConfirmation, getPlanConfirmation } from '../db/analytics'
import {
  TASK_DEPENDENCY_SOURCE_EXPLICIT,
  TASK_DEPENDENCY_SOURCE_INPUT,
  type TaskDependencyInput
} from '../db/task-dependencies'
import {
  getPlanTaskKeyMap,
  resolvePlanTaskKey,
  savePlanTaskKeys,
  type PlanTaskKeyEntry
} from '../db/manager-state'
import { normalizeManagerPlanItemForHost, projectPlanScope } from './manager-plan-preview'
import { PlanValidationError, validatePlanGraph, type PlanGraphNode } from './plan-graph'
import { planAcceptanceCriteria } from './planner'
import { formatPlanIssues, validateWorkflowTaskBindings, type PlanIssue } from './plan-validation'

export class PlanPatchError extends Error {
  readonly issues: readonly PlanIssue[]
  constructor(
    readonly code: string,
    message: string,
    issues: readonly PlanIssue[] = []
  ) {
    super(`${code}: ${message}`)
    this.name = 'PlanPatchError'
    this.issues = issues
  }
}

export interface ApplyPlanPatchResult {
  planId: string
  previousVersion: number
  version: number
  addedTaskIds: string[]
  changedTaskIds: string[]
}

export interface ApplyPlanPatchOptions {
  skills?: readonly SkillMeta[]
  /** 同步竞态测试钩子：最终图校验后、首次条件写取得锁之前 */
  afterGraphValidation?: () => void
  /** 取得计划写锁并复核任务快照后、任何业务写入前同步执行 */
  beforeWrite?: () => void
}

interface PendingAddition {
  key: string
  input: CreateTaskInput
  explicitKeys: string[]
  implicitKeys: string[]
}

function reject(code: string, message: string): never {
  throw new PlanPatchError(code, message)
}

function assertPendingPlanTask(store: AdeStore, task: Task): void {
  if (task.status !== 'todo') {
    reject(
      'PLAN_PATCH_TASK_NOT_PENDING',
      `任务「${task.title}」（${task.id}）当前为 ${task.status}，PlanPatch 只能改尚未启动的 todo 任务`
    )
  }
  if (store.listAgentRuns(task.id).length > 0 || store.listWorkflowRuns({ taskId: task.id }).length > 0) {
    reject(
      'PLAN_PATCH_TASK_ALREADY_STARTED',
      `任务「${task.title}」（${task.id}）已有执行记录，不能通过 PlanPatch 修改；请走取消/重跑机制`
    )
  }
  const activeWorkflowClaim = store.db.prepare(
    `SELECT 1 AS claimed FROM workflow_task_starts
      WHERE task_id = ? AND state = 'claiming' LIMIT 1`
  ).get(task.id)
  const activeWorkerScope = store.db.prepare(
    `SELECT 1 AS claimed FROM collab_worker_scopes
      WHERE task_id = ? AND status = 'active' LIMIT 1`
  ).get(task.id)
  if (activeWorkflowClaim || activeWorkerScope) {
    reject(
      'PLAN_PATCH_TASK_ALREADY_CLAIMED',
      `任务「${task.title}」（${task.id}）已有活动 Workflow 启动或 Worker 领取，不能通过 PlanPatch 修改`
    )
  }
}

function prepareTaskFromPatchItem(
  store: AdeStore,
  projectId: string,
  item: ManagerPlanItem,
  options: { skills?: readonly SkillMeta[] }
): CreateTaskInput {
  const normalized = normalizeManagerPlanItemForHost(store, projectId, item, projectPlanScope({
    ...(options.skills ? { skills: options.skills } : {})
  }), { allowTaskBindings: true })
  const stamped = stampPreviewItem(normalized, false)
  const execution = stamped.execution ?? reject('PLAN_PATCH_TASK_INVALID', `新增任务「${item.title}」缺少执行契约`)

  const activeObjective = store.getActiveObjective(projectId)
  let objectiveId: string | null = null
  let contributesTo: GoalRef[] | undefined
  if (item.contributesTo && item.contributesTo.length > 0) {
    if (!activeObjective) {
      reject('PLAN_PATCH_TASK_INVALID', `新增任务「${item.title}」引用了 KR，但项目当前没有活跃目标`)
    }
    const krIds = new Set(store.listKeyResults(activeObjective.id).map((kr) => kr.id))
    for (const ref of item.contributesTo) {
      if (ref.kind !== 'existing_kr' || !krIds.has(ref.id)) {
        reject(
          'PLAN_PATCH_TASK_INVALID',
          `新增任务「${item.title}」的 contributesTo 只能引用当前活跃目标的真实 KR ID`
        )
      }
    }
    objectiveId = activeObjective.id
    contributesTo = item.contributesTo
  } else if (item.contributesTo) {
    contributesTo = []
  }

  const account = item.accountTrackId ? store.getAccountTrack(item.accountTrackId) : null
  const criteria = planAcceptanceCriteria(stamped, execution, account?.stage === 'warmup')
  const activeSprint = store.getActiveSprint(projectId)
  return {
    projectId,
    accountTrackId: item.accountTrackId,
    skuId: item.skuId,
    parentTaskId: null,
    sprintId: activeSprint?.id ?? null,
    taskType: item.taskType,
    title: item.title.trim(),
    deliverable: item.deliverable,
    description: item.description,
    assignee: item.agentRole,
    priority: item.priority,
    acceptanceCriteria: criteria,
    agentRole: item.agentRole,
    skills: item.skills,
    execution,
    objectiveId,
    contributesTo,
    inputRefs: item.inputRefs,
    estimatedCostUsd: item.estimatedCostUsd
  }
}

function normalizedDependencyKeys(item: ManagerPlanItem): string[] {
  try {
    return normalizeDependencyKeys(item)
  } catch (error) {
    throw new PlanValidationError(
      `新增任务「${item.title}」的依赖无效：${error instanceof Error ? error.message : String(error)}`,
      item.key
    )
  }
}

function normalizedWorkflowDependencyKeys(item: ManagerPlanItem, input: CreateTaskInput): string[] {
  try {
    return workflowInputDependencyKeys(input.execution)
  } catch (error) {
    throw new PlanValidationError(
      `新增任务「${item.title}」的输入依赖无效：${error instanceof Error ? error.message : String(error)}`,
      item.key
    )
  }
}

function updatedDependencyKeys(taskKey: string, input: unknown): string[] {
  if (!Array.isArray(input)) {
    throw new PlanValidationError(`任务「${taskKey}」的 dependsOnKeys 必须是数组`, taskKey, 'dependsOnKeys')
  }
  try {
    return normalizeDependencyKeys({ dependsOnKeys: input })
  } catch (error) {
    throw new PlanValidationError(
      `任务「${taskKey}」的依赖无效：${error instanceof Error ? error.message : String(error)}`,
      taskKey,
      'dependsOnKeys'
    )
  }
}

function dependencyInputs(explicitTaskIds: string[], implicitTaskIds: string[]): TaskDependencyInput[] {
  return [
    ...explicitTaskIds.map((upstreamTaskId) => ({
      upstreamTaskId,
      sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
    })),
    ...implicitTaskIds.map((upstreamTaskId) => ({
      upstreamTaskId,
      sourceMask: TASK_DEPENDENCY_SOURCE_INPUT
    }))
  ]
}

function taskContentAndDependenciesSnapshot(store: AdeStore, taskId: string): string {
  return JSON.stringify({
    task: store.getTask(taskId),
    dependencies: store.listTaskDependencies(taskId)
  })
}

function lockPlanForPatch(store: AdeStore, projectId: string, patch: PlanPatch): void {
  try {
    const result = store.db.prepare(`
      UPDATE plan_confirmations SET version = version
      WHERE preview_token = ? AND project_id = ? AND version = ?
    `).run(patch.planId, projectId, patch.expectedVersion)
    if (Number(result.changes) !== 1) {
      reject(
        'PLAN_PATCH_STALE_VERSION',
        `计划版本冲突：预期 ${patch.expectedVersion}，计划已变化或不存在`
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('database is locked') || message.includes('database is busy')) {
      reject(
        'PLAN_PATCH_TASK_SNAPSHOT_CONFLICT',
        '计划补丁无法取得写锁，任务内容或依赖可能已被另一连接修改；请刷新后重新提交'
      )
    }
    throw error
  }
}

const PENDING_PATCH_KEYS = new Set([
  'title',
  'deliverable',
  'description',
  'acceptanceCriteria',
  'priority',
  'inputRefs'
])

export function applyPlanPatch(
  store: AdeStore,
  projectId: string,
  patch: PlanPatch,
  options: ApplyPlanPatchOptions = {}
): ApplyPlanPatchResult {
  return withTransaction(store, () =>
    withDeferredWorkOrderRechecks(store, () => {
      const plan = getPlanConfirmation(store, patch.planId)
      if (!plan || plan.projectId !== projectId) {
        reject('PLAN_PATCH_PLAN_NOT_FOUND', `计划不存在或不属于当前项目：${patch.planId}`)
      }
      if (plan.version !== patch.expectedVersion) {
        reject(
          'PLAN_PATCH_STALE_VERSION',
          `计划版本冲突：预期 ${patch.expectedVersion}，当前 ${plan.version}`
        )
      }
      if (!Array.isArray(patch.changes) || patch.changes.length === 0) {
        reject('PLAN_PATCH_INVALID', 'PlanPatch 至少需要一项变更')
      }

      const project = store.getProject(projectId)
      if (!project) reject('PLAN_PATCH_PLAN_NOT_FOUND', `项目不存在：${projectId}`)
      const keyMap = getPlanTaskKeyMap(store, patch.planId)
      const keyByTaskId = new Map<string, string>()
      for (const [taskKey, taskId] of keyMap) keyByTaskId.set(taskId, taskKey)
      const taskIds = [...plan.taskIds]
      for (const taskId of taskIds) keyMap.set(taskId, taskId)
      const additions = new Map<string, PendingAddition>()
      const dependencyOverrides = new Map<string, string[]>()
      const taskUpdates: UpdateTaskInput[] = []
      const cancellations: Array<{ task: Task; reason: string }> = []
      const changedTaskIds: string[] = []

      const resolvePlanTask = (taskKey: string): Task => {
        const taskId = resolvePlanTaskKey(store, patch.planId, taskKey, plan.taskIds)
        if (!taskId) {
          reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `任务 key「${taskKey}」不在计划 ${patch.planId} 中`)
        }
        const task = store.getTask(taskId)
        if (!task || task.projectId !== projectId) {
          reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `任务 key「${taskKey}」对应的任务不存在或不属于当前项目`)
        }
        assertPendingPlanTask(store, task)
        return task
      }

      for (const change of patch.changes) {
        switch (change.type) {
          case 'add_task': {
            const item = change.item
            if (!item.key?.trim()) reject('PLAN_PATCH_TASK_INVALID', '新增任务缺少 key')
            if (keyMap.has(item.key) || additions.has(item.key)) {
              reject('PLAN_PATCH_TASK_INVALID', `新增任务的 key「${item.key}」与计划已有任务重复`)
            }
            const input = prepareTaskFromPatchItem(store, projectId, item, options)
            additions.set(item.key, {
              key: item.key,
              input,
              explicitKeys: normalizedDependencyKeys(item),
              implicitKeys: normalizedWorkflowDependencyKeys(item, input)
            })
            keyMap.set(item.key, item.key)
            break
          }
          case 'update_priority': {
            if (!['P0', 'P1', 'P2'].includes(change.priority as string)) {
              reject('PLAN_PATCH_CHANGE_INVALID', `优先级必须是 P0 / P1 / P2，收到 ${String(change.priority)}`)
            }
            const task = resolvePlanTask(change.taskKey)
            if (task.priority !== change.priority) {
              taskUpdates.push({ taskId: task.id, priority: change.priority, actor: 'manager' })
            }
            changedTaskIds.push(task.id)
            break
          }
          case 'update_pending_task': {
            const raw = change.patch as Record<string, unknown>
            const keys = Object.keys(raw).filter((key) => raw[key] !== undefined)
            if (keys.length === 0) {
              reject('PLAN_PATCH_CHANGE_INVALID', 'update_pending_task 至少需要修改一个字段')
            }
            const unexpected = keys.filter((key) => !PENDING_PATCH_KEYS.has(key))
            if (unexpected.length > 0) {
              reject(
                'PLAN_PATCH_CHANGE_INVALID',
                `不允许通过 PlanPatch 修改字段：${unexpected.join('、')}（仅白名单字段可改）`
              )
            }
            const task = resolvePlanTask(change.taskKey)
            const update: UpdateTaskInput = { taskId: task.id, actor: 'manager' }
            for (const key of keys) {
              ;(update as unknown as Record<string, unknown>)[key] = raw[key]
            }
            taskUpdates.push(update)
            changedTaskIds.push(task.id)
            break
          }
          case 'update_dependencies': {
            const task = resolvePlanTask(change.taskKey)
            dependencyOverrides.set(task.id, updatedDependencyKeys(change.taskKey, change.dependsOnKeys))
            changedTaskIds.push(task.id)
            break
          }
          case 'cancel_pending_task': {
            const task = resolvePlanTask(change.taskKey)
            cancellations.push({ task, reason: `Manager 变更计划：${change.reason || patch.reason}` })
            changedTaskIds.push(task.id)
            break
          }
          default: {
            const exhaustive: never = change
            reject('PLAN_PATCH_CHANGE_INVALID', `未知的 PlanPatch 变更：${JSON.stringify(exhaustive)}`)
          }
        }
      }

      const currentTasks = store.listTasks(projectId).filter((task) => plan.taskIds.includes(task.id))
      const taskSnapshots = new Map(
        currentTasks.map((task) => [task.id, taskContentAndDependenciesSnapshot(store, task.id)])
      )
      const currentDependencies = new Map(
        currentTasks.map((task) => [task.id, store.listTaskDependencies(task.id)])
      )
      const graphKey = (taskId: string): string => keyByTaskId.get(taskId) ?? taskId
      const resolveDependency = (taskKey: string, dependencyKey: string): string => {
        const resolved = keyMap.get(dependencyKey)
        if (resolved) return graphKey(resolved)
        throw new PlanValidationError(
          `任务「${taskKey}」依赖的「${dependencyKey}」不在计划中，不能静默断开依赖`,
          taskKey
        )
      }
      const graph: PlanGraphNode[] = currentTasks.map((task) => {
        const stored = currentDependencies.get(task.id) ?? []
        const override = dependencyOverrides.get(task.id)
        const explicit = override
          ? override.map((key) => resolveDependency(graphKey(task.id), key))
          : stored
              .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_EXPLICIT) !== 0)
              .map((dependency) => graphKey(dependency.upstreamTaskId))
        const implicit = stored
          .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_INPUT) !== 0)
          .map((dependency) => graphKey(dependency.upstreamTaskId))
        return {
          key: graphKey(task.id),
          title: task.title,
          dependsOnKey: null,
          dependsOnKeys: [...new Set([...explicit, ...implicit])],
          execution: task.execution ?? undefined
        }
      })
      for (const addition of additions.values()) {
        graph.push({
          key: addition.key,
          title: addition.input.title,
          dependsOnKey: null,
          dependsOnKeys: [...new Set([
            ...addition.explicitKeys.map((key) => resolveDependency(addition.key, key)),
            ...addition.implicitKeys.map((key) => resolveDependency(addition.key, key))
          ])],
          execution: addition.input.execution
        })
      }
      const topologicalOrder = validatePlanGraph(graph)
      const bindingIssues = validateWorkflowTaskBindings(graph.map((item) => ({
        key: item.key,
        title: item.title,
        dependsOnKey: item.dependsOnKey,
        ...(item.dependsOnKeys ? { dependsOnKeys: [...item.dependsOnKeys] } : {}),
        execution: item.execution ?? undefined
      })))
      if (bindingIssues.length > 0) {
        throw new PlanPatchError(bindingIssues[0]!.code, formatPlanIssues(bindingIssues), bindingIssues)
      }
      options.afterGraphValidation?.()
      lockPlanForPatch(store, projectId, patch)
      for (const task of currentTasks) {
        if (taskSnapshots.get(task.id) !== taskContentAndDependenciesSnapshot(store, task.id)) {
          reject(
            'PLAN_PATCH_TASK_SNAPSHOT_CONFLICT',
            `任务「${task.title}」（${task.id}）的内容或依赖已变化，请刷新后重新提交计划补丁`
          )
        }
      }
      options.beforeWrite?.()

      for (const update of taskUpdates) store.updateTask(update)
      for (const cancellation of cancellations) {
        store.transitionTask({
          taskId: cancellation.task.id,
          toStatus: 'cancelled',
          actor: 'manager',
          reason: cancellation.reason
        })
      }

      const addedTaskIds: string[] = []
      const newKeyEntries: PlanTaskKeyEntry[] = []
      const finalTaskIds = new Map<string, string>()
      for (const taskId of plan.taskIds) finalTaskIds.set(taskId, taskId)
      for (const [key, taskId] of getPlanTaskKeyMap(store, patch.planId)) finalTaskIds.set(key, taskId)
      for (const key of topologicalOrder) {
        const addition = additions.get(key)
        if (!addition) continue
        const explicitTaskIds = addition.explicitKeys.map((dependencyKey) => {
          const taskId = finalTaskIds.get(dependencyKey)
          if (!taskId) reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `新增任务依赖尚未创建：${dependencyKey}`)
          return taskId
        })
        const implicitTaskIds = addition.implicitKeys.map((dependencyKey) => finalTaskIds.get(dependencyKey)!)
        const allTaskIds = [...new Set([...explicitTaskIds, ...implicitTaskIds])]
        const created = store.createTask({
          ...addition.input,
          dependsOnTaskIds: allTaskIds
        })
        store.replaceTaskDependencies({
          projectId,
          taskId: created.id,
          dependencies: dependencyInputs(explicitTaskIds, implicitTaskIds)
        })
        finalTaskIds.set(key, created.id)
        keyMap.set(key, created.id)
        taskIds.push(created.id)
        addedTaskIds.push(created.id)
        changedTaskIds.push(created.id)
        newKeyEntries.push({ taskKey: key, taskId: created.id })
      }

      for (const [taskId, explicitKeys] of dependencyOverrides) {
        const implicitTaskIds = (currentDependencies.get(taskId) ?? [])
          .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_INPUT) !== 0)
          .map((dependency) => dependency.upstreamTaskId)
        const explicitTaskIds = explicitKeys.map((key) => {
          const resolved = finalTaskIds.get(key)
          if (!resolved) reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `依赖任务尚未创建：${key}`)
          return resolved
        })
        store.replaceTaskDependencies({
          projectId,
          taskId,
          dependencies: dependencyInputs(explicitTaskIds, implicitTaskIds)
        })
      }

      const version = bumpPlanConfirmation(store, patch.planId, projectId, taskIds, patch.expectedVersion)
      if (version === null) {
        reject(
          'PLAN_PATCH_STALE_VERSION',
          `计划版本冲突：预期 ${patch.expectedVersion}，版本条件写未命中`
        )
      }
      if (newKeyEntries.length > 0) savePlanTaskKeys(store, patch.planId, newKeyEntries)
      store.recordAudit({
        projectId,
        actor: 'manager',
        action: 'manager.plan_patch_applied',
        eventType: 'manager_plan_patch',
        decision: 'allowed',
        reason: `PlanPatch 已应用（${patch.reason}）：版本 ${plan.version} → ${version}`,
        metadataJson: JSON.stringify({
          planId: patch.planId,
          previousVersion: plan.version,
          version,
          changes: patch.changes,
          addedTaskIds,
          changedTaskIds
        })
      })
      return {
        planId: patch.planId,
        previousVersion: plan.version,
        version,
        addedTaskIds,
        changedTaskIds
      }
    })
  )
}
