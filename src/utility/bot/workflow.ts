import type { AgentRun, BotAction, Task } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { isExecutorSupported } from '../executor/task-executor'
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
import {
  bindUpstreamArtifact,
  dependencySatisfied,
  hasActiveDependents,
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

// 发布关卡只认发布任务（规则计划器和模型都用任务类型或渠道角色来标）。
// 计划由模型写之后，可能出现角色没有执行器、却不是发布的任务——那是人工步骤，不能送去发布审批。
function isPublishGateTask(task: Task): boolean {
  return (
    task.taskType === 'publish' ||
    task.agentRole === 'channel_tiktok' ||
    task.agentRole === 'channel_youtube'
  )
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
    const reviewTask =
      tasksNow.find((t) => t.status === 'review' && hasActiveDependents(store, projectId, t.id)) ??
      tasksNow.find((t) => t.status === 'review' && !pointedReviews.has(t.id)) ??
      null
    if (reviewTask) {
      const reviewItem = `「${reviewTask.title}」待验收`
      if (hasActiveDependents(store, projectId, reviewTask.id)) {
        try {
          store.reviewTask({
            taskId: reviewTask.id,
            decision: 'approve',
            actor: 'bot',
            feedback: 'Bot 验收：产物已核验，后续依赖任务继续推进'
          })
          ctx.failureCounts.delete(reviewTask.id)
          completedCount += 1
          continue
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          if (humanCardAllowed(humanItems.length)) {
            taskNeedsHumanCard(ctx, reviewTask, errMsg)
            humanItems.push(`「${reviewTask.title}」验收失败：${errMsg}`)
          } else {
            stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
          }
          waitingOnHuman = true
          break
        }
      }
      // Review without dependents blocks nothing: point the human at it once
      // and keep working on the remaining branches.
      if (!pointedReviews.has(reviewTask.id)) {
        if (!humanCardAllowed(humanItems.length)) {
          stoppedEarlyReason = `已有 ${MAX_NEEDS_HUMAN_PER_RUN} 项任务等待你处理，本轮暂停自动推进`
          waitingOnHuman = true
          break
        }
        pointedReviews.add(reviewTask.id)
        appendNeedsYou(store, projectId, {
          text: `任务「${reviewTask.title}」已生成产物并进入待验收，没有后续依赖任务，等你验收。`,
          actions: [openTaskAction(reviewTask.id)],
          taskId: reviewTask.id
        })
        humanItems.push(reviewItem)
        waitingOnHuman = true
      }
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
      // Handled at the top of the next iteration: the task is accepted when it
      // still has dependents, otherwise the human gets a single pointer card.
      continue
    }

    if (task.status === 'needs_you' || task.status === 'failed') {
      const reason =
        task.blockedReason ?? task.errorMessage ?? run.errorMessage ?? '执行器请求人工处理'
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

  // No supported executor work left. Among todo tasks whose role has no executor and whose
  // dependencies are satisfied, publish tasks are approval gates; the rest are manual steps.
  const readyWithoutExecutor = () =>
    sortByExecutionOrder(
      store
        .listTasks(projectId)
        .filter((t) => t.status === 'todo' && !isExecutorSupported(t.agentRole))
    ).filter(
      (t) =>
        !attemptedGates.has(t.id) &&
        dependencySatisfied(t.parentTaskId ? store.getTask(t.parentTaskId) : null)
    )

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
          m.text.includes(MANUAL_STEP_MARK)
      )
    if (!alreadyPointed) {
      appendNeedsYou(store, projectId, {
        text: `任务「${task.title}」的角色 ${task.agentRole} ${MANUAL_STEP_MARK}，需要人工完成。`,
        actions: [openTaskAction(task.id), cancelTaskAction(task.id)],
        taskId: task.id
      })
    }
    humanItems.push(`「${task.title}」需要人工完成：角色 ${task.agentRole} 没有自动执行器`)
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
      appendNeedsYou(store, projectId, {
        text: `任务「${gate.title}」已绑定产物并提交发布审批，等你批准后人工发布。`,
        actions: [
          approvePublishAction(approval.id),
          rejectPublishAction(approval.id),
          openTaskAction(gate.id)
        ],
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
    const parent = t.parentTaskId ? store.getTask(t.parentTaskId) : null
    if (parent && !dependencySatisfied(parent)) {
      waitingOnTasks.push(`「${t.title}」等待上游任务「${parent.title}」（当前 ${parent.status}）`)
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
