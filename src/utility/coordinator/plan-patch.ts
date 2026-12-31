/**
 * 已确认计划的有界变更（SPEC V1.1 §7.4、V1.5 D5 §3）。
 *
 * 只能修改尚未启动、没有执行痕迹或活动领取的 todo 任务。补丁先收集全部任务 key，
 * 在内存中形成最终依赖图并完成校验，再在一个事务内写入；每次成功只递增一次计划版本。
 * 新增任务沿用统一计划校验，补丁本身不能扩大浏览器来源授权。
 */
import type { PlanPatch, GoalRef, ManagerPlanItem } from '../../shared/manager-contracts'
import type { WorkflowBinding } from '../../shared/execution-contract'
import type { ReviewTarget } from '../../shared/review-quality'
import type { PlanTaskSnapshotView } from '../../shared/d5d-board-contracts'
import type {
  CreateTaskInput,
  PlanWorkOrderLink,
  SkillMeta,
  Task,
  UpdateTaskInput
} from '../../shared/contracts'
import { stampPreviewItem } from '../../shared/execution'
import { normalizeDependencyKeys, workflowInputDependencyKeys } from '../../shared/dependency-keys'
import {
  isValidArtifactPort,
  normalizePlanArtifactBindings,
  planArtifactBindingTaskKeys,
  workflowTaskPlanBindings,
  type PlanArtifactBinding,
  type PlanArtifactBindings
} from '../../shared/artifact-bindings'
import { ensureArtifactBindingShares, resolvePlanArtifactBindingsForConfirmation } from '../executor/artifact-binding-resolution'
import { linkTask } from '../db/work-orders'
import { bindTaskReviewCandidates, reviewCandidateReference } from '../db/task-quality'
import { resolvePinnedFeatureMap } from '../verification/feature-map'
import { nowIso } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { withDeferredWorkOrderRechecks } from '../db/work-order-recheck-wiring'
import { bumpPlanConfirmation, getPlanConfirmation } from '../db/analytics'
import { recordPlanPatchDecisionAudit } from '../db/plan-change-history'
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
import { formatPlanIssues, validateArtifactTaskBindings, validateWorkflowTaskBindings, type PlanIssue } from './plan-validation'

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
  /** E5 留痕：来源群消息只记录 messageId，可控时钟与确认主体由宿主传入 */
  sourceMessageId?: string | null
  actor?: string
  now?: Date | string
}

interface PendingAddition {
  key: string
  input: CreateTaskInput
  artifactBindings?: PlanArtifactBindings
  explicitKeys: string[]
  implicitKeys: string[]
  reviewTarget?: ReviewTarget
  workOrderLink?: PlanWorkOrderLink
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
): { input: CreateTaskInput; artifactBindings?: PlanArtifactBindings } {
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
    input: {
      projectId,
      accountTrackId: item.accountTrackId,
      skuId: item.skuId,
      parentTaskId: null,
      sprintId: activeSprint?.id ?? null,
      taskType: item.taskType,
      title: item.title.trim(),
      deliverable: item.deliverable,
      description: item.description,
      assignee: item.assigneeMemberId ?? item.agentRole,
      ...(item.assigneeMemberId ? { assigneeMemberId: item.assigneeMemberId } : {}),
      priority: item.priority,
      acceptanceCriteria: criteria,
      agentRole: item.agentRole,
      skills: item.skills,
      execution,
      objectiveId,
      contributesTo,
      inputRefs: item.inputRefs,
      estimatedCostUsd: item.estimatedCostUsd
    },
    ...(stamped.artifactBindings ? { artifactBindings: stamped.artifactBindings } : {})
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

function normalizedWorkflowDependencyKeys(
  item: ManagerPlanItem,
  input: CreateTaskInput,
  artifactBindings?: PlanArtifactBindings
): string[] {
  try {
    const keys = workflowInputDependencyKeys(input.execution)
    for (const key of planArtifactBindingTaskKeys(artifactBindings)) {
      if (!keys.includes(key)) keys.push(key)
    }
    return keys
  } catch (error) {
    throw new PlanValidationError(
      `新增任务「${item.title}」的输入依赖无效：${error instanceof Error ? error.message : String(error)}`,
      item.key
    )
  }
}

function updatedArtifactBindings(taskKey: string, input: unknown): PlanArtifactBindings {
  if (input === undefined) return {}
  const parsed = normalizePlanArtifactBindings(input)
  if (parsed.issues.length > 0 || !parsed.value) {
    throw new PlanValidationError(
      `任务「${taskKey}」的 artifactBindings 无效：${parsed.issues.map((issue) => issue.reason).join('；')}`,
      taskKey,
      'artifactBindings'
    )
  }
  return parsed.value
}

function normalizedRemovePorts(taskKey: string, input: unknown): string[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) {
    throw new PlanValidationError(`任务「${taskKey}」的 removePorts 必须是数组`, taskKey, 'removePorts')
  }
  const result: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string' || raw !== raw.trim() || !isValidArtifactPort(raw)) {
      throw new PlanValidationError(
        `任务「${taskKey}」的 removePorts 含非法端口名：${String(raw)}`,
        taskKey,
        'removePorts'
      )
    }
    if (!result.includes(raw)) result.push(raw)
  }
  return result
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

function minimalPlanTaskSnapshots(
  store: AdeStore,
  projectId: string,
  taskIds: readonly string[],
  keyByTaskId: ReadonlyMap<string, string>
): PlanTaskSnapshotView[] {
  const projectTasks = store.listTasks(projectId)
  const snapshots: PlanTaskSnapshotView[] = []
  for (const taskId of [...new Set(taskIds)]) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) continue
    snapshots.push({
      taskId: task.id,
      key: keyByTaskId.get(task.id) ?? null,
      title: task.title,
      status: task.status,
      priority: task.priority,
      dependsOnTaskIds: store.listTaskDependencies(task.id).map((dependency) => dependency.upstreamTaskId),
      inputPorts: (task.execution?.artifactBindings ?? []).map((binding) => binding.port).sort(),
      requiredCheckTaskIds: projectTasks
        .filter((candidate) => candidate.reviewTarget?.targetTaskId === task.id && candidate.reviewTarget.required)
        .map((candidate) => candidate.id)
        .sort(),
      estimatedCostUsd: task.estimatedCostUsd
    })
  }
  return snapshots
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
      const bindingOverrides = new Map<string, PlanArtifactBindings>()
      const workflowBindingOverrides = new Map<string, Record<string, WorkflowBinding>>()
      const changedBindingPorts = new Map<string, Set<string>>()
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
            const prepared = prepareTaskFromPatchItem(store, projectId, item, options)
            const normalizedInput = prepared.input
            additions.set(item.key, {
              key: item.key,
              input: normalizedInput,
              ...(prepared.artifactBindings ? { artifactBindings: prepared.artifactBindings } : {}),
              explicitKeys: normalizedDependencyKeys(item),
              implicitKeys: normalizedWorkflowDependencyKeys(item, normalizedInput, prepared.artifactBindings),
              ...(item.reviewTarget ? { reviewTarget: item.reviewTarget } : {}),
              ...(item.workOrderLink ? { workOrderLink: item.workOrderLink } : {})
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
          case 'update_bindings': {
            const task = resolvePlanTask(change.taskKey)
            if (!task.execution) {
              reject('PLAN_PATCH_TASK_INVALID', `任务「${task.title}」缺少执行契约，不能更新输入端口绑定`)
            }
            const normalized = updatedArtifactBindings(change.taskKey, change.artifactBindings)
            const removePorts = normalizedRemovePorts(change.taskKey, change.removePorts)
            if (Object.keys(normalized).length === 0 && removePorts.length === 0) {
              reject('PLAN_PATCH_CHANGE_INVALID', `任务「${task.title}」的 update_bindings 没有指定要修改或删除的端口`)
            }
            const changedPorts = new Set(changedBindingPorts.get(task.id) ?? [])
            if (task.execution.workflow) {
              if (removePorts.length > 0) {
                reject('PLAN_PATCH_TASK_INVALID', `工作流任务「${task.title}」的 Kit 输入端口不能删除，只能重新绑定`)
              }
              const nextBindings = {
                ...(workflowBindingOverrides.get(task.id) ?? task.execution.workflow.bindings)
              }
              for (const [port, binding] of Object.entries(normalized)) {
                const current = nextBindings[port]
                if (!current || current.from !== 'task') {
                  reject(
                    'PLAN_PATCH_TASK_INVALID',
                    `工作流任务「${task.title}」只能重新确认已有的 from=task 端口；端口「${port}」不是任务输入绑定`
                  )
                }
                nextBindings[port] = { from: 'task', taskKey: binding.taskKey, outputKey: binding.outputKey }
                changedPorts.add(port)
              }
              workflowBindingOverrides.set(task.id, nextBindings)
            } else {
              const base: Record<string, PlanArtifactBinding> = {
                ...(bindingOverrides.get(task.id) ?? (() => {
                  const current: Record<string, PlanArtifactBinding> = {}
                  for (const binding of task.execution?.artifactBindings ?? []) {
                    current[binding.port] = {
                      from: 'task',
                      taskKey: keyByTaskId.get(binding.upstreamTaskId) ?? binding.upstreamTaskId,
                      outputKey: binding.outputKey
                    }
                  }
                  return current
                })())
              }
              for (const [port, binding] of Object.entries(normalized)) {
                base[port] = binding
                changedPorts.add(port)
              }
              for (const port of removePorts) {
                if (!base[port]) {
                  reject('PLAN_PATCH_TASK_INVALID', `任务「${task.title}」没有可删除的输入端口「${port}」`)
                }
                delete base[port]
                changedPorts.add(port)
              }
              bindingOverrides.set(task.id, base)
            }
            changedBindingPorts.set(task.id, changedPorts)
            changedTaskIds.push(task.id)
            break
          }
          case 'cancel_pending_task': {
            const task = resolvePlanTask(change.taskKey)
            if (task.reviewTarget?.required) {
              reject('REVIEW_REQUIRED', `必需质检「${task.title}」不能由 Manager 单方面取消；如需调整请保留检查要求并请求人工处理`)
            }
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
        const bindingOverride = bindingOverrides.get(task.id)
        const workflowOverride = workflowBindingOverrides.get(task.id)
        const implicit = workflowOverride
          ? [...new Set(
              Object.values(workflowOverride)
                .filter((binding) => binding.from === 'task')
                .map((binding) => binding.taskKey)
            )].map((key) => resolveDependency(graphKey(task.id), key))
          : bindingOverride
            ? planArtifactBindingTaskKeys(bindingOverride).map((key) =>
                resolveDependency(graphKey(task.id), key)
              )
            : stored
                .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_INPUT) !== 0)
                .map((dependency) => graphKey(dependency.upstreamTaskId))
        const execution = workflowOverride && task.execution?.workflow
          ? { ...task.execution, workflow: { ...task.execution.workflow, bindings: workflowOverride } }
          : task.execution ?? undefined
        return {
          key: graphKey(task.id),
          title: task.title,
          dependsOnKey: null,
          dependsOnKeys: [...new Set([...explicit, ...implicit])],
          execution,
          ...(task.reviewTarget ? {
            reviewTarget: {
              ...task.reviewTarget,
              taskKey: graphKey(task.reviewTarget.targetTaskId!)
            }
          } : {})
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
          artifactBindings: addition.artifactBindings,
          execution: addition.input.execution,
          ...(addition.reviewTarget ? { reviewTarget: addition.reviewTarget } : {})
        })
      }
      const topologicalOrder = validatePlanGraph(graph)
      const graphValidationItems = [
        ...currentTasks.map((task) => {
          const workflowOverride = workflowBindingOverrides.get(task.id)
          return {
            key: graphKey(task.id),
            title: task.title,
            execution: workflowOverride && task.execution?.workflow
              ? { ...task.execution, workflow: { ...task.execution.workflow, bindings: workflowOverride } }
              : task.execution ?? undefined,
            ...(bindingOverrides.has(task.id) ? { artifactBindings: bindingOverrides.get(task.id) } : {})
          }
        }),
        ...[...additions.values()].map((addition) => ({
          key: addition.key,
          title: addition.input.title,
          execution: addition.input.execution ?? undefined,
          ...(addition.artifactBindings ? { artifactBindings: addition.artifactBindings } : {})
        }))
      ]
      const bindingIssues = [
        ...validateWorkflowTaskBindings(graph.map((item) => ({
          key: item.key,
          title: item.title,
          dependsOnKey: item.dependsOnKey,
          ...(item.dependsOnKeys ? { dependsOnKeys: [...item.dependsOnKeys] } : {}),
          ...(item.artifactBindings ? { artifactBindings: item.artifactBindings } : {}),
          execution: item.execution ?? undefined
        }))),
        ...validateArtifactTaskBindings(graphValidationItems)
      ]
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
      for (const addition of additions.values()) {
        const review = addition.reviewTarget
        if (!review) continue
        const targetId = keyMap.get(review.taskKey!)
        const target = targetId ? store.getTask(targetId) : null
        if (!target || target.projectId !== projectId) {
          reject('REVIEW_TARGET_INVALID', `质检任务「${addition.key}」的目标不存在或不属于当前项目`)
        }
        if (target.status === 'done' && review.required) {
          reject('REVIEW_TARGET_ALREADY_ACCEPTED', `目标「${target.title}」已签收，不能追加未决的必需质检；可追加建议性抽检`)
        }
        if (target.status === 'cancelled') {
          reject('REVIEW_TARGET_INVALID', `质检目标「${target.title}」已取消`)
        }
        if (review.featureMap) {
          const pinned = resolvePinnedFeatureMap(store, projectId, review.featureMap, review.checkIds)
          if (!pinned.ok) {
            reject('REVIEW_TARGET_STALE', pinned.reason)
          }
        }
        if (target.status === 'review' || target.status === 'done') {
          const currentRef = reviewCandidateReference(store, target.id)
          if (!review.candidateRef || review.candidateRef !== currentRef) {
            reject('REVIEW_TARGET_STALE', `质检任务「${addition.key}」必须携带宿主针对当前候选发出的 candidateRef，不能静默改绑最新版本`)
          }
        } else if (review.candidateRef) {
          reject('REVIEW_TARGET_STALE', `目标「${target.title}」尚未产生候选，预排质检不能携带候选引用`)
        }
      }
      options.beforeWrite?.()
      const beforeSnapshot = minimalPlanTaskSnapshots(store, projectId, plan.taskIds, keyByTaskId)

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
        let input = addition.input
        const confirmationBindings = addition.artifactBindings ??
          workflowTaskPlanBindings(addition.input.execution?.workflow?.bindings)
        if (confirmationBindings && Object.keys(confirmationBindings).length > 0) {
          const resolved = resolvePlanArtifactBindingsForConfirmation(
            store,
            projectId,
            confirmationBindings,
            finalTaskIds
          )
          if (!resolved.ok) {
            throw new PlanPatchError(resolved.code, resolved.reason)
          }
          if (!input.execution) reject('PLAN_PATCH_TASK_INVALID', `新增任务「${addition.key}」缺少执行契约`)
          input = { ...input, execution: { ...input.execution, artifactBindings: resolved.bindings } }
        }
        const created = store.createTask({
          ...input,
          ...(addition.reviewTarget ? {
            reviewTarget: {
              ...addition.reviewTarget,
              targetTaskId: finalTaskIds.get(addition.reviewTarget.taskKey!)
            }
          } : {}),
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

      for (const [taskId, bindings] of bindingOverrides) {
        const task = store.getTask(taskId)
        if (!task?.execution) reject('PLAN_PATCH_TASK_INVALID', `任务 ${taskId} 缺少执行契约，不能更新输入端口绑定`)
        const resolved = resolvePlanArtifactBindingsForConfirmation(store, projectId, bindings, finalTaskIds)
        if (!resolved.ok) throw new PlanPatchError(resolved.code, resolved.reason)
        const changedPorts = changedBindingPorts.get(taskId) ?? new Set(Object.keys(bindings))
        const oldByPort = new Map((task.execution.artifactBindings ?? []).map((binding) => [binding.port, binding]))
        const preservedBindings = resolved.bindings.map((binding) => {
          if (changedPorts.has(binding.port)) return binding
          const old = oldByPort.get(binding.port)
          if (!old || !old.approvedArtifactId ||
              old.upstreamTaskId !== binding.upstreamTaskId || old.outputKey !== binding.outputKey) {
            return binding
          }
          return {
            ...binding,
            approvedArtifactId: old.approvedArtifactId,
            ...(old.approvedVersion !== undefined ? { approvedVersion: old.approvedVersion } : {}),
            ...(old.approvedSha256 ? { approvedSha256: old.approvedSha256 } : {})
          }
        })
        let nextExecution: NonNullable<typeof task.execution>
        if (preservedBindings.length > 0) {
          nextExecution = { ...task.execution, artifactBindings: preservedBindings }
        } else {
          const { artifactBindings: _removed, ...rest } = task.execution
          void _removed
          nextExecution = rest
        }
        store.db
          .prepare('UPDATE tasks SET execution_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextExecution), nowIso(), taskId)
        const explicitTaskIds = store.listTaskDependencies(taskId)
          .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_EXPLICIT) !== 0)
          .map((dependency) => dependency.upstreamTaskId)
        const implicitTaskIds = [...new Set([
          ...workflowInputDependencyKeys(nextExecution),
          ...planArtifactBindingTaskKeys(bindings)
        ])].map((key) => {
          const resolvedTaskId = finalTaskIds.get(key)
          if (!resolvedTaskId) reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `绑定任务尚未创建：${key}`)
          return resolvedTaskId
        })
        store.replaceTaskDependencies({
          projectId,
          taskId,
          dependencies: dependencyInputs(explicitTaskIds, implicitTaskIds)
        })
        ensureArtifactBindingShares(store, taskId)
      }
      for (const [taskId, workflowBindings] of workflowBindingOverrides) {
        const task = store.getTask(taskId)
        if (!task?.execution?.workflow) {
          reject('PLAN_PATCH_TASK_INVALID', `任务 ${taskId} 缺少工作流执行契约，不能更新输入端口绑定`)
        }
        const confirmationBindings = workflowTaskPlanBindings(workflowBindings)
        const resolved = resolvePlanArtifactBindingsForConfirmation(
          store,
          projectId,
          confirmationBindings,
          finalTaskIds
        )
        if (!resolved.ok) throw new PlanPatchError(resolved.code, resolved.reason)
        const changedPorts = changedBindingPorts.get(taskId) ?? new Set<string>()
        const oldByPort = new Map((task.execution.artifactBindings ?? []).map((binding) => [binding.port, binding]))
        const preservedBindings = resolved.bindings.map((binding) => {
          if (changedPorts.has(binding.port)) return binding
          const old = oldByPort.get(binding.port)
          if (!old || !old.approvedArtifactId ||
              old.upstreamTaskId !== binding.upstreamTaskId || old.outputKey !== binding.outputKey) {
            return binding
          }
          return {
            ...binding,
            approvedArtifactId: old.approvedArtifactId,
            ...(old.approvedVersion !== undefined ? { approvedVersion: old.approvedVersion } : {}),
            ...(old.approvedSha256 ? { approvedSha256: old.approvedSha256 } : {})
          }
        })
        const nextExecution = {
          ...task.execution,
          workflow: { ...task.execution.workflow, bindings: workflowBindings },
          artifactBindings: preservedBindings
        }
        store.db
          .prepare('UPDATE tasks SET execution_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextExecution), nowIso(), taskId)
        const explicitTaskIds = store.listTaskDependencies(taskId)
          .filter((dependency) => (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_EXPLICIT) !== 0)
          .map((dependency) => dependency.upstreamTaskId)
        const implicitTaskIds = [...new Set([
          ...workflowInputDependencyKeys(nextExecution),
          ...planArtifactBindingTaskKeys(confirmationBindings)
        ])].map((key) => {
          const resolvedTaskId = finalTaskIds.get(key)
          if (!resolvedTaskId) reject('PLAN_PATCH_TASK_NOT_IN_PLAN', `绑定任务尚未创建：${key}`)
          return resolvedTaskId
        })
        store.replaceTaskDependencies({
          projectId,
          taskId,
          dependencies: dependencyInputs(explicitTaskIds, implicitTaskIds)
        })
        ensureArtifactBindingShares(store, taskId)
      }
      for (const [key, addition] of additions) {
        const woLink = addition.workOrderLink
        if (!woLink) continue
        const createdId = finalTaskIds.get(key)
        if (!createdId) continue
        const supports = woLink.supportsKeys?.map((ref) => finalTaskIds.get(ref) ?? ref)
        linkTask(store, {
          taskId: createdId,
          orderId: woLink.orderId,
          purpose: woLink.purpose,
          ...(woLink.criterionIds !== undefined ? { criterionIds: woLink.criterionIds } : {}),
          ...(supports !== undefined ? { supports } : {}),
          ...(woLink.purposeNote !== undefined ? { purposeNote: woLink.purposeNote } : {}),
          question: woLink.question ?? null,
          stopCondition: woLink.stopCondition ?? null,
          reviewAt: woLink.reviewAt ?? null,
          resourceLimit: woLink.resourceLimit ?? null
        })
      }
      for (const addedTaskId of addedTaskIds) {
        ensureArtifactBindingShares(store, addedTaskId)
        const targetTaskId = store.getTask(addedTaskId)?.reviewTarget?.targetTaskId
        if (targetTaskId) bindTaskReviewCandidates(store, targetTaskId)
      }

      const version = bumpPlanConfirmation(store, patch.planId, projectId, taskIds, patch.expectedVersion)
      if (version === null) {
        reject(
          'PLAN_PATCH_STALE_VERSION',
          `计划版本冲突：预期 ${patch.expectedVersion}，版本条件写未命中`
        )
      }
      if (newKeyEntries.length > 0) savePlanTaskKeys(store, patch.planId, newKeyEntries)
      const finalKeyByTaskId = new Map(keyByTaskId)
      for (const [key, taskId] of keyMap) finalKeyByTaskId.set(taskId, key)
      const afterSnapshot = minimalPlanTaskSnapshots(store, projectId, taskIds, finalKeyByTaskId)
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
          patchReason: patch.reason,
          changes: patch.changes,
          addedTaskIds,
          changedTaskIds,
          affectedTaskIds: [...new Set([...addedTaskIds, ...changedTaskIds])],
          before: beforeSnapshot,
          after: afterSnapshot
        })
      })
      recordPlanPatchDecisionAudit(store, {
        projectId,
        planId: patch.planId,
        previousVersion: plan.version,
        version,
        reason: patch.reason,
        taskIds,
        addedTaskIds,
        changedTaskIds,
        actor: options.actor ?? 'manager',
        sourceMessageId: options.sourceMessageId ?? null,
        createdAt: options.now instanceof Date
          ? options.now.toISOString()
          : typeof options.now === 'string'
            ? options.now
            : nowIso()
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
