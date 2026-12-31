import { resolveTaskRuntime, TaskRuntimeUnavailable } from '../members/task-runtime'
import {
  classifyEngineFailure,
  readAttachedEngineFailure,
  toEngineFailureSummary,
  type EngineFailureSummary
} from '../../shared/engine-failure'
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
import { isTaskExecutionPaused } from '../db/member-execution-pause-query'
import { isTaskAllowedByExecutionAuthorization } from '../db/task-execution-authorizations'
import {
  bindUpstreamArtifact,
  dependencySatisfied,
  evaluateDependency,
  hasActiveDependents,
  hasOpenHumanItems,
  automaticRunAllowed,
  pickWorkflowStartTask,
  sortByExecutionOrder
} from './task-selection'
import { scanUpstreamCancelledSignals } from './upstream-cancelled'
import { isBudgetClassGuardrailBlock } from '../guardrails/guardrail-engine'
import {
  isConsecutiveFailureTrip,
  isRuntimeUnavailableFailure,
  latestBudgetClassGuardrailBlock
} from './dispatch-stop'

export type BotTaskRunner = (options: {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  taskId: string
  triggeredBy: string
}) => Promise<{ task: Task; run: AgentRun }>

export const MAX_NEEDS_HUMAN_PER_RUN = 3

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
  /** 蜂群调度 V0.2（包 B §5.4）：窗口里有任务开始/结束（与 onTaskFinished 成对）。 */
  onTaskStarted?: (taskId: string) => void
  onTaskFinished?: (taskId: string) => void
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

// ==================== 蜂群调度 V0.2（包 B §5.1）：有界并发的滑动窗口 ====================

/** 同一账号轨道上的任务不同时执行（互斥键，§5.5）；没有账号轨道的任务没有键。 */
function taskMutexKey(task: Task): string | null {
  return task.accountTrackId ? `account:${task.accountTrackId}` : null
}

/**
 * 窗口里挑下一个就绪任务：与 pickReadyTask 同一个候选口径（待办、可自动执行、没被暂停、依赖满足、
 * 按执行顺序），另排除：在跑的、本轮已试过仍待办的、与在跑任务同互斥键的。
 */
function pickNextReadyTask(
  store: AdeStore,
  projectId: string,
  excluded: ReadonlySet<string>,
  runningMutexKeys: ReadonlySet<string>
): Task | null {
  const candidates = sortByExecutionOrder(
    store.listTasks(projectId).filter((task) => {
      if (task.status !== 'todo') return false
      if (excluded.has(task.id)) return false
      if (!automaticRunAllowed(store, task)) return false
      if (isTaskExecutionPaused(store, task)) return false
      if (!isTaskAllowedByExecutionAuthorization(store, task)) return false
      const key = taskMutexKey(task)
      return key === null || !runningMutexKeys.has(key)
    })
  )
  for (const task of candidates) {
    if (dependencySatisfied(store, task)) return task
  }
  return null
}

/** 一个任务的执行结果：执行承诺永不以异常结束，等待与处理都只认这两种结果。 */
interface RuntimeFaultInfo {
  runtimeId: string
  source: string
  kind: EngineFailureSummary['kind']
  failure: EngineFailureSummary
}

type TaskOutcome =
  | { kind: 'returned'; task: Task; run: AgentRun }
  | { kind: 'threw'; message: string; failure: EngineFailureSummary; fault?: RuntimeFaultInfo }

function thrownOutcome(error: unknown): TaskOutcome {
  const attached = readAttachedEngineFailure(error)
  const failure = attached ?? classifyEngineFailure({ error, source: 'workflow_task' })
  const runtimeId = error instanceof TaskRuntimeUnavailable ? error.runtimeId : failure.runtime
  const summary = toEngineFailureSummary({ ...failure, runtime: runtimeId })
  // 既有通道语义保留：只有明确的 Runtime 故障才进 fault（走局部隔离），不扩大项目级停派豁免范围
  const fault: RuntimeFaultInfo | undefined =
    error instanceof TaskRuntimeUnavailable
      ? { runtimeId: error.runtimeId, source: error.source, kind: summary.kind, failure: summary }
      : attached && attached.kind === 'engine_unavailable' && runtimeId
        ? { runtimeId, source: failure.source, kind: summary.kind, failure: summary }
        : undefined
  return { kind: 'threw', message: errorMessageOf(error), failure: summary, ...(fault ? { fault } : {}) }
}

interface RunningTask {
  taskId: string
  /** 启动时的任务快照（异常收场时任务可能仍是待办，事件 id / 卡文案用它）。 */
  task: Task
  outcome: Promise<TaskOutcome>
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

  // 蜂群调度 V0.2（包 B §5.1）：有上限的滑动窗口。并发上限在循环开始时读一次，中途改设置下一轮才生效。
  const maxConcurrent = Math.max(1, getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns ?? 1)
  const running = new Map<string, RunningTask>()
  // 本轮执行异常收场、任务仍是待办的：本轮不再挑它（不然会挑到同一个任务打转）
  const isolatedRuntimes = new Set<string>()
  const attemptedFailures = new Set<string>()
  // 项目级原因停止派发新任务（在跑的跑完再收尾）；null 表示可以继续派发
  let stopDispatchReason: string | null = null
  // 连败熔断：自上次成功以来失败过的不同任务；任何任务完成就清零
  const failedTaskIds = new Set<string>()

  const runningMutexKeys = (): Set<string> => {
    const keys = new Set<string>()
    for (const taskId of running.keys()) {
      const task = store.getTask(taskId)
      const key = task ? taskMutexKey(task) : null
      if (key) keys.add(key)
    }
    return keys
  }

  const launch = (task: Task): void => {
    ctx.onTaskStarted?.(task.id)
    let outcome: Promise<TaskOutcome>
    try {
      outcome = ctx
        .runTask({
          store: ctx.store,
          guardrails: ctx.guardrails,
          dataDir: ctx.dataDir,
          taskId: task.id,
          triggeredBy: 'bot'
        })
        .then(
          (result): TaskOutcome => ({ kind: 'returned', task: result.task, run: result.run }),
          thrownOutcome
        )
    } catch (error) {
      outcome = Promise.resolve(thrownOutcome(error))
    }
    running.set(task.id, { taskId: task.id, task, outcome })
  }

  const waitForNextSettled = (): Promise<RunningTask> => {
    const racers = [...running.values()].map((entry) =>
      entry.outcome.then(() => entry)
    )
    return Promise.race(racers)
  }

  const reap = (entry: RunningTask): void => {
    running.delete(entry.taskId)
    ctx.onTaskFinished?.(entry.taskId)
  }

  /** 暂停路径：在跑的全部等结束，不处理结果、不发卡。 */
  const drainRunning = async (): Promise<void> => {
    while (running.size > 0) {
      const entry = await waitForNextSettled()
      reap(entry)
    }
  }

  const noteProjectLevelFailure = (kind: 'runtime_unavailable' | 'budget' | 'consecutive_failures', detail?: string): void => {
    if (stopDispatchReason !== null) return
    if (kind === 'runtime_unavailable') {
      stopDispatchReason = `Runtime 不可用：${detail ?? ''}`
      stoppedEarlyReason = `Runtime 不可用，已停止派发新任务：${detail ?? ''}`
    } else if (kind === 'budget') {
      stopDispatchReason = `预算类拦截：${detail ?? ''}`
      stoppedEarlyReason = `预算类拦截，已停止派发新任务：${detail ?? ''}`
    } else {
      stopDispatchReason = `连续 ${failedTaskIds.size} 个任务失败`
      stoppedEarlyReason = `连续 ${failedTaskIds.size} 个任务失败，已停止派发新任务`
    }
  }

  while (true) {
    if (ctx.isCancelled()) {
      await drainRunning()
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
      if (outcome?.kind === 'rejected' && outcome.code === 'WORKFLOW_CAPACITY_FULL') continue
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
      // 蜂群调度 V0.2（包 B §5.2）：卡额度用完只是不再发卡、不再停整轮——待验收指引留到下一轮
      waitingOnHuman = true
      if (humanCardAllowed(humanItems.length)) {
        const reviewItem = `「${reviewTask.title}」待验收`
        // Review is a candidate, not an accepted delivery. Downstream stays blocked
        // until a person accepts this task; having dependents does not auto-approve it.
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
      }
    }

    // 蜂群调度 V0.2（包 B §5.1）：填窗口——有空位就开下一个就绪任务；项目级停止后不再填
    if (stopDispatchReason === null) {
      while (running.size < maxConcurrent) {
        const excluded = new Set<string>([...attemptedFailures, ...running.keys()])
        const next = pickNextReadyTask(store, projectId, excluded, runningMutexKeys())
        if (!next) break
        if (isolatedRuntimes.size && isolatedRuntimes.has(resolveTaskRuntime(store, next).runtimeId)) {
          attemptedFailures.add(next.id)
          continue
        }
        launch(next)
      }
    }

    if (running.size === 0) {
      // 没有在跑的：没有「额度内还能指引的待验收」就结束，否则继续下一轮
      const hasPointableReview =
        humanCardAllowed(humanItems.length) &&
        store
          .listTasks(projectId)
          .some((t) => t.status === 'review' && !pointedReviews.has(t.id) && !declaresWorkflowExecution(store, t))
      if (!hasPointableReview) break
      continue
    }

    // 等在跑里最先结束的一个
    const entry = await waitForNextSettled()
    reap(entry)
    // 项目暂停（取消请求）：在跑的都已/正在被取消，只等它们结束，不再处理结果
    if (ctx.isCancelled()) {
      await drainRunning()
      return { waitingOnHuman: true, completedCount }
    }
    const outcome = await entry.outcome

    if (outcome.kind === 'threw') {
      // 执行异常：任务级——事件 + 卡（额度内），本轮不再挑它；引擎不可用、费用闸预算类拦截是项目级
      const ready = store.getTask(entry.task.id) ?? entry.task
      const errMsg = outcome.message
      const failure: EngineFailureSummary = outcome.failure.runtime
        ? outcome.failure
        : { ...outcome.failure, runtime: resolveTaskRuntime(store, ready).runtimeId }
      const fault: RuntimeFaultInfo | undefined = outcome.fault
        ? { ...outcome.fault, failure }
        : undefined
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
        {
          title: ready.title,
          status: ready.status,
          reason: errMsg,
          failure,
          failureKind: failure.kind,
          ...(fault ? { runtimeFault: fault } : {})
        }
      )
      if (humanCardAllowed(humanItems.length)) {
        ctx.failureCounts.set(ready.id, (ctx.failureCounts.get(ready.id) ?? 0) + 1)
        taskNeedsHumanCard(ctx, ready, errMsg)
        humanItems.push(`「${ready.title}」执行异常：${errMsg}`)
      }
      waitingOnHuman = true
      attemptedFailures.add(ready.id)
      // 只有宿主提供可信引擎标识时才局部隔离。无范围的旧异常仍保守停派。
      if (outcome.fault) {
        isolatedRuntimes.add(outcome.fault.runtimeId)
        continue
      }
      failedTaskIds.add(ready.id)
      if (isRuntimeUnavailableFailure(errMsg)) {
        noteProjectLevelFailure('runtime_unavailable', errMsg)
      } else if (isBudgetClassGuardrailBlock({ reason: errMsg })) {
        noteProjectLevelFailure('budget', errMsg)
      } else if (isConsecutiveFailureTrip(failedTaskIds)) {
        noteProjectLevelFailure('consecutive_failures')
      }
      continue
    }

    const task = outcome.task
    const run = outcome.run

    if (run.status === 'cancelled') {
      // 单个运行被取消（项目没有暂停）：任务级——通知结束，继续派发；不计数。
      // 本轮不再挑它：运行被取消时任务可能还没流转到终态，避免同一个任务原地打转。
      attemptedFailures.add(task.id)
      continue
    }

    if (task.status === 'done') {
      completedCount += 1
      ctx.failureCounts.delete(task.id)
      failedTaskIds.clear()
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
      const failure = toEngineFailureSummary(
        classifyEngineFailure({
          runtime: run.runtimeId ?? resolveTaskRuntime(store, task).runtimeId,
          message: reason,
          source: 'workflow_task'
        })
      )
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
        { title: task.title, status: task.status, reason, runId: run.id, failure, failureKind: failure.kind }
      )
      if (humanCardAllowed(humanItems.length)) {
        const failures = (ctx.failureCounts.get(task.id) ?? 0) + 1
        ctx.failureCounts.set(task.id, failures)
        taskNeedsHumanCard(ctx, task, reason, run.id)
        humanItems.push(`「${task.title}」${task.status === 'failed' ? '执行失败' : '需要处理'}：${reason}`)
      }
      waitingOnHuman = true
      failedTaskIds.add(task.id)
      const budgetReason =
        isBudgetClassGuardrailBlock({ reason })
          ? (latestBudgetClassGuardrailBlock(store, projectId, task.id) ?? reason)
          : latestBudgetClassGuardrailBlock(store, projectId, task.id)
      if (budgetReason) {
        noteProjectLevelFailure('budget', budgetReason)
      } else if (isConsecutiveFailureTrip(failedTaskIds)) {
        noteProjectLevelFailure('consecutive_failures')
      }
      continue
    }

    // Unexpected outcome (e.g. reverted to running): 本轮不再挑它，不让循环空转
    waitingOnHuman = true
    attemptedFailures.add(task.id)
    failedTaskIds.add(task.id)
    if (isConsecutiveFailureTrip(failedTaskIds)) {
      noteProjectLevelFailure('consecutive_failures')
    }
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
    const { runtimeId } = resolveTaskRuntime(store, task)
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
    const gateFailure = classifyEngineFailure({
      runtime: runtimeId,
      message: reason,
      source: 'workflow_task'
    })
    const failure = toEngineFailureSummary(
      runtimeGap && gateFailure.kind === 'unknown'
        ? { ...gateFailure, kind: 'engine_unavailable', retryable: false }
        : gateFailure
    )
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
      { title: blockedTask.title, status: blockedTask.status, reason, failure, failureKind: failure.kind }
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
    const decision = evaluateDependency(store, t)
    if (!decision.satisfied) {
      if (decision.blockers.length > 0) {
        for (const blocker of decision.blockers) {
          if (blocker.blockedReason === '等待上游任务完成') {
            const parent = store.getTask(blocker.upstreamTaskId)
            waitingOnTasks.push(
              parent
                ? `「${t.title}」等待上游任务「${parent.title}」（当前 ${parent.status}）`
                : `「${t.title}」的上游任务 ${blocker.upstreamTaskId} 不存在，已阻塞`
            )
          } else {
            waitingOnTasks.push(`「${t.title}」前置未满足（${blocker.blockedReason}）：${blocker.detail}`)
          }
        }
      } else if (decision.detail) {
        waitingOnTasks.push(`「${t.title}」前置未满足：${decision.detail}`)
      }
    }
  }

  buildWorkflowReport(store, projectId, {
    completedCount,
    humanItems,
    waitingOnTasks,
    stoppedEarlyReason
  })

  return { waitingOnHuman: waitingOnHuman || hasOpenHumanItems(store, projectId), completedCount }
}
