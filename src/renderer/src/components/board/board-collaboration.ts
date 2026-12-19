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

/** 有运行证据：任务自身在执行，或其运行清单里有 running 的运行（含 Worker scope 的 run） */
export function hasActiveRun(runs: AgentRun[] | undefined, running: boolean | undefined): boolean {
  return running === true || (runs ?? []).some((run) => run.status === 'running')
}

/**
 * 运行证据签名：任务状态、更新时间、当前候选、是否在执行、各运行的状态。
 * 协作摘要（活跃数、等待原因、各自产物）只随这些事实变化，变了就该重新读取。
 */
export function collaborationEvidence(
  task: Pick<Task, 'status' | 'updatedAt' | 'targetArtifactId'>,
  runs: AgentRun[] | undefined,
  running: boolean | undefined
): string {
  return JSON.stringify([
    task.status,
    task.updatedAt,
    task.targetArtifactId,
    running === true,
    (runs ?? []).map((run) => [run.id, run.status])
  ])
}

/** 任务在跑时协作摘要的最短重读间隔：界面上的活跃数不会停在第一次读取的值 */
export const COLLABORATION_SUMMARY_REFRESH_MS = 10_000

/**
 * 协作摘要的读取节流（AT44：活跃数按实际证据更新）。记住每个任务上次成功读取时的运行证据：
 * - 没有缓存，或证据与上次读取时不同：读取——运行开始/结束、任务状态或候选变化后摘要跟着走；
 * - 有运行在跑：缓存超过刷新间隔就重读；
 * - 没有在跑且证据没变：不重读，空闲任务零请求。
 */
export class CollaborationSummaryTracker {
  private readonly loadedEvidence = new Map<string, string>()

  due(
    taskId: string,
    evidence: string,
    cached: TaskCollaborationSummaryView | undefined,
    active: boolean,
    now: number
  ): boolean {
    if (!cached) return true
    if (this.loadedEvidence.get(taskId) !== evidence) return true
    if (!active) return false
    const readAt = Date.parse(cached.readAt)
    return Number.isNaN(readAt) || now - readAt > COLLABORATION_SUMMARY_REFRESH_MS
  }

  markLoaded(taskId: string, evidence: string): void {
    this.loadedEvidence.set(taskId, evidence)
  }
}
