import type { TaskQualitySummaryView, TaskStatus } from './contracts'

/**
 * D5-D 动态任务看板、任务上下文与计划变更历史的只读契约。
 * 共享字段（依赖、输入版本、质检、后续评论/交接）全部由宿主投影；
 * 渲染层不自行拼装或改写任务状态，也不把消息序号当全局游标。
 */

export type TaskBoardReasonKind =
  | 'ready'
  | 'stop_unverified'
  | 'input_denied'
  | 'input_changed'
  | 'input_missing'
  | 'needs_human'
  | 'failed'
  | 'upstream_failed'
  | 'waiting_upstream'
  | 'waiting_candidate'
  | 'quality_required'
  | 'project_paused'

export interface TaskBoardReason {
  readonly kind: TaskBoardReasonKind
  readonly label: string
  readonly detail: string | null
}

export interface TaskBoardDependencyView {
  readonly taskId: string
  readonly title: string
  readonly status: TaskStatus | null
  readonly satisfied: boolean
  readonly reason: string | null
}

export interface TaskBoardInputVersionView {
  readonly artifactId: string
  readonly versionNo: number | null
}

export interface TaskBoardInputActualView {
  readonly artifactId: string
  readonly versionNo: number
  readonly snapshotId: string
  readonly recordedAt: string
}

export type TaskBoardInputPortState =
  | 'ready'
  | 'waiting'
  | 'changed'
  | 'denied'
  | 'missing'

export interface TaskBoardInputPortView {
  readonly port: string
  readonly upstreamTaskId: string
  readonly upstreamTitle: string | null
  readonly outputKey: string
  readonly planned: TaskBoardInputVersionView | null
  readonly actual: TaskBoardInputActualView | null
  readonly current: TaskBoardInputVersionView | null
  readonly state: TaskBoardInputPortState
  readonly reason: string | null
}

export interface TaskBoardSummaryView {
  readonly taskId: string
  readonly projectId: string
  readonly status: TaskStatus
  readonly ready: boolean
  /** 按唯一上游 Task 计数；同一上游多个端口只计一次，无依赖时 total 为 0。 */
  readonly dependency: {
    readonly satisfied: number
    readonly total: number
    readonly upstreams: readonly TaskBoardDependencyView[]
  }
  readonly inputPorts: readonly TaskBoardInputPortView[]
  readonly quality: TaskQualitySummaryView | null
  readonly primaryReason: TaskBoardReason
  readonly discussionCount: number
  readonly handoffAvailable: boolean
  /** V1.5 工作简报：本任务已落库的简报条数（迁移前的旧回合没有简报，不计入） */
  readonly briefCount: number
  /** 最新一条简报的问题或「需要决定」不为空 → 卡片提示「有未解决问题」 */
  readonly hasOpenIssues: boolean
  readonly checkedAt: string
}

export type TaskWorkActionKind =
  | 'reconcile_stop'
  | 'reauthorize_input'
  | 'open_upstream'
  | 'open_candidate'
  | 'open_review_report'
  | 'resume_project'

export interface TaskWorkActionView {
  readonly kind: TaskWorkActionKind
  readonly label: string
  readonly targetKind: 'task' | 'artifact' | 'project' | 'none'
  readonly targetId: string | null
}

export interface TaskWorkContextView extends TaskBoardSummaryView {
  readonly title: string
  readonly assignee: string
  readonly downstream: ReadonlyArray<{
    readonly taskId: string
    readonly title: string
    readonly status: TaskStatus
  }>
  readonly availableActions: readonly TaskWorkActionView[]
}

/** 计划补丁审计中的最小任务快照（用于前后差异与历史投影）。 */
export interface PlanTaskSnapshotView {
  readonly taskId: string
  readonly key: string | null
  readonly title: string
  readonly status: TaskStatus
  readonly priority: string
  readonly dependsOnTaskIds: readonly string[]
  readonly inputPorts: readonly string[]
  readonly requiredCheckTaskIds: readonly string[]
  readonly estimatedCostUsd: number
}

export interface PlanChangeDiffView {
  readonly type: string
  readonly taskKey: string | null
  readonly taskId: string | null
  readonly summary: string
}

export interface PlanPatchHistoryEntryView {
  readonly id: string
  readonly planId: string | null
  readonly previousVersion: number | null
  readonly version: number | null
  readonly reason: string | null
  readonly appliedAt: string
  readonly actor: string
  readonly changes: readonly PlanChangeDiffView[]
  readonly before: readonly PlanTaskSnapshotView[]
  readonly after: readonly PlanTaskSnapshotView[]
  /** 旧记录缺少结构化差异时为 false，界面显示「历史未记录」且不从当前图反推。 */
  readonly structuredDiff: boolean
  readonly note: string | null
}
