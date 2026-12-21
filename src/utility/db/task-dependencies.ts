import { rowToTaskDependency } from './rows'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export const TASK_DEPENDENCY_SOURCE_EXPLICIT = 1
export const TASK_DEPENDENCY_SOURCE_INPUT = 2

export interface TaskDependencyRecord {
  projectId: string
  taskId: string
  upstreamTaskId: string
  ordinal: number
  sourceMask: number
}

export interface TaskDependencyInput {
  upstreamTaskId: string
  sourceMask?: number
}

export interface ReplaceTaskDependenciesInput {
  projectId: string
  taskId: string
  dependencies: readonly TaskDependencyInput[]
}

function normalizeDependencies(
  projectId: string,
  taskId: string,
  dependencies: readonly TaskDependencyInput[]
): TaskDependencyRecord[] {
  if (!Array.isArray(dependencies)) {
    throw new Error('dependencies 必须是任务依赖数组')
  }
  const merged = new Map<string, TaskDependencyRecord>()
  for (const dependency of dependencies) {
    if (!dependency || typeof dependency.upstreamTaskId !== 'string' || dependency.upstreamTaskId.trim() === '') {
      throw new Error('依赖的 upstreamTaskId 必须是非空字符串')
    }
    const sourceMask = dependency.sourceMask ?? TASK_DEPENDENCY_SOURCE_EXPLICIT
    if (!Number.isInteger(sourceMask) || sourceMask <= 0 || sourceMask > 0x7fffffff) {
      throw new Error(`任务 ${taskId} 的依赖来源标志无效: ${String(sourceMask)}`)
    }
    const existing = merged.get(dependency.upstreamTaskId)
    if (existing) {
      existing.sourceMask |= sourceMask
    } else {
      merged.set(dependency.upstreamTaskId, {
        projectId,
        taskId,
        upstreamTaskId: dependency.upstreamTaskId,
        ordinal: merged.size,
        sourceMask
      })
    }
  }
  return [...merged.values()]
}

export function listTaskDependencies(store: AdeStore, taskId: string): TaskDependencyRecord[] {
  const rows = store.db.prepare(`
    SELECT project_id, task_id, upstream_task_id, ordinal, source_mask
      FROM task_dependencies
     WHERE task_id = ?
     ORDER BY ordinal ASC
  `).all(taskId) as SqlRow[]
  if (rows.length > 0) return rows.map(rowToTaskDependency)

  const task = store.db.prepare('SELECT project_id, parent_task_id FROM tasks WHERE id = ?').get(taskId) as
    | SqlRow
    | undefined
  if (!task || task.parent_task_id == null) return []
  return [{
    projectId: String(task.project_id),
    taskId,
    upstreamTaskId: String(task.parent_task_id),
    ordinal: 0,
    sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
  }]
}

export function listTaskDependents(
  store: AdeStore,
  projectId: string,
  upstreamTaskId: string
): TaskDependencyRecord[] {
  const rows = store.db.prepare(`
    SELECT project_id, task_id, upstream_task_id, ordinal, source_mask
      FROM task_dependencies
     WHERE project_id = ? AND upstream_task_id = ?
    UNION ALL
    SELECT t.project_id, t.id, t.parent_task_id, 0, ?
      FROM tasks t
     WHERE t.project_id = ? AND t.parent_task_id = ?
       AND NOT EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id = t.id)
     ORDER BY task_id ASC, ordinal ASC
  `).all(
    projectId,
    upstreamTaskId,
    TASK_DEPENDENCY_SOURCE_EXPLICIT,
    projectId,
    upstreamTaskId
  ) as SqlRow[]
  return rows.map(rowToTaskDependency)
}

export function replaceTaskDependencies(
  store: AdeStore,
  input: ReplaceTaskDependenciesInput
): TaskDependencyRecord[] {
  return withTransaction(store, () => {
    const task = store.db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(input.taskId) as
      | SqlRow
      | undefined
    if (!task || String(task.project_id) !== input.projectId) {
      throw new Error(`Task not found in project: ${input.taskId}`)
    }

    const dependencies = normalizeDependencies(input.projectId, input.taskId, input.dependencies)
    const upstreamStatement = store.db.prepare('SELECT project_id FROM tasks WHERE id = ?')
    for (const dependency of dependencies) {
      if (dependency.upstreamTaskId === input.taskId) {
        throw new Error(`任务不能依赖自身: ${input.taskId}`)
      }
      const upstream = upstreamStatement.get(dependency.upstreamTaskId) as SqlRow | undefined
      if (!upstream) {
        throw new Error(`上游任务不存在: ${dependency.upstreamTaskId}`)
      }
      if (String(upstream.project_id) !== input.projectId) {
        throw new Error(`上游任务不属于当前项目: ${dependency.upstreamTaskId}`)
      }
    }

    store.db.prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(input.taskId)
    const insert = store.db.prepare(`
      INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
      VALUES (?, ?, ?, ?, ?)
    `)
    for (const dependency of dependencies) {
      insert.run(
        dependency.projectId,
        dependency.taskId,
        dependency.upstreamTaskId,
        dependency.ordinal,
        dependency.sourceMask
      )
    }

    const parentTaskId = dependencies.length === 0
      ? null
      : dependencies.length === 1
        ? dependencies[0].upstreamTaskId
        : input.taskId
    store.db.prepare('UPDATE tasks SET parent_task_id = ?, updated_at = ? WHERE id = ?')
      .run(parentTaskId, nowIso(), input.taskId)

    return dependencies
  })
}
