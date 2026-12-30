/**
 * TK-Money V1.4 R4 AA-05：Manager 事件长程续跑与检查点的适配层。
 *
 * 这里只做纯函数换算：把事件、Manager 设置与 Runtime 绑定算成稳定的版本/指纹，
 * 把 Manager 回合的预算用量换算成检查点用量，并给出默认的本地回执查询。
 * 真实供应商回执查询可以通过 ManagerEventDispatcherOptions.longRun 注入覆盖；
 * 本地账本查询只能证明本地预占/凭证状态，不能当作供应商扣费已核验。
 */
import type { RuntimeBinding } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  type ManagerBudgetState,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import type { ManagerSettings } from '../db/manager-policy'
import type { ManagerEventRecord } from '../db/manager-events'
import {
  checkpointContentHash,
  EMPTY_RUN_CHECKPOINT_USAGE,
  normalizeRunCheckpointUsage,
  type RunCheckpointBudget,
  type RunCheckpointExternalReceipt,
  type RunCheckpointExternalRequest,
  type RunCheckpointPendingAction,
  type RunCheckpointRemaining,
  type RunCheckpointUsage
} from '../db/run-checkpoints'
import type { ManagerTurnResult } from './manager-turn'

/**
 * 默认原授权总额度：一次事件最多自动处理 3 次（DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS），
 * 按默认单回合额度（V1.5 宿主策略默认解锁后为 8 次模型调用 / 12 个工具动作 / 240 秒）
 * 的 3 倍取值——这里只做倍数换算，不重复写死数字，单回合额度调整时总额随之变化。
 * 这是本次接入的默认值；真实试点前应由产品确认是否提供可配置的授权额度。
 */
export const DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET: ManagerTurnBudget = {
  maxModelCalls: DEFAULT_MANAGER_TURN_BUDGET.maxModelCalls * 3,
  maxToolActions: DEFAULT_MANAGER_TURN_BUDGET.maxToolActions * 3,
  maxWallClockMs: DEFAULT_MANAGER_TURN_BUDGET.maxWallClockMs * 3,
  maxCostUsd: 0
}

/**
 * CEO 同步回复回合预算：放宽工具动作与模型调用上限（复用长程总额度 36 / 24），
 * 让重度战略开局不被 12 次动作截断；同时保持单回合墙钟上限（240s），确保低于主进程
 * BOT_SEND(330s) / TEAM_SEND(340s) IPC 桥超时（预留 90s 冷启动余量），避免前端先于回合报超时。
 */
export const DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET: ManagerTurnBudget = {
  ...DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET,
  maxWallClockMs: DEFAULT_MANAGER_TURN_BUDGET.maxWallClockMs
}

export type ManagerLongRunEventSource = Pick<
  ManagerEventRecord,
  'eventId' | 'type' | 'ref' | 'occurredAt' | 'stateVersion' | 'payloadJson'
>

/** 同一次事件批次的续跑逻辑线：项目 + 批内事件 ID 排序。事件集合或项目改变即为另一条线。 */
export function managerEventLongRunScopeKey(
  projectId: string,
  events: readonly Pick<ManagerEventRecord, 'eventId'>[]
): string {
  const ids = [...new Set(events.map((event) => event.eventId))].sort()
  return `${projectId}::${ids.join('|')}`
}

/** 基线版本：事件 ID + stateVersion。重试同一条事件时不变，事件状态版本变化则拒绝旧检查点。 */
export function managerEventBaselineVersion(events: readonly ManagerLongRunEventSource[]): string {
  return [...events]
    .sort((left, right) => left.eventId.localeCompare(right.eventId))
    .map((event) => `${event.eventId}@${event.stateVersion}`)
    .join('|')
}

/** 输入版本：事件完整内容（含 payload）的稳定哈希。 */
export function managerEventInputVersion(events: readonly ManagerLongRunEventSource[]): string {
  return checkpointContentHash(
    [...events]
      .sort((left, right) => left.eventId.localeCompare(right.eventId))
      .map((event) => ({
        eventId: event.eventId,
        type: event.type,
        ref: event.ref,
        occurredAt: event.occurredAt,
        stateVersion: event.stateVersion,
        payloadJson: event.payloadJson ?? '{}'
      }))
  )
}

/** 权限/策略指纹：Manager 是否启用 + 授权策略。设置被改过就不能沿旧检查点自动续跑。 */
export function managerPolicyFingerprint(settings: Pick<ManagerSettings, 'enabled' | 'policy'>): string {
  return checkpointContentHash({ enabled: settings.enabled, policy: settings.policy })
}

/** 配置指纹：Runtime ID、模型覆盖与 effort。更换 Runtime/模型不能沿用旧检查点。 */
export function managerConfigFingerprint(
  binding: Pick<RuntimeBinding, 'runtimeId' | 'modelOverride' | 'effort'>
): string {
  return checkpointContentHash({
    runtimeId: binding.runtimeId,
    modelOverride: binding.modelOverride ?? null,
    effort: binding.effort ?? null
  })
}

export function managerBudgetToCheckpointBudget(budget: ManagerTurnBudget): RunCheckpointBudget {
  return {
    maxModelCalls: budget.maxModelCalls,
    maxToolActions: budget.maxToolActions,
    maxWallClockMs: budget.maxWallClockMs,
    maxCostUsd: budget.maxCostUsd
  }
}

/**
 * 续跑时这次尝试可用的额度：单回合额度与原授权剩余额度的较小值。
 * 这样每次尝试仍受「回合上限」约束，同时无法突破原授权总额度。
 */
export function managerAttemptBudgetForRemaining(
  attemptBudget: ManagerTurnBudget,
  remaining: RunCheckpointRemaining
): ManagerTurnBudget {
  const lesser = (attempt: number, left: number | null): number =>
    left === null ? attempt : Math.max(0, Math.min(attempt, left))
  return {
    maxModelCalls: lesser(attemptBudget.maxModelCalls, remaining.modelCalls),
    maxToolActions: lesser(attemptBudget.maxToolActions, remaining.toolActions),
    maxWallClockMs: lesser(attemptBudget.maxWallClockMs, remaining.wallClockMs),
    maxCostUsd:
      attemptBudget.maxCostUsd > 0
        ? lesser(attemptBudget.maxCostUsd, remaining.costUsd)
        : attemptBudget.maxCostUsd
  }
}

/**
 * 合并跨回合用量：本次尝试的 ManagerBudgetState 是尝试内计数（每次从 0 开始），
 * 加在 prior 的跨回合累计上。任一侧费用未知（null）时累计保持 null，绝不按 0。
 */
export function addManagerAttemptUsage(
  prior: RunCheckpointUsage | null | undefined,
  attempt: Pick<ManagerBudgetState, 'modelCalls' | 'toolActions' | 'costUsd' | 'reservedCostUsd'>,
  elapsedMs: number
): RunCheckpointUsage {
  const base = normalizeRunCheckpointUsage(prior ?? EMPTY_RUN_CHECKPOINT_USAGE)
  return normalizeRunCheckpointUsage({
    ...base,
    modelCalls: base.modelCalls + Math.max(0, attempt.modelCalls),
    toolActions:
      base.toolActions === null ? null : base.toolActions + Math.max(0, attempt.toolActions),
    costUsd: base.costUsd === null || attempt.costUsd === null ? null : base.costUsd + attempt.costUsd,
    reservedCostUsd: base.reservedCostUsd + Math.max(0, attempt.reservedCostUsd ?? 0),
    wallClockMs: base.wallClockMs + Math.max(0, elapsedMs)
  })
}

/** 本回合产生的新增进展凭证：已应用管理动作 + 成功只读查询（新回执）。 */
export function managerProgressEvidenceFromResult(result: ManagerTurnResult): string[] {
  const evidence: string[] = []
  for (const receipt of result.receipts) {
    if (receipt.status === 'applied') evidence.push(`action:${receipt.actionId}`)
  }
  for (const receipt of result.readReceipts) {
    if (receipt.status === 'ok') evidence.push(`read:${receipt.callId}`)
  }
  return evidence
}

/** 因预算耗尽未执行的动作与只读查询：下一回合必须交代，不得静默丢弃。 */
export function managerPendingActionsFromResult(result: ManagerTurnResult): RunCheckpointPendingAction[] {
  const pending: RunCheckpointPendingAction[] = []
  for (const receipt of result.receipts) {
    if (receipt.status === 'rejected' && receipt.reason?.includes('MANAGER_BUDGET_EXHAUSTED')) {
      pending.push({
        id: receipt.actionId,
        kind: 'action',
        ...(receipt.reason ? { reason: receipt.reason } : {})
      })
    }
  }
  for (const receipt of result.readReceipts) {
    if (receipt.status === 'rejected' && receipt.code === 'MANAGER_BUDGET_EXHAUSTED') {
      pending.push({
        id: receipt.callId,
        kind: 'read',
        ...(receipt.reason ? { reason: receipt.reason } : {})
      })
    }
  }
  return pending
}

/** 已验收输出：已应用的管理动作回执（可回看发生了什么）。 */
export function managerAcceptedOutputsFromResult(result: ManagerTurnResult): unknown[] {
  return result.receipts
    .filter((receipt) => receipt.status === 'applied')
    .map((receipt) => ({
      type: 'manager_action_applied',
      actionId: receipt.actionId,
      ...(receipt.reason ? { reason: receipt.reason } : {})
    }))
}

export function managerExternalRequestsFromResult(result: ManagerTurnResult): RunCheckpointExternalRequest[] {
  return (result.externalRequests ?? []).map((request) => ({ ...request }))
}

/**
 * 缺省回执查询：只读本地成本账本（cost_entries / production_cost_reservations）。
 * - 查不到 → missing；
 * - provider 对不上 → mismatch；
 * - 有已知金额 → settled（金额可核对）；
 * - 金额仍为 null（预占未对账 / 订阅未知）→ unknown，必须等待人工或真实回执。
 *
 * 这不是供应商回执接口：它只能确认本地记账状态，不能证明供应商实际扣费。
 */
export function managerExternalReceiptFromLedger(
  store: AdeStore,
  projectId: string,
  request: RunCheckpointExternalRequest
): RunCheckpointExternalReceipt {
  const row = store.db
    .prepare(
      `SELECT e.id AS id, e.provider AS provider, e.amount_usd AS amount_usd,
              e.cost_source AS cost_source, e.occurred_at AS occurred_at,
              r.id AS reservation_id, r.status AS reservation_status, r.max_usd AS reservation_max_usd
         FROM cost_entries e
         LEFT JOIN production_cost_reservations r ON r.receipt_id = e.id
        WHERE e.project_id = ? AND e.source = 'automation' AND e.evidence_ref = ?
        ORDER BY e.created_at DESC
        LIMIT 1`
    )
    .get(projectId, request.requestId) as Record<string, unknown> | undefined
  if (!row) return { requestId: request.requestId, status: 'missing' }
  if (row.provider != null && String(row.provider) !== request.provider) {
    return {
      requestId: request.requestId,
      status: 'mismatch',
      note: `本地凭证 provider=${String(row.provider)} 与请求 ${request.provider} 不一致`
    }
  }
  if (row.amount_usd !== null && row.amount_usd !== undefined) {
    const amount = Number(row.amount_usd)
    if (Number.isFinite(amount) && amount >= 0) {
      return {
        requestId: request.requestId,
        status: 'settled',
        amountUsd: amount,
        receiptRef: String(row.id)
      }
    }
  }
  return {
    requestId: request.requestId,
    status: 'unknown',
    note: `本地成本凭证 ${String(row.id)} 金额仍未知（预占状态 ${String(row.reservation_status ?? '无')}）`
  }
}
