import { describe, expect, it } from 'vitest'
import type {
  WorkOrderAcceptanceState,
  WorkOrderCriterion,
  WorkOrderCriterionResult,
  WorkOrderCriterionResultStatus,
  WorkOrderCriterionTarget,
  WorkOrderEvaluation,
  WorkOrderEvaluationIssue,
  WorkOrderEvaluationOutcome,
  WorkOrderEvidence
} from '@shared/work-order-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import type { WorkOrderSubmitEvidenceResult } from '@shared/work-order-evidence-contracts'
import { getAchievedCloseBlockers } from './work-order-action-helpers'
import {
  buildWorkOrderAcceptanceRows,
  buildWorkOrderSubmitEvidenceRequest,
  classifyWorkOrderEvidenceError,
  createWorkOrderEvidenceDraft,
  createWorkOrderEvidenceSourceEventKey,
  describeWorkOrderEvidenceSubmitSuccess,
  getWorkOrderEvidenceDraftWarnings,
  fromWorkOrderDateTimeLocalValue,
  toWorkOrderDateTimeLocalValue,
  validateWorkOrderEvidenceDraft,
  type WorkOrderEvidenceDraft
} from './work-order-evidence-helpers'

const NOW = '2026-12-17T01:00:00.000Z'
const HASH = 'a'.repeat(64)

function numberCriterion(id = 'regs', required = true): WorkOrderCriterion {
  return {
    id,
    statement: id + '：14 天内获得 100 名可归因的新注册用户',
    required,
    method: '注册后台按账号去重导出',
    scope: '指定渠道 14 天，按注册账号去重',
    source: '注册后台',
    target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
    window: null,
    verifier: 'growth_analyst'
  }
}

function booleanCriterion(id = 'launched', required = true): WorkOrderCriterion {
  return {
    id,
    statement: '活动已上线并核对',
    required,
    method: '平台后台核对',
    scope: '本轮活动',
    source: '平台后台',
    target: { kind: 'boolean', expected: true },
    window: null,
    verifier: 'ops'
  }
}

function manualCriterion(id = 'extra', required = false): WorkOrderCriterion {
  return {
    id,
    statement: '约定核验人人工签收',
    required,
    method: '人工核对后签收',
    scope: '本轮人工核验',
    source: '人工签收',
    target: { kind: 'manual', description: '签收人确认通过' },
    window: null,
    verifier: 'head_of_growth'
  }
}

function artifactCriterion(id = 'report'): WorkOrderCriterion {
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

function resultOf(
  criterion: WorkOrderCriterion,
  status: WorkOrderCriterionResultStatus,
  overrides: Partial<WorkOrderCriterionResult> = {}
): WorkOrderCriterionResult {
  const passed = status === 'passed'
  return {
    criterionId: criterion.id,
    statement: criterion.statement,
    required: criterion.required,
    target: criterion.target,
    weight: 1,
    status,
    actualValue: null,
    unit: criterion.target.kind === 'number' ? criterion.target.unit : null,
    evidenceId: null,
    evidenceHash: null,
    evidenceVersion: null,
    query: null,
    observedAt: null,
    signedBy: null,
    evaluatedAt: NOW,
    code: passed ? 'TARGET_MET' : status === 'failed' ? 'TARGET_NOT_MET' : 'EVIDENCE_MISSING',
    action: null,
    retryable: null,
    reason: null,
    score: passed ? 1 : status === 'failed' ? 0 : null,
    ...overrides
  }
}

function evidenceOf(criterion: WorkOrderCriterion, overrides: Partial<WorkOrderEvidence> = {}): WorkOrderEvidence {
  return {
    id: 'ev-' + criterion.id + '-1',
    orderId: 'wo1',
    projectId: 'p1',
    baselineVersion: 1,
    criterionId: criterion.id,
    version: 1,
    sourceEventKey: 'evt-' + criterion.id + '-1',
    kind: criterion.target.kind,
    evidenceHash: HASH,
    scope: criterion.scope,
    source: criterion.source,
    unit: criterion.target.kind === 'number' ? criterion.target.unit : null,
    window: criterion.window,
    query: {},
    actualValue: criterion.target.kind === 'number' ? 100 : criterion.target.kind === 'boolean' ? true : null,
    artifactId: criterion.target.kind === 'artifact' ? 'ast-1' : null,
    signedBy: 'user',
    observedAt: '2026-12-17T00:30:00.000Z',
    note: null,
    status: 'active',
    revokedAt: null,
    revokedBy: null,
    revocationReason: null,
    supersededBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  }
}

interface DetailOptions {
  criteria?: WorkOrderCriterion[]
  results?: WorkOrderCriterionResult[]
  evidence?: WorkOrderEvidence[]
  state?: WorkOrderDetailView['summary']['state']
  revision?: number
  baselineVersion?: number
  acceptance?: WorkOrderAcceptanceState | null
  tasks?: WorkOrderDetailView['tasks']
}

function deriveOutcome(results: WorkOrderCriterionResult[]): WorkOrderEvaluationOutcome {
  const required = results.filter((entry) => entry.required)
  const passed = required.filter((entry) => entry.status === 'passed').length
  const failed = required.filter((entry) => entry.status === 'failed').length
  const unknown = required.filter((entry) => entry.status === 'unknown').length
  const pending = required.filter((entry) => entry.status === 'pending').length
  if (required.length > 0 && passed === required.length) return 'achieved'
  if (passed + failed === 0) return unknown > 0 ? 'unverifiable' : 'in_progress'
  if (unknown + pending > 0) return 'pending_verification'
  if (passed === 0) return 'not_achieved'
  return 'partial'
}

function makeDetail(options: DetailOptions = {}): WorkOrderDetailView {
  const criteria = options.criteria ?? [numberCriterion(), booleanCriterion(), manualCriterion()]
  const results = options.results ?? criteria.map((criterion) => resultOf(criterion, 'unknown'))
  const evidence = options.evidence ?? []
  const state = options.state ?? 'active'
  const revision = options.revision ?? 5
  const baselineVersion = options.baselineVersion ?? 1
  const required = results.filter((entry) => entry.required)
  const outcome = deriveOutcome(results)
  const issues: WorkOrderEvaluationIssue[] = required
    .filter((entry) => entry.status !== 'passed')
    .map((entry) => ({
      code: entry.code === 'SCOPE_MISMATCH' ? 'SCOPE_MISMATCH' : entry.status === 'failed' ? 'TARGET_NOT_MET' : 'EVIDENCE_MISSING',
      condition: entry.criterionId,
      message: entry.reason ?? '条件尚未满足',
      action: entry.action ?? '补齐证据后重新评估',
      retryable: true
    }))
  issues.push({
    code: 'CHECKS_INCOMPLETE',
    condition: null,
    message: '权限与成本核对尚未完成',
    action: '完成权限与成本核对后重新评估签收',
    retryable: true
  })
  const progress = {
    orderId: 'wo1',
    baselineVersion,
    state,
    evaluatedAt: NOW,
    outcome,
    results,
    issues,
    criteriaTotal: results.length,
    criteriaRequired: required.length,
    criteriaOptional: results.length - required.length,
    passedCount: results.filter((entry) => entry.status === 'passed').length,
    failedCount: results.filter((entry) => entry.status === 'failed').length,
    pendingCount: results.filter((entry) => entry.status === 'pending').length,
    unknownCount: results.filter((entry) => entry.status === 'unknown').length,
    requiredPassedCount: required.filter((entry) => entry.status === 'passed').length,
    requiredFailedCount: required.filter((entry) => entry.status === 'failed').length,
    requiredPendingCount: required.filter((entry) => entry.status === 'pending').length,
    requiredUnknownCount: required.filter((entry) => entry.status === 'unknown').length,
    coveredRequiredCount: required.filter((entry) => entry.status === 'passed' || entry.status === 'failed').length,
    requiredEvidenceCoverage: 0,
    coveredCount: 0,
    evidenceCoverage: 0,
    referenceScore: { score: null, evaluatedCount: 0, missingDataCount: results.length, note: '', items: [] },
    checks: { permissionsVerified: false, costsVerified: false, note: null },
    openDisputeIds: [],
    canSignAchieved: false,
    closableVerdicts: []
  } as WorkOrderEvaluation
  const active = evidence.filter((entry) => entry.status === 'active')
  const summary = {
    orderId: 'wo1',
    projectId: 'p1',
    title: 'WO-1 注册增长',
    ownerId: 'manager-1',
    state,
    revision,
    baselineVersion,
    planId: null,
    baseline: null,
    criteria,
    taskLinks: [],
    counts: {
      criteriaTotal: criteria.length,
      criteriaRequired: required.length,
      criteriaOptional: criteria.length - required.length,
      taskLinks: 0,
      directLinks: 0,
      supportLinks: 0,
      explorationLinks: 0,
      linkedTasks: 0,
      pendingProposals: 0
    },
    timestamps: {
      createdAt: NOW,
      updatedAt: NOW,
      confirmedAt: NOW,
      lastTransitionAt: NOW,
      pausedAt: null,
      closedAt: null,
      cancelledAt: null
    },
    pendingProposal: null,
    progress,
    acceptance:
      options.acceptance === undefined
        ? { orderId: 'wo1', acceptance: null, needsReview: false, openReviews: [], reviewCount: 0 }
        : options.acceptance
  }
  return {
    projectId: 'p1',
    orderId: 'wo1',
    readAt: NOW,
    tasks: options.tasks ?? [],
    evidence,
    evidenceSummary: {
      total: evidence.length,
      active: active.length,
      revoked: evidence.filter((entry) => entry.status === 'revoked').length,
      superseded: evidence.filter((entry) => entry.status === 'superseded').length,
      criteriaWithActiveEvidence: new Set(active.map((entry) => entry.criterionId)).size,
      latestObservedAt: active[0]?.observedAt ?? null
    },
    coverage: null,
    openDisputes: [],
    openBlockers: [],
    summary: summary as unknown as WorkOrderDetailView['summary']
  }
}

function draftFor(detail: WorkOrderDetailView, criterionId: string): WorkOrderEvidenceDraft {
  return {
    ...createWorkOrderEvidenceDraft(detail, criterionId, { now: NOW, sourceEventKey: 'evt-' + criterionId + '-1' }),
    actualValue: '100'
  }
}

function successResult(
  evidence: WorkOrderEvidence,
  detail: WorkOrderDetailView,
  overrides: Partial<WorkOrderSubmitEvidenceResult> = {}
): WorkOrderSubmitEvidenceResult {
  return { evidence, inserted: true, supersededEvidenceId: null, detail, ...overrides }
}

describe('验收 view model：逐条件结果与缺什么', () => {
  it('必需条件在前；缺证据显示目标 / 口径 / 来源而不是 0；任务 done 不会让条件 passed', () => {
    const regs = numberCriterion()
    const launched = booleanCriterion()
    const extra = manualCriterion()
    const launchedEvidence = evidenceOf(launched, { id: 'ev-launched-1', version: 2, signedBy: 'ops' })
    const oldRegsEvidence = evidenceOf(regs, {
      id: 'ev-regs-old',
      version: 1,
      status: 'superseded',
      supersededBy: 'ev-regs-new'
    })
    const detail = makeDetail({
      criteria: [regs, launched, extra],
      results: [
        resultOf(regs, 'unknown', {
          code: 'EVIDENCE_MISSING',
          reason: '没有该条件的有效证据，未知不是 0。',
          action: '按该条件口径提交有效证据后重新评估'
        }),
        resultOf(launched, 'passed', {
          actualValue: true,
          evidenceId: launchedEvidence.id,
          evidenceHash: launchedEvidence.evidenceHash,
          evidenceVersion: 2,
          observedAt: launchedEvidence.observedAt,
          signedBy: 'ops'
        }),
        resultOf(extra, 'pending', { reason: '尚未到核验窗口' })
      ],
      evidence: [launchedEvidence, oldRegsEvidence],
      state: 'in_review',
      tasks: [
        {
          link: {
            id: 'link-1',
            taskId: 'task-1',
            orderId: 'wo1',
            projectId: 'p1',
            baselineVersion: 1,
            purpose: 'direct',
            criterionIds: ['regs'],
            supports: [],
            purposeNote: '直接贡献',
            question: null,
            stopCondition: null,
            reviewAt: null,
            resourceLimit: null,
            createdAt: NOW,
            updatedAt: NOW
          },
          task: {
            id: 'task-1',
            title: '完成任务',
            status: 'done',
            assignee: 'worker',
            parentTaskId: null,
            blockedReason: null
          }
        }
      ]
    })
    const rows = buildWorkOrderAcceptanceRows(detail)
    expect(rows.map((row) => row.criterionId)).toEqual(['regs', 'launched', 'extra'])
    const regsRow = rows.find((row) => row.criterionId === 'regs')!
    expect(regsRow.result.status).toBe('unknown')
    expect(regsRow.statusLabel).toBe('未知 / 缺证据')
    expect(regsRow.actualValueLabel).toBe('未提供')
    expect(regsRow.targetLabel).toBe('≥ 100 人')
    expect(regsRow.missing.join(' ')).toContain('缺少有效证据')
    expect(regsRow.missing.join(' ')).toContain('≥ 100 人')
    expect(regsRow.missing.join(' ')).toContain('指定渠道 14 天，按注册账号去重')
    expect(regsRow.missing.join(' ')).toContain('注册后台')
    expect(regsRow.missing.join(' ')).toContain('单位「人」')
    expect(regsRow.evidenceHistory).toHaveLength(1)
    expect(regsRow.evidenceHistory[0].id).toBe('ev-regs-old')
    expect(regsRow.nextVersion).toBe(2)
    expect(regsRow.canSubmit).toBe(true)
    expect(detail.tasks[0].task?.status).toBe('done')
    expect(regsRow.result.status).not.toBe('passed')

    const launchedRow = rows.find((row) => row.criterionId === 'launched')!
    expect(launchedRow.statusLabel).toBe('已通过')
    expect(launchedRow.actualValueLabel).toBe('是')
    expect(launchedRow.sourceLabel).toBe(launchedEvidence.source)
    expect(launchedRow.evidenceObservedAt).toBe(launchedEvidence.observedAt)
    expect(launchedRow.evidenceVersion).toBe(2)
    expect(launchedRow.evidenceHash).toBe(launchedEvidence.evidenceHash)
    expect(launchedRow.evidenceHistory[0].id).toBe('ev-launched-1')
    expect(launchedRow.nextVersion).toBe(3)
    expect(launchedRow.missing).toEqual([])

    const extraRow = rows.find((row) => row.criterionId === 'extra')!
    expect(extraRow.statusLabel).toBe('未到核验时点')
    expect(extraRow.missing.join(' ')).toContain('未到核验时点')

    expect(buildWorkOrderAcceptanceRows(makeDetail({ criteria: [], results: [] }))).toEqual([])
    const blockers = getAchievedCloseBlockers(detail)
    expect(blockers.join(' ')).toContain('regs')
    expect(blockers.join(' ')).not.toContain('extra')
    expect(blockers.join(' ')).not.toContain('launched')
  })

  it('scope mismatch / failed 的缺口说明各自不同；没有 progress 时返回空数组', () => {
    const regs = numberCriterion()
    const mismatched = makeDetail({
      criteria: [regs],
      results: [
        resultOf(regs, 'unknown', {
          code: 'SCOPE_MISMATCH',
          actualValue: 100,
          reason: '证据口径与条件定义不一致: scope'
        })
      ]
    })
    const mismatchRow = buildWorkOrderAcceptanceRows(mismatched)[0]
    expect(mismatchRow.statusLabel).toBe('未知 / 缺证据')
    expect(mismatchRow.code).toBe('SCOPE_MISMATCH')
    expect(mismatchRow.missing.join(' ')).toContain('证据口径不符')
    expect(mismatchRow.missing.join(' ')).toContain('scope')
    expect(mismatchRow.actualValueLabel).toBe('100 人')

    const failed = makeDetail({
      criteria: [regs],
      results: [resultOf(regs, 'failed', { actualValue: 56, reason: '实际 56 人 未满足目标 ≥ 100 人' })]
    })
    const failedRow = buildWorkOrderAcceptanceRows(failed)[0]
    expect(failedRow.statusLabel).toBe('未通过')
    expect(failedRow.missing.join(' ')).toContain('未达目标')
    expect(failedRow.missing.join(' ')).toContain('56')

    const noProgress = makeDetail({ criteria: [regs], results: [] })
    noProgress.summary.progress = null
    expect(buildWorkOrderAcceptanceRows(noProgress)).toEqual([])
  })
})

describe('验收证据草稿：默认值与四类请求体', () => {
  it('草稿沿用条件口径；来源事件标识可生成且不重复；时间输入可往返', () => {
    const windowed: WorkOrderCriterion = {
      ...numberCriterion(),
      window: {
        start: '2026-12-01T00:00:00.000Z',
        end: '2026-12-15T00:00:00.000Z',
        timezone: 'Asia/Shanghai'
      }
    }
    const detail = makeDetail({ criteria: [windowed] })
    const draft = createWorkOrderEvidenceDraft(detail, 'regs', { now: NOW, sourceEventKey: 'evt-key' })
    expect(draft).toMatchObject({
      criterionId: 'regs',
      baselineVersion: 1,
      revision: 5,
      actualValue: '',
      submittedBy: 'user',
      observedAt: NOW,
      sourceEventKey: 'evt-key',
      scope: windowed.scope,
      source: windowed.source,
      unit: '人',
      windowStart: '2026-12-01T00:00:00.000Z',
      windowEnd: '2026-12-15T00:00:00.000Z',
      windowTimezone: 'Asia/Shanghai',
      artifactId: '',
      evidenceHash: '',
      note: ''
    })
    expect(() => createWorkOrderEvidenceDraft(detail, 'missing')).toThrow()
    const key1 = createWorkOrderEvidenceSourceEventKey()
    const key2 = createWorkOrderEvidenceSourceEventKey()
    expect(key1).not.toBe(key2)
    expect(key1.startsWith('wo-evidence-')).toBe(true)
    const local = toWorkOrderDateTimeLocalValue(NOW)
    expect(local).not.toBe('')
    expect(fromWorkOrderDateTimeLocalValue(local)).toBe(NOW)
    expect(toWorkOrderDateTimeLocalValue('not-a-date')).toBe('')
    expect(fromWorkOrderDateTimeLocalValue('')).toBeNull()
  })

  it('四类条件分别构造实际值 / artifactId / window / hash / note 请求体', () => {
    const number = numberCriterion()
    const bool = booleanCriterion()
    const manual = manualCriterion('manual_ok', true)
    const artifact = artifactCriterion()
    const detail = makeDetail({ criteria: [number, bool, manual, artifact] })

    const numberDraft = draftFor(detail, 'regs')
    const numberRequest = buildWorkOrderSubmitEvidenceRequest(detail, numberDraft)
    expect(numberRequest).toMatchObject({
      projectId: 'p1',
      orderId: 'wo1',
      baselineVersion: 1,
      expectedRevision: 5,
      criterionId: 'regs',
      sourceEventKey: 'evt-regs-1',
      observedAt: NOW,
      submittedBy: 'user',
      scope: number.scope,
      source: number.source,
      actualValue: 100,
      unit: '人',
      window: null
    })
    expect(numberRequest.evidenceHash).toBeUndefined()
    expect(numberRequest.note).toBeUndefined()

    const boolRequest = buildWorkOrderSubmitEvidenceRequest(detail, {
      ...draftFor(detail, 'launched'),
      actualValue: 'false'
    })
    expect(boolRequest.actualValue).toBe(false)
    expect(boolRequest.unit).toBeUndefined()

    const manualRequest = buildWorkOrderSubmitEvidenceRequest(detail, {
      ...draftFor(detail, 'manual_ok'),
      actualValue: 'passed',
      submittedBy: 'head_of_growth'
    })
    expect(manualRequest.actualValue).toBe(true)
    const manualFailed = buildWorkOrderSubmitEvidenceRequest(detail, {
      ...draftFor(detail, 'manual_ok'),
      actualValue: 'failed'
    })
    expect(manualFailed.actualValue).toBe(false)

    const artifactRequest = buildWorkOrderSubmitEvidenceRequest(detail, {
      ...draftFor(detail, 'report'),
      artifactId: '  ast-9  ',
      evidenceHash: '  ' + HASH + '  ',
      note: '  报告原件  ', 
      windowStart: '2026-12-01T00:00:00.000Z',
      windowEnd: '2026-12-15T00:00:00.000Z',
      windowTimezone: ' UTC '
    })
    expect(artifactRequest.artifactId).toBe('ast-9')
    expect(artifactRequest.evidenceHash).toBe(HASH)
    expect(artifactRequest.note).toBe('报告原件')
    expect(artifactRequest.actualValue).toBeUndefined()
    expect(artifactRequest.unit).toBeUndefined()
    expect(artifactRequest.window).toEqual({
      start: '2026-12-01T00:00:00.000Z',
      end: '2026-12-15T00:00:00.000Z',
      timezone: 'UTC'
    })
  })
})

describe('验收证据草稿校验与警告', () => {
  it('合法数字草稿通过；非法实际值、缺字段、版本过期、窗口不完整都被本地拦截', () => {
    const detail = makeDetail({ criteria: [numberCriterion()] })
    const valid = draftFor(detail, 'regs')
    expect(validateWorkOrderEvidenceDraft(detail, valid)).toEqual([])
    const invalidCases: Array<[Partial<WorkOrderEvidenceDraft>, string]> = [
      [{ actualValue: '' }, '数值条件的实际值必须是有限数字'],
      [{ actualValue: 'abc' }, '数值条件的实际值必须是有限数字'],
      [{ submittedBy: '   ' }, '提交人不能为空'],
      [{ observedAt: 'bad' }, '观察时间必须是可解析的时间'],
      [{ sourceEventKey: '' }, '来源事件标识不能为空'],
      [{ scope: '' }, 'scope 不能为空'],
      [{ source: ' ' }, 'source 不能为空'],
      [{ baselineVersion: 0 }, '基线已从 v0 变为 v1'],
      [{ revision: 4 }, '工单修订已从 r4 变为 r5'],
      [{ windowStart: '2026-12-01T00:00:00.000Z' }, '核验窗口需同时填写起点、终点与时区'],
      [{ windowStart: '2026-12-18T00:00:00.000Z', windowEnd: '2026-12-17T00:00:00.000Z', windowTimezone: 'UTC' }, '起点必须早于终点'],
      [{ windowStart: 'bad', windowEnd: '2026-12-17T00:00:00.000Z', windowTimezone: 'UTC' }, '起点必须是可解析的时间' ]
    ]
    for (const [patch, expected] of invalidCases) {
      const errors = validateWorkOrderEvidenceDraft(detail, { ...valid, ...patch })
      expect(errors.join(' ')).toContain(expected)
    }
  })

  it('布尔 / 人工 / 产物条件的必填校验；无基线时拒绝', () => {
    const bool = booleanCriterion()
    const manual = manualCriterion('manual_ok', true)
    const artifact = artifactCriterion()
    const detail = makeDetail({ criteria: [bool, manual, artifact] })
    expect(
      validateWorkOrderEvidenceDraft(detail, { ...draftFor(detail, 'launched'), actualValue: '' }).join(' ')
    ).toContain('布尔条件请选择 是 / 否')
    expect(
      validateWorkOrderEvidenceDraft(detail, { ...draftFor(detail, 'manual_ok'), actualValue: '' }).join(' ')
    ).toContain('人工条件请选择 通过 / 未通过')
    expect(
      validateWorkOrderEvidenceDraft(detail, { ...draftFor(detail, 'report'), artifactId: ' ' }).join(' ')
    ).toContain('必须填写同项目的产物 ID')
    const noBaseline = makeDetail({ criteria: [bool] })
    noBaseline.summary.progress = null
    expect(validateWorkOrderEvidenceDraft(noBaseline, draftFor(detail, 'launched')).join(' ')).toContain(
      '尚未确认基线'
    )
  })

  it('口径 / 来源 / 单位 / 窗口 / verifier 变更给出 SCOPE_MISMATCH 警告；已结案时提示待复核', () => {
    const number = numberCriterion()
    const manual = manualCriterion('manual_ok', true)
    const detail = makeDetail({ criteria: [number, manual] })
    const base = draftFor(detail, 'regs')
    expect(getWorkOrderEvidenceDraftWarnings(detail, base)).toEqual([])
    expect(getWorkOrderEvidenceDraftWarnings(detail, { ...base, scope: '别的渠道' }).join(' ')).toContain('SCOPE_MISMATCH')
    expect(getWorkOrderEvidenceDraftWarnings(detail, { ...base, source: '别的来源' }).join(' ')).toContain('SCOPE_MISMATCH')
    expect(getWorkOrderEvidenceDraftWarnings(detail, { ...base, unit: '次' }).join(' ')).toContain('SCOPE_MISMATCH')
    expect(
      getWorkOrderEvidenceDraftWarnings(detail, {
        ...base,
        windowStart: '2026-12-01T00:00:00.000Z',
        windowEnd: '2026-12-15T00:00:00.000Z',
        windowTimezone: 'UTC'
      }).join(' ')
    ).toContain('SCOPE_MISMATCH')
    const manualDraft = draftFor(detail, 'manual_ok')
    expect(getWorkOrderEvidenceDraftWarnings(detail, manualDraft).join(' ')).toContain('MANUAL_VERIFIER_MISMATCH')
    expect(
      getWorkOrderEvidenceDraftWarnings(detail, { ...manualDraft, submittedBy: 'head_of_growth' })
    ).toEqual([])

    const accepted = evidenceOf(number)
    const acceptance = {
      orderId: 'wo1',
      acceptance: { verdict: 'achieved', snapshotHash: HASH },
      needsReview: true,
      openReviews: [],
      reviewCount: 1
    } as unknown as WorkOrderAcceptanceState
    const closed = makeDetail({ criteria: [number], state: 'closed', acceptance, evidence: [accepted] })
    expect(getWorkOrderEvidenceDraftWarnings(closed, draftFor(closed, 'regs')).join(' ')).toContain('待复核')
  })
})

describe('证据错误归类与提交后文案', () => {
  it('version / baseline / scope / evidence missing / conflict / 权限 / 未知 都有明确下一步', () => {
    const cases: Array<[unknown, string, boolean]> = [
      [new Error('VERSION_CONFLICT: 版本已变化，请刷新后重试'), 'version_conflict', true],
      [
        new Error(
          "Error invoking remote method 'ade:workOrders:submitEvidence': Error: WORK_ORDER_BASELINE_VERSION_CONFLICT: 基线版本已变化，请刷新后重试"
        ),
        'baseline_conflict',
        true
      ],
      [new Error('SCOPE_MISMATCH: 证据口径与条件定义不一致'), 'scope_mismatch', true],
      [new Error('EVIDENCE_MISSING: 缺少有效证据'), 'evidence_missing', true],
      [new Error('WORK_ORDER_EVIDENCE_CONFLICT: 同一 sourceEventKey 已用于不同的证据内容'), 'evidence_conflict', true],
      [new Error('WORK_ORDER_EVIDENCE_INVALID: 数值条件的 actualValue 必须是有限数字'), 'evidence_invalid', false],
      [new Error('WORK_ORDER_CRITERION_NOT_FOUND: 当前基线中不存在条件'), 'criterion_not_found', true],
      [new Error('WORK_ORDER_NO_BASELINE: 工单还没有已确认基线'), 'no_baseline', true],
      [new Error('CROSS_PROJECT_REFERENCE: 产物不属于工单项目'), 'cross_project', false],
      [new Error('没有权限 access denied'), 'permission', true],
      [new Error('something exploded'), 'unknown', true]
    ]
    for (const [error, expectedKind, expectedRefresh] of cases) {
      const info = classifyWorkOrderEvidenceError(error)
      expect(info.kind).toBe(expectedKind)
      expect(info.requiresRefresh).toBe(expectedRefresh)
      expect(info.title.length).toBeGreaterThan(0)
      expect(info.nextStep.length).toBeGreaterThan(0)
    }
    const baseline = classifyWorkOrderEvidenceError(
      new Error("Error invoking remote method 'x': Error: WORK_ORDER_BASELINE_VERSION_CONFLICT: 基线版本已变化")
    )
    expect(baseline.code).toBe('WORK_ORDER_BASELINE_VERSION_CONFLICT')
    expect(baseline.message.startsWith('WORK_ORDER_BASELINE_VERSION_CONFLICT')).toBe(true)
    expect(classifyWorkOrderEvidenceError(new Error('VERSION_CONFLICT: 版本已变化')).title).toContain('证据未提交')
    expect(classifyWorkOrderEvidenceError(new Error('SCOPE_MISMATCH: 口径不符')).title).toContain('条件仍未通过')
    expect(classifyWorkOrderEvidenceError(new Error('EVIDENCE_MISSING: 缺证据')).title).toContain('不能视为达成')
  })

  it('成功文案按宿主重新评估结果陈述，不把写入当签收；scope mismatch 明确未知', () => {
    const regs = numberCriterion()
    const ev = evidenceOf(regs, { id: 'ev-regs-new', version: 2, actualValue: 100 })
    const passedDetail = makeDetail({
      criteria: [regs],
      results: [
        resultOf(regs, 'passed', {
          actualValue: 100,
          evidenceId: ev.id,
          evidenceVersion: 2,
          evidenceHash: ev.evidenceHash,
          observedAt: ev.observedAt
        })
      ],
      evidence: [ev]
    })
    const text = describeWorkOrderEvidenceSubmitSuccess(successResult(ev, passedDetail, { supersededEvidenceId: 'ev-old' }))
    expect(text).toContain('已提交证据 v2')
    expect(text).toContain('旧证据已标记为已被替代')
    expect(text).toContain('重新评估：已通过')
    expect(text).toContain('必需通过 1/1')
    expect(text).toContain('评估不是签收结论')
    expect(text).not.toContain('已签收')

    const replay = describeWorkOrderEvidenceSubmitSuccess(successResult(ev, passedDetail, { inserted: false }))
    expect(replay).toContain('未重复写入')

    const mismatchDetail = makeDetail({
      criteria: [regs],
      results: [
        resultOf(regs, 'unknown', {
          actualValue: 100,
          code: 'SCOPE_MISMATCH',
          reason: '证据口径与条件定义不一致: scope',
          evidenceId: ev.id,
          evidenceVersion: 2,
          evidenceHash: ev.evidenceHash,
          observedAt: ev.observedAt
        })
      ],
      evidence: [ev]
    })
    const mismatchText = describeWorkOrderEvidenceSubmitSuccess(successResult(ev, mismatchDetail))
    expect(mismatchText).toContain('SCOPE_MISMATCH')
    expect(mismatchText).toContain('未知 / 缺证据')
    expect(mismatchText).not.toContain('重新评估：已通过')

    const acceptance = {
      orderId: 'wo1',
      acceptance: { verdict: 'achieved', snapshotHash: HASH },
      needsReview: true,
      openReviews: [],
      reviewCount: 1
    } as unknown as WorkOrderAcceptanceState
    const reviewedDetail = makeDetail({
      criteria: [regs],
      results: [resultOf(regs, 'passed', { actualValue: 100 })],
      evidence: [ev],
      state: 'closed',
      acceptance
    })
    expect(describeWorkOrderEvidenceSubmitSuccess(successResult(ev, reviewedDetail))).toContain('待复核')
  })
})
