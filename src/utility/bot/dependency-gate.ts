import type { Task } from '../../shared/contracts'
import { placeholderShotIdsOf } from '../acceptance/content-acceptance'
import type { AdeStore } from '../db/store'

const DELIVERY_TASK_TYPES = new Set(['content', 'research', 'compliance'])

export interface DependencyDecision {
  satisfied: boolean
  /** Short reason stored on the task when the dependency blocks execution. */
  blockedReason: string | null
  detail: string | null
}

/**
 * Shared by the scheduler, the manual executor entry, and publish readiness.
 * No parent means the task may start. An explicit parent must be accepted (`done`)
 * and, when it has a delivery, that delivery must be the accepted version.
 */
export function evaluateDependency(store: AdeStore, task: Task): DependencyDecision {
  if (!task.parentTaskId) {
    return { satisfied: true, blockedReason: null, detail: null }
  }

  const parent = store.getTask(task.parentTaskId)
  if (!parent) {
    return {
      satisfied: false,
      blockedReason: '上游任务不存在',
      detail: `上游任务不存在（${task.parentTaskId}），不能把缺失依赖当作已满足`
    }
  }
  if (parent.projectId !== task.projectId) {
    return {
      satisfied: false,
      blockedReason: '上游任务不属于当前项目',
      detail: `上游任务「${parent.title}」不属于当前项目，不能启动下游`
    }
  }
  if (parent.status !== 'done') {
    return {
      satisfied: false,
      blockedReason: '等待上游任务完成',
      detail: `等待上游任务验收：「${parent.title}」（当前状态：${parent.status}）`
    }
  }

  if (task.benchmarkId && parent.benchmarkId && task.benchmarkId !== parent.benchmarkId) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不一致',
      detail: `任务绑定的蓝图 ${task.benchmarkId} 与上游已验收蓝图 ${parent.benchmarkId} 不一致`
    }
  }
  if (
    parent.targetArtifactId &&
    task.targetArtifactId &&
    task.targetArtifactId !== parent.targetArtifactId &&
    store.getAsset(task.targetArtifactId)?.taskId !== task.id
  ) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不一致',
      detail: `任务绑定的产物 ${task.targetArtifactId} 不是上游已验收版本 ${parent.targetArtifactId}`
    }
  }

  if (!parent.targetArtifactId) {
    if (DELIVERY_TASK_TYPES.has(parent.taskType)) {
      return {
        satisfied: false,
        blockedReason: '上游交付版本不可用',
        detail: `上游任务「${parent.title}」没有已验收的产物版本`
      }
    }
    return { satisfied: true, blockedReason: null, detail: null }
  }

  const asset = store.getAsset(parent.targetArtifactId)
  if (!asset) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游验收产物不存在：${parent.targetArtifactId}`
    }
  }
  if (asset.projectId !== parent.projectId) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 不属于该项目`
    }
  }
  if (asset.verificationStatus === 'unplayable' || asset.verificationStatus === 'missing_source') {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 不可用（${asset.verificationStatus}）`
    }
  }
  if (placeholderShotIdsOf(asset).length > 0) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 含占位镜头，不能交给下游`
    }
  }
  if (asset.kind === 'generated_video' && asset.verificationStatus !== 'verified') {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游视频 ${asset.id} 尚未通过技术核验`
    }
  }

  return { satisfied: true, blockedReason: null, detail: null }
}
