/**
 * R4 M6-A（PM-17–18）：工单总览/详情 IPC 契约与只读视图组合测试。
 * 验证：按项目列工单、详情归属校验与跨项目隔离、缺证据不达成、证据来源/版本/覆盖/验收摘要。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type {
  WorkOrderCriterion,
  WorkOrderProposalContent
} from '../../shared/work-order-contracts'
import type {
  WorkOrderDetailView,
  WorkOrderOverviewItem
} from '../../shared/work-order-view-contracts'
import { createUtilityRuntime } from '../index'
import {
  closeOrder,
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  linkTask,
  startOrderReview,
  submitWorkOrderProposal
} from '../db/work-orders'
import { revokeWorkOrderEvidence, submitWorkOrderEvidence } from '../db/work-order-acceptance'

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

let requestSeq = 0

function makeRuntime() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-r4-m6-workorder-ui-'))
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

function sampleContent(overrides: Partial<WorkOrderProposalContent> = {}): WorkOrderProposalContent {
  return {
    title: 'WO-001 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: null,
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-m6',
      capturedAt: '2026-12-16T00:00:00.000Z'
    },
    intent: {
      summary: '指定渠道注册增长',
      expectedOutcome: '至少 100 名去重注册用户'
    },
    constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零' }],
    criteria: sampleCriteria(),
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null,
    ...overrides
  }
}

function createActiveOrder(
  store: ReturnType<typeof makeRuntime>['store'],
  projectId: string,
  overrides: Partial<WorkOrderProposalContent> = {}
): string {
  const created = createWorkOrderProposal(store, { projectId, content: sampleContent(overrides) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'req-m6-' + requestSeq,
    actor: 'ceo-1'
  })
  return created.order.id
}

describe('R4 M6-A IPC：工单总览 / 详情', () => {
  it('按项目列出工单，严格校验 projectId/orderId，跨项目详情报不存在', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const projectA = store.createProject({ name: 'M6-A 主项目', category: 'SaaS' })
    const projectB = store.createProject({ name: 'M6-A 另一个项目', category: 'SaaS' })
    const projectEmpty = store.createProject({ name: 'M6-A 空项目', category: 'SaaS' })

    const activeId = createActiveOrder(store, projectA.id)
    const pendingCreated = createWorkOrderProposal(store, {
      projectId: projectA.id,
      content: sampleContent({ title: '待确认的工单提案' })
    })
    const pendingSubmitted = submitWorkOrderProposal(store, {
      proposalId: pendingCreated.proposal.id,
      expectedRevision: pendingCreated.order.revision
    })

    const otherId = createActiveOrder(store, projectB.id, { title: '另一个项目的秘密工单' })

    const task = store.createTask({
      projectId: projectA.id,
      title: '注册数据导出',
      assignee: 'analyst-1',
      agentRole: 'growth_analyst'
    })
    linkTask(store, {
      taskId: task.id,
      orderId: activeId,
      purpose: 'direct',
      criterionIds: ['regs'],
      reviewAt: '2099-01-01T00:00:00.000Z',
      purposeNote: '提供注册后台的去重数据'
    })

    const listRes = await runtime.handleRequest({
      id: 'm6-list-a',
      method: IPC_CHANNELS.WORK_ORDERS_LIST,
      params: { projectId: projectA.id }
    })
    expect(listRes.ok).toBe(true)
    const list = listRes.result as WorkOrderOverviewItem[]
    expect(list).toHaveLength(2)
    expect(list.every((item) => item.projectId === projectA.id)).toBe(true)
    expect(list.some((item) => item.orderId === otherId)).toBe(false)
    expect(JSON.stringify(list)).not.toContain('另一个项目的秘密工单')

    const activeItem = list.find((item) => item.orderId === activeId)
    expect(activeItem).toMatchObject({
      state: 'active',
      outcome: 'unverifiable',
      baselineVersion: 1,
      revision: getWorkOrder(store, activeId)?.revision,
      criteriaTotal: 3,
      criteriaRequired: 2,
      requiredPassedCount: 0,
      requiredFailedCount: 0,
      requiredPendingCount: 0,
      requiredUnknownCount: 2,
      requiredEvidenceCoverage: 0,
      gapCriterionIds: ['launched'],
      hasPendingProposal: false,
      needsReview: false,
      openDisputeCount: 0,
      acceptanceVerdict: null,
      nextReviewAt: '2099-01-01T00:00:00.000Z',
      deadline: null
    })
    expect(activeItem?.issueCodes).toContain('EVIDENCE_MISSING')
    expect(activeItem?.issueCodes).toContain('CHECKS_INCOMPLETE')

    const pendingItem = list.find((item) => item.orderId === pendingCreated.order.id)
    expect(pendingItem).toMatchObject({
      state: 'pending_confirmation',
      outcome: null,
      baselineVersion: 0,
      criteriaRequired: 0,
      hasPendingProposal: true,
      pendingProposalTargetVersion: 1,
      requiredUnknownCount: 0,
      gapCriterionIds: []
    })
    expect(pendingCreated.order.id).toBe(pendingSubmitted.order.id)

    const listB = await runtime.handleRequest({
      id: 'm6-list-b',
      method: IPC_CHANNELS.WORK_ORDERS_LIST,
      params: { projectId: projectB.id }
    })
    expect(listB.ok).toBe(true)
    expect((listB.result as WorkOrderOverviewItem[]).map((item) => item.orderId)).toEqual([otherId])

    const emptyList = await runtime.handleRequest({
      id: 'm6-list-empty',
      method: IPC_CHANNELS.WORK_ORDERS_LIST,
      params: { projectId: projectEmpty.id }
    })
    expect(emptyList.ok).toBe(true)
    expect(emptyList.result).toEqual([])

    // 参数与项目校验：缺 projectId、空串、数字、不存在项目都拒绝。
    const invalidList = [
      { id: 'm6-list-missing', params: {} },
      { id: 'm6-list-blank', params: { projectId: '   ' } },
      { id: 'm6-list-number', params: { projectId: 42 } },
      { id: 'm6-list-array', params: [] },
      { id: 'm6-list-null', params: null }
    ]
    for (const request of invalidList) {
      const response = await runtime.handleRequest({
        ...request,
        method: IPC_CHANNELS.WORK_ORDERS_LIST
      })
      expect(response.ok).toBe(false)
      expect(response.error).toContain('projectId 必须是非空字符串')
    }
    const unknownProject = await runtime.handleRequest({
      id: 'm6-list-unknown',
      method: IPC_CHANNELS.WORK_ORDERS_LIST,
      params: { projectId: 'no-such-project' }
    })
    expect(unknownProject.ok).toBe(false)
    expect(unknownProject.error).toContain('项目不存在')

    // 详情：同项目返回共享视图事实。
    const detailRes = await runtime.handleRequest({
      id: 'm6-detail-a',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: projectA.id, orderId: activeId }
    })
    expect(detailRes.ok).toBe(true)
    const detail = detailRes.result as WorkOrderDetailView
    expect(detail.projectId).toBe(projectA.id)
    expect(detail.orderId).toBe(activeId)
    expect(detail.summary.state).toBe('active')
    expect(detail.summary.revision).toBe(getWorkOrder(store, activeId)?.revision)
    expect(detail.summary.baselineVersion).toBe(1)
    expect(detail.summary.baseline?.originalRef.quote).toContain('100 名可归因的新注册用户')
    expect(detail.summary.baseline?.intent.expectedOutcome).toBe('至少 100 名去重注册用户')
    expect(detail.summary.baseline?.constraints[0]).toMatchObject({ kind: 'budget', statement: '广告支出为零' })
    expect(detail.summary.criteria.map((criterion) => criterion.id)).toEqual(['regs', 'launched', 'extra'])

    // 任务链接带同项目任务信息。
    expect(detail.tasks).toHaveLength(1)
    expect(detail.tasks[0].task).toMatchObject({
      id: task.id,
      title: '注册数据导出',
      status: 'todo',
      assignee: 'analyst-1'
    })
    expect(detail.tasks[0].link).toMatchObject({
      taskId: task.id,
      purpose: 'direct',
      criterionIds: ['regs'],
      reviewAt: '2099-01-01T00:00:00.000Z'
    })

    // 缺证据是 unknown（不是 0、不是 passed）；有活跃任务只到 covered，不是 verified。
    const results = detail.summary.progress?.results ?? []
    expect(results.find((result) => result.criterionId === 'regs')).toMatchObject({
      required: true,
      status: 'unknown',
      evidenceId: null,
      actualValue: null,
      score: null
    })
    expect(results.find((result) => result.criterionId === 'launched')?.status).toBe('unknown')
    expect(detail.summary.progress?.outcome).toBe('unverifiable')
    expect(detail.summary.progress?.requiredEvidenceCoverage).toBe(0)
    const regsCoverage = detail.coverage?.criteria.find((entry) => entry.criterionId === 'regs')
    expect(regsCoverage?.status).toBe('covered')
    expect(regsCoverage?.verifiedEvidenceIds).toEqual([])
    expect(detail.coverage?.criteria.find((entry) => entry.criterionId === 'launched')?.status).toBe('uncovered')
    expect(detail.coverage?.gapCriterionIds).toEqual(['launched'])
    expect(detail.coverage?.summary.verified).toBe(0)

    expect(detail.evidence).toEqual([])
    expect(detail.evidenceSummary).toEqual({
      total: 0,
      active: 0,
      revoked: 0,
      superseded: 0,
      criteriaWithActiveEvidence: 0,
      latestObservedAt: null
    })
    expect(detail.summary.acceptance?.acceptance).toBeNull()
    expect(detail.summary.acceptance?.needsReview).toBe(false)
    expect(detail.openDisputes).toEqual([])

    // 跨项目详情：与不存在同一句错误，不返回他项目标题 / 内容。
    const crossProject = await runtime.handleRequest({
      id: 'm6-detail-cross',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: projectB.id, orderId: activeId }
    })
    expect(crossProject.ok).toBe(false)
    expect(crossProject.error).toContain('工单不存在或不属于该项目')
    expect(crossProject.error).not.toContain('指定渠道注册增长')
    expect(JSON.stringify(crossProject)).not.toContain('注册数据导出')

    const missingOrder = await runtime.handleRequest({
      id: 'm6-detail-missing',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: projectA.id, orderId: 'wo-does-not-exist' }
    })
    expect(missingOrder.ok).toBe(false)
    expect(missingOrder.error).toContain('工单不存在或不属于该项目')

    const unknownDetailProject = await runtime.handleRequest({
      id: 'm6-detail-unknown-project',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: 'no-such-project', orderId: activeId }
    })
    expect(unknownDetailProject.ok).toBe(false)
    expect(unknownDetailProject.error).toContain('项目不存在')

    // 参数守卫：缺/空/非字符串 orderId 或 projectId 被拒绝。
    const invalidDetails = [
      [{ projectId: projectA.id }, 'orderId 必须是非空字符串'],
      [{ projectId: projectA.id, orderId: '  ' }, 'orderId 必须是非空字符串'],
      [{ projectId: projectA.id, orderId: 7 }, 'orderId 必须是非空字符串'],
      [{ orderId: activeId }, 'projectId 必须是非空字符串'],
      ['not-an-object', 'projectId 必须是非空字符串']
    ] as const
    for (const [params, expected] of invalidDetails) {
      const response = await runtime.handleRequest({
        id: 'm6-detail-invalid',
        method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
        params
      })
      expect(response.ok).toBe(false)
      expect(response.error).toContain(expected)
    }
  })

  it('缺证据不能达成；提交证据后覆盖转 verified；签收快照与撤销后的待复核在详情可见', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6-A 验收视图项目', category: 'SaaS' })
    const orderId = createActiveOrder(store, project.id)

    const before = await runtime.handleRequest({
      id: 'm6-feature-before',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: project.id, orderId }
    })
    expect(before.ok).toBe(true)
    const beforeDetail = before.result as WorkOrderDetailView
    expect(beforeDetail.summary.progress?.outcome).toBe('unverifiable')
    expect(beforeDetail.summary.progress?.results.every((result) => result.status !== 'passed')).toBe(true)
    expect(beforeDetail.evidenceSummary.active).toBe(0)

    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'regs',
      sourceEventKey: 'regs-m6-1',
      submittedBy: 'growth_analyst',
      observedAt: '2026-12-17T01:00:00.000Z',
      actualValue: 100,
      query: { source: 'registration_backend', dedupe: 'account_id' }
    })
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'launched',
      sourceEventKey: 'launched-m6-1',
      submittedBy: 'ops',
      observedAt: '2026-12-17T01:00:00.000Z',
      actualValue: true
    })

    const afterEvidenceRes = await runtime.handleRequest({
      id: 'm6-feature-after-evidence',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: project.id, orderId }
    })
    expect(afterEvidenceRes.ok).toBe(true)
    const afterEvidence = afterEvidenceRes.result as WorkOrderDetailView
    expect(afterEvidence.summary.progress?.outcome).toBe('achieved')
    expect(afterEvidence.summary.progress?.requiredPassedCount).toBe(2)
    expect(afterEvidence.summary.progress?.requiredEvidenceCoverage).toBe(1)
    expect(
      afterEvidence.summary.progress?.results
        .filter((result) => result.required)
        .every((result) => result.status === 'passed')
    ).toBe(true)
    expect(afterEvidence.summary.progress?.results.find((result) => result.criterionId === 'extra')?.status).toBe(
      'unknown'
    )
    expect(afterEvidence.summary.progress?.issues.map((issue) => issue.code)).toContain('CHECKS_INCOMPLETE')
    expect(afterEvidence.summary.acceptance?.acceptance).toBeNull()

    // 评估结果 passed 只来自当前基线 evaluation 的证据 → 覆盖引擎才 verified；缺口消失。
    expect(afterEvidence.coverage?.criteria.find((entry) => entry.criterionId === 'regs')?.status).toBe('verified')
    expect(afterEvidence.coverage?.criteria.find((entry) => entry.criterionId === 'launched')?.status).toBe('verified')
    expect(afterEvidence.coverage?.gapCriterionIds).toEqual([])
    expect(afterEvidence.evidenceSummary).toMatchObject({
      total: 2,
      active: 2,
      revoked: 0,
      superseded: 0,
      criteriaWithActiveEvidence: 2
    })
    expect(afterEvidence.evidence.find((entry) => entry.criterionId === 'regs')?.source).toBe('注册后台')
    expect(afterEvidence.evidence.find((entry) => entry.criterionId === 'launched')?.source).toBe('平台后台')
    expect(afterEvidence.evidence.every((entry) => entry.version === 1)).toBe(true)
    expect(afterEvidence.evidence.find((entry) => entry.criterionId === 'regs')?.query).toEqual({
      source: 'registration_backend',
      dedupe: 'account_id'
    })
    expect(afterEvidence.summary.progress?.results.find((result) => result.criterionId === 'regs')).toMatchObject({
      status: 'passed',
      actualValue: 100,
      unit: '人',
      evidenceVersion: 1
    })

    // 走真实签收入口：in_review → closeOrder（achieved）→ 详情显示快照。
    const beforeReview = getWorkOrder(store, orderId)!
    startOrderReview(store, {
      orderId,
      expectedRevision: beforeReview.revision,
      actor: 'manager-1'
    })
    const inReview = getWorkOrder(store, orderId)!
    closeOrder(store, {
      orderId,
      expectedRevision: inReview.revision,
      actor: 'ceo-1',
      signedBy: 'ceo-1',
      checks: { permissionsVerified: true, costsVerified: true }
    })

    const closedRes = await runtime.handleRequest({
      id: 'm6-feature-closed',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: project.id, orderId }
    })
    expect(closedRes.ok).toBe(true)
    const closedDetail = closedRes.result as WorkOrderDetailView
    expect(closedDetail.summary.state).toBe('closed')
    expect(closedDetail.summary.acceptance?.acceptance?.verdict).toBe('achieved')
    expect(closedDetail.summary.acceptance?.acceptance?.baselineVersion).toBe(1)
    expect(closedDetail.summary.acceptance?.acceptance?.signedBy).toBe('ceo-1')
    expect(closedDetail.summary.acceptance?.needsReview).toBe(false)

    const closedList = await runtime.handleRequest({
      id: 'm6-feature-list-closed',
      method: IPC_CHANNELS.WORK_ORDERS_LIST,
      params: { projectId: project.id }
    })
    expect(closedList.ok).toBe(true)
    expect((closedList.result as WorkOrderOverviewItem[])[0]).toMatchObject({
      orderId,
      state: 'closed',
      outcome: 'achieved',
      acceptanceVerdict: 'achieved',
      acceptanceBaselineVersion: 1,
      needsReview: false,
      requiredPassedCount: 2,
      gapCriterionIds: []
    })

    // 撤销签收引用的证据：旧快照保留但 needsReview，当前结果回到待核验，覆盖出现缺口。
    const regsEvidence = closedDetail.evidence.find((entry) => entry.criterionId === 'regs')!
    revokeWorkOrderEvidence(store, {
      evidenceId: regsEvidence.id,
      actor: 'ceo-1',
      reason: '核对后发现注册数重复计数'
    })
    const revokedRes = await runtime.handleRequest({
      id: 'm6-feature-revoked',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: project.id, orderId }
    })
    expect(revokedRes.ok).toBe(true)
    const revokedDetail = revokedRes.result as WorkOrderDetailView
    expect(revokedDetail.summary.acceptance?.acceptance?.verdict).toBe('achieved')
    expect(revokedDetail.summary.acceptance?.needsReview).toBe(true)
    expect(revokedDetail.summary.acceptance?.acceptance?.reviewCodes).toContain('evidence_revoked')
    expect(revokedDetail.summary.progress?.outcome).toBe('pending_verification')
    expect(revokedDetail.summary.progress?.results.find((result) => result.criterionId === 'regs')?.status).toBe(
      'unknown'
    )
    expect(revokedDetail.coverage?.gapCriterionIds).toContain('regs')
    expect(revokedDetail.evidence.find((entry) => entry.criterionId === 'regs')?.status).toBe('revoked')
    expect(revokedDetail.evidenceSummary.revoked).toBe(1)
    expect(revokedDetail.evidenceSummary.active).toBe(1)
  })
})
