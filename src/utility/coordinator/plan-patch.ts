/**
 * 已确认计划的有界变更（SPEC V1.1 §7.4）。
 *
 * 首版只接受四种变更，且只能改尚未启动（todo 且没有任何 AgentRun）的计划内任务。
 * 版本号来自持久化的 plan_confirmations.version；整个补丁在一个事务内应用并递增一次版本，
 * 事务末尾重新校验计划依赖图。新增任务走统一计划校验（INT-13）；补丁没有 CEO 原文，
 * 不能新增浏览器来源授权，只有此前已登记且仍有效的结构化授权可以覆盖新任务的来源。
 */
import type { PlanPatch, GoalRef, ManagerPlanItem } from '../../shared/manager-contracts'
import type { PlanPreviewItem, SkillMeta, Task, UpdateTaskInput } from '../../shared/contracts'
import { stampPreviewItem } from '../../shared/execution'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { withDeferredWorkOrderRechecks } from '../db/work-order-recheck-wiring'
import { bumpPlanConfirmation, getPlanConfirmation } from '../db/analytics'
import {
  getPlanTaskKeyMap,
  resolvePlanTaskKey,
  savePlanTaskKeys,
  type PlanTaskKeyEntry
} from '../db/manager-state'
import { normalizeManagerPlanItemForHost, projectPlanScope } from './manager-plan-preview'
import { PlanValidationError, validatePlanGraph } from './plan-graph'
import { planAcceptanceCriteria } from './planner'
import type { PlanIssue } from './plan-validation'

export class PlanPatchError extends Error {
  /** 字段级问题：错误码、任务键、字段路径、原因、修复建议、是否可重试 */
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

function reject(code: string, message: string): never {
  throw new PlanPatchError(code, message)
}

function assertPendingPlanTask(store: AdeStore, task: Task, planId: string): void {
  if (task.status !== 'todo') {
    reject(
      'PLAN_PATCH_TASK_NOT_PENDING',
      `任务「${task.title}」（${task.id}）当前为 ${task.status}，PlanPatch 只能改尚未启动的 todo 任务`
    )
  }
  if (store.listAgentRuns(task.id).length > 0) {
    reject(
      'PLAN_PATCH_TASK_ALREADY_STARTED',
      `任务「${task.title}」（${task.id}）已有执行记录，不能通过 PlanPatch 修改；请走取消/重跑机制`
    )
  }
  void planId
}

function createTaskFromPatchItem(
  store: AdeStore,
  projectId: string,
  item: ManagerPlanItem,
  options: {
    parentTaskId: string | null
    skills?: readonly SkillMeta[]
  }
): Task {
  // 与提案、预览、手工创建同一份规则（INT-13）；补丁不能新增浏览器来源授权，
  // 但会按当前项目中仍有效的结构化授权重新核验。
  const normalized = normalizeManagerPlanItemForHost(store, projectId, item, projectPlanScope({
    ...(options.skills ? { skills: options.skills } : {})
  }))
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
  return store.createTask({
    projectId,
    accountTrackId: item.accountTrackId,
    skuId: item.skuId,
    parentTaskId: options.parentTaskId,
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
  })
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
  options: { skills?: readonly SkillMeta[] } = {}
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
    const taskIds = [...plan.taskIds]
    const newKeyEntries: PlanTaskKeyEntry[] = []
    const addedTaskIds: string[] = []
    const changedTaskIds: string[] = []

    const resolvePlanTask = (taskKey: string): Task => {
      const taskId = resolvePlanTaskKey(store, patch.planId, taskKey, taskIds)
      if (!taskId) {
        reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `任务 key「${taskKey}」不在计划 ${patch.planId} 中`)
      }
      const task = store.getTask(taskId)
      if (!task || task.projectId !== projectId) {
        reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `任务 key「${taskKey}」对应的任务不存在或不属于当前项目`)
      }
      assertPendingPlanTask(store, task, patch.planId)
      return task
    }

    for (const change of patch.changes) {
      switch (change.type) {
        case 'add_task': {
          const item = change.item
          if (!item.key?.trim()) reject('PLAN_PATCH_TASK_INVALID', '新增任务缺少 key')
          if (keyMap.has(item.key) || taskIds.includes(item.key)) {
            reject('PLAN_PATCH_TASK_INVALID', `新增任务的 key「${item.key}」与计划已有任务重复`)
          }
          let parentTaskId: string | null = null
          if (item.dependsOnKey) {
            parentTaskId = keyMap.get(item.dependsOnKey) ?? null
            if (!parentTaskId && taskIds.includes(item.dependsOnKey)) parentTaskId = item.dependsOnKey
            if (!parentTaskId) {
              // 依赖图问题与提案、预览入口用同一个错误码（INT-13），带出任务键与字段
              throw new PlanValidationError(
                `新增任务「${item.title}」依赖的「${item.dependsOnKey}」不在计划中，不能静默断开依赖`,
                item.key
              )
            }
          }
          const created = createTaskFromPatchItem(store, projectId, item, {
            parentTaskId,
            skills: options.skills
          })
          taskIds.push(created.id)
          addedTaskIds.push(created.id)
          changedTaskIds.push(created.id)
          keyMap.set(item.key, created.id)
          newKeyEntries.push({ taskKey: item.key, taskId: created.id })
          break
        }
        case 'update_priority': {
          if (!['P0', 'P1', 'P2'].includes(change.priority as string)) {
            reject('PLAN_PATCH_CHANGE_INVALID', `优先级必须是 P0 / P1 / P2，收到 ${String(change.priority)}`)
          }
          const task = resolvePlanTask(change.taskKey)
          if (task.priority !== change.priority) {
            store.updateTask({ taskId: task.id, priority: change.priority, actor: 'manager' })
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
          store.updateTask(update)
          changedTaskIds.push(task.id)
          break
        }
        case 'cancel_pending_task': {
          const task = resolvePlanTask(change.taskKey)
          store.transitionTask({
            taskId: task.id,
            toStatus: 'cancelled',
            actor: 'manager',
            reason: `Manager 变更计划：${change.reason || patch.reason}`
          })
          changedTaskIds.push(task.id)
          break
        }
        default: {
          const exhaustive: never = change
          reject('PLAN_PATCH_CHANGE_INVALID', `未知的 PlanPatch 变更：${JSON.stringify(exhaustive)}`)
        }
      }
    }

    // 重新跑计划依赖图校验（覆盖新增任务与原有任务的全部 parentTaskId 关系）。
    validatePlanGraph(
      store.listTasks(projectId).map((task) => ({
        key: task.id,
        title: task.title,
        dependsOnKey: task.parentTaskId
      }))
    )

    const version = bumpPlanConfirmation(store, patch.planId, projectId, taskIds)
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
