/**
 * TK-Money V1.4 R4 M5-D（PM-10）：确定性 Manager 复查的 store 包装 / 可调用入口。
 *
 * - collectWorkOrderRecheckState：从同版本工单状态读出一份 WorkOrderRecheckInput；
 * - runWorkOrderRecheck：调用纯函数 planWorkOrderRecheck，幂等落 blocker，
 *   通过既有 enqueueManagerEvent 把合并后的 work_order_recheck 事件放进 manager_events。
 *   不新增队列 / 租约 / 重试机制：事件沿用 claim / fail / needs_manual 的旧路径；
 * - 到期 blocker 的 nextCheck 在成功入队后推进 24 小时，下一次到期产生新的 eventKey。
 */
import { createHash } from 'node:crypto'
import type {
  WorkOrderBlocker,
  WorkOrderRecheckEvidenceReview,
  WorkOrderRecheckInput,
  WorkOrderRecheckPlan,
  WorkOrderRecheckSignal
} from '../../shared/work-order-blockers-contracts'
import { DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS } from '../../shared/work-order-blockers-contracts'
import { planWorkOrderRecheck } from '../work-order-recheck'
import {
  createWorkOrderBlocker,
  getWorkOrderBlocker,
  listWorkOrderBlockers,
  updateWorkOrderBlocker,
  workOrderCoverageEvidenceFromEvaluation
} from './work-order-blockers'
import {
  evaluateOrder,
  getWorkOrderEvidence,
  listWorkOrderAcceptanceReviews,
  listWorkOrderMetricObservations
} from './work-order-acceptance'
import { enqueueManagerEvent, getManagerEvent } from './manager-events'
import { getWorkOrder, getWorkOrderBaseline, listWorkOrderTaskLinks } from './work-orders'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { listWorkOrderProjectTasks } from './tasks'
import type { AdeStore } from './store'

export interface WorkOrderRecheckRunRecord {
  orderId: string
  projectId: string
  lastCheckedAt: string
  lastPlanHash: string | null
  lastEventKeys: string[]
  runCount: number
  updatedAt: string
}

export function getWorkOrderRecheckRun(store: AdeStore, orderId: string): WorkOrderRecheckRunRecord | null {
  const row = store.db.prepare('SELECT * FROM work_order_recheck_runs WHERE order_id = ?').get(orderId) as SqlRow | undefined
  if (!row) return null
  let eventKeys: string[] = []
  try {
    const parsed = JSON.parse(String(row.last_event_keys_json ?? '[]'))
    if (Array.isArray(parsed)) eventKeys = parsed.map((item) => String(item))
  } catch {
    eventKeys = []
  }
  return {
    orderId: String(row.order_id),
    projectId: String(row.project_id),
    lastCheckedAt: String(row.last_checked_at),
    lastPlanHash: row.last_plan_hash == null ? null : String(row.last_plan_hash),
    lastEventKeys: eventKeys,
    runCount: Number(row.run_count ?? 0),
    updatedAt: String(row.updated_at)
  }
}

function listRecheckEventIds(store: AdeStore, orderId: string): string[] {
  const order = getWorkOrder(store, orderId)
  if (!order) return []
  const prefix = 'work_order_recheck:' + orderId + ':'
  const rows = store.db
    .prepare('SELECT event_id FROM manager_events WHERE project_id = ? AND substr(event_id, 1, ?) = ? ORDER BY event_id ASC')
    .all(order.projectId, prefix.length, prefix) as SqlRow[]
  return rows.map((row) => String(row.event_id))
}

export interface CollectWorkOrderRecheckStateOptions {
  now?: string
  signals?: WorkOrderRecheckSignal[]
}

/** 从 store 读出一份同版本快照输入；工单不存在返回 null。 */
export function collectWorkOrderRecheckState(
  store: AdeStore,
  orderId: string,
  options: CollectWorkOrderRecheckStateOptions = {}
): WorkOrderRecheckInput | null {
  const order = getWorkOrder(store, orderId)
  if (!order) return null
  const now = options.now ?? nowIso()
  const baseline = order.baselineVersion > 0 ? getWorkOrderBaseline(store, order.id, order.baselineVersion) : null
  const criteria = baseline ? baseline.criteria : []
  const taskLinks = order.baselineVersion > 0 ? listWorkOrderTaskLinks(store, order.id, order.baselineVersion) : []
  const linkedIds = new Set(taskLinks.map(link => link.taskId))
  const recentFailures = store.db.prepare(`
    SELECT id FROM audit_logs WHERE task_id = ? AND action = 'task.transition'
      AND json_extract(after_json, '$.status') = 'failed'
      AND json_extract(before_json, '$.status') <> 'failed'
    ORDER BY rowid DESC LIMIT 2`)
  const tasks = listWorkOrderProjectTasks(store, order.projectId).map((task) => {
    // Keep the historical key for the first failure, then identify each subsequent transition.
    const failures = linkedIds.has(task.id) && task.status === 'failed' ? recentFailures.all(task.id) : []
    const dependencies = store.listTaskDependencies(task.id)
    return {
      failureTransitionId: failures.length > 1 ? String(failures[0].id) : undefined,
      id: task.id,
      title: task.title,
      status: task.status,
      parentTaskId: dependencies.length === 1 ? dependencies[0]!.upstreamTaskId : null,
      dependsOnTaskIds: dependencies.map((dependency) => dependency.upstreamTaskId),
      assignee: task.assignee,
      estimatedCostUsd: task.estimatedCostUsd,
      actualCostUsd: task.actualCostUsd,
      reviewFeedback: task.reviewFeedback,
      blockedReason: task.blockedReason,
      errorMessage: task.errorMessage,
      updatedAt: task.updatedAt
    }
  })
  const evaluation = order.baselineVersion > 0 ? evaluateOrder(store, { orderId, at: now }) : null
  const evidence = evaluation ? workOrderCoverageEvidenceFromEvaluation(evaluation) : []
  const reviews: WorkOrderRecheckEvidenceReview[] = listWorkOrderAcceptanceReviews(store, order.id, { openOnly: true }).map((review) => ({
    id: review.id,
    code: review.code,
    criterionId: review.evidenceId ? getWorkOrderEvidence(store, review.evidenceId)?.criterionId ?? null : null,
    evidenceId: review.evidenceId,
    detail: review.detail,
    createdAt: review.createdAt
  }))
  const observations = order.baselineVersion > 0
    ? listWorkOrderMetricObservations(store, orderId).map((item) => ({
        id: item.id,
        criterionId: item.criterionId,
        observedAt: item.observedAt,
        createdAt: item.createdAt
      }))
    : []
  const last = getWorkOrderRecheckRun(store, orderId)
  return {
    now,
    order: {
      id: order.id,
      projectId: order.projectId,
      ownerId: order.ownerId,
      state: order.state,
      revision: order.revision,
      baselineVersion: order.baselineVersion,
      deadline: baseline?.deadline ?? null
    },
    criteria,
    taskLinks,
    tasks,
    evidence,
    evidenceReviews: reviews,
    observations,
    openBlockers: listWorkOrderBlockers(store, { orderId, state: 'open' }),
    knownEventIds: listRecheckEventIds(store, orderId),
    lastRecheckAt: last?.lastCheckedAt ?? null,
    signals: options.signals ?? [],
    evaluation
  }
}

export interface RunWorkOrderRecheckOptions {
  orderId: string
  now?: string
  actor?: string
  /** 缺省 true：把 newEventKeys 写进 manager_events；false 为只计算并落 blocker。 */
  enqueue?: boolean
  signals?: WorkOrderRecheckSignal[]
}

export interface RunWorkOrderRecheckResult {
  orderId: string
  plan: WorkOrderRecheckPlan
  blockersCreated: WorkOrderBlocker[]
  blockersMerged: WorkOrderBlocker[]
  duplicateSourceEvents: string[]
  eventsEnqueued: string[]
  eventsAlreadyPresent: string[]
  advancedNextChecks: Array<{ blockerId: string; previousNextCheck: string; nextCheck: string }>
  checkedAt: string
  runCount: number
}

function planHash(plan: WorkOrderRecheckPlan): string {
  return createHash('sha256')
    .update(JSON.stringify({ checks: plan.expectedChecks, events: plan.mergedEventKeys }))
    .digest('hex')
}

/**
 * 可调用复查入口：读状态 → 纯函数计划 → 幂等 blocker 落库 → manager_events 入队 → 记录运行。
 * 整个流程在一个事务（SAVEPOINT）里；中途失败不会只写一半。工单不存在抛错。
 */
export function runWorkOrderRecheck(store: AdeStore, options: RunWorkOrderRecheckOptions): RunWorkOrderRecheckResult {
  if (!options || !options.orderId) throw new Error('runWorkOrderRecheck 需要 orderId')
  return withTransaction(store, () => {
    const now = options.now ?? nowIso()
    const state = collectWorkOrderRecheckState(store, options.orderId, { now, signals: options.signals })
    if (!state) throw new Error('工单不存在: ' + options.orderId)
    const plan = planWorkOrderRecheck(state)
    const blockersCreated: WorkOrderBlocker[] = []
    const blockersMerged: WorkOrderBlocker[] = []
    const duplicateSourceEvents: string[] = []
    const blockerIdByMergeKey = new Map((state.openBlockers ?? []).map((blocker) => [blocker.mergeKey, blocker.id]))

    for (const check of plan.checks) {
      if (!check.createsBlocker) continue
      const result = createWorkOrderBlocker(store, {
        orderId: state.order.id,
        sourceEventId: check.sourceEventId,
        kind: check.kind,
        reason: check.reason,
        facts: check.facts,
        sourceTaskId: check.taskIds.length > 0 ? check.taskIds[0] : null,
        criterionIds: check.criterionIds,
        taskIds: check.taskIds,
        owner: check.owner,
        decideBy: check.decideBy,
        nextCheck: check.nextCheck,
        alternatives: check.alternatives,
        mergeKey: check.mergeKey
      })
      if (result.inserted) blockersCreated.push(result.blocker)
      else if (result.merged) blockersMerged.push(result.blocker)
      else duplicateSourceEvents.push(check.sourceEventId)
      blockerIdByMergeKey.set(check.mergeKey, result.blocker.id)
    }

    const eventsEnqueued: string[] = []
    const eventsAlreadyPresent = plan.events.filter((event) => event.alreadyEnqueued).map((event) => event.eventKey)
    if (options.enqueue !== false) {
      for (const event of plan.events) {
        if (event.alreadyEnqueued || !event.requiresModel) continue
        if (getManagerEvent(store, event.eventKey)) continue
        const groupChecks = plan.checks.filter((check) => check.eventKey === event.eventKey)
        const result = enqueueManagerEvent(store, state.order.projectId, {
          eventId: event.eventKey,
          type: 'work_order_recheck',
          ref: state.order.id,
          occurredAt: now,
          stateVersion: state.order.revision
        }, {
          orderId: state.order.id,
          baselineVersion: state.order.baselineVersion,
          mergeKey: event.mergeKey,
          kind: event.kind,
          checkKeys: event.checkKeys,
          criterionIds: event.criterionIds,
          taskIds: event.taskIds,
          reasons: groupChecks.map((check) => check.reason),
          blockerIds: [...new Set(groupChecks.flatMap((check) => blockerIdByMergeKey.get(check.mergeKey) ? [blockerIdByMergeKey.get(check.mergeKey) as string] : []))]
        }, now)
        if (result.inserted) eventsEnqueued.push(event.eventKey)
        else eventsAlreadyPresent.push(event.eventKey)
      }
    }

    const advancedNextChecks: Array<{ blockerId: string; previousNextCheck: string; nextCheck: string }> = []
    if (options.enqueue !== false) {
      for (const blocker of state.openBlockers ?? []) {
        const due = Number.isFinite(Date.parse(blocker.nextCheck)) && Date.parse(blocker.nextCheck) <= Date.parse(now)
        if (!due) continue
        const nextCheck = new Date(Date.parse(now) + DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS).toISOString()
        updateWorkOrderBlocker(store, {
          blockerId: blocker.id,
          nextCheck,
          actor: options.actor ?? 'manager',
          at: now,
          note: '到达约定复查时间，已生成 Manager 复查事件并重新安排下次复查'
        })
        advancedNextChecks.push({ blockerId: blocker.id, previousNextCheck: blocker.nextCheck, nextCheck })
      }
    }

    const existing = getWorkOrderRecheckRun(store, state.order.id)
    const runCount = (existing?.runCount ?? 0) + 1
    const hash = planHash(plan)
    store.db
      .prepare(
        `INSERT INTO work_order_recheck_runs
           (order_id, project_id, last_checked_at, last_plan_hash, last_event_keys_json, run_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_id) DO UPDATE SET
           last_checked_at = excluded.last_checked_at, last_plan_hash = excluded.last_plan_hash,
           last_event_keys_json = excluded.last_event_keys_json, run_count = excluded.run_count,
           updated_at = excluded.updated_at`
      )
      .run(state.order.id, state.order.projectId, now, hash, JSON.stringify(plan.mergedEventKeys), runCount, now)

    store.recordAudit({
      projectId: state.order.projectId,
      actor: options.actor ?? 'manager',
      action: 'work_order.recheck_planned',
      eventType: 'work_order_recheck',
      decision: 'allowed',
      reason: '确定性工单复查：' + plan.expectedChecks.length + ' 项检查，' + eventsEnqueued.length + ' 条新事件',
      metadataJson: JSON.stringify({
        orderId: state.order.id,
        baselineVersion: state.order.baselineVersion,
        expectedChecks: plan.expectedChecks,
        mergedEventKeys: plan.mergedEventKeys,
        newEventKeys: plan.newEventKeys,
        affectedCriterionIds: plan.affectedCriterionIds,
        affectedTaskIds: plan.affectedTaskIds,
        blockersCreated: blockersCreated.map((blocker) => blocker.id),
        blockersMerged: blockersMerged.map((blocker) => blocker.id),
        eventsEnqueued,
        advancedNextChecks
      })
    })

    return {
      orderId: state.order.id,
      plan,
      blockersCreated,
      blockersMerged,
      duplicateSourceEvents,
      eventsEnqueued,
      eventsAlreadyPresent: [...new Set(eventsAlreadyPresent)],
      advancedNextChecks,
      checkedAt: now,
      runCount
    }
  })
}

export const recheckWorkOrder = runWorkOrderRecheck
export const getRecheckRun = getWorkOrderRecheckRun
