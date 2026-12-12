import type { AccountTrack, KrMetricSpec, MetricSnapshot } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { daysBetweenInclusive, toDayStr } from './dates'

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
  const raw = platformBaselineRaw(store, projectId, accounts, spec, beforeDate)
  if (raw == null || spec.scale == null || spec.scale === 1) return raw
  return round(raw * spec.scale, 4)
}

function platformBaselineRaw(
  store: AdeStore,
  projectId: string,
  accounts: AccountTrack[],
  spec: PlatformBaselineSpec,
  beforeDate: string
): number | null {
  const snapshots = store.listMetricSnapshots({
    accountTrackId: spec.accountTrackId ?? null,
    accountTrackIds: spec.accountTrackId ? null : accountIdsOf(store, projectId, accounts),
    skuId: spec.skuId ?? null,
    beforeDate
  })
  if (snapshots.length === 0) return null

  const groups = new Map<string, MetricSnapshot>()
  for (const snap of snapshots) {
    groups.set(`${snap.accountTrackId}|${snap.skuId ?? ''}|${snap.platformVideoId ?? ''}`, snap)
  }
  const latest = [...groups.values()]
  const valueOf = (snap: MetricSnapshot): number => {
    // 契约里的指标字段名与快照列名的映射
    switch (spec.field) {
      case 'followers':
        return snap.followers
      case 'views':
        return snap.views
      case 'completion_rate':
        return snap.completionRate
      case 'clicks':
        return snap.clicks
      case 'organic_gmv_usd':
        return snap.organicGmvUsd
      case 'paid_gmv_usd':
        return snap.paidGmvUsd
      case 'ad_spend_usd':
        return snap.adSpendUsd
      default:
        return 0
    }
  }

  if (spec.aggregate === 'roas') {
    const spend = latest.reduce((sum, s) => sum + s.adSpendUsd, 0)
    if (spend <= 0) return null
    return round(latest.reduce((sum, s) => sum + s.paidGmvUsd, 0) / spend, 4)
  }

  const total = latest.reduce((sum, s) => sum + valueOf(s), 0)
  if (spec.aggregate === 'avg') return round(total / latest.length, 4)
  if (spec.aggregate === 'daily_avg') {
    // 历史日均按快照实际覆盖的天数折算：最早一条快照到基线日前一天
    const dayBefore = toDayStr(new Date(`${beforeDate}T00:00:00.000Z`))
    const earliest = snapshots[0].capturedAt.slice(0, 10)
    const days = daysBetweenInclusive(earliest, dayBefore) - 1
    return round(total / Math.max(1, days), 4)
  }
  return round(total, 4)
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
  return snapshots.some((s) => s.adSpendUsd > 0)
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
         AND substr(ce.created_at, 1, 10) < ?
         AND t.status = 'done'
         ${roleCond}
         AND t.task_type = ?`
    )
    .get(...params) as Record<string, unknown>
  const done = Number(row.done ?? 0)
  if (done === 0) return 0
  return round(Number(row.cost ?? 0) / done, 2)
}
