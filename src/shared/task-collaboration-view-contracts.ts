/**
 * TK-Money V1.5-02 — 任务协作卡片的宿主只读摘要契约（SPEC §4.4）。
 *
 * 只放可 JSON 序列化的普通对象与纯判定，不依赖 node / zod；node 与 web 两个
 * tsconfig 都编译 src/shared。事实来自既有的 worker_scopes / agent_runs /
 * collab_messages / assets 读取函数，不新增表或迁移。
 * 「未授权内容不可见」在宿主组装摘要时落实：每个 Worker 只列自己授权范围内的
 * 输入（inputManifest 快照）与本次 run 产出且归属本任务的产物；消息只含来源或
 * 目标为本任务的条目。渲染层不再自行拼接 Worker 数据。
 */
import { AGENT_ROLES, type AgentRunStatus, type RuntimeProviderId, type TaskStatus } from './contracts'
import type { WorkerMessageKind, WorkerMessageStatus, WorkerScopeStatus } from './worker-collaboration-contracts'

/** 派工默认占位与角色名不能独立证明责任人（与看板投影 isAllocatedAssignee 同口径） */
export const TASK_COLLABORATION_UNASSIGNED_LABEL = '未指派'

/**
 * 主责人判定：空值、默认占位或 Agent 角色名都不算确认的责任人。
 * unverified = 有值但不可确认（旧版 assignee 与角色同名等歧义），渲染层显示未确认。
 */
export function taskCollaborationOwner(
  assignee: string | null | undefined
): { owner: string | null; unverified: boolean } {
  const name = typeof assignee === 'string' ? assignee.trim() : ''
  if (!name) return { owner: null, unverified: false }
  if (name === TASK_COLLABORATION_UNASSIGNED_LABEL) return { owner: null, unverified: false }
  if ((AGENT_ROLES as readonly string[]).includes(name)) return { owner: null, unverified: true }
  return { owner: name, unverified: false }
}

export interface TaskCollaborationWorkerView {
  scopeId: string
  workerId: string
  scopeStatus: WorkerScopeStatus
  runId: string | null
  runStatus: AgentRunStatus | null
  /** 该 Worker 实际使用的 Runtime（来自其 run 观测；没有 run 时为 null） */
  runtimeId: RuntimeProviderId | null
  /** 有活动执行证据：scope active 且其 run 正在运行；等待人工或已结束都不计活跃 */
  active: boolean
  /** 该 Worker 转人工等待的证据（run 失败原因），没有为 null */
  waitingReason: string | null
  /** 各自负责的产物：仅该 scope 本次 run 产出且归属本任务的产物 id */
  artifactIds: string[]
  /** 授权输入清单：WorkerScope.inputManifest 固化的快照，未声明的输入不可见 */
  inputArtifactIds: string[]
  /** 与该 scope 相关且属于本任务的协作消息数 */
  messageCount: number
  unreadMessageCount: number
}

export interface TaskCollaborationMessageView {
  id: string
  kind: WorkerMessageKind
  status: WorkerMessageStatus
  sourceWorkerId: string
  targetWorkerId: string | null
  sourceTaskId: string
  targetTaskId: string | null
  question: string
  createdAt: string
}

/**
 * 任务卡片第二行与详情的宿主只读摘要。没有 Worker scope 的任务 workerCount 为 0
 * （这是观测事实，不是未确认）；缺少运行观测时 runtimeId 为 null，渲染层显示未确认。
 */
export interface TaskCollaborationSummaryView {
  taskId: string
  projectId: string
  taskStatus: TaskStatus
  /** 主责人；默认占位或角色名时为 null（unverified 标记歧义） */
  owner: string | null
  ownerUnverified: boolean
  /** 实际 Runtime：最近一次运行的 runtimeId；没有运行观测时为 null */
  runtimeId: RuntimeProviderId | null
  /** 活跃协作者数：按实际证据（active scope + 其 run 正在运行）计数 */
  activeWorkerCount: number
  workerCount: number
  workers: TaskCollaborationWorkerView[]
  /** 本任务的协作消息（只含来源或目标为本任务的条目，跨任务消息不可见） */
  messages: TaskCollaborationMessageView[]
  /** 本次宿主读取时间（ISO） */
  readAt: string
}
