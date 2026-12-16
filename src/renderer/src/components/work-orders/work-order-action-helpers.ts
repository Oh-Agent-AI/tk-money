/**
 * R4 M6-B 工单 CEO 写操作纯函数 helper。
 *
 * 只做：从详情事实列出可用动作与前提、二次确认所需的影响预览、表单校验与请求体构造、
 * 宿主错误到可操作提示的映射、成功回执到可见文案的映射。
 * 不访问 window / DOM，也不重新实现验收判定 —— 所有闸门仍由宿主 closeOrder / confirmOrder /
 * transitionWorkOrder 在事务内重新判定。
 */
import type {
  WorkOrderAcceptanceVerdict,
  WorkOrderEvaluation,
  WorkOrderState
} from '@shared/work-order-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  WORK_ORDER_REASON_REQUIRED_TRANSITION_ACTIONS,
  type WorkOrderCeoTransitionAction,
  type WorkOrderCloseRequest,
  type WorkOrderCloseResult,
  type WorkOrderConfirmRequest,
  type WorkOrderConfirmResult,
  type WorkOrderResolveBlockerRequest,
  type WorkOrderTransitionRequest,
  type WorkOrderTransitionResult
} from '@shared/work-order-action-contracts'
import type {
  WorkOrderBlocker,
  WorkOrderBlockerKind,
  WorkOrderBlockerResolutionKind
} from '@shared/work-order-blockers-contracts'
import {
  WORK_ORDER_OUTCOME_LABEL,
  WORK_ORDER_RESULT_STATUS_LABEL,
  WORK_ORDER_STATE_LABEL,
  WORK_ORDER_VERDICT_LABEL,
  formatWorkOrderHash,
  formatWorkOrderTarget,
  formatWorkOrderValue
} from './work-order-helpers'

export type WorkOrderCeoActionKind = 'confirm' | 'close_achieved' | 'close_actual' | 'transition'

export interface WorkOrderCeoActionDescriptor {
  id: string
  kind: WorkOrderCeoActionKind
  transitionAction?: WorkOrderCeoTransitionAction
  label: string
  tone: 'primary' | 'default' | 'danger'
  available: boolean
  unavailableReason: string | null
}

export const WORK_ORDER_TRANSITION_LABEL: Record<WorkOrderCeoTransitionAction, string> = {
  start_review: '发起待验收',
  pause: '暂停工单',
  resume: '恢复执行',
  cancel: '取消工单',
  reopen: '重新开启',
  return_for_rework: '退回补做'
}

export function workOrderTransitionActionId(action: WorkOrderCeoTransitionAction): string {
  return 'transition:' + action
}

function allowedTransitionActions(state: WorkOrderState): WorkOrderCeoTransitionAction[] {
  switch (state) {
    case 'pending_confirmation':
      return ['cancel']
    case 'active':
      return ['start_review', 'pause', 'cancel']
    case 'paused':
      return ['resume', 'cancel']
    case 'in_review':
      return ['return_for_rework', 'cancel']
    case 'closed':
    case 'cancelled':
      return ['reopen']
    default:
      return []
  }
}

/** 只读评估下签收 achieved 仍缺的条件（不含权限/成本核对，它们由界面复选框确认后交宿主复判）。 */
export function getAchievedCloseBlockers(detail: WorkOrderDetailView): string[] {
  const summary = detail.summary
  if (summary.state !== 'in_review') return ['只有待验收（in_review）状态可以签收结案。']
  const progress = summary.progress
  if (!progress) return ['尚无已确认基线，不能签收。']
  const blockers: string[] = []
  for (const issue of progress.issues) {
    if (issue.code === 'CHECKS_INCOMPLETE') continue
    blockers.push(issue.condition ? `条件 ${issue.condition}：${issue.message}` : issue.message)
  }
  if (blockers.length === 0 && progress.outcome !== 'achieved') {
    blockers.push(`当前评估为「${WORK_ORDER_OUTCOME_LABEL[progress.outcome]}」，必需条件没有全部通过。`)
  }
  return blockers
}

/** 只读摘要里可选的『按实际结果结案』结论（不含 achieved）。最终仍由 closeOrder 用新评估复判。 */
export function getWorkOrderActualCloseVerdicts(detail: WorkOrderDetailView): WorkOrderAcceptanceVerdict[] {
  if (detail.summary.state !== 'in_review') return []
  const progress = detail.summary.progress
  if (!progress) return []
  return progress.closableVerdicts.filter((verdict) => verdict !== 'achieved')
}

/** 从详情事实列出当前状态下可考虑的 CEO 写操作；不可用的带回原因（界面会禁用并显示）。 */
export function listWorkOrderCeoActions(detail: WorkOrderDetailView): WorkOrderCeoActionDescriptor[] {
  const summary = detail.summary
  const actions: WorkOrderCeoActionDescriptor[] = []
  const pushTransition = (action: WorkOrderCeoTransitionAction): void => {
    actions.push({
      id: workOrderTransitionActionId(action),
      kind: 'transition',
      transitionAction: action,
      label: WORK_ORDER_TRANSITION_LABEL[action],
      tone: action === 'cancel' ? 'danger' : action === 'start_review' ? 'primary' : 'default',
      available: true,
      unavailableReason: null
    })
  }

  if (summary.pendingProposal) {
    const target = summary.pendingProposal.targetBaselineVersion
    const confirmableState = summary.state === 'pending_confirmation' || summary.state === 'active'
    actions.push({
      id: 'confirm',
      kind: 'confirm',
      label:
        summary.baselineVersion > 0
          ? `确认基线改版提案 v${target}`
          : `确认基线提案 v${target}`,
      tone: 'primary',
      available: confirmableState,
      unavailableReason: confirmableState ? null : '当前工单状态不能确认该提案，请刷新详情。'
    })
  }

  for (const action of allowedTransitionActions(summary.state)) pushTransition(action)

  if (summary.state === 'in_review') {
    const blockers = getAchievedCloseBlockers(detail)
    actions.unshift({
      id: 'close_achieved',
      kind: 'close_achieved',
      label: '签收 · 已达成',
      tone: 'primary',
      available: blockers.length === 0,
      unavailableReason: blockers.length === 0 ? null : blockers.join('；')
    })
    const actualVerdicts = getWorkOrderActualCloseVerdicts(detail)
    actions.splice(1, 0, {
      id: 'close_actual',
      kind: 'close_actual',
      label: '按实际结果结案',
      tone: 'default',
      available: actualVerdicts.length > 0,
      unavailableReason:
        actualVerdicts.length > 0 ? null : '当前评估没有可选的按实际结果结案结论，请刷新详情。'
    })
  }

  return actions
}

export interface WorkOrderActionDraftConfirm {
  kind: 'confirm'
}
export interface WorkOrderActionDraftCloseAchieved {
  kind: 'close_achieved'
  permissionsVerified: boolean
  costsVerified: boolean
  note: string
}
export interface WorkOrderActionDraftCloseActual {
  kind: 'close_actual'
  verdict: WorkOrderAcceptanceVerdict
  reason: string
}
export interface WorkOrderActionDraftTransition {
  kind: 'transition'
  action: WorkOrderCeoTransitionAction
  reason: string
}
export type WorkOrderActionDraft =
  | WorkOrderActionDraftConfirm
  | WorkOrderActionDraftCloseAchieved
  | WorkOrderActionDraftCloseActual
  | WorkOrderActionDraftTransition

export function doesWorkOrderTransitionNeedReason(action: WorkOrderCeoTransitionAction): boolean {
  return WORK_ORDER_REASON_REQUIRED_TRANSITION_ACTIONS.includes(action)
}

/** 提交前的前端校验；返回空数组才可提交。宿主仍会按当前版本重新判定。 */
export function validateWorkOrderActionDraft(
  detail: WorkOrderDetailView,
  draft: WorkOrderActionDraft
): string[] {
  const summary = detail.summary
  const errors: string[] = []
  if (draft.kind === 'confirm') {
    if (!summary.pendingProposal) errors.push('当前工单没有待确认提案，请刷新详情。')
    else if (summary.state !== 'pending_confirmation' && summary.state !== 'active') {
      errors.push('当前工单状态不能确认该提案，请刷新详情。')
    }
    return errors
  }
  if (draft.kind === 'close_achieved' || draft.kind === 'close_actual') {
    if (summary.state !== 'in_review') errors.push('只有待验收（in_review）状态可以签收结案。')
  }
  if (draft.kind === 'close_achieved') {
    errors.push(...getAchievedCloseBlockers(detail))
    if (!draft.permissionsVerified || !draft.costsVerified) {
      errors.push('签收已达成前必须勾选「已核对权限与授权」和「已核对成本」两项。')
    }
  }
  if (draft.kind === 'close_actual') {
    if (!getWorkOrderActualCloseVerdicts(detail).includes(draft.verdict)) {
      errors.push('当前证据不支持所选结案结论，请刷新详情后重选。')
    }
    if (draft.reason.trim() === '') errors.push('按实际结果结案必须填写理由。')
  }
  if (draft.kind === 'transition') {
    if (!allowedTransitionActions(summary.state).includes(draft.action)) {
      errors.push('当前状态不允许此操作，请刷新详情。')
    }
    if (doesWorkOrderTransitionNeedReason(draft.action) && draft.reason.trim() === '') {
      errors.push(WORK_ORDER_TRANSITION_LABEL[draft.action] + ' 必须填写理由。')
    }
  }
  return errors
}

export function createWorkOrderRequestId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return 'wo-confirm-' + cryptoApi.randomUUID()
  }
  return 'wo-confirm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
}

export function buildWorkOrderConfirmRequest(
  detail: WorkOrderDetailView,
  requestId: string
): WorkOrderConfirmRequest {
  const proposal = detail.summary.pendingProposal
  if (!proposal) throw new Error('当前工单没有待确认提案')
  return {
    projectId: detail.projectId,
    orderId: detail.orderId,
    proposalId: proposal.id,
    expectedRevision: detail.summary.revision,
    requestId,
    actor: 'user'
  }
}

export function buildWorkOrderCloseRequest(
  detail: WorkOrderDetailView,
  draft: WorkOrderActionDraftCloseAchieved | WorkOrderActionDraftCloseActual
): WorkOrderCloseRequest {
  if (draft.kind === 'close_achieved') {
    const note = draft.note.trim()
    return {
      projectId: detail.projectId,
      orderId: detail.orderId,
      expectedRevision: detail.summary.revision,
      verdict: 'achieved',
      reason: note === '' ? null : note,
      checks: {
        permissionsVerified: draft.permissionsVerified,
        costsVerified: draft.costsVerified,
        note: note === '' ? null : note
      },
      actor: 'user'
    }
  }
  return {
    projectId: detail.projectId,
    orderId: detail.orderId,
    expectedRevision: detail.summary.revision,
    verdict: draft.verdict,
    reason: draft.reason.trim(),
    actor: 'user'
  }
}

export function buildWorkOrderTransitionRequest(
  detail: WorkOrderDetailView,
  draft: WorkOrderActionDraftTransition
): WorkOrderTransitionRequest {
  const reason = draft.reason.trim()
  return {
    projectId: detail.projectId,
    orderId: detail.orderId,
    expectedRevision: detail.summary.revision,
    action: draft.action,
    reason: reason === '' ? null : reason,
    actor: 'user'
  }
}

export interface WorkOrderActionImpactCriterion {
  criterionId: string
  statement: string
  required: boolean
  detail: string
}

export interface WorkOrderActionPreview {
  dialogTitle: string
  objectLine: string
  versionLine: string
  impactSummary: string
  criteria: WorkOrderActionImpactCriterion[]
  requiresReason: boolean
  reasonLabel: string | null
  achievedChecklistRequired: boolean
  blockers: string[]
}

function criterionRowsFromProgress(progress: WorkOrderEvaluation | null): WorkOrderActionImpactCriterion[] {
  if (!progress) return []
  return progress.results
    .slice()
    .sort((a, b) => Number(b.required) - Number(a.required))
    .map((result) => ({
      criterionId: result.criterionId,
      statement: result.statement,
      required: result.required,
      detail:
        WORK_ORDER_RESULT_STATUS_LABEL[result.status] +
        ' · 实际 ' +
        formatWorkOrderValue(result.actualValue, result.unit)
    }))
}

/** 二次确认面板要展示的：当前版本、对象、受影响条件/对象与所需填写项。 */
export function buildWorkOrderActionPreview(
  detail: WorkOrderDetailView,
  action: Pick<WorkOrderCeoActionDescriptor, 'kind' | 'transitionAction'>
): WorkOrderActionPreview {
  const summary = detail.summary
  const objectLine = `对象：${summary.title}（工单 ${summary.orderId}）· 负责人 ${summary.ownerId}`
  const versionLine = `当前修订 r${summary.revision} · 基线 v${summary.baselineVersion} · ${WORK_ORDER_STATE_LABEL[summary.state]}`
  let dialogTitle = ''
  let impactSummary = ''
  let criteria: WorkOrderActionImpactCriterion[] = []
  let requiresReason = false
  let reasonLabel: string | null = null
  let achievedChecklistRequired = false
  let blockers: string[] = []

  if (action.kind === 'confirm') {
    const proposal = summary.pendingProposal
    const target = proposal?.targetBaselineVersion ?? summary.baselineVersion + 1
    dialogTitle = `确认基线提案 v${target}`
    const list = proposal?.content.criteria ?? []
    const requiredCount = list.filter((criterion) => criterion.required).length
    impactSummary = `确认后该提案成为基线 v${target}，写入 ${list.length} 条验收条件（必需 ${requiredCount}）。旧待确认提案将被取代，基线一旦确认不可改写。`
    criteria = list
      .slice()
      .sort((a, b) => Number(b.required) - Number(a.required))
      .map((criterion) => ({
        criterionId: criterion.id,
        statement: criterion.statement,
        required: criterion.required,
        detail: formatWorkOrderTarget(criterion.target)
      }))
    if (!proposal) blockers = ['当前工单没有待确认提案，请刷新详情。']
  } else if (action.kind === 'close_achieved') {
    dialogTitle = '签收并结案：已达成'
    impactSummary =
      '结案后工单变为已结案，写入不可改写的验收快照；必需条件必须全部有通过证据，并完成权限与成本核对。'
    criteria = criterionRowsFromProgress(summary.progress)
    achievedChecklistRequired = true
    requiresReason = false
    reasonLabel = '备注（可选）'
    blockers = getAchievedCloseBlockers(detail)
  } else if (action.kind === 'close_actual') {
    dialogTitle = '按实际结果结案'
    impactSummary =
      '按实际结果结案，不把缺证据写成已达成；必须在理由里写明依据，工单变为已结案并写入验收快照。'
    criteria = criterionRowsFromProgress(summary.progress)
    requiresReason = true
    reasonLabel = '结案理由（必填）'
    const verdicts = getWorkOrderActualCloseVerdicts(detail)
    if (verdicts.length === 0) blockers = ['当前评估没有可选的按实际结果结案结论，请刷新详情。']
  } else {
    const transition = action.transitionAction as WorkOrderCeoTransitionAction
    dialogTitle = WORK_ORDER_TRANSITION_LABEL[transition]
    requiresReason = doesWorkOrderTransitionNeedReason(transition)
    reasonLabel = requiresReason ? '理由（必填）' : '备注（可选）'
    criteria = criterionRowsFromProgress(summary.progress)
    impactSummary =
      transition === 'return_for_rework'
        ? '退回后工单从待验收回到执行中，保留已有证据与验收历史；需写明要求补做的理由。'
        : transition === 'pause'
          ? '暂停后工单进入已暂停；需写明原因，恢复前不会视为执行中。'
          : transition === 'cancel'
            ? '取消后工单进入已取消；需写明原因，已发生的证据与记录保留。'
            : transition === 'reopen'
              ? '重新开启后工单回到执行中；需写明原因。'
              : transition === 'start_review'
                ? '发起待验收后，可继续签收或按实际结果结案。'
                : '恢复后工单回到执行中。'
  }
  return {
    dialogTitle,
    objectLine,
    versionLine,
    impactSummary,
    criteria,
    requiresReason,
    reasonLabel,
    achievedChecklistRequired,
    blockers
  }
}

export type WorkOrderActionErrorKind =
  | 'version_conflict'
  | 'proposal_stale'
  | 'request_conflict'
  | 'evidence_missing'
  | 'scope_mismatch'
  | 'evidence_blocked'
  | 'target_not_met'
  | 'checks_required'
  | 'dispute_open'
  | 'reason_required'
  | 'verdict_not_allowed'
  | 'invalid_transition'
  | 'invalid_input'
  | 'not_found'
  | 'permission'
  | 'blocker_resolution_required'
  | 'blocker_resolution_invalid'
  | 'blocker_gap_remains'
  | 'blocker_already_resolved'
  | 'unknown'

export interface WorkOrderActionErrorInfo {
  kind: WorkOrderActionErrorKind
  code: string | null
  title: string
  message: string
  nextStep: string
  requiresRefresh: boolean
  retryable: boolean
}

/** 去掉 Electron 远程调用前缀；保持宿主原始信息可读。 */
export function cleanWorkOrderActionErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
    .replace(/^Error:\s*/, '')
    .trim()
}

export function extractWorkOrderErrorCode(message: string): string | null {
  const match = message.match(/^([A-Z][A-Z0-9_]{3,})\s*:/)
  return match ? match[1] : null
}

function actionError(
  kind: WorkOrderActionErrorKind,
  code: string | null,
  title: string,
  message: string,
  nextStep: string,
  requiresRefresh: boolean,
  retryable: boolean
): WorkOrderActionErrorInfo {
  return { kind, code, title, message, nextStep, requiresRefresh, retryable }
}

/** 把宿主 / IPC 错误映射为界面上的明确原因与下一步；不把失败当成功。 */
export function classifyWorkOrderActionError(error: unknown): WorkOrderActionErrorInfo {
  const message = cleanWorkOrderActionErrorText(error)
  const code = extractWorkOrderErrorCode(message)
  const fallback = actionError(
    'unknown',
    code,
    '操作失败，未确认成功',
    message,
    '请查看错误信息并刷新详情；以刷新后的工单状态为准，不要重复提交。',
    true,
    true
  )
  switch (code) {
    case 'VERSION_CONFLICT':
      return actionError(
        'version_conflict',
        code,
        '版本已变化，操作未提交',
        message,
        '请点「刷新详情」读取最新修订与状态，核对受影响条件后再重新操作。',
        true,
        true
      )
    case 'WORK_ORDER_PROPOSAL_NOT_PENDING':
    case 'WORK_ORDER_BASELINE_VERSION_CONFLICT':
      return actionError(
        'proposal_stale',
        code,
        '提案已过期或已被处理',
        message,
        '请刷新详情查看最新提案；若提案已确认或被替代，不要重复提交。',
        true,
        true
      )
    case 'REQUEST_CONFLICT':
      return actionError(
        'request_conflict',
        code,
        '请求标识已被使用',
        message,
        '同一请求标识已用于另一组参数；刷新详情后重新发起会使用新的请求标识。',
        true,
        false
      )
    case 'EVIDENCE_MISSING':
      return actionError(
        'evidence_missing',
        code,
        '缺少有效证据，不能签收为已达成',
        message,
        '请按条件口径补齐证据并重新评估；或改用「按实际结果结案」并写明理由。',
        true,
        true
      )
    case 'SCOPE_MISMATCH':
      return actionError(
        'scope_mismatch',
        code,
        '证据口径不符，不能签收为已达成',
        message,
        '请按条件约定的范围、来源、单位与核验窗口重新提交证据；或按实际结果结案。',
        true,
        true
      )
    case 'EVIDENCE_REVOKED':
    case 'EVIDENCE_INVALID':
    case 'MANUAL_VERIFIER_MISMATCH':
    case 'ARTIFACT_NOT_VERIFIED':
      return actionError(
        'evidence_blocked',
        code,
        '证据未通过核验，不能签收为已达成',
        message,
        '查看逐条件问题，补齐或更正证据后重新评估；或按实际结果结案。',
        true,
        true
      )
    case 'TARGET_NOT_MET':
      return actionError(
        'target_not_met',
        code,
        '必需条件未达目标，不能签收为已达成',
        message,
        '按实际结果结案，或改进后重新提交证据再评估。',
        true,
        true
      )
    case 'WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED':
      return actionError(
        'checks_required',
        code,
        '尚未完成权限与成本核对',
        message,
        '在「签收 · 已达成」里确认已核对权限与成本两项后重新提交。',
        false,
        true
      )
    case 'WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN':
      return actionError(
        'dispute_open',
        code,
        '仍有未解决的验收争议',
        message,
        '先在验收状态中解决必需争议，再重新评估签收。',
        true,
        true
      )
    case 'WORK_ORDER_ACCEPTANCE_REASON_REQUIRED':
      return actionError(
        'reason_required',
        code,
        '按实际结果结案必须填写理由',
        message,
        '在「按实际结果结案」里写明依据后重新提交。',
        false,
        true
      )
    case 'WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED':
      return actionError(
        'verdict_not_allowed',
        code,
        '当前证据不支持所选结案结论',
        message,
        '点「刷新详情」查看当前可选的结案结论并重新选择。',
        true,
        true
      )
    case 'WORK_ORDER_INVALID_TRANSITION':
      return actionError(
        'invalid_transition',
        code,
        '当前工单状态不允许此操作',
        message,
        '请刷新详情，按当前状态选择可用的操作。',
        true,
        true
      )
    case 'WORK_ORDER_INVALID_INPUT':
      return actionError(
        'invalid_input',
        code,
        '请求参数无效',
        message,
        '请检查填写内容并重新提交。',
        false,
        false
      )
    case 'WORK_ORDER_NOT_FOUND':
    case 'WORK_ORDER_PROPOSAL_NOT_FOUND':
    case 'WORK_ORDER_ACCEPTANCE_NOT_FOUND':
    case 'WORK_ORDER_BLOCKER_NOT_FOUND':
      return actionError(
        'not_found',
        code,
        '工单或提案不存在',
        message,
        '请刷新列表确认工单仍在当前项目中。',
        true,
        false
      )
    case 'WORK_ORDER_BLOCKER_RESOLUTION_REQUIRED':
      return actionError(
        'blocker_resolution_required',
        code,
        '解除阻塞需要处理依据',
        message,
        '填写处理证据 ID / 任务 ID / 覆盖引用后再提交。',
        false,
        true
      )
    case 'WORK_ORDER_BLOCKER_RESOLUTION_INVALID':
      return actionError(
        'blocker_resolution_invalid',
        code,
        '处理依据无效，阻塞仍未解除',
        message,
        '处理证据必须是当前基线的 active 同工单证据且在重算中通过对应条件；任务须同项目且未失败 / 取消。请核对引用后重试。',
        true,
        true
      )
    case 'WORK_ORDER_BLOCKER_GAP_REMAINS':
      return actionError(
        'blocker_gap_remains',
        code,
        '重算后受影响条件仍有缺口，阻塞未解除',
        message,
        '请继续补齐证据或推进任务，确认缺口关闭后再解除阻塞。',
        true,
        true
      )
    case 'WORK_ORDER_BLOCKER_ALREADY_RESOLVED':
      return actionError(
        'blocker_already_resolved',
        code,
        '阻塞已解除',
        message,
        '请刷新详情查看最新阻塞列表。',
        true,
        false
      )
    case 'WORK_ORDER_BLOCKER_INVALID_INPUT':
      return actionError(
        'invalid_input',
        code,
        '解除阻塞请求无效',
        message,
        '请核对所选处理方式与引用后重新提交。',
        false,
        false
      )
  }
  if (/权限|无权|access denied|forbidden|unauthori[sz]ed/i.test(message)) {
    return actionError(
      'permission',
      code,
      '无权限执行此操作',
      message,
      '请向项目负责人申请操作权限后再试。',
      true,
      false
    )
  }
  return fallback
}

export function describeWorkOrderConfirmSuccess(result: WorkOrderConfirmResult): string {
  return `已确认基线 v${result.receipt.baselineVersion}：${result.receipt.criterionIds.length} 项条件生效，工单修订 r${result.receipt.revision}（${WORK_ORDER_STATE_LABEL[result.receipt.state]}）。`
}

export function describeWorkOrderCloseSuccess(result: WorkOrderCloseResult): string {
  const acceptance = result.receipt.acceptance
  return `已签收并结案：${WORK_ORDER_VERDICT_LABEL[acceptance.verdict]} · 基线 v${acceptance.baselineVersion} · 工单修订 r${result.order.revision} · 验收快照 ${formatWorkOrderHash(acceptance.snapshotHash)}。`
}

export function describeWorkOrderTransitionSuccess(result: WorkOrderTransitionResult): string {
  const action = result.action
  const prefix =
    action === 'return_for_rework'
      ? '已退回补做，工单回到执行中'
      : action === 'start_review'
        ? '已发起待验收'
        : action === 'pause'
          ? '已暂停工单'
          : action === 'resume'
            ? '已恢复执行'
            : action === 'cancel'
              ? '已取消工单'
              : '已重新开启工单'
  return `${prefix}（${WORK_ORDER_STATE_LABEL[result.order.state]} · 修订 r${result.order.revision} · 基线 v${result.order.baselineVersion}）。`
}

export type WorkOrderActionResult = WorkOrderConfirmResult | WorkOrderCloseResult | WorkOrderTransitionResult

export const WORK_ORDER_BLOCKER_KIND_LABEL: Record<WorkOrderBlockerKind, string> = {
  task_failed: '任务失败',
  delivery_rejected: '交付被退回',
  cancellation_gap: '取消后的缺口',
  coverage_gap: '覆盖缺口',
  evidence_invalidated: '证据失效',
  evidence_version_changed: '证据版本变化',
  data_updated: '数据更新',
  recheck_due: '复查到期',
  manual: '人工标记'
}

export const WORK_ORDER_BLOCKER_RESOLUTION_KIND_LABEL: Record<WorkOrderBlockerResolutionKind, string> = {
  evidence: '处理证据',
  task: '处理任务',
  coverage: '覆盖修复引用'
}

export interface WorkOrderBlockerResolutionDraft {
  blockerId: string
  resolutionKind: WorkOrderBlockerResolutionKind
  resolutionRef: string
  note: string
}

export function validateWorkOrderBlockerResolutionDraft(
  draft: WorkOrderBlockerResolutionDraft
): string[] {
  const errors: string[] = []
  if (draft.blockerId.trim() === '') errors.push('缺少要解除的阻塞。')
  if (!(draft.resolutionKind in WORK_ORDER_BLOCKER_RESOLUTION_KIND_LABEL)) {
    errors.push('处理方式必须是处理证据 / 处理任务 / 覆盖修复引用之一。')
  }
  if (draft.resolutionRef.trim() === '') errors.push('必须填写处理证据 ID / 任务 ID / 覆盖引用。')
  return errors
}

export function buildWorkOrderResolveBlockerRequest(
  detail: WorkOrderDetailView,
  draft: WorkOrderBlockerResolutionDraft
): WorkOrderResolveBlockerRequest {
  const note = draft.note.trim()
  return {
    projectId: detail.projectId,
    orderId: detail.orderId,
    blockerId: draft.blockerId,
    resolutionKind: draft.resolutionKind,
    resolutionRef: draft.resolutionRef.trim(),
    note: note === '' ? null : note,
    actor: 'user'
  }
}

export function describeWorkOrderBlockerResolutionSuccess(blocker: WorkOrderBlocker): string {
  const kind = WORK_ORDER_BLOCKER_KIND_LABEL[blocker.kind] ?? blocker.kind
  const resolutionKind = blocker.resolutionKind
    ? WORK_ORDER_BLOCKER_RESOLUTION_KIND_LABEL[blocker.resolutionKind] ?? blocker.resolutionKind
    : '—'
  return `已解除阻塞（${kind}）：${blocker.reason} · ${resolutionKind} ${blocker.resolutionRef ?? '—'}。`
}
