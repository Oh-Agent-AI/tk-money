/**
 * REL-07：工单级用量/费用聚合（只读）。
 *
 * 不新建预算机制、不新增表：把现有 Worker scope 账本、生产费用预占
 * （production_cost_reservations）与实际成本凭证（cost_entries）按工单关联任务
 * 汇总成一份可核对的视图。未知费用/未知内部工具数保持 unknown，不按 0 抵扣。
 */
import type { AgentCostStatus, AgentUsageCoverage, AgentUsageSource } from '../../shared/contracts'
import type { WorkerScopeStatus, WorkerScopeUsage } from '../../shared/worker-collaboration-contracts'
import { worstAgentUsageCoverage } from '../../shared/usage-ledger'
import type { AdeStore } from './store'
import type { SqlRow } from './store-shared'
import { listWorkerScopes } from './worker-collaboration'
import { getWorkOrder, listWorkOrderTaskLinks } from './work-orders'

export interface WorkOrderUsageScopeRow {
  scopeId: string
  taskId: string
  runId: string | null
  status: WorkerScopeStatus
  usage: WorkerScopeUsage
}

export interface WorkOrderUsageAggregate {
  orderId: string
  baselineVersion: number
  taskIds: string[]
  scopes: WorkOrderUsageScopeRow[]
  usage: {
    modelCalls: number
    hostRequests: number
    toolActions: number
    toolActionsKnown: boolean
    wallClockMs: number
    costUsdKnown: number
    costKnown: boolean
    costStatus: AgentCostStatus
    coverage: AgentUsageCoverage
    sources: AgentUsageSource[]
  }
  reservations: {
    activeReservedUsd: number
    settledUsd: number
    releasedUsd: number
    expiredUsd: number
    pendingReconciliation: number
  }
  actualCosts: {
    count: number
    knownUsd: number
    unknownCount: number
  }
}

function sumNumbers(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

export function aggregateWorkOrderUsage(
  store: AdeStore,
  orderId: string
): WorkOrderUsageAggregate {
  const order = getWorkOrder(store, orderId)
  if (!order) throw new Error('工单不存在: ' + orderId)
  const taskIds = [...new Set(listWorkOrderTaskLinks(store, orderId).map((link) => link.taskId))]
  const scopes = listWorkerScopes(store, { orderId }).map((scope) => ({
    scopeId: scope.id,
    taskId: scope.taskId,
    runId: scope.runId,
    status: scope.status,
    usage: scope.usage
  }))

  let coverage: AgentUsageCoverage | undefined
  const sources = new Set<AgentUsageSource>()
  for (const scope of scopes) {
    coverage = worstAgentUsageCoverage(coverage, scope.usage.usageCoverage ?? 'unknown')
    if (scope.usage.usageSource) sources.add(scope.usage.usageSource)
  }
  const costKnown = scopes.length > 0 && scopes.every((scope) => scope.usage.costStatus === 'known')
  const toolActionsKnown =
    scopes.length > 0 && scopes.every((scope) => scope.usage.toolActionsKnown === true)

  const reservationRows = taskIds.length === 0
    ? []
    : (store.db
        .prepare(
          `SELECT reservation.status, reservation.max_usd, receipt.amount_usd AS receipt_amount_usd
             FROM production_cost_reservations reservation
             LEFT JOIN cost_entries receipt ON receipt.id = reservation.receipt_id
            WHERE reservation.project_id = ?
              AND reservation.task_id IN (${taskIds.map(() => '?').join(', ')})`
        )
        .all(order.projectId, ...taskIds) as SqlRow[])
  const reserved = reservationRows.filter((row) => String(row.status) === 'reserved')
  const settled = reservationRows.filter((row) => String(row.status) === 'settled')
  const released = reservationRows.filter((row) => String(row.status) === 'released')
  const expired = reservationRows.filter((row) => String(row.status) === 'expired')
  const reservationUsd = (row: SqlRow): number => Number(row.max_usd ?? 0)
  const pendingReconciliation = [...reserved, ...expired].filter(
    (row) => row.receipt_amount_usd === null || row.receipt_amount_usd === undefined
  ).length

  const costRows = taskIds.length === 0
    ? []
    : (store.db
        .prepare(
          `SELECT amount_usd FROM cost_entries
            WHERE project_id = ? AND task_id IN (${taskIds.map(() => '?').join(', ')})
              AND category = 'production'`
        )
        .all(order.projectId, ...taskIds) as SqlRow[])
  const knownCostRows = costRows.filter(
    (row) => typeof row.amount_usd === 'number' && Number.isFinite(Number(row.amount_usd))
  )

  return {
    orderId,
    baselineVersion: order.baselineVersion,
    taskIds,
    scopes,
    usage: {
      modelCalls: sumNumbers(scopes.map((scope) => scope.usage.modelCalls)),
      hostRequests: sumNumbers(scopes.map((scope) => scope.usage.hostRequests ?? 0)),
      toolActions: sumNumbers(scopes.map((scope) => scope.usage.toolActions)),
      toolActionsKnown,
      wallClockMs: sumNumbers(scopes.map((scope) => scope.usage.wallClockMs)),
      costUsdKnown: sumNumbers(
        scopes
          .filter((scope) => scope.usage.costStatus === 'known')
          .map((scope) => scope.usage.costUsd)
      ),
      costKnown,
      costStatus: costKnown ? 'known' : 'unknown',
      coverage: coverage ?? 'unknown',
      sources: [...sources]
    },
    reservations: {
      activeReservedUsd: sumNumbers(reserved.map(reservationUsd)),
      settledUsd: sumNumbers(
        settled.map((row) =>
          typeof row.receipt_amount_usd === 'number'
            ? Number(row.receipt_amount_usd)
            : reservationUsd(row)
        )
      ),
      releasedUsd: sumNumbers(released.map(reservationUsd)),
      expiredUsd: sumNumbers(expired.map(reservationUsd)),
      pendingReconciliation
    },
    actualCosts: {
      count: costRows.length,
      knownUsd: sumNumbers(knownCostRows.map((row) => Number(row.amount_usd))),
      unknownCount: costRows.length - knownCostRows.length
    }
  }
}
