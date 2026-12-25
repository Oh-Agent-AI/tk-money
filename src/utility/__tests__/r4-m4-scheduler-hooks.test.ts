/**
 * TK-Money V1.4 R4 M4 — ADE-13 持久化调度 + ADE-14 生命周期 Hooks 纵向切片测试。
 *
 * 覆盖：DST 缺失/重复、错过合并计数、租约/幂等重放、停用无派工、Manager 未启用保留待办、
 * verification/recheck 合并、hook 来源/签名/重放校验、版本/授权/依赖/预算/关闭状态门禁。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ScheduleTrigger } from '../../shared/scheduler-contracts'
import type { WorkOrder, WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import {
  advanceScheduleAfterMaterialization,
  claimSchedulerChecks,
  createSchedule,
  getSchedule,
  getSchedulerCheck,
  listSchedulerChecks,
  listSchedulerExternalReceipts,
  listSchedulerOccurrences,
  recordSchedulerExternalReceipt,
  setScheduleEnabled,
  updateSchedule,
  type CreateScheduleInput
} from '../db/scheduler'
import {
  claimManagerEvents,
  completeManagerEvents,
  getManagerEvent,
  recoverExpiredManagerEventLeases
} from '../db/manager-events'
import {
  createLifecycleHookSource,
  listLifecycleHookDeliveries,
  setLifecycleHookSourceEnabled
} from '../db/lifecycle-hooks'
import {
  canonicalLifecycleHookPayload,
  ingestLifecycleHook,
  signLifecycleHook,
  type LifecycleHookUnsigned
} from '../scheduler/lifecycle-hooks'
import {
  localDayWindow,
  previewDueOccurrences,
  previewNextRun
} from '../scheduler/preview-next-run'
import {
  admitScheduledCheckEvent,
  dispatchSchedulerChecks,
  materializeDueScheduleChecks,
  runSchedulerTick,
  schedulerCheckEventId,
  syncSchedulerCheckStatuses
} from '../scheduler/service'
import {
  confirmOrder,
  getWorkOrder,
  submitWorkOrderProposal,
  createWorkOrderProposal,
  pauseOrder,
  cancelOrder
} from '../db/work-orders'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { createManagerEventDispatcher } from '../bot/manager-events'

const stores: AdeStore[] = []
let requestSeq = 0

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function makeProject(store: AdeStore, name = 'M4 调度项目'): string {
  return store.createProject({ name, category: 'SaaS' }).id
}

function makeReadyProject(store: AdeStore): string {
  const projectId = makeProject(store)
  updateManagerSettings(store, projectId, { enabled: true })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  return projectId
}

const orderCriteria: WorkOrderCriterion[] = [{
  id: 'registered',
  statement: '14 天内获得 100 名可归因的新注册用户',
  required: true,
  method: '注册后台按账号去重导出',
  scope: '指定渠道 14 天',
  source: '注册后台',
  target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
  window: null,
  verifier: 'growth_analyst'
}]

function orderContent(): WorkOrderProposalContent {
  return {
    title: 'WO-SCHED-001 定时复查',
    ownerId: 'manager-1',
    planId: 'plan-sched-1',
    originalRef: { quote: '每天复查注册进度。', sourceKind: 'manual' },
    intent: { summary: '持续观察注册结果', expectedOutcome: '注册目标达成' },
    constraints: [],
    criteria: orderCriteria,
    deadline: '2026-12-31T00:00:00.000Z',
    timezone: 'UTC',
    pendingAuthorizations: [],
    notes: null
  }
}

function makeActiveOrder(store: AdeStore, projectId: string): WorkOrder {
  const created = createWorkOrderProposal(store, { projectId, content: orderContent() })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: submitted.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'sched-confirm-' + requestSeq
  })
  return getWorkOrder(store, created.order.id)!
}

const DAILY_09_UTC: ScheduleTrigger = { kind: 'daily', localTime: '09:00' }

function createDailySchedule(store: AdeStore, projectId: string, extra: Partial<CreateScheduleInput> = {}) {
  return createSchedule(store, {
    projectId,
    name: '每日检查',
    purpose: 'verification',
    trigger: DAILY_09_UTC,
    timezone: 'UTC',
    now: '2026-03-01T00:00:00.000Z',
    ...extra
  })
}

describe('previewNextRun：夏令时缺失/重复与本地窗口', () => {
  it('缺失时段顺延到首个有效时刻，保留计划槽位键，下一次回到正常本地时刻', () => {
    const schedule = { timezone: 'America/New_York', trigger: { kind: 'daily', localTime: '02:30' } as ScheduleTrigger }
    const next = previewNextRun(schedule, '2026-03-08T05:00:00.000Z')
    expect(next).toEqual({
      at: '2026-03-08T07:00:00.000Z',
      slotKey: '2026-03-08T02:30',
      deferredFromMissingLocalTime: true,
      fromRepeatedLocalTime: false
    })
    expect(previewNextRun(schedule, next!.at)).toMatchObject({
      at: '2026-03-09T06:30:00.000Z',
      slotKey: '2026-03-09T02:30',
      deferredFromMissingLocalTime: false
    })
    const once = previewNextRun(
      { timezone: 'America/New_York', trigger: { kind: 'once', localDateTime: '2026-03-08T02:30' } },
      '2026-03-08T05:00:00.000Z'
    )
    expect(once!.at).toBe('2026-03-08T07:00:00.000Z')
    expect(once!.deferredFromMissingLocalTime).toBe(true)
    expect(previewNextRun(
      { timezone: 'America/New_York', trigger: { kind: 'once', localDateTime: '2026-03-08T02:30' } },
      '2026-03-08T07:00:00.000Z'
    )).toBeNull()
  })

  it('重复时段只取较早的一次；同一本地计划槽位不执行第二次', () => {
    const schedule = { timezone: 'America/New_York', trigger: { kind: 'daily', localTime: '01:30' } as ScheduleTrigger }
    const first = previewNextRun(schedule, '2026-11-01T04:00:00.000Z')
    expect(first).toMatchObject({
      at: '2026-11-01T05:30:00.000Z',
      slotKey: '2026-11-01T01:30',
      fromRepeatedLocalTime: true
    })
    // 06:30Z 是重复时段里的第二次 01:30 —— 绝不能作为下一个槽位返回。
    const afterFirst = previewNextRun(schedule, first!.at)
    expect(afterFirst).toMatchObject({ at: '2026-11-02T06:30:00.000Z', slotKey: '2026-11-02T01:30' })
    const due = previewDueOccurrences(
      schedule,
      Date.parse('2026-11-01T04:00:00.000Z') - 1,
      Date.parse('2026-11-01T07:00:00.000Z')
    )
    expect(due.map((occurrence) => occurrence.at)).toEqual(['2026-11-01T05:30:00.000Z'])
  })

  it('本地日窗口按 IANA 时区换算，DST 当天可以是 23 小时', () => {
    expect(localDayWindow('2026-03-08', 'America/New_York')).toEqual({
      start: '2026-03-08T05:00:00.000Z',
      end: '2026-03-09T04:00:00.000Z'
    })
    expect(localDayWindow('2026-03-08', 'Asia/Shanghai')).toEqual({
      start: '2026-03-07T16:00:00.000Z',
      end: '2026-03-08T16:00:00.000Z'
    })
  })
})

describe('持久化调度定义与规则版本', () => {
  it('保存时区、下一次 UTC 时刻、规则版本、最小授权、费用限制与停用状态', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const schedule = createSchedule(store, {
      projectId,
      name: '每日复查',
      purpose: 'work_order_recheck',
      trigger: { kind: 'daily', localTime: '09:00' },
      timezone: 'Asia/Shanghai',
      costLimitUsd: 1.5,
      missedPolicy: 'coalesce',
      requiredScopes: ['manager.event.enqueue'],
      now: '2026-03-01T00:00:00.000Z'
    })
    expect(schedule).toMatchObject({
      projectId,
      orderId: null,
      timezone: 'Asia/Shanghai',
      ruleVersion: 1,
      executor: 'manager',
      enabled: true,
      costLimitUsd: 1.5,
      missedPolicy: 'coalesce',
      nextRunAt: '2026-03-01T01:00:00.000Z'
    })
    expect(schedule.requiredScopes).toEqual(['manager.event.enqueue'])

    const updated = updateSchedule(store, schedule.id, { trigger: { kind: 'daily', localTime: '10:00' } }, { now: '2026-03-02T00:00:00.000Z' })
    expect(updated.ruleVersion).toBe(2)
    expect(updated.nextRunAt).toBe('2026-03-02T02:00:00.000Z')

    const disabled = setScheduleEnabled(store, schedule.id, false, { now: '2026-03-02T00:01:00.000Z' })
    expect(disabled.enabled).toBe(false)
    expect(disabled.disabledAt).toBe('2026-03-02T00:01:00.000Z')
    expect(getSchedule(store, schedule.id)!.nextRunAt).toBe('2026-03-02T02:00:00.000Z')
  })

  it('拒绝无效时区与白名单外的授权；缺失工单不能挂在调度上', () => {
    const store = newStore()
    const projectId = makeProject(store)
    expect(() => createSchedule(store, {
      projectId, name: '坏时区', purpose: 'x', trigger: DAILY_09_UTC, timezone: 'Mars/Olympus'
    })).toThrow(/时区/)
    expect(() => createSchedule(store, {
      projectId, name: '越权', purpose: 'x', trigger: DAILY_09_UTC, timezone: 'UTC', requiredScopes: ['external.publish']
    })).toThrow(/白名单/)
    expect(() => createSchedule(store, {
      projectId, name: '坏工单', purpose: 'x', trigger: DAILY_09_UTC, timezone: 'UTC', orderId: 'wo_missing'
    })).toThrow(/工单不存在/)
  })
})

describe('错过合并、逐笔外部回执与调度槽位', () => {
  it('离线错过多个每日槽位默认合并成一条检查，missedCount/来源/槽位/下一时刻一致且幂等', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    expect(schedule.nextRunAt).toBe('2026-03-01T09:00:00.000Z')

    const materialized = materializeDueScheduleChecks(store, '2026-03-05T10:00:00.000Z')
    expect(materialized.checks).toHaveLength(1)
    const check = getSchedulerCheck(store, materialized.checks[0]!.checkKey)!
    expect(check.status).toBe('candidate')
    expect(check.missedCount).toBe(5)
    expect(check.sources).toHaveLength(5)
    expect(check.sources.map((source) => source.slotKey)).toEqual([
      '2026-03-01T09:00', '2026-03-02T09:00', '2026-03-03T09:00', '2026-03-04T09:00', '2026-03-05T09:00'
    ])
    expect(check.sources.every((source) => source.kind === 'schedule' && source.sourceId === schedule.id)).toBe(true)
    expect(check.windowStart).toBe('2026-03-01T00:00:00.000Z')
    expect(check.windowEnd).toBe('2026-03-06T00:00:00.000Z')
    expect(getSchedule(store, schedule.id)!.nextRunAt).toBe('2026-03-06T09:00:00.000Z')
    expect(getSchedule(store, schedule.id)!.lastScheduledSlot).toBe('2026-03-05T09:00')

    const occurrences = listSchedulerOccurrences(store, { scheduleId: schedule.id })
    expect(occurrences).toHaveLength(5)
    expect(new Set(occurrences.map((occurrence) => occurrence.checkKey))).toEqual(new Set([check.checkKey]))
    expect(occurrences.map((occurrence) => occurrence.scheduledFor)).toEqual([
      '2026-03-01T09:00:00.000Z', '2026-03-02T09:00:00.000Z', '2026-03-03T09:00:00.000Z',
      '2026-03-04T09:00:00.000Z', '2026-03-05T09:00:00.000Z'
    ])

    // 同一时刻重复物化不产生第二条检查或第二组槽位
    const again = materializeDueScheduleChecks(store, '2026-03-05T10:00:00.000Z')
    expect(again.checks).toHaveLength(0)
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(1)
    expect(listSchedulerOccurrences(store, { scheduleId: schedule.id })).toHaveLength(5)

    // 逐笔外部回执分开：每笔有自己的 externalActionKey，不能拿 checkKey 代替
    expect(() => recordSchedulerExternalReceipt(store, {
      occurrenceId: occurrences[0]!.id, externalActionKey: check.checkKey, status: 'succeeded'
    })).toThrow(/必须与检查去重键分开/)
    for (const [index, occurrence] of occurrences.entries()) {
      recordSchedulerExternalReceipt(store, {
        occurrenceId: occurrence.id,
        externalActionKey: 'external-op-' + index,
        status: index === 4 ? 'unknown' : 'succeeded',
        amountUsd: index,
        receipt: { providerReceiptId: 'rcpt-' + index },
        at: '2026-03-05T10:00:0' + index + '.000Z'
      })
    }
    const receipts = listSchedulerExternalReceipts(store, { scheduleId: schedule.id })
    expect(receipts).toHaveLength(5)
    expect(receipts.map((receipt) => receipt.externalActionKey)).toEqual([
      'external-op-0', 'external-op-1', 'external-op-2', 'external-op-3', 'external-op-4'
    ])
    expect(new Set(receipts.map((receipt) => receipt.checkKey))).toEqual(new Set([check.checkKey]))
    expect(receipts[4]!.status).toBe('unknown')
    expect(() => recordSchedulerExternalReceipt(store, {
      occurrenceId: occurrences[0]!.id, externalActionKey: 'external-op-0', status: 'succeeded'
    })).toThrow()
  })

  it('missedPolicy=run_each 逐槽位各建一条检查；单次派发仍只有一个槽位', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId, { missedPolicy: 'run_each' })
    const materialized = materializeDueScheduleChecks(store, '2026-03-03T10:00:00.000Z')
    expect(materialized.checks).toHaveLength(3)
    expect(materialized.checks.map((check) => check.missedCount)).toEqual([1, 1, 1])
    expect(new Set(materialized.checks.map((check) => check.checkKey)).size).toBe(3)
    expect(getSchedule(store, schedule.id)!.nextRunAt).toBe('2026-03-04T09:00:00.000Z')
  })
})

describe('调度消费：租约、幂等入队与状态同步', () => {
  it('候选 → manager_event 幂等入队；领取租约版本围栏；过期恢复与重领', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(tick.dispatch.enqueued).toHaveLength(1)
    const check = getSchedulerCheck(store, tick.dispatch.enqueued[0]!.checkKey)!
    expect(check.status).toBe('queued')
    const eventId = schedulerCheckEventId(check.checkKey)
    expect(check.queuedEventId).toBe(eventId)
    constantCheck(store, check.checkKey)
    const event = getManagerEvent(store, eventId)!
    expect(event.type).toBe('scheduled_check')
    expect(event.status).toBe('pending')
    expect(JSON.parse(event.payloadJson)).toMatchObject({ checkKey: check.checkKey, missedCount: 1, purpose: 'verification' })

    // 再次 dispatch / tick 不重复入队（固定 eventId 幂等）
    const again = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(again.enqueued).toHaveLength(0)
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 1 })

    const at = '2026-03-01T09:01:00.000Z'
    const first = claimManagerEvents(store, projectId, [eventId], 'turn-a', { at, leaseMs: 1_000 })
    expect(first).toHaveLength(1)
    const lease = first[0]!
    expect(lease.leaseVersion).toBeGreaterThan(0)
    // 领取后有期限租约：同一时刻别人领不到
    expect(claimManagerEvents(store, projectId, [eventId], 'turn-b', { at, leaseMs: 1_000 })).toHaveLength(0)

    // 租约过期后按既有规则恢复为 pending（退避 1 分钟）；旧回执一律 stale，不生效
    const recovered = recoverExpiredManagerEventLeases(store, { nowMs: Date.parse(at) + 1_001 })
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.outcome).toBe('rescheduled')
    const stale = completeManagerEvents(store, projectId, [lease], '2026-03-01T09:01:02.000Z')
    expect(stale.applied).toEqual([])
    expect(stale.stale).toEqual([eventId])
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')

    const retryAt = recovered[0]!.nextAttemptAt!
    const second = claimManagerEvents(store, projectId, [eventId], 'turn-c', { at: retryAt, leaseMs: 60_000 })
    expect(second).toHaveLength(1)
    expect(second[0]!.leaseVersion).toBeGreaterThan(lease.leaseVersion)
    const done = completeManagerEvents(store, projectId, second, retryAt)
    expect(done.applied).toEqual([eventId])
    const synced = syncSchedulerCheckStatuses(store, '2026-03-01T09:03:00.000Z')
    expect(synced.consumed).toBe(1)
    expect(getSchedulerCheck(store, check.checkKey)!.status).toBe('consumed')
    expect(getSchedule(store, schedule.id)!.lastReceipt).toMatchObject({ status: 'consumed', checkKey: check.checkKey, eventId })
  })

  it('检查和租约：未过期时另一个处理者领取不到候选；过期后可重新领取', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    const mat = materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    const check = mat.checks[0]!
    const nowMs = Date.parse('2026-03-01T09:01:00.000Z')
    const claims = claimSchedulerChecks(store, { owner: 'owner-1', nowMs, leaseMs: 1_000, limit: 5 })
    expect(claims).toHaveLength(1)
    expect(claims[0]!.leaseVersion).toBe(1)
    const blocked = claimSchedulerChecks(store, { owner: 'owner-2', nowMs: nowMs + 500, leaseMs: 1_000, limit: 5 })
    expect(blocked).toHaveLength(0)
    const reclaimed = claimSchedulerChecks(store, { owner: 'owner-2', nowMs: nowMs + 1_001, leaseMs: 1_000, limit: 5 })
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0]!.leaseVersion).toBe(2)
    const res = dispatchSchedulerChecks(store, { nowMs: nowMs + 3_000 })
    expect(res.enqueued).toHaveLength(1)
    expect(res.enqueued[0]!.checkKey).toBe(check.checkKey)
    void schedule
  })
})

/** 只在 assert 中帮助确认 check 状态；不会改数据。 */
function constantCheck(store: AdeStore, checkKey: string): void {
  expect(getSchedulerCheck(store, checkKey)!.status).toBe('queued')
}

describe('停用与 Manager 未启用：保留待办、无派工、无付费调用', () => {
  it('停用调度后候选门禁拒绝且没有 manager_event；再 tick 不再物化', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    setScheduleEnabled(store, schedule.id, false, { now: '2026-03-01T09:01:00.000Z' })
    const dispatched = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(dispatched.enqueued).toHaveLength(0)
    expect(dispatched.blocked[0]!.code).toBe('SCHEDULER_SCHEDULE_DISABLED')
    const check = listSchedulerChecks(store, { projectId })[0]!
    expect(check.status).toBe('blocked')
    expect(getManagerEvent(store, schedulerCheckEventId(check.checkKey))).toBeNull()
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 0 })
    const tick = runSchedulerTick(store, '2026-03-02T09:01:00.000Z')
    expect(tick.materialize.checks).toHaveLength(0)
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(1)
  })

  it('Manager 未启用时保留 candidate 待办，不自动入队；启用后同一候选才可派发', () => {
    const store = newStore()
    const projectId = makeProject(store)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    // 默认解锁后这道门禁只在 CEO 显式关闭 Manager 时拦下（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, projectId, { enabled: false })
    createDailySchedule(store, projectId)
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(tick.dispatch.enqueued).toHaveLength(0)
    expect(tick.dispatch.waiting[0]!.code).toBe('SCHEDULER_MANAGER_DISABLED')
    const check = listSchedulerChecks(store, { projectId })[0]!
    expect(check.status).toBe('candidate')
    expect(check.lastGateCode).toBe('SCHEDULER_MANAGER_DISABLED')
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 0 })
    updateManagerSettings(store, projectId, { enabled: true })
    const after = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(after.enqueued).toHaveLength(1)
    expect(getManagerEvent(store, schedulerCheckEventId(check.checkKey))!.status).toBe('pending')
  })

  it('已入队但尚未领取的调度事件：停用后在领取前复核被撤回，不派工', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    const check = listSchedulerChecks(store, { projectId })[0]!
    const eventId = schedulerCheckEventId(check.checkKey)
    const event = getManagerEvent(store, eventId)!
    setScheduleEnabled(store, schedule.id, false, { now: '2026-03-01T09:02:00.000Z' })
    const admission = admitScheduledCheckEvent(store, event, Date.parse('2026-03-01T09:02:00.000Z'))
    expect(admission.allowed).toBe(false)
    expect(admission.code).toBe('SCHEDULER_SCHEDULE_DISABLED')
    expect(getManagerEvent(store, eventId)!.status).toBe('processed')
    expect(getManagerEvent(store, eventId)!.lastError).toContain('SCHEDULER_SCHEDULE_DISABLED')
    expect(getSchedulerCheck(store, check.checkKey)!.status).toBe('blocked')
  })

  it('dispatcher 的 admission 在领取前拒绝：不领取、不调用 runTurn、撤回 pending 事件', async () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createDailySchedule(store, projectId)
    runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    const check = listSchedulerChecks(store, { projectId })[0]!
    const eventId = schedulerCheckEventId(check.checkKey)
    setScheduleEnabled(store, schedule.id, false, { now: '2026-03-01T09:02:00.000Z' })
    let called = 0
    const dispatcher = createManagerEventDispatcher({
      store,
      runTurn: async () => {
        called += 1
        throw new Error('admission 拒绝后不应该调用 runTurn')
      },
      admission: (event) => admitScheduledCheckEvent(store, event, Date.parse('2026-03-01T09:02:00.000Z'))
    })
    const drained = await dispatcher.drain(projectId, { nowMs: Date.parse('2026-03-01T09:02:00.000Z') })
    expect(drained.status).toBe('empty')
    expect(called).toBe(0)
    expect(drained.admissionDenied?.[0]).toMatchObject({ eventId, code: 'SCHEDULER_SCHEDULE_DISABLED' })
    expect(getManagerEvent(store, eventId)!.status).toBe('processed')
    expect(getSchedulerCheck(store, check.checkKey)!.status).toBe('blocked')
  })
})

describe('门禁：版本 / 授权 / 依赖 / 预算 / 关闭状态', () => {
  it('工单版本变化或工单关闭后，旧候选被门禁阻塞，不入队', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const order = makeActiveOrder(store, projectId)
    const schedule = createDailySchedule(store, projectId, { orderId: order.id })
    const mat = materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    expect(mat.checks[0]!.orderVersion).toBe(order.revision)
    const paused = pauseOrder(store, { orderId: order.id, expectedRevision: order.revision, actor: 'ceo', reason: '临时暂停' })
    expect(paused.revision).toBe(order.revision + 1)
    const blocked = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(blocked.blocked[0]!.code).toBe('SCHEDULER_TARGET_VERSION_STALE')
    expect(blocked.enqueued).toHaveLength(0)
    void schedule

    // 关闭状态优先于版本检查：已取消工单直接 TARGET_CLOSED
    const order2 = makeActiveOrder(store, projectId)
    const schedule2 = createDailySchedule(store, projectId, { orderId: order2.id })
    // 同一 purpose/window/orderVersion 会与上面旧候选的键不同（orderId 不同 → 不同键）
    materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    cancelOrder(store, { orderId: order2.id, expectedRevision: order2.revision, actor: 'ceo', reason: '取消' })
    const blocked2 = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    const closed = blocked2.blocked.find((item) => {
      const candidate = getSchedulerCheck(store, item.checkKey)
      return candidate?.orderId === order2.id
    })
    expect(closed?.code).toBe('SCHEDULER_TARGET_CLOSED')
    expect(blocked2.enqueued).toHaveLength(0)
    void schedule2
  })

  it('费用授权撤销后等待不派工；确认免费授权后可派发（V1.5 默认放开后，未确认计费方式不再等待，拒绝夹具改为显式撤销）', () => {
    const store = newStore()
    const projectId = makeProject(store)
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    createDailySchedule(store, projectId)
    revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')
    const first = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(first.enqueued).toHaveLength(0)
    void first
    // 候选需先物化；重新用 tick 完成物化 + 门禁
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    // 第一次 dispatch 没有候选；tick 物化后门禁因费用授权已撤销而等待
    expect(tick.dispatch.waiting[0]!.code).toBe('SCHEDULER_COST_NOT_AUTHORIZED')
    expect(tick.dispatch.waiting[0]!.reason).toContain('COST_AUTHORIZATION_REVOKED')
    expect(listSchedulerChecks(store, { projectId })[0]!.status).toBe('candidate')
    confirmCostAuthorization(store, {
      projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
    })
    const after = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(after.enqueued).toHaveLength(1)
  })

  it('依赖的调度尚未 consumed 时等待；依赖消费后放行', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const first = createDailySchedule(store, projectId, { purpose: 'verification' })
    const second = createDailySchedule(store, projectId, { purpose: 'work_order_recheck', dependsOnScheduleIds: [first.id] })
    const mat = materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    expect(mat.checks).toHaveLength(2)
    const dispatched = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(dispatched.enqueued).toHaveLength(1)
    expect(dispatched.waiting[0]!.code).toBe('SCHEDULER_DEPENDENCY_UNMET')
    const firstCheck = listSchedulerChecks(store, { projectId }).find((check) => check.purpose === 'verification')!
    const firstEventId = schedulerCheckEventId(firstCheck.checkKey)
    const claim = claimManagerEvents(store, projectId, [firstEventId], 'turn-dep', { at: '2026-03-01T09:02:00.000Z' })[0]!
    completeManagerEvents(store, projectId, [claim], '2026-03-01T09:02:00.000Z')
    syncSchedulerCheckStatuses(store, '2026-03-01T09:02:00.000Z')
    expect(getSchedule(store, first.id)!.lastReceipt!.status).toBe('consumed')
    const after = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:02:00.000Z') })
    expect(after.enqueued).toHaveLength(1)
    const secondCheck = listSchedulerChecks(store, { projectId }).find((check) => check.purpose === 'work_order_recheck')!
    expect(secondCheck.status).toBe('queued')
    void second
  })

  it('付费授权下调度费用限制不足会阻塞；足够时放行', () => {
    const store = newStore()
    const projectId = makeProject(store)
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    confirmCostAuthorization(store, {
      projectId,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      perCallCapUsd: 1,
      perCallCapEvidenceRef: '测试上限'
    })
    const small = createDailySchedule(store, projectId, { costLimitUsd: 0.5 })
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(tick.dispatch.waiting[0]!.code).toBe('SCHEDULER_BUDGET_LIMIT_EXCEEDED')
    const check = listSchedulerChecks(store, { projectId })[0]!
    expect(check.status).toBe('candidate')
    // 改规则 → ruleVersion 增加，旧候选下一次消费前被判过期（不静默按新预算放行）
    updateSchedule(store, small.id, { costLimitUsd: 1 }, { now: '2026-03-01T09:01:30.000Z' })
    const stale = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:30.000Z') })
    expect(stale.blocked[0]?.code).toBe('SCHEDULER_RULE_VERSION_STALE')
    // 新目的 + 足够预算的新调度可以放行
    createDailySchedule(store, projectId, { purpose: 'budget_ok', costLimitUsd: 1, now: '2026-03-01T00:00:00.000Z' })
    const after = runSchedulerTick(store, '2026-03-01T09:01:40.000Z')
    expect(after.dispatch.enqueued).toHaveLength(1)
    expect(after.dispatch.enqueued[0]!.purpose).toBe('budget_ok')
  })
})

describe('生命周期 Hooks：来源/签名/重放校验与候选合并', () => {
  const window = { start: '2026-03-01T00:00:00.000Z', end: '2026-03-02T00:00:00.000Z' }

  function baseHook(sourceId: string, projectId: string, extra: Partial<LifecycleHookUnsigned> = {}): LifecycleHookUnsigned {
    return {
      sourceId,
      projectId,
      hookKind: 'verification',
      replayId: 'replay-1',
      occurredAt: '2026-03-01T09:00:30.000Z',
      orderId: null,
      orderVersion: null,
      purpose: 'verification',
      observationWindow: window,
      facts: { checked: 1, ok: true, note: '外部连接器返回的结构化事实，不是指令' },
      ...extra
    }
  }

  function signed(secret: string, input: LifecycleHookUnsigned) {
    return { ...input, signature: signLifecycleHook(secret, input) }
  }

  it('未知来源、项目不符、伪造签名、停用来源、重放都不产生候选或动作', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const otherProject = makeProject(store, '另一个项目')
    const created = createLifecycleHookSource(store, { projectId, label: 'connector' })
    const secret = created.secret

    const unknown = ingestLifecycleHook(store, signed('wrong-secret-wrong-secret', baseHook('hook-unknown', projectId)), { now: window.start })
    expect(unknown.accepted).toBe(false)
    expect(unknown.code).toBe('HOOK_SOURCE_UNKNOWN')
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(0)

    const wrongProject = ingestLifecycleHook(store, signed(secret, baseHook(created.source.id, otherProject)), { now: window.start })
    expect(wrongProject.accepted).toBe(false)
    expect(wrongProject.code).toBe('HOOK_PROJECT_MISMATCH')

    const forgedUnsigned = baseHook(created.source.id, projectId, { replayId: 'forge-1' })
    const forged = ingestLifecycleHook(store, { ...forgedUnsigned, signature: 'a'.repeat(64) }, { now: window.start })
    expect(forged.accepted).toBe(false)
    expect(forged.code).toBe('HOOK_SIGNATURE_INVALID')

    // 签名只覆盖 canonical payload；篡改 facts 后原签名无效
    const original = signed(secret, baseHook(created.source.id, projectId, { replayId: 'tamper-1' }))
    const tampered = ingestLifecycleHook(store, { ...original, facts: { ...original.facts, checked: 999 } }, { now: window.start })
    expect(tampered.accepted).toBe(false)
    expect(tampered.code).toBe('HOOK_SIGNATURE_INVALID')

    setLifecycleHookSourceEnabled(store, created.source.id, false, window.start)
    const disabled = ingestLifecycleHook(store, signed(secret, baseHook(created.source.id, projectId, { replayId: 'disabled-1' })), { now: window.start })
    expect(disabled.accepted).toBe(false)
    expect(disabled.code).toBe('HOOK_SOURCE_DISABLED')
    setLifecycleHookSourceEnabled(store, created.source.id, true, window.start)

    const valid = ingestLifecycleHook(store, signed(secret, baseHook(created.source.id, projectId, { replayId: 'valid-1' })), { now: window.start })
    expect(valid.accepted).toBe(true)
    expect(valid.check!.status).toBe('candidate')
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 0 })

    const replay = ingestLifecycleHook(store, signed(secret, baseHook(created.source.id, projectId, { replayId: 'valid-1' })), { now: window.start })
    expect(replay.accepted).toBe(false)
    expect(replay.code).toBe('HOOK_REPLAYED')
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(1)
    expect(listLifecycleHookDeliveries(store, { projectId }).some((delivery) => delivery.decision === 'rejected' && delivery.code === 'HOOK_SIGNATURE_INVALID')).toBe(true)
  })

  it('有效 hook 只产生候选；消费前复查版本不通过会阻塞，不入队 manager_events', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const order = makeActiveOrder(store, projectId)
    const created = createLifecycleHookSource(store, { projectId })
    const stale = baseHook(created.source.id, projectId, {
      replayId: 'stale-version-1',
      orderId: order.id,
      orderVersion: order.revision - 1,
      purpose: 'work_order_recheck'
    })
    const result = ingestLifecycleHook(store, signed(created.secret, stale), { now: window.start })
    expect(result.accepted).toBe(true)
    expect(result.check!.status).toBe('candidate')
    expect(result.check!.orderVersion).toBe(order.revision - 1)
    const dispatched = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(dispatched.blocked[0]!.code).toBe('SCHEDULER_TARGET_VERSION_STALE')
    expect(dispatched.enqueued).toHaveLength(0)
    expect(getSchedulerCheck(store, result.checkKey!)!.status).toBe('blocked')
  })

  it('到期调度与 verification / work_order_recheck hook 同（工单版本/目的/窗口）时合并，保留全部来源且只入队一次', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const order = makeActiveOrder(store, projectId)
    const schedule = createDailySchedule(store, projectId, { orderId: order.id, purpose: 'verification' })
    const mat = materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    expect(mat.checks).toHaveLength(1)
    const scheduledCheck = mat.checks[0]!
    expect(scheduledCheck.windowStart).toBe(window.start)
    expect(scheduledCheck.windowEnd).toBe(window.end)
    const created = createLifecycleHookSource(store, { projectId })
    const verifyHook = baseHook(created.source.id, projectId, {
      replayId: 'verify-merge-1',
      orderId: order.id,
      orderVersion: order.revision,
      purpose: 'verification'
    })
    const merged1 = ingestLifecycleHook(store, signed(created.secret, verifyHook), { now: '2026-03-01T09:00:40.000Z' })
    expect(merged1.accepted).toBe(true)
    expect(merged1.created).toBe(false)
    expect(merged1.merged).toBe(true)
    expect(merged1.check!.sources).toHaveLength(2)
    expect(merged1.check!.missedCount).toBe(1)
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(1)

    // 另一个 hook 类型（work_order_recheck）同一窗口仍需合并，而不是另建检查
    const recheckHook = baseHook(created.source.id, projectId, {
      replayId: 'recheck-merge-1',
      hookKind: 'work_order_recheck',
      orderId: order.id,
      orderVersion: order.revision,
      purpose: 'verification'
    })
    const merged2 = ingestLifecycleHook(store, signed(created.secret, recheckHook), { now: '2026-03-01T09:00:50.000Z' })
    expect(merged2.accepted).toBe(true)
    expect(merged2.merged).toBe(true)
    expect(merged2.check!.sources).toHaveLength(3)
    expect(merged2.check!.sources.filter((source) => source.kind === 'lifecycle_hook')).toHaveLength(2)
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(1)

    const dispatched = dispatchSchedulerChecks(store, { nowMs: Date.parse('2026-03-01T09:01:00.000Z') })
    expect(dispatched.enqueued).toHaveLength(1)
    const event = getManagerEvent(store, schedulerCheckEventId(scheduledCheck.checkKey))!
    expect(event.type).toBe('scheduled_check')
    const payload = JSON.parse(event.payloadJson)
    expect(payload.sources).toHaveLength(3)
    expect(payload.purpose).toBe('verification')
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 1 })

    // 不同检查目的/不同窗口 → 不同检查键，不串
    const otherPurpose = baseHook(created.source.id, projectId, {
      replayId: 'verify-merge-2',
      orderId: order.id,
      orderVersion: order.revision,
      purpose: 'metric_window'
    })
    const other = ingestLifecycleHook(store, signed(created.secret, otherPurpose), { now: '2026-03-01T09:00:55.000Z' })
    expect(other.accepted).toBe(true)
    expect(other.created).toBe(true)
    expect(other.check!.checkKey).not.toBe(scheduledCheck.checkKey)
    expect(listSchedulerChecks(store, { projectId })).toHaveLength(2)
    void schedule
  })

  it('canonical payload 与 facts 顺序无关；相同签名输入不被重放为第二条候选', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const created = createLifecycleHookSource(store, { projectId })
    const a = baseHook(created.source.id, projectId, { replayId: 'canon-1', facts: { a: 1, b: 2 } })
    const b = baseHook(created.source.id, projectId, { replayId: 'canon-1', facts: { b: 2, a: 1 } })
    expect(canonicalLifecycleHookPayload(a)).toBe(canonicalLifecycleHookPayload(b))
    expect(signLifecycleHook(created.secret, a)).toBe(signLifecycleHook(created.secret, b))
    const first = ingestLifecycleHook(store, signed(created.secret, a), { now: window.start })
    expect(first.accepted).toBe(true)
    expect(ingestLifecycleHook(store, signed(created.secret, b), { now: window.start }).code).toBe('HOOK_REPLAYED')
  })
})
