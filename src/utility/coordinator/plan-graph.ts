import type { PlanIssue } from './plan-validation'

export class PlanValidationError extends Error {
  /** 结构化问题：依赖图错误统一为 INVALID_DEPENDENCY_GRAPH，字段指向 items 或出问题的任务。 */
  readonly issues: readonly PlanIssue[]
  constructor(message: string, taskKey?: string) {
    super(message)
    this.name = 'PlanValidationError'
    this.issues = [{
      code: 'INVALID_DEPENDENCY_GRAPH',
      severity: 'block',
      field: 'items',
      ...(taskKey ? { taskKey } : {}),
      reason: message,
      resolution: '使用唯一的任务 key，并修正缺失、自引用或循环依赖。',
      retryable: false
    }]
  }
}

export interface PlanGraphNode {
  key: string
  title: string
  dependsOnKey: string | null
}

/**
 * Reject duplicate keys, missing dependencies, self-loops and cycles.
 * Returns a stable topological order (dependencies first). When the input
 * is already a valid order, the original sequence is preserved.
 */
export function validatePlanGraph(items: PlanGraphNode[]): string[] {
  const seen = new Set<string>()
  for (const item of items) {
    const key = item.key.trim()
    if (!key) {
      throw new PlanValidationError(`任务「${item.title || '未命名'}」缺少唯一 key，不能创建计划`)
    }
    if (seen.has(key)) {
      throw new PlanValidationError(`任务 key「${key}」重复，不能创建计划`, key)
    }
    seen.add(key)
  }

  const byKey = new Map(items.map((item) => [item.key, item]))
  for (const item of items) {
    if (!item.dependsOnKey) continue
    if (item.dependsOnKey === item.key) {
      throw new PlanValidationError(
        `任务「${item.title}」（${item.key}）不能依赖自己`,
        item.key
      )
    }
    if (!byKey.has(item.dependsOnKey)) {
      throw new PlanValidationError(
        `任务「${item.title}」依赖的「${item.dependsOnKey}」不在计划中，不能静默断开依赖`,
        item.key
      )
    }
  }

  const indegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const item of items) {
    indegree.set(item.key, 0)
    children.set(item.key, [])
  }
  for (const item of items) {
    if (!item.dependsOnKey) continue
    indegree.set(item.key, (indegree.get(item.key) ?? 0) + 1)
    children.get(item.dependsOnKey)!.push(item.key)
  }

  const originalIndex = new Map(items.map((item, index) => [item.key, index]))
  const sortStable = (keys: string[]): void => {
    keys.sort((a, b) => (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0))
  }

  const queue = items.filter((item) => (indegree.get(item.key) ?? 0) === 0).map((item) => item.key)
  sortStable(queue)
  const ordered: string[] = []
  while (queue.length > 0) {
    const key = queue.shift()!
    ordered.push(key)
    const ready: string[] = []
    for (const child of children.get(key) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1
      indegree.set(child, next)
      if (next === 0) ready.push(child)
    }
    if (ready.length > 0) {
      queue.push(...ready)
      sortStable(queue)
    }
  }

  if (ordered.length !== items.length) {
    throw new PlanValidationError('计划依赖存在循环，已拒绝创建任务')
  }
  return ordered
}

/** Selected tasks must include every transitive dependency. Empty selection means the whole plan. */
export function assertSelectionClosed(items: PlanGraphNode[], selectedKeys: string[] | null | undefined): void {
  if (!selectedKeys || selectedKeys.length === 0) return
  const selected = new Set(selectedKeys)
  const byKey = new Map(items.map((item) => [item.key, item]))
  for (const key of selectedKeys) {
    const item = byKey.get(key)
    if (!item) {
      throw new PlanValidationError(`所选任务 key「${key}」不在计划中`, key)
    }
    const seen = new Set<string>()
    let cursor = item.dependsOnKey
    while (cursor) {
      if (seen.has(cursor)) break
      seen.add(cursor)
      if (!selected.has(cursor)) {
        throw new PlanValidationError(
          `所选任务「${item.title}」缺少上游「${cursor}」，不能脱离依赖单独确认`,
          item.key
        )
      }
      cursor = byKey.get(cursor)?.dependsOnKey ?? null
    }
  }
}
