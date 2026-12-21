/**
 * TK-Money V1.4 R4 M6-A（PM-17–18）：工单桌面总览 / 详情的只读组合服务。
 *
 * 只复用既有读取函数（getOrderSummary / listWorkOrderEvidence / getWorkOrderCoverage /
 * listWorkOrderDisputes / listWorkOrders），不新增表、迁移或写操作。
 * - 所有读取都先按 projectId 校验项目，并按工单归属过滤；跨项目读取统一回答“不存在或不属于该项目”。
 * - 覆盖引擎的 evidence 输入只来自当前 baseline 的 evaluateOrder 结果（passed / failed /
 *   inconclusive / pending），没有从任务完成状态推导证据的分支。
 */
import type {
  WorkOrderEvaluation,
  WorkOrderEvidence,
  WorkOrderEvaluationIssueCode
} from '../../shared/work-order-contracts'
import type {
  WorkOrderCoverageEvidence,
  WorkOrderCoverageReport
} from '../../shared/work-order-coverage-contracts'
import type {
  WorkOrderDetailTask,
  WorkOrderDetailView,
  WorkOrderEvidenceSummary,
  WorkOrderOverviewItem
} from '../../shared/work-order-view-contracts'
import { getOrderSummary, listWorkOrders } from './work-orders'
import { listWorkOrderDisputes, listWorkOrderEvidence } from './work-order-acceptance'
import { getWorkOrderCoverage } from './work-order-coverage'
import { listWorkOrderBlockers } from './work-order-blockers'
import { nowIso, withTransaction } from './store-shared'
import type { AdeStore } from './store'

/** IPC 参数与宿主调用共用的 ID 守卫；空白字符串、非字符串直接拒绝。 */
export function requireWorkOrderViewId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(field + ' 必须是非空字符串')
  }
  return value.trim()
}

/**
 * 把当前 baseline 的逐条件判定转成覆盖引擎可消费的证据。
 * 只有 evaluateOrder 判定 passed 的才给 verdict=passed（verified 只来自这里）；
 * 缺证据的结果没有 evidenceId，不会凭空生成覆盖证据。
 */
export function coverageEvidenceFromEvaluation(
  evaluation: WorkOrderEvaluation | null | undefined
): WorkOrderCoverageEvidence[] {
  if (!evaluation) return []
  const evidence: WorkOrderCoverageEvidence[] = []
  for (const result of evaluation.results) {
    if (!result.evidenceId) continue
    const verdict: WorkOrderCoverageEvidence['verdict'] =
      result.status === 'passed'
        ? 'passed'
        : result.status === 'failed'
          ? 'failed'
          : result.status === 'unknown'
            ? 'inconclusive'
            : 'pending'
    evidence.push({
      id: result.evidenceId,
      orderId: evaluation.orderId,
      baselineVersion: evaluation.baselineVersion,
      criterionId: result.criterionId,
      verdict,
      taskId: null,
      recordedAt: result.observedAt,
      sourceRef: result.evidenceHash,
      note: result.code ?? result.status
    })
  }
  return evidence
}

function latestObservedAt(evidence: readonly WorkOrderEvidence[]): string | null {
  let latest: string | null = null
  let latestMs = Number.NEGATIVE_INFINITY
  for (const item of evidence) {
    const ms = Date.parse(item.observedAt)
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms
      latest = item.observedAt
    }
  }
  return latest
}

function evidenceSummaryOf(evidence: readonly WorkOrderEvidence[]): WorkOrderEvidenceSummary {
  const active = evidence.filter((item) => item.status === 'active')
  return {
    total: evidence.length,
    active: active.length,
    revoked: evidence.filter((item) => item.status === 'revoked').length,
    superseded: evidence.filter((item) => item.status === 'superseded').length,
    criteriaWithActiveEvidence: new Set(active.map((item) => item.criterionId)).size,
    latestObservedAt: latestObservedAt(evidence)
  }
}

function nextReviewAt(taskLinks: { reviewAt: string | null }[], asOf: string): string | null {
  const cutoff = Date.parse(asOf)
  let next: string | null = null
  let nextMs = Number.POSITIVE_INFINITY
  for (const link of taskLinks) {
    if (!link.reviewAt) continue
    const ms = Date.parse(link.reviewAt)
    if (!Number.isFinite(ms)) continue
    if (Number.isFinite(cutoff) && ms < cutoff) continue
    if (ms < nextMs) {
      nextMs = ms
      next = link.reviewAt
    }
  }
  return next
}

function buildOverviewItem(
  store: AdeStore,
  summary: NonNullable<ReturnType<typeof getOrderSummary>>,
  readAt: string
): WorkOrderOverviewItem {
  const progress = summary.progress
  const coverage: WorkOrderCoverageReport | null = progress
    ? getWorkOrderCoverage(store, summary.orderId, {
        evidence: coverageEvidenceFromEvaluation(progress),
        now: progress.evaluatedAt
      })
    : null
  const acceptance = summary.acceptance?.acceptance ?? null
  const issueCodes: WorkOrderEvaluationIssueCode[] = []
  for (const issue of progress?.issues ?? []) {
    if (!issueCodes.includes(issue.code)) issueCodes.push(issue.code)
  }
  return {
    orderId: summary.orderId,
    projectId: summary.projectId,
    title: summary.title,
    ownerId: summary.ownerId,
    state: summary.state,
    revision: summary.revision,
    baselineVersion: summary.baselineVersion,
    outcome: progress?.outcome ?? null,
    acceptanceVerdict: acceptance?.verdict ?? null,
    acceptanceBaselineVersion: acceptance?.baselineVersion ?? null,
    acceptanceSignedAt: acceptance?.signedAt ?? null,
    needsReview: summary.acceptance?.needsReview ?? false,
    hasPendingProposal: summary.pendingProposal !== null,
    pendingProposalTargetVersion: summary.pendingProposal?.targetBaselineVersion ?? null,
    openDisputeCount: progress?.openDisputeIds.length ?? 0,
    criteriaTotal: summary.counts.criteriaTotal,
    criteriaRequired: summary.counts.criteriaRequired,
    requiredPassedCount: progress?.requiredPassedCount ?? 0,
    requiredFailedCount: progress?.requiredFailedCount ?? 0,
    requiredPendingCount: progress?.requiredPendingCount ?? 0,
    requiredUnknownCount: progress?.requiredUnknownCount ?? 0,
    requiredEvidenceCoverage: progress?.requiredEvidenceCoverage ?? 0,
    gapCriterionIds: coverage?.gapCriterionIds ?? [],
    issueCodes,
    deadline: summary.baseline?.deadline ?? null,
    nextReviewAt: nextReviewAt(summary.taskLinks, progress?.evaluatedAt ?? readAt),
    lastTransitionAt: summary.timestamps.lastTransitionAt,
    createdAt: summary.timestamps.createdAt,
    updatedAt: summary.timestamps.updatedAt
  }
}

/** 项目工单总览；只返回 projectId 下的工单，先验证项目存在。 */
export function listWorkOrderOverviews(store: AdeStore, projectId: unknown): WorkOrderOverviewItem[] {
  const pid = requireWorkOrderViewId(projectId, 'projectId')
  if (!store.getProject(pid)) throw new Error('项目不存在: ' + pid)
  return withTransaction(store, () => {
    const readAt = nowIso()
    const rows: WorkOrderOverviewItem[] = []
    for (const order of listWorkOrders(store, pid)) {
      const summary = getOrderSummary(store, order.id)
      if (!summary || summary.projectId !== pid) continue
      rows.push(buildOverviewItem(store, summary, readAt))
    }
    return rows
  })
}

/**
 * 工单详情（只读）。projectId 与 orderId 都必须非空；先验证项目，再验证订单归属。
 * 不属于给定项目的工单与不存在的工单返回同一句错误，避免跨项目泄漏存在性。
 */
export function getWorkOrderDetailView(
  store: AdeStore,
  projectId: unknown,
  orderId: unknown
): WorkOrderDetailView {
  const pid = requireWorkOrderViewId(projectId, 'projectId')
  const oid = requireWorkOrderViewId(orderId, 'orderId')
  return withTransaction(store, () => {
    if (!store.getProject(pid)) throw new Error('项目不存在: ' + pid)
    const summary = getOrderSummary(store, oid)
    if (!summary || summary.projectId !== pid || summary.orderId !== oid) {
      throw new Error('工单不存在或不属于该项目: ' + oid)
    }
    const tasks: WorkOrderDetailTask[] = summary.taskLinks
      .filter((link) => link.projectId === pid && link.orderId === oid)
      .map((link) => {
        const task = store.getTask(link.taskId)
        const dependencies = task ? store.listTaskDependencies(task.id) : []
        const safeTask =
          task && task.projectId === pid
            ? {
                id: task.id,
                title: task.title,
                status: task.status,
                assignee: task.assignee,
                parentTaskId: dependencies.length === 1 ? dependencies[0]!.upstreamTaskId : null,
                blockedReason: task.blockedReason
              }
            : null
        return { link, task: safeTask }
      })
    const evidence = summary.baselineVersion > 0
      ? listWorkOrderEvidence(store, oid, { baselineVersion: summary.baselineVersion }).filter(
          (item) => item.projectId === pid && item.orderId === oid
        )
      : []
    const coverage = summary.baselineVersion > 0
      ? getWorkOrderCoverage(store, oid, {
          evidence: coverageEvidenceFromEvaluation(summary.progress),
          now: summary.progress?.evaluatedAt
        })
      : null
    return {
      projectId: pid,
      orderId: oid,
      readAt: nowIso(),
      summary,
      tasks,
      evidence,
      evidenceSummary: evidenceSummaryOf(evidence),
      coverage,
      openDisputes: listWorkOrderDisputes(store, oid, 'open'),
      openBlockers: listWorkOrderBlockers(store, { orderId: oid, state: 'open' }).filter(
        (blocker) => blocker.projectId === pid && blocker.orderId === oid
      )
    }
  })
}
