import type { ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import type {
  WorkOrderCriterionResultStatus,
  WorkOrderState
} from '@shared/work-order-contracts'
import type {
  WorkOrderDetailView
} from '@shared/work-order-view-contracts'
import { WorkOrderActionsPanel } from './WorkOrderActionsPanel'
import { WorkOrderAcceptancePanel } from './WorkOrderAcceptancePanel'
import { WorkOrderBlockersPanel } from './WorkOrderBlockersPanel'
import {
  WORK_ORDER_CONSTRAINT_KIND_LABEL,
  WORK_ORDER_COVERAGE_STATUS_LABEL,
  WORK_ORDER_EVIDENCE_KIND_LABEL,
  WORK_ORDER_EVIDENCE_STATUS_LABEL,
  WORK_ORDER_ISSUE_LABEL,
  WORK_ORDER_LINK_PURPOSE_LABEL,
  WORK_ORDER_OUTCOME_LABEL,
  WORK_ORDER_RESULT_STATUS_LABEL,
  WORK_ORDER_REVIEW_CODE_LABEL,
  WORK_ORDER_STATE_LABEL,
  WORK_ORDER_TASK_STATUS_LABEL,
  WORK_ORDER_VERDICT_LABEL,
  buildWorkOrderCriterionRows,
  describeEvidenceSummary,
  describeWorkOrderNextStep,
  formatWorkOrderHash,
  formatWorkOrderRatio,
  formatWorkOrderTime,
  formatWorkOrderValue,
  getWorkOrderAttention,
  type WorkOrderAttentionSource,
  type WorkOrderCriterionRow
} from './work-order-helpers'

const STATE_TONE: Record<WorkOrderState, string> = {
  draft: 'border-border bg-surface text-fg-muted',
  clarifying: 'border-amber-500/35 bg-warning-surface text-warning-fg',
  pending_confirmation: 'border-amber-500/35 bg-warning-surface text-warning-fg',
  active: 'border-sky-500/35 bg-sky-500/10 text-sky-500',
  paused: 'border-border bg-surface text-fg-muted',
  in_review: 'border-violet-500/35 bg-violet-500/10 text-violet-400',
  closed: 'border-emerald-500/30 bg-success-surface text-success-fg',
  cancelled: 'border-border bg-surface text-fg-muted'
}

const RESULT_TONE: Record<WorkOrderCriterionResultStatus, string> = {
  passed: 'border-emerald-500/30 bg-success-surface text-success-fg',
  failed: 'border-rose-500/35 bg-danger-surface text-danger-fg',
  unknown: 'border-amber-500/35 bg-warning-surface text-warning-fg',
  pending: 'border-border bg-surface text-fg-muted'
}

function Badge({ className, children }: { className: string; children: ReactNode }): ReactNode {
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${className}`}>
      {children}
    </span>
  )
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }): ReactNode {
  return (
    <div className="rounded-xl border border-border bg-panel/50 px-3 py-2">
      <div className="text-[10px] text-fg-subtle">{label}</div>
      <div className="text-sm font-semibold text-foreground font-mono">{value}</div>
      {hint && <div className="text-[10px] text-fg-subtle leading-relaxed">{hint}</div>}
    </div>
  )
}

function CriterionCard({ row }: { row: WorkOrderCriterionRow }): ReactNode {
  const { result, criterion, coverage, evidence } = row
  return (
    <li
      data-testid={`work-order-criterion-${row.criterionId}`}
      className="rounded-xl border border-border bg-panel/50 p-3 space-y-1.5"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium text-foreground leading-relaxed break-words">{row.statement}</p>
        <div className="flex flex-wrap justify-end gap-1 shrink-0">
          <Badge className="border-border bg-surface text-fg-muted">{row.required ? '必需' : '可选'}</Badge>
          <Badge className={RESULT_TONE[result.status]}>{WORK_ORDER_RESULT_STATUS_LABEL[result.status]}</Badge>
          {row.coverageGap && (
            <Badge className="border-rose-500/35 bg-danger-surface text-danger-fg">必需缺口</Badge>
          )}
        </div>
      </div>

      <div className="grid gap-x-4 gap-y-1 text-[11px] text-fg-muted sm:grid-cols-2">
        <span>目标：{row.targetLabel}</span>
        <span>实际：{row.actualValueLabel}</span>
        <span className="font-mono text-[10px]">条件 {row.criterionId}</span>
        <span>参考分：{result.score === null ? '—' : result.score}</span>
      </div>

      {criterion && (
        <div className="space-y-0.5 text-[11px] text-fg-subtle leading-relaxed break-words">
          <p>口径：{criterion.scope || '—'} · 来源：{criterion.source || '—'}</p>
          <p>核验方法：{criterion.method || '—'} · 核验人：{criterion.verifier || '—'}</p>
          {row.windowLabel && <p>核验窗口：{row.windowLabel}</p>}
        </div>
      )}

      {result.evidenceId ? (
        <p className="text-[11px] text-fg-subtle leading-relaxed break-all">
          证据 v{result.evidenceVersion ?? '?'}
          {' · '}来源 {evidence?.source || '（当前基线证据记录未找到）'}
          {' · '}观察于 {formatWorkOrderTime(result.observedAt)}
          {' · '}签收人 {result.signedBy || '—'}
          {' · '}哈希 {formatWorkOrderHash(result.evidenceHash)}
          {evidence && evidence.status !== 'active'
            ? ` · 状态 ${WORK_ORDER_EVIDENCE_STATUS_LABEL[evidence.status]}`
            : ''}
        </p>
      ) : (
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          证据：无有效证据（缺证据不当作 0，也不通过）
        </p>
      )}

      {result.code && (
        <p className="text-[11px] text-fg-subtle">
          判定码：<span className="font-mono">{result.code}</span>
        </p>
      )}
      {result.reason && <p className="text-[11px] text-fg-muted break-words leading-relaxed">说明：{result.reason}</p>}
      {result.action && (
        <p className="text-[11px] text-amber-500 break-words leading-relaxed">下一步：{result.action}</p>
      )}
      {coverage && (
        <p className="text-[11px] text-fg-subtle break-words leading-relaxed">
          覆盖：{WORK_ORDER_COVERAGE_STATUS_LABEL[coverage.status]}
          {coverage.reasons.length > 0 ? ` · 依据 ${coverage.reasons.join(' / ')}` : ''}
          {coverage.remediation.length > 0 ? ` · 补救：${coverage.remediation.join('；')}` : ''}
        </p>
      )}
    </li>
  )
}

export interface WorkOrderDetailProps {
  detail: WorkOrderDetailView
  nowMs: number
  refreshing: boolean
  onRefresh: () => void
  /** R4 M6-B：CEO 写操作成功后，用宿主返回的同一工单最新详情替换当前快照。 */
  onActionApplied: (detail: WorkOrderDetailView) => void
}

/** 工单详情：不使用任务完成率冒充达成，也不把评估结果当作已签收；写操作走宿主闸门。 */
export function WorkOrderDetail({
  detail,
  nowMs,
  refreshing,
  onRefresh,
  onActionApplied
}: WorkOrderDetailProps) {
  const summary = detail.summary
  const progress = summary.progress
  const baseline = summary.baseline
  const acceptanceState = summary.acceptance
  const acceptance = acceptanceState?.acceptance ?? null
  const coverage = detail.coverage
  const rows = buildWorkOrderCriterionRows(detail)
  // getOrderSummary().progress 的 checks 缺省为 false，恒含 CHECKS_INCOMPLETE；
  // 它不是条件问题，不能与已签收快照里真实的权限 / 成本核对结果混在一起显示。
  const conditionIssues = progress?.issues.filter((issue) => issue.code !== 'CHECKS_INCOMPLETE') ?? []

  const attentionSource: WorkOrderAttentionSource = {
    state: summary.state,
    outcome: progress?.outcome ?? null,
    needsReview: acceptanceState?.needsReview ?? false,
    hasPendingProposal: summary.pendingProposal !== null,
    pendingProposalTargetVersion: summary.pendingProposal?.targetBaselineVersion ?? null,
    openDisputeCount: detail.openDisputes.length,
    requiredFailedCount: progress?.requiredFailedCount ?? 0,
    requiredUnknownCount: progress?.requiredUnknownCount ?? 0,
    requiredPendingCount: progress?.requiredPendingCount ?? 0,
    requiredPassedCount: progress?.requiredPassedCount ?? 0,
    criteriaRequired: summary.counts.criteriaRequired,
    gapCriterionIds: coverage?.gapCriterionIds ?? [],
    deadline: baseline?.deadline ?? null
  }
  const attention = getWorkOrderAttention(attentionSource, nowMs)
  const nextStep = describeWorkOrderNextStep(attentionSource)

  return (
    <div data-testid="work-order-detail" className="mx-auto w-full max-w-4xl space-y-4 p-5 text-xs text-foreground">
      <header className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="text-base font-semibold leading-snug break-words">{summary.title}</h2>
              <Badge className={STATE_TONE[summary.state]}>{WORK_ORDER_STATE_LABEL[summary.state]}</Badge>
              {progress && (
                <Badge className="border-border bg-surface text-fg-muted">
                  评估：{WORK_ORDER_OUTCOME_LABEL[progress.outcome]}
                </Badge>
              )}
              {acceptance && (
                <Badge className="border-border bg-surface text-fg-muted">
                  签收：{WORK_ORDER_VERDICT_LABEL[acceptance.verdict]}
                </Badge>
              )}
              {attention.needsDecision && (
                <Badge className="border-amber-500/35 bg-warning-surface text-warning-fg">待决策</Badge>
              )}
              {attention.atRisk && (
                <Badge className="border-rose-500/35 bg-danger-surface text-danger-fg">风险</Badge>
              )}
              {attention.dueSoon && (
                <Badge className="border-amber-500/35 bg-warning-surface text-warning-fg">即将到期</Badge>
              )}
            </div>
            <p className="text-[11px] text-fg-subtle break-all">
              工单 {summary.orderId} · 负责人 {summary.ownerId} · 修订 r{summary.revision} · 基线 v
              {summary.baselineVersion} · 截止 {formatWorkOrderTime(baseline?.deadline)}
            </p>
            <p className="text-[10px] text-fg-subtle">
              宿主读取于 {formatWorkOrderTime(detail.readAt)}
            </p>
          </div>
          <button
            type="button"
            className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <span className="inline-flex items-center gap-1">
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? '刷新中…' : '刷新详情'}
            </span>
          </button>
        </div>
      </header>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">下一步</h3>
          <span className="text-[10px] text-fg-subtle">提示，不代替下方 CEO 操作</span>
        </div>
        <p className="leading-relaxed break-words">{nextStep}</p>
        {attention.decisionReasons.length > 0 && (
          <p className="text-[11px] text-warning-fg leading-relaxed">
            待决策：{attention.decisionReasons.join('；')}
          </p>
        )}
        {attention.riskReasons.length > 0 && (
          <p className="text-[11px] text-danger-fg leading-relaxed">
            风险：{attention.riskReasons.join('；')}
          </p>
        )}
      </section>

      <WorkOrderActionsPanel detail={detail} onApplied={onActionApplied} onRefresh={onRefresh} />

      <WorkOrderBlockersPanel detail={detail} onApplied={onActionApplied} onRefresh={onRefresh} />

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <h3 className="text-sm font-semibold">原始承诺与基线</h3>
        {baseline ? (
          <>
            <blockquote className="border-l-2 border-border pl-3 text-[11px] text-fg-muted leading-relaxed whitespace-pre-wrap break-words">
              {baseline.originalRef.quote || '未记录 CEO 原话'}
            </blockquote>
            <p className="text-[11px] text-fg-subtle break-all">
              原话来源：{baseline.originalRef.sourceKind ?? '未记录'}
              {baseline.originalRef.sourceId ? ` · ${baseline.originalRef.sourceId}` : ''}
              {' · '}记录于 {formatWorkOrderTime(baseline.originalRef.capturedAt)}
            </p>
            <div className="space-y-1 text-[11px] leading-relaxed">
              <p>意图：{baseline.intent.summary}</p>
              <p>预期结果：{baseline.intent.expectedOutcome}</p>
            </div>
            {baseline.constraints.length > 0 && (
              <ul className="space-y-1 text-[11px] text-fg-muted">
                {baseline.constraints.map((constraint) => (
                  <li key={constraint.id}>
                    <span className="mr-1 rounded border border-border bg-surface px-1 py-0.5 text-[10px]">
                      {WORK_ORDER_CONSTRAINT_KIND_LABEL[constraint.kind] ?? constraint.kind}
                    </span>
                    {constraint.statement}
                  </li>
                ))}
              </ul>
            )}
            {baseline.pendingAuthorizations.length > 0 && (
              <p className="text-[11px] text-fg-subtle">待授权：{baseline.pendingAuthorizations.join('；')}</p>
            )}
            <p className="text-[11px] text-fg-subtle">
              基线 v{baseline.version} · 批准人 {baseline.approvedBy} · 批准于 {formatWorkOrderTime(baseline.approvedAt)}
              {baseline.deadline ? ` · 截止 ${formatWorkOrderTime(baseline.deadline)}` : ''}
              {baseline.timezone ? ` · 时区 ${baseline.timezone}` : ''}
            </p>
          </>
        ) : (
          <div className="space-y-1 text-[11px] text-fg-subtle leading-relaxed">
            <p>尚未确认基线（baselineVersion {summary.baselineVersion}），没有可评估的验收条件；缺数据不显示为达成。</p>
            {summary.pendingProposal && (
              <p>
                待确认提案 v{summary.pendingProposal.targetBaselineVersion}：{summary.pendingProposal.content.title}
                {'（尚未生效，不是承诺）'}
              </p>
            )}
          </div>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold">结果评估</h3>
        {progress ? (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <StatCard label="评估结果" value={WORK_ORDER_OUTCOME_LABEL[progress.outcome]} />
              <StatCard
                label="必需条件通过"
                value={`${progress.requiredPassedCount} / ${progress.criteriaRequired}`}
                hint={`未通过 ${progress.requiredFailedCount} · 待核验 ${progress.requiredPendingCount} · 缺证据 ${progress.requiredUnknownCount}`}
              />
              <StatCard
                label="必需证据覆盖"
                value={formatWorkOrderRatio(progress.requiredEvidenceCoverage)}
                hint="仅计 passed / failed；缺数不计入覆盖"
              />
              <StatCard
                label="参考分"
                value={progress.referenceScore.score === null ? '—' : String(progress.referenceScore.score)}
                hint="不是正式验收结论"
              />
            </div>
            <p className="text-[11px] text-fg-subtle leading-relaxed">
              评估时点 {formatWorkOrderTime(progress.evaluatedAt)} · 全部条件 {progress.criteriaTotal} 项（必需{' '}
              {progress.criteriaRequired}，可选 {progress.criteriaOptional}）· 通过 {progress.passedCount} · 未通过{' '}
              {progress.failedCount} · 待核验 {progress.pendingCount} · 缺证据 {progress.unknownCount}
            </p>
            <p className="text-[10px] text-fg-subtle leading-relaxed">
              评估结果只反映当前基线的逐条件判定，不等于已签收。本次只读摘要没有提交权限/成本核对（checks 缺省），
              签收时宿主会重新评估；已签收快照里的核对结果见下方「验收状态」。
            </p>
            {conditionIssues.length > 0 && (
              <div className="space-y-1">
                <p className="text-[11px] font-medium text-fg-muted">当前条件问题（未通过 / 待核验）</p>
                <ul className="space-y-1">
                  {conditionIssues.map((issue, index) => (
                    <li
                      key={`${issue.code}:${issue.condition ?? 'none'}:${index}`}
                      className="rounded-lg border border-border bg-panel/50 px-3 py-2 text-[11px] leading-relaxed"
                    >
                      <span className="font-medium text-fg-muted">
                        {WORK_ORDER_ISSUE_LABEL[issue.code] ?? issue.code}
                      </span>
                      {issue.condition ? ` · 条件 ${issue.condition}` : ''}
                      <div className="text-fg-subtle break-words">{issue.message}</div>
                      <div className="text-fg-subtle break-words">建议：{issue.action}</div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {progress.closableVerdicts.length > 0 && (
              <p className="text-[11px] text-fg-subtle">
                当前评估下可选的结案结论（签收时会重新评估）：
                {progress.closableVerdicts.map((verdict) => WORK_ORDER_VERDICT_LABEL[verdict]).join('、')}
              </p>
            )}
          </>
        ) : (
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            尚无已确认基线，无法评估；没有结果时不会显示为达成。{summary.pendingProposal ? ' 有基线提案待确认。' : ''}
          </p>
        )}
      </section>

      <WorkOrderAcceptancePanel detail={detail} onApplied={onActionApplied} onRefresh={onRefresh} />

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">必需条件与可选条件</h3>
          <span className="text-[10px] text-fg-subtle">
            {summary.counts.criteriaRequired} 必需 · {summary.counts.criteriaOptional} 可选 · 必需在前
          </span>
        </div>
        {rows.length === 0 ? (
          <p className="text-[11px] text-fg-subtle">尚无已确认的验收条件。</p>
        ) : (
          <ul className="space-y-2">
            {rows.map((row) => (
              <CriterionCard key={row.criterionId} row={row} />
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <h3 className="text-sm font-semibold">覆盖缺口</h3>
        {coverage ? (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <StatCard label="必需缺口" value={String(coverage.summary.requiredGapCount)} />
              <StatCard label="已核验 verified" value={String(coverage.summary.verified)} />
              <StatCard label="有路径覆盖 covered" value={String(coverage.summary.covered)} />
              <StatCard
                label="部分 / 无覆盖"
                value={`${coverage.summary.partial} / ${coverage.summary.uncovered}`}
              />
            </div>
            <p className="text-[11px] text-fg-subtle leading-relaxed break-words">
              缺口条件：{coverage.gapCriterionIds.length > 0 ? coverage.gapCriterionIds.join('、') : '无'}
            </p>
            <p className="text-[11px] text-fg-subtle leading-relaxed break-words">
              受影响任务：{coverage.affectedTaskIds.length > 0 ? coverage.affectedTaskIds.join('、') : '无'}
            </p>
            <p className="text-[10px] text-fg-subtle leading-relaxed">
              覆盖证据只来自当前基线的 evaluation 结果：passed → verified，failed → failed 覆盖，
              inconclusive → 部分依据；任务 done 不会单独让条件变成 verified。评估于{' '}
              {formatWorkOrderTime(coverage.evaluatedAt)}。
            </p>
            {coverage.uncertainties.length > 0 && (
              <ul className="space-y-1 text-[11px] text-fg-subtle">
                {coverage.uncertainties.map((item, index) => (
                  <li key={`${item.code}:${item.criterionId ?? ''}:${item.taskId ?? ''}:${index}`}>
                    不确定项 · {item.kind === 'cost' ? '成本' : '时间'} · {item.message}
                  </li>
                ))}
              </ul>
            )}
            {coverage.issues.length > 0 && (
              <ul className="space-y-1 text-[11px] text-fg-subtle">
                {coverage.issues.map((issue, index) => (
                  <li key={`${issue.code}:${issue.criterionId ?? ''}:${issue.taskId ?? ''}:${issue.linkId ?? ''}:${index}`}>
                    完整性问题（{issue.severity}）· {issue.code} · {issue.message}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="text-[11px] text-fg-subtle">尚未确认基线，没有覆盖报告。</p>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <h3 className="text-sm font-semibold">验收状态</h3>
        {acceptance ? (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge className="border-border bg-surface text-fg-muted">
                签收结论：{WORK_ORDER_VERDICT_LABEL[acceptance.verdict]}
              </Badge>
              <Badge className="border-border bg-surface text-fg-muted">快照基线 v{acceptance.baselineVersion}</Badge>
              {acceptanceState?.needsReview && (
                <Badge className="border-amber-500/35 bg-warning-surface text-warning-fg">待复核</Badge>
              )}
            </div>
            <p className="text-[11px] text-fg-subtle break-all">
              签收人 {acceptance.signedBy} · 签收于 {formatWorkOrderTime(acceptance.signedAt)} · 快照{' '}
              {formatWorkOrderHash(acceptance.snapshotHash)}
            </p>
            {acceptance.reason && (
              <p className="text-[11px] text-fg-muted break-words leading-relaxed">签收理由：{acceptance.reason}</p>
            )}
            <p className="text-[11px] text-fg-subtle">
              权限核对：{acceptance.checks.permissionsVerified ? '已核对' : '未核对'} · 成本核对：
              {acceptance.checks.costsVerified ? '已核对' : '未核对'} · 证据引用 {acceptance.evidenceRefs.length} 条
            </p>
            {acceptance.baselineVersion !== summary.baselineVersion && (
              <p className="text-[11px] text-warning-fg leading-relaxed">
                此快照基于旧基线 v{acceptance.baselineVersion}，当前基线是 v{summary.baselineVersion}。
              </p>
            )}
            {acceptanceState?.needsReview && (
              <div className="rounded-lg border border-amber-500/35 bg-warning-surface px-3 py-2 space-y-1 text-[11px] text-warning-fg leading-relaxed">
                <p>旧快照保留，但当前结论待复核：</p>
                <ul className="space-y-1">
                  {(acceptanceState.openReviews ?? []).map((review) => (
                    <li key={review.id}>
                      {WORK_ORDER_REVIEW_CODE_LABEL[review.code] ?? review.code}
                      {review.detail ? ` · ${review.detail}` : ''} · 通知 {review.notifiedTo ?? '—'} ·{' '}
                      {formatWorkOrderTime(review.createdAt)}
                    </li>
                  ))}
                </ul>
                {acceptanceState.openReviews.length === 0 && (
                  <p>复核代码：{acceptance.reviewCodes.map((code) => WORK_ORDER_REVIEW_CODE_LABEL[code] ?? code).join('、')}</p>
                )}
              </div>
            )}
            {acceptanceState && acceptanceState.reviewCount > 0 && (
              <p className="text-[10px] text-fg-subtle">历史复核记录共 {acceptanceState.reviewCount} 条。</p>
            )}
          </>
        ) : (
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            尚未签收。评估结果不会自动变成签收结论；签收需逐项证据、权限与成本核对都通过。
          </p>
        )}
        {detail.openDisputes.length > 0 && (
          <ul className="space-y-1 text-[11px] text-danger-fg">
            {detail.openDisputes.map((dispute) => (
              <li key={dispute.id} className="break-words leading-relaxed">
                未解决争议{dispute.required ? '（必需）' : '（可选）'} · {dispute.statement} · 提出人{' '}
                {dispute.raisedBy}
                {dispute.criterionId ? ` · 条件 ${dispute.criterionId}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">任务链接</h3>
          <span className="text-[10px] text-fg-subtle">
            {summary.counts.taskLinks} 个链接 · 直接 {summary.counts.directLinks} · 支撑{' '}
            {summary.counts.supportLinks} · 探索 {summary.counts.explorationLinks}
          </span>
        </div>
        {detail.tasks.length === 0 ? (
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            还没有任务链接。任务完成本身不会让条件通过，也不能用任务完成率代替验收结果。
          </p>
        ) : (
          <ul className="space-y-2">
            {detail.tasks.map(({ link, task }) => (
              <li key={link.id} className="rounded-xl border border-border bg-panel/50 p-3 space-y-1 text-[11px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium text-foreground break-words">
                    {task ? task.title : `任务缺失或不属于本项目：${link.taskId}`}
                  </span>
                  {task && (
                    <Badge className="border-border bg-surface text-fg-muted">
                      {WORK_ORDER_TASK_STATUS_LABEL[task.status]}
                    </Badge>
                  )}
                  <Badge className="border-border bg-surface text-fg-muted">
                    {WORK_ORDER_LINK_PURPOSE_LABEL[link.purpose]}
                  </Badge>
                </div>
                <p className="text-fg-subtle break-all">
                  任务 {link.taskId}
                  {task ? ` · 负责人 ${task.assignee || '—'}` : ''}
                  {task?.blockedReason ? ` · 阻塞：${task.blockedReason}` : ''}
                </p>
                <p className="text-fg-subtle break-all">
                  贡献条件：{link.criterionIds.length > 0 ? link.criterionIds.join('、') : '—'} · 支撑任务：
                  {link.supports.length > 0 ? link.supports.join('、') : '—'}
                </p>
                {link.purposeNote && <p className="text-fg-subtle break-words">用途：{link.purposeNote}</p>}
                {link.question && <p className="text-fg-subtle break-words">问题：{link.question}</p>}
                {link.stopCondition && <p className="text-fg-subtle break-words">停止条件：{link.stopCondition}</p>}
                {(link.reviewAt || link.resourceLimit) && (
                  <p className="text-fg-subtle break-words">
                    {link.reviewAt ? `复查时点 ${formatWorkOrderTime(link.reviewAt)}` : ''}
                    {link.reviewAt && link.resourceLimit ? ' · ' : ''}
                    {link.resourceLimit ? `资源限制 ${link.resourceLimit}` : ''}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">证据摘要（当前基线）</h3>
          <span className="text-[10px] text-fg-subtle">{describeEvidenceSummary(detail.evidenceSummary)}</span>
        </div>
        {detail.evidence.length === 0 ? (
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            当前基线还没有提交证据。缺证据显示为未知 / 待核验，不会按 0 计算，也不能签收达成。
          </p>
        ) : (
          <ul className="space-y-2">
            {detail.evidence.map((evidence) => (
              <li key={evidence.id} className="rounded-xl border border-border bg-panel/50 p-3 space-y-1 text-[11px] leading-relaxed">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">
                    条件 {evidence.criterionId} · v{evidence.version}
                  </span>
                  <Badge className="border-border bg-surface text-fg-muted">
                    {WORK_ORDER_EVIDENCE_KIND_LABEL[evidence.kind] ?? evidence.kind}
                  </Badge>
                  <Badge
                    className={
                      evidence.status === 'active'
                        ? 'border-emerald-500/30 bg-success-surface text-success-fg'
                        : evidence.status === 'revoked'
                          ? 'border-rose-500/35 bg-danger-surface text-danger-fg'
                          : 'border-border bg-surface text-fg-muted'
                    }
                  >
                    {WORK_ORDER_EVIDENCE_STATUS_LABEL[evidence.status]}
                  </Badge>
                </div>
                <p className="text-fg-subtle break-words">
                  来源 {evidence.source || '—'} · 口径 {evidence.scope || '—'} · 观察于{' '}
                  {formatWorkOrderTime(evidence.observedAt)} · 签收人 {evidence.signedBy || '—'}
                </p>
                <p className="text-fg-subtle break-words">
                  实际值 {formatWorkOrderValue(evidence.actualValue, evidence.unit)} · 哈希{' '}
                  {formatWorkOrderHash(evidence.evidenceHash)} · 来源事件 {evidence.sourceEventKey}
                </p>
                {evidence.artifactId && <p className="text-fg-subtle break-all">产物 {evidence.artifactId}</p>}
                {evidence.note && <p className="text-fg-subtle break-words">备注：{evidence.note}</p>}
                {Object.keys(evidence.query).length > 0 && (
                  <p className="text-fg-subtle break-all">查询参数：{JSON.stringify(evidence.query)}</p>
                )}
                {evidence.status === 'revoked' && (
                  <p className="text-danger-fg break-words">
                    撤销：{evidence.revokedBy ?? '—'} · {formatWorkOrderTime(evidence.revokedAt)} ·{' '}
                    {evidence.revocationReason ?? '未填写原因'}
                  </p>
                )}
                {evidence.supersededBy && <p className="text-fg-subtle break-all">被替代为 {evidence.supersededBy}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-card p-4 space-y-1 text-[11px] text-fg-subtle leading-relaxed">
        <h3 className="text-sm font-semibold text-foreground">版本与边界</h3>
        <p>
          工单修订 r{summary.revision} · 基线 v{summary.baselineVersion} · 计划 {summary.planId ?? '—'} · 待确认提案{' '}
          {summary.pendingProposal ? `v${summary.pendingProposal.targetBaselineVersion}` : '无'}
        </p>
        <p>
          本页提供确认提案、签收结案、退回补做、生命周期与解除阻塞操作（见「CEO 操作」）；每次操作带当前修订或处理依据，由宿主事务内重新校验。
          验收录入见「验收」面板：按当前基线提交证据并重新评估。改基线编辑与趋势预测不在本页；统一收件箱见项目看板的「收件箱」页签。
          证据、任务与验收结论都来自宿主读取时的库内事实。
        </p>
        <p>
          缺证据保持“未知 / 缺证据”；参考分、评估结果与签收结论分开显示。未实现趋势预测，也不展示达成概率。
        </p>
      </section>
    </div>
  )
}
