/**
 * TK-Money V1.4 R4 M5-D（PM-11）：多上游与关键路径的纯函数分析。
 *
 * 只做结构分析：沿 TaskLink 的 supports 边找每个条件的最长贡献链、统计多上游共享任务。
 * 没有任务时长字段，因此不能声称日历关键路径；durationKnown 恒为 false，
 * 估算成本缺失时 costKnown=false（未知不是 0）。
 */
import type {
  WorkOrderCriticalPath,
  WorkOrderCriticalPathAnalysis,
  WorkOrderCriticalPathInput
} from '../shared/work-order-blockers-contracts'
import type { WorkOrderCoverageTask } from '../shared/work-order-coverage-contracts'
import { computeWorkOrderCoverage } from './work-order-coverage'

export function analyzeWorkOrderCriticalPath(input: WorkOrderCriticalPathInput): WorkOrderCriticalPathAnalysis {
  const now = input.now ?? '1970-01-01T00:00:00.000Z'
  const coverage = computeWorkOrderCoverage({
    orderId: input.orderId,
    projectId: input.projectId,
    baselineVersion: input.baselineVersion,
    ownerId: input.ownerId ?? null,
    deadline: input.deadline ?? null,
    criteria: input.criteria,
    taskLinks: input.taskLinks,
    tasks: input.tasks.map((task) => ({ ...task, projectId: input.projectId })) as WorkOrderCoverageTask[],
    evidence: input.evidence ?? [],
    now
  })
  const taskById = new Map(input.tasks.map((task) => [task.id, task]))
  const byCriterion: WorkOrderCriticalPath[] = []
  for (const criterion of coverage.criteria) {
    const paths = criterion.paths.filter((path) => path.taskIds.length > 0)
    const sorted = [...paths].sort((a, b) =>
      b.taskIds.length - a.taskIds.length || a.taskIds.join('>').localeCompare(b.taskIds.join('>'))
    )
    const chosen = sorted[0]
    const taskIds = chosen ? [...chosen.taskIds] : []
    let cost = 0
    let costKnown = taskIds.length > 0
    for (const taskId of taskIds) {
      const estimate = taskById.get(taskId)?.estimatedCostUsd
      if (typeof estimate === 'number' && Number.isFinite(estimate) && estimate > 0) cost += estimate
      else costKnown = false
    }
    byCriterion.push({
      criterionId: criterion.criterionId,
      required: criterion.required,
      taskIds,
      length: taskIds.length,
      viablePathCount: paths.filter((path) => path.viable).length,
      viable: Boolean(chosen?.viable),
      estimatedCostUsd: taskIds.length > 0 ? cost : null,
      costKnown
    })
  }

  const required = coverage.criteria.filter((criterion) => criterion.required)
  const requiredIds = new Set(required.map((criterion) => criterion.criterionId))
  const criteriaByTask = new Map<string, Set<string>>()
  for (const criterion of required) {
    const allTaskIds = new Set<string>()
    for (const path of criterion.paths) for (const taskId of path.taskIds) allTaskIds.add(taskId)
    for (const taskId of allTaskIds) {
      const set = criteriaByTask.get(taskId) ?? new Set<string>()
      set.add(criterion.criterionId)
      criteriaByTask.set(taskId, set)
    }
  }
  const sharedUpstreamTaskIds = [...criteriaByTask.entries()]
    .filter(([, criteria]) => criteria.size > 1)
    .map(([taskId]) => taskId)
    .sort()
  const multiUpstreamCriterionIds = byCriterion
    .filter((item) => item.required && item.viablePathCount > 1)
    .map((item) => item.criterionId)
    .sort()
  const criticalTaskIds = [...new Set(
    byCriterion.filter((item) => item.required || requiredIds.size === 0).flatMap((item) => item.taskIds)
  )].sort()
  return {
    orderId: input.orderId,
    baselineVersion: input.baselineVersion,
    evaluatedAt: now,
    byCriterion,
    sharedUpstreamTaskIds,
    multiUpstreamCriterionIds,
    criticalTaskIds,
    durationKnown: false,
    note: '只按 supports 贡献链长度做结构关键路径；没有任务时长估时，不是日历关键路径。' 
  }
}

export const computeWorkOrderCriticalPath = analyzeWorkOrderCriticalPath
