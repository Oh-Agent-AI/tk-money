import type { TaskExecution } from './contracts'
import { planArtifactBindingTaskKeys, type PlanArtifactBindings } from './artifact-bindings'

export interface DependencyKeyInput {
  readonly dependsOnKey?: string | null
  readonly dependsOnKeys?: readonly string[]
  readonly artifactBindings?: PlanArtifactBindings
}

export function normalizeDependencyKeys(input: DependencyKeyInput): string[] {
  if (input.dependsOnKey !== undefined && input.dependsOnKey !== null && !input.dependsOnKey.trim()) {
    throw new Error('dependsOnKey 不能为空字符串')
  }
  const legacy = input.dependsOnKey?.trim() || null
  if (input.dependsOnKeys === undefined) return legacy ? [legacy] : []
  const normalized: string[] = []
  for (const raw of input.dependsOnKeys) {
    const key = raw.trim()
    if (!key) throw new Error('dependsOnKeys 不能包含空字符串')
    if (!normalized.includes(key)) normalized.push(key)
  }
  if (legacy && (normalized.length !== 1 || normalized[0] !== legacy)) {
    throw new Error('dependsOnKey 与 dependsOnKeys 同时提供时，数组去重后必须恰为该一项')
  }
  return normalized
}

export function workflowInputDependencyKeys(execution: TaskExecution | null | undefined): string[] {
  if (!execution?.workflow) return []
  const keys: string[] = []
  for (const binding of Object.values(execution.workflow.bindings)) {
    if (binding.from !== 'task') continue
    const key = binding.taskKey.trim()
    if (!key) throw new Error('Workflow 输入依赖 taskKey 不能为空')
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

export function artifactBindingDependencyKeys(
  bindings: PlanArtifactBindings | undefined,
  execution?: TaskExecution | null
): string[] {
  const keys = planArtifactBindingTaskKeys(bindings)
  for (const upstreamTaskId of execution?.artifactBindings ?? []) {
    if (!keys.includes(upstreamTaskId.upstreamTaskId)) keys.push(upstreamTaskId.upstreamTaskId)
  }
  return keys
}

export function mergedDependencyKeys(
  input: DependencyKeyInput,
  execution?: TaskExecution | null
): string[] {
  const merged = normalizeDependencyKeys(input)
  for (const key of workflowInputDependencyKeys(execution)) {
    if (!merged.includes(key)) merged.push(key)
  }
  for (const key of planArtifactBindingTaskKeys(input.artifactBindings)) {
    if (!merged.includes(key)) merged.push(key)
  }
  return merged
}
