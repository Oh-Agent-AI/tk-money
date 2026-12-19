import { z } from 'zod'
import { COST_SOURCES } from '../../shared/cost-authorization'
import type {
  CostEntry,
  ProductionBudgetInput,
  ProductionReservation,
  ProductionReservationFilter,
  ProductionReservationStatus,
  Project
} from '../../shared/contracts'
import { rowToCostEntry, rowToProductionReservation } from './rows'
import type { AdeStore } from './store'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'

type ReservationWindowPeriod = 'day' | 'daily' | 'month' | 'monthly'

export type ProductionReservationWindow =
  | ReservationWindowPeriod
  | { period: ReservationWindowPeriod; at?: string }

function normalizeWindowPeriod(period: ReservationWindowPeriod): 'day' | 'month' {
  return period === 'day' || period === 'daily' ? 'day' : 'month'
}

const receiptSchema = z.object({
  projectId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  accountTrackId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  provider: z.string().trim().min(1).max(120),
  model: z.string().trim().max(120).optional(),
  category: z.enum(['production', 'advertising', 'human_time', 'income']),
  occurredAt: z.string().datetime({ offset: true }),
  source: z.enum(['manual', 'csv', 'automation']),
  evidenceRef: z.string().trim().min(1).max(500),
  reservationId: z.string().trim().min(1).optional(),
  amount: z.number().finite().nonnegative().nullable(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  amountUsd: z.number().finite().nonnegative().optional(),
  minutes: z.number().finite().positive().optional(),
  reason: z.string().trim().max(500).optional(),
  // 自动化调用的凭证带上费用来源与授权 ID（INT-16）；人工与 CSV 登记不带
  costSource: z.enum(COST_SOURCES).optional(),
  authorizationId: z.string().trim().min(1).max(200).optional()
}).strict()

interface ReservationRow {
  id: string
  project_id: string
  task_id: string | null
  run_id: string | null
  account_track_id: string | null
  sku_id: string | null
  tool_name: string
  provider: string
  operation_key: string
  max_usd: number
  estimate_usd: number | null
  cap_evidence_ref: string
  receipt_id: string | null
  created_at: string
  status: ProductionReservationStatus
  expires_at: string
  resolved_at: string | null
  release_reason: string | null
  updated_at: string
}

const RESERVATION_SELECT = `
  SELECT reservation.*,
         receipt.id AS receipt_entry_id,
         receipt.amount_usd AS receipt_amount_usd,
         receipt.amount AS receipt_amount,
         receipt.currency AS receipt_currency,
         receipt.evidence_ref AS receipt_evidence_ref,
         receipt.occurred_at AS receipt_occurred_at,
         receipt.created_at AS receipt_created_at
    FROM production_cost_reservations reservation
    LEFT JOIN cost_entries receipt ON receipt.id = reservation.receipt_id
`

function readReservation(store: AdeStore, id: string): ProductionReservation | null {
  const row = store.db.prepare(`${RESERVATION_SELECT} WHERE reservation.id = ?`).get(id) as SqlRow | undefined
  return row ? rowToProductionReservation(row) : null
}

export function getProductionReservation(store: AdeStore, id: string): ProductionReservation | null {
  expireStaleReservations(store)
  return readReservation(store, id)
}

function resolveWindowPrefix(window: ProductionReservationWindow | undefined): string | null {
  if (!window) return null
  const period = normalizeWindowPeriod(typeof window === 'string' ? window : window.period)
  const raw = typeof window === 'object' && window.at ? window.at : new Date().toISOString()
  const date = new Date(raw)
  const iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  return period === 'day' ? iso.slice(0, 10) : iso.slice(0, 7)
}

/**
 * TTL 到期仍无结果的 reserved 预占转为 expired（从活跃预算占用中移除，但保留待对账记录）。
 * 每次状态转换都写审计。
 */
export function expireStaleReservations(
  store: AdeStore,
  now = nowIso(),
  actor = 'system'
): number {
  const stale = store.db.prepare(`
    SELECT * FROM production_cost_reservations
     WHERE status = 'reserved' AND expires_at != '' AND expires_at <= ?
     ORDER BY created_at ASC
  `).all(now) as unknown as ReservationRow[]
  if (stale.length === 0) return 0
  return withTransaction(store, () => {
    const update = store.db.prepare(`
      UPDATE production_cost_reservations
         SET status = 'expired', resolved_at = ?, updated_at = ?,
             release_reason = COALESCE(NULLIF(release_reason, ''), 'ttl_expired')
       WHERE id = ? AND status = 'reserved'
    `)
    let changed = 0
    for (const row of stale) {
      const result = update.run(now, now, row.id)
      if (Number(result.changes) !== 1) continue
      changed += 1
      store.recordActivity({
        projectId: row.project_id,
        accountTrackId: row.account_track_id,
        taskId: row.task_id,
        actor,
        action: 'cost.reservation_expire',
        eventType: 'production_cost_reservation_expired',
        decision: 'allowed',
        reason: '预占超过有效期仍未结算，已转为待对账',
        before: { status: 'reserved', expiresAt: row.expires_at },
        after: { status: 'expired', resolvedAt: now, reconciliationStatus: 'pending' },
        metadata: {
          reservationId: row.id, provider: row.provider, operationKey: row.operation_key,
          maxUsd: row.max_usd, receiptId: row.receipt_id,
          taskId: row.task_id, runId: row.run_id, skuId: row.sku_id, accountTrackId: row.account_track_id
        }
      })
    }
    return changed
  })
}

/**
 * 活跃 reserved 预占占用（max_usd）。只统计 created_at 落在窗口内的预占；
 * 已关联 amount_usd 已知凭证的预占不再按 max 计入（实际花费由 getDaily/MonthlySpend 统计）。
 */
export function pendingProductionUsd(
  store: AdeStore,
  scope: { projectId: string; accountTrackId?: string | null; skuId?: string | null },
  window?: ProductionReservationWindow
): number {
  expireStaleReservations(store)
  const conditions = [
    'reservation.project_id = ?',
    "reservation.status = 'reserved'",
    `NOT EXISTS (
       SELECT 1 FROM cost_entries receipt
        WHERE receipt.id = reservation.receipt_id AND receipt.amount_usd IS NOT NULL
     )`
  ]
  const bindings: Array<string | number> = [scope.projectId]
  if (scope.accountTrackId) {
    conditions.push('reservation.account_track_id = ?')
    bindings.push(scope.accountTrackId)
  }
  if (scope.skuId) {
    conditions.push('reservation.sku_id = ?')
    bindings.push(scope.skuId)
  }
  const prefix = resolveWindowPrefix(window)
  if (prefix) {
    const period = normalizeWindowPeriod(typeof window === 'string' ? window! : window!.period)
    conditions.push(period === 'day'
      ? 'substr(reservation.created_at, 1, 10) = ?'
      : 'substr(reservation.created_at, 1, 7) = ?')
    bindings.push(prefix)
  }
  const row = store.db.prepare(`
    SELECT COALESCE(SUM(reservation.max_usd), 0) AS total
      FROM production_cost_reservations reservation
     WHERE ${conditions.join(' AND ')}
  `).get(...bindings)
  return Number(row?.total ?? 0)
}

export function listProductionReservations(
  store: AdeStore,
  projectId: string,
  filter: ProductionReservationStatus | ProductionReservationFilter = {}
): ProductionReservation[] {
  if (!store.getProject(projectId)) throw new Error('项目不存在')
  expireStaleReservations(store)
  const query: ProductionReservationFilter = typeof filter === 'string' ? { status: filter } : filter
  const conditions = ['reservation.project_id = ?']
  const bindings: Array<string | number> = [projectId]
  const statuses = Array.isArray(query.status)
    ? query.status
    : query.status ? [query.status] : []
  if (statuses.length > 0) {
    conditions.push(`reservation.status IN (${statuses.map(() => '?').join(', ')})`)
    bindings.push(...statuses)
  }
  const accountTrackId = query.accountTrackId ?? query.scope?.accountTrackId
  if (accountTrackId) {
    conditions.push('reservation.account_track_id = ?')
    bindings.push(accountTrackId)
  }
  const skuId = query.skuId ?? query.scope?.skuId
  if (skuId) {
    conditions.push('reservation.sku_id = ?')
    bindings.push(skuId)
  }
  if (query.taskId) {
    conditions.push('reservation.task_id = ?')
    bindings.push(query.taskId)
  }
  if (query.runId) {
    conditions.push('reservation.run_id = ?')
    bindings.push(query.runId)
  }
  return (store.db.prepare(
    `${RESERVATION_SELECT} WHERE ${conditions.join(' AND ')}
     ORDER BY reservation.created_at DESC, reservation.rowid DESC`
  ).all(...bindings) as SqlRow[]).map(rowToProductionReservation)
}

/** 释放过期预占必须带上的明确确认：人工已向供应商核实，这笔调用没有执行、没有扣费。 */
export interface ReleaseReservationOptions {
  readonly confirmNotCharged?: boolean
  /**
   * 自动释放时的归属声明：这笔预占属于这一次运行。行上的 run_id 与它不一致就在事务内拒绝——
   * 只有创建并持有这笔预占的运行才能自动释放它，不能释放别的运行正在用的预占。人工释放不带它。
   */
  readonly expectedRunId?: string
}

/**
 * 人工/自动释放预占（必须填写原因）。released 表示明确未产生费用，同一业务键可以重新预占。
 * 已绑定真实凭证的预占（供应商已经回执，金额可能还未知）只能按实际金额结算，任何状态下都不能释放：
 * 释放等于宣称「未扣费」，同一业务键随后可以重新预占，供应商会被再调一次。
 * 过期的预占结果未知，默认不能释放；带 confirmNotCharged 的明确确认可以释放。
 * 归属核对（expectedRunId）与状态核对、写入在同一个事务里：读与写之间不会有别的状态变化插进来。
 * 释放不丢失对账路径：迟到的真实凭证仍可把已释放的预占补结算；迟到的凭证金额未知时，
 * 「已释放」的结论被推翻，预占撤回释放、回到待对账（见 recordActualCost）。
 */
export function releaseReservation(
  store: AdeStore,
  reservationId: string,
  reason: string,
  actor = 'user',
  options: ReleaseReservationOptions = {}
): ProductionReservation {
  const trimmedReason = reason?.trim()
  if (!trimmedReason) throw new Error('释放生产费用预占必须填写原因')
  expireStaleReservations(store)
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM production_cost_reservations WHERE id = ?')
      .get(reservationId) as unknown as ReservationRow | undefined
    if (!row) throw new Error('生产费用预占不存在')
    if (row.status === 'released') return readReservation(store, row.id)!
    // 已经释放的不用再核对归属：这次调用不改变任何状态
    if (options.expectedRunId !== undefined && row.run_id !== options.expectedRunId) {
      throw new Error(
        `生产费用预占属于运行 ${row.run_id ?? '（无）'}，不属于运行 ${options.expectedRunId}，本次运行不能释放它`
      )
    }
    if (row.status === 'settled') throw new Error('已结算的生产费用预占不能释放')
    if (row.receipt_id) throw new Error('已绑定真实凭证的费用预占只能按实际金额结算，不能按未扣费释放')
    if (row.status === 'expired' && !options.confirmNotCharged) {
      throw new Error('已过期的生产费用预占不能释放，迟到的真实凭证仍可登记结算；确认供应商未执行且未扣费请明确确认后释放')
    }
    const now = nowIso()
    const result = store.db.prepare(`
      UPDATE production_cost_reservations
         SET status = 'released', resolved_at = ?, updated_at = ?, release_reason = ?
       WHERE id = ? AND status IN ('reserved', 'expired')
    `).run(now, now, trimmedReason, row.id)
    if (Number(result.changes) !== 1) throw new Error('生产费用预占状态已变化，请刷新后重试')
    store.recordActivity({
      projectId: row.project_id,
      accountTrackId: row.account_track_id,
      taskId: row.task_id,
      actor,
      action: 'cost.reservation_release',
      eventType: 'production_cost_reservation_released',
      decision: 'allowed',
      reason: trimmedReason,
      before: { status: row.status, expiresAt: row.expires_at, releaseReason: row.release_reason },
      after: { status: 'released', resolvedAt: now, releaseReason: trimmedReason },
      metadata: {
        reservationId: row.id, provider: row.provider, operationKey: row.operation_key,
        maxUsd: row.max_usd, receiptId: row.receipt_id,
        taskId: row.task_id, runId: row.run_id, skuId: row.sku_id, accountTrackId: row.account_track_id,
        // 过期后释放是「明确未产生费用」的人工确认：留下确认前的状态，同一业务键此后可以重新预占
        ...(row.status === 'expired' ? { previousStatus: 'expired', confirmedNotCharged: true } : {})
      }
    })
    return readReservation(store, row.id)!
  })
}

/**
 * 人工确认结算：未绑定凭证时按人工确认金额补一笔 USD 凭证；已绑定未知金额凭证时补录金额；
 * 已绑定已知金额凭证时直接确认结算。全部走 recordActualCost 的幂等与超额审计。
 */
export function settleReservation(
  store: AdeStore,
  reservationId: string,
  input: { amountUsd: number; reason: string; actor?: string } | number,
  positionalReason?: string,
  positionalActor?: string
): ProductionReservation {
  const options = typeof input === 'number'
    ? { amountUsd: input, reason: positionalReason ?? '', actor: positionalActor }
    : input
  if (!Number.isFinite(options.amountUsd) || options.amountUsd < 0) {
    throw new Error('人工结算金额必须是非负的美元金额')
  }
  const reason = options.reason?.trim()
  if (!reason) throw new Error('人工结算必须填写原因')
  const actor = options.actor ?? 'user'
  expireStaleReservations(store)
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM production_cost_reservations WHERE id = ?')
      .get(reservationId) as unknown as ReservationRow | undefined
    if (!row) throw new Error('生产费用预占不存在')
    if (row.status === 'settled') throw new Error('该生产费用预占已结算，不能重复结算')
    const receipt = row.receipt_id
      ? store.db.prepare('SELECT * FROM cost_entries WHERE id = ?').get(row.receipt_id) as SqlRow | undefined
      : undefined
    if (receipt && receipt.amount_usd != null) {
      // 极端情况下 receipt 已存在但状态尚未转到 settled：只补状态转换与审计。
      const now = nowIso()
      const result = store.db.prepare(`
        UPDATE production_cost_reservations
           SET status = 'settled', resolved_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('reserved', 'released', 'expired')
      `).run(now, now, row.id)
      if (Number(result.changes) !== 1) throw new Error('生产费用预占状态已变化，请刷新后重试')
      store.recordActivity({
        projectId: row.project_id, accountTrackId: row.account_track_id, taskId: row.task_id,
        actor, action: 'cost.reservation_manual_settle', eventType: 'production_cost_reservation_settled',
        decision: 'allowed', reason,
        before: { status: row.status, receiptId: row.receipt_id },
        after: { status: 'settled', resolvedAt: now, amountUsd: Number(receipt.amount_usd), manual: true },
        metadata: { reservationId: row.id, provider: row.provider, operationKey: row.operation_key,
          maxUsd: row.max_usd, amountUsd: Number(receipt.amount_usd) }
      })
      return readReservation(store, row.id)!
    }
    if (receipt) {
      const evidenceRef = receipt.evidence_ref == null ? '' : String(receipt.evidence_ref)
      if (!evidenceRef) throw new Error('预占关联凭证缺少凭证编号，无法人工结算')
      recordActualCost(store, {
        projectId: row.project_id,
        taskId: row.task_id ?? undefined,
        runId: row.run_id ?? undefined,
        accountTrackId: row.account_track_id ?? undefined,
        skuId: row.sku_id ?? undefined,
        provider: row.provider,
        model: receipt.model == null || String(receipt.model) === '' ? undefined : String(receipt.model),
        category: 'production',
        occurredAt: String(receipt.occurred_at ?? receipt.created_at),
        source: String(receipt.source) === 'csv' ? 'csv' : 'manual',
        evidenceRef,
        reservationId: row.id,
        amount: options.amountUsd,
        currency: 'USD',
        reason
      })
    } else {
      recordActualCost(store, {
        projectId: row.project_id,
        taskId: row.task_id ?? undefined,
        runId: row.run_id ?? undefined,
        accountTrackId: row.account_track_id ?? undefined,
        skuId: row.sku_id ?? undefined,
        provider: row.provider,
        category: 'production',
        occurredAt: nowIso(),
        source: 'manual',
        evidenceRef: `manual-settle:${row.id}`,
        reservationId: row.id,
        amount: options.amountUsd,
        currency: 'USD',
        reason
      })
    }
    const settled = readReservation(store, row.id)!
    if (settled.status !== 'settled') throw new Error('人工结算未能完成，请检查预占状态')
    store.recordActivity({
      projectId: row.project_id, accountTrackId: row.account_track_id, taskId: row.task_id,
      actor, action: 'cost.reservation_manual_settle', eventType: 'production_cost_reservation_settled',
      decision: 'allowed', reason,
      before: { status: row.status, receiptId: row.receipt_id },
      after: { status: 'settled', amountUsd: options.amountUsd, manual: true },
      metadata: { reservationId: row.id, provider: row.provider, operationKey: row.operation_key,
        maxUsd: row.max_usd, amountUsd: options.amountUsd,
        exceededApprovedCap: options.amountUsd > row.max_usd }
    })
    return settled
  })
}

const COST_RECEIPTS = `
  SELECT entry.*, reservation.id AS reservation_id, reservation.max_usd AS reserved_cost_usd
    FROM cost_entries entry
    LEFT JOIN production_cost_reservations reservation ON reservation.receipt_id = entry.id
`

function readCostReceipt(store: AdeStore, id: string): CostEntry {
  return rowToCostEntry(store.db.prepare(`${COST_RECEIPTS} WHERE entry.id = ?`).get(id) as SqlRow)
}

export function listActualCosts(store: AdeStore, projectId: string): CostEntry[] {
  if (!store.getProject(projectId)) throw new Error('项目不存在')
  return (store.db.prepare(
    `${COST_RECEIPTS} WHERE entry.project_id = ? ORDER BY COALESCE(entry.occurred_at, entry.created_at) DESC, entry.rowid DESC`
  ).all(projectId) as SqlRow[]).map(rowToCostEntry)
}

export function recordActualCost(store: AdeStore, raw: unknown): CostEntry {
  const input = receiptSchema.parse(raw)
  if (!store.getProject(input.projectId)) throw new Error('项目不存在')
  // 先让到期的预占落到 expired，晚到的凭证仍可继续登记（并记迟到对账审计）。
  expireStaleReservations(store)
  const reservation = input.reservationId
    ? store.db.prepare('SELECT * FROM production_cost_reservations WHERE id = ?')
      .get(input.reservationId) as unknown as ReservationRow | undefined
    : undefined
  if (input.reservationId && !reservation) {
    throw new Error('生产费用预占不存在，无法绑定凭证')
  }
  if (reservation && (input.category !== 'production' ||
      reservation.project_id !== input.projectId || reservation.provider !== input.provider ||
      (input.taskId && input.taskId !== reservation.task_id) ||
      (input.runId && input.runId !== reservation.run_id) ||
      (input.accountTrackId && input.accountTrackId !== reservation.account_track_id) ||
      (input.skuId && input.skuId !== reservation.sku_id))) {
    throw new Error('生产费用预占与凭证的项目、供应商、账号、SKU 或任务不一致')
  }
  const taskId = input.taskId ?? reservation?.task_id ?? undefined
  const runId = input.runId ?? reservation?.run_id ?? undefined
  const task = taskId ? store.getTask(taskId) : null
  const run = runId ? store.getAgentRun(runId) : null
  // 有预占时只能继承预占维度（不得改用任务当前绑定）；无预占的历史口径仍按任务绑定。
  const accountTrackId = reservation
    ? reservation.account_track_id
    : (input.accountTrackId ?? task?.accountTrackId ?? null)
  const skuId = reservation ? reservation.sku_id : (input.skuId ?? task?.skuId ?? null)
  if ((taskId && task?.projectId !== input.projectId) || (runId && (!task || run?.taskId !== task.id))) {
    throw new Error('凭证的任务或执行记录不属于当前项目')
  }
  if (accountTrackId && store.getAccountTrack(accountTrackId)?.projectId !== input.projectId) {
    throw new Error('凭证的账号不属于当前项目')
  }
  if (skuId && store.getSku(skuId)?.projectId !== input.projectId) {
    throw new Error('凭证的 SKU 不属于当前项目')
  }
  if (run && (run.status === 'running' || run.status === 'queued')) {
    throw new Error('请在执行结束后登记运行成本')
  }
  const occurredAt = new Date(input.occurredAt).toISOString()
  if (Date.parse(occurredAt) > Date.now()) throw new Error('凭证时间不能晚于当前时间')
  if (input.category === 'human_time') {
    if (!input.minutes || !input.reason || input.amount != null || input.currency || input.amountUsd != null) {
      throw new Error('人工耗时须记录分钟与原因，不填写金额')
    }
  } else {
    if (input.minutes || (input.amount != null && !input.currency) || (input.amount == null && !input.reason)) {
      throw new Error('已知金额须填写币种；金额未知须说明原因')
    }
    if (input.amountUsd != null) {
      if (input.amount == null) throw new Error('金额未知时不能填写美元折算')
      if (!input.currency) throw new Error('填写美元折算须同时填写币种')
      if (input.currency === 'USD') throw new Error('USD 凭证不需要另填美元折算')
    }
    if (input.currency) {
      // Intl validates format; supportedValuesOf prevents accidentally treating an invented label as a currency.
      if (!Intl.supportedValuesOf('currency').includes(input.currency)) throw new Error('币种代码不受支持')
    }
  }
  const amountUsd = input.currency === 'USD'
    ? input.amount
    : input.amount == null ? null : (input.amountUsd ?? null)

  return withTransaction(store, () => {
    // 以事务内最新状态为准（expire 可能刚刚改变了状态）。
    const current = reservation
      ? store.db.prepare('SELECT * FROM production_cost_reservations WHERE id = ?')
        .get(reservation.id) as unknown as ReservationRow
      : undefined
    const existing = store.db.prepare(
      'SELECT * FROM cost_entries WHERE project_id = ? AND category = ? AND provider = ? AND evidence_ref = ?'
    ).get(input.projectId, input.category, input.provider, input.evidenceRef) as SqlRow | undefined
    const prior = existing ? rowToCostEntry(existing) : null
    const sameReceipt = prior && prior.taskId === (taskId ?? null) &&
      prior.taskRunId === (runId ?? null) && prior.occurredAt === occurredAt &&
      prior.model === (input.model ?? '')
    const fillUnknown = Boolean(sameReceipt) && prior?.amount == null && input.amount != null &&
      (prior?.currency == null || prior?.currency === input.currency) && input.category !== 'human_time'
    const convertKnown = Boolean(sameReceipt) && prior?.amount != null && prior.amount === input.amount &&
      prior.currency === input.currency && prior.currency !== 'USD' && prior.amountUsd == null &&
      input.amountUsd != null && input.category !== 'human_time'
    const reconcile = fillUnknown || convertKnown
    if (current?.status === 'settled') {
      if (!prior || prior.id !== current.receipt_id) {
        throw new Error('该生产费用预占已结算，不能重复结算或绑定新凭证')
      }
    }
    if (current?.receipt_id && current.receipt_id !== prior?.id) {
      throw new Error('该预占已经绑定另一笔凭证')
    }
    if (prior && current) {
      const otherReservation = store.db.prepare(
        'SELECT id FROM production_cost_reservations WHERE receipt_id = ? AND id != ?'
      ).get(prior.id, current.id) as SqlRow | undefined
      if (otherReservation) throw new Error('该凭证已经绑定其他生产费用预占')
    }
    const id = prior?.id ?? newId('cost')
    const linkReservation = (): {
      from: ProductionReservationStatus
      to: ProductionReservationStatus
      late: boolean
    } | null => {
      if (!current) return null
      const fresh = store.db.prepare('SELECT * FROM production_cost_reservations WHERE id = ?')
        .get(current.id) as unknown as ReservationRow
      if (fresh.receipt_id && fresh.receipt_id !== id) throw new Error('该预占已经绑定另一笔凭证')
      // 金额未知的凭证不结算预占，「已释放」是例外：释放是人工宣称「供应商未执行、未扣费」，迟到的凭证
      // 推翻了这个结论（调用确实执行了，只是金额还不知道）。这样的预占撤回释放、回到待对账，
      // 同一业务键不能据此重新预占（护栏拦的是活跃、过期与未结算的预占，放行的恰恰是「已释放」）。
      const reopened = amountUsd == null && fresh.status === 'released'
      const nextStatus: ProductionReservationStatus = amountUsd != null ? 'settled' : reopened ? 'expired' : fresh.status
      if (fresh.status === 'settled') {
        if (fresh.receipt_id !== id) throw new Error('该生产费用预占已结算，不能重复结算或绑定新凭证')
        if (nextStatus !== 'settled') throw new Error('已结算的生产费用预占不能改回未结算状态')
      }
      const bindingChanged = fresh.receipt_id !== id
      const statusChanged = nextStatus !== fresh.status
      if (!bindingChanged && !statusChanged) return null
      const now = nowIso()
      // 结算与撤回释放记下这次转换的时间，其余情况保留原值
      const stampResolvedAt = nextStatus === 'settled' || reopened ? 1 : 0
      const result = store.db.prepare(`
        UPDATE production_cost_reservations
           SET receipt_id = ?,
               status = ?,
               resolved_at = CASE WHEN ? = 1 THEN ? ELSE resolved_at END,
               updated_at = ?,
               release_reason = release_reason
         WHERE id = ? AND (receipt_id IS NULL OR receipt_id = ?)
      `).run(id, nextStatus, stampResolvedAt, now, now, fresh.id, id)
      if (Number(result.changes) !== 1) throw new Error('生产费用预占绑定已变化')
      const late = fresh.status === 'released' || fresh.status === 'expired'
      if (nextStatus === 'settled') {
        store.recordActivity({
          projectId: fresh.project_id,
          accountTrackId: fresh.account_track_id,
          taskId: fresh.task_id,
          actor: 'user',
          action: 'cost.reservation_settle',
          eventType: 'production_cost_reservation_settled',
          decision: 'allowed',
          reason: `${late ? '迟到凭证补结算' : '凭证金额已确认'}，凭证 ${input.evidenceRef}`,
          before: { status: fresh.status, receiptId: fresh.receipt_id, expiresAt: fresh.expires_at },
          after: {
            status: 'settled', resolvedAt: now, receiptId: id, amountUsd,
            maxUsd: fresh.max_usd, differenceUsd: amountUsd! - fresh.max_usd,
            exceededApprovedCap: amountUsd! > fresh.max_usd, lateReconciliation: late
          },
          metadata: {
            reservationId: fresh.id, provider: fresh.provider, operationKey: fresh.operation_key,
            maxUsd: fresh.max_usd, amountUsd, receiptId: id, lateReconciliation: late,
            previousStatus: fresh.status, previousReleaseReason: fresh.release_reason,
            reconciliationDifferenceUsd: amountUsd! - fresh.max_usd
          }
        })
        if (amountUsd! > fresh.max_usd) {
          store.recordActivity({
            projectId: fresh.project_id,
            accountTrackId: fresh.account_track_id,
            taskId: fresh.task_id,
            actor: 'user',
            action: 'cost.reservation_exceeded',
            eventType: 'production_cost_reservation_exceeded',
            decision: 'allowed',
            reason: `实际成本 $${amountUsd!.toFixed(2)} 超过预占上限 $${fresh.max_usd.toFixed(2)}，已如实入账`,
            before: { maxUsd: fresh.max_usd },
            after: { amountUsd, exceededByUsd: amountUsd! - fresh.max_usd, receiptId: id },
            metadata: {
              reservationId: fresh.id, provider: fresh.provider, operationKey: fresh.operation_key,
              maxUsd: fresh.max_usd, amountUsd, exceededApprovedCap: true, receiptId: id
            }
          })
        }
      } else {
        // 凭证金额仍未知：只绑定 receipt，继续留在待对账列表。已释放的预占在这里撤回释放（见上）。
        store.recordActivity({
          projectId: fresh.project_id,
          accountTrackId: fresh.account_track_id,
          taskId: fresh.task_id,
          actor: 'user',
          action: 'cost.reservation_receipt_pending',
          eventType: 'production_cost_reservation_receipt_pending',
          decision: 'allowed',
          reason: reopened
            ? '已释放的预占收到迟到的凭证但金额未知：撤回释放，重新待对账'
            : '已绑定凭证但金额未知，保持待对账',
          before: { status: fresh.status, receiptId: fresh.receipt_id },
          after: { status: nextStatus, receiptId: id, reconciliationStatus: 'pending' },
          metadata: {
            reservationId: fresh.id, provider: fresh.provider, operationKey: fresh.operation_key,
            maxUsd: fresh.max_usd, receiptId: id,
            // 撤回释放：留下撤销前的状态与当时的释放说明，审计里能看出「未扣费」的结论被迟到的凭证推翻
            ...(reopened ? { previousStatus: fresh.status, previousReleaseReason: fresh.release_reason, releaseRevoked: true } : {})
          }
        })
      }
      return { from: fresh.status, to: nextStatus, late }
    }

    if (prior && !reconcile) {
      if (sameReceipt && prior.amount === input.amount && prior.currency === (input.currency ?? null) &&
          prior.minutes === (input.minutes ?? null) && (prior.amountUsd ?? null) === (amountUsd ?? null)) {
        linkReservation()
        return readCostReceipt(store, prior.id)
      }
      throw new Error('该供应商凭证已存在且内容不一致，请核对原记录')
    }
    if (reconcile) {
      if (current) {
        store.db.prepare(
          `UPDATE cost_entries
              SET amount = ?, amount_usd = ?, currency = ?, reason = ?,
                  sku_id = ?, account_track_id = ?, task_id = ?, run_id = ?
            WHERE id = ?`
        ).run(input.amount, amountUsd, input.currency ?? null, input.reason ?? null,
          current.sku_id, current.account_track_id, current.task_id, current.run_id, id)
      } else {
        store.db.prepare(
          'UPDATE cost_entries SET amount = ?, amount_usd = ?, currency = ?, reason = ? WHERE id = ?'
        ).run(input.amount, amountUsd, input.currency ?? null, input.reason ?? null, id)
      }
    } else {
      store.db.prepare(
        `INSERT INTO cost_entries (
          id, project_id, sku_id, account_track_id, task_id, run_id, provider, model, amount_usd, amount,
          currency, category, source, evidence_ref, occurred_at, minutes, reason, created_at,
          cost_source, authorization_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, input.projectId, skuId, accountTrackId, taskId ?? null,
        runId ?? null, input.provider, input.model ?? '', amountUsd, input.amount, input.currency ?? null,
        input.category, input.source, input.evidenceRef, occurredAt, input.minutes ?? null, input.reason ?? null, nowIso(),
        input.costSource ?? null, input.authorizationId ?? null)
    }
    const reservationTransition = linkReservation()
    if (input.category === 'production' && amountUsd != null) {
      if (task) {
        store.db.prepare('UPDATE tasks SET actual_cost_usd = actual_cost_usd + ?, actual_cost_recorded = 1 WHERE id = ?').run(amountUsd, task.id)
      }
      if (run) {
        store.db.prepare('UPDATE agent_runs SET cost_usd = COALESCE(cost_usd, 0) + ?, actual_cost_recorded = 1 WHERE id = ?').run(amountUsd, run.id)
      }
    }
    store.recordActivity({
      projectId: input.projectId, taskId, accountTrackId: current?.account_track_id ?? accountTrackId,
      actor: 'user', eventType: reconcile ? 'cost_reconciled' : 'actual_cost_recorded',
      action: reconcile ? 'cost.reconcile' : 'cost.record', decision: 'allowed',
      reason: input.reason ?? input.evidenceRef,
      after: {
        id, category: input.category, amount: input.amount, currency: input.currency ?? null,
        ...(current ? {
          reservationId: current.id, maxUsd: current.max_usd,
          reservationStatus: reservationTransition?.to ?? current.status,
          reconciliationStatus: amountUsd == null ? 'pending' : 'reconciled',
          exceededApprovedCap: amountUsd != null && amountUsd > current.max_usd,
          ...(reservationTransition ? { lateReconciliation: reservationTransition.late } : {})
        } : {})
      }
    })
    return readCostReceipt(store, id)
  })
}

export function setProductionBudget(store: AdeStore, raw: unknown): Project {
  const input: ProductionBudgetInput = z.object({
    projectId: z.string().min(1),
    dailyUsd: z.number().finite().nonnegative().nullable(),
    monthlyUsd: z.number().finite().nonnegative().nullable()
  }).strict().parse(raw)
  if ((input.dailyUsd == null) !== (input.monthlyUsd == null)) throw new Error('请填写日和月预算，或将两项都留空')
  if (input.dailyUsd != null && input.monthlyUsd != null && input.dailyUsd > input.monthlyUsd) {
    throw new Error('日预算不能高于月预算')
  }
  const current = store.getProject(input.projectId)
  if (!current) throw new Error('项目不存在')
  return withTransaction(store, () => {
    store.db.prepare(
      `UPDATE projects SET budget_daily_usd = COALESCE(?, budget_daily_usd),
       budget_monthly_usd = COALESCE(?, budget_monthly_usd), production_budget_confirmed = ?, updated_at = ?
       WHERE id = ?`
    ).run(input.dailyUsd, input.monthlyUsd, Number(input.dailyUsd != null), nowIso(), current.id)
    store.recordActivity({
      projectId: current.id, actor: 'user', action: 'budget.production_configured',
      eventType: 'production_budget_configured', decision: 'allowed',
      before: { confirmed: current.productionBudgetConfirmed, day: current.budgetDailyUsd, month: current.budgetMonthlyUsd },
      after: { confirmed: input.dailyUsd != null, day: input.dailyUsd, month: input.monthlyUsd }
    })
    return store.getProject(current.id)!
  })
}

/**
 * 有没有须先对账的未知生产费用：本月金额未知的凭证，且没有挂在预占上（挂在预占上的由预占对账流程处理）。
 * 订阅额度内的自动化调用无法分摊、永远是未知，不算作待对账，否则会一直挡住付费执行。
 */
export function hasUnreconciledProductionCost(store: AdeStore, projectId: string): boolean {
  return Boolean(store.db.prepare(
    `SELECT 1 FROM cost_entries entry WHERE project_id = ? AND category = 'production'
     AND amount_usd IS NULL AND COALESCE(occurred_at, created_at) LIKE ?
     AND COALESCE(cost_source, '') <> 'subscription'
     AND NOT EXISTS (
       SELECT 1 FROM production_cost_reservations reservation WHERE reservation.receipt_id = entry.id
     ) LIMIT 1`
  ).get(projectId, new Date().toISOString().slice(0, 7) + '%'))
}
