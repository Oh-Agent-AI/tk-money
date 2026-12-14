import type { AccountTrack, KrMetricSpec } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { platformObservation } from './platform-observations'

// ==================== KR 草案的基线计算 ====================
//
// 基线：能从今天之前的快照算出来就用，否则返回 null（调用方落 0）。
// 与 computeMetric 相同的分组口径（账号, SKU, 平台视频 ID）取"每组最新一条"。

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function accountIdsOf(store: AdeStore, projectId: string, accounts: AccountTrack[]): string[] {
  const ids = accounts.map((a) => a.id)
  return ids.length > 0 ? ids : store.listAccountTracks(projectId).map((a) => a.id)
}

interface PlatformBaselineSpec {
  field: NonNullable<KrMetricSpec['field']>
  aggregate: NonNullable<KrMetricSpec['aggregate']>
  accountTrackId?: string | null
  skuId?: string | null
  scale?: number
}

/** 周期开始前的同口径聚合值；带 scale 的比率指标换算成与 KR 目标相同的单位 */
export function platformBaseline(
  store: AdeStore,
  projectId: string,
  accounts: AccountTrack[],
  spec: PlatformBaselineSpec,
  beforeDate: string
): number | null {
  const { actual } = platformObservation(store, projectId, spec, {
    beforeDate,
    accountIds: accountIdsOf(store, projectId, accounts)
  })
  return actual == null ? null : round(actual * (spec.scale ?? 1), 4)
}

export function hasAdSpendSnapshot(
  store: AdeStore,
  projectId: string,
  accounts: AccountTrack[],
  beforeDate: string
): boolean {
  const snapshots = store.listMetricSnapshots({
    accountTrackIds: accountIdsOf(store, projectId, accounts),
    beforeDate
  })
  return snapshots.some((s) => s.adSpendUsd != null && s.adSpendUsd > 0)
}

export function costPerOutputBaseline(
  store: AdeStore,
  projectId: string,
  agentRole: KrMetricSpec['agentRole'],
  taskType: string,
  beforeDate: string
): number {
  const roleCond = agentRole ? 'AND t.agent_role = ?' : ''
  const params: Array<string | number> = [projectId, beforeDate]
  if (agentRole) params.push(agentRole)
  params.push(taskType)
  const row = store.db
    .prepare(
      `SELECT COALESCE(SUM(ce.amount_usd), 0) AS cost, COUNT(DISTINCT t.id) AS done
       FROM cost_entries ce
       JOIN tasks t ON t.id = ce.task_id
       WHERE ce.project_id = ?
         AND ce.category = 'production' AND ce.amount_usd IS NOT NULL
         AND substr(COALESCE(ce.occurred_at, ce.created_at), 1, 10) < ?
         AND t.status = 'done'
         ${roleCond}
         AND t.task_type = ?`
    )
    .get(...params) as Record<string, unknown>
  const done = Number(row.done ?? 0)
  if (done === 0) return 0
  return round(Number(row.cost ?? 0) / done, 2)
}
