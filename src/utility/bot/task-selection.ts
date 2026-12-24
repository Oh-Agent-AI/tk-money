import type { Task, TaskPriority } from '../../shared/contracts'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { evaluateDependency, resolveTaskDependencies } from './dependency-gate'
import type { AdeStore } from '../db/store'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { canAutoExecute, executionRuntimeGapReason } from '../../shared/execution'
import { isTaskExecutionPaused } from '../db/member-execution-pause-query'

const PRIORITY_ORDER: Record<TaskPriority, number> = { P0: 0, P1: 1, P2: 2 }

export function sortByExecutionOrder(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const priorityDelta =
      (PRIORITY_ORDER[a.priority] ?? PRIORITY_ORDER.P1) -
      (PRIORITY_ORDER[b.priority] ?? PRIORITY_ORDER.P1)
    if (priorityDelta !== 0) return priorityDelta
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  })
}

export { evaluateDependency } from './dependency-gate'

export function dependencySatisfied(store: AdeStore, task: Task): boolean {
  return evaluateDependency(store, task).satisfied
}

export function skipCancelledBranches(store: AdeStore, projectId: string): Task[] {
  const skipped: Task[] = []
  let changed = true
  while (changed) {
    changed = false
    const tasks = store.listTasks(projectId)
    const byId = new Map(tasks.map((t) => [t.id, t]))
    for (const task of tasks) {
      if (task.status !== 'todo') continue
      const dependencies = resolveTaskDependencies(store, task)
      if (dependencies.length !== 1) continue
      const parent = byId.get(dependencies[0].upstreamTaskId)
      if (parent && parent.status === 'cancelled') {
        store.transitionTask({
          taskId: task.id,
          toStatus: 'cancelled',
          actor: 'bot',
          reason: `上游任务「${parent.title}」已取消，跳过该任务`
        })
        const cancelled = store.getTask(task.id)
        if (cancelled) skipped.push(cancelled)
        changed = true
        break
      }
    }
  }
  return skipped
}

/** Role dispatch can run, and a generic text task has a usable agent binding. */
export function automaticRunAllowed(store: AdeStore, task: Task): boolean {
  if (!canAutoExecute(task)) return false
  const runtimeId = store.getRuntimeBinding(task.agentRole, task.projectId).runtimeId
  return executionRuntimeGapReason(
    task,
    runtimeId,
    hostRuntimeAdapterCapabilityOptions(store, runtimeId)
  ) == null
}

export function pickReadyTask(store: AdeStore, projectId: string): Task | null {
  const tasks = store.listTasks(projectId)
  const candidates = sortByExecutionOrder(
    tasks.filter((t) => t.status === 'todo' && automaticRunAllowed(store, t) && !isTaskExecutionPaused(store, t))
  )
  for (const task of candidates) {
    if (dependencySatisfied(store, task)) return task
  }
  return null
}

/**
 * 05D D2：可以被工作流启动路径认领的任务：待开始、声明了工作流执行、依赖已满足。
 * 能不能启动（开关、重新核对、就绪度）由启动路径判定并说明原因；这一轮已经试过的不再选。
 */
export function pickWorkflowStartTask(
  store: AdeStore,
  projectId: string,
  skip: ReadonlySet<string> = new Set()
): Task | null {
  const candidates = sortByExecutionOrder(
    store
      .listTasks(projectId)
      .filter((t) => t.status === 'todo' && !skip.has(t.id) && declaresWorkflowExecution(store, t) && !isTaskExecutionPaused(store, t))
  )
  return candidates.find((task) => dependencySatisfied(store, task)) ?? null
}

export function hasOpenHumanItems(store: AdeStore, projectId: string): boolean {
  return store
    .listTasks(projectId)
    .some((t) => t.status === 'needs_you' || t.status === 'failed' || t.status === 'review')
}

export function hasActiveDependents(store: AdeStore, projectId: string, taskId: string): boolean {
  return store
    .listTasks(projectId)
    .some((task) =>
      task.status !== 'cancelled' &&
      task.status !== 'done' &&
      resolveTaskDependencies(store, task).some((dependency) => dependency.upstreamTaskId === taskId)
    )
}

// Bind the publish gate to the upstream task's accepted artifact only.
// Do not scan the project or pick an older generated_video.
export function bindUpstreamArtifact(store: AdeStore, gate: Task): void {
  if (gate.targetArtifactId) return
  const dependencies = resolveTaskDependencies(store, gate)
  // 多前置发布必须显式绑定组合产物；不能遍历 self 哨兵或任选首条上游。
  if (dependencies.length !== 1) return
  const seen = new Set<string>()
  let parentId: string | null = dependencies[0]!.upstreamTaskId
  let direct = true
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = store.getTask(parentId)
    if (!parent || parent.projectId !== gate.projectId) return
    if (parent.status !== 'done') return
    const asset = parent.targetArtifactId ? store.getAsset(parent.targetArtifactId) : null
    const publishable = direct || asset?.kind === 'generated_video' || asset?.kind === 'content_package'
    if (asset && publishable && asset.projectId === gate.projectId &&
        !deliveryRejectionReason(gate, asset, (id) => store.getAsset(id))) {
      const newer = asset.taskId
        ? store
            .listTaskArtifacts(asset.taskId)
            .find((item) => item.kind === 'generated_video' && item.versionNo > asset.versionNo)
        : undefined
      if (newer) return
      store.updateTask({ taskId: gate.id, targetArtifactId: asset.id, actor: 'bot' })
      return
    }
    direct = false
    parentId = parent.parentTaskId
  }
}
