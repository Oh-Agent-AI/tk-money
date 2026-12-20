/**
 * 05D D4：工作流任务详情面板的视图模型（规格 §6「界面最小交付」）。
 *
 * 纯函数：从宿主的只读状态视图（WorkflowTaskStatusView）推导面板上的汇总行、
 * 条目行、回执行、候选行与按钮集合。词汇与宿主一致；「库里的投影」如实写未知，
 * 不把 null（未知）渲染成「没有」。按钮集合等于宿主给的 availableActions——
 * 界面不放行宿主会拒绝的动作，点击后宿主还会再校验一遍。
 * 「提取为模板」属 M2、临时流程属 M1：这里都不出现。
 * 05D D4 复审修正：审批停靠点上的决定在确认卡上做（D4-01）——面板如实显示卡的状态与人的决定
 * 有没有应用到运行；批次没到终态时面板要跟着后台变化刷新（D4-03），这里给出轮询判定。
 */
import type {
  WorkflowTaskActionInput,
  WorkflowTaskActionView,
  WorkflowTaskStatusView
} from '@shared/workflow-view-contracts'

/** 批次状态的界面措辞；与管家工具输出的口径一致（取消中不是已取消）。 */
export function workflowBatchStatusLabel(status: WorkflowTaskStatusView['batchStatus']): string {
  switch (status) {
    case 'running':
      return '推进中'
    case 'paused':
      return '停在审批：等待决定，没有新的派工'
    case 'cancelling':
      return '取消中：还有在途调用，尚未停止'
    case 'needs_review':
      return '待处理：有条目缺必需产物，等人工处理'
    case 'succeeded':
      return '全部完成'
    case 'partial':
      return '部分成功（终态）'
    case 'failed':
      return '全部失败'
    case 'cancelled':
      return '已取消（保留成功项与费用）'
  }
}

const ITEM_STATE_LABEL: Record<WorkflowTaskStatusView['items'][number]['state'], string> = {
  running: '推进中',
  waiting_review: '停在审批',
  needs_review: '缺必需产物',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  missing: '记录缺失'
}

const CANDIDATE_HEADING: Record<WorkflowTaskStatusView['candidateStage'], string> = {
  pending_review: '产物候选（待验收）',
  accepted: '产物候选（已签收）',
  returned: '产物候选（已退回，待返工更新）',
  not_in_review: '产物候选（尚未进入验收）'
}

/** 面板上的一个按钮：动作原样带着，点击时按它组装宿主入参。 */
export interface WorkflowRunButtonView {
  readonly action: WorkflowTaskActionView
  readonly label: string
}

export interface WorkflowRunPanelView {
  /** 汇总行：修订、分母、成功、失败、阻塞与批次状态。 */
  readonly summaryLine: string
  /** 数据来源的如实说明：实时投影 vs 库里的投影（未知不是没有）。 */
  readonly sourceNote: string
  /** 每个冻结条目一行：条目、状态、回执未知数。 */
  readonly itemLines: readonly string[]
  /** 回执区：未决调用（结果不明、费用未知）与推进次数；库里投影如实写未知。 */
  readonly receiptLines: readonly string[]
  /** 候选与版本（D3）：条目 × 输出键 → 资产版本与摘要。 */
  readonly candidateLines: readonly string[]
  /** 候选区标题：按任务真实验收状态变化（待验收 / 已签收 / 已退回 / 尚未进入验收），不固定写待验收。 */
  readonly candidateHeading: string
  readonly buttons: readonly WorkflowRunButtonView[]
}

export function workflowRunPanelViewOf(
  view: WorkflowTaskStatusView
): WorkflowRunPanelView {
  const missing = [...new Set(view.missingItemIds)]
  const extra = [...new Set(view.extraItemIds)]
  const itemLines = [
    ...view.items.map((item) => {
      if (item.state === 'missing') {
        return `${item.itemId}：记录缺失（冻结清单内条目，库中无记录，不计入完成）`
      }
      const decision = item.pendingDecision
        ? `（等决定：步骤 ${item.pendingDecision.stepId}，可选动作 ${item.pendingDecision.actions.join('/')}，${decisionConfirmationLabel(item.pendingDecision)}）`
        : ''
      const failure = item.error ? `（原因：${item.error}）` : ''
      return `${item.itemId}：${ITEM_STATE_LABEL[item.state]}${decision}${failure}`
    }),
    ...extra.map(
      (itemId) => `${itemId}：清单外/重复条目（不在冻结清单中或有重复记录，不计入完成）`
    )
  ]
  const receiptLines = view.items.map((item) => {
    if (item.state === 'missing') return `${item.itemId}：条目记录缺失，回执状态未知`
    // null 是「库里的投影，未知」，不是「没有」：如实写未知
    const unresolved =
      item.unresolvedCalls === null ? '未知（库里的投影）' : `${item.unresolvedCalls} 笔未决`
    const drives = item.drives === null ? '未知' : `${item.drives} 次`
    return `${item.itemId}：未决调用 ${unresolved}；推进 ${drives}`
  })
  const candidateLines = view.candidates.map((candidate) => {
    const asset =
      candidate.assetId !== null && candidate.assetVersion !== null
        ? `${candidate.assetId}（v${candidate.assetVersion}）`
        : '尚未登记资产（可幂等重试登记）'
    return `${candidate.itemId} / ${candidate.outputKey} → ${asset} · 摘要 ${candidate.sha256.slice(0, 12)}`
  })

  // FIX-04：分母永远是冻结清单 declaredCount。覆盖不完整时绝不输出「全部完成」标签，列出缺失/多出 ID。
  const summaryLine = view.coverageOk
    ? `修订 ${view.revision} · 清单 ${view.declaredCount} 条 · ` +
      `成功 ${view.completedCount} / 失败 ${view.failedCount} / 阻塞 ${view.blockedCount} · ` +
      `${workflowBatchStatusLabel(view.batchStatus)}` +
      (view.cancelled ? ' · 已登记取消意图' : '')
    : [
        `修订 ${view.revision}`,
        `冻结清单 ${view.declaredCount} 条（落库 ${view.storedCount} 条）`,
        `已完成 ${view.completedCount}/${view.declaredCount}（成功 ${view.completedCount} / 失败 ${view.failedCount} / 阻塞 ${view.blockedCount}）`,
        missing.length > 0 ? `缺少 ${missing.length} 项：${missing.join('、')}` : '条目集合与冻结清单不一致',
        ...(extra.length > 0 ? [`清单外/重复 ${extra.length} 项：${extra.join('、')}`] : []),
        '覆盖不完整，不可整批签收',
        ...(view.cancelled ? ['已登记取消意图'] : [])
      ].join(' · ')

  return {
    summaryLine,
    sourceNote:
      view.source === 'memory'
        ? '本实例正在推进，回执与推进次数是实时数。'
        : '这是库里的投影：本实例看不到它的图线程与回执账本，未决调用与推进次数未知。',
    itemLines,
    receiptLines,
    candidateLines,
    candidateHeading: CANDIDATE_HEADING[view.candidateStage],
    buttons: view.availableActions.map((action) => ({ action, label: action.label }))
  }
}

/** 批次到了终态就不再变化：这些状态不再轮询。 */
const TERMINAL_BATCH_STATUSES: ReadonlySet<WorkflowTaskStatusView['batchStatus']> = new Set([
  'succeeded',
  'partial',
  'failed',
  'cancelled'
])

/** 面板轮询的间隔：轻量只读查询，比任务详情的运行列表轮询慢。 */
export const WORKFLOW_STATUS_POLL_MS = 3000

/** 终态但冻结清单覆盖异常时只低频复查；手动刷新不受这个间隔限制。 */
export const WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS = 30_000

export function workflowStatusPollIntervalMs(view: WorkflowTaskStatusView | null | undefined): number | null {
  if (view === null || view === undefined) return null
  if (!TERMINAL_BATCH_STATUSES.has(view.batchStatus)) return WORKFLOW_STATUS_POLL_MS
  return view.coverageOk ? null : WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS
}

export function shouldPollWorkflowStatus(view: WorkflowTaskStatusView | null | undefined): boolean {
  return workflowStatusPollIntervalMs(view) !== null
}

/** 连着来的会话状态推送合并成一次重拉。 */
export const WORKFLOW_STATUS_EVENT_DEBOUNCE_MS = 300

/** 待审条目的确认卡状态（05D D4 复审修正 D4-01）：人裁决了没有，如实写。 */
export function decisionConfirmationLabel(
  decision: WorkflowTaskStatusView['items'][number]['pendingDecision']
): string {
  if (!decision) return ''
  if (decision.approvalId === null) return '确认卡还没有生成'
  switch (decision.approvalStatus) {
    case 'pending':
      return `确认卡 ${decision.approvalId}：等你裁决`
    case 'approved':
      return `确认卡 ${decision.approvalId}：你已批准`
    case 'rejected':
      return `确认卡 ${decision.approvalId}：你已驳回`
    case 'invalidated':
      return `确认卡 ${decision.approvalId}：已失效（停靠点变了，按新的待审内容重新确认）`
    default:
      return ''
  }
}

/** 按宿主给的动作视图组装入参；修订取自状态视图，宿主拒绝过期界面上的动作（复审修正 D4-02）。 */
export function workflowActionInputOf(
  taskId: string,
  revision: number,
  action: WorkflowTaskActionView
): WorkflowTaskActionInput {
  if (action.kind === 'cancel') {
    return { kind: 'cancel', taskId, runId: action.runId, revision }
  }
  if (action.kind === 'retry') {
    return { kind: 'retry', taskId, runId: action.runId, itemId: action.itemId, revision }
  }
  return {
    kind: 'decision',
    taskId,
    runId: action.runId,
    itemId: action.itemId,
    approvalId: action.approvalId,
    revision
  }
}
