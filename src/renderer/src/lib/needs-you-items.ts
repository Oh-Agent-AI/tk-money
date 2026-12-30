import type {
  AccountTrack,
  AgentRole,
  Approval,
  ApprovalKind,
  ExecutorCapability,
  ReviewTaskInput,
  Sku,
  Task,
  WorkbenchSummary
} from '@shared/contracts'
import {
  MANAGER_DECISION_APPROVAL_KIND,
  parseManagerDecisionApprovalPayload
} from '@shared/manager-decision-contracts'

export type NeedsYouKind = 'approval' | 'blocked' | 'failed' | 'review'

export type NeedsYouUrgency = 'urgent' | 'normal'

export type NeedsYouActionVariant = 'primary' | 'danger' | 'default'

export type NeedsYouWaitingOn = 'human' | 'external'

export interface NeedsYouAction {
  label: string
  variant: NeedsYouActionVariant
  recommended: boolean
  act: (payload?: string) => void | Promise<unknown>
}

export interface NeedsYouItem {
  id: string
  kind: NeedsYouKind
  urgency: NeedsYouUrgency
  title: string
  summary: string
  createdAt: string
  taskId: string | null
  accountLabel: string | null
  skuLabel: string | null
  badges: string[]
  waitingOn: NeedsYouWaitingOn | null
  artifactId: string | null
  screenshotPath: string | null
  keyResultImpact: string | null
  actions: NeedsYouAction[]
}

export const NEEDS_YOU_KIND_LABEL: Record<NeedsYouKind, string> = {
  approval: '待审批',
  blocked: '阻塞 · 需补素材',
  failed: '执行失败',
  review: '待验收'
}

const APPROVAL_KIND_LABEL: Record<ApprovalKind, string> = {
  publish_confirm: '发布前人工确认',
  stage_transition: '账号阶段跃迁',
  budget_override: '预算超限放行',
  captcha_or_2fa: '验证码 / 二次验证',
  first_spend: '首次投流放行',
  workflow_decision: '工作流审批',
  manager_decision: '管家决策'
}

const AGENT_ROLE_LABEL: Record<AgentRole, string> = {
  coordinator: '总控',
  research: '爆款研究',
  creative: '创意编导',
  compliance: '合规风控',
  channel_tiktok: 'TikTok 渠道',
  channel_youtube: 'YT Shorts',
  channel_x: 'X',
  channel_xiaohongshu: '小红书',
  channel_discourse: 'Discourse',
  growth_analyst: '增长复盘'
}

const FOOTAGE_PATTERN = /素材|实拍|footage|槽位/i

export interface NeedsYouStoreActions {
  resolveApproval: (
    id: string,
    decision: 'approved' | 'rejected' | 'invalidated' | 'resolved',
    note?: string,
    /** 管家决策卡：选中的选项 key；其它审批卡不传 */
    action?: string
  ) => Promise<void>
  selectTask: (taskId: string | null) => void
  runTaskExecutor: (
    taskId: string,
    options?: { triggeredBy?: string }
  ) => Promise<unknown>
  reviewTask: (input: ReviewTaskInput) => Promise<unknown>
  setPrimaryView: (view: 'studio') => void
}

export interface NeedsYouItemsInput {
  workbench: Pick<
    WorkbenchSummary,
    'pendingApprovals' | 'blockedTasks' | 'failedTasks' | 'reviewTasks'
  > | null
  accounts: AccountTrack[]
  skus: Sku[]
  executorCapabilities: ExecutorCapability[]
  runningTaskIds: Record<string, boolean>
  actions: NeedsYouStoreActions
}

function recencyMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? 0 : ms
}

export function formatNeedsYouTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

function trimmedOr(value: string | null, fallback: string): string {
  const t = value?.trim()
  return t ? t : fallback
}

// 紧急判定（对照调整文档 §4.3）：验证码 / 2FA 卡住登录会话须即时提醒；
// P0 任务与重试后仍失败（连续失败）同样视为紧急，其余并入日报。
function approvalUrgency(appr: Approval): NeedsYouUrgency {
  return appr.kind === 'captcha_or_2fa' ? 'urgent' : 'normal'
}

function taskUrgency(task: Task, retrySensitive: boolean): NeedsYouUrgency {
  if (task.priority === 'P0') return 'urgent'
  if (retrySensitive && task.retryCount > 0) return 'urgent'
  return 'normal'
}

function approvalToItem(
  appr: Approval,
  accountLabelById: Map<string, string>,
  actions: NeedsYouStoreActions
): NeedsYouItem {
  if (appr.kind === MANAGER_DECISION_APPROVAL_KIND) {
    const decision = parseManagerDecisionApprovalPayload(appr.payloadJson)
    const itemActions: NeedsYouAction[] = (decision?.options ?? []).map((option) => ({
      label: option.label,
      variant: option.recommended ? 'primary' : 'default',
      recommended: option.recommended === true,
      act: (note) => actions.resolveApproval(appr.id, 'resolved', note, option.key)
    }))
    if (appr.taskId) {
      const taskId = appr.taskId
      itemActions.push({
        label: '查看关联任务',
        variant: 'default',
        recommended: false,
        act: () => actions.selectTask(taskId)
      })
    }
    return {
      id: `approval:${appr.id}`,
      kind: 'approval',
      urgency: 'normal',
      title: appr.title,
      summary: trimmedOr(decision?.detail ?? appr.detail, '请选择一项'),
      createdAt: appr.createdAt,
      taskId: appr.taskId,
      accountLabel: appr.accountTrackId
        ? accountLabelById.get(appr.accountTrackId) ?? null
        : null,
      skuLabel: null,
      badges: [APPROVAL_KIND_LABEL[appr.kind]],
      waitingOn: null,
      artifactId: appr.artifactId,
      screenshotPath: appr.screenshotPath,
      keyResultImpact: null,
      actions: itemActions
    }
  }
  const itemActions: NeedsYouAction[] = [
    {
      label: '批准放行',
      variant: 'primary',
      recommended: true,
      act: (note) => actions.resolveApproval(appr.id, 'approved', note)
    },
    {
      label: '驳回',
      variant: 'danger',
      recommended: false,
      act: (note) => actions.resolveApproval(appr.id, 'rejected', note)
    }
  ]
  if (appr.taskId) {
    const taskId = appr.taskId
    itemActions.push({
      label: '查看关联任务',
      variant: 'default',
      recommended: false,
      act: () => actions.selectTask(taskId)
    })
  }
  return {
    id: `approval:${appr.id}`,
    kind: 'approval',
    urgency: approvalUrgency(appr),
    title: appr.title,
    summary: trimmedOr(appr.detail, '请确认后选择批准或驳回'),
    createdAt: appr.createdAt,
    taskId: appr.taskId,
    accountLabel: appr.accountTrackId
      ? accountLabelById.get(appr.accountTrackId) ?? null
      : null,
    skuLabel: null,
    badges: [APPROVAL_KIND_LABEL[appr.kind]],
    waitingOn: null,
    artifactId: appr.artifactId,
    screenshotPath: appr.screenshotPath,
    keyResultImpact: null,
    actions: itemActions
  }
}

function blockedTaskToItem(
  task: Task,
  accountLabelById: Map<string, string>,
  skuLabelById: Map<string, string>,
  actions: NeedsYouStoreActions
): NeedsYouItem {
  // needs_you 状态等待人工；仅带阻塞原因的任务仍在跑或排队，等的是外部条件（如补素材）
  const waitingOn: NeedsYouWaitingOn =
    task.status === 'needs_you' ? 'human' : 'external'
  const itemActions: NeedsYouAction[] = []
  if (FOOTAGE_PATTERN.test(task.blockedReason ?? '')) {
    itemActions.push({
      label: '去素材工坊',
      variant: 'default',
      recommended: false,
      act: () => actions.setPrimaryView('studio')
    })
  }
  itemActions.push({
    label: '打开处理',
    variant: 'primary',
    recommended: true,
    act: () => actions.selectTask(task.id)
  })
  return {
    id: `blocked:${task.id}`,
    kind: 'blocked',
    urgency: taskUrgency(task, false),
    title: task.title,
    summary: trimmedOr(task.blockedReason, '任务被标记为等待人工处理'),
    createdAt: task.updatedAt,
    taskId: task.id,
    accountLabel: task.accountTrackId
      ? accountLabelById.get(task.accountTrackId) ?? null
      : null,
    skuLabel: task.skuId ? skuLabelById.get(task.skuId) ?? null : null,
    badges: [
      task.priority,
      ...(task.isDemo ? ['示例'] : [])
    ],
    waitingOn,
    artifactId: task.targetArtifactId,
    screenshotPath: null,
    keyResultImpact: null,
    actions: itemActions
  }
}

function failedTaskToItem(
  task: Task,
  accountLabelById: Map<string, string>,
  skuLabelById: Map<string, string>,
  capabilityByRole: Map<AgentRole, ExecutorCapability>,
  actions: NeedsYouStoreActions
): NeedsYouItem {
  const cap = capabilityByRole.get(task.agentRole)
  const canRetry = Boolean(cap?.supported && cap?.supportsRetry)
  const itemActions: NeedsYouAction[] = []
  if (canRetry) {
    itemActions.push({
      label: '重试执行',
      variant: 'primary',
      recommended: true,
      act: () =>
        actions.runTaskExecutor(task.id, { triggeredBy: 'workbench_retry' })
    })
  }
  itemActions.push({
    label: '查看与重试',
    variant: canRetry ? 'default' : 'primary',
    recommended: !canRetry,
    act: () => actions.selectTask(task.id)
  })
  return {
    id: `failed:${task.id}`,
    kind: 'failed',
    urgency: taskUrgency(task, true),
    title: task.title,
    summary: trimmedOr(
      task.errorMessage,
      '最近一次执行返回异常，请打开详情查看运行日志'
    ),
    createdAt: task.updatedAt,
    taskId: task.id,
    accountLabel: task.accountTrackId
      ? accountLabelById.get(task.accountTrackId) ?? null
      : null,
    skuLabel: task.skuId ? skuLabelById.get(task.skuId) ?? null : null,
    badges: [
      AGENT_ROLE_LABEL[task.agentRole],
      `已重试 ${task.retryCount} 次`,
      ...(task.isDemo ? ['示例'] : [])
    ],
    waitingOn: null,
    artifactId: task.targetArtifactId,
    screenshotPath: null,
    keyResultImpact: null,
    actions: itemActions
  }
}

export function shouldParseReviewActionFeedback(result: unknown): boolean {
  return result !== undefined
}

/**
 * 审查 FIX-01 / FIX-03：关注区执行验收/退回后的反馈判定。
 * applied = 宿主已受理该验收决定（可清掉输入框草稿）；applied = false 表示宿主拒绝了本次决定
 * （例如旧窗口候选版本已变），调用方保留草稿让用户能针对新版本重新提交。
 */
export function reviewActionFeedbackOf(
  result: unknown,
  storeError?: string | null
): { applied: boolean; tone: 'success' | 'warning' | 'error'; text: string } {
  if (result && typeof result === 'object' && 'receipt' in result) {
    const receipt = (result as { receipt?: unknown }).receipt
    if (receipt && typeof receipt === 'object' && 'message' in receipt) {
      const r = receipt as { rework?: string; decision?: string; message: string }
      const tone =
        r.decision === 'approve' || r.rework === 'started'
          ? 'success'
          : r.rework === 'start_failed'
            ? 'error'
            : 'warning'
      return { applied: true, tone, text: r.message }
    }
  }
  return {
    applied: false,
    tone: 'error',
    text: storeError?.trim() || '操作未生效，候选版本或任务状态可能已变化，请刷新后重试'
  }
}

function reviewTaskToItem(
  task: Task,
  accountLabelById: Map<string, string>,
  skuLabelById: Map<string, string>,
  actions: NeedsYouStoreActions
): NeedsYouItem {
  return {
    id: `review:${task.id}`,
    kind: 'review',
    urgency: taskUrgency(task, false),
    title: task.title,
    summary: task.outputSummary?.trim()
      ? task.outputSummary.trim()
      : `预期交付物：${task.deliverable || '见任务详情'}`,
    createdAt: task.updatedAt,
    taskId: task.id,
    accountLabel: task.accountTrackId
      ? accountLabelById.get(task.accountTrackId) ?? null
      : null,
    skuLabel: task.skuId ? skuLabelById.get(task.skuId) ?? null : null,
    badges: [task.priority, ...(task.isDemo ? ['示例'] : [])],
    waitingOn: null,
    artifactId: task.targetArtifactId,
    screenshotPath: null,
    keyResultImpact: null,
    actions: [
      {
        label: '验收通过',
        variant: 'primary',
        recommended: true,
        act: (feedback) =>
          actions.reviewTask({
            taskId: task.id,
            decision: 'approve',
            feedback: feedback?.trim() || undefined,
            actor: 'user',
            // V1.5-02 AT43：审批绑定候选版本——带上列表项显示的候选，返工换了候选时宿主拒绝旧审批签收新产物
            candidateArtifactId: task.targetArtifactId
          })
      },
      {
        label: '退回',
        variant: 'danger',
        recommended: false,
        act: (reason) =>
          actions.reviewTask({
            taskId: task.id,
            decision: 'reject',
            feedback: reason?.trim() || undefined,
            actor: 'user',
            // FIX-01：退回同样绑定列表项所见的候选版本；旧窗口针对 A 的迟到退回不得作用于 B
            candidateArtifactId: task.targetArtifactId
          })
      },
      {
        label: '打开处理',
        variant: 'default',
        recommended: false,
        act: () => actions.selectTask(task.id)
      }
    ]
  }
}

export function buildNeedsYouItems(input: NeedsYouItemsInput): NeedsYouItem[] {
  const accountLabelById = new Map(input.accounts.map((a) => [a.id, a.name]))
  const skuLabelById = new Map(input.skus.map((s) => [s.id, s.code]))
  const capabilityByRole = new Map(
    input.executorCapabilities.map((c) => [c.agentRole, c])
  )
  const workbench = input.workbench

  return [
    ...(workbench?.pendingApprovals ?? []).map((appr) =>
      approvalToItem(appr, accountLabelById, input.actions)
    ),
    ...(workbench?.blockedTasks ?? []).map((task) =>
      blockedTaskToItem(task, accountLabelById, skuLabelById, input.actions)
    ),
    ...(workbench?.failedTasks ?? []).map((task) =>
      failedTaskToItem(
        task,
        accountLabelById,
        skuLabelById,
        capabilityByRole,
        input.actions
      )
    ),
    ...(workbench?.reviewTasks ?? []).map((task) =>
      reviewTaskToItem(task, accountLabelById, skuLabelById, input.actions)
    )
  ]
}

export function groupNeedsYouItems(items: NeedsYouItem[]): {
  urgent: NeedsYouItem[]
  normal: NeedsYouItem[]
} {
  const byRecencyDesc = (a: NeedsYouItem, b: NeedsYouItem) =>
    recencyMs(b.createdAt) - recencyMs(a.createdAt)
  return {
    urgent: items
      .filter((item) => item.urgency === 'urgent')
      .sort(byRecencyDesc),
    normal: items
      .filter((item) => item.urgency === 'normal')
      .sort(byRecencyDesc)
  }
}
