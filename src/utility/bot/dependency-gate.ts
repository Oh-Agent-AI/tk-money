import type { Task } from '../../shared/contracts'
import { classifyExecution } from '../../shared/execution'
import { placeholderShotIdsOf } from '../acceptance/content-acceptance'
import type { AdeStore } from '../db/store'
import { reviewCandidateBlockReason } from '../db/task-quality'
import { declaresWorkflowExecution, workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { ARTIFACT_BINDING_ERRORS, resolveTaskArtifactBindings } from '../executor/artifact-binding-resolution'

const DELIVERY_TASK_TYPES = new Set(['content', 'research', 'compliance'])

export interface TaskDependencyRecord {
  readonly upstreamTaskId: string
  readonly sourceMask: number | null
}

export interface DependencyBlocker {
  upstreamTaskId: string
  sourceMask: number | null
  blockedReason: string
  detail: string
}

export interface DependencyDecision {
  satisfied: boolean
  /** Short reason stored on the task when the dependency blocks execution. */
  blockedReason: string | null
  detail: string | null
  blockers: DependencyBlocker[]
}

export function resolveTaskDependencies(store: AdeStore, task: Task): TaskDependencyRecord[] {
  const stored = store.listTaskDependencies(task.id)
  if (stored.length > 0) {
    const seen = new Set<string>()
    const records: TaskDependencyRecord[] = []
    for (const record of stored) {
      if (seen.has(record.upstreamTaskId)) continue
      seen.add(record.upstreamTaskId)
      records.push({ upstreamTaskId: record.upstreamTaskId, sourceMask: record.sourceMask })
    }
    return records
  }
  return task.parentTaskId
    ? [{ upstreamTaskId: task.parentTaskId, sourceMask: null }]
    : []
}

function genericAgentReadsParentTarget(task: Task, parent: Task): boolean {
  if (task.executionContractError) return false
  const dispatch = classifyExecution(task)
  if (dispatch.kind !== 'run' || dispatch.executorId !== 'generic_agent') return false
  const inputs = dispatch.execution.inputArtifactIds
  return inputs.length === 0 ||
    (parent.targetArtifactId !== null && inputs.includes(parent.targetArtifactId))
}

function evaluateUpstream(
  store: AdeStore,
  task: Task,
  dependency: TaskDependencyRecord,
  legacySingleParent: boolean,
  multiUpstream: boolean
): DependencyBlocker | null {
  const { upstreamTaskId, sourceMask } = dependency
  const blocked = (blockedReason: string, detail: string): DependencyBlocker => ({
    upstreamTaskId,
    sourceMask,
    blockedReason,
    detail
  })
  const parent = store.getTask(upstreamTaskId)
  if (!parent) {
    return blocked(
      '上游任务不存在',
      `上游任务不存在（${upstreamTaskId}），不能把缺失依赖当作已满足`
    )
  }
  if (parent.projectId !== task.projectId) {
    return blocked(
      '上游任务不属于当前项目',
      `上游任务「${parent.title}」不属于当前项目，不能启动下游`
    )
  }
  if (parent.status !== 'done') {
    const recovery = multiUpstream && parent.status === 'cancelled'
      ? '。多前置任务缺少必需上游，请修改计划补充或替换该依赖；不会自动取消本任务或无关分支'
      : ''
    return blocked(
      '等待上游任务完成',
      `等待上游任务验收：「${parent.title}」（当前状态：${parent.status}）${recovery}`
    )
  }

  if (declaresWorkflowExecution(store, parent)) {
    const reason = workflowAcceptanceRejectionReason(store, parent)
    if (reason) {
      return blocked(
        '上游交付版本不可用',
        `上游任务「${parent.title}」不能交给下游：${reason}`
      )
    }
  }

  if (task.benchmarkId && parent.benchmarkId && task.benchmarkId !== parent.benchmarkId) {
    return blocked(
      '上游交付版本不一致',
      `任务绑定的蓝图 ${task.benchmarkId} 与上游已验收蓝图 ${parent.benchmarkId} 不一致`
    )
  }
  if (
    legacySingleParent &&
    parent.targetArtifactId &&
    task.targetArtifactId &&
    task.targetArtifactId !== parent.targetArtifactId &&
    !(store.getAsset(task.targetArtifactId)?.taskId === task.id &&
      genericAgentReadsParentTarget(task, parent))
  ) {
    return blocked(
      '上游交付版本不一致',
      `任务绑定的产物 ${task.targetArtifactId} 不是上游已验收版本 ${parent.targetArtifactId}`
    )
  }

  if (!parent.targetArtifactId) {
    if (DELIVERY_TASK_TYPES.has(parent.taskType)) {
      return blocked(
        '上游交付版本不可用',
        `上游任务「${parent.title}」没有已验收的产物版本`
      )
    }
    return null
  }

  const asset = store.getAsset(parent.targetArtifactId)
  if (!asset) {
    return blocked('上游交付版本不可用', `上游验收产物不存在：${parent.targetArtifactId}`)
  }
  if (asset.projectId !== parent.projectId) {
    return blocked('上游交付版本不可用', `上游产物 ${asset.id} 不属于该项目`)
  }
  if (asset.verificationStatus === 'unplayable' || asset.verificationStatus === 'missing_source') {
    return blocked(
      '上游交付版本不可用',
      `上游产物 ${asset.id} 不可用（${asset.verificationStatus}）`
    )
  }
  if (placeholderShotIdsOf(asset).length > 0) {
    return blocked('上游交付版本不可用', `上游产物 ${asset.id} 含占位镜头，不能交给下游`)
  }
  if (asset.kind === 'generated_video' && asset.verificationStatus !== 'verified') {
    return blocked('上游交付版本不可用', `上游视频 ${asset.id} 尚未通过技术核验`)
  }

  return null
}

export interface EvaluateDependencyOptions {
  /** 看板只读投影传 false：缺质检实例时返回等待绑定，不创建实例、不重开质检任务。 */
  bindReviewCandidates?: boolean
}

/** Shared by task selection and every execution entry that rechecks the current graph. */
export function evaluateDependency(
  store: AdeStore,
  task: Task,
  options: EvaluateDependencyOptions = {}
): DependencyDecision {
  const reviewBlock = reviewCandidateBlockReason(store, task, undefined, {
    bind: options.bindReviewCandidates !== false
  })
  if (reviewBlock) {
    return {
      satisfied: false,
      blockedReason: reviewBlock.startsWith('等待候选') ? '等待候选' : '质检候选不可用',
      detail: reviewBlock,
      blockers: [{
        upstreamTaskId: task.reviewTarget?.targetTaskId ?? task.id,
        sourceMask: null,
        blockedReason: reviewBlock.startsWith('等待候选') ? '等待候选' : '质检候选不可用',
        detail: reviewBlock
      }]
    }
  }
  const dependencies = resolveTaskDependencies(store, task)
  const legacySingleParent = dependencies.length === 1
  const multiUpstream = dependencies.length > 1
  const blockers = dependencies
    .map((dependency) => evaluateUpstream(store, task, dependency, legacySingleParent, multiUpstream))
    .filter((blocker): blocker is DependencyBlocker => blocker !== null)
  if (task.execution?.artifactBindings?.length) {
    const bindingResolution = resolveTaskArtifactBindings(store, task, task.execution)
    if (!bindingResolution.ok) {
      const bound = bindingResolution.port
        ? task.execution.artifactBindings.find((binding) => binding.port === bindingResolution.port)
        : undefined
      const upstreamTaskId = bound?.upstreamTaskId ?? task.execution.artifactBindings[0]!.upstreamTaskId
      const blockedReason = bindingResolution.code === ARTIFACT_BINDING_ERRORS.stale
        ? '输入已换版'
        : bindingResolution.code === ARTIFACT_BINDING_ERRORS.shareDenied
          ? '输入共享授权不足'
          : '上游交付版本不可用'
      blockers.push({
        upstreamTaskId,
        sourceMask: null,
        blockedReason,
        detail: bindingResolution.reason
      })
    }
  }
  const first = blockers[0] ?? null
  return {
    satisfied: blockers.length === 0,
    blockedReason: first?.blockedReason ?? null,
    detail: first?.detail ?? null,
    blockers
  }
}
