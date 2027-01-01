/**
 * 05D D2：工作流运行状态回写到 Task（05D 规格 §4.2「状态表」「补齐协调器停靠 / 终态通知」）。
 *
 * 读的是库里的投影：每轮循环开始补扫一遍（重启后漏掉的停靠在这里补上），运行停靠之后也会被立即调用一次。
 * 任务该在哪个状态由「最近的一次运行」的批次状态决定；启动记录上的 settled_key 记住已经处理到哪个状态，
 * 同一个状态不把卡片发第二遍，重复或迟到的停靠只补证据，不覆盖任务现态。
 * 去重键只看业务状态（修订、批次状态、条目状态），不看运行是不是在本进程内存里：宿主销毁、应用重启之后
 * 同一个终态不会再发一遍失败卡、成功卡和管理事件（05D D2 复审修正 D2-03）。
 * 「需要恢复或对账」是另一种提示——运行还在、却没人推进——单独记在去重键的末尾，同一个状态只提示一次。
 * 只管经启动路径登记的运行（有启动记录的）；别的路径登记的运行不在这里处理，待办中的任务也不碰。
 * 失败的原因只在本进程协调器的内存里，库里的投影不带原因：本进程推进的运行，卡片写明原因；
 * 只在库里的运行如实说原因查不到。成功不等于可签收：产物登记与验收在 D3，这里成功之后任务保持 running 并如实说明。
 * 05D D4 复审修正 D4-01：运行停在审批时，这里给每次停靠补一张人工确认卡（approvals 里 kind =
 * workflow_decision）；人裁决之后决定才可能推进，管家只能转达。运行结束或停靠点换了，旧的待确认卡作废。
 */
import {
  ensureWorkflowDecisionApproval,
  invalidateWorkflowDecisionApprovals
} from './workflow-decision-approval'
import type { BotAction, Task, TaskStatus } from '../../shared/contracts'
import type { ManagerEvent } from '../../shared/manager-contracts'
import { classifyEngineFailure, toEngineFailureSummary } from '../../shared/engine-failure'
import type { WorkflowBatchStatus, WorkflowItemRow, WorkflowRunRow } from '../db/workflow-runs'
import {
  listWorkflowItems,
  listWorkflowRuns,
  workflowBatchTerminal,
  workflowRunBatchStatus
} from '../db/workflow-runs'
import { getWorkflowTaskStart, markWorkflowTaskStartSettled } from '../db/workflow-task-starts'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
import { bindTaskReviewCandidates, reviewCandidateReference } from '../db/task-quality'
import type { AdeStore } from '../db/store'
import { registerWorkflowDeliverables, type WorkflowDeliveryOutcome } from '../executor/workflow-deliverables'
import { getProjectWorkflowHost, isWorkflowRunLocal, type WorkflowHostDeps } from '../executor/workflow-host'
import {
  appendBotMessage,
  appendNeedsYou,
  buildAction,
  cancelTaskAction,
  openTaskAction
} from './messages'
import { managerTaskStateVersion } from './manager-versions'

export interface WorkflowRunSyncContext {
  readonly store: AdeStore
  readonly projectId: string
  /** 没有装配时所有运行都按「只有库里的投影」处理。 */
  readonly workflowHostDeps?: WorkflowHostDeps
  /** 与执行循环同一套的 Manager 事件采集；采集失败不影响回写。 */
  readonly emitManagerEvent?: (event: ManagerEvent, payload?: Record<string, unknown>) => void
}

export interface WorkflowRunSyncResult {
  /** 看过并记下状态的运行数。 */
  readonly settled: number
  readonly transitions: number
  readonly cards: number
}

/** 回写只动这几种状态的任务；待办归启动路径，验收与完成归签收路径，取消是终态。 */
const MANAGED_STATUSES: ReadonlySet<TaskStatus> = new Set(['running', 'needs_you', 'failed'])

interface Mapping {
  readonly target: TaskStatus
  /** 进入这个状态的原因，写进任务的阻塞原因或错误信息。 */
  readonly reason: string | null
  /** 第一次看到这个状态时发的卡片。 */
  readonly card: {
    readonly kind: 'needs_you' | 'progress'
    readonly text: string
    readonly actions: readonly BotAction[]
  } | null
  /** 失败类结果要通知 Manager。 */
  readonly notifyFailure: boolean
  /** 05D D3：进入待验收时让 Manager 知道（沿用现有的 task_review_ready 事件入口）。 */
  readonly notifyReviewReady: boolean
}

/** 工作流任务的「重新执行」：上一次的运行已经结束，另起一次运行（不是在原运行上按条目重发）。 */
function rerunWorkflowAction(taskId: string): BotAction {
  return buildAction({ type: 'rerun_task', label: '重新执行', recommended: true, taskId })
}

function shortRunId(runId: string): string {
  return runId.length > 28 ? `…${runId.slice(-20)}` : runId
}

/** 本进程推进的运行里，失败条目的原因与结果不明的调用数；库里的投影不带这些。 */
interface FailureDetail {
  readonly reasons: readonly string[]
  readonly unresolvedCalls: number
}

function failureDetailOf(
  ctx: WorkflowRunSyncContext,
  run: WorkflowRunRow,
  items: readonly WorkflowItemRow[],
  local: boolean
): FailureDetail | null {
  if (!local || !ctx.workflowHostDeps) return null
  try {
    const live = getProjectWorkflowHost(ctx.store, ctx.projectId, ctx.workflowHostDeps).coordinator.status(run.id)
    const reasons: string[] = []
    let unresolvedCalls = 0
    for (const item of items) {
      if (item.state !== 'failed') continue
      const entry = live.items.find((candidate) => candidate.itemId === item.itemId)
      if (entry?.error) reasons.push(entry.error)
      unresolvedCalls += entry?.unresolvedCalls?.length ?? 0
    }
    return { reasons, unresolvedCalls }
  } catch {
    // 协调器已经不认这个运行：按只有库里的投影处理
    return null
  }
}

const REASON_MAX_CHARS = 160
const REASON_TOKEN_MAX_CHARS = 48

/** 失败原因放进卡片前压短：过长的片段（多半是操作键）只留结尾，原因本身的话要留全，再总体截断。 */
function clip(text: string): string {
  const shortened = text
    .split(/\s+/)
    .map((token) => (token.length > REASON_TOKEN_MAX_CHARS ? `…${token.slice(-12)}` : token))
    .join(' ')
  return shortened.length > REASON_MAX_CHARS ? `${shortened.slice(0, REASON_MAX_CHARS)}…` : shortened
}

const RERUN_WHOLE_TASK = '重新执行（另起一次运行）'

/**
 * 失败卡里「为什么、接下来怎么办」那一段：有原因就写原因。结果不明的调用要先核实或对账——
 * 按条目重发和整项重新执行都不会发起调用（05D D2 复审修正 D2-04）；别的失败可以让管家按条目重试或整项重新执行。
 * 原因查不到（只在库里的投影）时如实说。
 */
function failureExplanation(detail: FailureDetail | null): string {
  if (!detail) return `失败原因没有留在库里，应用重启之后查不到。可以让管家重试失败的条目，或${RERUN_WHOLE_TASK}。`
  const why = detail.reasons.length > 0 ? `失败原因：${detail.reasons.map(clip).join('；')}。` : ''
  const next =
    detail.unresolvedCalls > 0
      ? `有 ${detail.unresolvedCalls} 笔调用结果不明、费用也未知：核实或对账之前，按条目重发和整项重新执行都不会发起调用。`
      : `可以让管家重试失败的条目，或${RERUN_WHOLE_TASK}。`
  return `${why}${next}`
}

/** 状态表是语义映射（05D 规格 §4.2）：图侧结果落到已有的任务状态，不把图状态字串写进任务枚举。 */
function mappingOf(
  task: Task,
  run: WorkflowRunRow,
  batch: WorkflowBatchStatus,
  items: readonly WorkflowItemRow[],
  failure: FailureDetail | null,
  delivery: WorkflowDeliveryOutcome | null
): Mapping {
  const kit = `${run.kitId}@${run.kitVersion}`
  const runRef = shortRunId(run.id)
  const title = task.title
  const completed = items.filter((item) => item.state === 'completed').length
  const failed = items.filter((item) => item.state === 'failed').length
  // 有结果不明的调用时，启动路径不会另起运行（D2-04）：卡上不给一个点了只会被拒的「重新执行」
  const afterFailure =
    failure && failure.unresolvedCalls > 0
      ? [openTaskAction(task.id), cancelTaskAction(task.id)]
      : [rerunWorkflowAction(task.id), openTaskAction(task.id), cancelTaskAction(task.id)]
  switch (batch) {
    case 'paused':
      return {
        target: 'needs_you',
        reason: `工作流停在审批：有条目在等你的决定（运行 ${runRef}）`,
        card: {
          kind: 'needs_you',
          text: `任务「${title}」的工作流停在审批：有条目在等你的决定（Kit ${kit}）。请在「需要你处理」的确认卡或任务详情里批准或驳回；管家只能转达你的决定，不能替你决定。停着的时候不占调度槽，其他任务照常推进。`,
          actions: [openTaskAction(task.id), cancelTaskAction(task.id)]
        },
        notifyFailure: false,
        notifyReviewReady: false
      }
    case 'needs_review':
      return {
        target: 'needs_you',
        reason: `工作流待处理：有条目缺必需产物或必需检查未通过（运行 ${runRef}）`,
        card: {
          kind: 'needs_you',
          text: `任务「${title}」的工作流待处理：可运行的条目已经跑完，有条目缺必需产物或必需检查未通过，等人工处理（Kit ${kit}）。`,
          actions: [openTaskAction(task.id), cancelTaskAction(task.id)]
        },
        notifyFailure: false,
        notifyReviewReady: false
      }
    case 'failed':
      return {
        target: 'failed',
        reason: `工作流执行失败：${failed} 个条目失败、${completed} 个完成（运行 ${runRef}）`,
        card: {
          kind: 'needs_you',
          text: `任务「${title}」的工作流执行失败：${failed} 个条目失败、${completed} 个完成（Kit ${kit}）。${failureExplanation(failure)}`,
          actions: afterFailure
        },
        notifyFailure: true,
        notifyReviewReady: false
      }
    case 'partial':
      return {
        target: 'failed',
        reason: `工作流部分成功：${completed} 个完成、${failed} 个失败，不能整批签收（运行 ${runRef}）`,
        card: {
          kind: 'needs_you',
          text: `任务「${title}」的工作流部分成功：${completed} 个完成、${failed} 个失败（Kit ${kit}）。部分成功的批次不能整批签收。${failureExplanation(failure)}`,
          actions: afterFailure
        },
        notifyFailure: true,
        notifyReviewReady: false
      }
    case 'cancelled':
      return {
        target: 'needs_you',
        reason: `工作流已取消，保留了已发生的费用与产物（运行 ${runRef}）`,
        card: {
          kind: 'needs_you',
          text: `任务「${title}」的工作流已取消，已发生的费用与产物保留，任务没有完成。需要继续请重新执行。`,
          actions: [rerunWorkflowAction(task.id), openTaskAction(task.id), cancelTaskAction(task.id)]
        },
        notifyFailure: false,
        notifyReviewReady: false
      }
    case 'succeeded':
      // 05D D3：交付登记齐了才进待验收（§5 第 4 条）；登记幂等，失败原因带着下一步
      if (delivery !== null && delivery.ok) {
        return {
          target: 'review',
          reason: `工作流运行成功，真实交付已登记（${delivery.assets.length} 份候选，运行 ${runRef}），进入待验收`,
          card: {
            kind: 'needs_you',
            text: `任务「${title}」的工作流运行成功，真实交付已登记（Kit ${kit}，${delivery.assets.length} 份候选），进入待验收。成功只说明图跑完了，内容是否可信由你验收后决定。`,
            actions: [openTaskAction(task.id)]
          },
          notifyFailure: false,
          notifyReviewReady: true
        }
      }
      return {
        target: 'running',
        reason: null,
        card: {
          kind: 'progress',
          text: `任务「${title}」的工作流运行成功（Kit ${kit}），但真实交付还没有登记齐：${delivery?.reason ?? '登记没有完成'}。宿主会从已落库的输出幂等重试登记，不会重跑已成功的付费节点；任务保持进行中。`,
          actions: []
        },
        notifyFailure: false,
        notifyReviewReady: false
      }
    default:
      // running、cancelling：运行还在推进，任务保持进行中，不发卡片
      return { target: 'running', reason: null, card: null, notifyFailure: false, notifyReviewReady: false }
  }
}

/**
 * 已经处理到哪个业务状态：修订、批次状态，加上每个条目的状态与更新时间。任何一个条目再停靠一次，键就变了；
 * 同一个状态被重复扫到，键不变，卡片、状态转换与管理事件不会再发一遍。
 * 键里不带「运行是否在本进程内存里」：那是宿主的内存状态，不是业务状态——它一变（宿主销毁、应用重启）
 * 就重发一遍失败卡和 task_failed 事件，是复审修正 D2-03 要去掉的。
 * 05D D3：批次 succeeded 的键再带上交付阶段（pending / delivered）——登记没齐与登记齐了是两个业务状态，
 * 先后各发一次卡、各转换一次（保持进行中 → 待验收）。
 */
function settledKeyOf(
  run: WorkflowRunRow,
  batch: WorkflowBatchStatus,
  items: readonly WorkflowItemRow[],
  deliveryPhase: 'pending' | 'delivered' | null
): string {
  const itemPart = items.map((item) => `${item.itemId}:${item.state}:${item.updatedAt}`).join(';')
  const phasePart = deliveryPhase === null ? '' : `|${deliveryPhase}`
  return `${run.revision}|${batch}|${itemPart}${phasePart}`
}

/**
 * 05D D4 复审修正 D4-01：维护这次运行的审批确认卡。运行已到终态：还在等人的卡一律作废；
 * 运行在本进程推进：给当前每个待审停靠补卡（同一次停靠只补一张），停靠点已经换了的旧卡作废。
 * 只在库里的运行不动它的卡（宿主没装配时不能把卡都作废）。卡片维护失败不影响状态回写——
 * 没有卡时决定入口如实不给，管家的转达也会被拒。
 */
function maintainWorkflowDecisionCards(input: {
  readonly store: AdeStore
  readonly projectId: string
  readonly task: Task
  readonly run: WorkflowRunRow
  readonly batchStatus: WorkflowBatchStatus
  readonly local: boolean
  readonly deps: WorkflowHostDeps | undefined
}): void {
  const { store, projectId, task, run, batchStatus, local, deps } = input
  try {
    if (workflowBatchTerminal(batchStatus)) {
      invalidateWorkflowDecisionApprovals(
        store,
        projectId,
        run.id,
        null,
        `运行已结束（批次状态 ${batchStatus}），审批不再等待决定`
      )
      return
    }
    if (!local || !deps) return
    const status = getProjectWorkflowHost(store, projectId, deps).coordinator.status(run.id)
    if (status.source !== 'memory') return
    const liveDocks = status.items.flatMap((item) =>
      item.pendingReview ? [{ itemId: item.itemId, pending: item.pendingReview }] : []
    )
    for (const dock of liveDocks) {
      ensureWorkflowDecisionApproval(store, {
        projectId,
        task,
        run,
        itemId: dock.itemId,
        pending: dock.pending
      })
    }
    invalidateWorkflowDecisionApprovals(
      store,
      projectId,
      run.id,
      liveDocks,
      '停靠点已经变化（候选、步骤或修订变了），这张确认卡不再对应当前的待审内容；新的停靠有自己的确认卡'
    )
  } catch {
    // 卡片维护失败不影响回写
  }
}

/** 「需要恢复或对账」已经提示过的记号：接在业务状态键的末尾。 */
const RECOVERY_MARK = '|recovery'

/**
 * 把工作流运行的状态回写到任务。可以反复调用：同一个状态只处理一次。
 * 返回这次看过、转换、发卡的数量。
 */
export function syncWorkflowRuns(ctx: WorkflowRunSyncContext): WorkflowRunSyncResult {
  const { store, projectId } = ctx
  const result = { settled: 0, transitions: 0, cards: 0 }
  for (const listed of store.listTasks(projectId)) {
    let task = listed
    if (!MANAGED_STATUSES.has(task.status) || !declaresWorkflowExecution(store, task)) continue
    const run = listWorkflowRuns(store, { taskId: task.id }).at(-1)
    if (!run) continue
    // 只管经启动路径登记的运行；没有启动记录的运行不是这里登记的，不替别人回写
    const record = getWorkflowTaskStart(store, run.requestId)
    if (!record) continue
    const items = listWorkflowItems(store, run.id)
    const batch = workflowRunBatchStatus(store, run.id)
    const terminal = workflowBatchTerminal(batch)
    const local = ctx.workflowHostDeps
      ? isWorkflowRunLocal(store, projectId, run.id)
      : false
    // 05D D3：批次 succeeded 时先从落库输出幂等登记真实交付（零 Agent 调用；失败不抛出，
    // 按登记没齐处置）。登记与推进实例无关——重启之后只存在于库里的运行同样能登记完。
    let delivery: WorkflowDeliveryOutcome | null = null
    let deliveryPhase: 'pending' | 'delivered' | null = null
    if (batch === 'succeeded') {
      try {
        delivery = registerWorkflowDeliverables(store, task, run, { dataDir: ctx.workflowHostDeps?.dataDir })
      } catch (error) {
        delivery = {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
          assets: [],
          registered: 0,
          reused: 0
        }
      }
      deliveryPhase = delivery.ok ? 'delivered' : 'pending'
    }
    maintainWorkflowDecisionCards({
      store,
      projectId,
      task,
      run,
      batchStatus: batch,
      local,
      deps: ctx.workflowHostDeps
    })
    const baseMapping = mappingOf(task, run, batch, items, failureDetailOf(ctx, run, items, local), delivery)
    const mapping = !local&&batch==='paused'?{...baseMapping,card:null,reason:'待审运行不在当前实例，快照仅供查看；需原实例处理或确认新计划'}:baseMapping
    const key = settledKeyOf(run, batch, items, deliveryPhase)
    // 这个业务状态处理过没有：启动记录上的键等于它，或者等于它加上「恢复提示已发」的记号
    const first = record.settledKey !== key && record.settledKey !== `${key}${RECOVERY_MARK}`
    const recoveryPosted = record.settledKey === `${key}${RECOVERY_MARK}`
    // 没人推进的未结束运行要发恢复提示（业务状态变没变都要发，同一个状态只发一次）
    const postRecovery = !terminal && !local && mapping.card === null && !recoveryPosted
    result.settled += 1

    // 进入「需要你处理」「失败」照常转换。回到进行中要看有没有人在推进：没人在推进的运行（重启之后、
    // 别的进程登记的）不把任务从「需要你处理」拉回进行中——它不会继续，拉回去只会让任务看起来在跑。
    const backToRunning = mapping.target === 'running'
    if (task.status !== mapping.target && (!backToRunning || terminal || local)) {
      const updated = store.transitionTask({
        taskId: task.id,
        toStatus: mapping.target,
        actor: 'bot',
        ...(mapping.reason ? { reason: mapping.reason, summary: mapping.reason } : {}),
        // 从「需要你处理」回到进行中：阻塞原因就是上一条运行结果，运行已经继续，显式解除
        ...(mapping.target === 'running' ? { bypassReason: '工作流继续推进' } : {})
      })
      result.transitions += 1
      task = updated
    }

    if (first && mapping.card) {
      if (mapping.card.kind === 'needs_you') {
        appendNeedsYou(store, projectId, {
          text: mapping.card.text,
          actions: [...mapping.card.actions],
          taskId: task.id,
          runId: run.id
        })
      } else {
        appendBotMessage(store, {
          projectId,
          kind: 'progress',
          text: mapping.card.text,
          taskId: task.id,
          runId: run.id
        })
      }
      result.cards += 1
    }
    // 重启之后没人推进的运行：如实说明需要恢复或对账，不自动重放付费调用（恢复属 06A）。
    // 这是恢复提示，不是业务状态变化：单独去重——同一个未结束的状态只提示一次，之后再扫到不重复
    if (postRecovery) {
      appendNeedsYou(store, projectId, {
        text: `任务「${task.title}」的工作流需要恢复或对账：这个运行不是当前进程在推进（应用重启后不会自动重放付费调用）。待审快照若已保存，可在任务详情只读查看；历史旧版本可能没有可恢复的内容。当前实例不能审批或继续，也不会自动重跑或重发；如原实例仍在运行，请回到原实例处理。`,
        actions: [openTaskAction(task.id), cancelTaskAction(task.id)],
        taskId: task.id,
        runId: run.id
      })
      result.cards += 1
    }
    if (first && mapping.notifyFailure) {
      const reason = mapping.reason ?? run.kitId
      const failure = toEngineFailureSummary(
        classifyEngineFailure({
          runtime: task.execution?.runtimeId ?? null,
          message: reason,
          source: 'workflow_run_sync'
        })
      )
      ctx.emitManagerEvent?.(
        {
          eventId: `task_failed:${task.id}:${run.id}:${key}`,
          type: 'task_failed',
          ref: task.id,
          occurredAt: new Date().toISOString(),
          stateVersion: managerTaskStateVersion(task)
        },
        { title: task.title, status: task.status, reason, runId: run.id, failure, failureKind: failure.kind }
      )
    }
    // 05D D3：进入待验收时让 Manager 知道——沿用现有的 task_review_ready 事件，不另造一套
    if (first && mapping.notifyReviewReady) {
      bindTaskReviewCandidates(store, task.id)
      ctx.emitManagerEvent?.(
        {
          eventId: `task_review_ready:${task.id}:${run.id}:${key}`,
          type: 'task_review_ready',
          ref: task.id,
          occurredAt: new Date().toISOString(),
          stateVersion: managerTaskStateVersion(task)
        },
        { title: task.title, status: task.status, runId: run.id, candidates: delivery?.assets.length ?? 0, candidateRef: reviewCandidateReference(store, task.id) }
      )
    }
    // 业务状态处理过之后记下它的键；同一轮里发了恢复提示的，再接上记号
    if (first) markWorkflowTaskStartSettled(store, record.id, key)
    if (postRecovery) markWorkflowTaskStartSettled(store, record.id, `${key}${RECOVERY_MARK}`)
  }
  return result
}
