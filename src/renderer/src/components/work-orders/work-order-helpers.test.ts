import { describe, expect, it } from 'vitest'
import type { WorkOrderCriterionResult, WorkOrderCriterion } from '@shared/work-order-contracts'
import type { WorkOrderDetailView, WorkOrderOverviewItem } from '@shared/work-order-view-contracts'
import {
  buildWorkOrderCriterionRows,
  buildWorkOrderOverviewView,
  classifyWorkOrderLoadError,
  describeEvidenceSummary,
  describeWorkOrderNextStep,
  formatWorkOrderHash,
  formatWorkOrderRatio,
  formatWorkOrderTarget,
  formatWorkOrderTime,
  formatWorkOrderValue,
  getWorkOrderAttention,
  sortWorkOrderOverviews,
  summarizeWorkOrderOverview
} from './work-order-helpers'

function makeItem(overrides: Partial<WorkOrderOverviewItem> = {}): WorkOrderOverviewItem {
  return {
    orderId: 'wo-1',
    projectId: 'project-1',
    title: '工单 1',
    ownerId: 'manager-1',
    state: 'active',
    revision: 3,
    baselineVersion: 1,
    outcome: 'in_progress',
    acceptanceVerdict: null,
    acceptanceBaselineVersion: null,
    acceptanceSignedAt: null,
    needsReview: false,
    hasPendingProposal: false,
    pendingProposalTargetVersion: null,
    openDisputeCount: 0,
    criteriaTotal: 1,
    criteriaRequired: 1,
    requiredPassedCount: 0,
    requiredFailedCount: 0,
    requiredPendingCount: 0,
    requiredUnknownCount: 0,
    requiredEvidenceCoverage: 0,
    gapCriterionIds: [],
    issueCodes: [],
    deadline: null,
    nextReviewAt: null,
    lastTransitionAt: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T01:00:00.000Z',
    ...overrides
  }
}

const NOW = Date.parse('2026-12-17T02:00:00.000Z')

describe('工单显示 helper：格式化', () => {
  it('四种目标类型与缺失/零值区分显示', () => {
    expect(formatWorkOrderTarget({ kind: 'number', operator: 'gte', value: 100, unit: '人' })).toBe('≥ 100 人')
    expect(
      formatWorkOrderTarget({ kind: 'number', operator: 'between', value: 10, max: 20, unit: '单' })
    ).toBe('10–20 单')
    expect(formatWorkOrderTarget({ kind: 'boolean', expected: true })).toBe('要求为「是」')
    expect(formatWorkOrderTarget({ kind: 'artifact', deliverable: '核验报告' })).toBe('交付物：核验报告')
    expect(formatWorkOrderTarget({ kind: 'manual', description: 'CEO 签收' })).toBe('人工签收：CEO 签收')

    expect(formatWorkOrderValue(null, '人')).toBe('未提供')
    expect(formatWorkOrderValue(0, '人')).toBe('0 人')
    expect(formatWorkOrderValue(false, null)).toBe('否')
    expect(formatWorkOrderValue(true, null)).toBe('是')
    expect(formatWorkOrderValue(56, '人')).toBe('56 人')
  })

  it('缺失的比率显示 — 而不是 0%；哈希缩写；时间无值返回 —', () => {
    expect(formatWorkOrderRatio(0)).toBe('0%')
    expect(formatWorkOrderRatio(0.5)).toBe('50%')
    expect(formatWorkOrderRatio(null)).toBe('—')
    expect(formatWorkOrderRatio(Number.NaN)).toBe('—')
    expect(formatWorkOrderHash(null)).toBe('—')
    expect(formatWorkOrderHash('a'.repeat(64))).toBe('aaaaaaaaaaaa…')
    expect(formatWorkOrderHash('short')).toBe('short')
    expect(formatWorkOrderTime(null)).toBe('—')
    expect(formatWorkOrderTime('not-a-date')).toBe('not-a-date')
    expect(formatWorkOrderTime('2026-12-17T00:00:00.000Z')).not.toBe('—')
  })
})

describe('工单注意力判定（待决策 / 风险）', () => {
  it('待确认基线提案进入待决策；缺证据进入风险', () => {
    const pending = makeItem({
      state: 'pending_confirmation',
      outcome: null,
      hasPendingProposal: true,
      pendingProposalTargetVersion: 1,
      requiredUnknownCount: 0
    })
    const pendingAttention = getWorkOrderAttention(pending, NOW)
    expect(pendingAttention.needsDecision).toBe(true)
    expect(pendingAttention.decisionReasons).toContain('基线提案待确认')
    expect(pendingAttention.atRisk).toBe(false)

    const missing = getWorkOrderAttention(
      makeItem({ requiredUnknownCount: 1, requiredEvidenceCoverage: 0 }),
      NOW
    )
    expect(missing.needsDecision).toBe(false)
    expect(missing.atRisk).toBe(true)
    expect(missing.riskReasons.join(' ')).toContain('缺有效证据')
  })

  it('只有 CHECKS_INCOMPLETE 时不判风险；全部必需通过也不因缺省 checks 报风险', () => {
    const achieved = makeItem({
      outcome: 'achieved',
      requiredPassedCount: 1,
      criteriaRequired: 1,
      issueCodes: ['CHECKS_INCOMPLETE']
    })
    const attention = getWorkOrderAttention(achieved, NOW)
    expect(attention.atRisk).toBe(false)
    expect(attention.needsDecision).toBe(false)
  })

  it('签收结论待复核、过期与即将到期', () => {
    const closed = makeItem({
      state: 'closed',
      outcome: 'unverifiable',
      needsReview: true,
      requiredUnknownCount: 2,
      deadline: '2026-01-01T00:00:00.000Z'
    })
    const closedAttention = getWorkOrderAttention(closed, NOW)
    expect(closedAttention.needsDecision).toBe(true)
    expect(closedAttention.atRisk).toBe(true)
    expect(closedAttention.riskReasons).toContain('签收结论待复核')
    // closed 状态下不再把历史 unknown 计数列为当前风险
    expect(closedAttention.riskReasons.join(' ')).not.toContain('缺有效证据')

    const overdue = getWorkOrderAttention(makeItem({ deadline: '2026-12-17T01:00:00.000Z' }), NOW)
    expect(overdue.atRisk).toBe(true)
    expect(overdue.riskReasons).toContain('已超过截止时间')

    const soon = getWorkOrderAttention(makeItem({ deadline: '2026-12-18T02:00:00.000Z' }), NOW)
    expect(soon.dueSoon).toBe(true)
    expect(soon.atRisk).toBe(false)
  })
})

describe('工单总览排序 / 汇总 / 空态', () => {
  const healthy = makeItem({
    orderId: 'healthy',
    title: '健康',
    outcome: 'achieved',
    requiredPassedCount: 1,
    updatedAt: '2026-12-16T05:00:00.000Z'
  })
  const decision = makeItem({
    orderId: 'decision',
    state: 'pending_confirmation',
    outcome: null,
    hasPendingProposal: true,
    pendingProposalTargetVersion: 1,
    requiredUnknownCount: 0,
    updatedAt: '2026-12-16T04:00:00.000Z'
  })
  const risk = makeItem({
    orderId: 'risk',
    requiredUnknownCount: 1,
    updatedAt: '2026-12-16T03:00:00.000Z'
  })
  const closed = makeItem({
    orderId: 'closed',
    state: 'closed',
    outcome: 'achieved',
    requiredPassedCount: 1,
    updatedAt: '2026-12-16T02:00:00.000Z'
  })

  it('风险优先，其次待决策；不改输入数组', () => {
    const input = [healthy, decision, risk, closed]
    const sorted = sortWorkOrderOverviews(input, NOW)
    expect(sorted.map((item) => item.orderId)).toEqual(['risk', 'decision', 'healthy', 'closed'])
    expect(input.map((item) => item.orderId)).toEqual(['healthy', 'decision', 'risk', 'closed'])
  })

  it('汇总计数可重叠，并给出空态', () => {
    const summary = summarizeWorkOrderOverview([healthy, decision, risk, closed], NOW)
    expect(summary).toEqual({ total: 4, executing: 2, needsDecision: 1, atRisk: 1, closed: 1, dueSoon: 0 })

    const empty = buildWorkOrderOverviewView([], NOW)
    expect(empty.empty).toBe(true)
    expect(empty.rows).toEqual([])
    expect(empty.summary.total).toBe(0)
    expect(empty.summary.needsDecision).toBe(0)
    expect(empty.summary.atRisk).toBe(0)

    const view = buildWorkOrderOverviewView([healthy, risk], NOW)
    expect(view.empty).toBe(false)
    expect(view.rows[0].orderId).toBe('risk')
  })

  it('下一步文案覆盖待确认、缺证据、通过待签收与结案待复核', () => {
    expect(describeWorkOrderNextStep(decision)).toBe('等待 CEO 确认基线提案 v1。')
    expect(describeWorkOrderNextStep(risk)).toContain('缺有效证据')
    expect(
      describeWorkOrderNextStep(
        makeItem({ state: 'in_review', outcome: 'achieved', requiredPassedCount: 1, criteriaRequired: 1 })
      )
    ).toContain('权限与成本核对后签收')
    expect(describeWorkOrderNextStep(makeItem({ state: 'closed', needsReview: true }))).toContain('待复核')
    expect(describeWorkOrderNextStep(makeItem({ state: 'closed' }))).toContain('已结案')
  })
})

describe('工单错误归类与证据摘要', () => {
  it('把无权限 / 不存在 / 参数无效与未知错误分开', () => {
    expect(classifyWorkOrderLoadError('无权限查看该工单')).toBe('permission')
    expect(classifyWorkOrderLoadError('工单不存在或不属于该项目: wo-9')).toBe('not_found')
    expect(classifyWorkOrderLoadError('orderId 必须是非空字符串')).toBe('invalid')
    expect(classifyWorkOrderLoadError('database is locked')).toBe('unknown')
  })

  it('证据摘要描述不把撤销 / 替代算作当前', () => {
    const text = describeEvidenceSummary({
      total: 4,
      active: 1,
      revoked: 1,
      superseded: 2,
      criteriaWithActiveEvidence: 1,
      latestObservedAt: null
    })
    expect(text).toContain('当前基线证据 4 条')
    expect(text).toContain('有效 1')
    expect(text).toContain('已撤销 1')
    expect(text).toContain('已替代 2')
  })
})

describe('逐条件展示行', () => {
  const criterion = (id: string, required: boolean): WorkOrderCriterion => ({
    id,
    statement: id + ' 条件',
    required,
    method: '宿主核验',
    scope: '本轮',
    source: '宿主',
    target: { kind: 'boolean', expected: true },
    window: null,
    verifier: 'host'
  })

  const result = (
    criterionId: string,
    required: boolean,
    status: WorkOrderCriterionResult['status'],
    evidenceId: string | null
  ): WorkOrderCriterionResult => ({
    criterionId,
    statement: criterionId + ' 条件',
    required,
    target: { kind: 'boolean', expected: true },
    weight: 1,
    status,
    actualValue: null,
    unit: null,
    evidenceId,
    evidenceHash: evidenceId ? 'a'.repeat(64) : null,
    evidenceVersion: evidenceId ? 1 : null,
    query: null,
    observedAt: null,
    signedBy: null,
    evaluatedAt: '2026-12-17T01:00:00.000Z',
    code: 'EVIDENCE_MISSING',
    action: '按口径补证据后重新评估',
    retryable: true,
    reason: '没有有效证据',
    score: null
  })

  function detailFixture(): WorkOrderDetailView {
    return {
      projectId: 'p1',
      orderId: 'wo1',
      readAt: '2026-12-17T01:00:00.000Z',
      tasks: [],
      evidence: [
        {
          id: 'ev-1',
          orderId: 'wo1',
          projectId: 'p1',
          baselineVersion: 1,
          criterionId: 'required-ok',
          version: 1,
          sourceEventKey: 'ev-1',
          kind: 'boolean',
          evidenceHash: 'a'.repeat(64),
          scope: '本轮',
          source: '宿主',
          unit: null,
          window: null,
          query: {},
          actualValue: true,
          artifactId: null,
          signedBy: 'host',
          observedAt: '2026-12-17T00:00:00.000Z',
          note: null,
          status: 'active',
          revokedAt: null,
          revokedBy: null,
          revocationReason: null,
          supersededBy: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z'
        }
      ],
      evidenceSummary: {
        total: 1,
        active: 1,
        revoked: 0,
        superseded: 0,
        criteriaWithActiveEvidence: 1,
        latestObservedAt: '2026-12-17T00:00:00.000Z'
      },
      coverage: {
        criteria: [
          { criterionId: 'optional-missing', status: 'uncovered', gap: false, reasons: [], remediation: [] },
          { criterionId: 'required-ok', status: 'verified', gap: false, reasons: [], remediation: [] },
          { criterionId: 'required-missing', status: 'partial', gap: true, reasons: ['EVIDENCE_MISSING'], remediation: ['补证据'] }
        ]
      } as unknown as WorkOrderDetailView['coverage'],
      openDisputes: [],
      openBlockers: [],
      summary: {
        criteria: [criterion('optional-missing', false), criterion('required-ok', true), criterion('required-missing', true)],
        progress: {
          results: [
            result('optional-missing', false, 'unknown', null),
            result('required-ok', true, 'passed', 'ev-1'),
            result('required-missing', true, 'unknown', null)
          ]
        }
      } as unknown as WorkOrderDetailView['summary']
    } as WorkOrderDetailView
  }

  it('必需条件排在前并保持稳定顺序；缺证据行保持 unknown 并绑定证据与缺口', () => {
    const rows = buildWorkOrderCriterionRows(detailFixture())
    expect(rows.map((row) => row.criterionId)).toEqual(['required-ok', 'required-missing', 'optional-missing'])
    const missing = rows.find((row) => row.criterionId === 'required-missing')!
    expect(missing.result.status).toBe('unknown')
    expect(missing.evidence).toBeNull()
    expect(missing.coverageGap).toBe(true)
    expect(missing.actualValueLabel).toBe('未提供')
    const ok = rows.find((row) => row.criterionId === 'required-ok')!
    expect(ok.evidence?.source).toBe('宿主')
    expect(ok.evidence?.id).toBe('ev-1')
    expect(ok.coverage?.status).toBe('verified')
  })
})
