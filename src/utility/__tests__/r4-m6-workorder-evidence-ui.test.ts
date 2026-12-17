/**
 * R4 M6-D：工单验收证据录入 / 逐条件验收读取的 utility IPC 契约测试。
 * 覆盖：验收视图逐条件结果 + 缺失说明、提交后重新评估、幂等 / 冲突 / 版本、
 * scope mismatch、缺数不可签收 accomplished、四种证据类型、产物跨项目拒绝、
 * 撤销 / 新证据版本 / 基线改版后的待复核。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type {
  WorkOrderAcceptanceView,
  WorkOrderSubmitEvidenceResult
} from '../../shared/work-order-evidence-contracts'
import type { WorkOrderCloseResult } from '../../shared/work-order-action-contracts'
import { createUtilityRuntime } from '../index'
import {
  confirmOrder,
  createBaselineRevisionProposal,
  createWorkOrderProposal,
  getWorkOrder,
  submitWorkOrderProposal
} from '../db/work-orders'
import {
  listWorkOrderAcceptances,
  listWorkOrderEvidence,
  revokeWorkOrderEvidence
} from '../db/work-order-acceptance'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    try {
      cleanup?.()
    } catch {
      // best effort cleanup
    }
  }
})

let setupSeq = 0

function makeRuntime() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-r4-m6-workorder-evidence-'))
  const runtime = createUtilityRuntime({
    dataDir: dir,
    dbPath: join(dir, 'ade.sqlite'),
    skillsDir: join(dir, 'no-skills')
  })
  cleanups.push(() => {
    runtime.store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  })
  return runtime
}

function sampleCriteria(): WorkOrderCriterion[] {
  return [
    {
      id: 'regs',
      statement: '14 天内获得 100 名可归因的新注册用户',
      required: true,
      method: '注册后台按账号去重导出',
      scope: '指定渠道 14 天，按注册账号去重',
      source: '注册后台',
      target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
      window: null,
      verifier: 'growth_analyst'
    },
    {
      id: 'launched',
      statement: '活动已上线并核对',
      required: true,
      method: '平台后台核对',
      scope: '本轮活动',
      source: '平台后台',
      target: { kind: 'boolean', expected: true },
      window: null,
      verifier: 'ops'
    },
    {
      id: 'extra',
      statement: '可选附送到货通知',
      required: false,
      method: '人工确认',
      scope: '本轮活动',
      source: '人工签收',
      target: { kind: 'manual', description: '附送完成' },
      window: null,
      verifier: 'ops'
    }
  ]
}

function allKindCriteria(): WorkOrderCriterion[] {
  return [
    ...sampleCriteria().slice(0, 2),
    {
      id: 'report',
      statement: '交付并核验一份报告',
      required: true,
      method: '宿主读取文件哈希与核验状态',
      scope: '本轮交付物',
      source: '宿主文件核验',
      target: { kind: 'artifact', deliverable: '核验报告' },
      window: null,
      verifier: 'host'
    },
    {
      id: 'manual_ok',
      statement: '约定核验人人工签收',
      required: true,
      method: '人工核对后签收',
      scope: '本轮人工核验',
      source: '人工签收',
      target: { kind: 'manual', description: '签收人确认通过' },
      window: null,
      verifier: 'head_of_growth'
    }
  ]
}

function sampleContent(overrides: Partial<WorkOrderProposalContent> = {}): WorkOrderProposalContent {
  return {
    title: 'WO-M6D 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: null,
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-m6d',
      capturedAt: '2026-12-16T00:00:00.000Z'
    },
    intent: { summary: '指定渠道注册增长', expectedOutcome: '至少 100 名去重注册用户' },
    constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零' }],
    criteria: sampleCriteria(),
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null,
    ...overrides
  }
}

function makePendingOrder(
  store: ReturnType<typeof makeRuntime>['store'],
  projectId: string,
  criteria: WorkOrderCriterion[] = sampleCriteria()
) {
  const created = createWorkOrderProposal(store, {
    projectId,
    content: sampleContent({ criteria })
  })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  return { orderId: created.order.id, proposalId: created.proposal.id, revision: submitted.order.revision }
}

function makeActiveOrder(
  store: ReturnType<typeof makeRuntime>['store'],
  projectId: string,
  criteria: WorkOrderCriterion[] = sampleCriteria()
): string {
  const pending = makePendingOrder(store, projectId, criteria)
  setupSeq += 1
  confirmOrder(store, {
    proposalId: pending.proposalId,
    expectedRevision: pending.revision,
    requestId: 'm6d-setup-' + setupSeq,
    actor: 'ceo-1'
  })
  return pending.orderId
}

function submitParams(
  projectId: string,
  orderId: string,
  revision: number,
  criterionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    projectId,
    orderId,
    baselineVersion: 1,
    expectedRevision: revision,
    criterionId,
    sourceEventKey: 'evt-' + criterionId + '-1',
    observedAt: '2026-12-17T01:00:00.000Z',
    submittedBy: 'growth_analyst',
    actualValue: 100,
    ...extra
  }
}

async function submitViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  params: Record<string, unknown>
) {
  return runtime.handleRequest({
    id: 'm6d-submit',
    method: IPC_CHANNELS.WORK_ORDERS_SUBMIT_EVIDENCE,
    params
  })
}

async function acceptanceViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  projectId: string,
  orderId: string
) {
  return runtime.handleRequest({
    id: 'm6d-acceptance',
    method: IPC_CHANNELS.WORK_ORDERS_ACCEPTANCE,
    params: { projectId, orderId }
  })
}

async function closeViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  projectId: string,
  orderId: string,
  expectedRevision: number,
  extra: Record<string, unknown>
) {
  return runtime.handleRequest({
    id: 'm6d-close',
    method: IPC_CHANNELS.WORK_ORDERS_CLOSE,
    params: { projectId, orderId, expectedRevision, verdict: 'achieved', ...extra }
  })
}

describe('R4 M6-D IPC：逐条件验收读取', () => {
  it('无基线返回 null；确认基线后逐条件结果 / 证据列表 / 缺失说明可见，跨项目不泄漏', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 验收读取项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6D 另一个项目', category: 'SaaS' })
    const pending = makePendingOrder(store, project.id)

    const before = await acceptanceViaIpc(runtime, project.id, pending.orderId)
    expect(before.ok).toBe(true)
    const beforeView = before.result as WorkOrderAcceptanceView
    expect(beforeView.evaluation).toBeNull()
    expect(beforeView.criteria).toEqual([])
    expect(beforeView.evidence).toEqual([])

    setupSeq += 1
    confirmOrder(store, {
      proposalId: pending.proposalId,
      expectedRevision: pending.revision,
      requestId: 'm6d-visible-confirm-' + setupSeq,
      actor: 'ceo-1'
    })
    const after = await acceptanceViaIpc(runtime, project.id, pending.orderId)
    expect(after.ok).toBe(true)
    const view = after.result as WorkOrderAcceptanceView
    expect(view.baselineVersion).toBe(1)
    expect(view.evaluation?.outcome).toBe('unverifiable')
    expect(view.criteria.map((entry) => entry.criterionId)).toEqual(['regs', 'launched', 'extra'])
    expect(view.criteria.map((entry) => entry.required)).toEqual([true, true, false])
    expect(view.criteria.every((entry) => entry.result?.status === 'unknown')).toBe(true)
    expect(view.criteria.every((entry) => entry.activeEvidence === null)).toBe(true)
    expect(view.criteria.find((entry) => entry.criterionId === 'regs')?.result?.actualValue).toBeNull()
    expect(view.criteria.find((entry) => entry.criterionId === 'regs')?.result?.code).toBe('EVIDENCE_MISSING')
    expect(view.evidenceSummary.total).toBe(0)
    expect(view.acceptance?.acceptance).toBeNull()
    expect(view.acceptance?.needsReview).toBe(false)

    const cross = await acceptanceViaIpc(runtime, other.id, pending.orderId)
    expect(cross.ok).toBe(false)
    expect(cross.error).toContain('工单不存在或不属于该项目')
    const unknownProject = await acceptanceViaIpc(runtime, 'missing-project', pending.orderId)
    expect(unknownProject.ok).toBe(false)
    expect(unknownProject.error).toContain('项目不存在')
    const blank = await runtime.handleRequest({
      id: 'm6d-acceptance-blank',
      method: IPC_CHANNELS.WORK_ORDERS_ACCEPTANCE,
      params: { projectId: '   ', orderId: pending.orderId }
    })
    expect(blank.ok).toBe(false)
    expect(blank.error).toContain('projectId 必须是非空字符串')
  })
})

describe('R4 M6-D IPC：证据提交、版本与重新评估', () => {
  it('提交成功后同事务回读逐条件通过结果；同事件幂等；改内容冲突；新事件新版本替代旧版并重新判定失败', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 提交项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const before = getWorkOrder(store, orderId)!

    const first = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, before.revision, 'regs')
    )
    expect(first.ok).toBe(true)
    const result = first.result as WorkOrderSubmitEvidenceResult
    expect(result.inserted).toBe(true)
    expect(result.supersededEvidenceId).toBeNull()
    expect(result.evidence).toMatchObject({
      criterionId: 'regs',
      version: 1,
      status: 'active',
      actualValue: 100,
      unit: '人',
      scope: '指定渠道 14 天，按注册账号去重',
      source: '注册后台'
    })
    expect(result.evidence.evidenceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(result.detail.summary.revision).toBe(before.revision)
    expect(result.detail.evidence).toHaveLength(1)
    const passed = result.detail.summary.progress?.results.find((entry) => entry.criterionId === 'regs')
    expect(passed).toMatchObject({
      status: 'passed',
      actualValue: 100,
      evidenceId: result.evidence.id,
      evidenceVersion: 1,
      code: 'TARGET_MET'
    })
    expect(result.detail.summary.progress?.requiredPassedCount).toBe(1)
    expect(result.detail.summary.progress?.outcome).toBe('pending_verification')

    const viewResponse = await acceptanceViaIpc(runtime, project.id, orderId)
    const view = viewResponse.result as WorkOrderAcceptanceView
    expect(view.criteria.find((entry) => entry.criterionId === 'regs')?.activeEvidence?.id).toBe(
      result.evidence.id
    )
    expect(view.evidence).toHaveLength(1)

    const replay = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, before.revision, 'regs')
    )
    expect(replay.ok).toBe(true)
    const replayResult = replay.result as WorkOrderSubmitEvidenceResult
    expect(replayResult.inserted).toBe(false)
    expect(replayResult.evidence.id).toBe(result.evidence.id)
    expect(listWorkOrderEvidence(store, orderId)).toHaveLength(1)

    const conflict = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, before.revision, 'regs', { actualValue: 99 })
    )
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('WORK_ORDER_EVIDENCE_CONFLICT')
    expect(listWorkOrderEvidence(store, orderId)).toHaveLength(1)

    const second = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, before.revision, 'regs', {
        sourceEventKey: 'evt-regs-2',
        actualValue: 56
      })
    )
    expect(second.ok).toBe(true)
    const secondResult = second.result as WorkOrderSubmitEvidenceResult
    expect(secondResult.inserted).toBe(true)
    expect(secondResult.evidence.version).toBe(2)
    expect(secondResult.supersededEvidenceId).toBe(result.evidence.id)
    expect(secondResult.detail.evidence.find((entry) => entry.id === result.evidence.id)?.status).toBe(
      'superseded'
    )
    expect(
      secondResult.detail.summary.progress?.results.find((entry) => entry.criterionId === 'regs')
    ).toMatchObject({ status: 'failed', actualValue: 56, code: 'TARGET_NOT_MET', score: 0 })
    expect(secondResult.detail.summary.progress?.outcome).toBe('pending_verification')
  })

  it('scope mismatch 写入后仍 unknown 且不能签收；补齐证据 + checks 后 achieved；版本变化 / 撤销后待复核', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 缺数与复核项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    let revision = getWorkOrder(store, orderId)!.revision
    const review = await runtime.handleRequest({
      id: 'm6d-start-review',
      method: IPC_CHANNELS.WORK_ORDERS_TRANSITION,
      params: {
        projectId: project.id,
        orderId,
        expectedRevision: revision,
        action: 'start_review',
        actor: 'ceo'
      }
    })
    expect(review.ok).toBe(true)
    revision = getWorkOrder(store, orderId)!.revision

    const missing = await closeViaIpc(runtime, project.id, orderId, revision, {
      checks: { permissionsVerified: true, costsVerified: true }
    })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('EVIDENCE_MISSING')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const mismatched = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'regs', {
        sourceEventKey: 'evt-regs-bad-scope',
        scope: '非指定渠道'
      })
    )
    expect(mismatched.ok).toBe(true)
    const mismatchResult = mismatched.result as WorkOrderSubmitEvidenceResult
    expect(
      mismatchResult.detail.summary.progress?.results.find((entry) => entry.criterionId === 'regs')
    ).toMatchObject({ status: 'unknown', code: 'SCOPE_MISMATCH', actualValue: 100 })
    expect(mismatchResult.detail.summary.progress?.outcome).toBe('unverifiable')
    expect(mismatchResult.detail.summary.progress?.canSignAchieved).toBe(false)

    const closeMismatch = await closeViaIpc(runtime, project.id, orderId, revision, {
      checks: { permissionsVerified: true, costsVerified: true }
    })
    expect(closeMismatch.ok).toBe(false)
    expect(closeMismatch.error).toContain('SCOPE_MISMATCH')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const fixed = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'regs', {
        sourceEventKey: 'evt-regs-2',
        actualValue: 100
      })
    )
    expect(fixed.ok).toBe(true)
    const fixedResult = fixed.result as WorkOrderSubmitEvidenceResult
    expect(fixedResult.evidence.version).toBe(2)
    expect(fixedResult.supersededEvidenceId).toBe(mismatchResult.evidence.id)
    expect(
      fixedResult.detail.summary.progress?.results.find((entry) => entry.criterionId === 'regs')?.status
    ).toBe('passed')

    const launched = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'launched', {
        sourceEventKey: 'evt-launched-1',
        submittedBy: 'ops',
        actualValue: true
      })
    )
    expect(launched.ok).toBe(true)
    const beforeClose = (launched.result as WorkOrderSubmitEvidenceResult).detail
    expect(beforeClose.summary.progress?.outcome).toBe('achieved')
    expect(beforeClose.summary.progress?.canSignAchieved).toBe(false)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const closed = await closeViaIpc(runtime, project.id, orderId, revision, {
      checks: { permissionsVerified: true, costsVerified: true, note: '已核对' }
    })
    expect(closed.ok).toBe(true)
    const closeResult = closed.result as WorkOrderCloseResult
    expect(closeResult.receipt.acceptance.verdict).toBe('achieved')
    const snapshotHash = closeResult.receipt.acceptance.snapshotHash
    revision = closeResult.order.revision

    // 签收后提交同一条件的新证据版本：旧快照保留，待复核 evidence_version_changed
    const newer = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'regs', {
        sourceEventKey: 'evt-regs-3',
        actualValue: 101
      })
    )
    expect(newer.ok).toBe(true)
    const newerResult = newer.result as WorkOrderSubmitEvidenceResult
    expect(newerResult.evidence.version).toBe(3)
    expect(newerResult.detail.summary.acceptance?.needsReview).toBe(true)
    expect(
      newerResult.detail.summary.acceptance?.openReviews.map((entry) => entry.code)
    ).toContain('evidence_version_changed')
    expect(newerResult.detail.summary.acceptance?.acceptance?.snapshotHash).toBe(snapshotHash)
    expect(newerResult.detail.summary.acceptance?.acceptance?.verdict).toBe('achieved')

    // 撤销仍被快照引用的 launched 证据：证据覆盖回到 unknown / EVIDENCE_REVOKED，待复核 evidence_revoked
    const launchedEvidence = newerResult.detail.evidence.find(
      (entry) => entry.criterionId === 'launched' && entry.status === 'active'
    )!
    revokeWorkOrderEvidence(store, {
      evidenceId: launchedEvidence.id,
      actor: 'ceo',
      reason: '数据源更正'
    })
    const afterRevoke = await acceptanceViaIpc(runtime, project.id, orderId)
    const revokedView = afterRevoke.result as WorkOrderAcceptanceView
    expect(revokedView.acceptance?.needsReview).toBe(true)
    expect(revokedView.acceptance?.openReviews.map((entry) => entry.code)).toContain('evidence_revoked')
    expect(revokedView.acceptance?.acceptance?.snapshotHash).toBe(snapshotHash)
    expect(revokedView.acceptance?.acceptance?.verdict).toBe('achieved')
    expect(revokedView.criteria.find((entry) => entry.criterionId === 'launched')?.result?.code).toBe(
      'EVIDENCE_REVOKED'
    )
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(1)
  })
})

describe('R4 M6-D IPC：版本 / 归属 / 非法输入', () => {
  it('修订冲突、基线版本冲突、跨项目、未知条件与非法参数都不写证据；无基线拒绝提交', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 拒绝项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6D 其他项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const order = getWorkOrder(store, orderId)!
    const base = submitParams(project.id, orderId, order.revision, 'regs')

    const staleRevision = await submitViaIpc(runtime, { ...base, expectedRevision: order.revision - 1 })
    expect(staleRevision.ok).toBe(false)
    expect(staleRevision.error).toContain('VERSION_CONFLICT')

    const staleBaseline = await submitViaIpc(runtime, { ...base, baselineVersion: 0 })
    expect(staleBaseline.ok).toBe(false)
    expect(staleBaseline.error).toContain('WORK_ORDER_BASELINE_VERSION_CONFLICT')

    const crossProject = await submitViaIpc(runtime, { ...base, projectId: other.id })
    expect(crossProject.ok).toBe(false)
    expect(crossProject.error).toContain('工单不存在或不属于该项目')

    const wrongCriterion = await submitViaIpc(runtime, { ...base, criterionId: 'no-such-criterion' })
    expect(wrongCriterion.ok).toBe(false)
    expect(wrongCriterion.error).toContain('WORK_ORDER_CRITERION_NOT_FOUND')

    const invalidRequests: Array<[unknown, string]> = [
      [null, '必须是对象'],
      [{ ...base, baselineVersion: '1' }, 'baselineVersion 必须是非负整数'],
      [{ ...base, expectedRevision: -1 }, 'expectedRevision 必须是非负整数'],
      [{ ...base, criterionId: '   ' }, 'criterionId 必须是非空字符串'],
      [{ ...base, submittedBy: ' ', }, 'submittedBy 必须是非空字符串'],
      [{ ...base, observedAt: 'not-a-date' }, 'observedAt 必须是可解析的 ISO 时间'],
      [{ ...base, sourceEventKey: ' ' }, 'sourceEventKey 必须是非空字符串'],
      [{ ...base, version: 0 }, 'version 必须是正整数'],
      [{ ...base, window: { start: base.observedAt, end: base.observedAt, timezone: 'UTC' } }, 'window.start 必须早于 window.end'],
      [{ ...base, window: { start: base.observedAt, end: '2026-12-18T00:00:00.000Z' } }, 'window.timezone 必须是非空字符串'],
      [{ ...base, actualValue: undefined }, 'WORK_ORDER_EVIDENCE_INVALID'],
      [{ ...base, criterionId: 'launched', actualValue: 5 }, 'WORK_ORDER_EVIDENCE_INVALID']
    ]
    for (const [params, expected] of invalidRequests) {
      const response = await submitViaIpc(runtime, params as Record<string, unknown>)
      expect(response.ok).toBe(false)
      expect(response.error).toContain(expected)
    }
    expect(listWorkOrderEvidence(store, orderId)).toHaveLength(0)

    const pending = makePendingOrder(store, project.id)
    const noBaseline = await submitViaIpc(
      runtime,
      submitParams(project.id, pending.orderId, pending.revision, 'regs', { baselineVersion: 0 })
    )
    expect(noBaseline.ok).toBe(false)
    expect(noBaseline.error).toContain('WORK_ORDER_NO_BASELINE')
    expect(listWorkOrderEvidence(store, pending.orderId)).toHaveLength(0)
  })

  it('基线改版后旧基线读数的提交被拒；新基线验收视图不沿用旧基线证据', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 基线改版项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const first = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, getWorkOrder(store, orderId)!.revision, 'regs')
    )
    expect(first.ok).toBe(true)
    const current = getWorkOrder(store, orderId)!
    const revised = createBaselineRevisionProposal(store, {
      orderId,
      expectedRevision: current.revision,
      content: sampleContent({ title: 'WO-M6D 指定渠道注册增长 v2' })
    })
    confirmOrder(store, {
      proposalId: revised.proposal.id,
      expectedRevision: revised.order.revision,
      requestId: 'm6d-baseline-v2-' + (++setupSeq),
      actor: 'ceo-1'
    })
    const afterV2 = getWorkOrder(store, orderId)!
    expect(afterV2.baselineVersion).toBe(2)

    const stale = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, afterV2.revision, 'regs', { baselineVersion: 1 })
    )
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('WORK_ORDER_BASELINE_VERSION_CONFLICT')

    const viewResponse = await acceptanceViaIpc(runtime, project.id, orderId)
    const view = viewResponse.result as WorkOrderAcceptanceView
    expect(view.baselineVersion).toBe(2)
    expect(view.evidence).toEqual([])
    expect(view.criteria.every((entry) => entry.result?.status === 'unknown')).toBe(true)
    expect(view.criteria.every((entry) => entry.activeEvidence === null)).toBe(true)
  })
})

describe('R4 M6-D IPC：四类证据与产物引用', () => {
  it('artifact 引用同项目已核验产物才能 passed；跨项目 / 缺失 artifactId 被拒；boolean / manual 也经同一 IPC', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6D 四类证据项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6D 跨项目产物', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id, allKindCriteria())
    const revision = getWorkOrder(store, orderId)!.revision
    const asset = store.createAsset({
      projectId: project.id,
      kind: 'document',
      filePath: 'report.pdf',
      sha256: 'a'.repeat(64),
      verificationStatus: 'verified'
    })
    const otherAsset = store.createAsset({
      projectId: other.id,
      kind: 'document',
      filePath: 'other.pdf',
      sha256: 'b'.repeat(64),
      verificationStatus: 'verified'
    })

    const artifact = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'report', {
        sourceEventKey: 'evt-report-1',
        submittedBy: 'host',
        actualValue: undefined,
        artifactId: asset.id
      })
    )
    expect(artifact.ok).toBe(true)
    const artifactResult = artifact.result as WorkOrderSubmitEvidenceResult
    expect(artifactResult.evidence).toMatchObject({
      kind: 'artifact',
      artifactId: asset.id,
      actualValue: asset.id,
      evidenceHash: asset.sha256
    })
    expect(
      artifactResult.detail.summary.progress?.results.find((entry) => entry.criterionId === 'report')
    ).toMatchObject({ status: 'passed', code: 'TARGET_MET' })

    const crossArtifact = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'report', {
        sourceEventKey: 'evt-report-cross',
        submittedBy: 'host',
        actualValue: undefined,
        artifactId: otherAsset.id
      })
    )
    expect(crossArtifact.ok).toBe(false)
    expect(crossArtifact.error).toContain('CROSS_PROJECT_REFERENCE')

    const noArtifact = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'report', {
        sourceEventKey: 'evt-report-missing',
        submittedBy: 'host',
        actualValue: undefined
      })
    )
    expect(noArtifact.ok).toBe(false)
    expect(noArtifact.error).toContain('WORK_ORDER_EVIDENCE_INVALID')

    const boolFalse = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'launched', {
        sourceEventKey: 'evt-launched-false',
        submittedBy: 'ops',
        actualValue: false
      })
    )
    expect(boolFalse.ok).toBe(true)
    expect(
      (boolFalse.result as WorkOrderSubmitEvidenceResult).detail.summary.progress?.results.find(
        (entry) => entry.criterionId === 'launched'
      )
    ).toMatchObject({ status: 'failed', actualValue: false, code: 'TARGET_NOT_MET' })

    const manualWrongSigner = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'manual_ok', {
        sourceEventKey: 'evt-manual-1',
        submittedBy: 'user',
        actualValue: true
      })
    )
    expect(manualWrongSigner.ok).toBe(true)
    expect(
      (manualWrongSigner.result as WorkOrderSubmitEvidenceResult).detail.summary.progress?.results.find(
        (entry) => entry.criterionId === 'manual_ok'
      )?.code
    ).toBe('MANUAL_VERIFIER_MISMATCH')

    const manual = await submitViaIpc(
      runtime,
      submitParams(project.id, orderId, revision, 'manual_ok', {
        sourceEventKey: 'evt-manual-2',
        submittedBy: 'head_of_growth',
        actualValue: true
      })
    )
    expect(manual.ok).toBe(true)
    expect(
      (manual.result as WorkOrderSubmitEvidenceResult).detail.summary.progress?.results.find(
        (entry) => entry.criterionId === 'manual_ok'
      )?.status
    ).toBe('passed')
  })
})
