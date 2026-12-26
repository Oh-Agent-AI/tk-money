import type { AgentRun, BotAction, Task } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import { reviewCandidateReference } from '../db/task-quality'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { getManagerSettings } from '../db/manager-policy'
import { enqueueManagerEvent } from '../db/manager-events'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
import type { WorkflowStartOutcome } from '../executor/workflow-start'
import { agentRoleLabel } from '../../shared/agent-role-label'
import {
  classifyExecution,
  executionRuntimeGapReason,
  nonAutomaticReason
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
  pickWorkflowStartTask,
  sortByExecutionOrder
} from './task-selection'
import { scanUpstreamCancelledSignals } from './upstream-cancelled'

export type BotTaskRunner = (options: {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  taskId: string
  triggeredBy: string
}) => Promise<{ task: Task; run: AgentRun }>

export const MAX_NEEDS_HUMAN_PER_RUN = 3
const MAX_CONSECUTIVE_FAILURES = 2

/** 05D D2：工作流任务没有启动、保持待办时提示卡里的标记；同一张卡靠它去重。 */
const WORKFLOW_START_CARD_MARK = '工作流没有启动'

export interface WorkflowLoopContext {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  projectId: string
  runTask: BotTaskRunner
  isCancelled: () => boolean
  failureCounts: Map<string, number>
  onTaskStarted?: (taskId: string | null) => void
  /**
   * 05D D2：工作流任务的启动路径。宿主没有装配 Workflow 依赖时不传——循环只发一张说明卡，
   * 已确认的工作流任务保持待办，不会被当成普通任务执行。
   */
  startWorkflow?: (taskId: string) => WorkflowStartOutcome
  /** 05D D2：循环开始时把工作流运行的状态回写到任务，并补查认领后没登记完的启动。 */
  syncWorkflow?: () => void
}

export interface WorkflowLoopResult {
  waitingOnHuman: boolean
  completedCount: number
}

function humanCardAllowed(humanItemCount: number): boolean {
  return humanItemCount < MAX_NEEDS_HUMAN_PER_RUN
}

/** 05D D2：工作流任务的「没有启动」说明卡还有没被处理过的，就不再发第二张。 */
function startCardAlreadyPosted(store: AdeStore, projectId: string, taskId: string): boolean {
  return store
    .listBotMessages(projectId)
    .some(
      (m) =>
        m.kind === 'needs_you' &&
        m.taskId === taskId &&
        m.actedAt === null &&
        m.text.includes(WORKFLOW_START_CARD_MARK)
    )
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
export function emitManagerEvent(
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
  // 05D D2：这一轮里已经试过启动的工作流任务
  const attemptedStarts = new Set<string>()
  const pointedReviews = new Set<string>()
  let completedCount = 0
  let stoppedEarlyReason: string | undefined
  let waitingOnHuman = false

  // 蜂群调度 V0.2：上游取消后下游留在待办（宿主不再级联取消），只把信号交给管家；管家关闭时才直接发卡
  if (scanUpstreamCancelledSignals(store, projectId).waitingOnHuman) waitingOnHuman = true
  // 05D D2：先把工作流运行的状态回写到任务（重启后漏掉的停靠在这里补上），再开始这一轮的推进
  ctx.syncWorkflow?.()

  while (true) {
    if (ctx.isCancelled()) {
      return { waitingOnHuman: true, completedCount }
    }

    // 05D D2：先启动就绪的工作流任务。登记之后立即返回、让出调度槽，这一轮继续推进别的任务；
    // 同一张卡一轮只试一次，启动被拒不会在这里打转。
    const workflowTask = pickWorkflowStartTask(store, projectId, attemptedStarts)
    if (workflowTask) {
      attemptedStarts.add(workflowTask.id)
      const outcome = ctx.startWorkflow?.(workflowTask.id)
      if (outcome?.kind === 'workflow_accepted') {
        if (!outcome.deduplicated) {
          appendBotMessage(store, {
            projectId,
            kind: 'progress',
            text: `「${workflowTask.title}」的工作流已启动，在后台推进；它不占用调度，其他任务照常进行。`,
            taskId: workflowTask.id,
            runId: outcome.runId
          })
        }
        continue
      }
      const reason = outcome?.kind === 'rejected' ? outcome.reason : '宿主没有装配 Workflow 执行依赖'
      const resolution = outcome?.kind === 'rejected' ? outcome.resolution : '由宿主装配后重新执行'
      const after = store.getTask(workflowTask.id) ?? workflowTask
      // 人工提示卡有额度；额度用完只是不再发卡，不挡调度（复审修正 D2-02）：启动不了的工作流卡
      // 在看板上等着就行，循环接着找能执行的任务。同一张卡这一轮只试一次（attemptedStarts），不会打转。
      const cardAllowed = humanCardAllowed(humanItems.length)
      // 启动路径已经把任务停在「需要你处理」并写明原因：这里补一张卡，等人工处理
      if (after.status === 'needs_you' || after.status === 'failed') {
        if (cardAllowed) {
          ctx.failureCounts.set(after.id, (ctx.failureCounts.get(after.id) ?? 0) + 1)
          taskNeedsHumanCard(ctx, after, reason)
          humanItems.push(`「${after.title}」工作流启动没有完成：${reason}`)
        }
        waitingOnHuman = true
        continue
      }
      // 任务保持待办（开关未开、核对未通过、暂时不能启动）：同一张说明卡只发一次；
      // 已经提示过的不再占额度，这一轮的额度留给还没提示过的卡
      if (cardAllowed && !startCardAlreadyPosted(store, projectId, workflowTask.id)) {
        appendNeedsYou(store, projectId, {
          text: `任务「${workflowTask.title}」${WORKFLOW_START_CARD_MARK}：${reason}${resolution ? `。${resolution}` : ''}`,
          actions: [openTaskAction(workflowTask.id), cancelTaskAction(workflowTask.id)],
          taskId: workflowTask.id
        })
        humanItems.push(`「${workflowTask.title}」${WORKFLOW_START_CARD_MARK}：${reason}`)
      }
      waitingOnHuman = true
      continue
    }

    const tasksNow = store.listTasks(projectId)
    // 05D D3：工作流任务的「待验收」卡由运行状态回写发（运行停靠后立即发，不依赖循环这一轮跑到哪），
    // 这里不再对它发第二张；普通任务的待验收指引照旧。
    const reviewTask =
      tasksNow.find(
        (t) => t.status === 'review' && !pointedReviews.has(t.id) && !declaresWorkflowExecution(store, t)
      ) ?? null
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
        { title: reviewTask.title, status: reviewTask.status, candidateRef: reviewCandidateReference(store, reviewTask.id) }
      )
      const blocksDownstream = hasActiveDependents(store, projectId, reviewTask.id)
      appendNeedsYou(store, projectId, {
        text: blocksDownstream
          ? `任务「${reviewTask.title}」已生成产物并进入待验收。下游任务会等到你验收通过后才继续，不会提前启动。`
          : `任务「${reviewTask.title}」已生成产物并进入待验收，没有后续依赖任务，等你验收。`,
        actions: [openTaskAction(reviewTask.id, '去验收')],
        taskId: reviewTask.id
      })
      humanItems.push(reviewItem)
      waitingOnHuman = true
    }

    const ready = pickReadyTask(store, projectId)
    if (!ready) {
      // Keep looping while review tasks still need their pointer card.
      // 05D D3：工作流任务的待验收卡由运行状态回发，不算「没指引过」的待验收——
      // 否则它会一直留在这里让循环空转。
      const hasUnpointedReviews = store
        .listTasks(projectId)
        .some(
          (t) =>
            t.status === 'review' && !pointedReviews.has(t.id) && !declaresWorkflowExecution(store, t)
        )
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

  // 声明了工作流执行的任务在上面由启动路径处理（05D D2），不在这里按「角色没有执行器」再发一张卡。
  for (const task of readyWithoutExecutor().filter(
    (t) => !isPublishGateTask(t) && !declaresWorkflowExecution(store, t)
  )) {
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
    const reason = nonAutomaticReason(task)
    if (!alreadyPointed) {
      appendNeedsYou(store, projectId, {
        text: `任务「${task.title}」${reason}`,
        actions: [openTaskAction(task.id, '去处理'), cancelTaskAction(task.id)],
        taskId: task.id
      })
    }
    humanItems.push(`「${task.title}」需要人工完成：角色 ${agentRoleLabel(task.agentRole)} 没有自动执行器`)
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
    const dependencies = store.listTaskDependencies(t.id)
    if (dependencies.length > 0 && !dependencySatisfied(store, t)) {
      for (const dependency of dependencies) {
        const parent = store.getTask(dependency.upstreamTaskId)
        waitingOnTasks.push(
          parent
            ? `「${t.title}」等待上游任务「${parent.title}」（当前 ${parent.status}）`
            : `「${t.title}」的上游任务 ${dependency.upstreamTaskId} 不存在，已阻塞`
        )
      }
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
