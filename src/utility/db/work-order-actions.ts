/**
 * TK-Money V1.4 R4 M6-B：工单 CEO 写操作的 utility 包装（确认提案 / 签收结案 / 生命周期）。
 *
 * - 只做输入类型校验、项目 / 工单 / 提案归属校验与事务编排；所有业务闸门复用既有
 *   confirmOrder / closeOrder（closeOrderWithAcceptance） / transitionWorkOrder。
 * - 写操作与同工单详情回读在同一个事务中：任一步抛错都回滚，不会出现『写成功但详情失败』。
 * - 不新增表 / 列 / 迁移。
 */
import type {
  WorkOrder,
  WorkOrderAcceptanceChecks,
  WorkOrderAcceptanceVerdict,
  WorkOrderProposalContent
} from '../../shared/work-order-contracts'
import { WORK_ORDER_ACCEPTANCE_VERDICTS, validateWorkOrderProposalContent } from '../../shared/work-order-contracts'
import {
  WORK_ORDER_CEO_TRANSITION_ACTIONS,
  type WorkOrderCeoTransitionAction,
  type WorkOrderCloseResult,
  type WorkOrderConfirmResult,
  type WorkOrderCreateResult,
  type WorkOrderResolveBlockerResult,
  type WorkOrderTransitionResult
} from '../../shared/work-order-action-contracts'
import {
  WORK_ORDER_BLOCKER_RESOLUTION_KINDS,
  type WorkOrderBlockerResolutionKind
} from '../../shared/work-order-blockers-contracts'
import {
  closeOrder,
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  getWorkOrderProposal,
  submitWorkOrderProposal,
  transitionWorkOrder
} from './work-orders'
import { ensureDefaultTeam } from './team-collaboration'
import { getWorkOrderDetailView, requireWorkOrderViewId } from './work-order-views'
import { closeWorkOrderBlocker, getWorkOrderBlocker } from './work-order-blockers'
import { withTransaction } from './store-shared'
import type { AdeStore } from './store'

function asInputRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('工单操作请求必须是对象')
  }
  return value as Record<string, unknown>
}

function requireRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error('expectedRevision 必须是非负整数')
  }
  return value
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(field + ' 必须是字符串')
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function readReason(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('reason 必须是字符串或 null')
  return value.trim() === '' ? null : value.trim()
}

function readChecks(value: unknown): WorkOrderAcceptanceChecks | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('checks 必须是对象')
  }
  const rec = value as Record<string, unknown>
  if (typeof rec.permissionsVerified !== 'boolean' || typeof rec.costsVerified !== 'boolean') {
    throw new Error('checks.permissionsVerified 与 checks.costsVerified 必须是布尔值')
  }
  if (rec.note !== undefined && rec.note !== null && typeof rec.note !== 'string') {
    throw new Error('checks.note 必须是字符串或 null')
  }
  const note = typeof rec.note === 'string' ? rec.note.trim() : null
  return {
    permissionsVerified: rec.permissionsVerified,
    costsVerified: rec.costsVerified,
    note: note === '' ? null : note
  }
}

function requireOwnedOrder(store: AdeStore, projectId: string, orderId: string): WorkOrder {
  if (!store.getProject(projectId)) throw new Error('项目不存在: ' + projectId)
  const order = getWorkOrder(store, orderId)
  if (!order || order.projectId !== projectId) {
    // 与只读详情同句：不确认跨项目工单是否存在，也不泄漏标题。
    throw new Error('工单不存在或不属于该项目: ' + orderId)
  }
  return order
}

/** CEO 创建提案并提交确认。创建后停在 pending_confirmation，确认仍走 confirm。 */
export function createWorkOrderAction(store: AdeStore, raw: unknown): WorkOrderCreateResult {
  const rec = asInputRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const actor = optionalText(rec.actor, 'actor')
  if (typeof rec.content !== 'object' || rec.content === null || Array.isArray(rec.content)) {
    throw new Error('content 必须是对象')
  }
  return withTransaction(store, () => {
    if (!store.getProject(projectId)) throw new Error('项目不存在: ' + projectId)
    const team = ensureDefaultTeam(store, projectId)
    const incoming = rec.content as WorkOrderProposalContent
    const ownerId = typeof incoming.ownerId === 'string' && incoming.ownerId.trim()
      ? incoming.ownerId.trim()
      : team.manager.id
    const content: WorkOrderProposalContent = {
      title: typeof incoming.title === 'string' ? incoming.title : '',
      ownerId,
      planId: incoming.planId ?? null,
      originalRef: {
        quote: incoming.originalRef?.quote ?? '',
        sourceKind: incoming.originalRef?.sourceKind ?? 'manual',
        sourceId: incoming.originalRef?.sourceId ?? null,
        capturedAt: incoming.originalRef?.capturedAt ?? null
      },
      intent: {
        summary: incoming.intent?.summary ?? '',
        expectedOutcome: incoming.intent?.expectedOutcome ?? ''
      },
      constraints: Array.isArray(incoming.constraints) ? incoming.constraints : [],
      criteria: Array.isArray(incoming.criteria) ? incoming.criteria : [],
      deadline: incoming.deadline ?? null,
      timezone: incoming.timezone ?? null,
      pendingAuthorizations: Array.isArray(incoming.pendingAuthorizations) ? incoming.pendingAuthorizations : [],
      notes: incoming.notes ?? null
    }
    const issues = validateWorkOrderProposalContent(content)
    if (issues.length > 0) throw new Error(issues.map((issue) => issue.message).join('；'))
    const created = createWorkOrderProposal(store, { projectId, content })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision,
      ...(actor ? { actor } : { actor: team.user.id })
    })
    const detail = getWorkOrderDetailView(store, projectId, submitted.order.id)
    return { order: submitted.order, proposalId: submitted.proposal.id, detail }
  })
}

/** 确认待确认提案（初始确认或 active 上的基线改版确认）。requestId 幂等由 confirmOrder 负责。 */
export function confirmWorkOrderAction(store: AdeStore, raw: unknown): WorkOrderConfirmResult {
  const rec = asInputRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const orderId = requireWorkOrderViewId(rec.orderId, 'orderId')
  const proposalId = requireWorkOrderViewId(rec.proposalId, 'proposalId')
  const expectedRevision = requireRevision(rec.expectedRevision)
  const requestId = requireWorkOrderViewId(rec.requestId, 'requestId')
  const actor = optionalText(rec.actor, 'actor')
  return withTransaction(store, () => {
    requireOwnedOrder(store, projectId, orderId)
    const proposal = getWorkOrderProposal(store, proposalId)
    if (!proposal || proposal.orderId !== orderId || proposal.projectId !== projectId) {
      throw new Error('提案不存在或不属于该工单: ' + proposalId)
    }
    const receipt = confirmOrder(store, {
      proposalId,
      expectedRevision,
      requestId,
      ...(actor ? { actor } : {})
    })
    if (receipt.orderId !== orderId || receipt.proposalId !== proposalId || receipt.projectId !== projectId) {
      throw new Error('确认回执与请求的工单或提案不一致')
    }
    const detail = getWorkOrderDetailView(store, projectId, orderId)
    return { order: detail.summary.order, receipt, detail }
  })
}

/** 签收结案：achieved 的前提（证据、权限/成本核对、争议）与按实际结果结案的 reason 均由 closeOrder 判定。 */
export function closeWorkOrderAction(store: AdeStore, raw: unknown): WorkOrderCloseResult {
  const rec = asInputRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const orderId = requireWorkOrderViewId(rec.orderId, 'orderId')
  const expectedRevision = requireRevision(rec.expectedRevision)
  if (
    typeof rec.verdict !== 'string' ||
    !(WORK_ORDER_ACCEPTANCE_VERDICTS as readonly string[]).includes(rec.verdict)
  ) {
    throw new Error('verdict 必须是 achieved / partial / not_achieved / unverifiable 之一')
  }
  const verdict = rec.verdict as WorkOrderAcceptanceVerdict
  const reason = readReason(rec.reason)
  const checks = readChecks(rec.checks)
  const signedBy = optionalText(rec.signedBy, 'signedBy')
  const actor = optionalText(rec.actor, 'actor')
  return withTransaction(store, () => {
    requireOwnedOrder(store, projectId, orderId)
    const receipt = closeOrder(store, {
      orderId,
      expectedRevision,
      verdict,
      reason,
      ...(checks ? { checks } : {}),
      ...(signedBy ? { signedBy } : {}),
      ...(actor ? { actor } : {})
    })
    if (receipt.order.id !== orderId || receipt.order.projectId !== projectId) {
      throw new Error('签收回执与请求的工单不一致')
    }
    const detail = getWorkOrderDetailView(store, projectId, orderId)
    return { order: receipt.order, receipt, detail }
  })
}

/** 生命周期动作（不含 close，close 只能走 closeOrder 的验收闸门）。 */
export function transitionWorkOrderAction(store: AdeStore, raw: unknown): WorkOrderTransitionResult {
  const rec = asInputRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const orderId = requireWorkOrderViewId(rec.orderId, 'orderId')
  const expectedRevision = requireRevision(rec.expectedRevision)
  if (
    typeof rec.action !== 'string' ||
    !(WORK_ORDER_CEO_TRANSITION_ACTIONS as readonly string[]).includes(rec.action)
  ) {
    throw new Error('action 必须是 ' + WORK_ORDER_CEO_TRANSITION_ACTIONS.join(' / ') + ' 之一')
  }
  const action = rec.action as WorkOrderCeoTransitionAction
  const reason = readReason(rec.reason)
  const actor = optionalText(rec.actor, 'actor')
  const resumeOwner =
    rec.resumeOwner === undefined || rec.resumeOwner === null
      ? null
      : requireWorkOrderViewId(rec.resumeOwner, 'resumeOwner')
  return withTransaction(store, () => {
    requireOwnedOrder(store, projectId, orderId)
    const order = transitionWorkOrder(store, {
      orderId,
      expectedRevision,
      action,
      reason,
      ...(actor ? { actor } : {}),
      ...(resumeOwner ? { resumeOwner } : {})
    })
    const detail = getWorkOrderDetailView(store, projectId, orderId)
    return { action, order, detail }
  })
}

/** 解除一条 open 阻塞；处理证据是否有效、重算后是否仍有缺口由 closeWorkOrderBlocker 判定。 */
export function resolveWorkOrderBlockerAction(
  store: AdeStore,
  raw: unknown
): WorkOrderResolveBlockerResult {
  const rec = asInputRecord(raw)
  const projectId = requireWorkOrderViewId(rec.projectId, 'projectId')
  const orderId = requireWorkOrderViewId(rec.orderId, 'orderId')
  const blockerId = requireWorkOrderViewId(rec.blockerId, 'blockerId')
  if (
    typeof rec.resolutionKind !== 'string' ||
    !(WORK_ORDER_BLOCKER_RESOLUTION_KINDS as readonly string[]).includes(rec.resolutionKind)
  ) {
    throw new Error('resolutionKind 必须是 evidence / task / coverage 之一')
  }
  const resolutionKind = rec.resolutionKind as WorkOrderBlockerResolutionKind
  const resolutionRef = requireWorkOrderViewId(rec.resolutionRef, 'resolutionRef')
  const note = optionalText(rec.note, 'note')
  const actor = optionalText(rec.actor, 'actor')
  return withTransaction(store, () => {
    requireOwnedOrder(store, projectId, orderId)
    const blocker = getWorkOrderBlocker(store, blockerId)
    if (!blocker || blocker.orderId !== orderId || blocker.projectId !== projectId) {
      throw new Error('阻塞不存在或不属于该工单: ' + blockerId)
    }
    const receipt = closeWorkOrderBlocker(store, {
      blockerId,
      resolutionKind,
      resolutionRef,
      ...(note ? { note } : {}),
      ...(actor ? { actor } : {})
    })
    const detail = getWorkOrderDetailView(store, projectId, orderId)
    return { blocker: receipt.blocker, detail }
  })
}
