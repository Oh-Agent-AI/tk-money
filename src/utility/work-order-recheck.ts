/**
 * TK-Money V1.4 R4 M5-D（PM-10）：确定性的 Manager 复查计划（纯函数，不读 DB / 时钟）。
 *
 * 输入是同版本工单状态快照（WorkOrderRecheckInput），输出：
 * - checks / expectedChecks：本轮应做的确定性检查（任务失败、交付退回、取消级联缺口、
 *   证据失效 / 版本变更、数据更新、约定复查到期）；
 * - mergedEventKeys / newEventKeys：按同条件（mergeKey）合并后的 manager_events eventId；
 * - affectedCriterionIds / affectedTaskIds、仍可就绪的 readyTaskIds（AT-08）。
 *
 * 不调用模型；是否入队 manager_events 由 runWorkOrderRecheck 决定（沿用既有租约 / 重试 /
 * needs_manual 机制）。
 */
import { createHash } from 'node:crypto'
import type {
  WorkOrderBlockerAlternative,
  WorkOrderBlockerFact,
  WorkOrderBlockerKind,
  WorkOrderRecheckCheck,
  WorkOrderRecheckEventGroup,
  WorkOrderRecheckInput,
  WorkOrderRecheckPlan,
  WorkOrderRecheckTaskState
} from '../shared/work-order-blockers-contracts'
import { DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS } from '../shared/work-order-blockers-contracts'
import type { WorkOrderCoveragePath, WorkOrderCoverageReport, WorkOrderCoverageTask } from '../shared/work-order-coverage-contracts'
import { computeWorkOrderCoverage } from './work-order-coverage'

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort()
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
}

function minIso(values: Array<string | null | undefined>): string | null {
  let best: { iso: string; ms: number } | null = null
  for (const value of values) {
    const ms = parseMs(value)
    if (ms === null || value == null) continue
    if (best === null || ms < best.ms) best = { iso: value, ms }
  }
  return best ? best.iso : null
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

function descendantsOf(tasks: readonly WorkOrderRecheckTaskState[], taskId: string): string[] {
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    const parents = task.dependsOnTaskIds ?? (task.parentTaskId ? [task.parentTaskId] : [])
    for (const parentId of parents) {
      const list = children.get(parentId) ?? []
      list.push(task.id)
      children.set(parentId, list)
    }
  }
  const out: string[] = []
  const queue = [taskId]
  const seen = new Set<string>([taskId])
  while (queue.length > 0) {
    const current = queue.shift() as string
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      out.push(child)
      queue.push(child)
    }
  }
  return out.sort()
}

function criteriaForTask(coverage: WorkOrderCoverageReport, taskId: string): string[] {
  return coverage.criteria
    .filter((criterion) =>
      criterion.directTaskIds.includes(taskId) ||
      criterion.supportTaskIds.includes(taskId) ||
      criterion.paths.some((path) => path.taskIds.includes(taskId))
    )
    .map((criterion) => criterion.criterionId)
    .sort()
}

function tasksForCriteria(coverage: WorkOrderCoverageReport, criterionIds: readonly string[]): string[] {
  const ids = new Set(criterionIds)
  const out = new Set<string>()
  for (const criterion of coverage.criteria) {
    if (!ids.has(criterion.criterionId)) continue
    for (const id of criterion.directTaskIds) out.add(id)
    for (const id of criterion.supportTaskIds) out.add(id)
    for (const path of criterion.paths) for (const id of path.taskIds) out.add(id)
  }
  return [...out].sort()
}

function pathAlternatives(criterionId: string, paths: readonly WorkOrderCoveragePath[]): WorkOrderBlockerAlternative[] {
  const viable = paths.filter((path) => path.viable).slice(0, 3)
  return viable.map((path) => ({
    id: 'path:' + criterionId + ':' + path.taskIds.join('>'),
    kind: 'use_path' as const,
    label: '沿用仍可行的路径',
    detail: '任务链 ' + path.taskIds.join(' → ') + '（' + path.via + '）仍可行；责任人 ' +
      (path.owner ?? '未指派') + '，复查时间 ' + (path.reviewAt ?? '未约定') + '。',
    criterionIds: [criterionId],
    taskIds: [...path.taskIds],
    estimatedCostUsd: path.estimatedCostUsd
  }))
}

function buildAlternatives(
  coverage: WorkOrderCoverageReport,
  criterionIds: readonly string[],
  failedTaskIds: readonly string[]
): WorkOrderBlockerAlternative[] {
  const alternatives: WorkOrderBlockerAlternative[] = []
  const byId = new Map<string, WorkOrderBlockerAlternative>()
  const push = (alternative: WorkOrderBlockerAlternative): void => {
    if (byId.has(alternative.id)) return
    byId.set(alternative.id, alternative)
    alternatives.push(alternative)
  }
  for (const criterionId of criterionIds) {
    const criterion = coverage.criteria.find((item) => item.criterionId === criterionId)
    if (!criterion) continue
    for (const alternative of pathAlternatives(criterionId, criterion.paths)) push(alternative)
    if (criterion.gap) {
      push({
        id: 'replan:' + criterionId,
        kind: 'replan',
        label: '提交计划补丁补足缺口',
        detail: criterion.remediation.length > 0 ? criterion.remediation.join(' ') : '为必需条件补充可执行的直接覆盖路径。',
        criterionIds: [criterionId],
        taskIds: [...criterion.directTaskIds, ...criterion.supportTaskIds]
      })
    }
    push({
      id: 'decision:' + criterionId,
      kind: 'request_decision',
      label: '提交 CEO 决策（调整期限 / 预算 / 必需交付）',
      detail: '改动已确认目标、必要交付或预算需 CEO 按具体版本重新确认；未批准不得自动加费。',
      requiresApproval: true,
      criterionIds: [criterionId]
    })
    if (criterion.gap) {
      push({
        id: 'accept_gap:' + criterionId,
        kind: 'accept_gap',
        label: '按实际结果结案（可能降级）',
        detail: '缺口保留并如实结案需要 CEO 确认，不得默认降低验收标准。',
        requiresApproval: true,
        criterionIds: [criterionId]
      })
    }
  }
  for (const taskId of failedTaskIds) {
    push({
      id: 'retry:' + taskId,
      kind: 'retry',
      label: '按原契约有界重试',
      detail: '沿用原授权与既有重试额度；已提交但无回执的外部动作先查账，避免重复执行。',
      taskIds: [taskId],
      criterionIds: [...criterionIds]
    })
  }
  return alternatives
}

/** 下一条复查：默认 now + 24h；有约定了的未来 reviewAt / deadline 时取更早者。 */
function computeNextCheck(
  input: WorkOrderRecheckInput,
  criterionIds: readonly string[],
  relatedTaskIds: readonly string[],
  blockerNextCheck?: string | null
): string {
  const nowMs = Date.parse(input.now)
  let best = nowMs + DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS
  const consider = (value: string | null | undefined): void => {
    const ms = parseMs(value)
    if (ms !== null && ms > nowMs && ms < best) best = ms
  }
  consider(input.order.deadline)
  const criteria = new Set(criterionIds)
  const tasks = new Set(relatedTaskIds)
  for (const link of input.taskLinks) {
    if (link.baselineVersion !== input.order.baselineVersion) continue
    if (!tasks.has(link.taskId) && !link.criterionIds.some((id) => criteria.has(id))) continue
    consider(link.reviewAt)
  }
  if (blockerNextCheck) consider(blockerNextCheck)
  return new Date(best).toISOString()
}

interface DraftCheck extends Omit<WorkOrderRecheckCheck, 'eventKey' | 'alreadyEnqueued'> {}

const CHECK_KIND_ORDER: Record<WorkOrderBlockerKind, number> = {
  task_failed: 0,
  delivery_rejected: 1,
  evidence_invalidated: 2,
  evidence_version_changed: 3,
  cancellation_gap: 4,
  coverage_gap: 5,
  data_updated: 6,
  recheck_due: 7,
  manual: 8
}

/** 触发型检查（任务失败 / 退回 / 证据复核）排在派生缺口之前，让合并 blocker 的 kind 取起因。 */
function sortCheckKeys(checks: readonly DraftCheck[]): DraftCheck[] {
  return [...checks].sort((a, b) =>
    CHECK_KIND_ORDER[a.kind] - CHECK_KIND_ORDER[b.kind] || a.checkKey.localeCompare(b.checkKey)
  )
}

export function planWorkOrderRecheck(input: WorkOrderRecheckInput): WorkOrderRecheckPlan {
  const { order, criteria, taskLinks } = input
  const nowMs = Date.parse(input.now)
  if (!Number.isFinite(nowMs)) throw new Error('planWorkOrderRecheck: now 必须是可解析的 ISO 时间')
  const linkedIds = new Set(taskLinks
    .filter(link => link.orderId === order.id && link.projectId === order.projectId && link.baselineVersion === order.baselineVersion)
    .map(link => link.taskId))
  const linkedTasks = input.tasks.filter(task => linkedIds.has(task.id))
  const coverage = computeWorkOrderCoverage({
    orderId: order.id,
    projectId: order.projectId,
    baselineVersion: order.baselineVersion,
    ownerId: order.ownerId,
    deadline: order.deadline,
    criteria,
    taskLinks,
    tasks: input.tasks.map((task) => ({ ...task, projectId: order.projectId })) as WorkOrderCoverageTask[],
    evidence: input.evidence ?? [],
    now: input.now
  }, linkedIds)
  const drafts: DraftCheck[] = []
  const failedTaskIds: string[] = []
  const lastRecheckMs = parseMs(input.lastRecheckAt)

  const base = (checkKey: string, kind: WorkOrderBlockerKind, mergeKey: string) => ({
    checkKey,
    kind,
    mergeKey,
    sourceEventId: 'wo-recheck:' + order.id + ':' + checkKey
  })

  // 1. 任务失败
  for (const task of linkedTasks) {
    if (task.status !== 'failed') continue
    failedTaskIds.push(task.id)
    const criterionIds = criteriaForTask(coverage, task.id)
    const taskIds = sortUnique([task.id, ...descendantsOf(linkedTasks, task.id)])
    const facts: WorkOrderBlockerFact[] = [{
      code: 'TASK_FAILED',
      message: '任务「' + task.title + '」状态为 failed' + (task.errorMessage ? '：' + task.errorMessage : ''),
      taskId: task.id,
      data: { status: task.status, blockedReason: task.blockedReason ?? null, assignee: task.assignee ?? null }
    }]
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':task:' + task.id
    const alternatives = buildAlternatives(coverage, criterionIds, [task.id])
    drafts.push({
      ...base('task_failed:' + task.id + (task.failureTransitionId ? ':' + task.failureTransitionId : ''), 'task_failed', mergeKey),
      criterionIds,
      taskIds,
      reason: '任务「' + task.title + '」执行失败，需要 Manager 复查受影响条件并给出替代路径。',
      facts,
      alternatives,
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, criterionIds, taskIds),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 2. 交付退回（reviewTask reject 写 reviewFeedback 并回到 todo）
  for (const task of linkedTasks) {
    if (task.status !== 'todo' || !task.reviewFeedback || !task.reviewFeedback.trim()) continue
    const criterionIds = criteriaForTask(coverage, task.id)
    const taskIds = sortUnique([task.id, ...descendantsOf(linkedTasks, task.id)])
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':task:' + task.id
    drafts.push({
      ...base('delivery_rejected:' + task.id + ':' + (task.updatedAt ?? ''), 'delivery_rejected', mergeKey),
      criterionIds,
      taskIds,
      reason: '任务「' + task.title + '」的交付被退回：' + task.reviewFeedback.trim(),
      facts: [{
        code: 'TASK_DELIVERY_REJECTED',
        message: '任务「' + task.title + '」的交付被退回：' + task.reviewFeedback.trim(),
        taskId: task.id,
        data: { feedback: task.reviewFeedback, updatedAt: task.updatedAt ?? null }
      }],
      alternatives: buildAlternatives(coverage, criterionIds, [task.id]),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, criterionIds, taskIds),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 3. 覆盖缺口（含取消级联造成的缺口）
  for (const criterionId of coverage.gapCriterionIds) {
    const criterion = coverage.criteria.find((item) => item.criterionId === criterionId)
    if (!criterion) continue
    const cancelled = criterion.reasons.includes('TASK_CANCELLED') ||
      criterion.paths.some((path) => path.state === 'cancelled')
    const kind: WorkOrderBlockerKind = cancelled ? 'cancellation_gap' : 'coverage_gap'
    const taskIds = sortUnique([
      ...criterion.directTaskIds,
      ...criterion.supportTaskIds,
      ...criterion.paths.flatMap((path) => path.taskIds),
      ...criterion.paths.flatMap((path) => path.taskIds.flatMap((id) => descendantsOf(linkedTasks, id)))
    ])
    const reason = cancelled
      ? '取消 / 级联后必需条件「' + criterion.statement + '」失去覆盖路径。'
      : '必需条件「' + criterion.statement + '」覆盖缺口（' + criterion.status + '）。'
    drafts.push({
      ...base('gap:' + criterionId, kind, order.id + ':criterion:' + criterionId),
      criterionIds: [criterionId],
      taskIds,
      reason,
      facts: [{
        code: cancelled ? 'CANCELLATION_GAP' : 'COVERAGE_GAP',
        message: reason + ' 判定原因：' + criterion.reasons.join(', '),
        criterionId,
        data: { status: criterion.status, reasons: criterion.reasons }
      }],
      alternatives: buildAlternatives(coverage, [criterionId], []),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, [criterionId], taskIds),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 4. 验收待复核标记：证据失效 / 版本变更 / 基线改版（同属证据需重新核对）
  for (const review of input.evidenceReviews ?? []) {
    const kind: WorkOrderBlockerKind = review.code === 'evidence_revoked'
      ? 'evidence_invalidated'
      : review.code === 'evidence_version_changed'
        ? 'evidence_version_changed'
        : review.code === 'baseline_changed'
          ? 'evidence_version_changed'
          : 'manual'
    const criterionIds = review.criterionId ? [review.criterionId] : []
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':review:' + review.id
    const reason = review.code === 'evidence_revoked'
      ? '已签收证据被撤销，原结论需复核。'
      : review.code === 'evidence_version_changed'
        ? '证据出现新版本，旧审批不再适用于新版。'
        : review.code === 'baseline_changed'
          ? '工单基线已改版，原验收快照只作历史。'
          : '验收快照被人工标记待复核。'
    drafts.push({
      ...base('evidence_review:' + review.id, kind, mergeKey),
      criterionIds,
      taskIds: [],
      reason: reason + (review.detail ? ' ' + review.detail : ''),
      facts: [{
        code: 'ACCEPTANCE_REVIEW_' + review.code.toUpperCase(),
        message: reason + (review.detail ? ' ' + review.detail : ''),
        criterionId: review.criterionId ?? null,
        data: { reviewId: review.id, code: review.code, evidenceId: review.evidenceId ?? null }
      }],
      alternatives: buildAlternatives(coverage, criterionIds, []),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, criterionIds, []),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 5. 数据更新：只看上次复查之后新到的已归属观察（首次复查把已有观察视为新数据）
  const freshObservations = (input.observations ?? []).filter((observation) => {
    if (lastRecheckMs === null) return true
    const ms = Math.max(parseMs(observation.createdAt) ?? 0, parseMs(observation.observedAt) ?? 0)
    return ms > lastRecheckMs
  })
  const observationsByCriterion = new Map<string, typeof freshObservations>()
  for (const observation of freshObservations) {
    const key = observation.criterionId ?? '(' + observation.id + ')'
    const list = observationsByCriterion.get(key) ?? []
    list.push(observation)
    observationsByCriterion.set(key, list)
  }
  for (const [key, list] of observationsByCriterion) {
    const criterionId = list[0].criterionId ?? null
    const criterionIds = criterionId ? [criterionId] : []
    const taskIds = tasksForCriteria(coverage, criterionIds)
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':data_updated:' + key
    drafts.push({
      ...base('data_updated:' + key + ':' + list.map((item) => item.id).sort().join('+'), 'data_updated', mergeKey),
      criterionIds,
      taskIds,
      reason: '归因到工单的数据有更新，需要重算结论并复查是否改变判断。',
      facts: [{
        code: 'DATA_UPDATED',
        message: '数据更新：' + list.length + ' 条观察（' + list.map((item) => item.id).join(', ') + '）',
        criterionId,
        data: { observationIds: list.map((item) => item.id) }
      }],
      alternatives: buildAlternatives(coverage, criterionIds, []),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, criterionIds, taskIds),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 6. 约定复查时间到达：open blocker 的 nextCheck / task link 的 reviewAt
  for (const blocker of input.openBlockers ?? []) {
    const dueMs = parseMs(blocker.nextCheck)
    if (dueMs === null || dueMs > nowMs) continue
    drafts.push({
      ...base('blocker_due:' + blocker.id + ':' + blocker.nextCheck, 'recheck_due', blocker.mergeKey),
      criterionIds: [...blocker.criterionIds],
      taskIds: [...blocker.taskIds],
      reason: '阻塞「' + blocker.reason + '」到达约定复查时间 ' + blocker.nextCheck + '。',
      facts: [{ code: 'BLOCKER_RECHECK_DUE', message: '约定复查时间到达：' + blocker.nextCheck, data: { blockerId: blocker.id } }],
      alternatives: blocker.alternatives,
      owner: blocker.owner,
      decideBy: blocker.decideBy,
      nextCheck: addMs(input.now, DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS),
      requiresModel: true,
      createsBlocker: false
    })
  }
  for (const link of taskLinks) {
    if (link.baselineVersion !== order.baselineVersion) continue
    const dueMs = parseMs(link.reviewAt)
    if (dueMs === null || dueMs > nowMs) continue
    const criterionIds = [...link.criterionIds].sort()
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':link_review:' + link.id
    drafts.push({
      ...base('link_review_due:' + link.id + ':' + (link.reviewAt ?? ''), 'recheck_due', mergeKey),
      criterionIds,
      taskIds: [link.taskId],
      reason: '任务关联约定的复查时间 ' + (link.reviewAt ?? '') + ' 已到达。',
      facts: [{ code: 'LINK_REVIEW_DUE', message: 'TaskLink 复查时间到达', taskId: link.taskId, data: { linkId: link.id, reviewAt: link.reviewAt } }],
      alternatives: buildAlternatives(coverage, criterionIds, []),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: addMs(input.now, DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS),
      requiresModel: true,
      createsBlocker: true
    })
  }

  // 7. 宿主显式登记的其它触发信号（如同步交付退回 / 外部数据更新）
  for (const signal of input.signals ?? []) {
    const criterionIds = sortUnique(signal.criterionIds ?? [])
    const taskIds = signal.taskId ? [signal.taskId] : []
    const mergeKey = criterionIds.length > 0
      ? order.id + ':criterion:' + criterionIds.join('|')
      : order.id + ':signal:' + signal.sourceEventId
    drafts.push({
      ...base('signal:' + signal.sourceEventId, signal.kind, mergeKey),
      criterionIds,
      taskIds,
      reason: signal.reason ?? ('宿主登记的 ' + signal.kind + ' 事件'),
      facts: signal.facts ?? [{ code: 'HOST_SIGNAL', message: signal.reason ?? signal.kind }],
      alternatives: buildAlternatives(coverage, criterionIds, taskIds),
      owner: order.ownerId,
      decideBy: null,
      nextCheck: computeNextCheck(input, criterionIds, taskIds),
      requiresModel: true,
      createsBlocker: true
    })
  }

  const checks = sortCheckKeys(drafts)
  const groups = new Map<string, DraftCheck[]>()
  for (const check of checks) {
    const list = groups.get(check.mergeKey) ?? []
    list.push(check)
    groups.set(check.mergeKey, list)
  }
  const known = new Set(input.knownEventIds ?? [])
  const events: WorkOrderRecheckEventGroup[] = []
  const eventKeyByMerge = new Map<string, string>()
  for (const [mergeKey, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const checkKeys = group.map((item) => item.checkKey).sort()
    const eventKey = 'work_order_recheck:' + order.id + ':' + shortHash(mergeKey + '|' + checkKeys.join('|'))
    eventKeyByMerge.set(mergeKey, eventKey)
    const kinds = group.map((item) => item.kind)
    const kind = kinds.includes('cancellation_gap') ? 'cancellation_gap'
      : kinds.includes('coverage_gap') ? 'coverage_gap'
      : kinds.includes('task_failed') ? 'task_failed'
      : kinds.includes('delivery_rejected') ? 'delivery_rejected'
      : kinds[0]
    events.push({
      eventKey,
      mergeKey,
      kind,
      checkKeys,
      criterionIds: sortUnique(group.flatMap((item) => item.criterionIds)),
      taskIds: sortUnique(group.flatMap((item) => item.taskIds)),
      requiresModel: group.some((item) => item.requiresModel),
      alreadyEnqueued: known.has(eventKey)
    })
  }
  const completeChecks: WorkOrderRecheckCheck[] = checks.map((check) => {
    const eventKey = eventKeyByMerge.get(check.mergeKey) as string
    return { ...check, eventKey, alreadyEnqueued: known.has(eventKey) }
  })
  const affectedCriterionIds = sortUnique([
    ...completeChecks.flatMap((check) => check.criterionIds),
    ...coverage.gapCriterionIds
  ])
  const affectedTaskIds = sortUnique([
    ...completeChecks.flatMap((check) => check.taskIds),
    ...coverage.affectedTaskIds
  ])
  const affectedTaskSet = new Set(affectedTaskIds)
  const nextCheckAt = minIso(completeChecks.map((check) => check.nextCheck))
  const eventKeys = events.map((event) => event.eventKey)

  return {
    orderId: order.id,
    projectId: order.projectId,
    baselineVersion: order.baselineVersion,
    evaluatedAt: input.now,
    checks: completeChecks,
    expectedChecks: completeChecks.map((check) => check.checkKey),
    events,
    mergedEventKeys: eventKeys,
    newEventKeys: events.filter((event) => !event.alreadyEnqueued).map((event) => event.eventKey),
    affectedCriterionIds,
    affectedTaskIds,
    readyTaskIds: coverage.readyTaskIds.filter((taskId) => !affectedTaskSet.has(taskId)),
    blockedTaskIds: coverage.blockedTaskIds,
    nextCheckAt,
    requiresModel: events.some((event) => event.requiresModel),
    coverage,
    evaluation: input.evaluation ?? null
  }
}
