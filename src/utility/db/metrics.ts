import type { MetricObservationOptions, MetricSnapshot, SnapshotMetricKey } from '../../shared/contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export const SNAPSHOT_METRICS: Record<SnapshotMetricKey, string> = {
  followers: 'followers',
  views: 'views',
  completionRate: 'completion_rate',
  clicks: 'clicks',
  organicGmvUsd: 'organic_gmv_usd',
  paidGmvUsd: 'paid_gmv_usd',
  adSpendUsd: 'ad_spend_usd',
  completedViews: 'completed_views',
  completionViews: 'completion_views'
}

const metricKeys = Object.keys(SNAPSHOT_METRICS) as SnapshotMetricKey[]

function rowToSnapshot(row: SqlRow): MetricSnapshot {
  const values = Object.fromEntries(metricKeys.map((field) => {
    const raw = row[SNAPSHOT_METRICS[field]]
    return [field, raw == null ? null : Number(raw)]
  })) as Record<SnapshotMetricKey, number | null>
  return {
    ...values,
    id: String(row.id),
    accountTrackId: String(row.account_track_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    platformVideoId: row.platform_video_id == null ? null : String(row.platform_video_id),
    capturedAt: String(row.captured_at),
    observedDate: String(row.observed_date),
    scope: row.scope as MetricSnapshot['scope'],
    source: row.source as MetricSnapshot['source'],
    valueType: row.value_type as MetricSnapshot['valueType'],
    timezone: String(row.timezone),
    periodStart: row.period_start == null ? null : String(row.period_start),
    periodEnd: row.period_end == null ? null : String(row.period_end),
    currency: row.currency === 'USD' ? 'USD' : null,
    evidenceRef: row.evidence_ref == null ? null : String(row.evidence_ref)
  }
}

export interface InsertMetricSnapshotInput extends MetricObservationOptions, Partial<Record<SnapshotMetricKey, number | null>> {
  accountTrackId: string
  skuId?: string | null
  platformVideoId?: string | null
  capturedAt?: string
}

function validDate(raw: string): boolean {
  const instant = new Date(raw + 'T00:00:00Z')
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(instant.valueOf()) &&
    instant.toISOString().slice(0, 10) === raw
}

function dateAt(instant: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(instant)
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type)?.value).join('-')
}

export function insertMetricSnapshot(store: AdeStore, input: InsertMetricSnapshotInput): MetricSnapshot {
  const account = store.getAccountTrack(input.accountTrackId)
  if (!account) throw new Error('找不到指标所属账号')
  if (input.skuId && store.getSku(input.skuId)?.projectId !== account.projectId) {
    throw new Error('指标的 SKU 不属于当前项目')
  }
  const source = input.source ?? 'manual'
  const valueType = input.valueType ?? 'point_in_time'
  if (!['manual', 'csv', 'api'].includes(source) || !['point_in_time', 'cumulative', 'period_total'].includes(valueType)) {
    throw new Error('未知的指标来源或统计口径')
  }
  const capturedAt = new Date(input.capturedAt ?? nowIso())
  if (!Number.isFinite(capturedAt.valueOf())) throw new Error('采集时间无效')
  const timezone = input.timezone ?? 'UTC'
  const defaultDate = dateAt(capturedAt, timezone)
  const observedDate = input.observedDate ?? defaultDate
  const periodStart = input.periodStart ?? null
  const periodEnd = input.periodEnd ?? null
  if (!validDate(observedDate) || observedDate > defaultDate) throw new Error('统计日期无效或晚于采集日')
  if (valueType === 'period_total') {
    if (!periodStart || !periodEnd || !validDate(periodStart) || !validDate(periodEnd) ||
        periodStart > periodEnd || periodEnd > observedDate) throw new Error('统计周期无效')
  } else if (periodStart || periodEnd) {
    throw new Error('仅周期总量可填写统计周期')
  }

  const scope = input.platformVideoId ? 'content' : input.skuId ? 'sku' : 'account'
  const money = [input.organicGmvUsd, input.paidGmvUsd, input.adSpendUsd].some((value) => value != null)
  if (input.currency != null && input.currency !== 'USD') throw new Error('现有 GMV 与广告花费字段只接收 USD')
  const clear = new Set(input.clearFields ?? [])
  const fields = metricKeys.filter((field) => input[field] != null)
  if (fields.length === 0 && clear.size === 0) throw new Error('至少填写一项指标')
  if (clear.size && (!input.clearReason?.trim() || [...clear].some((field) => !metricKeys.includes(field) || fields.includes(field)))) {
    throw new Error('清除指标须提供原因，且不可同时填写同一字段')
  }
  for (const field of fields) {
    const value = input[field]!
    if (!Number.isFinite(value) || value < 0) throw new Error(`指标 ${field} 不能为负数或非数字`)
    if (field === 'completionRate' && value > 1) throw new Error('完播率超出 0–1 范围')
    if (['followers', 'views', 'clicks', 'completedViews', 'completionViews'].includes(field) && !Number.isSafeInteger(value)) {
      throw new Error(`计数指标 ${field} 必须为整数`)
    }
  }
  const hasCompletionCounts = input.completedViews != null || input.completionViews != null
  if ((input.completedViews != null) !== (input.completionViews != null)) {
    throw new Error('完播次数与播放次数须同时填写')
  }
  if (input.completionRate != null && !hasCompletionCounts && valueType !== 'point_in_time') {
    throw new Error('直接填写的完播率是时点值：请把统计口径设为时点值，或同时填写完播次数与播放次数')
  }
  if (input.followers != null && valueType !== 'point_in_time') {
    throw new Error('粉丝是账号级时点存量，统计口径须为时点值')
  }
  if (input.followers != null && (input.skuId || input.platformVideoId)) {
    throw new Error('粉丝是账号级存量，不能绑定 SKU 或平台内容 ID')
  }

  const iso = capturedAt.toISOString()
  const slot = valueType === 'period_total' ? [periodStart, periodEnd] : [input.observedDate ?? iso]
  const key = JSON.stringify([account.id, scope, scope === 'sku' ? input.skuId : null,
    input.platformVideoId || null, valueType, slot, source, timezone])
  return withTransaction(store, () => {
    const prior = store.db.prepare('SELECT * FROM metric_snapshots WHERE observation_key = ?').get(key) as SqlRow | undefined
    if (clear.size && !prior) throw new Error('没有可以清除的同口径观测')
    const id = prior ? String(prior.id) : newId('snap')
    const known = (field: SnapshotMetricKey) =>
      clear.has(field) ? null : input[field] ?? (prior?.[SNAPSHOT_METRICS[field]] as number | null | undefined) ?? null
    const completed = known('completedViews')
    const denominator = known('completionViews')
    if (completed != null && denominator != null && completed > denominator) throw new Error('完播次数不能超过播放次数')
    const cols = metricKeys.map((field) => SNAPSHOT_METRICS[field])
    store.db.prepare(`
      INSERT INTO metric_snapshots (
        id, account_track_id, sku_id, platform_video_id, ${cols.join(', ')},
        captured_at, observed_date, timezone, scope, value_type, period_start, period_end, source, currency, evidence_ref, observation_key
      ) VALUES (?, ?, ?, ?, ${cols.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(observation_key) DO UPDATE SET
        ${cols.map((col) => `${col} = excluded.${col}`).join(', ')},
        captured_at = excluded.captured_at, observed_date = excluded.observed_date,
        currency = COALESCE(excluded.currency, currency), evidence_ref = COALESCE(excluded.evidence_ref, evidence_ref)
    `).run(
      id, account.id, input.skuId ?? null, input.platformVideoId || null, ...metricKeys.map(known),
      iso, observedDate, timezone, scope, valueType, periodStart, periodEnd, source,
      money || input.currency ? 'USD' : null, input.evidenceRef?.trim() || null, key
    )
    if (clear.size) {
      store.recordActivity({
        projectId: account.projectId, accountTrackId: account.id,
        actor: 'user', action: 'metric.clear_fields', eventType: 'metric_fields_cleared', decision: 'allowed',
        reason: input.clearReason!.trim(),
        before: Object.fromEntries([...clear].map((field) => [field, prior?.[SNAPSHOT_METRICS[field]]])),
        after: Object.fromEntries([...clear].map((field) => [field, null])), metadata: { observationId: id }
      })
    }
    if (prior && !clear.size) {
      const changed = fields.filter((field) =>
        String(prior[SNAPSHOT_METRICS[field]] ?? '') !== String(known(field) ?? ''))
      if (changed.length > 0) {
        store.recordActivity({
          projectId: account.projectId, accountTrackId: account.id,
          actor: 'user', action: 'metric.update', eventType: 'metric_fields_updated', decision: 'allowed',
          reason: '补录或更新同一观测的指标字段',
          before: Object.fromEntries(changed.map((field) => [field, prior[SNAPSHOT_METRICS[field]] ?? null])),
          after: Object.fromEntries(changed.map((field) => [field, known(field)])),
          metadata: { observationId: id }
        })
      }
    }
    return rowToSnapshot(store.db.prepare('SELECT * FROM metric_snapshots WHERE id = ?').get(id) as SqlRow)
  })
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
    conditions.push('observed_date >= ?')
    params.push(filter.start)
  }
  if (filter.end) {
    conditions.push('observed_date <= ?')
    params.push(filter.end)
  }
  if (filter.beforeDate) {
    conditions.push('observed_date < ?')
    params.push(filter.beforeDate)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const rows = store.db
    .prepare(
      `SELECT * FROM metric_snapshots ${whereClause} ORDER BY observed_date ASC, captured_at ASC, rowid ASC`
    )
    .all(...params) as SqlRow[]
  return rows.map(rowToSnapshot)
}
