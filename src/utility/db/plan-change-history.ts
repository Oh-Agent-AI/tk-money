import type {
  PlanChangeDiffView,
  PlanPatchHistoryEntryView,
  PlanTaskSnapshotView
} from '../../shared/d5d-board-contracts'
import type { PlanChange } from '../../shared/manager-contracts'
import type { SqlRow } from './store-shared'
import type { AdeStore } from './store'

interface PlanPatchAuditMetadata {
  planId?: unknown
  previousVersion?: unknown
  version?: unknown
  patchReason?: unknown
  changes?: unknown
  addedTaskIds?: unknown
  changedTaskIds?: unknown
  affectedTaskIds?: unknown
  before?: unknown
  after?: unknown
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function snapshotList(value: unknown): PlanTaskSnapshotView[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.taskId !== 'string' || typeof row.title !== 'string' || typeof row.status !== 'string') return []
    return [{
      taskId: row.taskId,
      key: stringOrNull(row.key),
      title: row.title,
      status: row.status as PlanTaskSnapshotView['status'],
      priority: typeof row.priority === 'string' ? row.priority : 'P1',
      dependsOnTaskIds: stringArray(row.dependsOnTaskIds),
      inputPorts: stringArray(row.inputPorts),
      requiredCheckTaskIds: stringArray(row.requiredCheckTaskIds),
      estimatedCostUsd: typeof row.estimatedCostUsd === 'number' ? row.estimatedCostUsd : 0
    }]
  })
}

function describeChange(
  change: PlanChange,
  before: readonly PlanTaskSnapshotView[],
  after: readonly PlanTaskSnapshotView[],
  taskTitles: ReadonlyMap<string, string>
): PlanChangeDiffView {
  const byKey = (key: string | null): { before: PlanTaskSnapshotView | null; after: PlanTaskSnapshotView | null; taskId: string | null } => {
    const beforeTask = before.find((item) => item.key === key) ?? null
    const afterTask = after.find((item) => item.key === key) ?? null
    return { before: beforeTask, after: afterTask, taskId: afterTask?.taskId ?? beforeTask?.taskId ?? null }
  }
  const titleOfTaskId = (id: string): string => {
    const found = [...before, ...after].find((item) => item.taskId === id)
    return found?.title ?? taskTitles.get(id) ?? id
  }
  switch (change.type) {
    case 'add_task': {
      const added = after.find((item) => item.key === change.item.key) ?? null
      const deps = added?.dependsOnTaskIds.map(titleOfTaskId) ?? []
      const parts = [`新增任务「${change.item.title}」`]
      if (deps.length > 0) parts.push(`依赖：${deps.join('、')}`)
      if (added?.inputPorts.length) parts.push(`输入端口：${added.inputPorts.join('、')}`)
      if (added?.requiredCheckTaskIds.length) parts.push(`必需检查 ${added.requiredCheckTaskIds.length} 项`)
      if (typeof change.item.estimatedCostUsd === 'number') parts.push(`预估费用 ${change.item.estimatedCostUsd}`)
      return { type: change.type, taskKey: change.item.key, taskId: added?.taskId ?? null, summary: parts.join('；') }
    }
    case 'update_pending_task': {
      const target = byKey(change.taskKey)
      const fields = Object.keys(change.patch).filter((key) => (change.patch as Record<string, unknown>)[key] !== undefined)
      const title = target.after?.title ?? target.before?.title ?? change.taskKey
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `更新任务「${title}」：${fields.join('、') || '无字段变更'}`
      }
    }
    case 'update_priority': {
      const target = byKey(change.taskKey)
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」优先级 ${target.before?.priority ?? '?'} → ${change.priority}`
      }
    }
    case 'update_dependencies': {
      const target = byKey(change.taskKey)
      const beforeDeps = (target.before?.dependsOnTaskIds ?? []).map(titleOfTaskId)
      const afterDeps = (target.after?.dependsOnTaskIds ?? change.dependsOnKeys).map((entry) => {
        const resolved = after.find((item) => item.key === entry || item.taskId === entry)
        return resolved?.title ?? taskTitles.get(entry) ?? entry
      })
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」依赖 ${beforeDeps.length ? beforeDeps.join('、') : '无'} → ${afterDeps.length ? afterDeps.join('、') : '无'}`
      }
    }
    case 'update_bindings': {
      const target = byKey(change.taskKey)
      const beforePorts = target.before?.inputPorts ?? []
      const afterPorts = target.after?.inputPorts ?? []
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」输入端口 ${beforePorts.join('、') || '无'} → ${afterPorts.join('、') || '无'}`
      }
    }
    case 'cancel_pending_task': {
      const target = byKey(change.taskKey)
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `取消待执行任务「${target.before?.title ?? target.after?.title ?? change.taskKey}」：${change.reason}`
      }
    }
  }
}

function parseHistoryEntry(row: SqlRow, taskTitles: ReadonlyMap<string, string>): {
  entry: PlanPatchHistoryEntryView
  planId: string | null
  affectedTaskIds: string[]
} {
  let metadata: PlanPatchAuditMetadata = {}
  try {
    metadata = JSON.parse(String(row.metadata_json ?? '{}')) as PlanPatchAuditMetadata
  } catch {
    metadata = {}
  }
  const before = snapshotList(metadata.before)
  const after = snapshotList(metadata.after)
  const rawChanges = Array.isArray(metadata.changes) ? metadata.changes as PlanChange[] : null
  const structuredDiff = Boolean(rawChanges && rawChanges.length > 0 && before.length > 0 && after.length > 0)
  const changes = structuredDiff
    ? rawChanges!.map((change) => describeChange(change, before, after, taskTitles))
    : []
  const reason = stringOrNull(metadata.patchReason)
  const affectedTaskIds = [
    ...new Set([
      ...stringArray(metadata.affectedTaskIds),
      ...stringArray(metadata.addedTaskIds),
      ...stringArray(metadata.changedTaskIds),
      ...before.map((item) => item.taskId),
      ...after.map((item) => item.taskId)
    ])
  ]
  return {
    planId: stringOrNull(metadata.planId),
    affectedTaskIds,
    entry: {
      id: String(row.id),
      planId: stringOrNull(metadata.planId),
      previousVersion: numberOrNull(metadata.previousVersion),
      version: numberOrNull(metadata.version),
      reason,
      appliedAt: String(row.created_at),
      actor: String(row.actor),
      changes,
      before,
      after,
      structuredDiff,
      note: structuredDiff ? null : '历史未记录：该记录没有结构化差异，不从当前图反推旧图'
    }
  }
}

/**
 * D5-D D5D-04：只从宿主成功回执（manager.plan_patch_applied 审计）投影已应用历史。
 * 拒绝或过期提议不会出现在这里；旧记录缺少结构化差异时明确标记「历史未记录」。
 */
export function getPlanPatchHistory(
  store: AdeStore,
  projectId: string,
  options: { taskId?: string | null; planId?: string | null } = {}
): PlanPatchHistoryEntryView[] {
  const project = String(projectId ?? '').trim()
  if (!project) throw new Error('projectId 必须是非空字符串')
  const rows = store.db
    .prepare(
      `SELECT * FROM audit_logs
        WHERE project_id = ? AND action = 'manager.plan_patch_applied' AND decision = 'allowed'
        ORDER BY created_at DESC, rowid DESC`
    )
    .all(project) as SqlRow[]
  const taskId = options.taskId ? String(options.taskId).trim() : null
  const planId = options.planId ? String(options.planId).trim() : null
  const taskTitles = new Map(store.listTasks(project).map((task) => [task.id, task.title]))
  const entries: PlanPatchHistoryEntryView[] = []
  for (const row of rows) {
    const parsed = parseHistoryEntry(row, taskTitles)
    if (planId && parsed.planId !== planId) continue
    if (taskId && !parsed.affectedTaskIds.includes(taskId)) continue
    entries.push(parsed.entry)
  }
  return entries
}

export function getTaskPlanPatchHistory(
  store: AdeStore,
  projectId: string,
  taskId: string
): PlanPatchHistoryEntryView[] {
  return getPlanPatchHistory(store, projectId, { taskId })
}
