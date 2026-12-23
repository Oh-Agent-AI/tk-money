/**
 * Manager 模型调用的费用门禁（TK-Money V1.3 INT-16）。
 *
 * 每次对外部运行时的调用都走这里：先按项目的费用授权判断能不能发，再调用。
 * - 记账发生在调用之前：并发的请求看到的是已占用后的余额，合计不会超过上限；进程中途退出也留下记录。
 * - 按量付费复用生产费用预占：按可信的单次上限原子预占，调用后留在待对账；
 *   确认没扣费就按 0 结算（额度立即释放），结果不明就继续占着额度。
 * - 免费只在 CEO 确认无外部扣费时记 0；订阅内的调用无法分摊，保持未知。
 */
import {
  decideAutomationCost,
  type CostBillingMode,
  type CostGateCode,
  type CostGateDecision
} from '../../shared/cost-authorization'
import { MANAGER_ERROR_CODES } from '../../shared/manager-contracts'
import { getCostAuthorization } from '../db/cost-authorization'
import { expireStaleReservations, recordActualCost } from '../db/actual-costs'
import { DEFAULT_PRODUCTION_RESERVATION_TTL_MS } from '../guardrails/guardrail-engine'
import { StructuredCliNotStartedError } from '../runtime/cli-runner'
import type { AdeStore } from '../db/store'
import { newId, nowIso, withTransaction, type SqlRow } from '../db/store-shared'

/** Manager 模型调用在预占表里的工具名（它不是工具，但和工具共用预占与对账）。 */
export const MANAGER_MODEL_CALL_TOOL_NAME = 'manager_model_call'

/** 调用被费用门禁拒绝。gateCode 是稳定的拒绝原因码，message 里带着补救说明。 */
export class ManagerCostDeniedError extends Error {
  /** 拒绝原因码（COST_GATE_CODES 之一） */
  readonly code: CostGateCode
  /** 回合结果里使用的 Manager 错误码 */
  readonly managerCode = MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED
  readonly resolution: string

  constructor(code: CostGateCode, reason: string, resolution: string) {
    super(`[${code}] ${reason}。${resolution}`)
    this.name = 'ManagerCostDeniedError'
    this.code = code
    this.resolution = resolution
  }
}

export class ManagerTurnCostBudgetError extends Error {
  readonly managerCode = MANAGER_ERROR_CODES.BUDGET_EXHAUSTED

  constructor() {
    super('本次调用的预占金额超过回合剩余额度')
  }
}

export interface AutomationSpendSummary {
  /** 已结算的实际费用 + 未核销预占的上限（USD） */
  committedUsd: number
  reservedUsd: number
  settledUsd: number
  /** 超过有效期仍没对账的自动化预占：须先对账 */
  expiredCount: number
  /** 今天按订阅额度发起的调用次数 */
  subscriptionCallsToday: number
}

/** 本项目在自动化授权下已经占用的金额。只统计带了授权 ID 的预占与费用。 */
export function automationSpendSummary(store: AdeStore, projectId: string): AutomationSpendSummary {
  // 先让到期的预占落下：过期的要挡住新的付费调用，不能继续当作普通占用
  expireStaleReservations(store)
  const row = store.db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN reservation.status = 'reserved' AND receipt.amount_usd IS NULL
                           THEN reservation.max_usd ELSE 0 END), 0) AS reserved_usd,
         COALESCE(SUM(CASE WHEN reservation.status = 'settled' THEN receipt.amount_usd ELSE 0 END), 0) AS settled_usd,
         COALESCE(SUM(CASE WHEN reservation.status = 'expired' THEN 1 ELSE 0 END), 0) AS expired_count
       FROM production_cost_reservations reservation
       LEFT JOIN cost_entries receipt ON receipt.id = reservation.receipt_id
      WHERE reservation.project_id = ? AND reservation.authorization_id IS NOT NULL`
    )
    .get(projectId) as SqlRow
  const subscription = store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM cost_entries
        WHERE project_id = ? AND cost_source = 'subscription' AND substr(occurred_at, 1, 10) = ?`
    )
    .get(projectId, new Date().toISOString().slice(0, 10)) as SqlRow
  const reservedUsd = Number(row.reserved_usd ?? 0)
  const settledUsd = Number(row.settled_usd ?? 0)
  return {
    committedUsd: reservedUsd + settledUsd,
    reservedUsd,
    settledUsd,
    expiredCount: Number(row.expired_count ?? 0),
    subscriptionCallsToday: Number(subscription.n ?? 0)
  }
}

/** 一次已放行的调用：登记结果时要原样带回来。 */
export interface ManagerCallSpend {
  projectId: string
  /** 被调用的运行时，在凭证里记为供应商 */
  runtimeId: string
  mode: CostBillingMode
  authorizationId: string
  /** 稳定的业务操作键：同一键重复提交不会重复预占 */
  operationKey: string
  /** 按量付费才有 */
  reservationId: string | null
  reserveUsd: number
  /** 放行的时间；补记结果时沿用，才能落到同一条凭证上 */
  authorizedAt: string
}

export interface AuthorizeManagerModelCallInput {
  projectId: string
  runtimeId: string
  turnId: string
  /** 本回合第几次模型调用 */
  iteration: number
  remainingTurnCostUsd?: number
}

const CALL_REASONS: Record<CostBillingMode, string> = {
  free: 'CEO 已确认该运行时无外部扣费',
  subscription: '订阅额度内的调用，费用无法分摊，保持未知',
  pay_as_you_go: '调用前按单次上限预占；CLI 不返回用量与费用，实际费用待对账'
}

/**
 * 调用之前：核验授权并记账。被拒绝时抛 ManagerCostDeniedError，调用方不得调用。
 * 同一 (回合, 第几次) 重复进入时复用已有的预占与凭证，不重复占用额度。
 */
export function authorizeManagerModelCall(
  store: AdeStore,
  input: AuthorizeManagerModelCallInput
): ManagerCallSpend {
  type Denied = {
    denied: Extract<CostGateDecision, { allowed: false }>
    runtimeId: string
    authorizationId: string
    committedUsd: number
  }
  const outcome = withTransaction(store, (): Denied | { spend: ManagerCallSpend } => {
    const authorization = getCostAuthorization(store, input.projectId)
    const spend = automationSpendSummary(store, input.projectId)
    const runtimeId = input.runtimeId.trim()
    const operationKey = `${MANAGER_MODEL_CALL_TOOL_NAME}:${input.turnId}:${input.iteration}`
    const decision = decideAutomationCost({
      authorization,
      runtimeId,
      currency: authorization.currency,
      committedUsd: spend.committedUsd,
      needsReconciliation: spend.expiredCount > 0,
      subscriptionCallsToday: spend.subscriptionCallsToday
    })
    if (!decision.allowed) {
      // 拒绝不在事务里抛：否则审计会跟着回滚。把结果带出去，由外面记审计再抛
      return { denied: decision, runtimeId, authorizationId: authorization.authorizationId, committedUsd: spend.committedUsd }
    }
    if (input.remainingTurnCostUsd !== undefined && decision.reserveUsd > input.remainingTurnCostUsd) {
      throw new ManagerTurnCostBudgetError()
    }
    // 同一操作键重复进入（重放、重入）：沿用第一次的预占与凭证，不重复占用额度
    const prior = store.db
      .prepare(
        `SELECT entry.occurred_at, entry.cost_source, entry.authorization_id,
                reservation.id AS reservation_id, reservation.max_usd AS reservation_max_usd
           FROM cost_entries entry
           LEFT JOIN production_cost_reservations reservation ON reservation.receipt_id = entry.id
          WHERE entry.project_id = ? AND entry.source = 'automation' AND entry.evidence_ref = ?`
      )
      .get(input.projectId, operationKey) as SqlRow | undefined
    if (prior) {
      return {
        spend: {
          projectId: input.projectId,
          runtimeId,
          mode: String(prior.cost_source) as CostBillingMode,
          authorizationId: String(prior.authorization_id ?? decision.authorizationId),
          operationKey,
          reservationId: prior.reservation_id == null ? null : String(prior.reservation_id),
          reserveUsd: prior.reservation_max_usd == null ? 0 : Number(prior.reservation_max_usd),
          authorizedAt: String(prior.occurred_at)
        }
      }
    }
    store.recordActivity({
      projectId: input.projectId,
      actor: 'manager',
      action: 'cost.manager_call_allowed',
      eventType: 'manager_cost_call_allowed',
      decision: 'allowed',
      reason: `计费方式 ${decision.mode}，操作键 ${operationKey}`,
      metadata: {
        operationKey,
        runtimeId,
        authorizationId: decision.authorizationId,
        committedUsd: spend.committedUsd
      }
    })

    const authorizedAt = nowIso()
    let reservationId: string | null = null
    if (decision.mode === 'pay_as_you_go') {
      reservationId = newId('reserve')
      store.db
        .prepare(
          `INSERT INTO production_cost_reservations (
             id, project_id, task_id, run_id, account_track_id, sku_id, tool_name,
             provider, operation_key, max_usd, estimate_usd, cap_evidence_ref, created_at,
             status, expires_at, updated_at, authorization_id
           ) VALUES (?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL, ?, ?, 'reserved', ?, ?, ?)`
        )
        .run(
          reservationId,
          input.projectId,
          MANAGER_MODEL_CALL_TOOL_NAME,
          runtimeId,
          operationKey,
          decision.reserveUsd,
          `authorization:${decision.authorizationId}:per_call_cap`,
          authorizedAt,
          new Date(Date.now() + DEFAULT_PRODUCTION_RESERVATION_TTL_MS).toISOString(),
          authorizedAt,
          decision.authorizationId
        )
    }
    // 调用前先记凭证：免费是已知的 0，订阅与按量付费是未知（待对账）
    recordActualCost(store, {
      projectId: input.projectId,
      provider: runtimeId,
      category: 'production',
      occurredAt: authorizedAt,
      source: 'automation',
      evidenceRef: operationKey,
      ...(reservationId ? { reservationId } : {}),
      amount: decision.mode === 'free' ? 0 : null,
      ...(decision.mode === 'free' ? { currency: 'USD' } : {}),
      reason: CALL_REASONS[decision.mode],
      costSource: decision.mode,
      authorizationId: decision.authorizationId
    })
    return {
      spend: {
        projectId: input.projectId,
        runtimeId,
        mode: decision.mode,
        authorizationId: decision.authorizationId,
        operationKey,
        reservationId,
        reserveUsd: decision.reserveUsd,
        authorizedAt
      }
    }
  })
  if ('denied' in outcome) {
    store.recordActivity({
      projectId: input.projectId,
      actor: 'manager',
      action: 'cost.manager_call_denied',
      eventType: 'manager_cost_call_denied',
      decision: 'blocked',
      reason: `${outcome.denied.reason}（${outcome.denied.code}）`,
      metadata: {
        operationKey: `${MANAGER_MODEL_CALL_TOOL_NAME}:${input.turnId}:${input.iteration}`,
        runtimeId: outcome.runtimeId,
        authorizationId: outcome.authorizationId,
        committedUsd: outcome.committedUsd
      }
    })
    throw new ManagerCostDeniedError(outcome.denied.code, outcome.denied.reason, outcome.denied.resolution)
  }
  return outcome.spend
}

export type ManagerCallOutcome = 'returned' | 'not_charged' | 'unknown'

export interface ManagerCallCost {
  /** 实际费用：免费为 0，其余未知为 null，不得按 0 处理 */
  costUsd: number | null
  /** 本次调用占用的额度：按量付费的单次上限，确认未扣费后为 0；其他模式为 0 */
  reservedCostUsd: number
}

/**
 * 调用之后登记结果。
 * - returned：调用正常返回；按量付费的预占留在待对账（金额未知）。
 * - not_charged：确认请求没有发出去、没有扣费——按 0 结算，额度立即释放。
 * - unknown：超时或不明失败——结果未知，预占继续占着额度，等对账。
 */
export function recordManagerModelCallResult(
  store: AdeStore,
  spend: ManagerCallSpend,
  result: { outcome: ManagerCallOutcome; modelUsed?: string | null; error?: string }
): ManagerCallCost {
  const notCharged = result.outcome === 'not_charged'
  if (notCharged && spend.reservationId) {
    // 同一操作键的凭证已存在且金额未知：这次带上金额 0，走补录对账，预占随之结算
    recordActualCost(store, {
      projectId: spend.projectId,
      provider: spend.runtimeId,
      category: 'production',
      occurredAt: spend.authorizedAt,
      source: 'automation',
      evidenceRef: spend.operationKey,
      reservationId: spend.reservationId,
      amount: 0,
      currency: 'USD',
      reason: '调用没有发出，确认未扣费，按 0 结算，额度已释放',
      costSource: spend.mode,
      authorizationId: spend.authorizationId
    })
  }
  store.recordActivity({
    projectId: spend.projectId,
    actor: 'manager',
    action: 'cost.manager_call_result',
    eventType: 'manager_cost_call_result',
    decision: 'allowed',
    reason:
      result.outcome === 'returned'
        ? '调用正常返回'
        : notCharged
          ? '调用未发出，确认未扣费'
          : `调用结果不明：${result.error ?? '未知错误'}`,
    metadata: {
      operationKey: spend.operationKey,
      reservationId: spend.reservationId,
      mode: spend.mode,
      modelUsed: result.modelUsed ?? null
    }
  })
  return {
    costUsd: spend.mode === 'free' ? 0 : null,
    reservedCostUsd: notCharged ? 0 : spend.reserveUsd
  }
}

/**
 * CLI 调用失败时，哪些失败可以确认「没有扣费」：运行时根本没装上、配置就不对，
 * 或 CLI 明确在模型调用前拒绝（StructuredCliNotStartedError）——请求没有发出去。
 * 其他超时、非零退出、输出不合规都算结果不明：请求可能已经到了对方那里。
 */
export function cliFailureWasNotCharged(error: unknown): boolean {
  return error instanceof StructuredCliNotStartedError
}

/** 团队定向投递在预占表里的工具名：与 Manager 模型调用共享原子预占、订阅计数与对账规则。 */
export const TEAM_DELIVERY_CALL_TOOL_NAME = 'team_delivery_dispatch'

export interface AuthorizeTeamDeliveryCallInput {
  projectId: string
  deliveryId: string
  attempt: number
  memberId: string
  runtimeId: string
  taskId?: string | null
  runId?: string | null
}

export type AuthorizeTeamDeliveryCallResult =
  | { ok: true; spend: ManagerCallSpend }
  | { ok: false; reasonCode: CostGateCode; reason: string; resolution: string }

/**
 * 团队定向投递调用前的原子费用门禁与记账：
 * - 在同一 SQLite 事务内核对余额/订阅日限额并立即落库预占或调用凭证，避免并发成员重复通过余额检查；
 * - 同一 (deliveryId, attempt) 重放复用已有记录，不重复扣减。
 */
export function authorizeTeamDeliveryCall(
  store: AdeStore,
  input: AuthorizeTeamDeliveryCallInput
): AuthorizeTeamDeliveryCallResult {
  const operationKey = `${TEAM_DELIVERY_CALL_TOOL_NAME}:${input.deliveryId}:attempt:${input.attempt}`
  const outcome = withTransaction(
    store,
    ():
      | { denied: Extract<CostGateDecision, { allowed: false }>; runtimeId: string; authorizationId: string; committedUsd: number }
      | { spend: ManagerCallSpend } => {
      const authorization = getCostAuthorization(store, input.projectId)
      const spend = automationSpendSummary(store, input.projectId)
      const runtimeId = input.runtimeId.trim()
      const decision = decideAutomationCost({
        authorization,
        runtimeId,
        currency: authorization.currency,
        committedUsd: spend.committedUsd,
        needsReconciliation: spend.expiredCount > 0,
        subscriptionCallsToday: spend.subscriptionCallsToday
      })
      if (!decision.allowed) {
        return {
          denied: decision,
          runtimeId,
          authorizationId: authorization.authorizationId,
          committedUsd: spend.committedUsd
        }
      }

      const prior = store.db
        .prepare(
          `SELECT entry.occurred_at, entry.cost_source, entry.authorization_id,
                  reservation.id AS reservation_id, reservation.max_usd AS reservation_max_usd
             FROM cost_entries entry
             LEFT JOIN production_cost_reservations reservation ON reservation.receipt_id = entry.id
            WHERE entry.project_id = ? AND entry.source = 'automation' AND entry.evidence_ref = ?`
        )
        .get(input.projectId, operationKey) as SqlRow | undefined
      if (prior) {
        return {
          spend: {
            projectId: input.projectId,
            runtimeId,
            mode: String(prior.cost_source) as CostBillingMode,
            authorizationId: String(prior.authorization_id ?? decision.authorizationId),
            operationKey,
            reservationId: prior.reservation_id == null ? null : String(prior.reservation_id),
            reserveUsd: prior.reservation_max_usd == null ? 0 : Number(prior.reservation_max_usd),
            authorizedAt: String(prior.occurred_at)
          }
        }
      }

      const authorizedAt = nowIso()
      let reservationId: string | null = null
      if (decision.mode === 'pay_as_you_go') {
        reservationId = newId('reserve')
        store.db
          .prepare(
            `INSERT INTO production_cost_reservations (
               id, project_id, task_id, run_id, account_track_id, sku_id, tool_name,
               provider, operation_key, max_usd, estimate_usd, cap_evidence_ref, created_at,
               status, expires_at, updated_at, authorization_id
             ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, ?, ?, 'reserved', ?, ?, ?)`
          )
          .run(
            reservationId,
            input.projectId,
            input.taskId ?? null,
            input.runId ?? null,
            TEAM_DELIVERY_CALL_TOOL_NAME,
            runtimeId,
            operationKey,
            decision.reserveUsd,
            `authorization:${decision.authorizationId}:per_call_cap`,
            authorizedAt,
            new Date(Date.now() + DEFAULT_PRODUCTION_RESERVATION_TTL_MS).toISOString(),
            authorizedAt,
            decision.authorizationId
          )
      }

      recordActualCost(store, {
        projectId: input.projectId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        provider: runtimeId,
        category: 'production',
        occurredAt: authorizedAt,
        source: 'automation',
        evidenceRef: operationKey,
        ...(reservationId ? { reservationId } : {}),
        amount: decision.mode === 'free' ? 0 : null,
        ...(decision.mode === 'free' ? { currency: 'USD' } : {}),
        reason: CALL_REASONS[decision.mode],
        costSource: decision.mode,
        authorizationId: decision.authorizationId
      })
      store.recordActivity({
        projectId: input.projectId,
        actor: 'team_delivery',
        action: 'cost.team_delivery_allowed',
        eventType: 'team_delivery_cost_allowed',
        decision: 'allowed',
        reason: `定向投递计费方式 ${decision.mode}，操作键 ${operationKey}`,
        metadata: {
          deliveryId: input.deliveryId,
          memberId: input.memberId,
          operationKey,
          runtimeId,
          authorizationId: decision.authorizationId,
          reservationId,
          committedUsd: spend.committedUsd
        }
      })
      return {
        spend: {
          projectId: input.projectId,
          runtimeId,
          mode: decision.mode,
          authorizationId: decision.authorizationId,
          operationKey,
          reservationId,
          reserveUsd: decision.reserveUsd,
          authorizedAt
        }
      }
    }
  )

  if ('denied' in outcome) {
    store.recordActivity({
      projectId: input.projectId,
      actor: 'team_delivery',
      action: 'cost.team_delivery_denied',
      eventType: 'team_delivery_cost_denied',
      decision: 'blocked',
      reason: `${outcome.denied.reason}（${outcome.denied.code}）`,
      metadata: {
        deliveryId: input.deliveryId,
        memberId: input.memberId,
        operationKey,
        runtimeId: outcome.runtimeId,
        authorizationId: outcome.authorizationId,
        committedUsd: outcome.committedUsd
      }
    })
    return {
      ok: false,
      reasonCode: outcome.denied.code,
      reason: outcome.denied.reason,
      resolution: outcome.denied.resolution
    }
  }
  return { ok: true, spend: outcome.spend }
}

/** 团队定向投递调用后的费用回执结算：确认未发出时按 0 释放按量预占并撤销未发生的订阅扣次。 */
export function recordTeamDeliveryCallResult(
  store: AdeStore,
  spend: ManagerCallSpend,
  result: { outcome: ManagerCallOutcome; error?: string }
): ManagerCallCost {
  if (result.outcome === 'not_charged' && spend.mode === 'subscription') {
    store.db
      .prepare(
        `DELETE FROM cost_entries
          WHERE project_id = ? AND source = 'automation' AND evidence_ref = ? AND cost_source = 'subscription'`
      )
      .run(spend.projectId, spend.operationKey)
  }
  return recordManagerModelCallResult(store, spend, result)
}
