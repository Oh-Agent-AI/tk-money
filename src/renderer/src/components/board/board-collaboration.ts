import type { AgentRun, Task } from '@shared/contracts'
import {
  taskCollaborationOwner,
  type TaskCollaborationSummaryView
} from '@shared/task-collaboration-view-contracts'

/**
 * 扩展卡片的协作行与详情数据模型（V1.5-02，SPEC §4.4）。
 *
 * 数据优先级：宿主摘要（Worker scope / 运行观测）> 本地运行缓存（taskRunsByTaskId）
 * > 任务行字段。没有观测值的项返回 null，由组件显示「未确认」；
 * 不在这里编造 Runtime 或活跃数。
 */

export interface CollaborationLine {
  /** 主责人；占位符 / 角色名 / 无值时为 null → 显示未确认 */
  owner: string | null
  /** 主责人有值但不可确认（与角色同名等歧义） */
  ownerUnverified: boolean
  /** 实际 Runtime id；无运行观测时为 null → 显示未确认 */
  runtimeId: string | null
  /** 活跃协作者数；宿主摘要缺失时为 null → 显示未确认 */
  activeCollaborators: number | null
  /** 宿主摘要是否已观测到（有 scope 数据）；false 表示尚未拉取或无协作者 */
  hasSummary: boolean
}

/** 最近一次运行：按开始时间排序，同刻按 id 稳定排序（与停止证据判定同口径） */
export function latestObservedRun(runs: AgentRun[] | undefined): AgentRun | null {
  if (!runs || runs.length === 0) return null
  const ordered = [...runs].sort((a, b) =>
    a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt)
  )
  return ordered[ordered.length - 1]
}

export function collaborationCardLine(
  task: Task,
  runs: AgentRun[] | undefined,
  summary: TaskCollaborationSummaryView | undefined
): CollaborationLine {
  // 主责人：摘要存在时以宿主判定为准；未拉取摘要时用同一规则在本地判定 Task 行
  const ownerFromSummary = summary ? { owner: summary.owner, unverified: summary.ownerUnverified } : null
  const owner = ownerFromSummary ?? taskCollaborationOwner(task.assignee)
  const runtimeId =
    summary?.runtimeId ??
    latestObservedRun(runs)?.runtimeId ??
    null
  return {
    owner: owner.owner,
    ownerUnverified: owner.unverified,
    runtimeId,
    activeCollaborators: summary ? summary.activeWorkerCount : null,
    hasSummary: summary !== undefined
  }
}

/** 详情里每个 Worker 的可验证事实行（产物数 / 消息数 / 状态），由组件拼展示文案 */
export interface WorkerFactLine {
  scopeId: string
  workerId: string
  scopeStatus: TaskCollaborationSummaryView['workers'][number]['scopeStatus']
  runStatus: string | null
  runtimeId: string | null
  active: boolean
  waitingReason: string | null
  artifactCount: number
  inputArtifactCount: number
  unreadMessageCount: number
  messageCount: number
}

export function workerFactLines(summary: TaskCollaborationSummaryView): WorkerFactLine[] {
  return summary.workers.map((worker) => ({
    scopeId: worker.scopeId,
    workerId: worker.workerId,
    scopeStatus: worker.scopeStatus,
    runStatus: worker.runStatus,
    runtimeId: worker.runtimeId,
    active: worker.active,
    waitingReason: worker.waitingReason,
    artifactCount: worker.artifactIds.length,
    inputArtifactCount: worker.inputArtifactIds.length,
    unreadMessageCount: worker.unreadMessageCount,
    messageCount: worker.messageCount
  }))
}
