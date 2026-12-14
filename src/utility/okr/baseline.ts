import type { AccountTrack, KrMetricSpec, MetricSnapshot } from '../../shared/contracts'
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

function dayBefore(date: string): string | null {
  const parse = new Date(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(parse.valueOf())) return null
  parse.setUTCDate(parse.getUTCDate() - 1)
  return parse.toISOString().slice(0, 10)
}

function hasField(row: MetricSnapshot, field: PlatformBaselineSpec['field']): boolean {
  switch (field) {
    case 'followers': return row.followers != null
    case 'views': return row.views != null
    case 'completion_rate':
      return row.completionRate != null || row.completedViews != null || row.completionViews != null
    case 'clicks': return row.clicks != null
    case 'organic_gmv_usd': return row.organicGmvUsd != null
    case 'paid_gmv_usd': return row.paidGmvUsd != null
    case 'ad_spend_usd': return row.adSpendUsd != null
    default: return false
  }
}

/** 周期开始前的同口径聚合值；带 scale 的比率指标换算成与 KR 目标相同的单位 */
export function platformBaseline(
  store: AdeStore,
  projectId: string,
  accounts: AccountTrack[],
  spec: PlatformBaselineSpec,
  beforeDate: string
): number | null {
  const accountIds = accountIdsOf(store, projectId, accounts)
  if (spec.aggregate === 'daily_avg') {
    // 基线要按与 KR 打分相同的窗口天数折算；历史点只看有该指标的观测。
    const rows = store.listMetricSnapshots({
      accountTrackId: spec.accountTrackId ?? null,
      accountTrackIds: spec.accountTrackId ? null : accountIds,
      skuId: spec.skuId ?? null,
      beforeDate
    }).filter((row) => hasField(row, spec.field))
    const earliest = rows.reduce<string | null>((min, row) => {
      const start = row.periodStart ?? row.observedDate
      return min == null || start < min ? start : min
    }, null)
    const end = dayBefore(beforeDate)
    if (!earliest || !end || end < earliest) return null
    const { actual } = platformObservation(store, projectId, spec, {
      accountIds,
      window: { start: earliest, end }
    })
    return actual == null ? null : round(actual * (spec.scale ?? 1), 4)
  }
  const { actual } = platformObservation(store, projectId, spec, {
    beforeDate,
    accountIds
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
