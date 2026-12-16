/**
 * R4 M6-B：工单 CEO 写操作 utility IPC 契约测试。
 * 覆盖：确认幂等 / 版本冲突 / 归属校验、缺证据拒绝签收、实际结果结案理由、
 * 退回补做与生命周期动作、签收 only through closeOrder 闸门。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type {
  WorkOrderCloseResult,
  WorkOrderConfirmResult,
  WorkOrderResolveBlockerResult,
  WorkOrderTransitionResult
} from '../../shared/work-order-action-contracts'
import type { WorkOrderDetailView } from '../../shared/work-order-view-contracts'
import { createUtilityRuntime } from '../index'
import {
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  listWorkOrderBaselines,
  createBaselineRevisionProposal,
  submitWorkOrderProposal
} from '../db/work-orders'
import {
  listWorkOrderAcceptances,
  submitWorkOrderEvidence
} from '../db/work-order-acceptance'
import { createWorkOrderBlocker, listWorkOrderBlockers } from '../db/work-order-blockers'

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
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-r4-m6-workorder-actions-'))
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
    title: 'WO-M6B 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: null,
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-m6b',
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

function makePendingOrder(store: ReturnType<typeof makeRuntime>['store'], projectId: string) {
  const created = createWorkOrderProposal(store, { projectId, content: sampleContent() })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  return {
    orderId: created.order.id,
    proposalId: created.proposal.id,
    revision: submitted.order.revision
  }
}

function makeActiveOrder(store: ReturnType<typeof makeRuntime>['store'], projectId: string) {
  const pending = makePendingOrder(store, projectId)
  requestSeq += 1
  confirmOrder(store, {
    proposalId: pending.proposalId,
    expectedRevision: pending.revision,
    requestId: 'setup-m6b-' + requestSeq,
    actor: 'ceo-1'
  })
  return pending.orderId
}

async function confirmViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  projectId: string,
  orderId: string,
  proposalId: string,
  expectedRevision: number,
  requestId: string
) {
  return runtime.handleRequest({
    id: 'm6b-confirm-' + requestId,
    method: IPC_CHANNELS.WORK_ORDERS_CONFIRM,
    params: { projectId, orderId, proposalId, expectedRevision, requestId, actor: 'ceo' }
  })
}

async function transitionViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  projectId: string,
  orderId: string,
  expectedRevision: number,
  action: string,
  reason?: string | null
) {
  return runtime.handleRequest({
    id: 'm6b-transition-' + action,
    method: IPC_CHANNELS.WORK_ORDERS_TRANSITION,
    params: { projectId, orderId, expectedRevision, action, reason, actor: 'ceo' }
  })
}

async function closeViaIpc(
  runtime: ReturnType<typeof makeRuntime>,
  projectId: string,
  orderId: string,
  expectedRevision: number,
  body: Record<string, unknown>
) {
  return runtime.handleRequest({
    id: 'm6b-close',
    method: IPC_CHANNELS.WORK_ORDERS_CLOSE,
    params: { projectId, orderId, expectedRevision, ...body }
  })
}

function submitPassedEvidence(store: ReturnType<typeof makeRuntime>['store'], orderId: string): void {
  submitWorkOrderEvidence(store, {
    orderId,
    criterionId: 'regs',
    sourceEventKey: 'regs-m6b-1',
    submittedBy: 'growth_analyst',
    observedAt: '2026-12-17T01:00:00.000Z',
    actualValue: 100
  })
  submitWorkOrderEvidence(store, {
    orderId,
    criterionId: 'launched',
    sourceEventKey: 'launched-m6b-1',
    submittedBy: 'ops',
    observedAt: '2026-12-17T01:00:00.000Z',
    actualValue: true
  })
}

describe('R4 M6-B IPC：确认提案（幂等 / 版本 / 归属）', () => {
  it('pending_confirmation 确认成功并返回新回执 + 最新详情；同 requestId 重放不重复写', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 确认项目', category: 'SaaS' })
    const pending = makePendingOrder(store, project.id)

    const first = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      pending.proposalId,
      pending.revision,
      'req-confirm-1'
    )
    expect(first.ok).toBe(true)
    const result = first.result as WorkOrderConfirmResult
    expect(result.receipt).toMatchObject({
      requestId: 'req-confirm-1',
      orderId: pending.orderId,
      proposalId: pending.proposalId,
      projectId: project.id,
      state: 'active',
      baselineVersion: 1,
      revision: pending.revision + 1,
      criterionIds: ['regs', 'launched', 'extra']
    })
    expect(result.order.state).toBe('active')
    expect(result.detail.summary.state).toBe('active')
    expect(result.detail.summary.revision).toBe(result.receipt.revision)
    expect(result.detail.summary.baselineVersion).toBe(1)
    expect(result.detail.summary.criteria).toHaveLength(3)
    expect(listWorkOrderBaselines(store, pending.orderId)).toHaveLength(1)

    const replay = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      pending.proposalId,
      pending.revision,
      'req-confirm-1'
    )
    expect(replay.ok).toBe(true)
    expect((replay.result as WorkOrderConfirmResult).receipt).toEqual(result.receipt)
    expect(getWorkOrder(store, pending.orderId)?.revision).toBe(result.receipt.revision)
    expect(listWorkOrderBaselines(store, pending.orderId)).toHaveLength(1)

    // 同 requestId 换参数 → REQUEST_CONFLICT（不会变成第二次确认）
    const conflict = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      pending.proposalId,
      pending.revision + 1,
      'req-confirm-1'
    )
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('REQUEST_CONFLICT')

    // 新 requestId 再确认已确认的提案 → 非 pending（界面归类为『提案已过期或已被处理』）
    const stale = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      pending.proposalId,
      result.receipt.revision,
      'req-confirm-2'
    )
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('WORK_ORDER_PROPOSAL_NOT_PENDING')
  })

  it('确认拒绝版本冲突 / 跨项目 / 错误归属与非法参数，且不写基线', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 确认拒绝项目', category: 'SaaS' })
    const otherProject = store.createProject({ name: 'M6B 另一个项目', category: 'SaaS' })
    const pending = makePendingOrder(store, project.id)

    const staleRev = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      pending.proposalId,
      pending.revision - 1,
      'req-confirm-stale'
    )
    expect(staleRev.ok).toBe(false)
    expect(staleRev.error).toContain('VERSION_CONFLICT')
    expect(getWorkOrder(store, pending.orderId)).toMatchObject({ state: 'pending_confirmation' })
    expect(getWorkOrder(store, pending.orderId)?.revision).toBe(pending.revision)
    expect(listWorkOrderBaselines(store, pending.orderId)).toHaveLength(0)

    const crossProject = await confirmViaIpc(
      runtime,
      otherProject.id,
      pending.orderId,
      pending.proposalId,
      pending.revision,
      'req-confirm-cross'
    )
    expect(crossProject.ok).toBe(false)
    expect(crossProject.error).toContain('工单不存在或不属于该项目')

    const wrongProposal = await confirmViaIpc(
      runtime,
      project.id,
      pending.orderId,
      'no-such-proposal',
      pending.revision,
      'req-confirm-wrong-proposal'
    )
    expect(wrongProposal.ok).toBe(false)
    expect(wrongProposal.error).toContain('提案不存在或不属于该工单')

    const wrongOrder = await confirmViaIpc(
      runtime,
      project.id,
      'no-such-order',
      pending.proposalId,
      pending.revision,
      'req-confirm-wrong-order'
    )
    expect(wrongOrder.ok).toBe(false)
    expect(wrongOrder.error).toContain('工单不存在或不属于该项目')

    const invalidRequests: Array<[unknown, string]> = [
      [{ ...pending, projectId: '   ', expectedRevision: pending.revision, requestId: 'x' }, 'projectId 必须是非空字符串'],
      [{ projectId: project.id, orderId: pending.orderId, proposalId: pending.proposalId, expectedRevision: '3', requestId: 'x' }, 'expectedRevision 必须是非负整数'],
      [{ projectId: project.id, orderId: pending.orderId, proposalId: pending.proposalId, expectedRevision: pending.revision, requestId: '  ' }, 'requestId 必须是非空字符串'],
      [null, '必须是对象']
    ]
    for (const [params, expected] of invalidRequests) {
      const response = await runtime.handleRequest({ id: 'm6b-confirm-invalid', method: IPC_CHANNELS.WORK_ORDERS_CONFIRM, params })
      expect(response.ok).toBe(false)
      expect(response.error).toContain(expected)
    }
    // 所有失败之后状态原样；使用正确参数仍可成功确认。
    const ok = await confirmViaIpc(runtime, project.id, pending.orderId, pending.proposalId, pending.revision, 'req-confirm-finally')
    expect(ok.ok).toBe(true)
  })

  it('active 工单的基线改版提案也可经同一确认 IPC 追加 v2 基线', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 基线改版项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const current = getWorkOrder(store, orderId)!
    const revisionProposal = createBaselineRevisionProposal(store, {
      orderId,
      expectedRevision: current.revision,
      content: sampleContent({ title: 'WO-M6B 指定渠道注册增长 v2' })
    })
    const response = await confirmViaIpc(
      runtime,
      project.id,
      orderId,
      revisionProposal.proposal.id,
      revisionProposal.order.revision,
      'req-confirm-v2'
    )
    expect(response.ok).toBe(true)
    const result = response.result as WorkOrderConfirmResult
    expect(result.receipt.baselineVersion).toBe(2)
    expect(result.detail.summary.baselineVersion).toBe(2)
    expect(result.detail.summary.title).toBe('WO-M6B 指定渠道注册增长 v2')
    expect(listWorkOrderBaselines(store, orderId)).toHaveLength(2)
  })
})

describe('R4 M6-B IPC：签收 / 按实际结果结案（验收闸门）', () => {
  it('缺证据 rejection；补齐证据但未核对 checks 仍拒绝；核对后 achieved 成功并回读快照', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 签收项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const review = await transitionViaIpc(runtime, project.id, orderId, getWorkOrder(store, orderId)!.revision, 'start_review')
    expect(review.ok).toBe(true)
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')
    const inReview = getWorkOrder(store, orderId)!

    const missing = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'achieved',
      checks: { permissionsVerified: true, costsVerified: true, note: null }
    })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('EVIDENCE_MISSING')
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    submitPassedEvidence(store, orderId)
    const noChecks = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'achieved'
    })
    expect(noChecks.ok).toBe(false)
    expect(noChecks.error).toContain('WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const closed = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'achieved',
      reason: 'CEO 复核通过',
      checks: { permissionsVerified: true, costsVerified: true, note: '核对完成' }
    })
    expect(closed.ok).toBe(true)
    const result = closed.result as WorkOrderCloseResult
    expect(result.receipt.acceptance.verdict).toBe('achieved')
    expect(result.receipt.acceptance.checks).toMatchObject({
      permissionsVerified: true,
      costsVerified: true
    })
    expect(result.receipt.acceptance.reason).toBe('CEO 复核通过')
    expect(result.receipt.order.state).toBe('closed')
    expect(result.detail.summary.state).toBe('closed')
    expect(result.detail.summary.acceptance?.acceptance?.verdict).toBe('achieved')
    expect(result.detail.summary.acceptance?.acceptance?.snapshotHash).toBe(result.receipt.acceptance.snapshotHash)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(1)
    // achieved 提交后不能再用 achieved 重复签收：当前状态已不允许，不产生第二张快照。
    const again = await closeViaIpc(runtime, project.id, orderId, result.order.revision, {
      verdict: 'achieved',
      checks: { permissionsVerified: true, costsVerified: true }
    })
    expect(again.ok).toBe(false)
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(1)
  })

  it('按实际结果结案必须写 reason；缺证据只能以 unverifiable 结案且不伪造 passed；错误结论 / 校验被拒', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 实际结果项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    await transitionViaIpc(runtime, project.id, orderId, getWorkOrder(store, orderId)!.revision, 'start_review')
    const inReview = getWorkOrder(store, orderId)!

    const noReason = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'unverifiable'
    })
    expect(noReason.ok).toBe(false)
    expect(noReason.error).toContain('WORK_ORDER_ACCEPTANCE_REASON_REQUIRED')
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const notAllowed = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'not_achieved',
      reason: '没有失败证据'
    })
    expect(notAllowed.ok).toBe(false)
    expect(notAllowed.error).toContain('WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const unverifiable = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'unverifiable',
      reason: '没有可获得的有效证据，按实际结果结案'
    })
    expect(unverifiable.ok).toBe(true)
    const result = unverifiable.result as WorkOrderCloseResult
    expect(result.receipt.acceptance.verdict).toBe('unverifiable')
    expect(result.receipt.acceptance.reason).toBe('没有可获得的有效证据，按实际结果结案')
    expect(result.receipt.acceptance.checks).toMatchObject({ permissionsVerified: false, costsVerified: false })
    expect(result.receipt.acceptance.results.filter((item) => item.required).every((item) => item.status !== 'passed')).toBe(true)
    expect(result.detail.summary.state).toBe('closed')

    const invalidVerdict = await closeViaIpc(runtime, project.id, orderId, result.order.revision, {
      verdict: 'made_up',
      reason: 'x'
    })
    expect(invalidVerdict.ok).toBe(false)
    expect(invalidVerdict.error).toContain('verdict 必须是')
  })

  it('签收拒绝版本冲突与跨项目，非法 checks 类型被拒，失败不改变工单', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 签收拒绝项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6B 其他项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    await transitionViaIpc(runtime, project.id, orderId, getWorkOrder(store, orderId)!.revision, 'start_review')
    const inReview = getWorkOrder(store, orderId)!
    submitPassedEvidence(store, orderId)

    const stale = await closeViaIpc(runtime, project.id, orderId, inReview.revision - 1, {
      verdict: 'achieved',
      checks: { permissionsVerified: true, costsVerified: true }
    })
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('VERSION_CONFLICT')
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)

    const cross = await closeViaIpc(runtime, other.id, orderId, inReview.revision, {
      verdict: 'achieved',
      checks: { permissionsVerified: true, costsVerified: true }
    })
    expect(cross.ok).toBe(false)
    expect(cross.error).toContain('工单不存在或不属于该项目')

    const badChecks = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      verdict: 'achieved',
      checks: { permissionsVerified: 'yes', costsVerified: true }
    })
    expect(badChecks.ok).toBe(false)
    expect(badChecks.error).toContain('必须是布尔值')

    const noVerdict = await closeViaIpc(runtime, project.id, orderId, inReview.revision, {
      reason: 'x'
    })
    expect(noVerdict.ok).toBe(false)
    expect(noVerdict.error).toContain('verdict 必须是')
    expect(listWorkOrderAcceptances(store, orderId)).toHaveLength(0)
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')
  })
})

describe('R4 M6-B IPC：退回补做与生命周期动作', () => {
  it('start_review → return_for_rework（必须有 reason）→ active → pause/resume → cancel → reopen', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 生命周期项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)

    let order = getWorkOrder(store, orderId)!
    const start = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'start_review')
    expect(start.ok).toBe(true)
    expect((start.result as WorkOrderTransitionResult).detail.summary.state).toBe('in_review')
    expect((start.result as WorkOrderTransitionResult).action).toBe('start_review')

    order = getWorkOrder(store, orderId)!
    const noReason = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'return_for_rework')
    expect(noReason.ok).toBe(false)
    expect(noReason.error).toContain('return_for_rework 必须说明 reason')
    expect(getWorkOrder(store, orderId)!.state).toBe('in_review')

    const stale = await transitionViaIpc(runtime, project.id, orderId, order.revision - 1, 'return_for_rework', '补做')
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('VERSION_CONFLICT')

    const rework = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'return_for_rework', '缺注册去重依据，请补做')
    expect(rework.ok).toBe(true)
    const reworkResult = rework.result as WorkOrderTransitionResult
    expect(reworkResult.order.state).toBe('active')
    expect(reworkResult.detail.summary.state).toBe('active')

    order = getWorkOrder(store, orderId)!
    const pauseNoReason = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'pause')
    expect(pauseNoReason.ok).toBe(false)
    expect(pauseNoReason.error).toContain('pause 必须说明 reason')
    const pause = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'pause', '等待渠道回复')
    expect(pause.ok).toBe(true)
    expect(getWorkOrder(store, orderId)!.state).toBe('paused')

    order = getWorkOrder(store, orderId)!
    const resume = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'resume')
    expect(resume.ok).toBe(true)
    expect(getWorkOrder(store, orderId)!.state).toBe('active')

    order = getWorkOrder(store, orderId)!
    const cancelNoReason = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'cancel')
    expect(cancelNoReason.ok).toBe(false)
    const cancel = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'cancel', '方向调整')
    expect(cancel.ok).toBe(true)
    expect(getWorkOrder(store, orderId)!.state).toBe('cancelled')

    order = getWorkOrder(store, orderId)!
    const reopenNoReason = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'reopen')
    expect(reopenNoReason.ok).toBe(false)
    const reopen = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'reopen', '重新启动')
    expect(reopen.ok).toBe(true)
    expect(getWorkOrder(store, orderId)!.state).toBe('active')
  })

  it('transition 拒绝 close / 未知 action / 跨项目 / 旧版本；close 不能绕开验收', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 生命周期拒绝项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6B 其他项目2', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const order = getWorkOrder(store, orderId)!

    const closeViaTransition = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'close')
    expect(closeViaTransition.ok).toBe(false)
    expect(closeViaTransition.error).toContain('action 必须是')

    const unknown = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'teleport')
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain('action 必须是')

    const cross = await transitionViaIpc(runtime, other.id, orderId, order.revision, 'start_review')
    expect(cross.ok).toBe(false)
    expect(cross.error).toContain('工单不存在或不属于该项目')

    const old = await transitionViaIpc(runtime, project.id, orderId, order.revision - 1, 'start_review')
    expect(old.ok).toBe(false)
    expect(old.error).toContain('VERSION_CONFLICT')

    // 非法状态：active 上退回补做 → INVALID_TRANSITION（不写）
    const badState = await transitionViaIpc(runtime, project.id, orderId, order.revision, 'return_for_rework', '现在不该退回')
    expect(badState.ok).toBe(false)
    expect(badState.error).toContain('WORK_ORDER_INVALID_TRANSITION')
    expect(getWorkOrder(store, orderId)!.state).toBe('active')
    expect(getWorkOrder(store, orderId)!.revision).toBe(order.revision)
  })
})

describe('R4 M6-B IPC：open 阻塞与解除（重算验证）', () => {
  it('详情带 open 阻塞；无效引用 / GAP_REMAINS 被拒后仍 open，补齐有效证据后解除', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6B 阻塞项目', category: 'SaaS' })
    const other = store.createProject({ name: 'M6B 阻塞其他项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id)
    const created = createWorkOrderBlocker(store, {
      orderId,
      sourceEventId: 'm6b-blocker-source-1',
      kind: 'coverage_gap',
      reason: '注册证据未齐，无法验收',
      criterionIds: ['regs'],
      nextCheck: '2026-12-18T00:00:00.000Z'
    })
    const blockerId = created.blocker.id

    const detail = await runtime.handleRequest({
      id: 'm6b-blocker-detail',
      method: IPC_CHANNELS.WORK_ORDERS_DETAIL,
      params: { projectId: project.id, orderId }
    })
    expect(detail.ok).toBe(true)
    expect((detail.result as WorkOrderDetailView).openBlockers.map((item) => item.id)).toEqual([blockerId])
    expect((detail.result as WorkOrderDetailView).openBlockers[0]).toMatchObject({
      state: 'open',
      criterionIds: ['regs'],
      reason: '注册证据未齐，无法验收'
    })

    async function resolve(params: Record<string, unknown>) {
      return runtime.handleRequest({
        id: 'm6b-blocker-resolve',
        method: IPC_CHANNELS.WORK_ORDERS_RESOLVE_BLOCKER,
        params
      })
    }

    const cross = await resolve({
      projectId: other.id,
      orderId,
      blockerId,
      resolutionKind: 'coverage',
      resolutionRef: 'patch-1'
    })
    expect(cross.ok).toBe(false)
    expect(cross.error).toContain('工单不存在或不属于该项目')

    const missingBlocker = await resolve({
      projectId: project.id,
      orderId,
      blockerId: 'no-such-blocker',
      resolutionKind: 'coverage',
      resolutionRef: 'patch-1'
    })
    expect(missingBlocker.ok).toBe(false)
    expect(missingBlocker.error).toContain('阻塞不存在或不属于该工单')

    const invalidKind = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'magic',
      resolutionRef: 'patch-1'
    })
    expect(invalidKind.ok).toBe(false)
    expect(invalidKind.error).toContain('resolutionKind 必须是')

    const missingRef = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'evidence',
      resolutionRef: '  '
    })
    expect(missingRef.ok).toBe(false)
    expect(missingRef.error).toContain('resolutionRef 必须是非空字符串')

    const badEvidence = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'evidence',
      resolutionRef: 'no-such-evidence'
      }
    )
    expect(badEvidence.ok).toBe(false)
    expect(badEvidence.error).toContain('WORK_ORDER_BLOCKER_RESOLUTION_INVALID')
    expect(listWorkOrderBlockers(store, { orderId, state: 'open' })).toHaveLength(1)

    // 还没有通过证据：coverage 引用也因受影响条件仍有缺口而被拒，blocker 保持 open。
    const gapRemains = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'coverage',
      resolutionRef: 'patch-1'
    })
    expect(gapRemains.ok).toBe(false)
    expect(gapRemains.error).toContain('WORK_ORDER_BLOCKER_GAP_REMAINS')
    expect(listWorkOrderBlockers(store, { orderId, state: 'open' })).toHaveLength(1)

    const sub = submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'regs',
      sourceEventKey: 'regs-m6b-blocker-1',
      submittedBy: 'growth_analyst',
      observedAt: '2026-12-17T01:00:00.000Z',
      actualValue: 100
    })
    const good = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'evidence',
      resolutionRef: sub.evidence.id,
      note: '补齐注册后台去重导出'
    })
    expect(good.ok).toBe(true)
    const result = good.result as WorkOrderResolveBlockerResult
    expect(result.blocker.state).toBe('resolved')
    expect(result.blocker.resolutionRef).toBe(sub.evidence.id)
    expect(result.blocker.resolutionKind).toBe('evidence')
    expect(result.detail.openBlockers).toEqual([])
    expect(listWorkOrderBlockers(store, { orderId, state: 'open' })).toHaveLength(0)

    // 已解除再解除 → ALREADY_RESOLVED，不重复写。
    const again = await resolve({
      projectId: project.id,
      orderId,
      blockerId,
      resolutionKind: 'evidence',
      resolutionRef: sub.evidence.id
    })
    expect(again.ok).toBe(false)
    expect(again.error).toContain('WORK_ORDER_BLOCKER_ALREADY_RESOLVED')
  })
})
