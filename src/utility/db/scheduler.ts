/**
 * ADE-13 持久化调度：调度定义、候选检查（检查去重）、租约、槽位与逐笔外部回执。
 *
 * 与既有 manager_events 分两层：这里只把「检查」变成待办的 manager_event
 * （scheduler_check:<checkKey>），领取 / 续期 / 重试 / needs_manual 仍走既有
 * manager_events 路径。scheduler_checks 自己的租约只保护「候选 → 入队」这一步。
 */
import { createHash } from 'node:crypto'
import type {
  LifecycleHookKind,
  ScheduleDefinition,
  ScheduleMissedPolicy,
  ScheduleOccurrenceRecord,
  ScheduleOccurrenceSkipStatus,
  SchedulePrecheck,
  ScheduleReceipt,
  ScheduleTrigger,
  ScheduleWriteActor,
  SchedulerCheckRecord,
  SchedulerCheckSource,
  SchedulerCheckStatus,
  SchedulerExternalReceiptRecord
} from '../../shared/scheduler-contracts'
import {
  DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS,
  DEFAULT_SCHEDULE_REQUIRED_SCOPES,
  SCHEDULE_EXECUTORS,
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_PRECHECK_WRITE_ACTORS,
  SCHEDULER_ALLOWED_SCOPES
} from '../../shared/scheduler-contracts'
import { previewNextRun, validateScheduleTrigger, isValidTimezone } from '../scheduler/preview-next-run'
import { getWorkOrder } from './work-orders'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export const DEFAULT_SCHEDULER_CHECK_LEASE_MS = 60_000

/** 只有四种可读的 source kind / hook kind 是外部输入，其余都由宿主产生。 */
export function schedulerCheckIdentity(input: {
  projectId: string
  orderId: string | null
  orderVersion: number
  purpose: string
  windowStart: string
  windowEnd: string
}): string {
  return JSON.stringify([
    input.projectId,
    input.orderId,
    input.orderVersion,
    input.purpose,
    input.windowStart,
    input.windowEnd
  ])
}

/** 检查去重键：工单版本 / 检查目的 / 观察窗口；与外部操作幂等键无关。 */
export function schedulerCheckKey(input: {
  projectId: string
  orderId: string | null
  orderVersion: number
  purpose: string
  windowStart: string
  windowEnd: string
}): string {
  const hash = createHash('sha256').update(schedulerCheckIdentity(input)).digest('hex').slice(0, 32)
  return 'schedchk_' + hash
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function parseTrigger(raw: unknown): ScheduleTrigger {
  const text = typeof raw === 'string' ? raw : '{}'
  try {
    return JSON.parse(text) as ScheduleTrigger
  } catch {
    return { kind: 'daily', localTime: '00:00' }
  }
}

function parseReceipt(raw: unknown): ScheduleReceipt | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as ScheduleReceipt
  } catch {
    return null
  }
}

function parsePrecheck(row: SqlRow): SchedulePrecheck | null {
  const command = row.precheck_command == null ? '' : String(row.precheck_command).trim()
  if (!command) return null
  const timeoutRaw = row.precheck_timeout_ms
  const timeoutMs =
    timeoutRaw == null || timeoutRaw === ''
      ? DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS
      : Number(timeoutRaw)
  return {
    command,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS
  }
}

function parseGraceMinutes(raw: unknown): number | null {
  if (raw == null || raw === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

function rowToSchedule(row: SqlRow): ScheduleDefinition {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    orderId: row.order_id == null ? null : String(row.order_id),
    name: String(row.name),
    purpose: String(row.purpose),
    trigger: parseTrigger(row.trigger_json),
    timezone: String(row.timezone),
    ruleVersion: Number(row.rule_version),
    executor: String(row.executor) as ScheduleDefinition['executor'],
    requiredScopes: parseJsonArray<string>(row.required_scopes_json),
    costLimitUsd: Number(row.cost_limit_usd ?? 0),
    enabled: Number(row.enabled) === 1,
    missedPolicy: String(row.missed_policy) as ScheduleMissedPolicy,
    precheck: parsePrecheck(row),
    missedRunGraceMinutes: parseGraceMinutes(row.missed_run_grace_minutes),
    nextRunAt: row.next_run_at == null ? null : String(row.next_run_at),
    lastScheduledSlot: row.last_scheduled_slot == null ? null : String(row.last_scheduled_slot),
    lastReceipt: parseReceipt(row.last_receipt_json),
    dependsOnScheduleIds: parseJsonArray<string>(row.depends_on_schedule_ids_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    disabledAt: row.disabled_at == null ? null : String(row.disabled_at)
  }
}

function normalizeTrigger(trigger: ScheduleTrigger): ScheduleTrigger {
  if (trigger.kind === 'once') return { kind: 'once', localDateTime: trigger.localDateTime }
  if (trigger.kind === 'daily') return { kind: 'daily', localTime: trigger.localTime }
  return {
    kind: 'weekly',
    localTime: trigger.localTime,
    weekdays: [...new Set(trigger.weekdays)].sort((a, b) => a - b)
  }
}

function assertScopes(scopes: readonly string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) throw new Error('调度必须声明最小授权 requiredScopes')
  const unique = [...new Set(scopes.map((scope) => String(scope).trim()))]
  for (const scope of unique) {
    if (!(SCHEDULER_ALLOWED_SCOPES as readonly string[]).includes(scope)) {
      throw new Error('调度最小授权超出白名单（不能委派外部发布/付款等动作）: ' + scope)
    }
  }
  return unique
}

function assertCostLimit(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('调度费用限制 costLimitUsd 必须是非负有限数字')
  }
  return value
}

export function canWriteSchedulePrecheck(actor: ScheduleWriteActor | undefined): boolean {
  return actor !== undefined && (SCHEDULE_PRECHECK_WRITE_ACTORS as readonly string[]).includes(actor)
}

function assertPrecheckWrite(actor: ScheduleWriteActor | undefined, changing: boolean): void {
  if (!changing) return
  if (!canWriteSchedulePrecheck(actor)) {
    throw new Error('precheck.command 仅允许 CEO 或受审项目配置写入/修改，禁止普通成员回合或非受控输入改写')
  }
}

function normalizePrecheck(precheck: SchedulePrecheck | null | undefined): SchedulePrecheck | null {
  if (precheck == null) return null
  const command = String(precheck.command ?? '').trim()
  if (!command) throw new Error('调度 precheck.command 不能为空')
  if (command.length > 2000) throw new Error('调度 precheck.command 过长')
  const timeoutMs = precheck.timeoutMs ?? DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10 * 60_000) {
    throw new Error('调度 precheck.timeoutMs 必须是 1 到 600000 的整数毫秒')
  }
  return { command, timeoutMs }
}

function normalizeGraceMinutes(value: number | null | undefined): number | null {
  if (value == null) return null
  if (!Number.isInteger(value) || value < 0) {
    throw new Error('调度 missedRunGraceMinutes 必须是非负整数或 null')
  }
  return value
}

function precheckEquals(a: SchedulePrecheck | null, b: SchedulePrecheck | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.command === b.command && (a.timeoutMs ?? DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS) === (b.timeoutMs ?? DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS)
}

export interface CreateScheduleInput {
  projectId: string
  orderId?: string | null
  name: string
  purpose: string
  trigger: ScheduleTrigger
  timezone: string
  executor?: ScheduleDefinition['executor']
  requiredScopes?: string[]
  costLimitUsd?: number
  missedPolicy?: ScheduleMissedPolicy
  enabled?: boolean
  dependsOnScheduleIds?: string[]
  precheck?: SchedulePrecheck | null
  missedRunGraceMinutes?: number | null
  /** 写入来源。设置或修改 precheck 时必须是 ceo 或 reviewed_project_config。 */
  actor?: ScheduleWriteActor
  /** 保存时刻（决定 nextRunAt）；缺省 nowIso()。 */
  now?: string
}

export function getSchedule(store: AdeStore, scheduleId: string): ScheduleDefinition | null {
  const row = store.db.prepare('SELECT * FROM scheduler_schedules WHERE id = ?').get(scheduleId) as SqlRow | undefined
  return row ? rowToSchedule(row) : null
}

export function listSchedules(
  store: AdeStore,
  filter: { projectId?: string; enabled?: boolean; orderId?: string } = {}
): ScheduleDefinition[] {
  const clauses: string[] = []
  const params: Array<string | number> = []
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.enabled !== undefined) { clauses.push('enabled = ?'); params.push(filter.enabled ? 1 : 0) }
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare(`SELECT * FROM scheduler_schedules${where} ORDER BY created_at ASC, rowid ASC`)
    .all(...params) as SqlRow[]
  return rows.map(rowToSchedule)
}

export function createSchedule(store: AdeStore, input: CreateScheduleInput): ScheduleDefinition {
  const project = store.getProject(input.projectId)
  if (!project) throw new Error('项目不存在: ' + input.projectId)
  const name = String(input.name ?? '').trim()
  const purpose = String(input.purpose ?? '').trim()
  if (!name) throw new Error('调度需要 name')
  if (!purpose) throw new Error('调度需要检查目的 purpose')
  const triggerError = validateScheduleTrigger(input.trigger)
  if (triggerError) throw new Error(triggerError)
  if (!isValidTimezone(input.timezone)) throw new Error('无效时区: ' + input.timezone)
  const executor = input.executor ?? 'manager'
  if (!(SCHEDULE_EXECUTORS as readonly string[]).includes(executor)) throw new Error('未知执行人: ' + executor)
  const requiredScopes = assertScopes(input.requiredScopes ?? [...DEFAULT_SCHEDULE_REQUIRED_SCOPES])
  const costLimitUsd = assertCostLimit(input.costLimitUsd ?? 0)
  const missedPolicy = input.missedPolicy ?? 'coalesce'
  if (!(SCHEDULE_MISSED_POLICIES as readonly string[]).includes(missedPolicy)) {
    throw new Error('未知错过执行策略: ' + String(missedPolicy))
  }
  const orderId = input.orderId ?? null
  if (orderId !== null) {
    const order = getWorkOrder(store, orderId)
    if (!order) throw new Error('工单不存在: ' + orderId)
    if (order.projectId !== input.projectId) throw new Error('工单不属于该项目')
  }
  const dependsOnScheduleIds = [...new Set(input.dependsOnScheduleIds ?? [])]
  for (const dependencyId of dependsOnScheduleIds) {
    const dependency = getSchedule(store, dependencyId)
    if (!dependency) throw new Error('依赖的调度不存在: ' + dependencyId)
    if (dependency.projectId !== input.projectId) throw new Error('依赖的调度不属于同一项目')
  }
  const precheck = normalizePrecheck(input.precheck ?? null)
  assertPrecheckWrite(input.actor, precheck !== null)
  const missedRunGraceMinutes = normalizeGraceMinutes(
    input.missedRunGraceMinutes === undefined ? null : input.missedRunGraceMinutes
  )
  const now = input.now ?? nowIso()
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) throw new Error('无效的 now')
  const normalized = normalizeTrigger(input.trigger)
  const next = previewNextRun({ timezone: input.timezone, trigger: normalized }, nowMs)
  const id = newId('sched')
  store.db
    .prepare(
      `INSERT INTO scheduler_schedules (
         id, project_id, order_id, name, purpose, trigger_json, timezone, rule_version,
         executor, required_scopes_json, cost_limit_usd, enabled, missed_policy, next_run_at,
         last_scheduled_slot, last_receipt_json, depends_on_schedule_ids_json,
         precheck_command, precheck_timeout_ms, missed_run_grace_minutes,
         created_at, updated_at, disabled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      orderId,
      name,
      purpose,
      JSON.stringify(normalized),
      input.timezone,
      executor,
      JSON.stringify(requiredScopes),
      costLimitUsd,
      input.enabled === false ? 0 : 1,
      missedPolicy,
      next ? next.at : null,
      JSON.stringify(dependsOnScheduleIds),
      precheck?.command ?? null,
      precheck?.timeoutMs ?? null,
      missedRunGraceMinutes,
      now,
      now,
      input.enabled === false ? now : null
    )
  return getSchedule(store, id)!
}

export interface UpdateScheduleInput {
  name?: string
  purpose?: string
  trigger?: ScheduleTrigger
  timezone?: string
  executor?: ScheduleDefinition['executor']
  requiredScopes?: string[]
  costLimitUsd?: number
  missedPolicy?: ScheduleMissedPolicy
  enabled?: boolean
  dependsOnScheduleIds?: string[]
  orderId?: string | null
  precheck?: SchedulePrecheck | null
  missedRunGraceMinutes?: number | null
}

/**
 * 修改调度。任何规则字段变化（触发条件 / 时区 / 授权 / 费用限制 / 依赖 / 工单）
 * 都让 ruleVersion +1，旧版本的候选检查在消费前会被门禁判为过期。
 */
export function updateSchedule(
  store: AdeStore,
  scheduleId: string,
  patch: UpdateScheduleInput,
  options: { now?: string; actor?: ScheduleWriteActor } = {}
): ScheduleDefinition {
  const current = getSchedule(store, scheduleId)
  if (!current) throw new Error('调度不存在: ' + scheduleId)
  const now = options.now ?? nowIso()
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) throw new Error('无效的 now')
  const nextTrigger = patch.trigger !== undefined ? normalizeTrigger(patch.trigger) : current.trigger
  const nextTimezone = patch.timezone ?? current.timezone
  const nextName = patch.name !== undefined ? String(patch.name).trim() : current.name
  const nextPurpose = patch.purpose !== undefined ? String(patch.purpose).trim() : current.purpose
  const nextExecutor = patch.executor ?? current.executor
  const nextScopes = patch.requiredScopes !== undefined ? assertScopes(patch.requiredScopes) : current.requiredScopes
  const nextCostLimit = patch.costLimitUsd !== undefined ? assertCostLimit(patch.costLimitUsd) : current.costLimitUsd
  const nextMissedPolicy = patch.missedPolicy ?? current.missedPolicy
  const nextDepends = patch.dependsOnScheduleIds !== undefined ? [...new Set(patch.dependsOnScheduleIds)] : current.dependsOnScheduleIds
  const nextOrderId = patch.orderId !== undefined ? patch.orderId : current.orderId
  const nextEnabled = patch.enabled !== undefined ? patch.enabled === true : current.enabled
  const nextPrecheck = patch.precheck !== undefined ? normalizePrecheck(patch.precheck) : current.precheck
  const nextGrace =
    patch.missedRunGraceMinutes !== undefined
      ? normalizeGraceMinutes(patch.missedRunGraceMinutes)
      : current.missedRunGraceMinutes
  assertPrecheckWrite(options.actor, patch.precheck !== undefined && !precheckEquals(nextPrecheck, current.precheck))
  if (!nextName) throw new Error('调度需要 name')
  if (!nextPurpose) throw new Error('调度需要检查目的 purpose')
  const triggerError = validateScheduleTrigger(nextTrigger)
  if (triggerError) throw new Error(triggerError)
  if (!isValidTimezone(nextTimezone)) throw new Error('无效时区: ' + nextTimezone)
  if (!(SCHEDULE_EXECUTORS as readonly string[]).includes(nextExecutor)) throw new Error('未知执行人')
  if (!(SCHEDULE_MISSED_POLICIES as readonly string[]).includes(nextMissedPolicy)) throw new Error('未知错过执行策略')
  for (const dependencyId of nextDepends) {
    if (dependencyId === scheduleId) throw new Error('调度不能依赖自己')
    const dependency = getSchedule(store, dependencyId)
    if (!dependency) throw new Error('依赖的调度不存在: ' + dependencyId)
    if (dependency.projectId !== current.projectId) throw new Error('依赖的调度不属于同一项目')
  }
  if (nextOrderId !== null) {
    const order = getWorkOrder(store, nextOrderId)
    if (!order) throw new Error('工单不存在: ' + nextOrderId)
    if (order.projectId !== current.projectId) throw new Error('工单不属于该项目')
  }
  const ruleChanged =
    JSON.stringify(nextTrigger) !== JSON.stringify(current.trigger) ||
    nextTimezone !== current.timezone ||
    nextExecutor !== current.executor ||
    JSON.stringify([...nextScopes].sort()) !== JSON.stringify([...current.requiredScopes].sort()) ||
    nextCostLimit !== current.costLimitUsd ||
    nextMissedPolicy !== current.missedPolicy ||
    JSON.stringify([...nextDepends].sort()) !== JSON.stringify([...current.dependsOnScheduleIds].sort()) ||
    nextOrderId !== current.orderId ||
    nextPurpose !== current.purpose ||
    !precheckEquals(nextPrecheck, current.precheck) ||
    nextGrace !== current.missedRunGraceMinutes
  const timingChanged =
    JSON.stringify(nextTrigger) !== JSON.stringify(current.trigger) ||
    nextTimezone !== current.timezone ||
    (nextEnabled && !current.enabled)
  let nextRunAt = current.nextRunAt
  if (timingChanged) {
    const preview = previewNextRun({ timezone: nextTimezone, trigger: nextTrigger }, nowMs)
    nextRunAt = preview ? preview.at : null
  }
  const ruleVersion = current.ruleVersion + (ruleChanged ? 1 : 0)
  store.db
    .prepare(
      `UPDATE scheduler_schedules SET
         name = ?, purpose = ?, trigger_json = ?, timezone = ?, rule_version = ?,
         executor = ?, required_scopes_json = ?, cost_limit_usd = ?, enabled = ?,
         missed_policy = ?, next_run_at = ?, depends_on_schedule_ids_json = ?,
         order_id = ?, precheck_command = ?, precheck_timeout_ms = ?, missed_run_grace_minutes = ?,
         updated_at = ?, disabled_at = ?
       WHERE id = ?`
    )
    .run(
      nextName,
      nextPurpose,
      JSON.stringify(nextTrigger),
      nextTimezone,
      ruleVersion,
      nextExecutor,
      JSON.stringify(nextScopes),
      nextCostLimit,
      nextEnabled ? 1 : 0,
      nextMissedPolicy,
      nextRunAt,
      JSON.stringify(nextDepends),
      nextOrderId,
      nextPrecheck?.command ?? null,
      nextPrecheck?.timeoutMs ?? null,
      nextGrace,
      now,
      nextEnabled ? null : current.disabledAt ?? now,
      scheduleId
    )
  return getSchedule(store, scheduleId)!
}

export function setScheduleEnabled(
  store: AdeStore,
  scheduleId: string,
  enabled: boolean,
  options: { now?: string } = {}
): ScheduleDefinition {
  return updateSchedule(store, scheduleId, { enabled }, options)
}

export function listDueSchedules(store: AdeStore, now: string, limit: number = 100): ScheduleDefinition[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM scheduler_schedules
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC, rowid ASC LIMIT ?`
    )
    .all(now, Math.max(1, Math.min(500, Math.floor(limit)))) as SqlRow[]
  return rows.map(rowToSchedule)
}

export function recordScheduleReceipt(
  store: AdeStore,
  scheduleId: string,
  receipt: ScheduleReceipt
): void {
  store.db
    .prepare('UPDATE scheduler_schedules SET last_receipt_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(receipt), receipt.at, scheduleId)
}

export function advanceScheduleAfterMaterialization(
  store: AdeStore,
  scheduleId: string,
  input: { nextRunAt: string | null; lastScheduledSlot: string | null; at: string }
): void {
  store.db
    .prepare(
      `UPDATE scheduler_schedules SET next_run_at = ?, last_scheduled_slot = ?, updated_at = ? WHERE id = ?`
    )
    .run(input.nextRunAt, input.lastScheduledSlot, input.at, scheduleId)
}

// ==================== 候选检查 ====================

function parseSources(raw: unknown): SchedulerCheckSource[] {
  return parseJsonArray<SchedulerCheckSource>(raw)
}

function rowToCheck(row: SqlRow): SchedulerCheckRecord {
  return {
    checkKey: String(row.check_key),
    projectId: String(row.project_id),
    orderId: row.order_id == null ? null : String(row.order_id),
    orderVersion: Number(row.order_version ?? 0),
    purpose: String(row.purpose),
    windowStart: String(row.window_start),
    windowEnd: String(row.window_end),
    ruleVersion: Number(row.rule_version ?? 0),
    scheduleId: row.schedule_id == null ? null : String(row.schedule_id),
    requiredScopes: parseJsonArray<string>(row.required_scopes_json),
    status: String(row.status) as SchedulerCheckStatus,
    missedCount: Number(row.missed_count ?? 0),
    sources: parseSources(row.sources_json),
    queuedEventId: row.queued_event_id == null ? null : String(row.queued_event_id),
    lastGateCode: row.last_gate_code == null ? null : String(row.last_gate_code),
    lastGateReason: row.last_gate_reason == null ? null : String(row.last_gate_reason),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseVersion: Number(row.lease_version ?? 0),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    consumedAt: row.consumed_at == null ? null : String(row.consumed_at)
  }
}

export function getSchedulerCheck(store: AdeStore, checkKey: string): SchedulerCheckRecord | null {
  const row = store.db.prepare('SELECT * FROM scheduler_checks WHERE check_key = ?').get(checkKey) as SqlRow | undefined
  return row ? rowToCheck(row) : null
}

export function listSchedulerChecks(
  store: AdeStore,
  filter: { projectId?: string; status?: SchedulerCheckStatus; checkKey?: string } = {}
): SchedulerCheckRecord[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status) }
  if (filter.checkKey !== undefined) { clauses.push('check_key = ?'); params.push(filter.checkKey) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare(`SELECT * FROM scheduler_checks${where} ORDER BY created_at ASC, rowid ASC`)
    .all(...params) as SqlRow[]
  return rows.map(rowToCheck)
}

export function getSchedulerCheckByEventId(store: AdeStore, eventId: string): SchedulerCheckRecord | null {
  const row = store.db
    .prepare('SELECT * FROM scheduler_checks WHERE queued_event_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(eventId) as SqlRow | undefined
  return row ? rowToCheck(row) : null
}

export interface RequestSchedulerCheckInput {
  projectId: string
  orderId: string | null
  orderVersion: number
  purpose: string
  windowStart: string
  windowEnd: string
  ruleVersion: number
  scheduleId?: string | null
  requiredScopes?: string[]
  missedCount?: number
  sources: SchedulerCheckSource[]
  at?: string
}

export interface RequestSchedulerCheckResult {
  created: boolean
  merged: boolean
  check: SchedulerCheckRecord
}

/**
 * 按（工单版本 / 检查目的 / 观察窗口）请求一条候选检查：已有同键检查则合并来源，
 * 不产生第二条检查或第二个 manager_event。终态（consumed/blocked/cancelled）也是幂等返回，
 * 不会把同一个观察窗口重新跑一遍。
 */
export function requestSchedulerCheck(
  store: AdeStore,
  input: RequestSchedulerCheckInput
): RequestSchedulerCheckResult {
  if (!store.getProject(input.projectId)) throw new Error('项目不存在: ' + input.projectId)
  const at = input.at ?? nowIso()
  if (!Number.isFinite(Date.parse(input.windowStart)) || !Number.isFinite(Date.parse(input.windowEnd))) {
    throw new Error('检查需要有效的观察窗口 windowStart/windowEnd')
  }
  if (Date.parse(input.windowEnd) <= Date.parse(input.windowStart)) {
    throw new Error('观察窗口 windowEnd 必须晚于 windowStart')
  }
  if (!input.purpose.trim()) throw new Error('检查缺少 purpose')
  if (!Number.isInteger(input.orderVersion) || input.orderVersion < 0) throw new Error('检查 orderVersion 必须是非负整数')
  const checkKey = schedulerCheckKey(input)
  const existing = getSchedulerCheck(store, checkKey)
  if (existing) {
    if (existing.status !== 'candidate' && existing.status !== 'queued') {
      return { created: false, merged: false, check: existing }
    }
    const seen = new Set(existing.sources.map((source) => JSON.stringify(source)))
    let merged = false
    const mergedSources = [...existing.sources]
    for (const source of input.sources) {
      const fingerprint = JSON.stringify(source)
      if (seen.has(fingerprint)) continue
      seen.add(fingerprint)
      mergedSources.push(source)
      merged = true
    }
    if (merged) {
      const mergedScopes = [...new Set([...existing.requiredScopes, ...(input.requiredScopes ?? [])])]
      if (mergedScopes.length !== existing.requiredScopes.length) {
        assertScopes(mergedScopes)
      }
      store.db
        .prepare(
          `UPDATE scheduler_checks SET sources_json = ?, missed_count = ?, required_scopes_json = ?,
                  rule_version = CASE WHEN rule_version = 0 THEN ? ELSE rule_version END,
                  schedule_id = COALESCE(schedule_id, ?), last_gate_code = ?, last_gate_reason = ?,
                  updated_at = ? WHERE check_key = ?`
        )
        .run(
          JSON.stringify(mergedSources),
          Math.max(existing.missedCount, input.missedCount ?? 0),
          JSON.stringify(mergedScopes),
          input.ruleVersion,
          input.scheduleId ?? null,
          existing.lastGateCode,
          existing.lastGateReason,
          at,
          checkKey
        )
    }
    return { created: false, merged, check: getSchedulerCheck(store, checkKey)! }
  }
  const requiredScopes = assertScopes(input.requiredScopes ?? [...DEFAULT_SCHEDULE_REQUIRED_SCOPES])
  store.db
    .prepare(
      `INSERT INTO scheduler_checks (
         check_key, project_id, order_id, order_version, purpose, window_start, window_end,
         rule_version, schedule_id, required_scopes_json, status, missed_count, sources_json,
         queued_event_id, last_gate_code, last_gate_reason, lease_owner, lease_version,
         lease_expires_at, created_at, updated_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, NULL, NULL, NULL, NULL, 0, NULL, ?, ?, NULL)`
    )
    .run(
      checkKey,
      input.projectId,
      input.orderId,
      input.orderVersion,
      input.purpose,
      input.windowStart,
      input.windowEnd,
      input.ruleVersion,
      input.scheduleId ?? null,
      JSON.stringify(requiredScopes),
      input.missedCount ?? 0,
      JSON.stringify(input.sources),
      at,
      at
    )
  return { created: true, merged: false, check: getSchedulerCheck(store, checkKey)! }
}

// ==================== 槽位与外部回执 ====================

function rowToOccurrence(row: SqlRow): ScheduleOccurrenceRecord {
  return {
    id: String(row.id),
    scheduleId: String(row.schedule_id),
    slotKey: String(row.slot_key),
    scheduledFor: String(row.scheduled_for),
    checkKey: String(row.check_key),
    missed: Number(row.missed) === 1,
    skipStatus: (row.skip_status == null ? 'materialized' : String(row.skip_status)) as ScheduleOccurrenceSkipStatus,
    createdAt: String(row.created_at)
  }
}

export function insertSchedulerOccurrence(
  store: AdeStore,
  input: {
    scheduleId: string
    slotKey: string
    scheduledFor: string
    checkKey: string
    missed: boolean
    skipStatus?: ScheduleOccurrenceSkipStatus
    createdAt?: string
  }
): ScheduleOccurrenceRecord {
  const existing = store.db
    .prepare('SELECT * FROM scheduler_occurrences WHERE schedule_id = ? AND slot_key = ?')
    .get(input.scheduleId, input.slotKey) as SqlRow | undefined
  if (existing) return rowToOccurrence(existing)
  const id = newId('schocc')
  store.db
    .prepare(
      `INSERT INTO scheduler_occurrences (id, schedule_id, slot_key, scheduled_for, check_key, missed, skip_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.scheduleId,
      input.slotKey,
      input.scheduledFor,
      input.checkKey,
      input.missed ? 1 : 0,
      input.skipStatus ?? 'materialized',
      input.createdAt ?? nowIso()
    )
  return rowToOccurrence(
    store.db.prepare('SELECT * FROM scheduler_occurrences WHERE id = ?').get(id) as SqlRow
  )
}

export function listSchedulerOccurrences(
  store: AdeStore,
  filter: { scheduleId?: string; checkKey?: string } = {}
): ScheduleOccurrenceRecord[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.scheduleId !== undefined) { clauses.push('schedule_id = ?'); params.push(filter.scheduleId) }
  if (filter.checkKey !== undefined) { clauses.push('check_key = ?'); params.push(filter.checkKey) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare(`SELECT * FROM scheduler_occurrences${where} ORDER BY scheduled_for ASC, rowid ASC`)
    .all(...params) as SqlRow[]
  return rows.map(rowToOccurrence)
}

export interface RecordSchedulerExternalReceiptInput {
  occurrenceId: string
  externalActionKey: string
  status: 'succeeded' | 'failed' | 'unknown'
  amountUsd?: number | null
  receipt?: unknown
  at?: string
}

export interface SchedulerExternalReceipt extends SchedulerExternalReceiptRecord {}

/**
 * 逐笔外部回执：每次外部操作有自己的 externalActionKey（与 checkKey 分开），
 * 同一 externalActionKey 只能记一次，不会因为检查被合并就互相覆盖。
 */
export function recordSchedulerExternalReceipt(
  store: AdeStore,
  input: RecordSchedulerExternalReceiptInput
): SchedulerExternalReceiptRecord {
  const occurrence = store.db
    .prepare('SELECT * FROM scheduler_occurrences WHERE id = ?')
    .get(input.occurrenceId) as SqlRow | undefined
  if (!occurrence) throw new Error('调度槽位不存在: ' + input.occurrenceId)
  if (!input.externalActionKey || !input.externalActionKey.trim()) throw new Error('外部操作幂等键不能为空')
  const checkKey = String(occurrence.check_key)
  if (input.externalActionKey === checkKey) throw new Error('外部操作幂等键必须与检查去重键分开')
  const scheduleId = String(occurrence.schedule_id)
  const schedule = store.db.prepare('SELECT project_id FROM scheduler_schedules WHERE id = ?').get(scheduleId) as SqlRow | undefined
  if (!schedule) throw new Error('调度槽位所属调度不存在')
  const at = input.at ?? nowIso()
  const id = newId('schrcpt')
  store.db
    .prepare(
      `INSERT INTO scheduler_external_receipts (
         id, project_id, schedule_id, occurrence_id, check_key, external_action_key,
         status, amount_usd, receipt_json, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      String(schedule.project_id),
      scheduleId,
      input.occurrenceId,
      checkKey,
      input.externalActionKey.trim(),
      input.status,
      input.amountUsd ?? null,
      JSON.stringify(input.receipt ?? null),
      at
    )
  return getSchedulerExternalReceipt(store, id)!
}

function rowToExternalReceipt(row: SqlRow): SchedulerExternalReceiptRecord {
  let receipt: unknown = null
  try { receipt = JSON.parse(String(row.receipt_json ?? 'null')) } catch { receipt = null }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    scheduleId: String(row.schedule_id),
    occurrenceId: String(row.occurrence_id),
    checkKey: String(row.check_key),
    externalActionKey: String(row.external_action_key),
    status: String(row.status) as SchedulerExternalReceiptRecord['status'],
    amountUsd: row.amount_usd == null ? null : Number(row.amount_usd),
    receipt,
    recordedAt: String(row.recorded_at)
  }
}

export function getSchedulerExternalReceipt(store: AdeStore, id: string): SchedulerExternalReceiptRecord | null {
  const row = store.db.prepare('SELECT * FROM scheduler_external_receipts WHERE id = ?').get(id) as SqlRow | undefined
  return row ? rowToExternalReceipt(row) : null
}

export function listSchedulerExternalReceipts(
  store: AdeStore,
  filter: { scheduleId?: string; checkKey?: string; occurrenceId?: string } = {}
): SchedulerExternalReceiptRecord[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.scheduleId !== undefined) { clauses.push('schedule_id = ?'); params.push(filter.scheduleId) }
  if (filter.checkKey !== undefined) { clauses.push('check_key = ?'); params.push(filter.checkKey) }
  if (filter.occurrenceId !== undefined) { clauses.push('occurrence_id = ?'); params.push(filter.occurrenceId) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare(`SELECT * FROM scheduler_external_receipts${where} ORDER BY recorded_at ASC, rowid ASC`)
    .all(...params) as SqlRow[]
  return rows.map(rowToExternalReceipt)
}

// ==================== 候选检查租约 ====================

export interface SchedulerCheckClaim {
  checkKey: string
  owner: string
  leaseVersion: number
  check: SchedulerCheckRecord
}

export function claimSchedulerChecks(
  store: AdeStore,
  options: { owner: string; nowMs?: number; leaseMs?: number; limit?: number; projectId?: string } 
): SchedulerCheckClaim[] {
  const nowMs = options.nowMs ?? Date.now()
  const at = new Date(nowMs).toISOString()
  const leaseMs = Math.max(1, Math.floor(options.leaseMs ?? DEFAULT_SCHEDULER_CHECK_LEASE_MS))
  const expiresAt = new Date(nowMs + leaseMs).toISOString()
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 50)))
  const params: string[] = [at]
  let projectClause = ''
  if (options.projectId) { projectClause = ' AND project_id = ?'; params.push(options.projectId) }
  const rows = store.db
    .prepare(
      `SELECT check_key FROM scheduler_checks
        WHERE status = 'candidate' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)${projectClause}
        ORDER BY created_at ASC, rowid ASC LIMIT ?`
    )
    .all(...params, limit) as SqlRow[]
  const claims: SchedulerCheckClaim[] = []
  for (const row of rows) {
    const checkKey = String(row.check_key)
    const claim = withTransaction(store, (): SchedulerCheckClaim | null => {
      const changes = store.db
        .prepare(
          `UPDATE scheduler_checks SET lease_owner = ?, lease_version = lease_version + 1,
                  lease_expires_at = ?, updated_at = ?
            WHERE check_key = ? AND status = 'candidate'
              AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .run(options.owner, expiresAt, at, checkKey, at).changes
      if (Number(changes) !== 1) return null
      const claimed = getSchedulerCheck(store, checkKey)!
      return { checkKey, owner: options.owner, leaseVersion: claimed.leaseVersion, check: claimed }
    })
    if (claim) claims.push(claim)
  }
  return claims
}

function leaseConditionMet(store: AdeStore, claim: SchedulerCheckClaim): boolean {
  const row = store.db
    .prepare('SELECT 1 AS ok FROM scheduler_checks WHERE check_key = ? AND lease_version = ? AND lease_owner = ? AND status = ?')
    .get(claim.checkKey, claim.leaseVersion, claim.owner, claim.check.status) as SqlRow | undefined
  return Boolean(row)
}

export function commitSchedulerCheckQueued(
  store: AdeStore,
  claim: SchedulerCheckClaim,
  eventId: string,
  at: string = nowIso()
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET status = 'queued', queued_event_id = ?, lease_owner = NULL,
              lease_expires_at = NULL, last_gate_code = NULL, last_gate_reason = NULL, updated_at = ?
        WHERE check_key = ? AND lease_version = ? AND lease_owner = ? AND status = 'candidate'`
    )
    .run(eventId, at, claim.checkKey, claim.leaseVersion, claim.owner).changes
  return Number(changes) === 1
}

export function commitSchedulerCheckBlocked(
  store: AdeStore,
  claim: SchedulerCheckClaim,
  code: string,
  reason: string,
  at: string = nowIso()
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET status = 'blocked', last_gate_code = ?, last_gate_reason = ?,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE check_key = ? AND lease_version = ? AND lease_owner = ? AND status = 'candidate'`
    )
    .run(code, reason, at, claim.checkKey, claim.leaseVersion, claim.owner).changes
  return Number(changes) === 1
}

export function releaseSchedulerCheckLease(
  store: AdeStore,
  claim: SchedulerCheckClaim,
  gate?: { code: string | null; reason: string | null },
  at: string = nowIso()
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET lease_owner = NULL, lease_expires_at = NULL,
              last_gate_code = COALESCE(?, last_gate_code), last_gate_reason = COALESCE(?, last_gate_reason),
              updated_at = ?
        WHERE check_key = ? AND lease_version = ? AND lease_owner = ?`
    )
    .run(gate?.code ?? null, gate?.reason ?? null, at, claim.checkKey, claim.leaseVersion, claim.owner).changes
  return Number(changes) === 1
}

export function markSchedulerCheckConsumed(store: AdeStore, checkKey: string, at: string): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET status = 'consumed', consumed_at = ?, updated_at = ?
        WHERE check_key = ? AND status = 'queued'`
    )
    .run(at, at, checkKey).changes
  return Number(changes) === 1
}

export function markSchedulerCheckSkipped(
  store: AdeStore,
  claim: SchedulerCheckClaim,
  status: 'skipped_precheck' | 'skipped_missed_grace',
  code: string,
  reason: string,
  at: string = nowIso()
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET status = ?, last_gate_code = ?, last_gate_reason = ?,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE check_key = ? AND lease_version = ? AND lease_owner = ? AND status = 'candidate'`
    )
    .run(status, code, reason, at, claim.checkKey, claim.leaseVersion, claim.owner).changes
  if (Number(changes) === 1) {
    store.db
      .prepare(`UPDATE scheduler_occurrences SET skip_status = ? WHERE check_key = ?`)
      .run(status, claim.checkKey)
  }
  return Number(changes) === 1
}

export function insertTerminalSchedulerCheck(
  store: AdeStore,
  input: RequestSchedulerCheckInput & {
    status: 'skipped_missed_grace'
    code: string
    reason: string
  }
): SchedulerCheckRecord {
  const existing = getSchedulerCheck(store, schedulerCheckKey(input))
  if (existing) return existing
  const at = input.at ?? nowIso()
  const requiredScopes = assertScopes(input.requiredScopes ?? [...DEFAULT_SCHEDULE_REQUIRED_SCOPES])
  const checkKey = schedulerCheckKey(input)
  store.db
    .prepare(
      `INSERT INTO scheduler_checks (
         check_key, project_id, order_id, order_version, purpose, window_start, window_end,
         rule_version, schedule_id, required_scopes_json, status, missed_count, sources_json,
         queued_event_id, last_gate_code, last_gate_reason, lease_owner, lease_version,
         lease_expires_at, created_at, updated_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, NULL, ?, ?, NULL)`
    )
    .run(
      checkKey,
      input.projectId,
      input.orderId,
      input.orderVersion,
      input.purpose,
      input.windowStart,
      input.windowEnd,
      input.ruleVersion,
      input.scheduleId ?? null,
      JSON.stringify(requiredScopes),
      input.status,
      input.missedCount ?? 0,
      JSON.stringify(input.sources),
      input.code,
      input.reason,
      at,
      at
    )
  return getSchedulerCheck(store, checkKey)!
}

export function markSchedulerCheckBlockedByKey(
  store: AdeStore,
  checkKey: string,
  code: string,
  reason: string,
  at: string
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE scheduler_checks SET status = 'blocked', last_gate_code = ?, last_gate_reason = ?, updated_at = ?
        WHERE check_key = ? AND status = 'queued'`
    )
    .run(code, reason, at, checkKey).changes
  return Number(changes) === 1
}

export function setSchedulerCheckGate(
  store: AdeStore,
  checkKey: string,
  code: string | null,
  reason: string | null,
  at: string = nowIso()
): void {
  store.db
    .prepare('UPDATE scheduler_checks SET last_gate_code = ?, last_gate_reason = ?, updated_at = ? WHERE check_key = ?')
    .run(code, reason, at, checkKey)
}

export function leaseConditionStillHeld(store: AdeStore, claim: SchedulerCheckClaim): boolean {
  return leaseConditionMet(store, claim)
}

export type { LifecycleHookKind }
