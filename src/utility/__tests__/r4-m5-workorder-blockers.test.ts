/**
 * M5-D（PM-09–PM-11）阻塞、Manager 确定性复查、多上游与关键路径测试。
 * 覆盖：sourceEventId 幂等与同条件合并、无证据关闭拒绝、关闭重算、重复事件合并、
 * 取消级联缺口 → blocker、非关键失败不阻塞其它就绪任务、nextCheck 到期与再次到期。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task } from '../../shared/contracts'
import {
  WORK_ORDER_BLOCKER_ERROR_CODES as BC,
  WorkOrderBlockerError,
  type WorkOrderBlocker,
  type WorkOrderRecheckInput
} from '../../shared/work-order-blockers-contracts'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { analyzeWorkOrderCriticalPath } from '../work-order-critical-path'
import { planWorkOrderRecheck } from '../work-order-recheck'
import { AdeStore } from '../db/store'
import {
  closeWorkOrderBlocker,
  createWorkOrderBlocker,
  getWorkOrderBlocker,
  getWorkOrderBlockedConditionState,
  listWorkOrderBlockers,
  updateWorkOrderBlocker
} from '../db/work-order-blockers'
import {
  collectWorkOrderRecheckState,
  getWorkOrderRecheckRun,
  runWorkOrderRecheck
} from '../db/work-order-recheck'
import { ingestWorkOrderMetricObservation, submitWorkOrderEvidence } from '../db/work-order-acceptance'
import { claimManagerEvents, failManagerEvents, getManagerEvent } from '../db/manager-events'
import {
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'

const NOW = '2026-12-17T04:00:00.000Z'
let dir: string
let dbPath: string
let store: AdeStore
let projectId: string
let requestSeq = 0

beforeEach(() => {
  requestSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'tk-money-m5d-blockers-'))
  dbPath = join(dir, 'ade.sqlite')
  store = new AdeStore(dbPath)
  projectId = store.createProject({ name: 'M5-D 阻塞项目', category: 'SaaS' }).id
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function registeredCriterion(): WorkOrderCriterion {
  return {
    id: 'registered',
    statement: '14 天内获得 100 名可归因的新注册用户',
    required: true,
    method: '注册后台按账号去重导出并核对活动码',
    scope: '指定渠道，14 天',
    source: '注册后台',
    target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
    window: null,
    verifier: 'growth_analyst'
  }
}

function materialCriterion(): WorkOrderCriterion {
  return {
    id: 'material',
    statement: '至少 3 份素材通过审核',
    required: true,
    method: '素材审核记录与内容哈希',
    scope: '本轮活动素材',
    source: '素材库',
    target: { kind: 'artifact', deliverable: '3 份已审核素材' },
    window: null,
    verifier: 'creative'
  }
}

function baseContent(criteria: WorkOrderCriterion[]): WorkOrderProposalContent {
  return {
    title: 'WO-BLK-001 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: 'plan-blk-1',
    originalRef: { quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。', sourceKind: 'chat', sourceId: 'msg-blk-1' },
    intent: { summary: '14 天内通过指定渠道获得 100 名可归因新注册用户。', expectedOutcome: '100 名去重注册用户' },
    constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零' }],
    criteria,
    deadline: '2026-12-31T23:59:59.000Z',
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: [],
    notes: null
  }
}

function makeActiveOrder(criteria: WorkOrderCriterion[] = [registeredCriterion()]) {
  const created = createWorkOrderProposal(store, { projectId, content: baseContent(criteria) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: submitted.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'blk-confirm-' + requestSeq,
    actor: 'ceo-1'
  })
  return getWorkOrder(store, created.order.id)!
}

function makeTask(title: string, extra: Partial<CreateTaskInput> = {}): Task {
  return store.createTask({ projectId, title, agentRole: 'growth_analyst', ...extra })
}

function linkTo(orderId: string, taskId: string, criterionIds: string[], extra: Record<string, unknown> = {}) {
  return linkTask(store, { taskId, orderId, purpose: 'direct', criterionIds, ...extra })
}

function expectBlockerError(fn: () => unknown): WorkOrderBlockerError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(WorkOrderBlockerError)
    return err as WorkOrderBlockerError
  }
  throw new Error('expected a WorkOrderBlockerError but the call succeeded')
}

function failTask(taskId: string): void {
  store.transitionTask({ taskId, toStatus: 'failed', actor: 'worker', reason: '上游采集失败' })
}

describe('M5-D PM-09 Blocker 持久化', () => {
  it('sourceEventId 幂等：重复不新建；同一 mergeKey 的新事件合并且不新增行', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    const base = {
      orderId: order.id,
      kind: 'task_failed' as const,
      reason: '采集任务失败',
      criterionIds: ['registered'],
      taskIds: [task.id],
      nextCheck: NOW,
      mergeKey: 'cond:registered',
      facts: [{ code: 'TASK_FAILED', message: '任务 failed', taskId: task.id }],
      alternatives: [{ id: 'retry:' + task.id, kind: 'retry' as const, label: '重试', detail: '按原契约重试' }]
    }
    const created = createWorkOrderBlocker(store, { ...base, sourceEventId: 'evt-1' })
    expect(created.inserted).toBe(true)
    expect(created.blocker.sourceEventId).toBe('evt-1')
    expect(created.blocker.state).toBe('open')
    expect(created.blocker.owner).toBe('manager-1')
    expect(created.blocker.sourceEventIds).toEqual(['evt-1'])

    const replay = createWorkOrderBlocker(store, { ...base, sourceEventId: 'evt-1' })
    expect(replay.inserted).toBe(false)
    expect(replay.duplicateSourceEvent).toBe(true)
    expect(replay.blocker.id).toBe(created.blocker.id)
    expect(listWorkOrderBlockers(store, { orderId: order.id })).toHaveLength(1)

    const merged = createWorkOrderBlocker(store, {
      ...base,
      sourceEventId: 'evt-2',
      kind: 'coverage_gap',
      reason: '同一条件的覆盖缺口',
      facts: [{ code: 'COVERAGE_GAP', message: 'registered 成为缺口', criterionId: 'registered' }]
    })
    expect(merged.inserted).toBe(false)
    expect(merged.merged).toBe(true)
    expect(merged.blocker.id).toBe(created.blocker.id)
    expect(merged.blocker.sourceEventId).toBe('evt-1')
    expect(merged.blocker.sourceEventIds).toEqual(['evt-1', 'evt-2'])
    expect(merged.blocker.facts).toHaveLength(2)
    expect(listWorkOrderBlockers(store, { orderId: order.id })).toHaveLength(1)

    // update 仍可改 owner / nextCheck，但不会改变已经关闭的 blocker。
    const updated = updateWorkOrderBlocker(store, {
      blockerId: created.blocker.id,
      owner: 'manager-2',
      nextCheck: '2026-12-18T04:00:00.000Z',
      actor: 'manager-1',
      at: NOW
    })
    expect(updated.owner).toBe('manager-2')
    expect(updated.nextCheck).toBe('2026-12-18T04:00:00.000Z')
  })

  it('无处理证据关闭被拒绝；仍有缺口用 coverage 也不能关闭；blocker 保持 open', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    failTask(task.id)
    expect(getWorkOrderBlockedConditionState(store, order.id, { at: NOW })!.gapCriterionIds).toContain('registered')
    const created = createWorkOrderBlocker(store, {
      orderId: order.id,
      sourceEventId: 'evt-no-evidence',
      kind: 'task_failed',
      reason: '采集任务失败',
      criterionIds: ['registered'],
      taskIds: [task.id],
      nextCheck: NOW,
      mergeKey: 'cond:registered'
    })

    const missing = expectBlockerError(() => closeWorkOrderBlocker(store, {
      blockerId: created.blocker.id, resolutionKind: 'evidence', resolutionRef: '   ', at: NOW
    }))
    expect(missing.code).toBe(BC.RESOLUTION_REQUIRED)

    const fake = expectBlockerError(() => closeWorkOrderBlocker(store, {
      blockerId: created.blocker.id, resolutionKind: 'evidence', resolutionRef: 'no-such-evidence', at: NOW
    }))
    expect(fake.code).toBe(BC.RESOLUTION_INVALID)

    const gap = expectBlockerError(() => closeWorkOrderBlocker(store, {
      blockerId: created.blocker.id, resolutionKind: 'coverage', resolutionRef: 'some-plan-ref', at: NOW
    }))
    expect(gap.code).toBe(BC.GAP_REMAINS)
    expect(gap.details.remainingGapCriterionIds).toEqual(['registered'])
    expect(getWorkOrderBlocker(store, created.blocker.id)!.state).toBe('open')
  })

  it('提交有效证据后关闭 blocker：关闭时重算受影响条件，receipt 给出通过与剩余缺口', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    failTask(task.id)
    // M5-E：失败写入已自动落 blocker；显式调用只重放同一份确定性计划（幂等）。
    const autoBlockers = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })
    expect(autoBlockers).toHaveLength(1)
    const blocker = autoBlockers[0]
    const replay = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(replay.blockersCreated).toHaveLength(0)
    expect(replay.eventsEnqueued).toHaveLength(0)
    expect(blocker.criterionIds).toEqual(['registered'])
    expect(blocker.kind).toBe('task_failed')
    expect(blocker.alternatives.length).toBeGreaterThan(0)
    expect(Number.isFinite(Date.parse(blocker.nextCheck))).toBe(true)

    const submitted = submitWorkOrderEvidence(store, {
      orderId: order.id,
      criterionId: 'registered',
      sourceEventKey: 'blk-close-evidence',
      observedAt: NOW,
      submittedBy: 'growth_analyst',
      actualValue: 120
    })
    const receipt = closeWorkOrderBlocker(store, {
      blockerId: blocker.id,
      resolutionKind: 'evidence',
      resolutionRef: submitted.evidence.id,
      actor: 'manager-1',
      at: NOW,
      note: '已用有效注册数据证据验证'
    })
    expect(receipt.blocker.state).toBe('resolved')
    expect(receipt.blocker.resolutionRef).toBe(submitted.evidence.id)
    expect(receipt.blocker.resolutionKind).toBe('evidence')
    expect(receipt.blocker.resolvedBy).toBe('manager-1')
    expect(receipt.remainingGapCriterionIds).toEqual([])
    expect(receipt.affectedCriterionIds).toEqual(['registered'])
    expect(receipt.affectedTaskIds).toEqual(blocker.taskIds)
    const coverage = receipt.coverage.criteria.find((item) => item.criterionId === 'registered')!
    expect(coverage.status).toBe('verified')
    expect(receipt.evaluation.results.find((item) => item.criterionId === 'registered')!.status).toBe('passed')
    expect(receipt.blocker.resolution).toMatchObject({ resolutionKind: 'evidence', resolutionRef: submitted.evidence.id })
    // 已关闭的 blocker 不能被 update 或再次 close。
    expect(expectBlockerError(() => updateWorkOrderBlocker(store, { blockerId: blocker.id, owner: 'x' })).code).toBe(BC.ALREADY_RESOLVED)
    expect(expectBlockerError(() => closeWorkOrderBlocker(store, {
      blockerId: blocker.id, resolutionKind: 'evidence', resolutionRef: submitted.evidence.id, at: NOW
    })).code).toBe(BC.ALREADY_RESOLVED)
  })

  it('同项目的另一工单不会收到本任务的失败；恢复后再次失败会生成新事件', () => {
    const order = makeActiveOrder()
    const otherOrder = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    failTask(task.id)
    const other = runWorkOrderRecheck(store, { orderId: otherOrder.id, now: NOW })
    expect(other.plan.checks.some(check => check.taskIds.includes(task.id))).toBe(false)
    const eventCount = () => store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'work_order_recheck' AND ref = ?").get(order.id)!.n
    expect(eventCount()).toBe(1)
    store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'manager', reason: '重试' })
    failTask(task.id)
    expect(eventCount()).toBe(2)
    runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(eventCount()).toBe(2)
  })

  it('工单外的上游仍参与就绪判定', () => {
    const order = makeActiveOrder()
    const parent = makeTask('项目共享上游')
    const child = makeTask('等待上游交付', { parentTaskId: parent.id })
    linkTo(order.id, child.id, ['registered'])
    const { plan } = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(plan.coverage.waitingTaskIds).toEqual([child.id])
    expect(plan.coverage.taskAvailability.map(entry => entry.taskId)).toEqual([child.id])
  })

  it('复查：两次运行相同状态只入队一条 manager_events；同条件 task_failed + gap 两条检查合并成一个事件', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    failTask(task.id)
    // M5-E：失败写入自动生成一条事件 + 一条合并 blocker；显式复查重放同一状态。
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'work_order_recheck'").get() as Record<string, unknown>).n).toBe(1)
    const first = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(first.plan.checks.map((check) => check.kind).sort()).toEqual(['coverage_gap', 'task_failed'])
    expect(first.plan.checks).toHaveLength(2)
    expect(first.plan.events).toHaveLength(1)
    expect(first.plan.mergedEventKeys).toHaveLength(1)
    expect(first.plan.checks.every((check) => check.mergeKey === 'criterion:registered' || check.mergeKey === order.id + ':criterion:registered')).toBe(true)
    expect(first.eventsEnqueued).toHaveLength(0)
    expect(first.blockersCreated).toHaveLength(0)
    expect(first.blockersMerged).toHaveLength(0)
    expect(first.duplicateSourceEvents).toHaveLength(2)
    expect(first.plan.requiresModel).toBe(true)

    const events = store.db.prepare("SELECT event_id, type, ref, payload_json FROM manager_events WHERE type = 'work_order_recheck'").all() as Array<Record<string, unknown>>
    expect(events).toHaveLength(1)
    expect(String(events[0].ref)).toBe(order.id)
    expect(JSON.parse(String(events[0].payload_json))).toMatchObject({ orderId: order.id, checkKeys: expect.arrayContaining(['task_failed:' + task.id, 'gap:registered']) })

    const second = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(second.eventsEnqueued).toHaveLength(0)
    expect(second.plan.newEventKeys).toHaveLength(0)
    expect(second.plan.mergedEventKeys).toEqual(first.plan.mergedEventKeys)
    expect(second.blockersCreated).toHaveLength(0)
    expect(second.blockersMerged).toHaveLength(0)
    expect(second.duplicateSourceEvents).toHaveLength(2)
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'work_order_recheck'").get() as Record<string, unknown>).n).toBe(1)
    expect(listWorkOrderBlockers(store, { orderId: order.id })).toHaveLength(1)
    // 自动触发 1 次 + 两次显式重放 = 3。
    expect(getWorkOrderRecheckRun(store, order.id)?.runCount).toBe(3)
  })
})

describe('M5-D PM-10 Manager 确定性复查', () => {
  it('取消级联缺口 → cancellation_gap blocker：条件、责任人、替代方案、复查时间与受影响任务', () => {
    const order = makeActiveOrder([registeredCriterion(), materialCriterion()])
    const collect = makeTask('采集注册数据')
    const child = makeTask('整理采集结果', { parentTaskId: collect.id })
    const materialTask = makeTask('整理审核素材')
    const unrelated = makeTask('不相关的独立任务')
    linkTo(order.id, collect.id, ['registered'])
    linkTo(order.id, materialTask.id, ['material'])
    store.transitionTask({ taskId: collect.id, toStatus: 'cancelled', actor: 'manager-1', reason: '取消采集分支' })

    // M5-E：取消写入已自动落 blocker；显式复查只重放同一份确定性计划。
    const blocker = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })
      .find((item) => item.criterionIds.includes('registered'))
    expect(blocker).toBeTruthy()
    const run = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(blocker!.kind).toBe('cancellation_gap')
    expect(blocker!.owner).toBe('manager-1')
    expect(blocker!.taskIds).toEqual(expect.arrayContaining([collect.id]))
    expect(blocker!.taskIds).not.toContain(child.id)
    expect(blocker!.taskIds).not.toContain(materialTask.id)
    expect(blocker!.alternatives.length).toBeGreaterThan(0)
    expect(blocker!.alternatives.some((item) => item.kind === 'replan')).toBe(true)
    expect(blocker!.alternatives.some((item) => item.kind === 'request_decision' && item.requiresApproval === true)).toBe(true)
    expect(Number.isFinite(Date.parse(blocker!.nextCheck))).toBe(true)
    expect(blocker!.facts.some((fact) => fact.code === 'CANCELLATION_GAP')).toBe(true)
    expect(run.plan.affectedCriterionIds).toContain('registered')
    expect(run.plan.affectedCriterionIds).not.toContain('material')
    expect(run.plan.readyTaskIds).toContain(materialTask.id)
    expect(run.plan.readyTaskIds).not.toContain(unrelated.id)
    expect(run.plan.readyTaskIds).not.toContain(collect.id)
    expect(run.plan.coverage.readyTaskIds).toEqual(expect.arrayContaining([materialTask.id]))
    expect(run.eventsEnqueued).toHaveLength(0)
  })

  it('非关键分支失败不阻塞其它无依赖且就绪的任务 (AT-08)；受影响条件与无关条件隔离', () => {
    const order = makeActiveOrder([registeredCriterion(), materialCriterion()])
    const failed = makeTask('采集注册数据')
    const independent = makeTask('整理审核素材')
    const unrelated = makeTask('独立撰写广告文案')
    linkTo(order.id, failed.id, ['registered'])
    linkTo(order.id, independent.id, ['material'])
    failTask(failed.id)

    const run = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(run.plan.affectedCriterionIds).toEqual(['registered'])
    expect(run.plan.coverage.gapCriterionIds).toEqual(['registered'])
    expect(run.plan.readyTaskIds).toEqual(expect.arrayContaining([independent.id]))
    expect(run.plan.readyTaskIds).not.toContain(unrelated.id)
    expect(run.plan.readyTaskIds).not.toContain(failed.id)
    // 自动触发已落 blocker；显式复查幂等，不再新建。
    expect(run.blockersCreated).toHaveLength(0)
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })[0]!.criterionIds).toEqual(['registered'])
    const material = run.plan.coverage.criteria.find((item) => item.criterionId === 'material')!
    expect(material.gap).toBe(false)
    expect(material.status).toBe('covered')
    expect(store.getTask(independent.id)!.status).toBe('todo')
    expect(store.getTask(unrelated.id)!.status).toBe('todo')
  })

  it('nextCheck 到期产生 recheck_due 检查并推进；下一周期到期产生新的 eventKey；taskLink reviewAt 到期也触发', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    const created = createWorkOrderBlocker(store, {
      orderId: order.id,
      sourceEventId: 'evt-due',
      kind: 'manual',
      reason: '等待人工确认',
      criterionIds: ['registered'],
      taskIds: [task.id],
      nextCheck: '2026-12-17T03:00:00.000Z',
      mergeKey: 'cond:registered'
    })
    const dueState = collectWorkOrderRecheckStateForTest(order.id)
    expect(dueState).toBeTruthy()
    const dueCheck = dueState!.openBlockers!.find((blocker) => blocker.id === created.blocker.id)!
    expect(Number(Date.parse(dueCheck.nextCheck))).toBeLessThanOrEqual(Date.parse(NOW))
    const duePlan = planWorkOrderRecheck(dueState!)
    const check = duePlan.checks.find((item) => item.checkKey.startsWith('blocker_due:' + created.blocker.id))!
    expect(check).toBeTruthy()
    expect(check.kind).toBe('recheck_due')
    expect(check.createsBlocker).toBe(false)
    expect(duePlan.newEventKeys).toContain(check.eventKey)

    const run1 = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(run1.advancedNextChecks).toHaveLength(1)
    expect(run1.advancedNextChecks[0].previousNextCheck).toBe('2026-12-17T03:00:00.000Z')
    const after = getWorkOrderBlocker(store, created.blocker.id)!
    expect(after.nextCheck).toBe(run1.advancedNextChecks[0].nextCheck)
    expect(Date.parse(after.nextCheck)).toBeGreaterThan(Date.parse(NOW))
    expect(run1.eventsEnqueued).toHaveLength(1)
    const firstEventKey = run1.eventsEnqueued[0]

    const run2 = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(run2.plan.checks.some((item) => item.kind === 'recheck_due')).toBe(false)
    expect(run2.eventsEnqueued).toHaveLength(0)

    const nextNow = after.nextCheck
    const run3 = runWorkOrderRecheck(store, { orderId: order.id, now: nextNow })
    expect(run3.plan.checks.some((item) => item.kind === 'recheck_due')).toBe(true)
    expect(run3.eventsEnqueued.length).toBeGreaterThan(0)
    expect(run3.eventsEnqueued[0]).not.toBe(firstEventKey)
    expect(run3.advancedNextChecks).toHaveLength(1)

    // taskLink 的约定 reviewAt 到期同样产生 recheck_due 检查。
    const task2 = makeTask('有复查约定的素材任务')
    linkTo(order.id, task2.id, ['registered'], { reviewAt: '2026-12-16T00:00:00.000Z' })
    const withLinkDue = collectWorkOrderRecheckStateForTest(order.id, nextNow)
    const linkCheck = planWorkOrderRecheck({ ...withLinkDue!, now: nextNow }).checks
      .find((item) => item.checkKey.startsWith('link_review_due:'))
    expect(linkCheck).toBeTruthy()
    expect(linkCheck!.taskIds).toContain(task2.id)
  })

  it('无有效处理：work_order_recheck 事件走既有 manager_events 重试 → needs_manual，事件不丢、不重复建', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    failTask(task.id)
    // M5-E：失败写入已自动入队一条 work_order_recheck 事件。
    const autoRows = store.db.prepare("SELECT event_id FROM manager_events WHERE type = 'work_order_recheck' AND ref = ?").all(order.id) as Array<Record<string, unknown>>
    expect(autoRows).toHaveLength(1)
    const eventId = String(autoRows[0].event_id)
    expect(getManagerEvent(store, eventId)!.type).toBe('work_order_recheck')
    const run = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(run.eventsEnqueued).toHaveLength(0)

    const claims1 = claimManagerEvents(store, projectId, [eventId], 'turn-1', { at: NOW })
    expect(claims1).toHaveLength(1)
    const failed1 = failManagerEvents(store, projectId, claims1, { error: '模型没有给出有效处理', at: NOW, maxAttempts: 2 })
    expect(failed1.rescheduled).toHaveLength(1)
    expect(failed1.rescheduled[0].eventId).toBe(eventId)
    const nextAt = failed1.rescheduled[0].nextAttemptAt
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')

    const claims2 = claimManagerEvents(store, projectId, [eventId], 'turn-2', { at: nextAt })
    expect(claims2).toHaveLength(1)
    const failed2 = failManagerEvents(store, projectId, claims2, { error: '仍无有效处理', at: nextAt, maxAttempts: 2 })
    expect(failed2.needsManual).toContain(eventId)
    const manual = getManagerEvent(store, eventId)!
    expect(manual.status).toBe('needs_manual')
    expect(manual.attemptCount).toBe(2)
    expect(manual.lastError).toContain('仍无有效处理')

    // 事件仍在，复查不会重复入队；blocker 也仍是 open。
    const again = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(again.eventsEnqueued).toHaveLength(0)
    expect(again.plan.newEventKeys).toHaveLength(0)
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })).toHaveLength(1)
  })

  it('证据失效待复核、数据更新、交付退回与宿主信号都产生检查（纯函数输入）', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    const state = collectWorkOrderRecheckStateForTest(order.id)!
    expect(state).toBeTruthy()
    expect(planWorkOrderRecheck(state).expectedChecks).toEqual([])

    const revoked: WorkOrderRecheckInput = {
      ...state,
      evidenceReviews: [{ id: 'rev-1', code: 'evidence_revoked', criterionId: 'registered', evidenceId: 'ev-1' }]
    }
    const revokedPlan = planWorkOrderRecheck(revoked)
    expect(revokedPlan.checks.some((item) => item.kind === 'evidence_invalidated' && item.criterionIds.includes('registered'))).toBe(true)

    const rejected: WorkOrderRecheckInput = {
      ...state,
      tasks: state.tasks.map((item) => item.id === task.id ? { ...item, status: 'todo', reviewFeedback: '来源不足，退回补做' } : item)
    }
    const rejectedPlan = planWorkOrderRecheck(rejected)
    const deliveryCheck = rejectedPlan.checks.find((item) => item.kind === 'delivery_rejected')!
    expect(deliveryCheck).toBeTruthy()
    expect(deliveryCheck.reason).toContain('来源不足，退回补做')

    // 数据更新：新归因观察出现后，下一次复查出现 data_updated 检查。
    ingestWorkOrderMetricObservation(store, {
      projectId,
      sourceEventKey: 'obs-blk-1',
      metricKey: 'registrations',
      value: 32,
      unit: '人',
      observedAt: NOW,
      source: 'manual',
      orderId: order.id,
      criterionId: 'registered'
    })
    const withData = collectWorkOrderRecheckStateForTest(order.id)
    expect(withData!.observations!.length).toBe(1)
    expect(planWorkOrderRecheck(withData!).checks.some((item) => item.kind === 'data_updated')).toBe(true)

    const withSignal = planWorkOrderRecheck({
      ...state,
      signals: [{ sourceEventId: 'delivery-rejected-9', kind: 'delivery_rejected', taskId: task.id, criterionIds: ['registered'], reason: '交付退回' }]
    })
    expect(withSignal.checks.some((item) => item.kind === 'delivery_rejected')).toBe(true)
  })

  it('数据更新使 data_updated blocker 落库并入队；事件 payload 带受影响条件', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id, ['registered'])
    ingestWorkOrderMetricObservation(store, {
      projectId, sourceEventKey: 'obs-blk-2', metricKey: 'registrations', value: 32, unit: '人',
      observedAt: NOW, source: 'manual', orderId: order.id, criterionId: 'registered'
    })
    const run = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    const dataBlocker = run.blockersCreated.find((item) => item.kind === 'data_updated')
    expect(dataBlocker).toBeTruthy()
    expect(dataBlocker!.criterionIds).toEqual(['registered'])
    expect(run.eventsEnqueued.length).toBeGreaterThan(0)
    // 同一观察重复跑不会重复建 blocker / 事件。
    const again = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(again.blockersCreated).toHaveLength(0)
    expect(again.eventsEnqueued).toHaveLength(0)
  })
})

describe('M5-D PM-11 多上游 / 关键路径（纯函数）', () => {
  it('共享上游进入 sharedUpstreamTaskIds；多可行路径进入 multiUpstreamCriterionIds；无时长估时 durationKnown=false', () => {
    const order = makeActiveOrder([registeredCriterion(), materialCriterion()])
    const shared = makeTask('共享调研上游', { estimatedCostUsd: 0 })
    const directA = makeTask('注册直接任务 A', { estimatedCostUsd: 0 })
    const directA2 = makeTask('注册直接任务 A2', { estimatedCostUsd: 0 })
    const directB = makeTask('素材直接任务 B')
    linkTo(order.id, directA.id, ['registered'])
    linkTo(order.id, directA2.id, ['registered'])
    linkTo(order.id, directB.id, ['material'])
    linkTask(store, {
      taskId: shared.id, orderId: order.id, purpose: 'support',
      supports: [directA.id, directB.id], purposeNote: '共享调研上游'
    })
    const state = collectWorkOrderRecheckStateForTest(order.id)!
    const input = {
      orderId: order.id,
      projectId,
      baselineVersion: order.baselineVersion,
      ownerId: order.ownerId,
      deadline: '2026-12-31T23:59:59.000Z',
      criteria: state.criteria,
      taskLinks: state.taskLinks,
      tasks: state.tasks,
      now: NOW
    }
    const analysis = analyzeWorkOrderCriticalPath(input)
    expect(analysis.sharedUpstreamTaskIds).toContain(shared.id)
    expect(analysis.multiUpstreamCriterionIds).toContain('registered')
    expect(analysis.criticalTaskIds).toEqual(expect.arrayContaining([shared.id, directA.id]))
    expect(analysis.durationKnown).toBe(false)
    const registered = analysis.byCriterion.find((item) => item.criterionId === 'registered')!
    expect(registered.viablePathCount).toBeGreaterThan(1)
    expect(registered.taskIds).toHaveLength(2)
    expect(registered.taskIds[0]).toBe(shared.id)
    expect(registered.viable).toBe(true)
    expect(registered.costKnown).toBe(true)
    expect(registered.estimatedCostUsd).toBe(0)
    expect(analysis.byCriterion.find(item => item.criterionId === 'material'))
      .toMatchObject({ costKnown: false, estimatedCostUsd: null })
  })
})

function collectWorkOrderRecheckStateForTest(orderId: string, now: string = NOW) {
  return collectWorkOrderRecheckState(store, orderId, { now })
}
