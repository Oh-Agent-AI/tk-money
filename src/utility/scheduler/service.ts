import { INQUIRY_FOLLOWUP_PREFIX, inquiryFollowupCurrent } from '../bot/inquiry-followup'
/**
 * ADE-13/14 调度切片的最小纵向流程：物化到期槽位 → 门禁 → 入队 manager_events
 * → 沿用既有领取/租约/重试/完成路径 → 同步检查状态与回执。
 *
 * 本模块不调用模型，也不执行外部动作：它只会往 manager_events 里写 pending 的
 * scheduler_check 事件，或者把检查留在 candidate（待办）等条件恢复。
 */
import { randomUUID } from 'node:crypto'
import type { ManagerEvent } from '../../shared/manager-contracts'
import type {
  ScheduleOccurrence,
  SchedulerCheckRecord,
  SchedulerCheckSource
} from '../../shared/scheduler-contracts'
import {
  advanceScheduleAfterMaterialization,
  claimSchedulerChecks,
  commitSchedulerCheckBlocked,
  commitSchedulerCheckQueued,
  getSchedule,
  getSchedulerCheck,
  getSchedulerCheckByEventId,
  insertSchedulerOccurrence,
  insertTerminalSchedulerCheck,
  listDueSchedules,
  listSchedulerChecks,
  listSchedulerOccurrences,
  markSchedulerCheckBlockedByKey,
  markSchedulerCheckConsumed,
  markSchedulerCheckSkipped,
  recordScheduleReceipt,
  releaseSchedulerCheckLease,
  requestSchedulerCheck,
  setSchedulerCheckGate
} from '../db/scheduler'
import { runSchedulePrecheck, type SchedulePrecheckRunner } from './precheck'
import {
  getManagerEvent,
  enqueueManagerEvent,
  discardPendingManagerEvent,
  withdrawPendingManagerEvent,
  type ManagerEventRecord
} from '../db/manager-events'
import { evaluateProjectIdle } from '../bot/project-idle'
import { getWorkOrder } from '../db/work-orders'
import { previewDueOccurrences, previewNextRun, occurrenceWindow } from './preview-next-run'
import { evaluateSchedulerCheckGate, evaluateWorkOrderRecheckGate } from './gate'
import { withTransaction } from '../db/store-shared'
import type { AdeStore } from '../db/store'

export const SCHEDULER_CHECK_EVENT_PREFIX = 'scheduler_check:'
export const SCHEDULER_MAX_MATERIALIZE_PER_TICK = 2000

export function schedulerCheckEventId(checkKey: string): string {
  return SCHEDULER_CHECK_EVENT_PREFIX + checkKey
}

export function schedulerCheckKeyFromEventId(eventId: string): string | null {
  if (!eventId.startsWith(SCHEDULER_CHECK_EVENT_PREFIX)) return null
  const key = eventId.slice(SCHEDULER_CHECK_EVENT_PREFIX.length)
  return key.length > 0 ? key : null
}

function toIso(now: string | number | Date | undefined): string {
  if (now === undefined) return new Date().toISOString()
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'number') return new Date(now).toISOString()
  const parsed = Date.parse(now)
  if (!Number.isFinite(parsed)) throw new Error('无效的时间: ' + String(now))
  return new Date(parsed).toISOString()
}

export interface MaterializeDueSchedulesResult {
  checks: SchedulerCheckRecord[]
  occurrenceCount: number
  scheduleIds: string[]
  truncated: boolean
}

/**
 * 把每个到期的启用调度物化成候选检查。默认把离线错过的多个槽位合并成一条检查
 * （missedCount=槽位数）；missedPolicy='run_each' 时逐槽位各建一条。
 * 每个调度在自己的 savepoint 里推进 nextRunAt，崩溃不会重复物化。
 */
export function materializeDueScheduleChecks(
  store: AdeStore,
  now: string | number = Date.now()
): MaterializeDueSchedulesResult {
  const at = toIso(now)
  const nowMs = Date.parse(at)
  const result: MaterializeDueSchedulesResult = { checks: [], occurrenceCount: 0, scheduleIds: [], truncated: false }
  const due = listDueSchedules(store, at)
  for (const schedule of due) {
    const from = schedule.nextRunAt === null ? null : Date.parse(schedule.nextRunAt)
    if (from === null || !Number.isFinite(from)) continue
    const materialized = withTransaction(
      store,
      (): { checks: SchedulerCheckRecord[]; occurrenceCount: number; truncated: boolean } => {
        const occurrences = previewDueOccurrences(
          schedule,
          from - 1,
          nowMs,
          SCHEDULER_MAX_MATERIALIZE_PER_TICK
        )
        if (occurrences.length === 0) return { checks: [], occurrenceCount: 0, truncated: false }
        const truncated = occurrences.length >= SCHEDULER_MAX_MATERIALIZE_PER_TICK
        const graceMinutes = schedule.missedRunGraceMinutes
        const skipped: ScheduleOccurrence[] = []
        const kept: ScheduleOccurrence[] = []
        if (graceMinutes == null) {
          kept.push(...occurrences)
        } else {
          const graceMs = graceMinutes * 60_000
          for (const occurrence of occurrences) {
            if (nowMs - Date.parse(occurrence.at) > graceMs) skipped.push(occurrence)
            else kept.push(occurrence)
          }
        }
        const checks: SchedulerCheckRecord[] = []
        let occurrenceCount = 0
        const order = schedule.orderId ? getWorkOrder(store, schedule.orderId) : null
        const orderVersion = order ? order.revision : 0
        if (skipped.length > 0) {
          const first = skipped[0]!
          const last = skipped[skipped.length - 1]!
          const window = {
            start: occurrenceWindow(schedule, first).start,
            end: occurrenceWindow(schedule, last).end
          }
          const sources: SchedulerCheckSource[] = skipped.map((occurrence) => ({
            kind: 'schedule',
            sourceId: schedule.id,
            at: occurrence.at,
            slotKey: occurrence.slotKey,
            scheduledFor: occurrence.at,
            timezone: schedule.timezone,
            missed: true,
            ruleVersion: schedule.ruleVersion
          }))
          const skippedCheck = insertTerminalSchedulerCheck(store, {
            projectId: schedule.projectId,
            orderId: schedule.orderId,
            orderVersion,
            purpose: schedule.purpose + '#skipped_missed_grace',
            windowStart: window.start,
            windowEnd: window.end,
            ruleVersion: schedule.ruleVersion,
            scheduleId: schedule.id,
            requiredScopes: schedule.requiredScopes,
            missedCount: skipped.length,
            sources,
            at,
            status: 'skipped_missed_grace',
            code: 'SCHEDULER_SKIPPED_MISSED_GRACE',
            reason: `错过槽位超出宽限 ${graceMinutes} 分钟，已截断不补跑`
          })
          for (const occurrence of skipped) {
            insertSchedulerOccurrence(store, {
              scheduleId: schedule.id,
              slotKey: occurrence.slotKey,
              scheduledFor: occurrence.at,
              checkKey: skippedCheck.checkKey,
              missed: true,
              skipStatus: 'skipped_missed_grace',
              createdAt: at
            })
            occurrenceCount += 1
          }
          checks.push(skippedCheck)
        }
        const groups: ScheduleOccurrence[][] =
          schedule.missedPolicy === 'run_each' ? kept.map((occurrence) => [occurrence]) : kept.length > 0 ? [kept] : []
        for (const group of groups) {
          const first = group[0]!
          const last = group[group.length - 1]!
          const window = {
            start: occurrenceWindow(schedule, first).start,
            end: occurrenceWindow(schedule, last).end
          }
          const sources: SchedulerCheckSource[] = group.map((occurrence) => ({
            kind: 'schedule',
            sourceId: schedule.id,
            at: occurrence.at,
            slotKey: occurrence.slotKey,
            scheduledFor: occurrence.at,
            timezone: schedule.timezone,
            ...(schedule.missedPolicy === 'coalesce' && kept.length > 1 ? { missed: true } : {}),
            ruleVersion: schedule.ruleVersion
          }))
          const requested = requestSchedulerCheck(store, {
            projectId: schedule.projectId,
            orderId: schedule.orderId,
            orderVersion,
            purpose: schedule.purpose,
            windowStart: window.start,
            windowEnd: window.end,
            ruleVersion: schedule.ruleVersion,
            scheduleId: schedule.id,
            requiredScopes: schedule.requiredScopes,
            missedCount: group.length,
            sources,
            at
          })
          for (const occurrence of group) {
            insertSchedulerOccurrence(store, {
              scheduleId: schedule.id,
              slotKey: occurrence.slotKey,
              scheduledFor: occurrence.at,
              checkKey: requested.check.checkKey,
              missed: kept.length > 1 && schedule.missedPolicy === 'coalesce',
              createdAt: at
            })
            occurrenceCount += 1
          }
          checks.push(requested.check)
        }
        const lastOccurrence = occurrences[occurrences.length - 1]!
        const lastOccurrenceAt = Date.parse(lastOccurrence.at)
        const next = truncated
          ? previewNextRun(schedule, lastOccurrenceAt)
          : previewNextRun(schedule, nowMs)
        advanceScheduleAfterMaterialization(store, schedule.id, {
          nextRunAt: next ? next.at : null,
          lastScheduledSlot: lastOccurrence.slotKey,
          at
        })
        const lastKeptCheck = [...checks].reverse().find((check) => check.status === 'candidate') ?? null
        recordScheduleReceipt(store, schedule.id, {
          at,
          status: lastKeptCheck ? 'waiting' : skipped.length > 0 ? 'skipped_missed_grace' : 'waiting',
          checkKey: lastKeptCheck?.checkKey ?? checks[checks.length - 1]?.checkKey ?? null,
          eventId: null,
          code: lastKeptCheck ? 'SCHEDULER_CHECK_MATERIALIZED' : skipped.length > 0 ? 'SCHEDULER_SKIPPED_MISSED_GRACE' : 'SCHEDULER_CHECK_MATERIALIZED',
          reason: lastKeptCheck
            ? '到期槽位已生成候选检查，等待门禁与 Manager 事件队列'
            : skipped.length > 0
              ? `错过槽位超出宽限 ${graceMinutes} 分钟，已截断不补跑`
              : '到期槽位已生成候选检查，等待门禁与 Manager 事件队列',
          missedCount: occurrences.length
        })
        store.recordAudit({
          projectId: schedule.projectId,
          actor: 'scheduler',
          action: 'scheduler.check_materialized',
          eventType: 'scheduler',
          decision: 'allowed',
          reason: `调度 ${schedule.name} 生成 ${checks.length} 条候选检查，覆盖 ${occurrences.length} 个槽位`,
          metadataJson: JSON.stringify({
            scheduleId: schedule.id,
            ruleVersion: schedule.ruleVersion,
            occurrenceCount: occurrences.length,
            missedCount: occurrences.length,
            checkKeys: checks.map((check) => check.checkKey),
            lastSlot: lastOccurrence.slotKey,
            nextRunAt: next ? next.at : null,
            truncated
          })
        })
        return { checks, occurrenceCount, truncated }
      }
    )
    result.checks.push(...materialized.checks)
    result.occurrenceCount += materialized.occurrenceCount
    result.truncated = result.truncated || materialized.truncated
    result.scheduleIds.push(schedule.id)
  }
  return result
}

export interface SchedulerDispatchWaiting {
  checkKey: string
  code: string
  reason: string
}

export interface DispatchSchedulerChecksResult {
  enqueued: SchedulerCheckRecord[]
  waiting: SchedulerDispatchWaiting[]
  blocked: SchedulerDispatchWaiting[]
  staleLease: string[]
}

function recordReceiptsForCheck(
  store: AdeStore,
  check: SchedulerCheckRecord,
  receipt: { status: 'enqueued' | 'consumed' | 'blocked' | 'waiting' | 'skipped_precheck' | 'skipped_missed_grace'; at: string; eventId?: string | null; code?: string | null; reason?: string | null }
): void {
  const scheduleIds = new Set(check.sources.filter((source) => source.kind === 'schedule').map((source) => source.sourceId))
  for (const scheduleId of scheduleIds) {
    recordScheduleReceipt(store, scheduleId, {
      at: receipt.at,
      status: receipt.status,
      checkKey: check.checkKey,
      eventId: receipt.eventId ?? check.queuedEventId ?? null,
      code: receipt.code ?? null,
      reason: receipt.reason ?? null,
      missedCount: check.missedCount
    })
  }
}

function schedulerEventPayload(store: AdeStore, check: SchedulerCheckRecord): Record<string, unknown> {
  const occurrences = listSchedulerOccurrences(store, { checkKey: check.checkKey })
  const first = occurrences[0]
  const scheduleId = check.sources.find((source) => source.kind === 'schedule')?.sourceId ?? check.scheduleId
  const schedule = scheduleId ? getSchedule(store, scheduleId) : null
  const scheduledFor =
    first?.scheduledFor ??
    check.sources.find((source) => typeof source.scheduledFor === 'string')?.scheduledFor ??
    check.windowStart
  const timezone =
    schedule?.timezone ??
    check.sources.find((source) => typeof source.timezone === 'string')?.timezone ??
    null
  return {
    checkKey: check.checkKey,
    purpose: check.purpose,
    orderId: check.orderId,
    orderVersion: check.orderVersion,
    windowStart: check.windowStart,
    windowEnd: check.windowEnd,
    missedCount: check.missedCount,
    ruleVersion: check.ruleVersion,
    sources: check.sources,
    scheduledFor,
    timezone
  }
}

function checkIsManualRun(check: SchedulerCheckRecord): boolean {
  return check.sources.some((source) => source.manual === true)
}

function precheckForCheck(store: AdeStore, check: SchedulerCheckRecord) {
  const scheduleIds = [...new Set(check.sources.filter((source) => source.kind === 'schedule').map((source) => source.sourceId))]
  for (const scheduleId of scheduleIds) {
    const schedule = getSchedule(store, scheduleId)
    if (schedule?.precheck) return { schedule, precheck: schedule.precheck }
  }
  return null
}

export interface DispatchSchedulerChecksOptions {
  nowMs?: number
  owner?: string
  limit?: number
  leaseMs?: number
  projectId?: string
  skipPrecheck?: boolean
  precheckRunner?: SchedulePrecheckRunner
}

/**
 * 消费候选检查：先领取有期限租约，再按当前状态复核门禁。
 * - 通过 → 以固定 eventId scheduler_check:<checkKey> 入队 manager_events（重复调用幂等）。
 * - waiting → 释放租约、保留 candidate，等 Manager 启用 / 授权预算恢复后重试。
 * - 终态阻塞 → 标记 blocked，之后同一检查键不会重新触发。
 */
export function dispatchSchedulerChecks(
  store: AdeStore,
  options: DispatchSchedulerChecksOptions = {}
): DispatchSchedulerChecksResult {
  const nowMs = options.nowMs ?? Date.now()
  const at = new Date(nowMs).toISOString()
  const owner = options.owner ?? 'scheduler_' + randomUUID().replace(/-/g, '').slice(0, 12)
  const result: DispatchSchedulerChecksResult = { enqueued: [], waiting: [], blocked: [], staleLease: [] }
  const claims = claimSchedulerChecks(store, {
    owner,
    nowMs,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {})
  })
  const runPrecheck = options.precheckRunner ?? runSchedulePrecheck
  for (const claim of claims) {
    const check = claim.check
    const manual = options.skipPrecheck === true || checkIsManualRun(check)
    if (!manual) {
      const configured = precheckForCheck(store, check)
      if (configured) {
        const outcome = runPrecheck(configured.precheck)
        if (!outcome.ok) {
          const skipped = markSchedulerCheckSkipped(
            store,
            claim,
            'skipped_precheck',
            outcome.timedOut ? 'SCHEDULER_PRECHECK_TIMEOUT' : 'SCHEDULER_PRECHECK_FAILED',
            outcome.reason,
            at
          )
          if (!skipped) {
            result.staleLease.push(check.checkKey)
            continue
          }
          const after = getSchedulerCheck(store, check.checkKey) ?? check
          result.blocked.push({
            checkKey: check.checkKey,
            code: outcome.timedOut ? 'SCHEDULER_PRECHECK_TIMEOUT' : 'SCHEDULER_PRECHECK_FAILED',
            reason: outcome.reason
          })
          recordReceiptsForCheck(store, after, {
            status: 'skipped_precheck',
            at,
            code: outcome.timedOut ? 'SCHEDULER_PRECHECK_TIMEOUT' : 'SCHEDULER_PRECHECK_FAILED',
            reason: outcome.reason
          })
          store.recordAudit({
            projectId: check.projectId,
            actor: 'scheduler',
            action: 'scheduler.check_skipped_precheck',
            eventType: 'scheduler',
            decision: 'blocked',
            reason: outcome.reason,
            metadataJson: JSON.stringify({
              checkKey: check.checkKey,
              timedOut: outcome.timedOut,
              exitCode: outcome.exitCode,
              command: configured.precheck.command
            })
          })
          continue
        }
      }
    }
    const decision = evaluateSchedulerCheckGate(store, check, nowMs)
    if (decision.allowed) {
      const eventId = schedulerCheckEventId(check.checkKey)
      const event: ManagerEvent = {
        eventId,
        type: 'scheduled_check',
        ref: check.orderId ?? check.projectId,
        occurredAt: at,
        stateVersion: check.orderVersion
      }
      const enqueue = enqueueManagerEvent(store, check.projectId, event, schedulerEventPayload(store, check), at)
      const committed = commitSchedulerCheckQueued(store, claim, eventId, at)
      if (!committed) {
        result.staleLease.push(check.checkKey)
        continue
      }
      const after = getSchedulerCheck(store, check.checkKey)!
      result.enqueued.push(after)
      recordReceiptsForCheck(store, after, { status: 'enqueued', at, eventId, reason: '已进入 Manager 事件队列' })
      store.recordAudit({
        projectId: check.projectId,
        actor: 'scheduler',
        action: 'scheduler.check_enqueued',
        eventType: 'scheduler',
        decision: 'allowed',
        reason: enqueue.inserted ? '调度检查已入队 Manager 事件' : '调度检查事件已存在（幂等）',
        metadataJson: JSON.stringify({
          checkKey: check.checkKey,
          eventId,
          inserted: enqueue.inserted,
          missedCount: check.missedCount,
          purpose: check.purpose
        })
      })
      continue
    }
    if (decision.waiting) {
      releaseSchedulerCheckLease(store, claim, { code: decision.code, reason: decision.reason }, at)
      const after = getSchedulerCheck(store, check.checkKey) ?? check
      result.waiting.push({ checkKey: check.checkKey, code: decision.code, reason: decision.reason })
      recordReceiptsForCheck(store, after, {
        status: 'waiting',
        at,
        code: decision.code,
        reason: decision.reason
      })
      store.recordAudit({
        projectId: check.projectId,
        actor: 'scheduler',
        action: 'scheduler.check_waiting',
        eventType: 'scheduler',
        decision: 'blocked',
        reason: decision.code + ': ' + decision.reason,
        metadataJson: JSON.stringify({ checkKey: check.checkKey, code: decision.code, waiting: true })
      })
      continue
    }
    const blocked = commitSchedulerCheckBlocked(store, claim, decision.code, decision.reason, at)
    if (!blocked) {
      result.staleLease.push(check.checkKey)
      continue
    }
    const after = getSchedulerCheck(store, check.checkKey) ?? check
    result.blocked.push({ checkKey: check.checkKey, code: decision.code, reason: decision.reason })
    recordReceiptsForCheck(store, after, { status: 'blocked', at, code: decision.code, reason: decision.reason })
    store.recordAudit({
      projectId: check.projectId,
      actor: 'scheduler',
      action: 'scheduler.check_blocked',
      eventType: 'scheduler',
      decision: 'blocked',
      reason: decision.code + ': ' + decision.reason,
      metadataJson: JSON.stringify({ checkKey: check.checkKey, code: decision.code, waiting: false })
    })
  }
  return result
}

export interface SyncSchedulerChecksResult {
  consumed: number
  blocked: number
}

/** 把 candidate→queued 的检查与 manager_events 的真实状态对齐（processed→consumed 等）。 */
export function syncSchedulerCheckStatuses(store: AdeStore, now: string | number = Date.now()): SyncSchedulerChecksResult {
  const at = toIso(now)
  const result: SyncSchedulerChecksResult = { consumed: 0, blocked: 0 }
  for (const check of listSchedulerChecks(store, { status: 'queued' })) {
    const event = check.queuedEventId ? getManagerEvent(store, check.queuedEventId) : null
    if (!event) {
      if (markSchedulerCheckBlockedByKey(store, check.checkKey, 'SCHEDULER_EVENT_MISSING', '排队检查的 manager_event 不存在', at)) {
        result.blocked += 1
        recordReceiptsForCheck(store, check, {
          status: 'blocked',
          at,
          code: 'SCHEDULER_EVENT_MISSING',
          reason: '排队检查的 manager_event 不存在'
        })
      }
      continue
    }
    if (event.status === 'processed') {
      if (markSchedulerCheckConsumed(store, check.checkKey, event.processedAt ?? at)) {
        result.consumed += 1
        recordReceiptsForCheck(store, { ...check, consumedAt: event.processedAt ?? at }, {
          status: 'consumed',
          at: event.processedAt ?? at,
          eventId: event.eventId,
          reason: 'Manager 事件已处理完成'
        })
        store.recordAudit({
          projectId: check.projectId,
          actor: 'scheduler',
          action: 'scheduler.check_consumed',
          eventType: 'scheduler',
          decision: 'allowed',
          reason: 'Manager 事件处理完成，检查置为 consumed',
          metadataJson: JSON.stringify({ checkKey: check.checkKey, eventId: event.eventId, missedCount: check.missedCount })
        })
      }
      continue
    }
    if (event.status === 'needs_manual') {
      const code = 'SCHEDULER_MANAGER_EVENT_NEEDS_MANUAL'
      const reason = event.lastError ?? 'Manager 事件自动重试耗尽，进入人工收件箱'
      if (markSchedulerCheckBlockedByKey(store, check.checkKey, code, reason, at)) {
        result.blocked += 1
        recordReceiptsForCheck(store, check, { status: 'blocked', at, code, reason })
        store.recordAudit({
          projectId: check.projectId,
          actor: 'scheduler',
          action: 'scheduler.check_needs_manual',
          eventType: 'scheduler',
          decision: 'needs_you',
          reason: code + ': ' + reason,
          metadataJson: JSON.stringify({ checkKey: check.checkKey, eventId: event.eventId })
        })
      }
    }
  }
  return result
}

export interface SchedulerTickResult {
  materialize: MaterializeDueSchedulesResult
  dispatch: DispatchSchedulerChecksResult
  sync: SyncSchedulerChecksResult
}

export function runSchedulerTick(store: AdeStore, now: string | number = Date.now()): SchedulerTickResult {
  const at = toIso(now)
  const before = syncSchedulerCheckStatuses(store, at)
  const materialize = materializeDueScheduleChecks(store, at)
  const dispatch = dispatchSchedulerChecks(store, { nowMs: Date.parse(at), projectId: undefined })
  const after = syncSchedulerCheckStatuses(store, at)
  return {
    materialize,
    dispatch,
    sync: { consumed: before.consumed + after.consumed, blocked: before.blocked + after.blocked }
  }
}

/** 接在既有周期检查定时器上：逐项目运行，单个项目出错只记录，不影响其它项目。 */
export function runSchedulerTickForAllProjects(
  store: AdeStore,
  now: string | number = Date.now()
): Array<{ projectId: string; result: SchedulerTickResult | null; error: string | null }> {
  const results: Array<{ projectId: string; result: SchedulerTickResult | null; error: string | null }> = []
  for (const project of store.listProjects()) {
    try {
      const result = dispatchSchedulerChecksForProjectSafe(store, project.id, now)
      results.push({ projectId: project.id, result, error: null })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduler] 项目 ${project.id} 调度检查失败: ${message}`)
      results.push({ projectId: project.id, result: null, error: message })
    }
  }
  return results
}

function dispatchSchedulerChecksForProjectSafe(store: AdeStore, projectId: string, now: string | number): SchedulerTickResult {
  const at = toIso(now)
  const before = syncSchedulerCheckStatuses(store, at)
  // 物化是项目无关的全量扫描（每个人只处理自己的到期调度，不改变别人的）。
  const materialize = materializeDueScheduleChecks(store, at)
  const dispatch = dispatchSchedulerChecks(store, { nowMs: Date.parse(at), projectId })
  const after = syncSchedulerCheckStatuses(store, at)
  return {
    materialize,
    dispatch,
    sync: { consumed: before.consumed + after.consumed, blocked: before.blocked + after.blocked }
  }
}

export interface SchedulerEventAdmission {
  allowed: boolean
  code?: string
  reason?: string
}

/**
 * manager_event 被实际领取前的最后一道复核（由 createManagerEventDispatcher 的 admission 调用）。
 * - allowed → 正常领取执行。
 * - waiting → 不领取、事件保持 pending（下次再试）；检查也保持 queued。
 * - 终态阻塞 → 检查 blocked，并撤回尚未领取的 pending 事件（不伪装成处理完成）。
 */
export function admitScheduledCheckEvent(
  store: AdeStore,
  event: ManagerEventRecord,
  nowMs: number = Date.now()
): SchedulerEventAdmission {
  // M5-E 兼容入口：沿用本函数的调度调用方，遇到 work_order_recheck 也走领取前门禁。
  if (event.type === 'work_order_recheck') return admitWorkOrderRecheckEvent(store, event, nowMs)
  if (event.type !== 'scheduled_check') return { allowed: true }
  const check =
    getSchedulerCheckByEventId(store, event.eventId) ??
    (() => {
      const fromId = schedulerCheckKeyFromEventId(event.eventId)
      return fromId ? getSchedulerCheck(store, fromId) : null
    })()
  if (!check) return { allowed: true }
  const at = new Date(nowMs).toISOString()
  const decision = evaluateSchedulerCheckGate(store, check, nowMs)
  if (decision.allowed) return { allowed: true }
  if (decision.waiting) {
    setSchedulerCheckGate(store, check.checkKey, decision.code, decision.reason, at)
    return { allowed: false, code: decision.code, reason: decision.reason }
  }
  markSchedulerCheckBlockedByKey(store, check.checkKey, decision.code, decision.reason, at)
  recordReceiptsForCheck(store, check, { status: 'blocked', at, code: decision.code, reason: decision.reason })
  const withdrawn = withdrawPendingManagerEvent(store, check.projectId, event.eventId, decision.code + ': ' + decision.reason, at)
  setSchedulerCheckGate(store, check.checkKey, decision.code, decision.reason, at)
  store.recordAudit({
    projectId: check.projectId,
    actor: 'scheduler',
    action: 'scheduler.check_blocked_at_claim',
    eventType: 'scheduler',
    decision: 'blocked',
    reason: decision.code + ': ' + decision.reason,
    metadataJson: JSON.stringify({ checkKey: check.checkKey, eventId: event.eventId, withdrawn })
  })
  return { allowed: false, code: decision.code, reason: decision.reason }
}


/**
 * M5-E：状态写入自动入队的 work_order_recheck 事件在领取前的最后复核。
 * 不允许时返回 allowed=false 但**不改事件行**：预算未确认 / Manager 停用等 waiting 条件恢复后
 * 同一条事件仍可被领取；关闭 / 取消等终态条件下事件保持 pending，不调用模型，也不会丢。
 */
export function admitWorkOrderRecheckEvent(
  store: AdeStore,
  event: ManagerEventRecord,
  nowMs: number = Date.now()
): SchedulerEventAdmission {
  if (event.type !== 'work_order_recheck') return { allowed: true }
  const decision = evaluateWorkOrderRecheckGate(store, event, nowMs)
  if (decision.allowed) return { allowed: true }
  const at = new Date(nowMs).toISOString()
  store.recordAudit({
    projectId: event.projectId,
    actor: 'manager',
    action: 'work_order.recheck_admission_denied',
    eventType: 'work_order_recheck',
    decision: 'blocked',
    reason: decision.code + ': ' + decision.reason,
    metadataJson: JSON.stringify({ eventId: event.eventId, code: decision.code, waiting: decision.waiting, at })
  })
  return { allowed: false, code: decision.code, reason: decision.reason }
}

/**
 * project_idle 消费前复核：排队期间可能新增人工审批、就绪任务、运行中任务，目标也可能已经达成，
 * 或者计划/阻塞状态已经变化。失效事件直接丢弃（不标记 processed，避免同一稳定状态被永久去重挡住），
 * 审批解除或状态再次成立时可以重新评估。
 */
export function admitProjectIdleEvent(
  store: AdeStore,
  event: ManagerEventRecord,
  nowMs: number = Date.now()
): SchedulerEventAdmission {
  if (event.type !== 'project_idle') return { allowed: true }
  const at = new Date(nowMs).toISOString()
  const current = evaluateProjectIdle(store, event.projectId)
  if (!current.idle) {
    discardPendingManagerEvent(store, event.projectId, event.eventId, `${current.code}: ${current.reason}`, at)
    return { allowed: false, code: 'PROJECT_IDLE_STALE', reason: `${current.code}: ${current.reason}` }
  }
  if (event.stateVersion !== current.stateVersion) {
    const reason = `项目状态已变化（事件 v${event.stateVersion} -> 当前 v${current.stateVersion}），旧事件失效`
    discardPendingManagerEvent(store, event.projectId, event.eventId, reason, at)
    return { allowed: false, code: 'PROJECT_IDLE_STALE', reason }
  }
  return { allowed: true }
}

/** 领取前 admission 的统一入口：scheduled_check 走调度门禁，work_order_recheck 走 M5-E 门禁，project_idle 消费前复核。 */
export function admitManagerEventForDispatch(
  store: AdeStore,
  event: ManagerEventRecord,
  nowMs: number = Date.now()
): SchedulerEventAdmission {
  if (event.type === 'member_turn_finished' && event.eventId.startsWith(INQUIRY_FOLLOWUP_PREFIX)) {
    const obligationId = event.eventId.slice(INQUIRY_FOLLOWUP_PREFIX.length)
    if (!inquiryFollowupCurrent(store, event.projectId, obligationId, event.ref)) {
      const reason = '原问询已接手或无需跟进'
      withdrawPendingManagerEvent(store, event.projectId, event.eventId, reason, new Date(nowMs).toISOString())
      return { allowed: false, code: 'INQUIRY_FOLLOWUP_STALE', reason }
    }
  }
  if (event.type === 'scheduled_check') return admitScheduledCheckEvent(store, event, nowMs)
  if (event.type === 'work_order_recheck') return admitWorkOrderRecheckEvent(store, event, nowMs)
  if (event.type === 'project_idle') return admitProjectIdleEvent(store, event, nowMs)
  return { allowed: true }
}

export interface RunScheduleNowResult {
  check: SchedulerCheckRecord
  dispatch: DispatchSchedulerChecksResult
}

/**
 * 手动立即运行：生成一条 manual 候选检查并立刻派发，显式跳过 precheck。
 * 不改 nextRunAt，也不占用原计划槽位。
 */
export function runScheduleNow(
  store: AdeStore,
  scheduleId: string,
  now: string | number = Date.now(),
  options: { precheckRunner?: SchedulePrecheckRunner } = {}
): RunScheduleNowResult {
  const at = toIso(now)
  const schedule = getSchedule(store, scheduleId)
  if (!schedule) throw new Error('调度不存在: ' + scheduleId)
  if (!schedule.enabled) throw new Error('调度已停用: ' + schedule.name)
  const order = schedule.orderId ? getWorkOrder(store, schedule.orderId) : null
  const windowStart = at
  const windowEnd = new Date(Date.parse(at) + 60_000).toISOString()
  const slotKey = 'manual:' + at
  const requested = requestSchedulerCheck(store, {
    projectId: schedule.projectId,
    orderId: schedule.orderId,
    orderVersion: order ? order.revision : 0,
    purpose: schedule.purpose + '#manual:' + at,
    windowStart,
    windowEnd,
    ruleVersion: schedule.ruleVersion,
    scheduleId: schedule.id,
    requiredScopes: schedule.requiredScopes,
    missedCount: 1,
    sources: [{
      kind: 'schedule',
      sourceId: schedule.id,
      at,
      slotKey,
      scheduledFor: at,
      timezone: schedule.timezone,
      manual: true,
      ruleVersion: schedule.ruleVersion
    }],
    at
  })
  insertSchedulerOccurrence(store, {
    scheduleId: schedule.id,
    slotKey,
    scheduledFor: at,
    checkKey: requested.check.checkKey,
    missed: false,
    createdAt: at
  })
  const dispatch = dispatchSchedulerChecks(store, {
    nowMs: Date.parse(at),
    projectId: schedule.projectId,
    skipPrecheck: true,
    ...(options.precheckRunner ? { precheckRunner: options.precheckRunner } : {})
  })
  return { check: getSchedulerCheck(store, requested.check.checkKey)!, dispatch }
}

export type { ManagerEventRecord }
