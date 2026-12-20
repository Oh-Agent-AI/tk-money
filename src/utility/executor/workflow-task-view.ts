/**
 * 05D D4：工作流任务详情的只读状态视图组装（规格 §6「界面最小交付」）。
 *
 * 数据只来自宿主自己的记录：运行行与冻结清单（分母）、条目状态投影（成功 / 阻塞）、
 * 运行交付表（D3 的候选与版本），以及运行在本进程推进时的协调器实时状态
 * （未决调用、推进次数、待审候选摘要——库里不带这些，如实标未知）。
 * 身份从任务行取：projectId 由任务归属决定，调用方给不了也改不了项目身份。
 * 可执行动作按状态投影推导：终态批次不给取消；库里-only 的运行不给重试与决定
 * （推进它的实例才接得动，界面上放了也只会被宿主拒绝）。「提取为模板」属 M2，
 * 这里不出现；临时流程属 M1，同样不在这里。
 */
import type { WorkflowTaskActionView, WorkflowTaskStatusView } from '../../shared/workflow-view-contracts'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
import {
  listWorkflowItemOutputs,
  listWorkflowItems,
  listWorkflowRuns,
  workflowBatchTerminal,
  workflowRunBatchStatus,
  type WorkflowBatchStatus
} from '../db/workflow-runs'
import { getProjectWorkflowHost, isWorkflowRunLocal, type WorkflowHostDeps } from './workflow-host'
import type { AdeStore } from '../db/store'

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

/**
 * 本进程协调器里这个条目的实时细节。读不到（宿主没装配、运行不在本进程、库已关闭）
 * 一律按库里投影处理，不抛出——查询是只读路径，不能因为装配缺失而失败。
 */
function liveItemDetailOf(
  store: AdeStore,
  projectId: string,
  runId: string,
  itemId: string,
  deps: WorkflowHostDeps | undefined
): LiveItemDetail {
  if (!deps || !isWorkflowRunLocal(store, projectId, runId)) return storedItemDetail
  try {
    const entry = getProjectWorkflowHost(store, projectId, deps).coordinator.status(runId).items
      .find((item) => item.itemId === itemId)
    if (!entry) return storedItemDetail
    return {
      unresolvedCalls: entry.unresolvedCalls?.length ?? null,
      drives: entry.drives,
      pendingDecision: entry.pendingReview
        ? {
            stepId: entry.pendingReview.stepId,
            actions: entry.pendingReview.actions,
            candidateDigest: entry.pendingReview.candidateDigest
          }
        : null,
      error: entry.error ?? null
    }
  } catch {
    return storedItemDetail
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
    // 决定只转交与当前候选匹配的人工决定：候选摘要来自状态投影，库里-only 的运行给不出摘要
    if (local && item.pendingDecision) {
      for (const decision of item.pendingDecision.actions) {
        actions.push({
          kind: 'decision',
          runId,
          itemId: item.itemId,
          action: decision,
          digest: item.pendingDecision.candidateDigest,
          label: `${item.itemId}：${decision}`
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
  const local = deps ? isWorkflowRunLocal(store, task.projectId, run.id) : false
  const rows = listWorkflowItems(store, run.id)
  const batchStatus = workflowRunBatchStatus(store, run.id)
  const items = rows.map((row) => {
    const live = liveItemDetailOf(store, task.projectId, run.id, row.itemId, deps)
    return {
      itemId: row.itemId,
      state: row.state,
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
  return {
    taskId: task.id,
    runId: run.id,
    requestId: run.requestId,
    kitId: run.kitId,
    kitVersion: run.kitVersion,
    revision: run.revision,
    batchStatus,
    cancelled: run.cancelRequestedAt !== null,
    source: local ? 'memory' : 'stored',
    items,
    completedCount: items.filter((item) => item.state === 'completed').length,
    failedCount: items.filter((item) => item.state === 'failed').length,
    blockedCount: items.filter(
      (item) => item.state === 'waiting_review' || item.state === 'needs_review'
    ).length,
    candidates,
    availableActions: availableActionsOf(run.id, batchStatus, items, local)
  }
}
