import type { KrMetricSpec, KrPlatformField, MetricSnapshot, SnapshotMetricKey } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { daysBetweenInclusive } from './dates'

const FIELD_KEYS: Record<KrPlatformField, SnapshotMetricKey> = {
  followers: 'followers',
  views: 'views',
  completion_rate: 'completionRate',
  clicks: 'clicks',
  organic_gmv_usd: 'organicGmvUsd',
  paid_gmv_usd: 'paidGmvUsd',
  ad_spend_usd: 'adSpendUsd'
}

type Filters = Pick<KrMetricSpec, 'field' | 'aggregate' | 'accountTrackId' | 'skuId'>
type Window = { start: string; end: string }

function groupBy<T>(items: T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return [...groups.values()]
}

function entityKey(row: MetricSnapshot): string {
  return JSON.stringify([row.accountTrackId, row.scope, row.scope === 'sku' ? row.skuId : null, row.platformVideoId])
}

function inWindow(row: MetricSnapshot, window?: Window): boolean {
  if (!window) return true
  const start = row.periodStart ?? row.observedDate
  const end = row.periodEnd ?? row.observedDate
  return start <= window.end && end >= window.start
}

function pickGrain(rows: MetricSnapshot[], window: Window | undefined, skuScoped: boolean): MetricSnapshot[] {
  // One grain for the whole selection: account totals must never be added to
  // per-content rows just because one account has no account-level snapshot.
  const scopes: MetricSnapshot['scope'][] = skuScoped ? ['sku', 'content'] : ['account', 'content', 'sku']
  for (const scope of scopes) {
    const picked = rows.filter((row) => row.scope === scope)
    if (picked.some((row) => inWindow(row, window))) return picked
  }
  return []
}

function seriesWindow(
  rows: MetricSnapshot[],
  value: (row: MetricSnapshot) => number[],
  window?: Window
): number[] | null {
  const observed = rows.filter((row) => inWindow(row, window))
  const latest = observed.at(-1)
  if (!latest) return null
  const sameSeries = (row: MetricSnapshot) => row.source === latest.source && row.valueType === latest.valueType &&
    row.currency === latest.currency && row.timezone === latest.timezone
  // Historical observations have no documented period semantics. Do not infer a delta.
  const current = observed.filter(sameSeries)
  if (current.length !== observed.length &&
      observed.some((row) => row.valueType !== latest.valueType && row.source !== 'legacy_unknown')) return null
  if (latest.valueType === 'point_in_time') return value(latest)
  if (!window) return null
  if (latest.valueType === 'cumulative') {
    const baseline = rows.filter((row) => sameSeries(row) && row.observedDate < window.start).at(-1)
    if (!baseline) return null
    const delta = value(latest).map((item, index) => item - value(baseline)[index])
    return delta.every((item) => item >= 0) ? delta : null
  }
  // Totals only apply to their exact period. Partial windows and overlapping periods
  // are ambiguous, so do not prorate them or choose one silently.
  if (current.length !== observed.length) return null
  const periods = [...current].sort((a, b) => a.periodStart!.localeCompare(b.periodStart!))
  const total = value(latest).map(() => 0)
  let previousEnd = ''
  for (const period of periods) {
    if (!period.periodStart || !period.periodEnd || period.periodStart < window.start ||
        period.periodEnd > window.end || period.periodStart <= previousEnd) return null
    previousEnd = period.periodEnd
    value(period).forEach((item, index) => { total[index] += item })
  }
  return total
}

export function platformObservation(
  store: AdeStore,
  projectId: string,
  filters: Filters,
  options: { accountIds?: string[]; window?: Window; beforeDate?: string } = {}
): { actual: number | null; groups: number; note: string; inputs?: Record<string, number> } {
  const accounts = store.listAccountTracks(projectId).filter((account) =>
    (!filters.accountTrackId || account.id === filters.accountTrackId) &&
    (!options.accountIds || options.accountIds.includes(account.id)))
  const rows = store.listMetricSnapshots({
    accountTrackIds: accounts.map((account) => account.id),
    skuId: filters.skuId,
    beforeDate: options.beforeDate
  })
  const isRate = filters.field === 'completion_rate'
  const isRoas = filters.aggregate === 'roas'
  const key = filters.field && FIELD_KEYS[filters.field]
  const isMoney = isRoas || Boolean(key?.endsWith('Usd'))
  const values = (row: MetricSnapshot): number[] | null => {
    if (isMoney && row.currency !== 'USD') return null
    if (isRoas) return row.paidGmvUsd != null && row.adSpendUsd != null
      ? [row.paidGmvUsd, row.adSpendUsd] : null
    if (isRate && row.completedViews != null && row.completionViews != null) {
      return [row.completedViews, row.completionViews]
    }
    const measured = key ? row[key] : null
    if (measured == null || (isRate && row.valueType !== 'point_in_time')) return null
    return [measured]
  }
  const relevantToField = (row: MetricSnapshot): boolean => {
    if (isRoas) return row.paidGmvUsd != null || row.adSpendUsd != null
    if (isRate) return row.completionRate != null || row.completedViews != null || row.completionViews != null
    return key ? row[key] != null : false
  }

  const relevant = rows.filter((row) => relevantToField(row))
  const chosen = pickGrain(relevant, options.window, Boolean(filters.skuId))
    .filter((row) => filters.field !== 'followers' || row.scope === 'account')
  const active = groupBy(chosen, entityKey).filter((rows) => rows.some((row) => inWindow(row, options.window)))
  const unavailable = (note: string) => ({ actual: null, groups: active.length, note })
  if (!active.length) return unavailable('没有平台指标快照或该口径的已知观测')
  const chosenAccounts = new Set(chosen.filter((row) => inWindow(row, options.window)).map((row) => row.accountTrackId))
  const mixedAccounts = [...new Set(relevant.filter((row) => inWindow(row, options.window)).map((row) => row.accountTrackId))]
    .filter((accountId) => !chosenAccounts.has(accountId))
  if (mixedAccounts.length > 0) return unavailable('不同账号的指标粒度不一致，不能合计')
  if (active.some((series) => series.some((row) => inWindow(row, options.window) && values(row) === null))) {
    return unavailable(isRate || isRoas
      ? '部分观测缺少分子或分母（或统计口径不一致），不能按同口径合计'
      : '部分观测缺少可用数值或币种不符，不能合计')
  }
  if (new Set(active.map(([row]) => accounts.find((account) => account.id === row.accountTrackId)?.platform)).size > 1) {
    return unavailable('不同平台的指标口径未对齐，无法合计')
  }
  if (new Set(active.map((series) => series.filter((row) => inWindow(row, options.window)).at(-1)!.valueType)).size > 1) {
    return unavailable('时点、累计增量或周期总量口径不一致，无法合计')
  }
  if (new Set(active.map((series) => series.filter((row) => inWindow(row, options.window)).at(-1)!.timezone)).size > 1) {
    return unavailable('观测统计时区不同，无法合计')
  }
  const measured = active.map((series) => seriesWindow(series, (row) => values(row)!, options.window))
  if (measured.some((result) => result === null)) {
    return unavailable('缺少同口径基线，或观测周期不完整、重叠或不一致')
  }
  const numbers = measured as number[][]
  const sum = numbers.reduce((total, item) => total + item[0], 0)
  if (isRate || isRoas) {
    if (isRate && numbers.length === 1 && numbers[0].length === 1) {
      return { actual: sum, groups: 1, note: '直接采用平台提供的单组时点完播率' }
    }
    if (numbers.some((item) => item.length !== 2)) return unavailable('缺少分子和分母，不能合并多组完播率')
    const denominator = numbers.reduce((total, item) => total + item[1], 0)
    if (denominator <= 0) return unavailable(isRoas ? '花费为 0，无法计算 ROAS' : '统计分母为零，无法计算比率')
    return { actual: sum / denominator, groups: active.length, inputs: { numerator: sum, denominator }, note: '按同口径分子与分母合计计算比率' }
  }
  const divisor = filters.aggregate === 'avg' ? active.length :
    filters.aggregate === 'daily_avg' && options.window ? daysBetweenInclusive(options.window.start, options.window.end) : 1
  return { actual: sum / Math.max(1, divisor), groups: active.length, inputs: { sum, ...(filters.aggregate === 'daily_avg' ? { days: divisor } : {}) }, note: '按各账号唯一粒度及周期口径汇总可用观测' }
}
