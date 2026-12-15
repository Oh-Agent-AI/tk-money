import { createHash } from 'node:crypto'
import type { Task } from '../../shared/contracts'

/**
 * 任务当前状态版本（ManagerActionEnvelope.expectedVersion 的宿主真值）。
 *
 * 用任务的关键状态字段做确定性摘要而不是直接用 updatedAt：同一毫秒内连续更新
 * 也能区分；模型从上下文读到的 stateVersion 原样回传即可，过期动作会被宿主拒绝。
 */
export function managerTaskStateVersion(task: Task): number {
  const canonical = JSON.stringify([
    task.id,
    task.status,
    task.priority,
    task.title,
    task.description,
    task.deliverable,
    task.accountTrackId,
    task.skuId,
    task.parentTaskId,
    task.sprintId,
    task.taskType,
    task.agentRole,
    task.skills,
    task.execution,
    task.objectiveId,
    task.contributesTo,
    task.inputRefs,
    task.reviewFeedback,
    task.blockedReason,
    task.errorMessage,
    task.retryCount,
    task.targetArtifactId,
    task.outputSummary,
    task.completedAt,
    task.updatedAt
  ])
  return createHash('sha256').update(canonical).digest().readUInt32BE(0)
}
