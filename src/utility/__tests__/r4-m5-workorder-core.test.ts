/**
 * M5-A（PM-01–PM-05）需求工单主链集成测试。
 * 覆盖：提案持久化/恢复、confirmOrder 原子性与幂等/冲突、状态机与乐观并发、
 * TaskLink 约束与查询、基线不可变与追加、getOrderSummary 一致性、Worker 上下文。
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
import { AdeStore } from '../db/store'
import {
  cancelOrder,
  clarifyOrder,
  closeOrder,
  confirmOrder,
  createBaselineRevisionProposal,
  createWorkOrderProposal,
  getOrderSummary,
  getTaskWorkOrderView,
  getWorkOrder,
  getWorkOrderBaseline,
  getWorkOrderProposal,
  getWorkerWorkOrderContext,
  linkTask,
  listWorkOrderBaselines,
  listWorkOrderTaskLinks,
  listWorkOrderTransitions,
  pauseOrder,
  reopenOrder,
  resumeOrder,
  startOrderReview,
  submitWorkOrderProposal,
  updateWorkOrderProposal
} from '../db/work-orders'

let dir: string
let dbPath: string
let store: AdeStore
let projectId: string
let otherProjectId: string
let requestSeq = 0

beforeEach(() => {
  requestSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'tk-money-m5a-workorder-'))
  dbPath = join(dir, 'ade.sqlite')
  store = new AdeStore(dbPath)
  projectId = store.createProject({ name: 'M5-A 主项目', category: 'SaaS' }).id
  otherProjectId = store.createProject({ name: 'M5-A 另一个项目', category: 'SaaS' }).id
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function sampleCriteria(): WorkOrderCriterion[] {
  return [
    {
      id: 'registered',
      statement: '14 天内获得 100 名可归因的新注册用户',
      required: true,
      method: '注册后台按账号去重导出，并核对指定活动码',
      scope: '指定渠道，14 天，按注册账号去重',
      source: '注册后台',
      target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
      window: {
        start: '2026-12-17T00:00:00.000+08:00',
        end: '2026-12-31T00:00:00.000+08:00',
        timezone: 'Asia/Shanghai'
      },
      verifier: 'growth_analyst'
    },
    {
      id: 'material',
      statement: '至少 3 份素材通过审核',
      required: false,
      method: '素材审核记录与内容哈希',
      scope: '本轮活动素材',
      source: '素材库',
      target: { kind: 'artifact', deliverable: '3 份已审核素材' },
      window: null,
      verifier: 'creative'
    }
  ]
}

function sampleContent(overrides: Partial<WorkOrderProposalContent> = {}): WorkOrderProposalContent {
  return {
    title: 'WO-001 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: 'plan-v1',
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-1'
    },
    intent: {
      summary: '14 天内通过指定渠道获得 100 名可归因新注册用户，广告支出为零。',
      expectedOutcome: '100 名去重注册用户'
    },
    constraints: [
      { id: 'budget-zero', kind: 'budget', statement: '广告支出为零' },
      { id: 'no-paid-placement', kind: 'forbidden', statement: '不得使用付费投放' }
    ],
    criteria: sampleCriteria(),
    deadline: '2026-12-31T23:59:59.000Z',
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: ['对外发布需单独授权'],
    notes: null,
    ...overrides
  }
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

function makePendingOrder(content: WorkOrderProposalContent = sampleContent()) {
  const created = createWorkOrderProposal(store, { projectId, content })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  return submitted
}

function makeActiveOrder(content: WorkOrderProposalContent = sampleContent()) {
  const pending = makePendingOrder(content)
  requestSeq += 1
  const receipt = confirmOrder(store, {
    proposalId: pending.proposal.id,
    expectedRevision: pending.order.revision,
    requestId: 'req-initial-' + requestSeq,
    actor: 'ceo-1'
  })
  return {
    order: getWorkOrder(store, pending.order.id) as NonNullable<ReturnType<typeof getWorkOrder>>,
    proposal: getWorkOrderProposal(store, pending.proposal.id) as NonNullable<ReturnType<typeof getWorkOrderProposal>>,
    receipt
  }
}

function makeTask(proj: string, title: string, extra: Record<string, unknown> = {}) {
  return store.createTask({ projectId: proj, title, agentRole: 'research', ...extra })
}

function reopenStore(): void {
  store.close()
  store = new AdeStore(dbPath)
}

describe('M5-A 工单确认主链', () => {
  it('draft / pending_confirmation 提案跨重启保存；confirmOrder 原子写基线 v1 并幂等重放', () => {
    const created = createWorkOrderProposal(store, { projectId, content: sampleContent() })
    expect(created.order.state).toBe('draft')
    expect(created.order.revision).toBe(1)
    expect(created.order.baselineVersion).toBe(0)
    expect(created.proposal.status).toBe('draft')
    expect(created.proposal.targetBaselineVersion).toBe(1)
    expect(created.proposal.contentHash).toMatch(/^[0-9a-f]{64}$/)

    reopenStore()
    expect(getWorkOrderProposal(store, created.proposal.id)?.content).toEqual(sampleContent())
    const draftSummary = getOrderSummary(store, created.order.id)
    expect(draftSummary).toMatchObject({ state: 'draft', revision: 1, baselineVersion: 0, baseline: null })
    expect(draftSummary?.criteria).toEqual([])
    expect(draftSummary?.taskLinks).toEqual([])
    expect(draftSummary?.counts.criteriaTotal).toBe(0)
    expect(draftSummary?.pendingProposal).toBeNull()
    expect(draftSummary?.timestamps.createdAt).toBe(created.order.createdAt)

    const updated = updateWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: 1,
      content: sampleContent({ title: 'WO-001 指定渠道注册增长（修订）' })
    })
    expect(updated.order.revision).toBe(2)
    expect(updated.order.title).toBe('WO-001 指定渠道注册增长（修订）')
    expect(updated.proposal.content.title).toBe('WO-001 指定渠道注册增长（修订）')

    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: 2,
      actor: 'manager-1'
    })
    expect(submitted.order.state).toBe('pending_confirmation')
    expect(submitted.order.revision).toBe(3)
    expect(submitted.proposal.status).toBe('pending_confirmation')

    reopenStore()
    const pendingSummary = getOrderSummary(store, created.order.id)
    expect(pendingSummary?.state).toBe('pending_confirmation')
    expect(pendingSummary?.revision).toBe(3)
    expect(pendingSummary?.baselineVersion).toBe(0)
    expect(pendingSummary?.pendingProposal?.id).toBe(created.proposal.id)
    expect(pendingSummary?.pendingProposal?.content.title).toBe('WO-001 指定渠道注册增长（修订）')
    expect(pendingSummary?.counts.pendingProposals).toBe(1)

    const stale = expectWorkOrderError(() =>
      confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: 2, requestId: 'req-stale' })
    )
    expect(stale.code).toBe('VERSION_CONFLICT')
    expect(getWorkOrder(store, created.order.id)?.revision).toBe(3)
    expect(getOrderSummary(store, created.order.id)?.baselineVersion).toBe(0)

    const receipt = confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: 3,
      requestId: 'req-confirm-1',
      actor: 'ceo-1'
    })
    expect(receipt).toMatchObject({
      requestId: 'req-confirm-1',
      orderId: created.order.id,
      proposalId: created.proposal.id,
      projectId,
      state: 'active',
      revision: 4,
      baselineVersion: 1,
      confirmedBy: 'ceo-1',
      criterionIds: ['registered', 'material']
    })

    const activeSummary = getOrderSummary(store, created.order.id)
    expect(activeSummary).toMatchObject({
      state: 'active',
      revision: 4,
      baselineVersion: 1,
      title: 'WO-001 指定渠道注册增长（修订）'
    })
    expect(activeSummary?.baseline?.version).toBe(1)
    expect(activeSummary?.baseline?.approvedBy).toBe('ceo-1')
    expect(activeSummary?.baseline?.originalRef.quote).toBe(sampleContent().originalRef.quote)
    expect(activeSummary?.criteria).toEqual(sampleContent().criteria)
    expect(activeSummary?.counts).toMatchObject({
      criteriaTotal: 2,
      criteriaRequired: 1,
      criteriaOptional: 1,
      taskLinks: 0
    })
    expect(activeSummary?.timestamps.confirmedAt).toBe(receipt.confirmedAt)
    expect(activeSummary?.pendingProposal).toBeNull()
    expect(getWorkOrderProposal(store, created.proposal.id)?.status).toBe('confirmed')

    const baselineCount = () =>
      Number(
        (store.db
          .prepare('SELECT COUNT(*) AS n FROM work_order_baselines WHERE order_id = ?')
          .get(created.order.id) as { n: number }).n
      )
    expect(baselineCount()).toBe(1)

    const replay = confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: 3,
      requestId: 'req-confirm-1',
      actor: 'another-actor'
    })
    expect(replay).toEqual(receipt)
    expect(replay.confirmedBy).toBe('ceo-1')
    expect(baselineCount()).toBe(1)
    expect(getWorkOrder(store, created.order.id)?.revision).toBe(4)

    const conflict = expectWorkOrderError(() =>
      confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: 2, requestId: 'req-confirm-1' })
    )
    expect(conflict.code).toBe('REQUEST_CONFLICT')

    const oldRevision = expectWorkOrderError(() =>
      confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: 3, requestId: 'req-confirm-2' })
    )
    expect(oldRevision.code).toBe('VERSION_CONFLICT')

    const already = expectWorkOrderError(() =>
      confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: 4, requestId: 'req-confirm-3' })
    )
    expect(already.code).toBe('WORK_ORDER_PROPOSAL_NOT_PENDING')

    // 重启后幂等账本仍然在原处：同 requestId 同参数仍返回原回执，不重复建基线。
    reopenStore()
    expect(
      confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: 3, requestId: 'req-confirm-1' })
    ).toEqual(receipt)
    expect(baselineCount()).toBe(1)
  })

  it('confirmOrder 事务失败时全部回滚，不写成功账本；修复后同 requestId 可重试', () => {
    const pending = makePendingOrder()
    const pendingRevision = pending.order.revision

    store.db.exec(
      "CREATE TRIGGER fail_wo_baseline_insert BEFORE INSERT ON work_order_baselines " +
        "BEGIN SELECT RAISE(FAIL, 'injected baseline write failure'); END;"
    )
    expect(() =>
      confirmOrder(store, {
        proposalId: pending.proposal.id,
        expectedRevision: pendingRevision,
        requestId: 'req-rollback-baseline'
      })
    ).toThrow(/injected baseline write failure/)

    expect(getWorkOrder(store, pending.order.id)).toMatchObject({
      state: 'pending_confirmation',
      revision: pendingRevision,
      baselineVersion: 0
    })
    expect(getWorkOrderProposal(store, pending.proposal.id)?.status).toBe('pending_confirmation')
    const failed = getOrderSummary(store, pending.order.id)
    expect(failed?.baselineVersion).toBe(0)
    expect(failed?.baseline).toBeNull()
    expect(failed?.criteria).toEqual([])
    const count = (sql: string) => Number((store.db.prepare(sql).get(pending.order.id) as { n: number }).n)
    expect(count('SELECT COUNT(*) AS n FROM work_order_baselines WHERE order_id = ?')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM work_order_criteria WHERE order_id = ?')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM work_order_requests WHERE order_id = ?')).toBe(0)
    expect(
      listWorkOrderTransitions(store, pending.order.id).filter((entry) => entry.action === 'confirm')
    ).toHaveLength(0)

    store.db.exec('DROP TRIGGER fail_wo_baseline_insert')
    const receipt = confirmOrder(store, {
      proposalId: pending.proposal.id,
      expectedRevision: pendingRevision,
      requestId: 'req-rollback-baseline'
    })
    expect(receipt.baselineVersion).toBe(1)
    expect(receipt.state).toBe('active')

    const second = makePendingOrder()
    store.db.exec(
      "CREATE TRIGGER fail_wo_request_insert BEFORE INSERT ON work_order_requests " +
        "BEGIN SELECT RAISE(FAIL, 'injected request ledger failure'); END;"
    )
    expect(() =>
      confirmOrder(store, {
        proposalId: second.proposal.id,
        expectedRevision: second.order.revision,
        requestId: 'req-rollback-ledger'
      })
    ).toThrow(/injected request ledger failure/)
    expect(getWorkOrder(store, second.order.id)).toMatchObject({
      state: 'pending_confirmation',
      revision: second.order.revision,
      baselineVersion: 0
    })
    expect(
      Number(
        (store.db
          .prepare('SELECT COUNT(*) AS n FROM work_order_baselines WHERE order_id = ?')
          .get(second.order.id) as { n: number }).n
      )
    ).toBe(0)
    expect(
      Number(
        (store.db
          .prepare('SELECT COUNT(*) AS n FROM work_order_requests WHERE order_id = ?')
          .get(second.order.id) as { n: number }).n
      )
    ).toBe(0)

    store.db.exec('DROP TRIGGER fail_wo_request_insert')
    expect(
      confirmOrder(store, {
        proposalId: second.proposal.id,
        expectedRevision: second.order.revision,
        requestId: 'req-rollback-ledger'
      }).baselineVersion
    ).toBe(1)
  })

  it('生命周期转换：合法路径、非法转换拒绝、revision 乐观并发且失败不改状态', () => {
    const created = createWorkOrderProposal(store, { projectId, content: sampleContent() })
    const orderId = created.order.id
    const clarified = clarifyOrder(store, { orderId, expectedRevision: 1, actor: 'manager-1' })
    expect(clarified.state).toBe('clarifying')
    expect(clarified.revision).toBe(2)

    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: 2,
      actor: 'manager-1'
    })
    const receipt = confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'req-lifecycle-1'
    })
    expect(receipt.state).toBe('active')
    let current = getWorkOrder(store, orderId) as NonNullable<ReturnType<typeof getWorkOrder>>
    expect(current.revision).toBe(4)

    const noReason = expectWorkOrderError(() =>
      pauseOrder(store, { orderId, expectedRevision: current.revision })
    )
    expect(noReason.code).toBe('WORK_ORDER_INVALID_INPUT')

    const paused = pauseOrder(store, {
      orderId,
      expectedRevision: current.revision,
      reason: '停止新增执行，等待复盘',
      resumeOwner: 'manager-1'
    })
    expect(paused.state).toBe('paused')
    expect(paused.revision).toBe(5)
    expect(paused.pausedAt).not.toBeNull()
    let transitions = listWorkOrderTransitions(store, orderId)
    expect(transitions.at(-1)).toMatchObject({
      seq: 4,
      action: 'pause',
      fromState: 'active',
      toState: 'paused',
      metadata: { resumeOwner: 'manager-1' }
    })

    expect(
      expectWorkOrderError(() => pauseOrder(store, { orderId, expectedRevision: 5, reason: '再暂停' })).code
    ).toBe('WORK_ORDER_INVALID_TRANSITION')
    expect(expectWorkOrderError(() => resumeOrder(store, { orderId, expectedRevision: 4 })).code).toBe(
      'VERSION_CONFLICT'
    )
    expect(getWorkOrder(store, orderId)?.revision).toBe(5)
    expect(getWorkOrder(store, orderId)?.state).toBe('paused')

    const resumed = resumeOrder(store, { orderId, expectedRevision: 5, actor: 'manager-1' })
    expect(resumed.state).toBe('active')
    expect(resumed.revision).toBe(6)
    expect(resumed.pausedAt).toBeNull()

    const reviewed = startOrderReview(store, { orderId, expectedRevision: 6 })
    expect(reviewed.state).toBe('in_review')
    expect(reviewed.revision).toBe(7)

    expect(
      expectWorkOrderError(() => closeOrder(store, { orderId, expectedRevision: 6 })).code
    ).toBe('VERSION_CONFLICT')
    expect(getWorkOrder(store, orderId)?.state).toBe('in_review')

    const closed = closeOrder(store, {
      orderId,
      expectedRevision: 7,
      verdict: 'unverifiable',
      reason: '无有效证据，按无法核验结案',
      actor: 'ceo-1'
    })
    expect(closed.order.state).toBe('closed')
    expect(closed.order.revision).toBe(8)
    expect(closed.order.closedAt).not.toBeNull()
    expect(closed.acceptance.verdict).toBe('unverifiable')

    expect(expectWorkOrderError(() => reopenOrder(store, { orderId, expectedRevision: 8 })).code).toBe(
      'WORK_ORDER_INVALID_INPUT'
    )
    const reopened = reopenOrder(store, { orderId, expectedRevision: 8, reason: 'CEO 要求新一轮' })
    expect(reopened.state).toBe('active')
    expect(reopened.revision).toBe(9)
    expect(reopened.closedAt).toBeNull()
    expect(listWorkOrderTransitions(store, orderId).at(-1)?.metadata.previousSnapshot).toEqual({
      state: 'closed',
      revision: 8,
      baselineVersion: 1
    })

    const cancelled = cancelOrder(store, { orderId, expectedRevision: 9, reason: 'CEO 取消' })
    expect(cancelled.state).toBe('cancelled')
    expect(cancelled.revision).toBe(10)
    expect(cancelled.cancelledAt).not.toBeNull()
    expect(
      expectWorkOrderError(() => startOrderReview(store, { orderId, expectedRevision: 10 })).code
    ).toBe('WORK_ORDER_INVALID_TRANSITION')

    const reopenedAgain = reopenOrder(store, { orderId, expectedRevision: 10, reason: '重新确认' })
    expect(reopenedAgain.state).toBe('active')
    expect(reopenedAgain.revision).toBe(11)

    transitions = listWorkOrderTransitions(store, orderId)
    expect(transitions.map((entry) => entry.action)).toEqual([
      'clarify',
      'submit',
      'confirm',
      'pause',
      'resume',
      'start_review',
      'close',
      'reopen',
      'cancel',
      'reopen'
    ])
    expect(transitions.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(transitions.every((entry) => entry.toRevision === entry.fromRevision + 1)).toBe(true)
    expect(transitions.at(-1)?.toRevision).toBe(11)
  })
})

describe('M5-A TaskLink、基线与摘要', () => {
  it('TaskLink 校验 direct/support/exploration、同项目与环路；按任务查到工单/基线/条件', () => {
    const active = makeActiveOrder()
    const orderId = active.order.id
    const directTask = makeTask(projectId, '直接采集注册数据')
    const supportTask = makeTask(projectId, '为下游提供素材清单')
    const downstreamTask = makeTask(projectId, '下游注册活动')
    const exploreTask = makeTask(projectId, '探索渠道')
    const crossTask = makeTask(otherProjectId, '别的项目任务')

    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: directTask.id, orderId, purpose: 'direct', criterionIds: [] })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_INVALID')

    const directLink = linkTask(store, {
      taskId: directTask.id,
      orderId,
      purpose: 'direct',
      criterionIds: ['registered']
    })
    expect(directLink).toMatchObject({
      taskId: directTask.id,
      orderId,
      projectId,
      baselineVersion: 1,
      purpose: 'direct',
      criterionIds: ['registered']
    })
    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: directTask.id, orderId, purpose: 'direct', criterionIds: ['registered'] })
      ).code
    ).toBe('WORK_ORDER_TASK_ALREADY_LINKED')

    const unknownCriterionTask = makeTask(projectId, '引用未知条件')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, {
          taskId: unknownCriterionTask.id,
          orderId,
          purpose: 'direct',
          criterionIds: ['does-not-exist']
        })
      ).code
    ).toBe('WORK_ORDER_CRITERION_NOT_FOUND')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: crossTask.id, orderId, purpose: 'direct', criterionIds: ['registered'] })
      ).code
    ).toBe('CROSS_PROJECT_REFERENCE')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, {
          taskId: unknownCriterionTask.id,
          orderId,
          baselineVersion: 2,
          purpose: 'direct',
          criterionIds: ['registered']
        })
      ).code
    ).toBe('WORK_ORDER_BASELINE_VERSION_CONFLICT')

    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: supportTask.id, orderId, purpose: 'support', purposeNote: '有用途但没下游' })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_INVALID')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: supportTask.id, orderId, purpose: 'support', supports: [downstreamTask.id] })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_INVALID')
    const supportLink = linkTask(store, {
      taskId: supportTask.id,
      orderId,
      purpose: 'support',
      supports: [downstreamTask.id],
      purposeNote: '为下游任务提供素材清单和证据'
    })
    expect(supportLink.purpose).toBe('support')
    expect(supportLink.supports).toEqual([downstreamTask.id])

    const downstreamLink = linkTask(store, {
      taskId: downstreamTask.id,
      orderId,
      purpose: 'direct',
      criterionIds: ['registered']
    })
    expect(downstreamLink.purpose).toBe('direct')

    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: exploreTask.id, orderId, purpose: 'exploration', stopCondition: '完成 3 个渠道样本' })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_INVALID')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, { taskId: exploreTask.id, orderId, purpose: 'exploration', question: '哪个渠道成本最低？' })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_INVALID')
    const exploreLink = linkTask(store, {
      taskId: exploreTask.id,
      orderId,
      purpose: 'exploration',
      question: '哪个渠道的注册成本最低？',
      stopCondition: '完成 3 个渠道样本或超过 2 天',
      reviewAt: '2026-12-20T00:00:00.000Z',
      resourceLimit: '最多 3 次免费查询'
    })
    expect(exploreLink).toMatchObject({
      purpose: 'exploration',
      question: '哪个渠道的注册成本最低？',
      stopCondition: '完成 3 个渠道样本或超过 2 天'
    })

    const supportCrossTask = makeTask(projectId, '跨项目下游')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, {
          taskId: supportCrossTask.id,
          orderId,
          purpose: 'support',
          supports: [crossTask.id],
          purposeNote: '跨项目下游'
        })
      ).code
    ).toBe('CROSS_PROJECT_REFERENCE')

    const cycleA = makeTask(projectId, '环路 A')
    const cycleB = makeTask(projectId, '环路 B')
    linkTask(store, {
      taskId: cycleA.id,
      orderId,
      purpose: 'support',
      supports: [cycleB.id],
      purposeNote: 'A 为 B 提供输入'
    })
    expect(
      expectWorkOrderError(() =>
        linkTask(store, {
          taskId: cycleB.id,
          orderId,
          purpose: 'support',
          supports: [cycleA.id],
          purposeNote: 'B 又回指 A'
        })
      ).code
    ).toBe('WORK_ORDER_TASK_LINK_CYCLE')

    const summary = getOrderSummary(store, orderId) as NonNullable<ReturnType<typeof getOrderSummary>>
    expect(summary.state).toBe('active')
    expect(summary.baselineVersion).toBe(1)
    expect(summary.counts).toMatchObject({
      criteriaTotal: 2,
      criteriaRequired: 1,
      criteriaOptional: 1,
      taskLinks: 5,
      directLinks: 2,
      supportLinks: 2,
      explorationLinks: 1,
      linkedTasks: 5
    })
    expect(summary.taskLinks.every((entry) => entry.baselineVersion === summary.baselineVersion)).toBe(true)
    expect(summary.baseline?.criteria).toEqual(summary.criteria)

    const view = getTaskWorkOrderView(store, supportTask.id)
    expect(view?.summary.orderId).toBe(orderId)
    expect(view?.link.taskId).toBe(supportTask.id)
    expect(view?.criteria.map((criterion) => criterion.id)).toEqual(['registered'])
    expect(view?.gaps[0]).toMatchObject({ criterionId: 'registered', status: 'unknown', currentValue: null })

    const directView = getTaskWorkOrderView(store, directTask.id)
    expect(directView?.criteria.map((criterion) => criterion.id)).toEqual(['registered'])
  })

  it('基线不可覆写、只能追加新版本；摘要不会跨基线版本拼接任务关联', () => {
    const active = makeActiveOrder()
    const orderId = active.order.id
    const activeRevision = active.order.revision
    const v1 = getWorkOrderBaseline(store, orderId, 1) as NonNullable<ReturnType<typeof getWorkOrderBaseline>>

    const v1Task = makeTask(projectId, 'v1 直接任务')
    linkTask(store, { taskId: v1Task.id, orderId, purpose: 'direct', criterionIds: ['registered'] })

    const updateBaseline = store.db.prepare(
      'UPDATE work_order_baselines SET title = ? WHERE order_id = ? AND version = 1'
    )
    expect(() => updateBaseline.run('被篡改', orderId)).toThrow(/append-only/)
    const updateCriterion = store.db.prepare(
      'UPDATE work_order_criteria SET statement = ? WHERE order_id = ? AND baseline_version = 1'
    )
    expect(() => updateCriterion.run('被篡改', orderId)).toThrow(/append-only/)
    expect(() =>
      store.db.prepare('DELETE FROM work_order_baselines WHERE order_id = ? AND version = 1').run(orderId)
    ).toThrow(/append-only/)
    expect(() =>
      store.db.prepare('DELETE FROM work_order_criteria WHERE order_id = ? AND baseline_version = 1').run(orderId)
    ).toThrow(/append-only/)
    expect(getWorkOrderBaseline(store, orderId, 1)).toEqual(v1)

    const revisedCriteria: WorkOrderCriterion[] = [
      { ...sampleCriteria()[0], statement: '14 天内获得 120 名可归因的新注册用户', target: { kind: 'number', operator: 'gte', value: 120, unit: '人' } },
      sampleCriteria()[1]
    ]
    const revisedContent = sampleContent({
      title: 'WO-001 修订基线',
      criteria: revisedCriteria,
      constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零（修订仍为零）' }]
    })
    const proposed = createBaselineRevisionProposal(store, {
      orderId,
      expectedRevision: activeRevision,
      content: revisedContent
    })
    expect(proposed.order.state).toBe('active')
    expect(proposed.order.baselineVersion).toBe(1)
    expect(proposed.order.revision).toBe(activeRevision + 1)
    expect(proposed.proposal.status).toBe('pending_confirmation')
    expect(proposed.proposal.targetBaselineVersion).toBe(2)
    expect(getOrderSummary(store, orderId)?.baselineVersion).toBe(1)
    expect(getOrderSummary(store, orderId)?.pendingProposal?.id).toBe(proposed.proposal.id)
    expect(getWorkOrderBaseline(store, orderId, 1)).toEqual(v1)

    const receipt2 = confirmOrder(store, {
      proposalId: proposed.proposal.id,
      expectedRevision: proposed.order.revision,
      requestId: 'req-baseline-v2',
      actor: 'ceo-2'
    })
    expect(receipt2.baselineVersion).toBe(2)
    expect(receipt2.revision).toBe(proposed.order.revision + 1)

    const summary2 = getOrderSummary(store, orderId) as NonNullable<ReturnType<typeof getOrderSummary>>
    expect(summary2.baselineVersion).toBe(2)
    expect(summary2.baseline?.version).toBe(2)
    expect(summary2.criteria.map((criterion) => criterion.id)).toEqual(['registered', 'material'])
    expect(summary2.criteria[0].target).toEqual({ kind: 'number', operator: 'gte', value: 120, unit: '人' })
    expect(summary2.taskLinks).toEqual([])
    expect(summary2.counts.taskLinks).toBe(0)
    expect(summary2.counts.criteriaTotal).toBe(2)
    expect(getWorkOrderBaseline(store, orderId, 1)).toEqual(v1)
    expect(listWorkOrderBaselines(store, orderId).map((baseline) => baseline.version)).toEqual([1, 2])
    expect(listWorkOrderTaskLinks(store, orderId, 1)).toHaveLength(1)
    expect(listWorkOrderTaskLinks(store, orderId, 2)).toHaveLength(0)

    const v2Task = makeTask(projectId, 'v2 直接任务')
    expect(
      expectWorkOrderError(() =>
        linkTask(store, {
          taskId: v2Task.id,
          orderId,
          baselineVersion: 1,
          purpose: 'direct',
          criterionIds: ['registered']
        })
      ).code
    ).toBe('WORK_ORDER_BASELINE_VERSION_CONFLICT')
    const v2Link = linkTask(store, {
      taskId: v2Task.id,
      orderId,
      purpose: 'direct',
      criterionIds: ['registered']
    })
    expect(v2Link.baselineVersion).toBe(2)

    // 旧确认回执仍可按 requestId 重放，且不会重复写基线。
    expect(
      confirmOrder(store, {
        proposalId: active.proposal.id,
        expectedRevision: activeRevision - 1,
        requestId: active.receipt.requestId
      })
    ).toEqual(active.receipt)
    expect(listWorkOrderBaselines(store, orderId)).toHaveLength(2)
  })
})

describe('M5-A Worker 上下文与摘要一致性', () => {
  it('getWorkerWorkOrderContext 返回意图、约束、相关条件与未知差距、贡献、下游与上游证据版本', () => {
    const active = makeActiveOrder()
    const orderId = active.order.id
    const task = makeTask(projectId, '采集注册证据', {
      inputRefs: ['artifact:evidence-7@v2', 'plan:baseline-diff@v1']
    })
    store.createAgentRun({
      taskId: task.id,
      inputVersion: 'inputs:sha256:abc',
      status: 'succeeded',
      artifactIds: ['asset-1'],
      startedAt: '2026-01-01T00:00:00.000Z'
    })
    linkTask(store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['registered'] })

    const before = getWorkerWorkOrderContext(store, task.id)
    expect(before).not.toBeNull()
    expect(before?.intentSummary).toBe(sampleContent().intent.summary)
    expect(before?.expectedOutcome).toBe(sampleContent().intent.expectedOutcome)
    expect(before?.constraints).toEqual(sampleContent().constraints)
    expect(before?.criteria.map((criterion) => criterion.id)).toEqual(['registered'])
    expect(before?.gaps[0]).toMatchObject({
      criterionId: 'registered',
      status: 'unknown',
      currentValue: null
    })
    expect(before?.contribution).toMatchObject({ purpose: 'direct', criterionIds: ['registered'] })
    expect(before?.upstream).toMatchObject({
      baselineVersion: 1,
      baselineApprovedAt: active.receipt.confirmedAt,
      inputRefs: ['artifact:evidence-7@v2', 'plan:baseline-diff@v1'],
      inputVersion: 'inputs:sha256:abc',
      artifactIds: ['asset-1'],
      lastRunStatus: 'succeeded'
    })
    expect(before?.taskId).toBe(task.id)
    expect(before?.orderState).toBe('active')
    expect(before?.authorizationNotice).toContain('不授予权限')
    expect(Number.isFinite(Date.parse(before?.assembledAt ?? ''))).toBe(true)

    const supportTask = makeTask(projectId, '为注册证据任务提供输入')
    linkTask(store, {
      taskId: supportTask.id,
      orderId,
      purpose: 'support',
      supports: [task.id],
      purposeNote: '提供可归因注册所需的渠道清单'
    })
    const supportContext = getWorkerWorkOrderContext(store, supportTask.id)
    expect(supportContext?.criteria.map((criterion) => criterion.id)).toEqual(['registered'])
    expect(supportContext?.downstream).toEqual([
      { taskId: task.id, title: '采集注册证据', status: 'todo' }
    ])
    expect(supportContext?.contribution).toMatchObject({
      purpose: 'support',
      supports: [task.id],
      purposeNote: '提供可归因注册所需的渠道清单'
    })

    const exploreTask = makeTask(projectId, '探索新渠道')
    linkTask(store, {
      taskId: exploreTask.id,
      orderId,
      purpose: 'exploration',
      question: '哪个渠道的注册成本最低？',
      stopCondition: '完成 3 个渠道样本'
    })
    const exploreContext = getWorkerWorkOrderContext(store, exploreTask.id)
    expect(exploreContext?.criteria).toEqual([])
    expect(exploreContext?.gaps).toEqual([])
    expect(exploreContext?.contribution.question).toBe('哪个渠道的注册成本最低？')
    expect(exploreContext?.contribution.stopCondition).toBe('完成 3 个渠道样本')

    // 重新装配：新一次运行 / 新输入引用在下次读取时立刻反映，不沿用旧快照。
    store.createAgentRun({
      taskId: task.id,
      inputVersion: 'inputs:sha256:def',
      status: 'succeeded',
      artifactIds: ['asset-2'],
      startedAt: '2026-01-02T00:00:00.000Z'
    })
    store.updateTask({ taskId: task.id, inputRefs: ['artifact:evidence-8@v3'] })
    const after = getWorkerWorkOrderContext(store, task.id)
    expect(after?.upstream.inputVersion).toBe('inputs:sha256:def')
    expect(after?.upstream.artifactIds).toEqual(['asset-2'])
    expect(after?.upstream.inputRefs).toEqual(['artifact:evidence-8@v3'])

    const unlinked = makeTask(projectId, '未关联任务')
    expect(getWorkerWorkOrderContext(store, unlinked.id)).toBeNull()
    expect(getWorkerWorkOrderContext(store, 'task-does-not-exist')).toBeNull()
  })

  it('getOrderSummary 同一 baselineVersion 一次读取：状态、revision、counts、timestamps 一致', () => {
    const active = makeActiveOrder()
    const orderId = active.order.id
    const task = makeTask(projectId, '直接任务')
    linkTask(store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['registered'] })
    const summary = getOrderSummary(store, orderId) as NonNullable<ReturnType<typeof getOrderSummary>>
    expect(summary.orderId).toBe(orderId)
    expect(summary.state).toBe(summary.order.state)
    expect(summary.revision).toBe(summary.order.revision)
    expect(summary.baselineVersion).toBe(summary.order.baselineVersion)
    expect(summary.baseline?.version).toBe(summary.baselineVersion)
    expect(summary.criteria.every((criterion) => typeof criterion.id === 'string')).toBe(true)
    expect(summary.taskLinks.every((link) => link.baselineVersion === summary.baselineVersion)).toBe(true)
    expect(summary.counts.criteriaTotal).toBe(summary.criteria.length)
    expect(summary.counts.taskLinks).toBe(summary.taskLinks.length)
    expect(summary.counts.directLinks).toBe(1)
    expect(summary.counts.linkedTasks).toBe(1)
    expect(summary.timestamps).toEqual({
      createdAt: summary.order.createdAt,
      updatedAt: summary.order.updatedAt,
      confirmedAt: summary.order.confirmedAt,
      lastTransitionAt: summary.order.lastTransitionAt,
      pausedAt: summary.order.pausedAt,
      closedAt: summary.order.closedAt,
      cancelledAt: summary.order.cancelledAt
    })
    expect(summary.timestamps.confirmedAt).toBe(active.receipt.confirmedAt)
    expect(getOrderSummary(store, 'wo-missing')).toBeNull()
  })

  it('confirmOrder 接受省略可选 window 字段的验收条件（绑定 SQLite NULL 且不破坏 contentHash）', () => {
    const content = sampleContent()
    const baseCriterion = content.criteria[0]
    const criterionWithoutWindow = { ...baseCriterion }
    delete (criterionWithoutWindow as { window?: unknown }).window
    const created = createWorkOrderProposal(store, {
      projectId,
      content: {
        ...content,
        criteria: [criterionWithoutWindow as typeof baseCriterion]
      }
    })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision,
      actor: 'ceo'
    })
    const receipt = confirmOrder(store, {
      proposalId: submitted.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'req-omitted-window',
      actor: 'ceo'
    })
    expect(receipt.state).toBe('active')
    expect(receipt.baselineVersion).toBe(1)
    const summary = getOrderSummary(store, created.order.id)
    expect(summary?.criteria[0]?.window).toBeNull()
  })
})
