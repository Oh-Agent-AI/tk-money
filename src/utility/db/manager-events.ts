/**
 * Manager 事件收件箱（SPEC V1.1 §10；TK-Money V1.3 INT-15 加入租约、有界重试与人工阻塞）。
 *
 * - eventId 是主键：重复投递只保留第一条（去重）。
 * - 领取按「状态 + 处理者 + 租约版本」做条件更新：只有抢到租约的处理者才能提交结果，
 *   旧处理者迟到的回执提交不上，调用方只能把它记进审计。
 * - 处理失败分两类：可重试的回到 pending，按调用方给出的恢复策略或默认 1 / 5 / 15 分钟退避；
 *   不可自动重试或达到上限的进入 needs_manual。进程退出后的过期租约按通用上限恢复。
 * - 同项目并发的第一道闸是调用方的回合闸门（bot/manager-events.ts），表上的条件更新是跨进程的最后一道。
 */
import type { ManagerEvent, ManagerEventType } from '../../shared/manager-contracts'
import { nowIso, type SqlRow, withTransaction } from './store-shared'
import type { AdeStore } from './store'

export type ManagerEventStatus = 'pending' | 'processing' | 'processed' | 'needs_manual'

/** 临时错误的退避间隔：第 1 次失败后等 1 分钟，第 2 次 5 分钟，第 3 次 15 分钟。 */
export const MANAGER_EVENT_BACKOFF_MS: readonly number[] = [60_000, 300_000, 900_000]

/** 一条事件最多自动处理的次数（含第一次）；用完后转为 needs_manual，等人工恢复。 */
export const DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS = 3

/**
 * 租约要覆盖一次回合的最长耗时（单次模型调用超时 + 墙钟上限：墙钟在两步之间检查，
 * 最后一次调用可以在上限到达前开始再跑满一个超时），并保留余量；
 * 回合运行期间处理者按租约的三分之一周期续期，见 renewManagerEventLeases。
 * V1.5 宿主策略默认解锁（规格 §2.4）：回合墙钟从 120 秒调到 240 秒后，一个回合实际
 * 最长约 240 + 60 = 300 秒，5 分钟租约一点余量都没有，因此调到 10 分钟。
 */
export const DEFAULT_MANAGER_EVENT_LEASE_MS = 10 * 60 * 1000

export interface ManagerEventRecord extends ManagerEvent {
  projectId: string
  payloadJson: string
  status: ManagerEventStatus
  /** 最近一次领取这条事件的回合；重试时据此核对该回合已经生效的动作回执 */
  turnId: string | null
  receivedAt: string
  processedAt: string | null
  /** 已经用掉的自动处理次数（领取时 +1） */
  attemptCount: number
  /** 每次领取 +1；提交结果时必须带上领取到的版本 */
  leaseVersion: number
  leaseExpiresAt: string | null
  /** 下一次允许自动领取的时间；NULL 表示随时可领取 */
  nextAttemptAt: string | null
  lastError: string | null
  priority: 'urgent' | 'high' | 'normal'
}

/** 租约引用：提交结果、续期时必须带上领取到的版本。 */
export interface ManagerEventLeaseRef {
  eventId: string
  leaseVersion: number
}

/**
 * 一次成功领取：租约引用 + 事件快照，以及此前处理过这条事件的所有回合
 * （崩溃或失败后用于核对哪些动作已经生效，重试时只继续未完成的部分）。
 */
export interface ManagerEventClaim extends ManagerEventLeaseRef {
  /** 领取这条事件的回合 */
  turnId: string
  event: ManagerEventRecord
  priorTurnIds: string[]
}

/** 一次领取怎么结束的。stale = 处理者的租约过期后被恢复，它迟到的提交没有生效。 */
export type ManagerEventAttemptOutcome = 'processed' | 'rescheduled' | 'needs_manual' | 'stale'

/** 一条事件的一次处理记录：被哪个回合领走、第几次尝试、怎么结束的。 */
export interface ManagerEventAttempt {
  eventId: string
  turnId: string
  attemptCount: number
  leaseVersion: number
  startedAt: string
  endedAt: string | null
  outcome: ManagerEventAttemptOutcome | null
  error: string | null
}

const ATTEMPT_COLUMNS = `
  event_id, turn_id, attempt_count, lease_version, started_at, ended_at, outcome, error`

function rowToAttempt(row: SqlRow): ManagerEventAttempt {
  return {
    eventId: String(row.event_id),
    turnId: String(row.turn_id),
    attemptCount: Number(row.attempt_count),
    leaseVersion: Number(row.lease_version),
    startedAt: String(row.started_at),
    endedAt: row.ended_at == null ? null : String(row.ended_at),
    outcome: row.outcome == null ? null : (String(row.outcome) as ManagerEventAttemptOutcome),
    error: row.error == null ? null : String(row.error)
  }
}

/** 一条事件的处理记录，按领取时间排序。 */
export function listManagerEventAttempts(store: AdeStore, eventId: string): ManagerEventAttempt[] {
  const rows = store.db
    .prepare(
      `SELECT ${ATTEMPT_COLUMNS} FROM manager_event_attempts
        WHERE event_id = ? ORDER BY started_at ASC, rowid ASC`
    )
    .all(eventId) as SqlRow[]
  return rows.map(rowToAttempt)
}

/** 处理过这条事件的所有回合，按领取时间排序。 */
export function listManagerEventTurnIds(store: AdeStore, eventId: string): string[] {
  return listManagerEventAttempts(store, eventId).map((attempt) => attempt.turnId)
}

/**
 * 写入一次领取的记录；同一回合重复写时只补结束信息。
 * fallback 用于没有记录的回合（旧版本处理过的事件）：先按它补一行。
 */
function recordManagerEventAttempt(
  store: AdeStore,
  attempt: ManagerEventAttempt
): void {
  store.db
    .prepare(
      `INSERT INTO manager_event_attempts (${ATTEMPT_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id, turn_id) DO UPDATE SET
         ended_at = excluded.ended_at, outcome = excluded.outcome, error = excluded.error`
    )
    .run(
      attempt.eventId,
      attempt.turnId,
      attempt.attemptCount,
      attempt.leaseVersion,
      attempt.startedAt,
      attempt.endedAt,
      attempt.outcome,
      attempt.error
    )
}

const MANAGER_EVENT_TYPES: ReadonlySet<string> = new Set([
  'ceo_request',
  'task_failed',
  'task_review_ready',
  'task_accepted',
  'project_idle',
  'metric_updated',
  'work_order_recheck',
  'scheduled_check',
  'member_turn_finished',
  'task_comment_added',
  'decision_resolved',
  'task_blocked',
  'member_question',
  'waiting_external_due'
])

export function managerEventPriority(type: string): 'urgent' | 'high' | 'normal' {
  if (type === 'task_comment_added' || type === 'member_question' || type === 'task_failed' || type === 'task_blocked') {
    return 'urgent'
  }
  if (type === 'member_turn_finished' || type === 'task_review_ready' || type === 'waiting_external_due') {
    return 'high'
  }
  return 'normal'
}

function rowToManagerEvent(row: SqlRow): ManagerEventRecord {
  return {
    eventId: String(row.event_id),
    projectId: String(row.project_id),
    type: String(row.type) as ManagerEventType,
    ref: String(row.ref),
    occurredAt: String(row.occurred_at),
    stateVersion: Number(row.state_version),
    payloadJson: String(row.payload_json ?? '{}'),
    status: String(row.status) as ManagerEventStatus,
    turnId: row.turn_id == null ? null : String(row.turn_id),
    receivedAt: String(row.received_at),
    processedAt: row.processed_at == null ? null : String(row.processed_at),
    attemptCount: Number(row.attempt_count ?? 0),
    leaseVersion: Number(row.lease_version ?? 0),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    nextAttemptAt: row.next_attempt_at == null ? null : String(row.next_attempt_at),
    lastError: row.last_error == null ? null : String(row.last_error),
    priority: row.priority === 'urgent' || row.priority === 'high' ? row.priority : managerEventPriority(String(row.type))
  }
}

/** 第 attemptCount 次失败后的等待时长；超出退避表时取最后一档。 */
export function managerEventBackoffMs(
  attemptCount: number,
  backoffMs: readonly number[] = MANAGER_EVENT_BACKOFF_MS
): number {
  const schedule = backoffMs.length > 0 ? backoffMs : MANAGER_EVENT_BACKOFF_MS
  const index = Math.min(Math.max(Math.floor(attemptCount), 1), schedule.length) - 1
  return schedule[index]!
}

export function getManagerEvent(store: AdeStore, eventId: string): ManagerEventRecord | null {
  const row = store.db.prepare('SELECT * FROM manager_events WHERE event_id = ?').get(eventId) as
    | SqlRow
    | undefined
  return row ? rowToManagerEvent(row) : null
}

export interface EnqueueManagerEventResult {
  inserted: boolean
  duplicate: boolean
  record: ManagerEventRecord
}

/**
 * 投递一条事件。eventId 相同的重复投递不覆盖原记录，也不会重复唤醒。
 */
export function enqueueManagerEvent(
  store: AdeStore,
  projectId: string,
  event: ManagerEvent,
  payload?: unknown,
  at: string = nowIso()
): EnqueueManagerEventResult {
  if (!store.getProject(projectId)) {
    throw new Error(`项目不存在：${projectId}`)
  }
  if (!event.eventId || !event.eventId.trim()) throw new Error('事件缺少 eventId')
  if (!MANAGER_EVENT_TYPES.has(event.type)) throw new Error(`未知事件类型：${String(event.type)}`)
  if (!event.ref || !event.ref.trim()) throw new Error('事件缺少 ref')
  if (!Number.isFinite(event.stateVersion) || event.stateVersion < 0) {
    throw new Error('事件 stateVersion 必须是非负有限数字')
  }
  const existing = getManagerEvent(store, event.eventId)
  if (existing) {
    return { inserted: false, duplicate: true, record: existing }
  }
  store.db
    .prepare(
      `INSERT INTO manager_events (
         event_id, project_id, type, ref, occurred_at, state_version, payload_json,
         status, turn_id, received_at, processed_at,
         attempt_count, lease_version, lease_expires_at, next_attempt_at, last_error, priority
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, 0, 0, NULL, NULL, NULL, ?)`
    )
    .run(
      event.eventId,
      projectId,
      event.type,
      event.ref,
      event.occurredAt,
      event.stateVersion,
      payload === undefined ? '{}' : JSON.stringify(payload),
      at,
      managerEventPriority(event.type)
    )
  return { inserted: true, duplicate: false, record: getManagerEvent(store, event.eventId)! }
}

/**
 * 到了领取时间的 pending 事件。退避中的事件（nextAttemptAt 在未来）不会被领走；
 * includeNotDue 用于人工触发的立即处理。
 */
export function listPendingManagerEvents(
  store: AdeStore,
  projectId: string,
  limit: number = 100,
  now: string = nowIso(),
  options: { includeNotDue?: boolean } = {}
): ManagerEventRecord[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const dueClause = options.includeNotDue === true ? '' : ' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)'
  const params: Array<string | number> = options.includeNotDue === true ? [projectId] : [projectId, now]
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_events
        WHERE project_id = ? AND status = 'pending'${dueClause}
        ORDER BY CASE COALESCE(priority, 'normal')
                   WHEN 'urgent' THEN 0
                   WHEN 'high' THEN 1
                   ELSE 2
                 END ASC,
                 occurred_at ASC, rowid ASC
        LIMIT ?`
    )
    .all(...params, safeLimit) as SqlRow[]
  return rows.map(rowToManagerEvent)
}

/** 仍在退避中的 pending 事件最早到期时间（ISO）；没有则返回 null。 */
export function getEarliestPendingManagerEventRetryAt(store: AdeStore, projectId: string): string | null {
  const row = store.db
    .prepare(
      `SELECT MIN(next_attempt_at) AS at FROM manager_events
        WHERE project_id = ? AND status = 'pending' AND next_attempt_at IS NOT NULL`
    )
    .get(projectId) as SqlRow | undefined
  return row?.at == null ? null : String(row.at)
}

/** 全部 pending 事件数，含还在退避中的。 */
export function countPendingManagerEvents(store: AdeStore, projectId: string): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM manager_events WHERE project_id = ? AND status = 'pending'")
    .get(projectId) as SqlRow
  return Number(row.n)
}

export function listManagerEventsNeedingManual(store: AdeStore, projectId: string): ManagerEventRecord[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_events
        WHERE project_id = ? AND status = 'needs_manual'
        ORDER BY received_at ASC, rowid ASC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToManagerEvent)
}

/**
 * 最近一次成功批处理的完成时间，用于同项目后台唤醒频控（不是去重）。
 * 排除 ceo_request：CEO 消息走同步回合、不占后台频控窗口，避免一条 CEO 消息压低其后
 * 10 分钟内所有后台任务事件（task_failed / task_review_ready / task_blocked）的唤醒。
 */
export function getLastManagerEventProcessedAt(
  store: AdeStore,
  projectId: string
): string | null {
  const row = store.db
    .prepare(
      "SELECT MAX(processed_at) AS last_at FROM manager_events WHERE project_id = ? AND status = 'processed' AND type != 'ceo_request'"
    )
    .get(projectId) as SqlRow | undefined
  return row?.last_at == null ? null : String(row.last_at)
}

// ==================== 领取、续期与提交 ====================

/**
 * 领取一批事件：只有仍为 pending 且到了领取时间的事件才会被领走，每次领取让租约版本 +1。
 * includeNotDue 用于人工触发的立即处理（退避中的事件也领走；尝试次数照常累加，上限不变）。
 * 调用方必须保存返回的 leaseVersion——提交结果时版本对不上的回执一律视为迟到。
 */
export function claimManagerEvents(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[],
  turnId: string,
  options: { leaseMs?: number; at?: string; includeNotDue?: boolean } = {}
): ManagerEventClaim[] {
  const at = options.at ?? nowIso()
  const leaseMs = options.leaseMs ?? DEFAULT_MANAGER_EVENT_LEASE_MS
  const leaseExpiresAt = new Date(Date.parse(at) + leaseMs).toISOString()
  const dueClause = options.includeNotDue === true ? '' : ' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)'
  const statement = store.db.prepare(
    `UPDATE manager_events
        SET status = 'processing', turn_id = ?, processed_at = NULL,
            attempt_count = attempt_count + 1, lease_version = lease_version + 1,
            lease_expires_at = ?, next_attempt_at = NULL
      WHERE project_id = ? AND event_id = ? AND status = 'pending'${dueClause}`
  )
  const claims: ManagerEventClaim[] = []
  for (const eventId of eventIds) {
    const claim = withTransaction(store, (): ManagerEventClaim | null => {
      const current = store.db
        .prepare('SELECT status, turn_id, received_at FROM manager_events WHERE project_id = ? AND event_id = ?')
        .get(projectId, eventId) as SqlRow | undefined
      if (!current || current.status !== 'pending') return null
      const params: Array<string | number> = [turnId, leaseExpiresAt, projectId, eventId]
      if (options.includeNotDue !== true) params.push(at)
      if (Number(statement.run(...params).changes) !== 1) return null
      // 租约版本以更新后的行为准（条件更新成功即本次持有），不靠更新前的读数推算
      const claimed = getManagerEvent(store, eventId)!
      const priorTurnIds = listManagerEventTurnIds(store, eventId)
      // 旧版本处理这条事件的回合没有记录：按事件行补一行，重试时才能核对它已生效的动作
      const previousTurnId = current.turn_id == null ? null : String(current.turn_id)
      if (previousTurnId !== null && !priorTurnIds.includes(previousTurnId)) {
        recordManagerEventAttempt(store, {
          eventId,
          turnId: previousTurnId,
          attemptCount: 0,
          leaseVersion: 0,
          startedAt: String(current.received_at),
          endedAt: null,
          outcome: null,
          error: null
        })
        priorTurnIds.push(previousTurnId)
      }
      recordManagerEventAttempt(store, {
        eventId,
        turnId,
        attemptCount: claimed.attemptCount,
        leaseVersion: claimed.leaseVersion,
        startedAt: at,
        endedAt: null,
        outcome: null,
        error: null
      })
      return { eventId, leaseVersion: claimed.leaseVersion, turnId, event: claimed, priorTurnIds }
    })
    if (claim) claims.push(claim)
  }
  return claims
}

/** 给一次领取的记录补上结束信息。 */
function finishManagerEventAttempt(
  store: AdeStore,
  eventId: string,
  turnId: string,
  outcome: ManagerEventAttemptOutcome,
  error: string | null,
  at: string
): void {
  const changes = store.db
    .prepare('UPDATE manager_event_attempts SET ended_at = ?, outcome = ?, error = ? WHERE event_id = ? AND turn_id = ?')
    .run(at, outcome, error, eventId, turnId).changes
  // 这个回合还没有记录（旧版本处理过的事件）：补一行，带上结束信息
  if (Number(changes) !== 1) {
    const receivedAt = store.db
      .prepare('SELECT received_at FROM manager_events WHERE event_id = ?')
      .get(eventId) as SqlRow | undefined
    if (!receivedAt) return
    recordManagerEventAttempt(store, {
      eventId,
      turnId,
      attemptCount: 0,
      leaseVersion: 0,
      startedAt: String(receivedAt.received_at),
      endedAt: at,
      outcome,
      error
    })
  }
}

/** 处理者还在运行时给租约续期；只续自己持有的（租约版本一致且仍在处理中）。 */
export function renewManagerEventLeases(
  store: AdeStore,
  projectId: string,
  claims: readonly ManagerEventLeaseRef[],
  options: { leaseMs?: number; at?: string } = {}
): number {
  const at = options.at ?? nowIso()
  const leaseMs = options.leaseMs ?? DEFAULT_MANAGER_EVENT_LEASE_MS
  const leaseExpiresAt = new Date(Date.parse(at) + leaseMs).toISOString()
  const statement = store.db.prepare(
    `UPDATE manager_events SET lease_expires_at = ?
      WHERE project_id = ? AND event_id = ? AND status = 'processing' AND lease_version = ?`
  )
  let renewed = 0
  for (const claim of claims) {
    renewed += Number(statement.run(leaseExpiresAt, projectId, claim.eventId, claim.leaseVersion).changes)
  }
  return renewed
}

export interface ManagerEventCommitResult {
  /** 本次提交生效的事件 */
  applied: string[]
  /** 租约版本已变（被别的处理者领走或已恢复）的迟到回执；只能进审计，不得生效 */
  stale: string[]
}

/**
 * 正常完成：按事件 ID 与领取到的租约版本提交结果和处理时间。
 * turn_id 保留为处理这条事件的回合，供追踪与对账。
 */
export function completeManagerEvents(
  store: AdeStore,
  projectId: string,
  claims: readonly ManagerEventClaim[],
  at: string = nowIso()
): ManagerEventCommitResult {
  const statement = store.db.prepare(
    `UPDATE manager_events
        SET status = 'processed', processed_at = ?, lease_expires_at = NULL
      WHERE project_id = ? AND event_id = ? AND status = 'processing' AND lease_version = ?`
  )
  const result: ManagerEventCommitResult = { applied: [], stale: [] }
  for (const claim of claims) {
    const outcome = Number(statement.run(at, projectId, claim.eventId, claim.leaseVersion).changes) === 1
    ;(outcome ? result.applied : result.stale).push(claim.eventId)
    finishManagerEventAttempt(
      store,
      claim.eventId,
      claim.turnId,
      outcome ? 'processed' : 'stale',
      outcome ? null : '回合持有的租约已过期，事件已被恢复；这次提交不生效',
      at
    )
  }
  return result
}

export interface ManagerEventFailureCommit {
  /** 回到 pending、等待退避后重试的事件 */
  rescheduled: Array<{ eventId: string; attemptCount: number; nextAttemptAt: string }>
  /** 自动重试已用完、转为人工处理的事件 */
  needsManual: string[]
  /** 租约版本已变的迟到回执 */
  stale: string[]
}

/**
 * 处理失败：可重试的事件回到 pending 并排定下一次领取时间；已达到尝试上限的转为 needs_manual。
 * manual 用于必须由人处理的失败（登录失效、额度用完等）：重试没有意义，第一次就直接转为人工。
 * 两种情况都记下原因，等人工处理时能直接看到卡在哪里。
 */
export function failManagerEvents(
  store: AdeStore,
  projectId: string,
  claims: readonly ManagerEventClaim[],
  options: {
    error: string
    at?: string
    maxAttempts?: number
    manual?: boolean
    backoffMs?: readonly number[]
    retryAfterMs?: number | null
  }
): ManagerEventFailureCommit {
  const at = options.at ?? nowIso()
  const maxAttempts = options.maxAttempts ?? DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS
  const result: ManagerEventFailureCommit = { rescheduled: [], needsManual: [], stale: [] }
  for (const claim of claims) {
    const attemptCount = claim.event.attemptCount
    const giveUp = options.manual === true || attemptCount >= maxAttempts
    const delayMs = options.retryAfterMs != null
      ? Math.max(0, options.retryAfterMs)
      : managerEventBackoffMs(attemptCount, options.backoffMs)
    const nextAttemptAt = new Date(Date.parse(at) + delayMs).toISOString()
    const changes = store.db
      .prepare(
        `UPDATE manager_events
            SET status = ?, lease_expires_at = NULL, last_error = ?, next_attempt_at = ?
          WHERE project_id = ? AND event_id = ? AND status = 'processing' AND lease_version = ?`
      )
      .run(
        giveUp ? 'needs_manual' : 'pending',
        options.error,
        giveUp ? null : nextAttemptAt,
        projectId,
        claim.event.eventId,
        claim.leaseVersion
      ).changes
    if (Number(changes) !== 1) {
      result.stale.push(claim.event.eventId)
      finishManagerEventAttempt(
        store,
        claim.event.eventId,
        claim.turnId,
        'stale',
        '回合持有的租约已过期，事件已被恢复；这次提交不生效',
        at
      )
    } else if (giveUp) {
      result.needsManual.push(claim.event.eventId)
      finishManagerEventAttempt(store, claim.event.eventId, claim.turnId, 'needs_manual', options.error, at)
    } else {
      result.rescheduled.push({ eventId: claim.event.eventId, attemptCount, nextAttemptAt })
      finishManagerEventAttempt(store, claim.event.eventId, claim.turnId, 'rescheduled', options.error, at)
    }
  }
  return result
}

export interface ManagerEventRecovery {
  event: ManagerEventRecord
  outcome: 'rescheduled' | 'needs_manual'
  /** 恢复时所在回合；调用方据此核对该回合已经生效的动作回执 */
  crashedTurnId: string | null
  nextAttemptAt: string | null
}

/**
 * 恢复过期的处理租约：进程在处理中退出后，这些事件不会再有人提交。
 * 旧版本卡在 processing 的行没有租约时间，同样按过期处理。
 * 可重试的回到 pending 并排定下一次领取；已达到尝试上限的转为 needs_manual。
 */
export function recoverExpiredManagerEventLeases(
  store: AdeStore,
  options: { nowMs?: number; maxAttempts?: number; projectId?: string } = {}
): ManagerEventRecovery[] {
  const at = new Date(options.nowMs ?? Date.now()).toISOString()
  const maxAttempts = options.maxAttempts ?? DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_events
        WHERE status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
          ${options.projectId ? 'AND project_id = ?' : ''}
        ORDER BY received_at ASC, rowid ASC`
    )
    .all(...(options.projectId ? [at, options.projectId] : [at])) as SqlRow[]
  const recovered: ManagerEventRecovery[] = []
  for (const row of rows) {
    const event = rowToManagerEvent(row)
    const giveUp = event.attemptCount >= maxAttempts
    const nextAttemptAt = new Date(Date.parse(at) + managerEventBackoffMs(event.attemptCount)).toISOString()
    const changes = store.db
      .prepare(
        `UPDATE manager_events
            SET status = ?, lease_expires_at = NULL, next_attempt_at = ?,
                last_error = CASE WHEN last_error IS NULL THEN ? ELSE last_error END
          WHERE event_id = ? AND status = 'processing' AND lease_version = ?`
      )
      .run(
        giveUp ? 'needs_manual' : 'pending',
        giveUp ? null : nextAttemptAt,
        '处理者在持有租约期间退出（应用退出或进程崩溃），已按过期租约恢复',
        event.eventId,
        event.leaseVersion
      ).changes
    if (Number(changes) !== 1) continue
    if (event.turnId !== null) {
      finishManagerEventAttempt(
        store,
        event.eventId,
        event.turnId,
        giveUp ? 'needs_manual' : 'rescheduled',
        '处理者在持有租约期间退出（应用退出或进程崩溃），已按过期租约恢复',
        at
      )
    }
    recovered.push({
      event: getManagerEvent(store, event.eventId)!,
      outcome: giveUp ? 'needs_manual' : 'rescheduled',
      crashedTurnId: event.turnId,
      nextAttemptAt: giveUp ? null : nextAttemptAt
    })
  }
  return recovered
}

/**
 * 人工恢复：把一条 needs_manual 的事件放回 pending 并立即允许领取，重新给满自动重试额度。
 * 这是用户的明确决定；非 needs_manual 的事件不会被改动。
 */
export function retryManagerEvent(
  store: AdeStore,
  projectId: string,
  eventId: string,
  at: string = nowIso()
): ManagerEventRecord | null {
  const changes = store.db
    .prepare(
      `UPDATE manager_events
          SET status = 'pending', lease_expires_at = NULL, next_attempt_at = NULL,
              attempt_count = 0, last_error = NULL
        WHERE project_id = ? AND event_id = ? AND status = 'needs_manual'`
    )
    .run(projectId, eventId).changes
  if (Number(changes) !== 1) return null
  store.recordAudit({
    projectId,
    actor: 'ceo',
    action: 'manager.event_retry',
    eventType: 'manager_event',
    decision: 'allowed',
    reason: '用户要求重新处理被阻塞的 Manager 事件',
    metadataJson: JSON.stringify({ eventId })
  })
  return getManagerEvent(store, eventId)
}

/**
 * 撤回一条尚未领取的 pending 事件（例如领取前复核发现调度已停用或工单已关闭）。
 * 仅用于宿主复核后的作废：只改 pending，不覆盖别人已领取的状态；
 * 尝试历史不新增（没有发生领取），last_error 留原因供审计。
 */
/**
 * 丢弃一条尚未领取、但消费前复核已经不再有效的 pending 事件（例如 project_idle 排队的审批或任务状态变了）。
 * 与 withdraw 不同：事件被删除而不是标记 processed，后续同一稳定状态再次成立时可以重新生成并评估。
 */
export function discardPendingManagerEvent(
  store: AdeStore,
  projectId: string,
  eventId: string,
  reason: string,
  at: string = nowIso()
): boolean {
  const changes = Number(
    store.db
      .prepare(
        `DELETE FROM manager_events
          WHERE project_id = ? AND event_id = ? AND status = 'pending'`
      )
      .run(projectId, eventId).changes
  )
  if (changes !== 1) return false
  store.recordAudit({
    projectId,
    actor: 'manager',
    action: 'manager.event_discarded',
    eventType: 'manager_event',
    decision: 'blocked',
    reason: '消费前复核未通过，丢弃已失效的 pending 事件：' + reason,
    metadataJson: JSON.stringify({ eventId, reason, at })
  })
  return true
}

export function withdrawPendingManagerEvent(
  store: AdeStore,
  projectId: string,
  eventId: string,
  reason: string,
  at: string = nowIso()
): boolean {
  const changes = Number(
    store.db
      .prepare(
        `UPDATE manager_events
            SET status = 'processed', processed_at = ?, lease_expires_at = NULL, last_error = ?
          WHERE project_id = ? AND event_id = ? AND status = 'pending'`
      )
      .run(at, reason, projectId, eventId).changes
  )
  if (changes !== 1) return false
  store.recordAudit({
    projectId,
    actor: 'manager',
    action: 'manager.event_withdrawn',
    eventType: 'manager_event',
    decision: 'blocked',
    reason: '领取前复核未通过，撤回未领取的 pending 事件：' + reason,
    metadataJson: JSON.stringify({ eventId, reason })
  })
  return true
}
