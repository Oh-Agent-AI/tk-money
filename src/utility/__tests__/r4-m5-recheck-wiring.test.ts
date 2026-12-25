/**
 * M5-E：工单复查 / 阻塞 / 调度的实际写入接线测试。
 * 覆盖：失败 / 验收退回 / 取消缺口 / 补丁 / 证据撤销与换版自动产生 recheck 事件；
 * 重复触发合并幂等；关闭 / 停用 / 未授权在消费前门禁拒绝；恢复与重试幂等；既有事件路径不变。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task } from '../../shared/contracts'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type { WorkOrderPatch } from '../../shared/work-order-coverage-contracts'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { revokeCostAuthorization } from '../db/cost-authorization'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import {
  claimManagerEvents,
  completeManagerEvents,
  enqueueManagerEvent,
  failManagerEvents,
  getManagerEvent,
  retryManagerEvent
} from '../db/manager-events'
import {
  closeOrder,
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  linkTask,
  reopenOrder,
  startOrderReview,
  submitWorkOrderProposal,
  cancelOrder
} from '../db/work-orders'
import {
  revokeWorkOrderEvidence,
  submitWorkOrderEvidence
} from '../db/work-order-acceptance'
import { applyWorkOrderPatch } from '../db/work-order-coverage'
import { listWorkOrderBlockers } from '../db/work-order-blockers'
import { getWorkOrderRecheckRun, runWorkOrderRecheck } from '../db/work-order-recheck'
import {
  admitManagerEventForDispatch,
  admitScheduledCheckEvent,
  admitWorkOrderRecheckEvent
} from '../scheduler/service'
import { evaluateWorkOrderRecheckGate } from '../scheduler/gate'
import { createManagerEventDispatcher } from '../bot/manager-events'

const NOW = '2026-12-17T04:00:00.000Z'
let store: AdeStore
let projectId: string
let requestSeq = 0

beforeEach(() => {
  requestSeq = 0
  store = new AdeStore(':memory:')
  projectId = store.createProject({ name: 'M5-E 复查接线项目', category: 'SaaS' }).id
})

afterEach(() => {
  try { store.close() } catch { /* already closed */ }
})

function criterion(id = 'registered'): WorkOrderCriterion {
  return {
    id,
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

function content(criteria: WorkOrderCriterion[]): WorkOrderProposalContent {
  return {
    title: 'WO-M5E 复查接线',
    ownerId: 'manager-1',
    planId: 'plan-m5e-1',
    originalRef: { quote: '14 天内获得 100 名可归因新注册用户。', sourceKind: 'chat', sourceId: 'msg-m5e' },
    intent: { summary: '获得 100 名新注册用户', expectedOutcome: '100 名去重注册用户' },
    constraints: [],
    criteria,
    deadline: '2026-12-31T23:59:59.000Z',
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: [],
    notes: null
  }
}

function makeActiveOrder(criteria: WorkOrderCriterion[] = [criterion()]) {
  const created = createWorkOrderProposal(store, { projectId, content: content(criteria) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: submitted.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'm5e-confirm-' + requestSeq,
    actor: 'ceo-1'
  })
  return getWorkOrder(store, created.order.id)!
}

function makeTask(title: string, extra: Partial<CreateTaskInput> = {}): Task {
  return store.createTask({ projectId, title, agentRole: 'growth_analyst', ...extra })
}

function linkTo(orderId: string, taskId: string, criterionIds: string[] = ['registered']) {
  return linkTask(store, { taskId, orderId, purpose: 'direct', criterionIds })
}

function recheckEvents(orderId: string): Array<Record<string, unknown>> {
  return store.db
    .prepare("SELECT * FROM manager_events WHERE type = 'work_order_recheck' AND ref = ? ORDER BY rowid")
    .all(orderId) as Array<Record<string, unknown>>
}

function recheckEventPayload(row: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(String(row.payload_json)) as Record<string, unknown>
}

function enableManager(): void {
  updateManagerSettings(store, projectId, { enabled: true })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
}

function failTask(taskId: string, reason = '上游采集失败'): void {
  store.transitionTask({ taskId, toStatus: 'failed', actor: 'growth_analyst', reason })
}

function acceptedThenReopenedOrder(): { orderId: string; evidenceId: string } {
  const order = makeActiveOrder()
  const task = makeTask('采集注册数据')
  linkTo(order.id, task.id)
  const reviewing = startOrderReview(store, {
    orderId: order.id,
    expectedRevision: order.revision,
    actor: 'manager-1'
  })
  const submitted = submitWorkOrderEvidence(store, {
    orderId: order.id,
    criterionId: 'registered',
    sourceEventKey: 'm5e-evidence-1',
    observedAt: NOW,
    submittedBy: 'growth_analyst',
    actualValue: 120
  })
  const closed = closeOrder(store, {
    orderId: order.id,
    expectedRevision: reviewing.revision,
    verdict: 'achieved',
    checks: { permissionsVerified: true, costsVerified: true },
    actor: 'ceo-1'
  })
  reopenOrder(store, {
    orderId: order.id,
    expectedRevision: closed.order.revision,
    actor: 'ceo-1',
    reason: '进入下一轮复查'
  })
  return { orderId: order.id, evidenceId: submitted.evidence.id }
}

describe('M5-E 写入路径自动触发确定性 recheck', () => {
  it('任务变为 failed：自动产生一条 work_order_recheck 事件 + 合并 blocker；重复触发幂等', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id)

    failTask(task.id)
    const events = recheckEvents(order.id)
    expect(events).toHaveLength(1)
    expect(String(events[0].event_id)).toMatch(/^work_order_recheck:/)
    expect(String(events[0].status)).toBe('pending')
    const payload = recheckEventPayload(events[0])
    expect(payload).toMatchObject({ orderId: order.id, baselineVersion: order.baselineVersion })
    expect(payload.checkKeys).toEqual(expect.arrayContaining(['task_failed:' + task.id, 'gap:registered']))
    expect(Array.isArray(payload.blockerIds)).toBe(true)

    const open = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })
    expect(open).toHaveLength(1)
    expect(open[0].kind).toBe('task_failed')
    expect(open[0].criterionIds).toEqual(['registered'])
    expect(open[0].taskIds).toContain(task.id)

    // 同一状态再次写入 / 显式运行复查：同一 eventId 命中 knownEventIds，不再入队。
    store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'growth_analyst', reason: '再次失败', summary: '再次失败' })
    const replay = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(replay.eventsEnqueued).toHaveLength(0)
    expect(replay.blockersCreated).toHaveLength(0)
    expect(recheckEvents(order.id)).toHaveLength(1)
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })).toHaveLength(1)
    expect(getWorkOrderRecheckRun(store, order.id)?.runCount).toBeGreaterThanOrEqual(3)
  })

  it('验收退回 reviewTask(reject)：自动产生 delivery_rejected 事件与 blocker', () => {
    const order = makeActiveOrder()
    const task = makeTask('整理注册数据')
    linkTo(order.id, task.id)
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'growth_analyst', reason: '交付待验收' })
    expect(recheckEvents(order.id)).toHaveLength(0)

    store.reviewTask({
      taskId: task.id,
      decision: 'reject',
      feedback: '来源不足，退回补做',
      actor: 'ceo-1',
      candidateArtifactId: store.getTask(task.id)!.targetArtifactId
    })
    const events = recheckEvents(order.id)
    expect(events).toHaveLength(1)
    const payload = recheckEventPayload(events[0])
    expect(payload.checkKeys).toEqual(expect.arrayContaining(['delivery_rejected:' + task.id + ':' + store.getTask(task.id)!.updatedAt]))
    const blocker = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })[0]!
    expect(blocker.kind).toBe('delivery_rejected')
    expect(blocker.reason).toContain('来源不足，退回补做')
  })

  it('取消造成覆盖缺口：自动产生 cancellation_gap；再次取消同条件只合并，不新增事件', () => {
    const order = makeActiveOrder([criterion('registered'), criterion('material')])
    const collect = makeTask('采集注册数据')
    const child = makeTask('整理采集结果', { parentTaskId: collect.id })
    const materialTask = makeTask('整理审核素材')
    linkTo(order.id, collect.id, ['registered'])
    linkTo(order.id, materialTask.id, ['material'])

    store.transitionTask({ taskId: collect.id, toStatus: 'cancelled', actor: 'manager-1', reason: '取消采集分支' })
    let events = recheckEvents(order.id)
    expect(events).toHaveLength(1)
    const blocker = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })[0]!
    expect(blocker.kind).toBe('cancellation_gap')
    expect(blocker.criterionIds).toEqual(['registered'])
    expect(blocker.taskIds).toEqual(expect.arrayContaining([collect.id]))
    expect(blocker.taskIds).not.toContain(child.id)
    expect(blocker.taskIds).not.toContain(materialTask.id)
    expect(blocker.facts.some((fact) => fact.code === 'CANCELLATION_GAP')).toBe(true)

    // 子任务再次被取消：状态仍是同一 gap:registered 检查键，事件键不变 → 只合并 blocker。
    store.transitionTask({ taskId: child.id, toStatus: 'cancelled', actor: 'manager-1', reason: '随父任务取消' })
    expect(recheckEvents(order.id)).toHaveLength(1)
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })).toHaveLength(1)
  })

  it('applyWorkOrderPatch：整批事务后按最终状态复查；有缺口则自动入队 coverage_gap', () => {
    const order = makeActiveOrder([criterion('registered'), criterion('material')])
    const registeredTask = makeTask('注册采集')
    linkTo(order.id, registeredTask.id, ['registered'])
    const extra = makeTask('第二个注册采集')

    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: order.revision,
      reason: '追加覆盖路径（material 缺口仍在）',
      operations: [{ type: 'link_task', taskId: extra.id, criterionIds: ['registered'], purposeNote: '追加注册采集路径' }]
    }
    const applied = applyWorkOrderPatch(store, patch, { now: NOW })
    expect(applied.revision).toBe(order.revision + 1)
    const events = recheckEvents(order.id)
    expect(events).toHaveLength(1)
    const payload = recheckEventPayload(events[0])
    expect(payload.checkKeys).toEqual(expect.arrayContaining(['gap:material']))
    const gapBlocker = listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })
      .find((item) => item.kind === 'coverage_gap')
    expect(gapBlocker?.criterionIds).toEqual(['material'])
  })

  it('applyWorkOrderPatch 同批取消 + 新 link 补救：不按中间取消状态误发 transient 缺口事件', () => {
    const order = makeActiveOrder()
    const oldTask = makeTask('原注册采集')
    const replacement = makeTask('替代注册采集')
    linkTo(order.id, oldTask.id)
    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: order.revision,
      reason: '取消旧采集并用新任务同批补救',
      operations: [
        { type: 'cancel_task', taskId: oldTask.id },
        { type: 'link_task', taskId: replacement.id, criterionIds: ['registered'], purposeNote: '同批补救' }
      ]
    }
    applyWorkOrderPatch(store, patch, { now: NOW })
    expect(store.getTask(oldTask.id)!.status).toBe('cancelled')
    expect(recheckEvents(order.id)).toHaveLength(0)
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })).toHaveLength(0)
  })

  it('证据撤销：产生待复核后自动入队 evidence_invalidated 复查', () => {
    const { orderId, evidenceId } = acceptedThenReopenedOrder()
    expect(recheckEvents(orderId)).toHaveLength(0)
    revokeWorkOrderEvidence(store, { evidenceId, actor: 'auditor', reason: '来源平台撤回该导出' })
    const events = recheckEvents(orderId)
    expect(events).toHaveLength(1)
    const payload = recheckEventPayload(events[0])
    expect((payload.checkKeys as string[]).some((key) => key.startsWith('evidence_review:'))).toBe(true)
    const blocker = listWorkOrderBlockers(store, { orderId, state: 'open' })[0]!
    expect(blocker.kind).toBe('evidence_invalidated')
    expect(blocker.criterionIds).toEqual(['registered'])
  })

  it('证据出新版本：自动入队 evidence_version_changed 复查', () => {
    const { orderId } = acceptedThenReopenedOrder()
    submitWorkOrderEvidence(store, {
      orderId,
      criterionId: 'registered',
      sourceEventKey: 'm5e-evidence-2',
      observedAt: NOW,
      submittedBy: 'growth_analyst',
      actualValue: 130
    })
    const events = recheckEvents(orderId)
    expect(events).toHaveLength(1)
    const payload = recheckEventPayload(events[0])
    expect((payload.checkKeys as string[]).some((key) => key.startsWith('evidence_review:'))).toBe(true)
    const blocker = listWorkOrderBlockers(store, { orderId, state: 'open' })[0]!
    expect(blocker.kind).toBe('evidence_version_changed')
    expect(blocker.criterionIds).toEqual(['registered'])
  })
})

describe('M5-E 消费前门禁：预算 / 权限 / 关闭状态；恢复后同一事件可继续', () => {
  it('Manager 未启用 → 无运行时绑定 → 未确认费用授权 都拒绝领取但事件保持 pending；恢复后放行', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id)
    failTask(task.id)
    const eventId = String(recheckEvents(order.id)[0].event_id)
    const event = getManagerEvent(store, eventId)!

    // 默认解锁后这道门禁只在 CEO 显式关闭 Manager 时拦下（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, projectId, { enabled: false })
    const disabled = admitWorkOrderRecheckEvent(store, event, Date.parse(NOW))
    expect(disabled.allowed).toBe(false)
    expect(disabled.code).toBe('SCHEDULER_MANAGER_DISABLED')
    // 既有 scheduler admission 入口也转交同一门禁，不再放行 work_order_recheck。
    expect(admitScheduledCheckEvent(store, event, Date.parse(NOW)).allowed).toBe(false)
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')

    updateManagerSettings(store, projectId, { enabled: true })
    // 未确认费用授权（默认绑定 local_builtin，也不在授权名单里）→ 仍等待，不领取。
    const noAuth = admitWorkOrderRecheckEvent(store, event, Date.parse(NOW))
    expect(noAuth.allowed).toBe(false)
    expect(noAuth.code).toBe('SCHEDULER_COST_NOT_AUTHORIZED')
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')

    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const stillUnauthorized = admitWorkOrderRecheckEvent(store, event, Date.parse(NOW))
    expect(stillUnauthorized.allowed).toBe(false)
    expect(stillUnauthorized.code).toBe('SCHEDULER_COST_NOT_AUTHORIZED')

    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    expect(admitWorkOrderRecheckEvent(store, event, Date.parse(NOW)).allowed).toBe(true)
    expect(evaluateWorkOrderRecheckGate(store, event, Date.parse(NOW)).allowed).toBe(true)

    // 撤权后同一事件仍保持 pending，不调用模型。
    revokeCostAuthorization(store, projectId, '测试撤权')
    const revoked = admitWorkOrderRecheckEvent(store, event, Date.parse(NOW))
    expect(revoked.allowed).toBe(false)
    expect(revoked.code).toBe('SCHEDULER_COST_NOT_AUTHORIZED')
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')
    expect(getManagerEvent(store, eventId)!.attemptCount).toBe(0)
  })

  it('关闭后消费前门禁拒绝派工且不改事件；重新打开后同一事件恢复可领取', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id)
    failTask(task.id)
    enableManager()
    const eventId = String(recheckEvents(order.id)[0].event_id)
    const event = getManagerEvent(store, eventId)!
    expect(admitManagerEventForDispatch(store, event, Date.parse(NOW)).allowed).toBe(true)

    const cancelled = cancelOrder(store, {
      orderId: order.id,
      expectedRevision: getWorkOrder(store, order.id)!.revision,
      actor: 'ceo-1',
      reason: '关闭工单，不再派工'
    })
    expect(cancelled.state).toBe('cancelled')
    const denied = admitManagerEventForDispatch(store, event, Date.parse(NOW))
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('SCHEDULER_TARGET_CLOSED')
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')

    reopenOrder(store, {
      orderId: order.id,
      expectedRevision: getWorkOrder(store, order.id)!.revision,
      actor: 'ceo-1',
      reason: '重新打开后恢复复查'
    })
    expect(admitManagerEventForDispatch(store, event, Date.parse(NOW)).allowed).toBe(true)
  })

  it('dispatcher admission 在关闭后不领取、不调用 runTurn；其他事件类型不受新门禁影响', async () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id)
    failTask(task.id)
    enableManager()
    cancelOrder(store, {
      orderId: order.id,
      expectedRevision: getWorkOrder(store, order.id)!.revision,
      actor: 'ceo-1',
      reason: '关闭后验证 admission'
    })
    let called = 0
    const dispatcher = createManagerEventDispatcher({
      store,
      runTurn: async () => {
        called += 1
        throw new Error('admission 拒绝后不应调用 runTurn')
      },
      admission: (event) => admitManagerEventForDispatch(store, event, Date.parse(NOW))
    })
    const drained = await dispatcher.drain(projectId, { nowMs: Date.parse(NOW) })
    expect(called).toBe(0)
    expect(drained.status).toBe('empty')
    expect(drained.admissionDenied?.[0]).toMatchObject({ code: 'SCHEDULER_TARGET_CLOSED' })

    // 既有事件类型（task_failed）仍按原路径允许（不被 work_order_recheck 门禁波及）。
    enqueueManagerEvent(store, projectId, {
      eventId: 'task_failed:legacy-m5e:1',
      type: 'task_failed',
      ref: task.id,
      occurredAt: NOW,
      stateVersion: 1
    }, { title: task.title }, NOW)
    expect(admitManagerEventForDispatch(store, getManagerEvent(store, 'task_failed:legacy-m5e:1')!, Date.parse(NOW)).allowed).toBe(true)
  })
})

describe('M5-E 重试与幂等：无有效处理 → needs_manual → 人工重试；重复触发不重复副作用', () => {
  it('自动事件走既有 manager_events 退避重试 → needs_manual → 人工恢复后幂等完成', () => {
    const order = makeActiveOrder()
    const task = makeTask('采集注册数据')
    linkTo(order.id, task.id)
    failTask(task.id)
    const eventId = String(recheckEvents(order.id)[0].event_id)

    const claim1 = claimManagerEvents(store, projectId, [eventId], 'm5e-turn-1', { at: NOW })
    expect(claim1).toHaveLength(1)
    const failed1 = failManagerEvents(store, projectId, claim1, {
      error: '模型没有给出有效处理', at: NOW, maxAttempts: 2
    })
    expect(failed1.rescheduled).toHaveLength(1)
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')
    const nextAt = failed1.rescheduled[0].nextAttemptAt

    const claim2 = claimManagerEvents(store, projectId, [eventId], 'm5e-turn-2', { at: nextAt })
    expect(claim2).toHaveLength(1)
    failManagerEvents(store, projectId, claim2, {
      error: '仍无有效处理', at: nextAt, maxAttempts: 2
    })
    expect(getManagerEvent(store, eventId)!.status).toBe('needs_manual')

    // 人工待处理期间重复写入 / 重复复查：不新建事件、不覆盖 needs_manual。
    store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'growth_analyst', reason: '重复失败' })
    runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(recheckEvents(order.id)).toHaveLength(1)
    expect(getManagerEvent(store, eventId)!.status).toBe('needs_manual')
    expect(listWorkOrderBlockers(store, { orderId: order.id, state: 'open' })).toHaveLength(1)

    // 人工恢复 → 重新领取 → 正常完成；再次触发不再产生新事件。
    expect(retryManagerEvent(store, projectId, eventId)).not.toBeNull()
    expect(getManagerEvent(store, eventId)!.status).toBe('pending')
    const claim3 = claimManagerEvents(store, projectId, [eventId], 'm5e-turn-3', { at: NOW })
    expect(claim3).toHaveLength(1)
    const completed = completeManagerEvents(store, projectId, claim3, NOW)
    expect(completed.applied).toContain(eventId)
    expect(getManagerEvent(store, eventId)!.status).toBe('processed')
    const replay = runWorkOrderRecheck(store, { orderId: order.id, now: NOW })
    expect(replay.eventsEnqueued).toHaveLength(0)
    expect(recheckEvents(order.id)).toHaveLength(1)
  })
})
