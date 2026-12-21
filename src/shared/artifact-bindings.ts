import type { OutputKind } from './execution-contract'

/** 计划里按端口声明的普通任务产物绑定（taskKey 在确认时解析为真实任务 ID）。 */
export interface PlanArtifactBinding {
  readonly from: 'task'
  readonly taskKey: string
  readonly outputKey: string
}

export type PlanArtifactBindings = Readonly<Record<string, PlanArtifactBinding>>

/** 已确认任务持久化的端口绑定；approved* 是计划/补丁确认时已可见的版本快照。 */
export interface ResolvedArtifactBinding {
  readonly port: string
  readonly upstreamTaskId: string
  readonly outputKey: string
  readonly expectedKind: OutputKind
  readonly approvedArtifactId?: string
  readonly approvedVersion?: number
  readonly approvedSha256?: string
}

export interface ArtifactBindingIssue {
  readonly path: string
  readonly reason: string
}

export const ARTIFACT_PORT_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export function isValidArtifactPort(port: string): boolean {
  return ARTIFACT_PORT_PATTERN.test(port)
}

export function normalizePlanArtifactBindings(
  raw: unknown
): { value: PlanArtifactBindings | undefined; issues: ArtifactBindingIssue[] } {
  if (raw === undefined) return { value: undefined, issues: [] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      value: undefined,
      issues: [{ path: 'artifactBindings', reason: 'artifactBindings 必须是以端口名为键的对象' }]
    }
  }
  const issues: ArtifactBindingIssue[] = []
  const result: Record<string, PlanArtifactBinding> = {}
  const seenPorts = new Set<string>()
  for (const [rawPort, rawBinding] of Object.entries(raw as Record<string, unknown>)) {
    const port = rawPort.trim()
    const path = `artifactBindings.${port || rawPort}`
    if (rawPort !== port) {
      issues.push({ path, reason: '输入端口名不能包含首尾空白' })
      continue
    }
    if (seenPorts.has(port)) {
      issues.push({ path, reason: `输入端口「${port}」重复声明` })
      continue
    }
    if (!isValidArtifactPort(port)) {
      issues.push({
        path,
        reason: '输入端口名必须以字母开头，只能包含字母、数字、下划线或短横线（最多 64 个字符）'
      })
      continue
    }
    seenPorts.add(port)
    if (!rawBinding || typeof rawBinding !== 'object' || Array.isArray(rawBinding)) {
      issues.push({ path, reason: '输入端口绑定必须是 { from: "task", taskKey, outputKey } 对象' })
      continue
    }
    const binding = rawBinding as Record<string, unknown>
    const extraKeys = Object.keys(binding).filter((key) => !['from', 'taskKey', 'outputKey'].includes(key))
    if (extraKeys.length > 0) {
      issues.push({ path: `${path}.${extraKeys[0]}`, reason: `输入端口绑定不接受字段「${extraKeys[0]}」` })
    }
    if (binding.from !== 'task') {
      issues.push({ path: `${path}.from`, reason: '普通任务的 artifactBindings 只接受 from="task" 的上游任务绑定' })
    }
    const taskKey = typeof binding.taskKey === 'string' ? binding.taskKey.trim() : ''
    const outputKey = typeof binding.outputKey === 'string' ? binding.outputKey.trim() : ''
    if (!taskKey) issues.push({ path: `${path}.taskKey`, reason: '输入端口绑定必须写明上游 taskKey' })
    if (!outputKey) issues.push({ path: `${path}.outputKey`, reason: '输入端口绑定必须写明上游 outputKey' })
    if (extraKeys.length > 0 || binding.from !== 'task' || !taskKey || !outputKey) continue
    result[port] = { from: 'task', taskKey, outputKey }
  }
  return { value: issues.length > 0 ? undefined : result, issues }
}

export function orderedPlanArtifactBindings(
  bindings: PlanArtifactBindings | undefined
): Array<{ port: string; binding: PlanArtifactBinding }> {
  if (!bindings) return []
  return Object.entries(bindings).map(([port, binding]) => ({ port, binding }))
}

export function planArtifactBindingTaskKeys(bindings: PlanArtifactBindings | undefined): string[] {
  const keys: string[] = []
  for (const { binding } of orderedPlanArtifactBindings(bindings)) {
    if (!keys.includes(binding.taskKey)) keys.push(binding.taskKey)
  }
  return keys
}

/** 工作流任务用 execution.workflow.bindings；确认/启动前转换成同一套端口绑定用于快照与交付。 */
export function workflowTaskPlanBindings(
  bindings: Readonly<Record<string, { readonly from: string; readonly taskKey?: string; readonly outputKey?: string }>> | undefined
): PlanArtifactBindings | undefined {
  if (!bindings) return undefined
  const result: Record<string, PlanArtifactBinding> = {}
  for (const [port, binding] of Object.entries(bindings)) {
    if (binding.from !== 'task') continue
    const taskKey = typeof binding.taskKey === 'string' ? binding.taskKey.trim() : ''
    const outputKey = typeof binding.outputKey === 'string' ? binding.outputKey.trim() : ''
    if (!taskKey || !outputKey) continue
    result[port] = { from: 'task', taskKey, outputKey }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export function resolvedArtifactBindingTaskIds(execution: { artifactBindings?: readonly ResolvedArtifactBinding[] } | null | undefined): string[] {
  const ids: string[] = []
  for (const binding of execution?.artifactBindings ?? []) {
    if (!ids.includes(binding.upstreamTaskId)) ids.push(binding.upstreamTaskId)
  }
  return ids
}
