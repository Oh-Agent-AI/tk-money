/**
 * R4 M6-C：CEO 统一收件箱 store 聚合 + IPC handler + 已读状态集成测试。
 * 校验：真实工单事实聚合、跨项目隔离、已读不改变 unresolved、排序 / 合并 / 过滤。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { CeoInboxView } from '../../shared/work-order-inbox-contracts'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { createUtilityRuntime } from '../index'
import {
  closeOrder,
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  startOrderReview,
  submitWorkOrderProposal,
  transitionWorkOrder
} from '../db/work-orders'
import {
  listWorkOrderEvidence,
  raiseWorkOrderDispute,
  resolveWorkOrderDispute,
  revokeWorkOrderEvidence,
  submitWorkOrderEvidence
} from '../db/work-order-acceptance'
import { createWorkOrderBlocker } from '../db/work-order-blockers'
import {
  claimManagerEvents,
  completeManagerEvents,
  enqueueManagerEvent,
  failManagerEvents,
  getManagerEvent
} from '../db/manager-events'
import { ceoInboxReadSettingsKey, getCeoInbox, markCeoInboxRead } from '../db/work-order-inbox'

const NOW = '2026-12-17T06:00:00.000Z'
const PAST = '2026-12-10T00:00:00.000Z'
const FUTURE = '2026-12-20T00:00:00.000Z'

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
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-r4-m6-ceo-inbox-'))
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
    title: 'WO-M6C 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: null,
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-m6c',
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

function makePending(
  store: ReturnType<typeof makeRuntime>['store'],
  projectId: string,
  overrides: Partial<WorkOrderProposalContent> = {}
) {
  const created = createWorkOrderProposal(store, { projectId, content: sampleContent(overrides) })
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
  overrides: Partial<WorkOrderProposalContent> = {}
): string {
  const pending = makePending(store, projectId, overrides)
  requestSeq += 1
  confirmOrder(store, {
    proposalId: pending.proposalId,
    expectedRevision: pending.revision,
    requestId: 'setup-m6c-' + requestSeq,
    actor: 'ceo-1'
  })
  return pending.orderId
}

function submitPassedEvidence(store: ReturnType<typeof makeRuntime>['store'], orderId: string): void {
  submitWorkOrderEvidence(store, {
    orderId,
    criterionId: 'regs',
    sourceEventKey: 'regs-m6c-1',
    submittedBy: 'growth_analyst',
    observedAt: '2026-12-17T01:00:00.000Z',
    actualValue: 100
  })
  submitWorkOrderEvidence(store, {
    orderId,
    criterionId: 'launched',
    sourceEventKey: 'launched-m6c-1',
    submittedBy: 'ops',
    observedAt: '2026-12-17T01:00:00.000Z',
    actualValue: true
  })
}

describe('R4 M6-C：CEO 收件箱聚合与 IPC', () => {
  it('参数校验与跨项目隔离：只返回本项目条目，跨项目标记已读被拒', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const projectA = store.createProject({ name: 'M6C A 项目', category: 'SaaS' })
    const projectB = store.createProject({ name: 'M6C B 项目', category: 'SaaS' })
    const empty = store.createProject({ name: 'M6C 空项目', category: 'SaaS' })
    const pendingA = makePending(store, projectA.id, { title: 'A 项目待确认工单', deadline: FUTURE })
    const pendingB = makePending(store, projectB.id, { title: 'B 项目秘密工单' })

    const resA = await runtime.handleRequest({
      id: 'm6c-inbox-a',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX,
      params: { projectId: projectA.id }
    })
    expect(resA.ok).toBe(true)
    const inboxA = resA.result as CeoInboxView
    expect(inboxA.projectId).toBe(projectA.id)
    expect(inboxA.items.map((item) => item.orderId)).toContain(pendingA.orderId)
    expect(inboxA.items.some((item) => item.orderId === pendingB.orderId)).toBe(false)
    expect(JSON.stringify(inboxA)).not.toContain('B 项目秘密工单')
    expect(inboxA.items.every((item) => item.projectId === projectA.id)).toBe(true)
    for (const item of inboxA.items) {
      expect(typeof item.kind).toBe('string')
      expect(typeof item.orderId).toBe('string')
      expect(typeof item.title).toBe('string')
      expect(typeof item.reason).toBe('string')
      expect(typeof item.owner).toBe('string')
      expect(item.dueAt === null || typeof item.dueAt === 'string').toBe(true)
      expect(typeof item.sourceVersion).toBe('string')
      expect(item.status).toBe('unresolved')
      expect(item.actionTarget.view).toBe('work_order_detail')
      expect(item.actionTarget.orderId).toBe(item.orderId)
      expect(Array.isArray(item.sources)).toBe(true)
    }

    const resEmpty = await runtime.handleRequest({
      id: 'm6c-inbox-empty',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX,
      params: { projectId: empty.id }
    })
    expect(resEmpty.ok).toBe(true)
    expect((resEmpty.result as CeoInboxView).items).toEqual([])
    expect((resEmpty.result as CeoInboxView).counts.total).toBe(0)

    const badParams: Array<[string, unknown]> = [
      ['missing', {}],
      ['null', null],
      ['blank', { projectId: '   ' }],
      ['number', { projectId: 42 }],
      ['array', []]
    ]
    for (const [name, params] of badParams) {
      const response = await runtime.handleRequest({
        id: 'm6c-inbox-bad-' + name,
        method: IPC_CHANNELS.WORK_ORDERS_INBOX,
        params
      })
      expect(response.ok).toBe(false)
      expect(response.error).toContain('projectId 必须是非空字符串')
    }
    const unknown = await runtime.handleRequest({
      id: 'm6c-inbox-unknown',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX,
      params: { projectId: 'no-such-project' }
    })
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain('项目不存在')

    const aItem = inboxA.items[0]!
    const crossMark = await runtime.handleRequest({
      id: 'm6c-inbox-cross-mark',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ,
      params: { projectId: projectB.id, itemIds: [aItem.id] }
    })
    expect(crossMark.ok).toBe(false)
    expect(crossMark.error).toContain('收件箱条目不存在')
    const emptyMark = await runtime.handleRequest({
      id: 'm6c-inbox-empty-mark',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ,
      params: { projectId: projectA.id, itemIds: [] }
    })
    expect(emptyMark.ok).toBe(false)
    expect(emptyMark.error).toContain('itemIds 必须是非空字符串数组')
    const unknownMark = await runtime.handleRequest({
      id: 'm6c-inbox-unknown-mark',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ,
      params: { projectId: 'no-such-project', itemIds: [aItem.id] }
    })
    expect(unknownMark.ok).toBe(false)
    expect(unknownMark.error).toContain('项目不存在')
    expect(getCeoInbox(store, projectA.id, { now: NOW }).items.find((item) => item.id === aItem.id)?.read).toBe(
      false
    )

    expect(() => getCeoInbox(store, '   ')).toThrow('projectId 必须是非空字符串')
    expect(() => getCeoInbox(store, 42)).toThrow('projectId 必须是非空字符串')
    expect(() => getCeoInbox(store, 'no-such-project')).toThrow('项目不存在')
    expect(() => markCeoInboxRead(store, null)).toThrow('标记已读请求必须是对象')
    expect(() => markCeoInboxRead(store, { projectId: projectA.id, itemIds: [] })).toThrow(
      'itemIds 必须是非空字符串数组'
    )
    expect(() => markCeoInboxRead(store, { projectId: projectA.id, itemIds: ['   '] })).toThrow(
      'itemIds 必须是非空字符串数组'
    )
    expect(() => markCeoInboxRead(store, { projectId: projectA.id, itemIds: ['no-such-item'] })).toThrow(
      '收件箱条目不存在'
    )
  })

  it('pending proposal → decision，clarifying → clarification，覆盖缺口 / 超期 → risk，按到期时间排序', () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6C 决策项目', category: 'SaaS' })
    const pending = makePending(store, project.id, { deadline: FUTURE })

    const clarifyCreated = createWorkOrderProposal(store, {
      projectId: project.id,
      content: sampleContent({ title: '需要澄清的工单' })
    })
    transitionWorkOrder(store, {
      orderId: clarifyCreated.order.id,
      expectedRevision: clarifyCreated.order.revision,
      action: 'clarify',
      actor: 'manager-1'
    })

    const overdueOrderId = makeActiveOrder(store, project.id, { title: '已超过截止的工单', deadline: PAST })
    const view = getCeoInbox(store, project.id, { now: NOW })
    expect(view.projectId).toBe(project.id)
    expect(view.generatedAt).toBe(NOW)
    expect(view.counts.total).toBe(view.items.length)
    expect(view.counts.byKind.risk + view.counts.byKind.decision + view.counts.byKind.clarification).toBe(
      view.items.length
    )

    const decision = view.items.find(
      (item) => item.orderId === pending.orderId && item.kind === 'decision'
    )!
    expect(decision).toBeTruthy()
    expect(decision).toMatchObject({
      kind: 'decision',
      reasonCode: 'pending_proposal',
      dueAt: FUTURE,
      dueBasis: 'proposal_deadline',
      owner: 'manager-1',
      status: 'unresolved',
      overdue: false,
      title: 'WO-M6C 指定渠道注册增长'
    })
    expect(decision.actionTarget).toMatchObject({
      view: 'work_order_detail',
      orderId: pending.orderId,
      focusKind: 'proposal',
      focusId: pending.proposalId,
      directAction: 'confirm_proposal'
    })
    expect(decision.sources.map((source) => source.kind)).toEqual(['pending_proposal'])
    expect(decision.sourceVersion).toContain(pending.proposalId)

    const clarification = view.items.find(
      (item) => item.orderId === clarifyCreated.order.id && item.kind === 'clarification'
    )!
    expect(clarification).toMatchObject({
      kind: 'clarification',
      reasonCode: 'awaiting_clarification',
      dueAt: null,
      dueBasis: 'none',
      overdue: false
    })
    expect(clarification.sources[0]).toMatchObject({ kind: 'awaiting_clarification' })

    const overdueItems = view.items.filter((item) => item.orderId === overdueOrderId)
    const gap = overdueItems.find((item) => item.reasonCode === 'coverage_gap')!
    expect(gap).toBeTruthy()
    expect(gap.kind).toBe('risk')
    expect(gap.dueAt).toBe(PAST)
    expect(gap.overdue).toBe(true)
    expect(gap.sources.length).toBeGreaterThan(0)
    expect(gap.sources.every((source) => source.kind === 'coverage_gap')).toBe(true)
    // 多条来源的焦点不同 → 合并后的 actionTarget 焦点置空（单条时才是 criterion）。
    expect(gap.actionTarget.focusKind).toBe(gap.sources.length === 1 ? 'criterion' : null)

    const overdue = overdueItems.find((item) => item.reasonCode === 'deadline_overdue')!
    expect(overdue).toMatchObject({
      kind: 'risk',
      reason: '已超过工单截止时间',
      dueAt: PAST,
      overdue: true
    })

    // 过期优先：一旦出现未过期条目，其后不会再出现过期条目；已过期的 dueAt 早者在前。
    const firstNotOverdue = view.items.findIndex((item) => !item.overdue)
    expect(firstNotOverdue).toBeGreaterThan(0)
    expect(view.items.slice(0, firstNotOverdue).every((item) => item.overdue)).toBe(true)
    expect(view.items.slice(firstNotOverdue).every((item) => !item.overdue)).toBe(true)
    const overdueDue = view.items.slice(0, firstNotOverdue).map((item) => Date.parse(item.dueAt!))
    expect(overdueDue).toEqual([...overdueDue].sort((a, b) => a - b))
    // 缺失时限的澄清条目排在最后（不编造 dueAt）。
    expect(view.items[view.items.length - 1].reasonCode).toBe('awaiting_clarification')
    expect(view.items.every((item, index) => index === 0 || !item.dueAt || item.dueAt >= PAST)).toBe(true)
  })

  it('open blocker：decideBy 优先，缺失时用 nextCheck；合并保留 sourceEventIds', () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6C 阻塞项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id, { title: '阻塞工单' })

    const first = createWorkOrderBlocker(store, {
      orderId,
      sourceEventId: 'm6c-blocker-event-1',
      kind: 'coverage_gap',
      reason: '注册证据未齐',
      criterionIds: ['regs'],
      decideBy: '2026-12-16T00:00:00.000Z',
      nextCheck: '2026-12-18T00:00:00.000Z'
    })
    const merged = createWorkOrderBlocker(store, {
      orderId,
      sourceEventId: 'm6c-blocker-event-2',
      kind: 'coverage_gap',
      reason: '注册证据未齐',
      criterionIds: ['regs'],
      nextCheck: '2026-12-18T00:00:00.000Z'
    })
    expect(merged.merged).toBe(true)
    const manual = createWorkOrderBlocker(store, {
      orderId,
      sourceEventId: 'm6c-blocker-event-3',
      kind: 'manual',
      reason: '供应商选择待 CEO 决定',
      nextCheck: '2026-12-19T00:00:00.000Z'
    })

    const view = getCeoInbox(store, project.id, { now: NOW })
    const blockers = view.items.filter((item) => item.kind === 'blocker')
    expect(blockers).toHaveLength(2)
    const withDecision = blockers.find((item) => item.reasonCode === 'blocker:' + first.blocker.id)!
    expect(withDecision).toMatchObject({
      kind: 'blocker',
      owner: 'manager-1',
      dueAt: '2026-12-16T00:00:00.000Z',
      dueBasis: 'blocker_decide_by',
      overdue: true,
      nextCheckAt: '2026-12-18T00:00:00.000Z',
      actionTarget: {
        view: 'work_order_detail',
        orderId,
        focusKind: 'blocker',
        focusId: first.blocker.id,
        directAction: 'resolve_blocker'
      }
    })
    expect(withDecision.reason).toBe('注册证据未齐')
    expect(withDecision.sources).toHaveLength(1)
    expect(withDecision.sources[0].sourceEventIds).toEqual(
      expect.arrayContaining(['m6c-blocker-event-1', 'm6c-blocker-event-2'])
    )
    expect(withDecision.sourceVersion).toBe('blocker:' + first.blocker.id + ':' + merged.blocker.updatedAt)

    const nextCheckOnly = blockers.find((item) => item.reasonCode === 'blocker:' + manual.blocker.id)!
    expect(nextCheckOnly).toMatchObject({
      dueAt: '2026-12-19T00:00:00.000Z',
      dueBasis: 'blocker_next_check',
      overdue: false,
      reason: '供应商选择待 CEO 决定'
    })
    expect(nextCheckOnly.sources[0].sourceEventIds).toEqual(['m6c-blocker-event-3'])
  })

  it('in_review 验收待办与逾期合并；争议与待复核进入 acceptance；签收后从收件箱消失', () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6C 验收项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id, { title: '验收中的工单', deadline: PAST })
    submitPassedEvidence(store, orderId)
    const beforeReview = getWorkOrder(store, orderId)!
    startOrderReview(store, { orderId, expectedRevision: beforeReview.revision, actor: 'manager-1' })

    let view = getCeoInbox(store, project.id, { now: NOW })
    let acceptance = view.items.find(
      (item) => item.orderId === orderId && item.reasonCode === 'acceptance_in_review'
    )!
    expect(acceptance).toBeTruthy()
    expect(acceptance.kind).toBe('acceptance')
    expect(acceptance.overdue).toBe(true)
    expect(acceptance.dueAt).toBe(PAST)
    expect(acceptance.sources.map((source) => source.kind).sort()).toEqual([
      'acceptance_in_review',
      'acceptance_overdue'
    ])
    expect(acceptance.actionTarget.directAction).toBe('close_acceptance')
    expect(view.items.some((item) => item.orderId === orderId && item.reasonCode === 'deadline_overdue')).toBe(
      false
    )

    const dispute = raiseWorkOrderDispute(store, {
      orderId,
      criterionId: 'regs',
      statement: '注册数存在重复计数',
      raisedBy: 'ceo-1'
    })
    view = getCeoInbox(store, project.id, { now: NOW })
    const disputeItem = view.items.find(
      (item) => item.orderId === orderId && item.reasonCode === 'acceptance_dispute'
    )!
    expect(disputeItem.kind).toBe('acceptance')
    expect(disputeItem.reason).toContain('注册数存在重复计数')
    expect(disputeItem.sources.map((source) => source.id)).toEqual([dispute.id])

    resolveWorkOrderDispute(store, { disputeId: dispute.id, resolvedBy: 'ceo-1', resolution: '已重新去重' })
    const inReview = getWorkOrder(store, orderId)!
    closeOrder(store, {
      orderId,
      expectedRevision: inReview.revision,
      actor: 'ceo-1',
      signedBy: 'ceo-1',
      checks: { permissionsVerified: true, costsVerified: true }
    })
    view = getCeoInbox(store, project.id, { now: NOW })
    expect(view.items.some((item) => item.orderId === orderId)).toBe(false)

    const evidence = listWorkOrderEvidence(store, orderId, { baselineVersion: 1 })
    const regsEvidence = evidence.find((item) => item.criterionId === 'regs')!
    revokeWorkOrderEvidence(store, {
      evidenceId: regsEvidence.id,
      actor: 'ceo-1',
      reason: '复核发现口径问题'
    })
    view = getCeoInbox(store, project.id, { now: NOW })
    const needsReview = view.items.find(
      (item) => item.orderId === orderId && item.reasonCode === 'acceptance_needs_review'
    )!
    expect(needsReview).toBeTruthy()
    expect(needsReview.kind).toBe('acceptance')
    expect(needsReview.reason).toContain('签收结论待复核')
    expect(needsReview.sources.length).toBeGreaterThan(0)
    expect(needsReview.sources.every((source) => source.kind === 'acceptance_needs_review')).toBe(true)
    expect(needsReview.overdue).toBe(true)
  })

  it('needs_manual 的 work_order_recheck 复审失败进入 risk 并合并；完成通知不算人工待办', () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6C 复审项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id, { title: '复审失败工单' })
    const revision = getWorkOrder(store, orderId)!.revision

    const event1 = 'work_order_recheck:' + orderId + ':m6c-1'
    const event2 = 'work_order_recheck:' + orderId + ':m6c-2'
    for (const [eventId, at] of [
      [event1, '2026-12-16T01:00:00.000Z'],
      [event2, '2026-12-16T02:00:00.000Z']
    ] as const) {
      enqueueManagerEvent(
        store,
        project.id,
        { eventId, type: 'work_order_recheck', ref: orderId, occurredAt: at, stateVersion: revision },
        { orderId, baselineVersion: 1, reasons: ['等待复查'] },
        at
      )
    }
    const claim1 = claimManagerEvents(store, project.id, [event1], 'm6c-turn-1', { at: NOW })
    failManagerEvents(store, project.id, claim1, { error: '模型返回异常', at: NOW, manual: true })
    const claim2 = claimManagerEvents(store, project.id, [event2], 'm6c-turn-2', { at: NOW })
    failManagerEvents(store, project.id, claim2, { error: '解析失败', at: NOW, manual: true })
    expect(getManagerEvent(store, event1)!.status).toBe('needs_manual')
    expect(getManagerEvent(store, event2)!.status).toBe('needs_manual')

    const view = getCeoInbox(store, project.id, { now: NOW })
    const recheckItems = view.items.filter((item) => item.reasonCode === 'recheck_failed')
    expect(recheckItems).toHaveLength(1)
    const recheck = recheckItems[0]
    expect(recheck.kind).toBe('risk')
    expect(recheck.sources).toHaveLength(2)
    expect(recheck.sources.map((source) => source.id).sort()).toEqual([event1, event2].sort())
    expect(recheck.reason).toContain('模型返回异常')
    expect(recheck.reason).toContain('解析失败')
    // 两个事件焦点不同 → focusKind 置空；不是可复用写操作。
    expect(recheck.actionTarget.focusKind).toBeNull()
    expect(recheck.actionTarget.directAction).toBeNull()
    expect(recheck.overdue).toBe(true)
    expect(recheck.sources.every((source) => source.kind === 'recheck_failed')).toBe(true)

    // 完成通知（processed 的 task_review_ready）不是人工待办；pending 的复查事件也不在收件箱里。
    const completedId = 'task_review_ready:m6c-task:1'
    enqueueManagerEvent(
      store,
      project.id,
      { eventId: completedId, type: 'task_review_ready', ref: 'm6c-task', occurredAt: NOW, stateVersion: 1 },
      { title: '完成通知' },
      NOW
    )
    const completedClaim = claimManagerEvents(store, project.id, [completedId], 'm6c-turn-3', { at: NOW })
    completeManagerEvents(store, project.id, completedClaim, NOW)
    expect(getManagerEvent(store, completedId)!.status).toBe('processed')

    const pendingId = 'work_order_recheck:' + orderId + ':pending'
    enqueueManagerEvent(
      store,
      project.id,
      { eventId: pendingId, type: 'work_order_recheck', ref: orderId, occurredAt: NOW, stateVersion: revision },
      { orderId, baselineVersion: 1 },
      NOW
    )

    const after = getCeoInbox(store, project.id, { now: NOW })
    const sourceEventIds = after.items.flatMap((item) => item.sources.flatMap((source) => source.sourceEventIds))
    expect(sourceEventIds).not.toContain(completedId)
    expect(sourceEventIds).not.toContain(pendingId)
    expect(after.items.filter((item) => item.reasonCode === 'recheck_failed')[0].sources).toHaveLength(2)
  })

  it('已读：只写 app_settings，不改变 unresolved；version 改变后重新未读；IPC markInboxRead 生效', async () => {
    const runtime = makeRuntime()
    const store = runtime.store
    const project = store.createProject({ name: 'M6C 已读项目', category: 'SaaS' })
    const orderId = makeActiveOrder(store, project.id, { title: '已读测试工单' })

    const beforeRes = await runtime.handleRequest({
      id: 'm6c-read-before',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX,
      params: { projectId: project.id }
    })
    expect(beforeRes.ok).toBe(true)
    const before = beforeRes.result as CeoInboxView
    expect(before.items.length).toBeGreaterThan(0)
    const item = before.items.find((entry) => entry.reasonCode === 'coverage_gap')!
    expect(item).toBeTruthy()
    expect(item.read).toBe(false)
    expect(item.readAt).toBeNull()
    expect(item.status).toBe('unresolved')

    const markRes = await runtime.handleRequest({
      id: 'm6c-read-mark',
      method: IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ,
      params: { projectId: project.id, itemIds: [item.id] }
    })
    expect(markRes.ok).toBe(true)
    const after = markRes.result as CeoInboxView
    const readItem = after.items.find((entry) => entry.id === item.id)!
    expect(readItem).toMatchObject({ read: true, status: 'unresolved', kind: 'risk' })
    expect(typeof readItem.readAt).toBe('string')
    expect(after.items).toHaveLength(before.items.length)
    expect(after.counts.unread).toBe(before.counts.unread - 1)
    expect(after.counts.total).toBe(before.counts.total)

    // 已读状态写在 app_settings，没有 work-order 事实被写；未解决事项仍在默认视图。
    const row = store.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(ceoInboxReadSettingsKey(project.id)) as { value: string } | undefined
    expect(row).toBeTruthy()
    expect(JSON.parse(row!.value).entries[item.id]).toBe(readItem.readAt)

    const fresh = getCeoInbox(store, project.id, { now: NOW })
    expect(fresh.items.find((entry) => entry.id === item.id)).toMatchObject({
      read: true,
      status: 'unresolved'
    })
    const unreadOnly = getCeoInbox(store, project.id, { now: NOW, unreadOnly: true })
    expect(unreadOnly.items.some((entry) => entry.id === item.id)).toBe(false)
    const riskOnly = getCeoInbox(store, project.id, { now: NOW, kind: 'risk' })
    expect(riskOnly.items.length).toBeGreaterThan(0)
    expect(riskOnly.items.every((entry) => entry.kind === 'risk')).toBe(true)

    // 工单版本变化后 sourceVersion 变化 → 新 id，未读；旧 id 不允许再标记。
    const order = getWorkOrder(store, orderId)!
    transitionWorkOrder(store, {
      orderId,
      expectedRevision: order.revision,
      action: 'pause',
      reason: '等待 CEO 决策'
    })
    const afterVersion = getCeoInbox(store, project.id, { now: NOW })
    const newItem = afterVersion.items.find((entry) => entry.reasonCode === 'coverage_gap')!
    expect(newItem.id).not.toBe(item.id)
    expect(newItem.read).toBe(false)
    expect(() => markCeoInboxRead(store, { projectId: project.id, itemIds: [item.id] })).toThrow(
      '收件箱条目不存在'
    )
  })
})
