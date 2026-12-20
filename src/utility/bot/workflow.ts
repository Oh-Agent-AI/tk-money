import type { AgentRun, BotAction, Task } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { getManagerSettings } from '../db/manager-policy'
import { enqueueManagerEvent } from '../db/manager-events'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import {
  classifyExecution,
  executionRuntimeGapReason,
  nonAutomaticReason,
  WORKFLOW_START_PENDING_MARK
} from '../../shared/execution'
import {
  appendBotMessage,
  appendNeedsYou,
  approvePublishAction,
  cancelTaskAction,
  openTaskAction,
  rejectPublishAction,
  rerunTaskAction
} from './messages'
import { buildWorkflowReport } from './report'
import { managerTaskStateVersion } from './manager-versions'
import {
  bindUpstreamArtifact,
  dependencySatisfied,
  hasActiveDependents,
  automaticRunAllowed,
  pickReadyTask,
  skipCancelledBranches,
  sortByExecutionOrder
} from './task-selection'

export type BotTaskRunner = (options: {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  taskId: string
  triggeredBy: string
}) => Promise<{ task: Task; run: AgentRun }>

export const MAX_NEEDS_HUMAN_PER_RUN = 3
const MAX_CONSECUTIVE_FAILURES = 2

export interface WorkflowLoopContext {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  projectId: string
  runTask: BotTaskRunner
  isCancelled: () => boolean
  failureCounts: Map<string, number>
  onTaskStarted?: (taskId: string | null) => void
}

export interface WorkflowLoopResult {
  waitingOnHuman: boolean
  completedCount: number
}

function humanCardAllowed(humanItemCount: number): boolean {
  return humanItemCount < MAX_NEEDS_HUMAN_PER_RUN
}

function postNeedsYouCard(
  ctx: WorkflowLoopContext,
  input: { text: string; actions: BotAction[]; taskId: string; runId?: string }
): void {
  appendNeedsYou(ctx.store, ctx.projectId, {
    text: input.text,
    actions: input.actions,
    taskId: input.taskId,
    runId: input.runId ?? null
  })
}

function taskNeedsHumanCard(
  ctx: WorkflowLoopContext,
  task: Task,
  reason: string,
  runId?: string
): void {
  postNeedsYouCard(ctx, {
    text: `任务「${task.title}」需要你处理：${reason}`,
    actions: [rerunTaskAction(task.id), cancelTaskAction(task.id), openTaskAction(task.id)],
    taskId: task.id,
    runId
  })
}

const MANUAL_STEP_MARK = '尚未接入自动执行器'

/** 管理事件采集失败不能影响确定性执行循环。 */
function emitManagerEvent(
  store: AdeStore,
  projectId: string,
  event: ManagerEvent,
  payload?: Record<string, unknown>
): void {
  if (!getManagerSettings(store, projectId).enabled) return
  try {
    enqueueManagerEvent(store, projectId, event, payload)
  } catch {
    // 事件投递是管理增强，不允许让主执行循环失败。
  }
}

// 发布关卡只认发布任务。
// 计划由模型写之后，可能出现角色没有执行器、却不是发布的任务——那是人工步骤，不能送去发布审批。
function isPublishGateTask(task: Task): boolean {
  return task.taskType === 'publish'
}

export async function runWorkflowLoop(ctx: WorkflowLoopContext): Promise<WorkflowLoopResult> {
  const { store, projectId } = ctx
  const humanItems: string[] = []
  const waitingOnTasks: string[] = []
  const attemptedGates = new Set<string>()
  const pointedReviews = new Set<string>()
  let completedCount = 0
  let stoppedEarlyReason: string | undefined
  let waitingOnHuman = false

  skipCancelledBranches(store, projectId)

  while (true) {
    if (ctx.isCancelled()) {
      return { waitingOnHuman: true, completedCount }
    }

    const tasksNow = store.listTasks(projectId)
    const reviewTask = tasksNow.find((t) => t.status === 'review' && !pointedReviews.has(t.id)) ?? null
    if (reviewTask) {
      const reviewItem = `「${reviewTask.title}」待验收`
      // Review is a candidate, not an accepted delivery. Downstream stays blocked
      // until a person accepts this task; having dependents does not auto-approve it.
      if (!humanCardAllowed(humanItems.length)) {
        stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
        waitingOnHuman = true
        break
      }
      pointedReviews.add(reviewTask.id)
      emitManagerEvent(
        store,
        projectId,
        {
          eventId: `task_review_ready:${reviewTask.id}:${reviewTask.updatedAt}`,
          type: 'task_review_ready',
          ref: reviewTask.id,
          occurredAt: new Date().toISOString(),
          stateVersion: managerTaskStateVersion(reviewTask)
        },
        { title: reviewTask.title, status: reviewTask.status }
      )
      const blocksDownstream = hasActiveDependents(store, projectId, reviewTask.id)
      appendNeedsYou(store, projectId, {
        text: blocksDownstream
          ? `任务「${reviewTask.title}」已生成产物并进入待验收。下游任务会等到你验收通过后才继续，不会提前启动。`
          : `任务「${reviewTask.title}」已生成产物并进入待验收，没有后续依赖任务，等你验收。`,
        actions: [openTaskAction(reviewTask.id)],
        taskId: reviewTask.id
      })
      humanItems.push(reviewItem)
      waitingOnHuman = true
    }

    const ready = pickReadyTask(store, projectId)
    if (!ready) {
      // Keep looping while review tasks still need their pointer card.
      const hasUnpointedReviews = store
        .listTasks(projectId)
        .some((t) => t.status === 'review' && !pointedReviews.has(t.id))
      if (!hasUnpointedReviews) break
      continue
    }

    let task: Task
    let run: AgentRun
    try {
      ctx.onTaskStarted?.(ready.id)
      const result = await ctx.runTask({
        store: ctx.store,
        guardrails: ctx.guardrails,
        dataDir: ctx.dataDir,
        taskId: ready.id,
        triggeredBy: 'bot'
      })
      task = result.task
      run = result.run
    } catch (err) {
      ctx.onTaskStarted?.(null)
      const errMsg = err instanceof Error ? err.message : String(err)
      emitManagerEvent(
        store,
        projectId,
        {
          eventId: `task_failed:${ready.id}:exception:${ready.updatedAt}`,
          type: 'task_failed',
          ref: ready.id,
          occurredAt: new Date().toISOString(),
          stateVersion: managerTaskStateVersion(ready)
        },
        { title: ready.title, status: ready.status, reason: errMsg }
      )
      if (humanCardAllowed(humanItems.length)) {
        ctx.failureCounts.set(ready.id, (ctx.failureCounts.get(ready.id) ?? 0) + 1)
        taskNeedsHumanCard(ctx, ready, errMsg)
        humanItems.push(`「${ready.title}」执行异常：${errMsg}`)
      } else {
        stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
      }
      waitingOnHuman = true
      break
    }

    if (run.status === 'cancelled') {
      ctx.onTaskStarted?.(null)
      return { waitingOnHuman: true, completedCount }
    }
    ctx.onTaskStarted?.(null)

    if (task.status === 'done') {
      completedCount += 1
      ctx.failureCounts.delete(task.id)
      appendBotMessage(store, {
        projectId,
        kind: 'progress',
        text: `「${task.title}」已完成${task.outputSummary ? `：${task.outputSummary}` : ''}`,
        taskId: task.id,
        runId: run.id
      })
      continue
    }

    if (task.status === 'review') {
      // The next iteration points a person at it. It is not auto-accepted.
      continue
    }

    if (task.status === 'needs_you' || task.status === 'failed') {
      const reason =
        task.blockedReason ?? task.errorMessage ?? run.errorMessage ?? '执行器请求人工处理'
      emitManagerEvent(
        store,
        projectId,
        {
          eventId: `task_failed:${task.id}:${run.id}`,
          type: 'task_failed',
          ref: task.id,
          occurredAt: new Date().toISOString(),
          stateVersion: managerTaskStateVersion(task)
        },
        { title: task.title, status: task.status, reason, runId: run.id }
      )
      if (humanCardAllowed(humanItems.length)) {
        const failures = (ctx.failureCounts.get(task.id) ?? 0) + 1
        ctx.failureCounts.set(task.id, failures)
        taskNeedsHumanCard(ctx, task, reason, run.id)
        humanItems.push(`「${task.title}」${task.status === 'failed' ? '执行失败' : '需要处理'}：${reason}`)
        waitingOnHuman = true
        if (task.status === 'failed' && failures >= MAX_CONSECUTIVE_FAILURES) {
          stoppedEarlyReason = `任务「${task.title}」连续失败 ${failures} 次，已停止自动推进`
          break
        }
        break
      }
      stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
      waitingOnHuman = true
      break
    }

    // Unexpected outcome (e.g. reverted to running) — stop instead of spinning.
    waitingOnHuman = true
    break
  }

  if (ctx.isCancelled()) {
    return { waitingOnHuman: true, completedCount }
  }

  // No automatic executor work left. Explicit contracts that name a missing
  // capability are blocked here. They are not handed to video replication.
  const readyWithoutExecutor = () =>
    sortByExecutionOrder(
      store
        .listTasks(projectId)
        .filter((t) => t.status === 'todo' && !automaticRunAllowed(store, t))
    ).filter(
      (t) =>
        !attemptedGates.has(t.id) &&
        dependencySatisfied(store, t)
    )

  for (const task of readyWithoutExecutor()) {
    const runtimeId = store.getRuntimeBinding(task.agentRole, task.projectId).runtimeId
    const runtimeGap = executionRuntimeGapReason(
      task,
      runtimeId,
      hostRuntimeAdapterCapabilityOptions(store, runtimeId)
    )
    if (classifyExecution(task).kind !== 'blocked' && !runtimeGap) continue
    if (!humanCardAllowed(humanItems.length)) {
      stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
      waitingOnHuman = true
      break
    }
    attemptedGates.add(task.id)
    const reason = runtimeGap ?? nonAutomaticReason(task)
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'bot',
      reason,
      summary: reason
    })
    emitManagerEvent(
      store,
      projectId,
      {
        eventId: `task_failed:${blockedTask.id}:${blockedTask.updatedAt}`,
        type: 'task_failed',
        ref: blockedTask.id,
        occurredAt: new Date().toISOString(),
        stateVersion: managerTaskStateVersion(blockedTask)
      },
      { title: blockedTask.title, status: blockedTask.status, reason }
    )
    appendNeedsYou(store, projectId, {
      text: `任务「${task.title}」${reason}`,
      actions: [openTaskAction(task.id), cancelTaskAction(task.id)],
      taskId: task.id
    })
    humanItems.push(`「${task.title}」没有匹配的执行能力：${reason}`)
    waitingOnHuman = true
  }

  for (const task of readyWithoutExecutor().filter((t) => !isPublishGateTask(t))) {
    if (!humanCardAllowed(humanItems.length)) {
      stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
      waitingOnHuman = true
      break
    }
    attemptedGates.add(task.id)
    // 人工步骤完成前任务一直是 todo：同一张提示卡只发一次，不随每轮推进重复刷屏。
    const alreadyPointed = store
      .listBotMessages(projectId)
      .some(
        (m) =>
          m.kind === 'needs_you' &&
          m.taskId === task.id &&
          m.actedAt === null &&
          // 工作流任务（05D）在启动路径接入前同样是待办：同一张提示卡也只发一次
          (m.text.includes(MANUAL_STEP_MARK) || m.text.includes(WORKFLOW_START_PENDING_MARK))
      )
    const reason = nonAutomaticReason(task)
    if (!alreadyPointed) {
      appendNeedsYou(store, projectId, {
        text: `任务「${task.title}」${reason}`,
        actions: [openTaskAction(task.id), cancelTaskAction(task.id)],
        taskId: task.id
      })
    }
    humanItems.push(
      reason.includes(WORKFLOW_START_PENDING_MARK)
        ? `「${task.title}」等待工作流启动接入，保持待办`
        : `「${task.title}」需要人工完成：角色 ${task.agentRole} 没有自动执行器`
    )
    waitingOnHuman = true
  }

  while (true) {
    const gate = readyWithoutExecutor().find((t) => isPublishGateTask(t))

    if (!gate || !humanCardAllowed(humanItems.length)) {
      if (gate) {
        stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
        waitingOnHuman = true
      }
      break
    }

    attemptedGates.add(gate.id)
    try {
      bindUpstreamArtifact(store, gate)
      const approval = store.requestPublishApproval(gate.id, 'bot')
      const isPackage = approval.artifactId != null &&
        store.getAsset(approval.artifactId)?.kind === 'content_package'
      appendNeedsYou(store, projectId, {
        text: isPackage
          ? `任务「${gate.title}」已提交发布审批，请在任务详情核对正文、链接和内容版本。`
          : `任务「${gate.title}」已绑定产物并提交发布审批，等你批准后人工发布。`,
        actions: isPackage
          ? [openTaskAction(gate.id)]
          : [approvePublishAction(approval.id), rejectPublishAction(approval.id), openTaskAction(gate.id)],
        taskId: gate.id
      })
      humanItems.push(`「${gate.title}」待发布审批`)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      appendNeedsYou(store, projectId, {
        text: `任务「${gate.title}」无法发起发布审批：${errMsg}`,
        actions: [cancelTaskAction(gate.id), openTaskAction(gate.id)],
        taskId: gate.id
      })
      humanItems.push(`「${gate.title}」无法发起发布审批：${errMsg}`)
    }
    waitingOnHuman = true
  }

  for (const t of store.listTasks(projectId)) {
    if (t.status !== 'todo') continue
    if (t.parentTaskId && !dependencySatisfied(store, t)) {
      const parent = store.getTask(t.parentTaskId)
      waitingOnTasks.push(
        parent
          ? `「${t.title}」等待上游任务「${parent.title}」（当前 ${parent.status}）`
          : `「${t.title}」的上游任务不存在，已阻塞`
      )
    }
  }

  buildWorkflowReport(store, projectId, {
    completedCount,
    humanItems,
    waitingOnTasks,
    stoppedEarlyReason
  })

  return { waitingOnHuman, completedCount }
}
