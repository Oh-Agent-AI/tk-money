import { describe, expect, it } from 'vitest'
import type {
  WorkOrderAcceptanceVerdict,
  WorkOrderCriterionResult,
  WorkOrderEvaluationIssue,
  WorkOrderEvaluationOutcome,
  WorkOrderProposal,
  WorkOrderState
} from '@shared/work-order-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  buildWorkOrderActionPreview,
  buildWorkOrderCloseRequest,
  buildWorkOrderConfirmRequest,
  buildWorkOrderTransitionRequest,
  classifyWorkOrderActionError,
  cleanWorkOrderActionErrorText,
  createWorkOrderRequestId,
  describeWorkOrderCloseSuccess,
  describeWorkOrderConfirmSuccess,
  describeWorkOrderTransitionSuccess,
  extractWorkOrderErrorCode,
  getAchievedCloseBlockers,
  getWorkOrderActualCloseVerdicts,
  listWorkOrderCeoActions,
  validateWorkOrderActionDraft,
  type WorkOrderActionDraft,
  validateWorkOrderBlockerResolutionDraft,
  buildWorkOrderResolveBlockerRequest,
  describeWorkOrderBlockerResolutionSuccess
} from './work-order-action-helpers'

const NOW = '2026-12-17T01:00:00.000Z'

function makeResult(
  criterionId: string,
  required: boolean,
  status: WorkOrderCriterionResult['status']
): WorkOrderCriterionResult {
  const passed = status === 'passed'
  const failed = status === 'failed'
  return {
    criterionId,
    statement:
      criterionId === 'regs'
        ? '14 天内获得 100 名可归因的新注册用户'
        : criterionId === 'launched'
          ? '活动已上线并核对'
          : '可选附送到货通知',
    required,
    target: { kind: 'boolean', expected: true },
    weight: 1,
    status,
    actualValue: passed ? true : failed ? false : null,
    unit: null,
    evidenceId: passed || failed ? 'ev-' + criterionId : null,
    evidenceHash: passed || failed ? 'a'.repeat(64) : null,
    evidenceVersion: passed || failed ? 1 : null,
    query: null,
    observedAt: null,
    signedBy: null,
    evaluatedAt: NOW,
    code: null,
    action: null,
    retryable: null,
    reason: null,
    score: passed ? 1 : failed ? 0 : null
  }
}

const PASSING_RESULTS: WorkOrderCriterionResult[] = [
  makeResult('regs', true, 'passed'),
  makeResult('launched', true, 'passed'),
  makeResult('extra', false, 'unknown')
]

const MISSING_RESULTS: WorkOrderCriterionResult[] = [
  makeResult('regs', true, 'passed'),
  makeResult('launched', true, 'unknown'),
  makeResult('extra', false, 'unknown')
]

function deriveOutcome(results: WorkOrderCriterionResult[]): WorkOrderEvaluationOutcome {
  const required = results.filter((item) => item.required)
  const passed = required.filter((item) => item.status === 'passed').length
  const failed = required.filter((item) => item.status === 'failed').length
  const unknown = required.filter((item) => item.status === 'unknown').length
  const pending = required.filter((item) => item.status === 'pending').length
  if (required.length > 0 && passed === required.length) return 'achieved'
  if (passed + failed === 0) return unknown > 0 ? 'unverifiable' : 'in_progress'
  if (unknown + pending > 0) return 'pending_verification'
  if (passed === 0) return 'not_achieved'
  return 'partial'
}

function defaultIssues(results: WorkOrderCriterionResult[]): WorkOrderEvaluationIssue[] {
  const issues: WorkOrderEvaluationIssue[] = results
    .filter((item) => item.required && item.status !== 'passed')
    .map((item) => ({
      code: item.status === 'failed' ? 'TARGET_NOT_MET' : 'EVIDENCE_MISSING',
      condition: item.criterionId,
      message: '条件 ' + item.criterionId + ' 尚未满足',
      action: '补齐证据后重新评估',
      retryable: true
    }))
  issues.push({
    code: 'CHECKS_INCOMPLETE',
    condition: null,
    message: '权限与成本核对尚未完成',
    action: '完成权限与成本核对后重新评估签收',
    retryable: true
  })
  return issues
}

function makeProposal(inputCriteria: WorkOrderCriterionResult[], targetBaselineVersion = 1): WorkOrderProposal {
  const criteria =
    inputCriteria.length > 0
      ? inputCriteria
      : [makeResult('regs', true, 'unknown'), makeResult('launched', true, 'unknown'), makeResult('extra', false, 'unknown')]
  return {
    id: 'wop-1',
    orderId: 'wo-1',
    projectId: 'p-1',
    status: 'pending_confirmation',
    targetBaselineVersion,
    content: {
      title: 'WO-1 注册增长' + (targetBaselineVersion > 1 ? ' v' + targetBaselineVersion : ''),
      ownerId: 'manager-1',
      planId: null,
      originalRef: { quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户' },
      intent: { summary: '注册增长', expectedOutcome: '100 名新用户' },
      constraints: [],
      criteria: criteria.map((item) => ({
        id: item.criterionId,
        statement: item.statement,
        required: item.required,
        method: '宿主核验',
        scope: '本轮',
        source: '宿主',
        target: { kind: 'boolean' as const, expected: true },
        window: null,
        verifier: 'host'
      })),
      deadline: null,
      timezone: null,
      pendingAuthorizations: [],
      notes: null
    },
    contentHash: 'hash-1',
    createdAt: NOW,
    updatedAt: NOW,
    submittedAt: NOW,
    confirmedAt: null,
    confirmedBy: null
  }
}

interface DetailOptions {
  state?: WorkOrderState
  revision?: number
  baselineVersion?: number
  results?: WorkOrderCriterionResult[]
  issues?: WorkOrderEvaluationIssue[]
  closableVerdicts?: WorkOrderAcceptanceVerdict[]
  pendingProposal?: boolean
  targetBaselineVersion?: number
}

function makeDetail(options: DetailOptions = {}): WorkOrderDetailView {
  const state = options.state ?? 'in_review'
  const revision = options.revision ?? 5
  const baselineVersion = options.baselineVersion ?? 1
  const results = options.results ?? MISSING_RESULTS
  const outcome = deriveOutcome(results)
  const issues = options.issues ?? defaultIssues(results)
  const required = results.filter((item) => item.required)
  const passed = required.filter((item) => item.status === 'passed').length
  const failed = required.filter((item) => item.status === 'failed').length
  const unknown = required.filter((item) => item.status === 'unknown').length
  const pending = required.filter((item) => item.status === 'pending').length
  const closable =
    options.closableVerdicts ??
    (outcome === 'achieved'
      ? []
      : [
          ...(passed > 0 && failed + unknown + pending > 0 ? (['partial'] as const) : []),
          ...(failed > 0 ? (['not_achieved'] as const) : []),
          ...(unknown + pending > 0 ? (['unverifiable'] as const) : [])
        ])
  const proposal = options.pendingProposal ? makeProposal(results, options.targetBaselineVersion ?? baselineVersion + 1) : null
  const criteria = results.map((item) => ({
    id: item.criterionId,
    statement: item.statement,
    required: item.required,
    method: '宿主核验',
    scope: '本轮',
    source: '宿主',
    target: item.target,
    window: null,
    verifier: 'host'
  }))
  const summary = {
    orderId: 'wo-1',
    projectId: 'p-1',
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
      criteriaTotal: results.length,
      criteriaRequired: required.length,
      criteriaOptional: results.length - required.length,
      taskLinks: 0,
      directLinks: 0,
      supportLinks: 0,
      explorationLinks: 0,
      linkedTasks: 0,
      pendingProposals: proposal ? 1 : 0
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
    pendingProposal: proposal,
    progress: {
      orderId: 'wo-1',
      baselineVersion,
      state,
      evaluatedAt: NOW,
      outcome,
      results,
      issues,
      criteriaTotal: results.length,
      criteriaRequired: required.length,
      criteriaOptional: results.length - required.length,
      passedCount: results.filter((item) => item.status === 'passed').length,
      failedCount: results.filter((item) => item.status === 'failed').length,
      pendingCount: results.filter((item) => item.status === 'pending').length,
      unknownCount: results.filter((item) => item.status === 'unknown').length,
      requiredPassedCount: passed,
      requiredFailedCount: failed,
      requiredPendingCount: pending,
      requiredUnknownCount: unknown,
      coveredRequiredCount: passed + failed,
      requiredEvidenceCoverage: required.length > 0 ? (passed + failed) / required.length : 0,
      coveredCount: 0,
      evidenceCoverage: 0,
      referenceScore: { score: null, evaluatedCount: 0, missingDataCount: 0, note: '', items: [] },
      checks: { permissionsVerified: false, costsVerified: false, note: null },
      openDisputeIds: [],
      canSignAchieved: false,
      closableVerdicts: closable
    },
    acceptance: null
  }
  return {
    projectId: 'p-1',
    orderId: 'wo-1',
    readAt: NOW,
    summary: summary as unknown as WorkOrderDetailView['summary'],
    tasks: [],
    evidence: [],
    evidenceSummary: {
      total: 0,
      active: 0,
      revoked: 0,
      superseded: 0,
      criteriaWithActiveEvidence: 0,
      latestObservedAt: null
    },
    coverage: null,
    openDisputes: [],
    openBlockers: []
  }
}

function draftErrors(detail: WorkOrderDetailView, draft: WorkOrderActionDraft): string[] {
  return validateWorkOrderActionDraft(detail, draft)
}

describe('CEO 写操作错误映射（失败不显示成功）', () => {
  it('VERSION_CONFLICT 要求刷新并重试；残留 Electron 前缀也能解析', () => {
    const info = classifyWorkOrderActionError(
      "Error invoking remote method 'ade:workOrders:close': Error: VERSION_CONFLICT: 版本已变化，请刷新后重试"
    )
    expect(info.kind).toBe('version_conflict')
    expect(info.code).toBe('VERSION_CONFLICT')
    expect(info.title).toContain('未提交')
    expect(info.nextStep).toContain('刷新')
    expect(info.requiresRefresh).toBe(true)
    expect(info.message).toBe('VERSION_CONFLICT: 版本已变化，请刷新后重试')
  })

  it('缺证据 / 口径不符 / 未核对 / 理由缺失 / 争议 / 结论不允许映射到不同可操作提示', () => {
    expect(classifyWorkOrderActionError('EVIDENCE_MISSING: 条件 regs 缺证据').kind).toBe('evidence_missing')
    expect(classifyWorkOrderActionError('EVIDENCE_MISSING: 条件 regs 缺证据').nextStep).toContain('按实际结果结案')
    expect(classifyWorkOrderActionError('SCOPE_MISMATCH: 范围').kind).toBe('scope_mismatch')
    expect(classifyWorkOrderActionError('WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED: 未核对').kind).toBe('checks_required')
    expect(classifyWorkOrderActionError('WORK_ORDER_ACCEPTANCE_REASON_REQUIRED: 必须写理由').kind).toBe('reason_required')
    expect(classifyWorkOrderActionError('WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN: 争议').kind).toBe('dispute_open')
    expect(classifyWorkOrderActionError('WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED: 不支持').kind).toBe('verdict_not_allowed')
    expect(classifyWorkOrderActionError('WORK_ORDER_INVALID_TRANSITION: 不允许').kind).toBe('invalid_transition')
    expect(classifyWorkOrderActionError('WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED: 未核对').nextStep).toContain('已核对权限')
  })

  it('审批过期 / 提案已处理与请求冲突有刷新指引；未知错误仍是未确认成功', () => {
    const stale = classifyWorkOrderActionError('WORK_ORDER_PROPOSAL_NOT_PENDING: 提案状态是 confirmed，不能确认')
    expect(stale.kind).toBe('proposal_stale')
    expect(stale.title).toContain('过期')
    expect(stale.requiresRefresh).toBe(true)
    expect(stale.nextStep).toContain('刷新')
    expect(classifyWorkOrderActionError('WORK_ORDER_BASELINE_VERSION_CONFLICT: 基线不一致').kind).toBe('proposal_stale')
    expect(classifyWorkOrderActionError('REQUEST_CONFLICT: 同 requestId 不同参数').kind).toBe('request_conflict')
    expect(classifyWorkOrderActionError('数据库连接中断').kind).toBe('unknown')
    expect(classifyWorkOrderActionError('数据库连接中断').title).toContain('未确认成功')
    expect(classifyWorkOrderActionError('token 无效').kind).toBe('unknown')
    const permission = classifyWorkOrderActionError('无权限执行此操作')
    expect(permission.kind).toBe('permission')
    expect(permission.nextStep).toContain('负责人')
  })

  it('错误码与文本清理 helper 不把普通文字当错误码', () => {
    expect(cleanWorkOrderActionErrorText("Error: VERSION_CONFLICT: x")).toBe('VERSION_CONFLICT: x')
    expect(extractWorkOrderErrorCode('VERSION_CONFLICT: x')).toBe('VERSION_CONFLICT')
    expect(extractWorkOrderErrorCode('普通错误：没有 code')).toBeNull()
    expect(classifyWorkOrderActionError(new Error('EVIDENCE_MISSING: 缺证据')).kind).toBe('evidence_missing')
  })
})

describe('CEO 写操作列表与前提（只从详情事实推导）', () => {
  it('pending_confirmation 可确认；active 可发起验收 / 暂停 / 取消；paused / closed 各自动作', () => {
    const pending = makeDetail({
      state: 'pending_confirmation',
      baselineVersion: 0,
      results: [],
      issues: [],
      pendingProposal: true,
      targetBaselineVersion: 1
    })
    const pendingActions = listWorkOrderCeoActions(pending)
    expect(pendingActions.map((action) => action.id)).toContain('confirm')
    expect(pendingActions.find((action) => action.id === 'confirm')?.available).toBe(true)
    expect(pendingActions.some((action) => action.id === 'close_achieved')).toBe(false)

    const active = makeDetail({ state: 'active' })
    const activeIds = listWorkOrderCeoActions(active).map((action) => action.id)
    expect(activeIds).toEqual(expect.arrayContaining(['transition:start_review', 'transition:pause', 'transition:cancel']))
    expect(activeIds.some((id) => id.startsWith('close'))).toBe(false)

    const paused = makeDetail({ state: 'paused' })
    expect(listWorkOrderCeoActions(paused).map((action) => action.id)).toEqual(
      expect.arrayContaining(['transition:resume', 'transition:cancel'])
    )
    expect(listWorkOrderCeoActions(makeDetail({ state: 'closed' })).map((action) => action.id)).toContain(
      'transition:reopen'
    )
    expect(listWorkOrderCeoActions(makeDetail({ state: 'draft' }))).toEqual([])
  })

  it('in_review：缺证据时 achieved 不可用并给出原因；按实际结果可用；退回补做与取消在列', () => {
    const detail = makeDetail()
    const actions = listWorkOrderCeoActions(detail)
    const achieved = actions.find((action) => action.id === 'close_achieved')!
    expect(achieved.available).toBe(false)
    expect(achieved.unavailableReason).toContain('launched')
    const actual = actions.find((action) => action.id === 'close_actual')!
    expect(actual.available).toBe(true)
    expect(actual.unavailableReason).toBeNull()
    expect(actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(['transition:return_for_rework', 'transition:cancel'])
    )
  })

  it('in_review + 必需条件全通过（只剩 CHECKS_INCOMPLETE）时 achieved 可用；实际结果候选为空', () => {
    const detail = makeDetail({ results: PASSING_RESULTS })
    const actions = listWorkOrderCeoActions(detail)
    expect(actions.find((action) => action.id === 'close_achieved')?.available).toBe(true)
    expect(getAchievedCloseBlockers(detail)).toEqual([])
    const actual = actions.find((action) => action.id === 'close_actual')!
    expect(actual.available).toBe(false)
    expect(getWorkOrderActualCloseVerdicts(detail)).toEqual([])
  })

  it('active 上有待确认基线改版提案时提供确认入口；pause 在 in_review 不可用', () => {
    const active = makeDetail({ state: 'active', pendingProposal: true })
    const confirm = listWorkOrderCeoActions(active).find((action) => action.id === 'confirm')
    expect(confirm?.available).toBe(true)
    expect(confirm?.label).toContain('v2')
    const inReview = listWorkOrderCeoActions(makeDetail())
    expect(inReview.some((action) => action.id === 'transition:pause')).toBe(false)
  })
})

describe('CEO 写操作表单校验与请求体', () => {
  it('achieved 必须勾选权限与成本两项；有缺口时校验带具体条件', () => {
    const detail = makeDetail({ results: PASSING_RESULTS })
    const unchecked: WorkOrderActionDraft = {
      kind: 'close_achieved',
      permissionsVerified: false,
      costsVerified: true,
      note: ''
    }
    const errors = draftErrors(detail, unchecked)
    expect(errors.join(' ')).toContain('必须勾选')
    expect(draftErrors(detail, { ...unchecked, permissionsVerified: true })).toEqual([])

    const missing = makeDetail()
    const blockedErrors = draftErrors(missing, {
      kind: 'close_achieved',
      permissionsVerified: true,
      costsVerified: true,
      note: ''
    })
    expect(blockedErrors.join(' ')).toContain('launched')
    expect(blockedErrors.join(' ')).toContain('尚未满足')
  })

  it('按实际结果必须填写理由且结论须在 closableVerdicts 内；退回补做必须有理由', () => {
    const detail = makeDetail()
    const blank: WorkOrderActionDraft = { kind: 'close_actual', verdict: 'unverifiable', reason: '   ' }
    expect(draftErrors(detail, blank).join(' ')).toContain('必须填写理由')
    expect(draftErrors(detail, { ...blank, reason: '证据不足，按实际结果结案' })).toEqual([])
    expect(
      draftErrors(detail, { kind: 'close_actual', verdict: 'not_achieved', reason: 'x' }).join(' ')
    ).toContain('不支持所选结案结论')
    expect(
      draftErrors(detail, { kind: 'transition', action: 'return_for_rework', reason: '' }).join(' ')
    ).toContain('必须填写理由')
    expect(
      draftErrors(detail, { kind: 'transition', action: 'return_for_rework', reason: '补做去重截图' })
    ).toEqual([])
    expect(
      draftErrors(detail, { kind: 'transition', action: 'pause', reason: 'x' }).join(' ')
    ).toContain('当前状态不允许此操作')
  })

  it('确认前必须有待确认提案；请求体带 expectedRevision / requestId 与当前版本', () => {
    const pending = makeDetail({
      state: 'pending_confirmation',
      baselineVersion: 0,
      results: [],
      issues: [],
      pendingProposal: true,
      revision: 4
    })
    expect(draftErrors(pending, { kind: 'confirm' })).toEqual([])
    expect(draftErrors(makeDetail(), { kind: 'confirm' }).join(' ')).toContain('没有待确认提案')
    const requestId = createWorkOrderRequestId()
    const confirmRequest = buildWorkOrderConfirmRequest(pending, requestId)
    expect(confirmRequest).toMatchObject({
      projectId: 'p-1',
      orderId: 'wo-1',
      proposalId: 'wop-1',
      expectedRevision: 4,
      requestId,
      actor: 'user'
    })
    expect(createWorkOrderRequestId()).not.toBe(requestId)
    expect(createWorkOrderRequestId().startsWith('wo-confirm-')).toBe(true)
  })

  it('签收 / 生命周期请求体来自详情当前修订，reason 去空白；实际结果不带虚假的 checks=true', () => {
    const detail = makeDetail({ revision: 7 })
    const achieved = buildWorkOrderCloseRequest(detail, {
      kind: 'close_achieved',
      permissionsVerified: true,
      costsVerified: true,
      note: '  复核完成  '
    })
    expect(achieved).toMatchObject({
      projectId: 'p-1',
      orderId: 'wo-1',
      expectedRevision: 7,
      verdict: 'achieved',
      reason: '复核完成',
      actor: 'user'
    })
    expect(achieved.checks).toMatchObject({ permissionsVerified: true, costsVerified: true, note: '复核完成' })

    const actual = buildWorkOrderCloseRequest(detail, {
      kind: 'close_actual',
      verdict: 'unverifiable',
      reason: '  无有效证据  '
    })
    expect(actual).toMatchObject({ verdict: 'unverifiable', reason: '无有效证据', expectedRevision: 7 })
    expect(actual.checks).toBeUndefined()

    const transition = buildWorkOrderTransitionRequest(detail, {
      kind: 'transition',
      action: 'return_for_rework',
      reason: '  请补做  '
    })
    expect(transition).toMatchObject({
      expectedRevision: 7,
      action: 'return_for_rework',
      reason: '请补做'
    })
  })
})

describe('二次确认预览与成功映射', () => {
  it('确认预览显示当前版本、对象与待确认提案里的受影响条件', () => {
    const pending = makeDetail({
      state: 'pending_confirmation',
      baselineVersion: 0,
      results: [],
      issues: [],
      pendingProposal: true,
      revision: 4
    })
    const preview = buildWorkOrderActionPreview(pending, { kind: 'confirm' })
    expect(preview.dialogTitle).toContain('确认基线提案 v1')
    expect(preview.objectLine).toContain('WO-1 注册增长')
    expect(preview.objectLine).toContain('manager-1')
    expect(preview.versionLine).toContain('r4')
    expect(preview.versionLine).toContain('v0')
    expect(preview.criteria.map((item) => item.criterionId)).toEqual(['regs', 'launched', 'extra'])
    expect(preview.criteria[0]?.required).toBe(true)
    expect(preview.criteria.length).toBe(3)
  })

  it('签收 / 退回预览带受影响条件与阻断原因；要求理由的动作有 reasonLabel', () => {
    const missing = buildWorkOrderActionPreview(makeDetail(), { kind: 'close_achieved' })
    expect(missing.versionLine).toContain('r5')
    expect(missing.criteria.map((item) => item.criterionId)).toEqual(['regs', 'launched', 'extra'])
    expect(missing.achievedChecklistRequired).toBe(true)
    expect(missing.blockers.join(' ')).toContain('launched')

    const rework = buildWorkOrderActionPreview(makeDetail(), { kind: 'transition', transitionAction: 'return_for_rework' })
    expect(rework.dialogTitle).toBe('退回补做')
    expect(rework.requiresReason).toBe(true)
    expect(rework.reasonLabel).toContain('必填')
    expect(rework.impactSummary).toContain('执行中')

    const actual = buildWorkOrderActionPreview(makeDetail(), { kind: 'close_actual' })
    expect(actual.requiresReason).toBe(true)
    expect(actual.reasonLabel).toContain('必填')
  })

  it('成功文案来自宿主回执：确认 / 签收 / 退回补做', () => {
    const confirmText = describeWorkOrderConfirmSuccess({
      order: {} as never,
      detail: {} as never,
      receipt: {
        requestId: 'r',
        orderId: 'wo-1',
        proposalId: 'wop-1',
        projectId: 'p-1',
        state: 'active',
        revision: 2,
        baselineVersion: 1,
        confirmedBy: 'user',
        confirmedAt: NOW,
        criterionIds: ['regs', 'launched', 'extra'],
        planId: null
      }
    })
    expect(confirmText).toContain('基线 v1')
    expect(confirmText).toContain('3 项条件')
    expect(confirmText).toContain('r2')

    const closeText = describeWorkOrderCloseSuccess({
      detail: {} as never,
      order: { revision: 9 } as never,
      receipt: {
        order: {} as never,
        acceptance: {
          verdict: 'achieved',
          baselineVersion: 1,
          snapshotHash: 'abcdefghijklmnopqrstuvwxyz'
        } as never
      }
    })
    expect(closeText).toContain('已达成')
    expect(closeText).toContain('r9')
    expect(closeText).toContain('验收快照')

    const reworkText = describeWorkOrderTransitionSuccess({
      action: 'return_for_rework',
      detail: {} as never,
      order: { state: 'active', revision: 10, baselineVersion: 1 } as never
    })
    expect(reworkText).toContain('退回补做')
    expect(reworkText).toContain('执行中')
    expect(reworkText).toContain('r10')
  })
})

describe('阻塞解除的 UI helper', () => {
  it('阻塞错误码映射到重算缺口 / 无效依据 / 已解除等提示', () => {
    const gap = classifyWorkOrderActionError('WORK_ORDER_BLOCKER_GAP_REMAINS: 关闭后重算仍有受影响条件存在缺口: regs')
    expect(gap.kind).toBe('blocker_gap_remains')
    expect(gap.nextStep).toContain('补齐证据')
    expect(gap.requiresRefresh).toBe(true)
    const invalid = classifyWorkOrderActionError('WORK_ORDER_BLOCKER_RESOLUTION_INVALID: 处理证据未在重算中通过对应条件')
    expect(invalid.kind).toBe('blocker_resolution_invalid')
    expect(invalid.nextStep).toContain('当前基线')
    expect(classifyWorkOrderActionError('WORK_ORDER_BLOCKER_RESOLUTION_REQUIRED: 必须提供处理证据').kind).toBe(
      'blocker_resolution_required'
    )
    expect(classifyWorkOrderActionError('WORK_ORDER_BLOCKER_ALREADY_RESOLVED: 已关闭').kind).toBe(
      'blocker_already_resolved'
    )
  })

  it('解除阻塞表单要求非空引用，构造请求带项目归属与 actor', () => {
    const errors = validateWorkOrderBlockerResolutionDraft({
      blockerId: 'blk-1',
      resolutionKind: 'evidence',
      resolutionRef: '   ',
      note: ''
    })
    expect(errors.join(' ')).toContain('必须填写')
    expect(
      validateWorkOrderBlockerResolutionDraft({
        blockerId: 'blk-1',
        resolutionKind: 'evidence',
        resolutionRef: 'ev-1',
        note: ''
      })
    ).toEqual([])
    const detail = makeDetail()
    const request = buildWorkOrderResolveBlockerRequest(detail, {
      blockerId: 'blk-1',
      resolutionKind: 'task',
      resolutionRef: '  task-9  ',
      note: ' 已恢复任务 '
    })
    expect(request).toMatchObject({
      projectId: 'p-1',
      orderId: 'wo-1',
      blockerId: 'blk-1',
      resolutionKind: 'task',
      resolutionRef: 'task-9',
      note: '已恢复任务',
      actor: 'user'
    })
  })

  it('解除成功文案来自已关闭 blocker 的处理依据', () => {
    const text = describeWorkOrderBlockerResolutionSuccess({
      id: 'blk-1',
      kind: 'coverage_gap',
      reason: '注册证据未齐',
      resolutionKind: 'evidence',
      resolutionRef: 'ev-9'
    } as never)
    expect(text).toContain('已解除阻塞')
    expect(text).toContain('覆盖缺口')
    expect(text).toContain('ev-9')
    expect(text).toContain('注册证据未齐')
  })
})
