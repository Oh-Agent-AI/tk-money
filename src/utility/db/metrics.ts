import type { MetricSnapshot } from '../../shared/contracts'
import { newId, nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

// ==================== 行映射 ====================

function rowToSnapshot(row: SqlRow): MetricSnapshot {
  return {
    id: String(row.id),
    accountTrackId: String(row.account_track_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    platformVideoId: row.platform_video_id == null ? null : String(row.platform_video_id),
    followers: Number(row.followers),
    views: Number(row.views),
    completionRate: Number(row.completion_rate),
    clicks: Number(row.clicks),
    organicGmvUsd: Number(row.organic_gmv_usd),
    paidGmvUsd: Number(row.paid_gmv_usd),
    adSpendUsd: Number(row.ad_spend_usd),
    capturedAt: String(row.captured_at)
  }
}

// ==================== 写入 ====================

export interface InsertMetricSnapshotInput {
  accountTrackId: string
  skuId?: string | null
  platformVideoId?: string | null
  followers?: number | null
  views?: number | null
  completionRate?: number | null
  clicks?: number | null
  organicGmvUsd?: number | null
  paidGmvUsd?: number | null
  adSpendUsd?: number | null
  capturedAt?: string
}

export function insertMetricSnapshot(
  store: AdeStore,
  input: InsertMetricSnapshotInput
): MetricSnapshot {
  const id = newId('snap')
  const capturedAt = input.capturedAt ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO metric_snapshots (
        id, account_track_id, sku_id, platform_video_id,
        followers, views, completion_rate, clicks,
        organic_gmv_usd, paid_gmv_usd, ad_spend_usd, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.accountTrackId,
      input.skuId ?? null,
      input.platformVideoId ?? null,
      input.followers ?? 0,
      input.views ?? 0,
      input.completionRate ?? 0,
      input.clicks ?? 0,
      input.organicGmvUsd ?? 0,
      input.paidGmvUsd ?? 0,
      input.adSpendUsd ?? 0,
      capturedAt
    )
  const row = store.db.prepare('SELECT * FROM metric_snapshots WHERE id = ?').get(id) as SqlRow
  return rowToSnapshot(row)
}

// ==================== 查询 ====================

export interface MetricSnapshotFilter {
  accountTrackId?: string | null
  /** metric_snapshots 没有 project_id，按项目查询时传该项目全部账号 ID */
  accountTrackIds?: string[] | null
  skuId?: string | null
  /** ISO 日期 YYYY-MM-DD（含当天） */
  start?: string | null
  /** ISO 日期 YYYY-MM-DD（含当天） */
  end?: string | null
  /** 只取该日期（不含）之前的快照，用于计算周期基线 */
  beforeDate?: string | null
}

export function listMetricSnapshots(
  store: AdeStore,
  filter: MetricSnapshotFilter
): MetricSnapshot[] {
  const conditions: string[] = []
  const params: Array<string> = []

  if (filter.accountTrackId) {
    conditions.push('account_track_id = ?')
    params.push(filter.accountTrackId)
  }
  if (filter.accountTrackIds) {
    if (filter.accountTrackIds.length === 0) {
      // 空数组表示"该项目没有任何账号"，不能退化成全表查询
      conditions.push('1 = 0')
    } else {
      conditions.push(
        `account_track_id IN (${filter.accountTrackIds.map(() => '?').join(', ')})`
      )
      params.push(...filter.accountTrackIds)
    }
  }
  if (filter.skuId) {
    conditions.push('sku_id = ?')
    params.push(filter.skuId)
  }
  if (filter.start) {
    conditions.push('substr(captured_at, 1, 10) >= ?')
    params.push(filter.start)
  }
  if (filter.end) {
    conditions.push('substr(captured_at, 1, 10) <= ?')
    params.push(filter.end)
  }
  if (filter.beforeDate) {
    conditions.push('substr(captured_at, 1, 10) < ?')
    params.push(filter.beforeDate)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const rows = store.db
    .prepare(
      `SELECT * FROM metric_snapshots ${whereClause} ORDER BY captured_at ASC, rowid ASC`
    )
    .all(...params) as SqlRow[]
  return rows.map(rowToSnapshot)
}
