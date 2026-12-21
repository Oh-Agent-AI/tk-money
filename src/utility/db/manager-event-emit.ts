import type { Task } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { enqueueManagerEvent } from './manager-events'
import { getManagerSettings } from './manager-policy'
import type { AdeStore } from './store'

/** 管理增强类事件统一入口：Manager 关闭或投递失败不能回滚已经成功的主业务。 */
export function emitManagerDomainEvent(
  store: AdeStore,
  projectId: string,
  event: ManagerEvent,
  payload?: Record<string, unknown>
): boolean {
  try {
    if (!getManagerSettings(store, projectId).enabled) return false
    const result = enqueueManagerEvent(store, projectId, event, payload, event.occurredAt)
    return result.inserted
  } catch {
    return false
  }
}

/**
 * 任务签收后的 task_accepted 事件：按项目、任务和签收版本（目标产物 ID + 版本号；无产物时用完成时间）去重。
 */
export function emitTaskAcceptedEvent(store: AdeStore, task: Task): boolean {
  const asset = task.targetArtifactId ? store.getAsset(task.targetArtifactId) : null
  const versionKey = task.targetArtifactId
    ? `${task.targetArtifactId}@v${asset?.versionNo ?? 0}`
    : `no-artifact@${task.completedAt ?? task.updatedAt}`
  return emitManagerDomainEvent(store, task.projectId, {
    eventId: `task_accepted:${task.id}:${versionKey}`,
    type: 'task_accepted',
    ref: task.id,
    occurredAt: task.completedAt ?? task.updatedAt,
    stateVersion: managerTaskStateVersion(task)
  }, {
    title: task.title,
    status: task.status,
    targetArtifactId: task.targetArtifactId,
    artifactVersionNo: asset?.versionNo ?? null,
    completedAt: task.completedAt,
    outputSummary: task.outputSummary
  })
}
