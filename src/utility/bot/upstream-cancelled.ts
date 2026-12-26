import type { Task } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import { getManagerSettings } from '../db/manager-policy'
import { enqueueManagerEvent, type ManagerEventRecord } from '../db/manager-events'
import { resolveTaskDependencies } from './dependency-gate'
import { managerTaskStateVersion } from './manager-versions'
import { appendNeedsYou, cancelTaskAction, openTaskAction } from './messages'

/**
 * 蜂群调度 V0.2 包 A：上游被取消后的信号。
 *
 * 宿主不再按树形传播替管家做决定：上游取消后下游一律留在待办，由依赖闸挡住、看板显示「上游已取消」。
 * 宿主只负责如实告诉管家（task_blocked 事件），由管家改依赖、补任务或明确取消；
 * 只有管家关闭、管家主动升级（既有 resolve_blocker / request_approval）、超出授权或预算，
 * 或事件处理完之后下游仍被同一个已取消的上游挡着时，才给 CEO 发卡。
 */

/** 卡片标记字符串：同一任务没有未处理且带这个标记的卡，才发新卡（与既有说明卡的去重口径一致）。 */
export const UPSTREAM_CANCELLED_CARD_MARK = '上游已取消'

export interface UpstreamCancelledBlock {
  task: Task
  /** 这个下游任务眼里已取消的上游，按依赖声明顺序。 */
  upstreams: Task[]
}

export interface UpstreamCancelledScanResult {
  /**
   * 有任务在等 CEO 处理「上游已取消」（本轮发了扫描卡，或已有未处理的同类卡）。
   * 循环据此把这一轮记为等待人工；管家开启、只记了事件的那一轮不因此为真。
   */
  waitingOnHuman: boolean
}

/** 事件 id：同一个上游同一次取消只记一条（再跑一轮循环不会重复记）。 */
export function upstreamCancelledEventId(
  downstreamTaskId: string,
  upstreamTaskId: string,
  upstreamUpdatedAt: string
): string {
  return `task_blocked:${downstreamTaskId}:${upstreamTaskId}:${upstreamUpdatedAt}`
}

/** 待办、且依赖里有已取消上游的任务（待办以外的不算——已转 needs_you / 已取消 / 已完成的都不再挡）。 */
export function listUpstreamCancelledBlocks(store: AdeStore, projectId: string): UpstreamCancelledBlock[] {
  const tasks = store.listTasks(projectId)
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const blocks: UpstreamCancelledBlock[] = []
  for (const task of tasks) {
    if (task.status !== 'todo') continue
    const upstreams: Task[] = []
    for (const dependency of resolveTaskDependencies(store, task)) {
      const upstream = byId.get(dependency.upstreamTaskId)
      if (upstream && upstream.status === 'cancelled') upstreams.push(upstream)
    }
    if (upstreams.length > 0) blocks.push({ task, upstreams })
  }
  return blocks
}

function upstreamTitlesText(upstreams: readonly Task[]): string {
  return upstreams.map((upstream) => `「${upstream.title}」`).join('')
}

function upstreamCancelledCardText(task: Task, upstreams: readonly Task[], afterManager: boolean): string {
  const tail = afterManager
    ? '已取消，管家处理后仍未解决，本任务不会自动取消'
    : '已取消，本任务不会自动取消'
  // 抬头带标记字符串（与「工作流没有启动」那张卡同一做法）：同一任务没有未处理且带标记的卡才发新卡
  return `【${UPSTREAM_CANCELLED_CARD_MARK}】任务「${task.title}」在等：上游${upstreamTitlesText(upstreams)}${tail}。请修改计划补充或替换依赖，或明确取消它。`
}

function hasOpenUpstreamCancelledCard(store: AdeStore, projectId: string, taskId: string): boolean {
  return store
    .listBotMessages(projectId)
    .some(
      (message) =>
        message.kind === 'needs_you' &&
        message.taskId === taskId &&
        message.actedAt === null &&
        message.text.includes(UPSTREAM_CANCELLED_CARD_MARK)
    )
}

function postUpstreamCancelledCard(
  store: AdeStore,
  projectId: string,
  task: Task,
  upstreams: readonly Task[],
  afterManager: boolean
): boolean {
  if (hasOpenUpstreamCancelledCard(store, projectId, task.id)) return false
  appendNeedsYou(store, projectId, {
    text: upstreamCancelledCardText(task, upstreams, afterManager),
    actions: [openTaskAction(task.id), cancelTaskAction(task.id)],
    taskId: task.id
  })
  return true
}

function emitUpstreamCancelledEvent(store: AdeStore, projectId: string, task: Task, upstream: Task): void {
  const event: ManagerEvent = {
    eventId: upstreamCancelledEventId(task.id, upstream.id, upstream.updatedAt),
    type: 'task_blocked',
    ref: task.id,
    occurredAt: new Date().toISOString(),
    stateVersion: managerTaskStateVersion(task)
  }
  try {
    enqueueManagerEvent(store, projectId, event, {
      upstreamTaskId: upstream.id,
      upstreamTitle: upstream.title,
      reason: 'upstream_cancelled'
    })
  } catch {
    // 事件投递是管理增强，不允许让主执行循环失败。
  }
}

/**
 * 循环开头（syncWorkflow 之后）扫一遍：
 * - 管家开启：每个（下游，已取消上游）对记一条 task_blocked 事件，不直接发卡（交给管家处理）；
 * - 管家关闭：没有管家可以自行恢复，直接发卡（同一任务至多一张未处理的卡）。
 */
export function scanUpstreamCancelledSignals(store: AdeStore, projectId: string): UpstreamCancelledScanResult {
  const blocks = listUpstreamCancelledBlocks(store, projectId)
  if (blocks.length === 0) return { waitingOnHuman: false }
  let managerEnabled = false
  try {
    managerEnabled = getManagerSettings(store, projectId).enabled
  } catch {
    managerEnabled = false
  }
  let waitingOnHuman = false
  for (const block of blocks) {
    if (managerEnabled) {
      for (const upstream of block.upstreams) {
        emitUpstreamCancelledEvent(store, projectId, block.task, upstream)
      }
    } else if (postUpstreamCancelledCard(store, projectId, block.task, block.upstreams, false)) {
      waitingOnHuman = true
    } else if (hasOpenUpstreamCancelledCard(store, projectId, block.task.id)) {
      // 之前发过、还没处理的同类卡：任务仍在这一轮里等 CEO 处理
      waitingOnHuman = true
    }
  }
  return { waitingOnHuman }
}

/**
 * 管家的事件回合处理完 task_blocked 之后复核（兜底升级）：下游仍是待办、依赖里仍有那个已取消的上游、
 * 且没有未处理的同类卡才发卡。管家已经把依赖改掉、补了替代任务、取消了下游或升级给 CEO（任务转 needs_you）的，
 * 这里都不再发卡。
 */
export function reviewUpstreamCancelledAfterEvents(
  store: AdeStore,
  projectId: string,
  events: readonly Pick<ManagerEventRecord, 'type' | 'ref' | 'payloadJson'>[]
): number {
  let posted = 0
  for (const event of events) {
    if (event.type !== 'task_blocked') continue
    const task = store.getTask(event.ref)
    if (!task || task.projectId !== projectId || task.status !== 'todo') continue
    let upstreamTaskId: string | null = null
    try {
      const parsed: unknown = JSON.parse(event.payloadJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>).upstreamTaskId
        if (typeof value === 'string' && value) upstreamTaskId = value
      }
    } catch {
      upstreamTaskId = null
    }
    const upstreams: Task[] = []
    for (const dependency of resolveTaskDependencies(store, task)) {
      const upstream = store.getTask(dependency.upstreamTaskId)
      if (!upstream || upstream.status !== 'cancelled') continue
      if (upstreamTaskId === null || upstream.id === upstreamTaskId) upstreams.push(upstream)
    }
    if (upstreams.length === 0) continue
    if (postUpstreamCancelledCard(store, projectId, task, upstreams, true)) posted += 1
  }
  return posted
}
