/**
 * TK-Money V1.4 R4 M6-C（PM-19 首个切片）：CEO 统一收件箱 store 聚合。
 *
 * 只读集合 getCeoInbox：复用 work-order-views / blockers / acceptance / manager-events 的既有读取，
 * 不新增表 / 迁移，不伪造数据，不做工作单状态写入。
 * markCeoInboxRead 只把已读时间写入既有 app_settings（key = ceo_inbox_read:<projectId>），
 * 不改变任何 work-order 事实，也不把条目从 unresolved 变成已解决。
 */
import {
  CEO_INBOX_KINDS,
  isCeoInboxKind,
  type CeoInboxDueBasis,
  type CeoInboxOptions,
  type CeoInboxSource,
  type CeoInboxView
} from '../../shared/work-order-inbox-contracts'
import type { WorkOrderAcceptanceReviewCode } from '../../shared/work-order-contracts'
import type { WorkOrderBlockerKind } from '../../shared/work-order-blockers-contracts'
import type { ManagerEventRecord } from './manager-events'
import type { WorkOrderSummary } from '../../shared/work-order-contracts'
import { aggregateCeoInbox, buildCeoInboxView, type CeoInboxCandidate } from '../work-order-inbox'
import { coverageEvidenceFromEvaluation, requireWorkOrderViewId } from './work-order-views'
import { getOrderSummary, getWorkOrder, getWorkOrderTaskLink, listWorkOrders, listWorkOrderProposals } from './work-orders'
import { getWorkOrderCoverage } from './work-order-coverage'
import { listWorkOrderBlockers } from './work-order-blockers'
import { listWorkOrderDisputes } from './work-order-acceptance'
import { listManagerEventsNeedingManual } from './manager-events'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

const BLOCKER_KIND_LABEL: Record<WorkOrderBlockerKind, string> = {
  task_failed: '任务失败',
  delivery_rejected: '交付被退回',
  cancellation_gap: '取消后缺口',
  coverage_gap: '覆盖缺口',
  evidence_invalidated: '证据失效',
  evidence_version_changed: '证据版本变化',
  data_updated: '数据更新',
  recheck_due: '复查到期',
  manual: '人工阻塞'
}

const REVIEW_CODE_LABEL: Record<WorkOrderAcceptanceReviewCode, string> = {
  evidence_revoked: '证据已撤销',
  evidence_version_changed: '证据版本已变化',
  baseline_changed: '基线已变化',
  manual: '人工复核'
}

const READ_SETTING_PREFIX = 'ceo_inbox_read:'

/** app_settings 里记录该 CEO 收件箱已读状态的键（不新增 schema）。 */
export function ceoInboxReadSettingsKey(projectId: string): string {
  return READ_SETTING_PREFIX + projectId
}

function validTime(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  return Number.isFinite(Date.parse(value)) ? value : null
}

function timedDue(
  value: string | null | undefined,
  basis: CeoInboxDueBasis
): { dueAt: string | null; dueBasis: CeoInboxDueBasis } {
  const dueAt = validTime(value)
  return dueAt ? { dueAt, dueBasis: basis } : { dueAt: null, dueBasis: 'none' }
}

function source(input: CeoInboxSource): CeoInboxSource {
  return input
}

function collectCeoInboxCandidates(
  store: AdeStore,
  projectId: string,
  now: string
): CeoInboxCandidate[] {
  const nowMs = Date.parse(now)
  const candidates: CeoInboxCandidate[] = []
  const summaries = new Map<string, WorkOrderSummary>()

  for (const order of listWorkOrders(store, projectId)) {
    if (order.projectId !== projectId) continue
    const summary = getOrderSummary(store, order.id)
    if (!summary || summary.projectId !== projectId || summary.orderId !== order.id) continue
    summaries.set(summary.orderId, summary)

    const orderId = summary.orderId
    const title = summary.title
    const owner = summary.ownerId
    const deadline = summary.baseline?.deadline ?? null
    const orderVersion = 'r' + summary.revision + ':b' + summary.baselineVersion
    const deadlineDue = timedDue(deadline, 'order_deadline')
    const pendingProposals = listWorkOrderProposals(store, orderId).filter(
      (proposal) => proposal.status === 'pending_confirmation' && proposal.projectId === projectId
    )

    // 1) 待确认提案：决策。截止时间优先取提案自身的 deadline，其次沿用当前基线。
    for (const proposal of pendingProposals) {
      const due = timedDue(proposal.content.deadline, 'proposal_deadline')
      const dueFromBaseline = due.dueAt ? due : deadlineDue
      candidates.push({
        kind: 'decision',
        projectId,
        orderId,
        title,
        reason:
          proposal.targetBaselineVersion > summary.baselineVersion
            ? '待确认基线改版提案 v' + proposal.targetBaselineVersion
            : '待确认基线提案 v' + proposal.targetBaselineVersion,
        reasonCode: 'pending_proposal',
        owner,
        dueAt: dueFromBaseline.dueAt,
        dueBasis: dueFromBaseline.dueBasis,
        sourceVersion: 'proposal:' + proposal.id + ':' + proposal.contentHash,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: 'proposal',
          focusId: proposal.id,
          directAction: 'confirm_proposal'
        },
        source: source({
          kind: 'pending_proposal',
          id: proposal.id,
          label: '提案 v' + proposal.targetBaselineVersion,
          sourceVersion: proposal.contentHash,
          sourceEventIds: [],
          occurredAt: proposal.submittedAt ?? proposal.createdAt,
          detail: proposal.content.title
        })
      })
    }

    // 2) 工单处于澄清中：澄清。
    if (summary.state === 'clarifying') {
      const clarificationDue = pendingProposals.length > 0
        ? timedDue(pendingProposals[0].content.deadline, 'proposal_deadline')
        : deadlineDue
      const due = clarificationDue.dueAt ? clarificationDue : deadlineDue
      candidates.push({
        kind: 'clarification',
        projectId,
        orderId,
        title,
        reason: '需求待澄清：等待补充信息后再形成基线提案',
        reasonCode: 'awaiting_clarification',
        owner,
        dueAt: due.dueAt,
        dueBasis: due.dueBasis,
        sourceVersion: 'order:' + orderId + ':' + orderVersion,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: null,
          focusId: null,
          directAction: null
        },
        source: source({
          kind: 'awaiting_clarification',
          id: orderId,
          label: '工单状态：待澄清',
          sourceVersion: orderVersion,
          sourceEventIds: [],
          occurredAt: summary.timestamps.lastTransitionAt ?? summary.timestamps.updatedAt,
          detail: '当前状态 clarifying'
        })
      })
    }

    // 3) 每个 open blocker 一条阻塞条目；dueAt 取 decideBy，否则 nextCheck（不推断）。
    const blockers = listWorkOrderBlockers(store, { orderId, state: 'open' }).filter(
      (blocker) => blocker.projectId === projectId && blocker.orderId === orderId
    )
    for (const blocker of blockers) {
      const due = blocker.decideBy ? timedDue(blocker.decideBy, 'blocker_decide_by') : timedDue(blocker.nextCheck, 'blocker_next_check')
      candidates.push({
        kind: 'blocker',
        projectId,
        orderId,
        title,
        reason: blocker.reason,
        reasonCode: 'blocker:' + blocker.id,
        owner: blocker.owner || owner,
        dueAt: due.dueAt,
        dueBasis: due.dueBasis,
        sourceVersion: 'blocker:' + blocker.id + ':' + blocker.updatedAt,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: 'blocker',
          focusId: blocker.id,
          directAction: 'resolve_blocker'
        },
        nextCheckAt: validTime(blocker.nextCheck),
        source: source({
          kind: 'open_blocker',
          id: blocker.id,
          label: '阻塞 · ' + BLOCKER_KIND_LABEL[blocker.kind],
          sourceVersion: blocker.updatedAt,
          sourceEventIds:
            blocker.sourceEventIds.length > 0 ? [...blocker.sourceEventIds] : [blocker.sourceEventId],
          occurredAt: blocker.createdAt,
          detail: blocker.reason
        })
      })
    }

    // 4) 待验收：in_review；超过 deadline 的 overdue 合并进同一个验收条目。
    if (summary.state === 'in_review') {
      candidates.push({
        kind: 'acceptance',
        projectId,
        orderId,
        title,
        reason: '工单已提交验收，等待 CEO 签收',
        reasonCode: 'acceptance_in_review',
        owner,
        dueAt: deadlineDue.dueAt,
        dueBasis: deadlineDue.dueBasis,
        sourceVersion: 'acceptance:' + orderVersion,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: 'acceptance',
          focusId: null,
          directAction: 'close_acceptance'
        },
        source: source({
          kind: 'acceptance_in_review',
          id: orderId,
          label: '工单状态：待验收',
          sourceVersion: orderVersion,
          sourceEventIds: [],
          occurredAt: summary.timestamps.lastTransitionAt ?? summary.timestamps.updatedAt,
          detail: '基线 v' + summary.baselineVersion
        })
      })
      if (deadlineDue.dueAt && Date.parse(deadlineDue.dueAt) < nowMs) {
        candidates.push({
          kind: 'acceptance',
          projectId,
          orderId,
          title,
          reason: '验收已超过截止时间',
          reasonCode: 'acceptance_in_review',
          owner,
          dueAt: deadlineDue.dueAt,
          dueBasis: 'order_deadline',
          sourceVersion: 'acceptance:' + orderVersion,
          actionTarget: {
            view: 'work_order_detail',
            orderId,
            focusKind: null,
            focusId: null,
            directAction: 'close_acceptance'
          },
          source: source({
            kind: 'acceptance_overdue',
            id: orderId + ':' + deadlineDue.dueAt,
            label: '验收已逾期',
            sourceVersion: orderVersion,
            sourceEventIds: [],
            occurredAt: deadlineDue.dueAt,
            detail: 'deadline ' + deadlineDue.dueAt
          })
        })
      }
    }

    // 5) 已签收结论待复核：每个 open review 一个来源，合并为一条 acceptance 待办。
    const acceptanceState = summary.acceptance
    if (acceptanceState?.needsReview) {
      const reviews = acceptanceState.openReviews
      const acceptanceId = acceptanceState.acceptance?.id ?? 'latest'
      const reviewIds = reviews.map((review) => review.id).sort()
      const reviewVersion = 'acceptance-review:' + acceptanceId + ':' + reviewIds.join(',')
      for (const review of reviews) {
        candidates.push({
          kind: 'acceptance',
          projectId,
          orderId,
          title,
          reason: '签收结论待复核：' + (REVIEW_CODE_LABEL[review.code] ?? review.code),
          reasonCode: 'acceptance_needs_review',
          owner,
          dueAt: deadlineDue.dueAt,
          dueBasis: deadlineDue.dueBasis,
          sourceVersion: reviewVersion,
          actionTarget: {
            view: 'work_order_detail',
            orderId,
            focusKind: 'acceptance',
            focusId: review.id,
            directAction: null
          },
          source: source({
            kind: 'acceptance_needs_review',
            id: review.id,
            label: '验收复核 · ' + (REVIEW_CODE_LABEL[review.code] ?? review.code),
            sourceVersion: review.id,
            sourceEventIds: [],
            occurredAt: review.createdAt,
            detail: review.detail
          })
        })
      }
    }

    // 6) 未解决的验收争议。
    const disputes = listWorkOrderDisputes(store, orderId, 'open').filter(
      (dispute) => dispute.orderId === orderId
    )
    if (disputes.length > 0) {
      const ids = disputes.map((dispute) => dispute.id).sort()
      const disputeVersion = 'acceptance-dispute:' + ids.join(',')
      for (const dispute of disputes) {
        candidates.push({
          kind: 'acceptance',
          projectId,
          orderId,
          title,
          reason: '验收争议待处理：' + dispute.statement,
          reasonCode: 'acceptance_dispute',
          owner,
          dueAt: deadlineDue.dueAt,
          dueBasis: deadlineDue.dueBasis,
          sourceVersion: disputeVersion,
          actionTarget: {
            view: 'work_order_detail',
            orderId,
            focusKind: 'acceptance',
            focusId: dispute.id,
            directAction: null
          },
          source: source({
            kind: 'acceptance_dispute',
            id: dispute.id,
            label: dispute.criterionId ? '验收争议 · ' + dispute.criterionId : '验收争议',
            sourceVersion: dispute.id,
            sourceEventIds: [],
            occurredAt: dispute.createdAt,
            detail: dispute.statement
          })
        })
      }
    }

    // 7) 覆盖缺口：只来自当前 baseline evaluation 的 coverage 输出，不把任务完成当证据。
    const coverable = summary.state !== 'closed' && summary.state !== 'cancelled'
    if (coverable && summary.progress) {
      const coverage = getWorkOrderCoverage(store, orderId, {
        evidence: coverageEvidenceFromEvaluation(summary.progress),
        now: summary.progress.evaluatedAt
      })
      if (coverage && coverage.gapCriterionIds.length > 0) {
        const gapVersion = 'coverage:' + orderVersion
        for (const criterionId of coverage.gapCriterionIds) {
          const entry = coverage.criteria.find((item) => item.criterionId === criterionId)
          const statement = entry?.statement ?? criterionId
          candidates.push({
            kind: 'risk',
            projectId,
            orderId,
            title,
            reason: '必需条件覆盖缺口：' + statement,
            reasonCode: 'coverage_gap',
            owner,
            dueAt: deadlineDue.dueAt,
            dueBasis: deadlineDue.dueBasis,
            sourceVersion: gapVersion,
            actionTarget: {
              view: 'work_order_detail',
              orderId,
              focusKind: 'criterion',
              focusId: criterionId,
              directAction: null
            },
            source: source({
              kind: 'coverage_gap',
              id: criterionId,
              label: '必需条件覆盖缺口',
              sourceVersion: 'b' + coverage.baselineVersion,
              sourceEventIds: [],
              occurredAt: coverage.evaluatedAt,
              detail: statement
            })
          })
        }
      }
    }

    // 8) 已超过工单截止时间（在验收集合里由 acceptance_overdue 表达，不重复发）。
    if (
      deadlineDue.dueAt &&
      Date.parse(deadlineDue.dueAt) < nowMs &&
      summary.state !== 'in_review' &&
      coverable &&
      summary.progress?.outcome !== 'achieved'
    ) {
      candidates.push({
        kind: 'risk',
        projectId,
        orderId,
        title,
        reason: '已超过工单截止时间',
        reasonCode: 'deadline_overdue',
        owner,
        dueAt: deadlineDue.dueAt,
        dueBasis: 'order_deadline',
        sourceVersion: 'deadline:' + deadlineDue.dueAt,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: null,
          focusId: null,
          directAction: null
        },
        source: source({
          kind: 'deadline_overdue',
          id: 'deadline:' + deadlineDue.dueAt,
          label: '工单已超过截止时间',
          sourceVersion: deadlineDue.dueAt,
          sourceEventIds: [],
          occurredAt: deadlineDue.dueAt,
          detail: deadlineDue.dueAt
        })
      })
    }
  }

  // 9) Manager 事件自动重试耗尽（needs_manual）且可归属到本项目工单：risk。
  //    只认 needs_manual；processed 的完成通知（task_review_ready 等）不是人工待办。
  const eventsByOrderType = new Map<string, ManagerEventRecord[]>()
  for (const event of listManagerEventsNeedingManual(store, projectId)) {
    if (event.projectId !== projectId) continue
    const orderId = resolveManagerEventOrderId(store, event)
    if (!orderId || !summaries.has(orderId)) continue
    const key = orderId + '|' + event.type
    const group = eventsByOrderType.get(key)
    if (group) group.push(event)
    else eventsByOrderType.set(key, [event])
  }
  for (const [key, events] of eventsByOrderType) {
    const orderId = key.slice(0, key.indexOf('|'))
    const summary = summaries.get(orderId)
    if (!summary) continue
    const sorted = [...events].sort((a, b) => a.eventId.localeCompare(b.eventId))
    const type = sorted[0].type
    const recheck = type === 'work_order_recheck'
    const eventVersion =
      (recheck ? 'recheck:' : 'manager-event:' + type + ':') +
      sorted.map((event) => event.eventId + '@' + event.attemptCount + ':' + event.leaseVersion).join(',')
    for (const event of sorted) {
      const errorSuffix = event.lastError ? '：' + event.lastError : ''
      candidates.push({
        kind: 'risk',
        projectId,
        orderId,
        title: summary.title,
        reason: recheck
          ? 'Manager 复审重试耗尽，等待人工处理' + errorSuffix
          : 'Manager 事件 ' + type + ' 重试耗尽，等待人工处理' + errorSuffix,
        reasonCode: recheck ? 'recheck_failed' : 'manager_event_failed:' + type,
        owner: summary.ownerId,
        ...timedDue(event.occurredAt, 'event_time'),
        sourceVersion: eventVersion,
        actionTarget: {
          view: 'work_order_detail',
          orderId,
          focusKind: 'recheck',
          focusId: event.eventId,
          directAction: null
        },
        source: source({
          kind: recheck ? 'recheck_failed' : 'manager_event_failed',
          id: event.eventId,
          label: recheck ? 'Manager 复审失败' : 'Manager 事件 ' + type,
          sourceVersion: event.eventId + '@' + event.attemptCount,
          sourceEventIds: [event.eventId],
          occurredAt: event.occurredAt,
          detail: event.lastError
        })
      })
    }
  }

  return candidates
}

function resolveManagerEventOrderId(store: AdeStore, event: ManagerEventRecord): string | null {
  let payload: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(event.payloadJson || '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    payload = null
  }
  const payloadOrderId = payload && typeof payload.orderId === 'string' ? payload.orderId.trim() : ''
  if (payloadOrderId && getWorkOrder(store, payloadOrderId)) return payloadOrderId
  if (getWorkOrder(store, event.ref)) return event.ref
  const link = getWorkOrderTaskLink(store, event.ref)
  return link ? link.orderId : null
}

function assertKindOption(kind: CeoInboxOptions['kind']): void {
  if (kind === undefined) return
  const values: readonly unknown[] = Array.isArray(kind) ? kind : [kind]
  for (const value of values) {
    if (!isCeoInboxKind(value)) {
      throw new Error('kind 必须是 ' + CEO_INBOX_KINDS.join(' / ') + ' 之一')
    }
  }
}

function readCeoInboxReadState(store: AdeStore, projectId: string): Record<string, string> {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(ceoInboxReadSettingsKey(projectId)) as SqlRow | undefined
  if (!row) return {}
  try {
    const parsed = JSON.parse(String(row.value ?? '{}')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries = (parsed as Record<string, unknown>).entries
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim() !== '') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

/** 只读聚合：先验证 projectId（非空字符串 + 项目存在），只返回该项目的工单来源。 */
export function getCeoInbox(
  store: AdeStore,
  projectId: unknown,
  options: CeoInboxOptions = {}
): CeoInboxView {
  const pid = requireWorkOrderViewId(projectId, 'projectId')
  const now = options.now ?? nowIso()
  if (!Number.isFinite(Date.parse(now))) throw new Error('now 必须是可解析的时间')
  assertKindOption(options.kind)
  return withTransaction(store, () => {
    if (!store.getProject(pid)) throw new Error('项目不存在: ' + pid)
    const candidates = collectCeoInboxCandidates(store, pid, now)
    const readState = readCeoInboxReadState(store, pid)
    const items = aggregateCeoInbox(candidates, {
      now,
      readState,
      kind: options.kind,
      unreadOnly: options.unreadOnly
    })
    return buildCeoInboxView(pid, items, now)
  })
}

/**
 * 标记已读：只往 app_settings 写 ceo_inbox_read:<projectId> 的已读时间；
 * 不调用任何 work-order 写函数，条目 status 仍为 unresolved，仍出现在未过滤的收件箱里。
 * itemIds 必须是当前该项目收件箱里的条目 id（跨项目 / 不存在都会拒绝）。
 */
export function markCeoInboxRead(store: AdeStore, raw: unknown): CeoInboxView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('标记已读请求必须是对象')
  }
  const record = raw as Record<string, unknown>
  const pid = requireWorkOrderViewId(record.projectId, 'projectId')
  if (!Array.isArray(record.itemIds) || record.itemIds.length === 0) {
    throw new Error('itemIds 必须是非空字符串数组')
  }
  if (record.itemIds.length > 200) throw new Error('itemIds 一次最多 200 条')
  const itemIds: string[] = []
  for (const value of record.itemIds) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('itemIds 必须是非空字符串数组')
    }
    if (!itemIds.includes(value.trim())) itemIds.push(value.trim())
  }
  return withTransaction(store, () => {
    if (!store.getProject(pid)) throw new Error('项目不存在: ' + pid)
    const before = getCeoInbox(store, pid)
    const currentIds = new Set(before.items.map((item) => item.id))
    for (const id of itemIds) {
      if (!currentIds.has(id)) throw new Error('收件箱条目不存在: ' + id)
    }
    const now = nowIso()
    const previous = readCeoInboxReadState(store, pid)
    const next: Record<string, string> = {}
    for (const [id, at] of Object.entries(previous)) {
      if (currentIds.has(id)) next[id] = at
    }
    for (const id of itemIds) {
      if (!(id in next)) next[id] = now
    }
    const keptEntries = Object.entries(next)
      .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
      .slice(0, 500)
    const entries = Object.fromEntries(keptEntries)
    store.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(ceoInboxReadSettingsKey(pid), JSON.stringify({ entries, updatedAt: now }), now)
    return getCeoInbox(store, pid)
  })
}

