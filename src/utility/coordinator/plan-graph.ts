import type { TaskExecution } from '../../shared/contracts'
import type { PlanArtifactBindings } from '../../shared/artifact-bindings'
import type { ReviewTarget } from '../../shared/review-quality'
import { mergedDependencyKeys } from '../../shared/dependency-keys'
import type { PlanIssue } from './plan-validation'

export class PlanValidationError extends Error {
  /** 结构化问题：依赖图错误统一为 INVALID_DEPENDENCY_GRAPH，字段指向出问题的任务属性。 */
  readonly issues: readonly PlanIssue[]
  constructor(message: string, taskKey?: string, field = 'items') {
    super(message)
    this.name = 'PlanValidationError'
    this.issues = [{
      code: 'INVALID_DEPENDENCY_GRAPH',
      severity: 'block',
      field,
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
  dependsOnKeys?: readonly string[]
  artifactBindings?: PlanArtifactBindings
  execution?: TaskExecution | null
  reviewTarget?: ReviewTarget | null
}

interface NormalizedGraph {
  byKey: Map<string, PlanGraphNode>
  dependencies: Map<string, string[]>
}

function dependencyField(item: PlanGraphNode): string {
  return item.dependsOnKeys !== undefined ? 'dependsOnKeys' : 'dependsOnKey'
}

function normalizeGraph(items: PlanGraphNode[]): NormalizedGraph {
  const byKey = new Map<string, PlanGraphNode>()
  for (const item of items) {
    const key = item.key.trim()
    if (!key) {
      throw new PlanValidationError(`任务「${item.title || '未命名'}」缺少唯一 key，不能创建计划`, undefined, 'key')
    }
    if (byKey.has(key)) {
      throw new PlanValidationError(`任务 key「${key}」重复，不能创建计划`, key, 'key')
    }
    byKey.set(key, item)
  }

  const dependencies = new Map<string, string[]>()
  for (const [key, item] of byKey) {
    let ordered: string[]
    try {
      ordered = mergedDependencyKeys(item, item.execution)
    } catch (error) {
      throw new PlanValidationError(
        `任务「${item.title}」（${key}）的依赖不合法：${error instanceof Error ? error.message : String(error)}`,
        key,
        dependencyField(item)
      )
    }
    for (const upstream of ordered) {
      if (upstream === key) {
        throw new PlanValidationError(`任务「${item.title}」（${key}）不能依赖自己`, key, dependencyField(item))
      }
      if (!byKey.has(upstream)) {
        throw new PlanValidationError(
          `任务「${item.title}」依赖的「${upstream}」不在计划中，不能静默断开依赖或跨计划引用`,
          key,
          dependencyField(item)
        )
      }
    }
    dependencies.set(key, ordered)
  }

  const reachable = (from: string, target: string): boolean => {
    const visited = new Set<string>()
    const pending = [...(dependencies.get(from) ?? [])]
    while (pending.length > 0) {
      const current = pending.shift()!
      if (current === target) return true
      if (visited.has(current)) continue
      visited.add(current)
      pending.push(...(dependencies.get(current) ?? []))
    }
    return false
  }
  for (const [key, item] of byKey) {
    const review = item.reviewTarget
    if (!review) continue
    if (item.execution?.executorId === 'workflow_kit' || item.execution?.mode === 'human') {
      throw new PlanValidationError('质检任务需要可核验的普通 Agent Run；首版不使用 Workflow Kit 或人工执行契约承载质检', key, 'execution')
    }
    const targetKey = review.taskKey?.trim()
    if (!targetKey || !byKey.has(targetKey)) {
      throw new PlanValidationError(`质检任务「${item.title}」（${key}）的 reviewTarget 不在计划中`, key, 'reviewTarget.taskKey')
    }
    if (targetKey === key) {
      throw new PlanValidationError(`质检任务「${item.title}」（${key}）不能检查自己`, key, 'reviewTarget.taskKey')
    }
    if (byKey.get(targetKey)?.reviewTarget?.required) {
      throw new PlanValidationError('首版不允许必需质检任务再挂必需质检，避免递归签收死锁', key, 'reviewTarget.taskKey')
    }
    if (reachable(key, targetKey) || (review.required && reachable(targetKey, key))) {
      throw new PlanValidationError(
        `质检任务「${item.title}」（${key}）与目标「${targetKey}」形成候选/签收循环：reviewTarget 不推导目标 done → 质检`,
        key,
        'reviewTarget.taskKey'
      )
    }
  }
  return { byKey, dependencies }
}

function cycleChain(items: PlanGraphNode[], dependencies: ReadonlyMap<string, string[]>): string[] {
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const visit = (key: string): string[] | null => {
    if (state.get(key) === 'done') return null
    const visitingAt = state.get(key) === 'visiting' ? stack.indexOf(key) : -1
    if (visitingAt >= 0) return [...stack.slice(visitingAt), key]
    state.set(key, 'visiting')
    stack.push(key)
    for (const upstream of dependencies.get(key) ?? []) {
      const cycle = visit(upstream)
      if (cycle) return cycle
    }
    stack.pop()
    state.set(key, 'done')
    return null
  }
  for (const item of items) {
    const cycle = visit(item.key.trim())
    if (cycle) return cycle
  }
  return []
}

/**
 * Reject duplicate keys, missing dependencies, self-loops and cycles.
 * Returns a stable topological order (dependencies first). When the input
 * is already a valid order, the original sequence is preserved.
 */
export function validatePlanGraph(items: PlanGraphNode[]): string[] {
  const { byKey, dependencies } = normalizeGraph(items)
  const indegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const key of byKey.keys()) {
    indegree.set(key, 0)
    children.set(key, [])
  }
  for (const [key, ordered] of dependencies) {
    const reviewTarget = byKey.get(key)?.reviewTarget?.taskKey?.trim()
    const ordering = reviewTarget && !ordered.includes(reviewTarget) ? [...ordered, reviewTarget] : ordered
    indegree.set(key, ordering.length)
    for (const upstream of ordering) children.get(upstream)!.push(key)
  }

  const originalIndex = new Map([...byKey.keys()].map((key, index) => [key, index]))
  const sortStable = (keys: string[]): void => {
    keys.sort((a, b) => (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0))
  }
  const queue = [...byKey.keys()].filter((key) => indegree.get(key) === 0)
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
    const cycle = cycleChain(items, dependencies)
    const chain = cycle.length > 0 ? `：${cycle.join(' → ')}` : ''
    throw new PlanValidationError(`计划依赖存在循环${chain}，已拒绝创建任务`, cycle[0])
  }
  return ordered
}

/** Selected tasks must include every transitive dependency. Empty selection means the whole plan. */
export function assertSelectionClosed(items: PlanGraphNode[], selectedKeys: string[] | null | undefined): void {
  if (!selectedKeys || selectedKeys.length === 0) return
  const { byKey, dependencies } = normalizeGraph(items)
  const selected = new Set(selectedKeys)
  for (const key of selectedKeys) {
    const item = byKey.get(key)
    if (!item) throw new PlanValidationError(`所选任务 key「${key}」不在计划中`, key)
    const visited = new Set<string>()
    const pending = [...(dependencies.get(key) ?? [])]
    while (pending.length > 0) {
      const upstream = pending.shift()!
      if (visited.has(upstream)) continue
      visited.add(upstream)
      if (!selected.has(upstream)) {
        throw new PlanValidationError(
          `所选任务「${item.title}」缺少上游「${upstream}」，不能脱离依赖单独确认`,
          key,
          dependencyField(item)
        )
      }
      pending.push(...(dependencies.get(upstream) ?? []))
    }
  }
}
