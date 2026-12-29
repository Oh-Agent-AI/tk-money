import { createHash } from 'node:crypto'
import type { AgentRun, Task } from '../../shared/contracts'
import { evaluateDependency, type DependencyDecision } from '../bot/dependency-gate'
import type { AdeStore } from '../db/store'
import {
  nowIso,
  withTransaction,
  type CreateAgentRunInput
} from '../db/store-shared'
import { recordArtifactInputSnapshot } from '../db/artifact-input-snapshots'
import { bindTaskReviewExecution } from '../db/task-quality'
import { isTaskAllowedByExecutionAuthorization } from '../db/task-execution-authorizations'
import type { ArtifactInputSnapshotItem } from './artifact-binding-resolution'

export interface TaskClaimSnapshot {
  readonly status: Task['status']
  readonly dependencyDigest: string
  readonly updatedAt: string
  readonly contentDigest: string
}

export class TaskClaimConflictError extends Error {
  readonly code = 'TASK_CLAIM_STALE'

  constructor(taskId: string) {
    super(`TASK_CLAIM_STALE：任务 ${taskId} 的状态、内容、契约或依赖在领取前已变化，本次旧领取未生效；请按最新计划重新选择`)
    this.name = 'TaskClaimConflictError'
  }
}

export class TaskDependencyBlockedError extends Error {
  readonly code = 'TASK_DEPENDENCY_BLOCKED'

  constructor(readonly decision: DependencyDecision) {
    super(decision.detail ?? decision.blockedReason ?? '等待上游任务完成')
    this.name = 'TaskDependencyBlockedError'
  }
}

function dependencyDigest(store: AdeStore, taskId: string): string {
  return store.listTaskDependencies(taskId)
    .map((dependency) => `${dependency.ordinal}:${dependency.sourceMask}:${dependency.upstreamTaskId}`)
    .join('|')
}

function taskContentDigest(task: Task): string {
  return createHash('sha256').update(JSON.stringify(task)).digest('hex')
}

const DEPENDENCY_DIGEST_SQL = `
  CASE
    WHEN EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id = tasks.id) THEN
      COALESCE((
        SELECT group_concat(dependency.value, '|')
        FROM (
          SELECT d.ordinal || ':' || d.source_mask || ':' || d.upstream_task_id AS value
          FROM task_dependencies d
          WHERE d.task_id = tasks.id
          ORDER BY d.ordinal ASC, d.upstream_task_id ASC
        ) dependency
      ), '')
    WHEN tasks.parent_task_id IS NOT NULL THEN '0:1:' || tasks.parent_task_id
    ELSE ''
  END
`

export function captureTaskClaimSnapshot(store: AdeStore, task: Task): TaskClaimSnapshot {
  return {
    status: task.status,
    dependencyDigest: dependencyDigest(store, task.id),
    updatedAt: task.updatedAt,
    contentDigest: taskContentDigest(task)
  }
}

/**
 * The first write wins the SQLite write lock and compares the selected snapshot.
 * All subsequent reads and the claim fence therefore share one stable graph.
 */
export function lockTaskForRunningClaim(
  store: AdeStore,
  taskId: string,
  snapshot: TaskClaimSnapshot
): Task {
  return withTransaction(store, () => {
    const locked = store.db.prepare(`
      UPDATE tasks SET updated_at = updated_at
      WHERE id = ? AND status = ? AND updated_at = ? AND (${DEPENDENCY_DIGEST_SQL}) = ?
    `).run(taskId, snapshot.status, snapshot.updatedAt, snapshot.dependencyDigest)
    if (Number(locked.changes) !== 1) throw new TaskClaimConflictError(taskId)

    const current = store.getTask(taskId)
    if (!current || taskContentDigest(current) !== snapshot.contentDigest) {
      throw new TaskClaimConflictError(taskId)
    }
    if (!isTaskAllowedByExecutionAuthorization(store, current)) {
      throw new Error('TASK_EXECUTION_NOT_AUTHORIZED：该任务尚未获得执行授权或授权已撤销，不能启动运行')
    }
    const dependency = evaluateDependency(store, current)
    if (!dependency.satisfied) throw new TaskDependencyBlockedError(dependency)
    return current
  })
}

export interface ClaimTaskWithFenceInput<T> {
  readonly task: Task
  readonly snapshot: TaskClaimSnapshot
  readonly actor: string
  readonly reason: string
  readonly bypassReason?: string
  readonly beforeClaim?: () => void
  readonly createFence: (current: Task) => T
  readonly beforeTransition?: (current: Task) => void
}

export interface ClaimedTask<T> {
  readonly task: Task
  readonly fence: T
}

export function claimTaskWithFence<T>(
  store: AdeStore,
  input: ClaimTaskWithFenceInput<T>
): ClaimedTask<T> {
  input.beforeClaim?.()
  return withTransaction(store, () => {
    const current = lockTaskForRunningClaim(store, input.task.id, input.snapshot)
    const fence = input.createFence(current)
    input.beforeTransition?.(current)
    const claimed = store.transitionTask({
      taskId: current.id,
      toStatus: 'running',
      actor: input.actor,
      reason: input.reason,
      ...(input.bypassReason ? { bypassReason: input.bypassReason } : {})
    })
    return { task: claimed, fence }
  })
}

export interface ClaimTaskRunInput {
  readonly task: Task
  readonly snapshot: TaskClaimSnapshot
  readonly actor: string
  readonly reason: string
  readonly run: Omit<CreateAgentRunInput, 'taskId' | 'status'>
  readonly beforeClaim?: () => void
  /** 领取事务内保存本次运行的有序输入快照；失败会整体回滚，不创建运行也不改任务状态。 */
  readonly artifactInputSnapshot?: (current: Task) => {
    executionRevision: string
    dependencyDigest: string
    baselineVersion: number | null
    items: readonly ArtifactInputSnapshotItem[]
  }
}

export function claimTaskRun(store: AdeStore, input: ClaimTaskRunInput): ClaimedTask<AgentRun> {
  return claimTaskWithFence(store, {
    task: input.task,
    snapshot: input.snapshot,
    actor: input.actor,
    reason: input.reason,
    beforeClaim: input.beforeClaim,
    createFence: (current) => {
      const running = store.listAgentRuns(current.id).find((run) => run.status === 'running')
      if (running) {
        throw new Error(`该任务已有执行中的 Run（${running.id}），请等待其完成或先取消后再执行`)
      }
      const run = store.createAgentRun({ ...input.run, taskId: current.id, status: 'running' })
      bindTaskReviewExecution(store, { reviewTaskId: current.id, runId: run.id })
      if (input.artifactInputSnapshot) {
        const snapshot = input.artifactInputSnapshot(current)
        recordArtifactInputSnapshot(store, {
          projectId: current.projectId,
          taskId: current.id,
          ownerKind: 'agent_run',
          ownerId: run.id,
          executionRevision: snapshot.executionRevision,
          dependencyDigest: snapshot.dependencyDigest,
          baselineVersion: snapshot.baselineVersion,
          items: snapshot.items
        })
      }
      return run
    },
    beforeTransition: (current) => {
      if (current.blockedReason !== null) {
        store.updateTask({ taskId: current.id, blockedReason: null, actor: input.actor })
      }
      store.db.prepare('UPDATE tasks SET error_message = NULL, updated_at = ? WHERE id = ?')
        .run(nowIso(), current.id)
    }
  })
}

export function revalidateTaskClaim(
  store: AdeStore,
  task: Task,
  snapshot: TaskClaimSnapshot,
  beforeClaim?: () => void
): Task {
  beforeClaim?.()
  return withTransaction(store, () => lockTaskForRunningClaim(store, task.id, snapshot))
}
