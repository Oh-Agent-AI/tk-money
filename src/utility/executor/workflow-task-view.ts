/**
 * 05D D4：工作流任务详情的只读状态视图组装（规格 §6「界面最小交付」）。
 *
 * 数据只来自宿主自己的记录：运行行与冻结清单（分母）、条目状态投影（成功 / 阻塞）、
 * 运行交付表（D3 的候选与版本），以及运行在本进程推进时的协调器实时状态
 * （未决调用、推进次数、待审停靠——库里不带这些，如实标未知）。
 * 身份从任务行取：projectId 由任务归属决定，调用方给不了也改不了项目身份。
 * 可执行动作按状态投影推导：终态批次不给取消；库里-only 的运行不给重试与决定
 * （推进它的实例才接得动，界面上放了也只会被宿主拒绝）。「提取为模板」属 M2，
 * 这里不出现；临时流程属 M1，同样不在这里。
 * 05D D4 复审修正 D4-01：审批停靠点上的决定由人在确认卡（approvals 里 kind = workflow_decision）
 * 上做出——条目停在审批且这次停靠有等人的确认卡时，界面给出去裁决那张卡的按钮；
 * 候选摘要只留在宿主侧做身份与版本匹配，不经界面传递。
 * 05D D4 复审修正 D4-02：动作入口先核对运行登记在这个任务名下、修订一致、条目在清单里。
 */
import type { WorkflowTaskActionView, WorkflowTaskStatusView } from '../../shared/workflow-view-contracts'
import { declaresWorkflowExecution, latestWorkflowReviewDecision } from '../db/task-lifecycle'
import {
  listWorkflowItemOutputs,
  listWorkflowItems,
  listWorkflowRuns,
  workflowBatchStatus,
  workflowBatchTerminal,
  type WorkflowBatchStatus
} from '../db/workflow-runs'
import {
  peekLocalWorkflowRunStatus,
  type RunItemStatus,
  type WorkflowHostDeps
} from './workflow-host'
import { createWorkflowDecisionConfirmationLookup } from '../bot/workflow-decision-approval'
import type { AdeStore } from '../db/store'
import {readWaitingReviewSnapshot} from '../db/workflow-review-snapshots'

/** 本进程推进时才看得到的实时细节；库里-only 的运行全部按未知（null）处理。 */
interface LiveItemDetail {
  readonly unresolvedCalls: number | null
  readonly drives: number | null
  readonly pendingDecision: WorkflowTaskStatusView['items'][number]['pendingDecision']
  readonly error: string | null
}

const storedItemDetail: LiveItemDetail = {
  unresolvedCalls: null,
  drives: null,
  pendingDecision: null,
  error: null
}

type ConfirmationLookup = ReturnType<typeof createWorkflowDecisionConfirmationLookup>

/** 用每次视图刷新只取一次的协调器快照与审批索引组装单条实时细节（O(1) 查表，不再逐条 status / 扫审批）。 */
function liveItemDetailOf(
  runId: string,
  itemId: string,
  liveByItemId: ReadonlyMap<string, RunItemStatus>,
  lookupConfirmation: ConfirmationLookup
): LiveItemDetail {
  const entry = liveByItemId.get(itemId)
  if (!entry) return storedItemDetail
  const review = entry.pendingReview
  const confirmation = review ? lookupConfirmation(runId, itemId, review) : null
  return {
    unresolvedCalls: entry.unresolvedCalls?.length ?? null,
    drives: entry.drives,
    pendingDecision: review && confirmation
      ? {
          stepId: review.stepId,
          actions: review.actions,
          candidateDigest: review.candidateDigest,
          approvalId: confirmation.approvalId,
          approvalStatus: confirmation.approvalStatus
        }
      : null,
    error: entry.error ?? null
  }
}

/**
 * 当前可执行的动作清单（界面的按钮集合）。宿主在动作到达时还会按同一批规则再校验一遍；
 * 这里只决定「界面上此刻出现哪些按钮」，不放行任何宿主会拒绝的动作。
 */
function availableActionsOf(
  runId: string,
  batchStatus: WorkflowBatchStatus,
  items: readonly WorkflowTaskStatusView['items'][number][],
  local: boolean
): WorkflowTaskActionView[] {
  const actions: WorkflowTaskActionView[] = []
  // 取消是幂等的控制意图，批次到终态后没有可取消的东西
  if (!workflowBatchTerminal(batchStatus)) {
    actions.push({ kind: 'cancel', runId, label: '取消运行' })
  }
  for (const item of items) {
    // 重试会重新派发付费调用：只有本进程推进、条目确实失败、且没有结果不明的调用时才给入口
    if (
      local &&
      item.state === 'failed' &&
      item.unresolvedCalls === 0
    ) {
      actions.push({ kind: 'retry', runId, itemId: item.itemId, label: `重试条目 ${item.itemId}` })
    }
    // 决定在确认卡上做：条目停在审批、这次停靠有等人的卡时，卡上给出的每个动作一个按钮（点击 = 人去裁决那张卡）
    const decision = item.pendingDecision
    if (local && decision && decision.approvalId !== null && decision.approvalStatus === 'pending') {
      for (const action of decision.actions) {
        actions.push({
          kind: 'decision',
          runId,
          itemId: item.itemId,
          action,
          approvalId: decision.approvalId,
          label: `${item.itemId}：${action}`
        })
      }
    }
  }
  return actions
}

/**
 * 组装工作流任务的状态视图。任务不存在、没声明工作流执行、还没有运行时返回 null——
 * 渲染层据此不显示这一节，不猜一个空状态。
 */
export function buildWorkflowTaskStatusView(
  store: AdeStore,
  taskId: string,
  deps?: WorkflowHostDeps
): WorkflowTaskStatusView | null {
  const task = store.getTask(taskId)
  if (!task || !declaresWorkflowExecution(store, task)) return null
  // 与状态回写同一条规则：只看最近的一次运行；旧修订只在核账时由审计与运行历史覆盖
  const run = listWorkflowRuns(store, { taskId: task.id })
    .filter((candidate) => candidate.projectId === task.projectId)
    .at(-1)
  if (!run) return null
  // FIX-06：每次视图刷新只取一次协调器实时快照与一次审批索引（不逐条调 status()、不逐停靠扫全项目审批）
  const liveStatus = deps ? peekLocalWorkflowRunStatus(store, task.projectId, run.id) : null
  const local = liveStatus !== null
  const liveByItemId = new Map((liveStatus?.items ?? []).map((item) => [item.itemId, item]))
  const lookupConfirmation = createWorkflowDecisionConfirmationLookup(store, task.projectId)

  // FIX-04：分母与条目行以冻结清单（run.items）为准；库里的行按 itemId 索引对齐，缺失行显式标 missing
  const rows = listWorkflowItems(store, run.id)
  const rowsById = new Map<string, (typeof rows)[number]>()
  const duplicateIds = new Set<string>()
  for (const row of rows) {
    if (rowsById.has(row.itemId)) {
      duplicateIds.add(row.itemId)
      continue
    }
    rowsById.set(row.itemId, row)
  }
  const declaredIds = run.items.map((item) => item.itemId)
  const declaredSet = new Set(declaredIds)
  const declaredUniqueCount = new Set(declaredIds).size
  const missingItemIds = [...new Set(declaredIds)].filter((itemId) => !rowsById.has(itemId))
  const extraIds: string[] = []
  for (const row of rows) {
    if (!declaredSet.has(row.itemId) && !extraIds.includes(row.itemId)) extraIds.push(row.itemId)
  }
  for (const itemId of duplicateIds) {
    if (!extraIds.includes(itemId)) extraIds.push(itemId)
  }
  const coverageOk =
    missingItemIds.length === 0 &&
    extraIds.length === 0 &&
    rows.length === declaredIds.length &&
    declaredUniqueCount === declaredIds.length

  const batchStatus = workflowBatchStatus(run.cancelRequestedAt !== null, rows.map((row) => row.state))
  const items: WorkflowTaskStatusView['items'][number][] = run.items.map((spec) => {
    const row = rowsById.get(spec.itemId)
    if (!row) {
      return {
        itemId: spec.itemId,
        state: 'missing',
        unresolvedCalls: null,
        drives: null,
        pendingDecision: null,
        error: '冻结清单内条目缺少落库记录'
      }
    }
    const live = local ? liveItemDetailOf(run.id, row.itemId, liveByItemId, lookupConfirmation) : storedItemDetail
    const snapshot=!local&&row.state==='waiting_review'?readWaitingReviewSnapshot(store,run.projectId,run.id,row.itemId):undefined
    const storedReview=snapshot?.status==='preserved'?{
      status:'preserved' as const,canContinue:false as const,sha256:snapshot.sha256,
      candidateDigest:snapshot.packet.pending.candidateDigest,revision:snapshot.packet.revision,
      stepId:snapshot.packet.pending.stepId,outputs:snapshot.packet.outputs,candidate:snapshot.packet.candidate
    }:snapshot
    return {
      itemId: row.itemId,
      state: row.state,
      ...(storedReview?{storedReview}:{}),
      unresolvedCalls: live.unresolvedCalls,
      drives: live.drives,
      pendingDecision: live.pendingDecision,
      error: live.error
    }
  })
  const candidates = listWorkflowItemOutputs(store, run.id).map((row) => ({
    itemId: row.itemId,
    outputKey: row.outputKey,
    assetId: row.assetId,
    assetVersion: row.assetVersion,
    sha256: row.sha256
  }))
  const lastReview = latestWorkflowReviewDecision(store, task.id)
  const candidateStage: WorkflowTaskStatusView['candidateStage'] =
    task.status === 'review'
      ? 'pending_review'
      : task.status === 'done'
        ? 'accepted'
        : lastReview?.decision === 'rejected'
          ? 'returned'
          : 'not_in_review'

  return {
    taskId: task.id,
    projectId: task.projectId,
    runId: run.id,
    requestId: run.requestId,
    kitId: run.kitId,
    kitVersion: run.kitVersion,
    revision: run.revision,
    batchStatus,
    cancelled: run.cancelRequestedAt !== null,
    source: local ? 'memory' : 'stored',
    items,
    declaredCount: run.items.length,
    storedCount: rows.length,
    coverageOk,
    missingItemIds,
    extraItemIds: extraIds,
    taskStatus: task.status,
    candidateStage,
    completedCount: items.filter((item) => item.state === 'completed').length,
    failedCount: items.filter((item) => item.state === 'failed').length,
    blockedCount: items.filter(
      (item) => item.state === 'waiting_review' || item.state === 'needs_review'
    ).length,
    candidates,
    availableActions: availableActionsOf(run.id, batchStatus, items, local)
  }
}

/** 任务详情的动作入口拿到的标识（界面给的，不是宿主查出来的）。 */
export interface WorkflowActionTargetInput {
  readonly kind: string
  readonly runId: string
  /** 取消不针对条目；重试与决定必须带。 */
  readonly itemId: string | null
  /** 界面必须带上状态视图里的修订：状态变了就拒绝，不让旧界面上的按钮操作新的修订。 */
  readonly revision: unknown
}

/**
 * 05D D4 复审修正 D4-02：动作入口先核对「这个动作指向的是不是这个任务的运行」——
 * 运行行存在于任务所属的项目、登记在这个任务名下（run.taskId === task.id）、修订与界面看到的
 * 一致、条目在这次运行的冻结清单里。任何一项对不上都返回拒绝原因（调用方据此拒绝、留审计，
 * 不碰目标运行）；全部对得上返回 null。别的项目的运行与查无是同一句话，不带出别的项目的状态。
 */
export function workflowActionTargetRefusal(
  store: AdeStore,
  task: { readonly id: string; readonly projectId: string },
  input: WorkflowActionTargetInput
): string | null {
  if (!input.runId) return '缺少运行标识：动作必须带上状态视图里的运行标识'
  const run = store.getWorkflowRun(input.runId)
  if (!run || run.projectId !== task.projectId) {
    return `运行 ${input.runId} 不存在于当前项目，不能执行工作流动作`
  }
  if (run.taskId !== task.id) {
    return `运行 ${input.runId} 不属于任务 ${task.id}：它登记在${run.taskId ? `任务 ${run.taskId}` : '别的任务'}名下，不能从这个任务执行工作流动作`
  }
  if (typeof input.revision !== 'number' || !Number.isInteger(input.revision)) {
    return '缺少修订号：动作必须带上状态视图里的修订'
  }
  if (input.revision !== run.revision) {
    return `运行 ${input.runId} 的当前修订是 ${run.revision}，界面给的是 ${input.revision}：状态已经变化，请刷新后重试`
  }
  if (input.itemId !== null) {
    if (!input.itemId) return '缺少条目标识：重试与决定必须带上条目'
    if (!listWorkflowItems(store, run.id).some((item) => item.itemId === input.itemId)) {
      return `条目 ${input.itemId} 不在运行 ${input.runId} 的清单里`
    }
  }
  return null
}

/** 动作入口的拒绝留痕：记在任务自己的项目下，只带界面给的标识与拒绝原因，不带目标运行的状态。 */
export function auditWorkflowActionRefusal(
  store: AdeStore,
  task: { readonly id: string; readonly projectId: string },
  input: WorkflowActionTargetInput,
  reason: string
): void {
  store.recordActivity({
    projectId: task.projectId,
    taskId: task.id,
    actor: 'user',
    action: 'workflow.action_refused',
    eventType: 'workflow_action_refused',
    decision: 'blocked',
    reason,
    metadata: {
      kind: input.kind,
      runId: input.runId,
      ...(input.itemId ? { itemId: input.itemId } : {}),
      ...(typeof input.revision === 'number' ? { revision: input.revision } : {})
    }
  })
}
