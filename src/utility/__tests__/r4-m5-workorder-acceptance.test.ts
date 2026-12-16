/**
 * M5-C（PM-12–PM-15）缺数判定、归因、进度与验收测试。
 * 覆盖 AT-04（10% 满分 + 90% 必需缺数 → 待核验，不得达成）、AT-05（串单与重复导入）、
 * 缺证据不可 close、部分/未达成/无法核验凭理由结案并独立计数、证据撤销 / 版本变化后的待复核。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WorkOrderError,
  type WorkOrderCriterion,
  type WorkOrderProposalContent
} from '../../shared/work-order-contracts'
import { scoreObjective } from '../okr/scoring'
import { AdeStore } from '../db/store'
import {
  attributeWorkOrderMetricObservation,
  countWorkOrderAcceptanceVerdicts,
  evaluateOrder,
  getOrderProgressSummary,
  getWorkOrderAcceptanceState,
  getWorkOrderMetricSummary,
  ingestWorkOrderMetricObservation,
  listPendingWorkOrderAttribution,
  listWorkOrderAcceptances,
  listWorkOrderMetricObservations,
  raiseWorkOrderDispute,
  resolveWorkOrderDispute,
  revokeWorkOrderEvidence,
  submitWorkOrderEvidence
} from '../db/work-order-acceptance'
import {
  closeOrder,
  confirmOrder,
  createBaselineRevisionProposal,
  createWorkOrderProposal,
  getOrderSummary,
  getWorkOrder,
  listWorkOrderCriteria,
  reopenOrder,
  startOrderReview,
  submitWorkOrderProposal
} from '../db/work-orders'

let dir: string
let dbPath: string
let store: AdeStore
let projectId: string
let otherProjectId: string
let requestSeq = 0

beforeEach(() => {
  requestSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'tk-money-m5c-acceptance-'))
  dbPath = join(dir, 'ade.sqlite')
  store = new AdeStore(dbPath)
  projectId = store.createProject({ name: 'M5-C 主项目', category: 'SaaS' }).id
  otherProjectId = store.createProject({ name: 'M5-C 另一个项目', category: 'SaaS' }).id
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function numberCriterion(
  id: string,
  options: { value?: number; weight?: number; required?: boolean; scope?: string; source?: string; unit?: string } = {}
): WorkOrderCriterion {
  const criterion: WorkOrderCriterion = {
    id,
    statement: id + ' 的数字目标',
    required: options.required ?? true,
    method: '注册后台按账号去重导出',
    scope: options.scope ?? '指定渠道 14 天按注册账号去重',
    source: options.source ?? '注册后台',
    target: { kind: 'number', operator: 'gte', value: options.value ?? 100, unit: options.unit ?? '人' },
    window: null,
    verifier: 'growth_analyst'
  }
  if (options.weight !== undefined) criterion.weight = options.weight
  return criterion
}

function booleanCriterion(id: string, options: { weight?: number; expected?: boolean } = {}): WorkOrderCriterion {
  const criterion: WorkOrderCriterion = {
    id,
    statement: id + ' 的布尔目标',
    required: true,
    method: '平台后台核对',
    scope: '本轮活动',
    source: '平台后台',
    target: { kind: 'boolean', expected: options.expected ?? true },
    window: null,
    verifier: 'ops'
  }
  if (options.weight !== undefined) criterion.weight = options.weight
  return criterion
}

function artifactCriterion(id: string): WorkOrderCriterion {
  return {
    id,
    statement: '交付并核验一份报告',
    required: true,
    method: '宿主读取文件哈希与核验状态',
    scope: '本轮交付物',
    source: '宿主文件核验',
    target: { kind: 'artifact', deliverable: '核验报告' },
    window: null,
    verifier: 'host'
  }
}

function manualCriterion(id: string): WorkOrderCriterion {
  return {
    id,
    statement: '约定核验人人工签收',
    required: true,
    method: '人工核对后签收',
    scope: '本轮人工核验',
    source: '人工签收',
    target: { kind: 'manual', description: '签收人确认通过' },
    window: null,
    verifier: 'head_of_growth'
  }
}

function makeContent(
  criteria: WorkOrderCriterion[],
  overrides: Partial<WorkOrderProposalContent> = {}
): WorkOrderProposalContent {
  return {
    title: 'WO-ACC 验收工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '14 天内获得 100 名可归因的新注册用户。', sourceKind: 'chat', sourceId: 'msg-acc' },
    intent: { summary: '获得 100 名新注册用户', expectedOutcome: '至少 100 名去重注册' },
    constraints: [],
    criteria,
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null,
    ...overrides
  }
}

function makeOrder(
  criteria: WorkOrderCriterion[],
  options: { project?: string; overrides?: Partial<WorkOrderProposalContent> } = {}
): string {
  const created = createWorkOrderProposal(store, {
    projectId: options.project ?? projectId,
    content: makeContent(criteria, options.overrides)
  })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'req-acc-' + requestSeq,
    actor: 'ceo-1'
  })
  return created.order.id
}

function reviewOrder(orderId: string): number {
  const order = getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>
  return startOrderReview(store, { orderId, expectedRevision: order.revision, actor: 'manager-1' }).revision
}

function expectWorkOrderError(fn: () => unknown): WorkOrderError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(WorkOrderError)
    return err as WorkOrderError
  }
  throw new Error('expected a WorkOrderError but the call succeeded')
}

const fullChecks = { permissionsVerified: true, costsVerified: true }

function submitNumber(orderId: string, criterionId: string, actualValue: number, suffix = '1') {
  return submitWorkOrderEvidence(store, {
    orderId,
    criterionId,
    sourceEventKey: orderId + ':' + criterionId + ':' + suffix,
    observedAt: '2026-12-17T01:00:00.000Z',
    submittedBy: 'growth_analyst',
    actualValue,
    query: { source: 'registration_backend', dedupe: 'account_id' }
  })
}

describe('M5-C evaluate：逐条件四态与证据覆盖', () => {
  it('数字/布尔/artifact/manual 逐条件判定；未提交证据是 unknown 不是 0，覆盖区分 passed 与 failed', () => {
    const criteria = [
      numberCriterion('registered'),
      booleanCriterion('launched'),
      artifactCriterion('report'),
      manualCriterion('manual_ok')
    ]
    const orderId = makeOrder(criteria)

    const empty = evaluateOrder(store, { orderId })
    expect(empty.results).toHaveLength(4)
    expect(empty.results.every((result) => result.status === 'unknown')).toBe(true)
    expect(empty.results.every((result) => result.actualValue === null)).toBe(true)
    expect(empty.outcome).toBe('unverifiable')
    expect(empty.coveredRequiredCount).toBe(0)
    expect(empty.requiredEvidenceCoverage).toBe(0)
    expect(empty.canSignAchieved).toBe(false)
    expect(empty.referenceScore.score).toBeNull()
    expect(empty.referenceScore.missingDataCount).toBe(4)

    const asset = store.createAsset({
      projectId,
      kind: 'document',
      filePath: join(dir, 'report.pdf'),
      sha256: 'a'.repeat(64),
      verificationStatus: 'verified'
    })

    const numEvidence = submitNumber(orderId, 'registered', 56)
    expect(numEvidence.inserted).toBe(true)
    expect(numEvidence.evidence.evidenceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(numEvidence.evidence.query).toEqual({ source: 'registration_backend', dedupe: 'account_id' })

    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'launched',
      sourceEventKey: 'launched:1',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'ops',
      actualValue: true
    })
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'report',
      sourceEventKey: 'report:1',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'host',
      artifactId: asset.id
    })
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'manual_ok',
      sourceEventKey: 'manual:1',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'head_of_growth',
      actualValue: true
    })

    const evaluation = evaluateOrder(store, { orderId })
    const byId = new Map(evaluation.results.map((result) => [result.criterionId, result]))
    expect(byId.get('registered')).toMatchObject({
      status: 'failed',
      actualValue: 56,
      unit: '人',
      code: 'TARGET_NOT_MET',
      required: true,
      score: 0
    })
    expect(byId.get('registered')?.evidenceId).toBe(numEvidence.evidence.id)
    expect(byId.get('registered')?.query).toEqual({ source: 'registration_backend', dedupe: 'account_id' })
    expect(byId.get('launched')).toMatchObject({ status: 'passed', actualValue: true, code: 'TARGET_MET', score: 1 })
    expect(byId.get('report')).toMatchObject({ status: 'passed', actualValue: asset.id, code: 'TARGET_MET' })
    expect(byId.get('manual_ok')).toMatchObject({ status: 'passed', actualValue: true, code: 'TARGET_MET' })
    expect(byId.get('manual_ok')?.signedBy).toBe('head_of_growth')
    expect(byId.get('report')?.evidenceHash).toBe(asset.sha256)

    // 有依据但失败也算覆盖：4/4 覆盖，3 通过 1 失败 → partial。
    expect(evaluation.outcome).toBe('partial')
    expect(evaluation.coveredRequiredCount).toBe(4)
    expect(evaluation.requiredEvidenceCoverage).toBe(1)
    expect(evaluation.passedCount).toBe(3)
    expect(evaluation.failedCount).toBe(1)
    expect(evaluation.requiredPassedCount).toBe(3)
    expect(evaluation.requiredFailedCount).toBe(1)
    expect(evaluation.referenceScore.score).toBe(0.75)
    expect(evaluation.referenceScore.evaluatedCount).toBe(4)
    expect(evaluation.referenceScore.missingDataCount).toBe(0)
    expect(evaluation.canSignAchieved).toBe(false)
    expect(evaluation.closableVerdicts).toContain('partial')
    expect(evaluation.issues.some((issue) => issue.code === 'TARGET_NOT_MET')).toBe(true)

    // 进度摘要与 evaluate 同源。
    const progress = getOrderProgressSummary(store, orderId)
    expect(progress.outcome).toBe('partial')
    expect(progress.requiredEvidenceCoverage).toBe(1)
    const summary = getOrderSummary(store, orderId)
    expect(summary?.progress?.outcome).toBe('partial')
    expect(summary?.progress?.passedCount).toBe(3)
    expect(summary?.acceptance?.acceptance).toBeNull()
    expect(summary?.acceptance?.needsReview).toBe(false)
  })

  it('人工条件签收人不是约定 verifier 时不算通过；布尔不满足记 failed', () => {
    const orderId = makeOrder([manualCriterion('manual_ok'), booleanCriterion('launched')])
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'manual_ok',
      sourceEventKey: 'manual-wrong-signer',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'random_person',
      actualValue: true
    })
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'launched',
      sourceEventKey: 'launched-false',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'ops',
      actualValue: false
    })
    const evaluation = evaluateOrder(store, { orderId })
    const manual = evaluation.results.find((result) => result.criterionId === 'manual_ok')
    expect(manual?.status).toBe('unknown')
    expect(manual?.code).toBe('MANUAL_VERIFIER_MISMATCH')
    expect(evaluation.results.find((result) => result.criterionId === 'launched')).toMatchObject({
      status: 'failed',
      actualValue: false
    })
    expect(evaluation.outcome).toBe('pending_verification')
    expect(evaluation.issues.some((issue) => issue.code === 'MANUAL_VERIFIER_MISMATCH')).toBe(true)
  })
})

describe('M5-C AT-04 参考分与正式验收分离', () => {
  it('10% 满分 + 90% 必需缺数：参考分 1 可见，但工单待核验、不能签收达成（EVIDENCE_MISSING）', () => {
    const orderId = makeOrder([
      booleanCriterion('plan_approved', { weight: 0.1 }),
      numberCriterion('registered', { weight: 0.9 })
    ])
    reviewOrder(orderId)

    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'plan_approved',
      sourceEventKey: 'plan-approved:1',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'ops',
      actualValue: true
    })

    // 既有 scoreObjective 仍会返回 achieved：那是参考分，不能当工单结论。
    const legacy = scoreObjective({ scores: [{ weight: 0.1, score: 1 }, { weight: 0.9, score: null }] })
    expect(legacy).toMatchObject({ score: 1, verdict: 'achieved', missingDataCount: 1 })

    const evaluation = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(evaluation.results.find((result) => result.criterionId === 'registered')).toMatchObject({
      status: 'unknown',
      actualValue: null
    })
    expect(evaluation.outcome).toBe('pending_verification')
    expect(evaluation.referenceScore).toMatchObject({ score: 1, evaluatedCount: 1, missingDataCount: 1 })
    expect(evaluation.referenceScore.items).toEqual([
      { criterionId: 'plan_approved', weight: 0.1, score: 1 },
      { criterionId: 'registered', weight: 0.9, score: null }
    ])
    expect(evaluation.requiredPassedCount).toBe(1)
    expect(evaluation.requiredUnknownCount).toBe(1)
    expect(evaluation.coveredRequiredCount).toBe(1)
    expect(evaluation.requiredEvidenceCoverage).toBe(0.5)
    expect(evaluation.canSignAchieved).toBe(false)
    expect(evaluation.closableVerdicts).not.toContain('achieved')
    expect(evaluation.closableVerdicts).toContain('partial')
    expect(evaluation.closableVerdicts).toContain('unverifiable')

    const before = getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>
    const err = expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: before.revision, verdict: 'achieved', checks: fullChecks, actor: 'ceo-1' })
    )
    expect(err.code).toBe('EVIDENCE_MISSING')
    expect(err.details.condition).toBe('registered')
    expect(typeof err.details.action).toBe('string')
    expect((err.details.action as string).length).toBeGreaterThan(0)
    expect(err.details.retryable).toBe(true)
    expect(err.details.issueCode).toBe('EVIDENCE_MISSING')

    const after = getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>
    expect(after.state).toBe('in_review')
    expect(after.revision).toBe(before.revision)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    // 补上缺的 90% 必需数据（40 < 100 失败）→ 已有结论转为 partial，参考分降到 0.1。
    submitNumber(orderId, 'registered', 40, 'late')
    const afterLate = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(afterLate.outcome).toBe('partial')
    expect(afterLate.requiredEvidenceCoverage).toBe(1)
    expect(afterLate.referenceScore.score).toBe(0.1)
    expect(afterLate.referenceScore.missingDataCount).toBe(0)

    expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: after.revision, verdict: 'achieved', checks: fullChecks })
    )
    const closed = closeOrder(store, {
      orderId,
      expectedRevision: after.revision,
      verdict: 'partial',
      reason: '1 项通过，90% 的必需注册目标只达到 40%',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    expect(closed.order.state).toBe('closed')
    expect(closed.acceptance.verdict).toBe('partial')
    expect(closed.acceptance.reason).toContain('90%')
  })
})

describe('M5-C SCOPE_MISMATCH 与签收门槛', () => {
  it('口径不符返回 SCOPE_MISMATCH：条件/可恢复动作/是否可重试，且不占证据覆盖；改口径后可重评', () => {
    const orderId = makeOrder([numberCriterion('registered')])
    reviewOrder(orderId)
    const evidence = submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'registered',
      sourceEventKey: 'registered-wrong-scope',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'growth_analyst',
      actualValue: 120,
      scope: '全渠道',
      query: { scope: 'all' }
    })
    expect(evidence.inserted).toBe(true)

    const evaluation = evaluateOrder(store, { orderId, checks: fullChecks })
    const result = evaluation.results[0]
    expect(result.status).toBe('unknown')
    expect(result.code).toBe('SCOPE_MISMATCH')
    expect(result.evidenceId).toBe(evidence.evidence.id)
    expect(evaluation.outcome).toBe('unverifiable')
    expect(evaluation.coveredRequiredCount).toBe(0)
    expect(evaluation.requiredEvidenceCoverage).toBe(0)
    expect(evaluation.issues.some((issue) => issue.code === 'SCOPE_MISMATCH')).toBe(true)
    expect(evaluation.issues.find((issue) => issue.code === 'SCOPE_MISMATCH')).toMatchObject({
      condition: 'registered',
      retryable: true
    })

    const before = getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>
    const err = expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: before.revision, verdict: 'achieved', checks: fullChecks })
    )
    expect(err.code).toBe('SCOPE_MISMATCH')
    expect(err.details).toMatchObject({ condition: 'registered', retryable: true })
    expect(String(err.details.action).length).toBeGreaterThan(0)
    expect(getWorkOrder(store, orderId)?.state).toBe('in_review')

    // 按条件口径重新取证（新 sourceEventKey → v2 取代 v1）后可通过。
    submitNumber(orderId, 'registered', 120, 'corrected')
    const reEvaluated = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(reEvaluated.outcome).toBe('achieved')
    expect(reEvaluated.canSignAchieved).toBe(true)
    expect(reEvaluated.results[0].evidenceVersion).toBe(2)
  })

  it('只有必需全通过 + 权限成本核对 + 无未解决争议才可签收 achieved；签收写快照并独立计数', () => {
    const orderId = makeOrder([numberCriterion('registered')])
    let revision = reviewOrder(orderId)
    submitNumber(orderId, 'registered', 120)

    const noChecks = evaluateOrder(store, { orderId })
    expect(noChecks.outcome).toBe('achieved')
    expect(noChecks.canSignAchieved).toBe(false)
    expect(noChecks.issues.some((issue) => issue.code === 'CHECKS_INCOMPLETE')).toBe(true)

    const ready = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(ready.outcome).toBe('achieved')
    expect(ready.canSignAchieved).toBe(true)
    expect(ready.closableVerdicts).toContain('achieved')

    const noCheckError = expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: revision, verdict: 'achieved', actor: 'ceo-1' })
    )
    expect(noCheckError.code).toBe('WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED')
    expect(noCheckError.details.retryable).toBe(true)
    expect(noCheckError.details.condition).toBeNull()
    expect(getWorkOrder(store, orderId)?.state).toBe('in_review')

    const onlyPermission = expectWorkOrderError(() =>
      closeOrder(store, {
        orderId,
        expectedRevision: revision,
        verdict: 'achieved',
        checks: { permissionsVerified: true, costsVerified: false },
        actor: 'ceo-1'
      })
    )
    expect(onlyPermission.code).toBe('WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED')

    const dispute = raiseWorkOrderDispute(store, {
      orderId,
      criterionId: 'registered',
      statement: '注册账号去重口径有异议',
      raisedBy: 'ceo-1'
    })
    const disputed = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(disputed.canSignAchieved).toBe(false)
    expect(disputed.issues.some((issue) => issue.code === 'UNRESOLVED_DISPUTE')).toBe(true)
    expect(disputed.openDisputeIds).toContain(dispute.id)
    const disputeError = expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: revision, verdict: 'achieved', checks: fullChecks, actor: 'ceo-1' })
    )
    expect(disputeError.code).toBe('WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN')
    expect(disputeError.details.condition).toBe('registered')

    resolveWorkOrderDispute(store, { disputeId: dispute.id, resolvedBy: 'ceo-1', resolution: '口径确认无误' })
    const resolved = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(resolved.canSignAchieved).toBe(true)

    const closed = closeOrder(store, {
      orderId,
      expectedRevision: revision,
      verdict: 'achieved',
      checks: fullChecks,
      actor: 'ceo-1',
      signedBy: 'ceo-1'
    })
    expect(closed.order.state).toBe('closed')
    expect(closed.order.revision).toBe(revision + 1)
    expect(closed.acceptance).toMatchObject({
      orderId,
      baselineVersion: 1,
      verdict: 'achieved',
      signedBy: 'ceo-1',
      checks: fullChecks,
      needsReview: false
    })
    expect(closed.acceptance.signedAt).toBe(closed.order.closedAt)
    expect(closed.acceptance.snapshotHash).toMatch(/^[0-9a-f]{64}$/)
    expect(closed.acceptance.results[0]).toMatchObject({
      criterionId: 'registered',
      status: 'passed',
      actualValue: 120,
      unit: '人'
    })
    expect(closed.acceptance.results[0].evidenceId).toBe(closed.acceptance.evidenceRefs[0].evidenceId)
    expect(closed.acceptance.evidenceRefs[0].evidenceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(closed.acceptance.results[0].query).toEqual({ source: 'registration_backend', dedupe: 'account_id' })
    expect(closed.acceptance.results[0].signedBy).toBe('growth_analyst')
    expect(Date.parse(closed.acceptance.results[0].evaluatedAt)).toBeGreaterThan(0)

    expect(countWorkOrderAcceptanceVerdicts(store, projectId)).toEqual({
      achieved: 1,
      partial: 0,
      not_achieved: 0,
      unverifiable: 0,
      total: 1
    })
    expect(getWorkOrderAcceptanceState(store, orderId).needsReview).toBe(false)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(1)
    expect(getOrderSummary(store, orderId)?.acceptance?.acceptance?.verdict).toBe('achieved')
    expect((getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>).revision).toBe(revision + 1)
    expect(
      expectWorkOrderError(() =>
        closeOrder(store, { orderId, expectedRevision: revision + 1, verdict: 'achieved', checks: fullChecks })
      ).code
    ).toBe('WORK_ORDER_INVALID_TRANSITION')
  })
})

describe('M5-C 非达成结论：凭理由结案并独立计数', () => {
  it('部分达成 / 未达成 / 无法核验必须写明理由，三类分别计数；未满足时不能冒充 achieved', () => {
    // 部分达成：1 过 1 败
    const partialId = makeOrder([numberCriterion('a'), numberCriterion('b')])
    let partialRevision = reviewOrder(partialId)
    submitNumber(partialId, 'a', 120)
    submitNumber(partialId, 'b', 50)
    expect(evaluateOrder(store, { orderId: partialId, checks: fullChecks }).outcome).toBe('partial')
    expect(
      expectWorkOrderError(() =>
        closeOrder(store, { orderId: partialId, expectedRevision: partialRevision, verdict: 'achieved', checks: fullChecks })
      ).code
    ).toBe('WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED')
    expect(
      expectWorkOrderError(() =>
        closeOrder(store, { orderId: partialId, expectedRevision: partialRevision, verdict: 'partial', checks: fullChecks })
      ).code
    ).toBe('WORK_ORDER_ACCEPTANCE_REASON_REQUIRED')
    const partialClosed = closeOrder(store, {
      orderId: partialId,
      expectedRevision: partialRevision,
      verdict: 'partial',
      reason: '一项达成，一项未达 100 的目标',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    expect(partialClosed.acceptance.verdict).toBe('partial')
    expect(partialClosed.acceptance.reason).toContain('一项')

    // 未达成：到期实际 56/100（AT-11 的数字侧）
    const notAchievedId = makeOrder([numberCriterion('registered')])
    const notAchievedRevision = reviewOrder(notAchievedId)
    submitNumber(notAchievedId, 'registered', 56)
    expect(evaluateOrder(store, { orderId: notAchievedId, checks: fullChecks }).outcome).toBe('not_achieved')
    const notAchieved = closeOrder(store, {
      orderId: notAchievedId,
      expectedRevision: notAchievedRevision,
      verdict: 'not_achieved',
      reason: '到期实际 56/100，未达成',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    expect(notAchieved.acceptance.verdict).toBe('not_achieved')
    expect(notAchieved.acceptance.results[0]).toMatchObject({ status: 'failed', actualValue: 56 })

    // 无法核验：没有任何有效证据
    const unverifiableId = makeOrder([numberCriterion('registered')])
    const unverifiableRevision = reviewOrder(unverifiableId)
    expect(evaluateOrder(store, { orderId: unverifiableId, checks: fullChecks }).outcome).toBe('unverifiable')
    const unverifiable = closeOrder(store, {
      orderId: unverifiableId,
      expectedRevision: unverifiableRevision,
      verdict: 'unverifiable',
      reason: '数据来源断开，无法核验',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    expect(unverifiable.acceptance.verdict).toBe('unverifiable')
    expect(unverifiable.acceptance.results[0]).toMatchObject({ status: 'unknown', actualValue: null })

    expect(countWorkOrderAcceptanceVerdicts(store, projectId)).toEqual({
      achieved: 0,
      partial: 1,
      not_achieved: 1,
      unverifiable: 1,
      total: 3
    })
    expect(countWorkOrderAcceptanceVerdicts(store, otherProjectId).total).toBe(0)

    // 允许的结论要跟实际结果一致：全通过时不能签成 partial；全缺数不能签 not_achieved。
    const allPassedId = makeOrder([numberCriterion('registered')])
    const allPassedRevision = reviewOrder(allPassedId)
    submitNumber(allPassedId, 'registered', 120)
    expect(
      expectWorkOrderError(() =>
        closeOrder(store, {
          orderId: allPassedId,
          expectedRevision: allPassedRevision,
          verdict: 'partial',
          reason: '全通过却想签部分达成',
          checks: fullChecks
        })
      ).code
    ).toBe('WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED')

    const allMissingId = makeOrder([numberCriterion('registered')])
    const allMissingRevision = reviewOrder(allMissingId)
    expect(
      expectWorkOrderError(() =>
        closeOrder(store, {
          orderId: allMissingId,
          expectedRevision: allMissingRevision,
          verdict: 'not_achieved',
          reason: '没有证据却想签未达成',
          checks: fullChecks
        })
      ).code
    ).toBe('WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED')
  })

  it('缺证据时 closeOrder 默认按 achieved 也必须 EVIDENCE_MISSING，订单不发生状态/版本变化', () => {
    const orderId = makeOrder([numberCriterion('registered')])
    const revision = reviewOrder(orderId)
    const err = expectWorkOrderError(() =>
      closeOrder(store, { orderId, expectedRevision: revision, reason: '试图签收', actor: 'ceo-1' })
    )
    expect(err.code).toBe('EVIDENCE_MISSING')
    expect(err.details.condition).toBe('registered')
    expect(getWorkOrder(store, orderId)?.state).toBe('in_review')
    expect(getWorkOrder(store, orderId)?.revision).toBe(revision)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)
  })
})

describe('M5-C 已签收快照的待复核：撤销证据与证据版本变化', () => {
  it('撤销已签收证据：旧快照保留，当前结论待复核，通知负责人；evaluate 变成待核验', () => {
    const orderId = makeOrder([numberCriterion('registered'), manualCriterion('manual_ok')])
    const revision = reviewOrder(orderId)
    const numberEvidence = submitNumber(orderId, 'registered', 120)
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'manual_ok',
      sourceEventKey: 'manual-ok:1',
      observedAt: '2026-12-17T01:00:00.000Z',
      submittedBy: 'head_of_growth',
      actualValue: true
    })
    const closed = closeOrder(store, {
      orderId,
      expectedRevision: revision,
      verdict: 'achieved',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    const snapshotBefore = closed.acceptance
    expect(snapshotBefore.needsReview).toBe(false)
    expect(getWorkOrderAcceptanceState(store, orderId).needsReview).toBe(false)

    revokeWorkOrderEvidence(store, {
      evidenceId: numberEvidence.evidence.id,
      actor: 'auditor',
      reason: '来源平台撤回该导出'
    })

    const state = getWorkOrderAcceptanceState(store, orderId)
    expect(state.needsReview).toBe(true)
    expect(state.acceptance?.id).toBe(snapshotBefore.id)
    expect(state.acceptance?.snapshotHash).toBe(snapshotBefore.snapshotHash)
    expect(state.acceptance?.results).toEqual(snapshotBefore.results)
    expect(state.acceptance?.evidenceRefs).toEqual(snapshotBefore.evidenceRefs)
    expect(state.acceptance?.reviewCodes).toContain('evidence_revoked')
    expect(state.openReviews).toHaveLength(1)
    expect(state.openReviews[0]).toMatchObject({
      code: 'evidence_revoked',
      notifiedTo: 'manager-1',
      evidenceId: numberEvidence.evidence.id
    })
    expect(state.openReviews[0].resolvedAt).toBeNull()
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(1)

    const evaluation = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(evaluation.results.find((result) => result.criterionId === 'registered')).toMatchObject({
      status: 'unknown',
      code: 'EVIDENCE_REVOKED',
      actualValue: null
    })
    expect(evaluation.outcome).toBe('pending_verification')
    expect(evaluation.requiredEvidenceCoverage).toBe(0.5)
    expect(evaluation.canSignAchieved).toBe(false)
    expect(evaluation.issues.some((issue) => issue.code === 'EVIDENCE_REVOKED')).toBe(true)
    expect(getWorkOrder(store, orderId)?.state).toBe('closed')
  })

  it('证据出新版本：旧版本 superseded、旧快照保留、当前结论待复核；新版本仍可重新评估', () => {
    const orderId = makeOrder([numberCriterion('registered')])
    const revision = reviewOrder(orderId)
    const first = submitNumber(orderId, 'registered', 120, 'v1')
    const closed = closeOrder(store, {
      orderId,
      expectedRevision: revision,
      verdict: 'achieved',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    const snapshotHash = closed.acceptance.snapshotHash

    const second = submitNumber(orderId, 'registered', 130, 'v2')
    expect(second.inserted).toBe(true)
    expect(second.supersededEvidenceId).toBe(first.evidence.id)
    expect(second.evidence.version).toBe(2)
    expect(second.evidence.status).toBe('active')

    const state = getWorkOrderAcceptanceState(store, orderId)
    expect(state.needsReview).toBe(true)
    expect(state.acceptance?.snapshotHash).toBe(snapshotHash)
    expect(state.acceptance?.reviewCodes).toContain('evidence_version_changed')
    expect(state.openReviews[0]).toMatchObject({
      code: 'evidence_version_changed',
      notifiedTo: 'manager-1',
      evidenceId: first.evidence.id
    })

    const all = listWorkOrderAcceptances(store, orderId)
    expect(all).toHaveLength(1)
    expect(all[0].snapshotHash).toBe(snapshotHash)

    const rev = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(rev.results[0].evidenceVersion).toBe(2)
    expect(rev.results[0].status).toBe('passed')
    expect(rev.outcome).toBe('achieved')

    // 旧版本 submit 重放仍幂等；重放不会把新版本改回去。
    const replay = submitNumber(orderId, 'registered', 120, 'v1')
    expect(replay.inserted).toBe(false)
    expect(replay.evidence.id).toBe(first.evidence.id)
    expect(replay.evidence.status).toBe('superseded')
    expect(evaluateOrder(store, { orderId }).results[0].evidenceVersion).toBe(2)
  })
})

describe('M5-C 基线改版后的旧签收快照', () => {
  it('确认新基线后旧快照保留，最新签收待复核（baseline_changed）', () => {
    const orderId = makeOrder([numberCriterion('registered', { value: 100 })])
    const revision = reviewOrder(orderId)
    submitNumber(orderId, 'registered', 120)
    const closed = closeOrder(store, {
      orderId,
      expectedRevision: revision,
      verdict: 'achieved',
      checks: fullChecks,
      actor: 'ceo-1'
    })
    expect(closed.acceptance.baselineVersion).toBe(1)
    const reopened = reopenOrder(store, { orderId, expectedRevision: closed.order.revision, reason: '开始新一轮' })
    const revisionProposal = createBaselineRevisionProposal(store, {
      orderId,
      expectedRevision: reopened.revision,
      content: makeContent([numberCriterion('registered', { value: 150 })]),
      actor: 'manager-1'
    })
    const receipt = confirmOrder(store, {
      proposalId: revisionProposal.proposal.id,
      expectedRevision: revisionProposal.order.revision,
      requestId: 'req-baseline-v2',
      actor: 'ceo-1'
    })
    expect(receipt.baselineVersion).toBe(2)
    const state = getWorkOrderAcceptanceState(store, orderId)
    expect(state.acceptance?.id).toBe(closed.acceptance.id)
    expect(state.acceptance?.baselineVersion).toBe(1)
    expect(state.needsReview).toBe(true)
    expect(state.acceptance?.reviewCodes).toContain('baseline_changed')
    const ev = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(ev.baselineVersion).toBe(2)
    expect(ev.results).toHaveLength(1)
    expect(ev.results[0].status).toBe('unknown')
  })
})

describe('M5-C 归因：来源事件幂等导入与按工单归属', () => {
  function ingest(
    key: string,
    value: number,
    orderId: string | null,
    extra: Record<string, unknown> = {}
  ) {
    return ingestWorkOrderMetricObservation(store, {
      projectId,
      sourceEventKey: key,
      metricKey: 'publish_count',
      value,
      unit: '次',
      observedAt: '2026-12-17T02:00:00.000Z',
      source: 'publish_records',
      orderId,
      criterionId: orderId ? 'publish_count' : null,
      ...extra
    })
  }

  it('AT-05：B 同项目发布两次、A 无发布：B=2，A 仍缺失（null）不是 2 也不是 0；重复导入不增加', () => {
    const aId = makeOrder([numberCriterion('publish_count', { value: 2 })])
    const bId = makeOrder([numberCriterion('publish_count', { value: 2 })])

    const b1 = ingest('publish:B:1', 1, bId)
    const b2 = ingest('publish:B:2', 1, bId)
    expect(b1.inserted).toBe(true)
    expect(b2.inserted).toBe(true)

    const bSummary = getWorkOrderMetricSummary(store, bId, { metricKey: 'publish_count' })
    expect(bSummary).toMatchObject({ value: 2, count: 2, hasData: true, unit: '次' })
    const aMissing = getWorkOrderMetricSummary(store, aId, { metricKey: 'publish_count' })
    expect(aMissing).toMatchObject({ value: null, count: 0, hasData: false })
    expect(aMissing.value).not.toBe(2)
    expect(aMissing.observationIds).toEqual([])

    // 重复导入同一个来源事件：不新增记录，总数仍是 2。
    const dup1 = ingest('publish:B:1', 1, bId)
    const dup2 = ingest('publish:B:2', 1, bId)
    expect(dup1.inserted).toBe(false)
    expect(dup2.inserted).toBe(false)
    expect(dup1.observation.id).toBe(b1.observation.id)
    expect(getWorkOrderMetricSummary(store, bId, { metricKey: 'publish_count' })).toMatchObject({ value: 2, count: 2 })
    expect(listWorkOrderMetricObservations(store, bId, { metricKey: 'publish_count' })).toHaveLength(2)
    expect(listWorkOrderMetricObservations(store, aId)).toHaveLength(0)

    // 已核实零值：有 value=0 的观察 → 0，和缺失 null 区分。
    ingest('publish:A:zero', 0, aId)
    const aZero = getWorkOrderMetricSummary(store, aId, { metricKey: 'publish_count' })
    expect(aZero).toMatchObject({ value: 0, count: 1, hasData: true })
    expect(aZero.value).toBe(0)

    // 同一 sourceEventKey 改内容 → 冲突，不会修改原观察。
    const conflict = expectWorkOrderError(() => ingest('publish:B:1', 99, bId))
    expect(conflict.code).toBe('WORK_ORDER_OBSERVATION_CONFLICT')
    expect(getWorkOrderMetricSummary(store, bId, { metricKey: 'publish_count' }).value).toBe(2)
  })

  it('项目级观察进入待归因列表，不直接计入任何工单；显式归属后才计数；跨项目归属拒绝', () => {
    const aId = makeOrder([numberCriterion('publish_count', { value: 2 })])
    const otherOrderId = makeOrder([numberCriterion('publish_count', { value: 2 })], { project: otherProjectId })

    const pending = ingest('publish:project:1', 3, null)
    expect(pending.inserted).toBe(true)
    expect(pending.observation.attribution).toBe('pending_attribution')
    expect(pending.observation.orderId).toBeNull()
    expect(listPendingWorkOrderAttribution(store, projectId).map((obs) => obs.id)).toContain(pending.observation.id)
    expect(getWorkOrderMetricSummary(store, aId).value).toBeNull()

    // 跨项目归属被拒绝，原观察保持待归因。
    const cross = expectWorkOrderError(() =>
      attributeWorkOrderMetricObservation(store, {
        observationId: pending.observation.id,
        orderId: otherOrderId,
        criterionId: 'publish_count'
      })
    )
    expect(cross.code).toBe('CROSS_PROJECT_REFERENCE')
    expect(getWorkOrderMetricSummary(store, otherOrderId).value).toBeNull()

    const attributed = attributeWorkOrderMetricObservation(store, {
      observationId: pending.observation.id,
      orderId: aId,
      criterionId: 'publish_count'
    })
    expect(attributed).toMatchObject({ orderId: aId, criterionId: 'publish_count', attribution: 'attributed' })
    expect(listPendingWorkOrderAttribution(store, projectId)).toHaveLength(0)
    expect(getWorkOrderMetricSummary(store, aId, { metricKey: 'publish_count' })).toMatchObject({ value: 3, count: 1 })

    // 已归属的观察不能再归属到另一张同项目工单（首版默认单一归属）。
    const bId = makeOrder([numberCriterion('publish_count', { value: 2 })])
    expect(
      expectWorkOrderError(() =>
        attributeWorkOrderMetricObservation(store, { observationId: pending.observation.id, orderId: bId })
      ).code
    ).toBe('WORK_ORDER_OBSERVATION_CONFLICT')

    // 跨项目工单直接导入同样拒绝。
    expect(
      expectWorkOrderError(() => ingest('publish:cross-project', 1, otherOrderId)).code
    ).toBe('CROSS_PROJECT_REFERENCE')
  })
})

describe('M5-C 进度摘要：必需/可选条件与证据覆盖', () => {
  it('必需条件通过但可选失败仍算 achieved；覆盖按全部必需条件，passed/failed 都计入', () => {
    const optional = numberCriterion('optional_bonus', { value: 100, required: false })
    const orderId = makeOrder([numberCriterion('registered'), optional])
    reviewOrder(orderId)
    submitNumber(orderId, 'registered', 120)
    submitNumber(orderId, 'optional_bonus', 10)

    const evaluation = evaluateOrder(store, { orderId, checks: fullChecks })
    expect(evaluation.outcome).toBe('achieved')
    expect(evaluation.canSignAchieved).toBe(true)
    expect(evaluation.criteriaRequired).toBe(1)
    expect(evaluation.criteriaOptional).toBe(1)
    expect(evaluation.requiredPassedCount).toBe(1)
    expect(evaluation.requiredFailedCount).toBe(0)
    expect(evaluation.passedCount).toBe(1)
    expect(evaluation.failedCount).toBe(1)
    expect(evaluation.coveredRequiredCount).toBe(1)
    expect(evaluation.requiredEvidenceCoverage).toBe(1)
    expect(evaluation.coveredCount).toBe(2)
    expect(evaluation.evidenceCoverage).toBe(1)
    expect(evaluation.issues.every((issue) => issue.condition !== 'optional_bonus')).toBe(true)
    // 可选失败项仍可见，并拉低参考分。
    expect(evaluation.referenceScore.score).toBe(0.5)

    const summary = getOrderSummary(store, orderId)
    expect(summary?.progress?.results).toHaveLength(2)
    expect(summary?.progress?.criteriaRequired).toBe(1)
    expect(summary?.progress?.criteriaOptional).toBe(1)
    expect(getOrderProgressSummary(store, orderId).requiredEvidenceCoverage).toBe(1)
  })

  it('权重校验拒绝非正数；weight 写入后在同一基线可读且不改变其它条件', () => {
    const bad = numberCriterion('bad_weight', { weight: 0 })
    expect(expectWorkOrderError(() => makeOrder([bad])).code).toBe('WORK_ORDER_CRITERION_INVALID')

    const orderId = makeOrder([numberCriterion('weighted', { weight: 0.25 }), numberCriterion('plain')])
    const criteria = listWorkOrderCriteria(store, orderId)
    expect(criteria.find((criterion) => criterion.id === 'weighted')?.weight).toBe(0.25)
    expect(criteria.find((criterion) => criterion.id === 'plain')?.weight).toBeUndefined()
  })
})
