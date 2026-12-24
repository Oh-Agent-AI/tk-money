/**
 * 经营指标 CSV / 结构化写入契约。空单元格表示未采集，解析后保持 null，不写成 0。
 * 调用方不能自报 source；来源由宿主按入口写入。
 */

export const METRIC_CSV_COLUMNS = [
  'accountTrackId',
  'accountName',
  'observedDate',
  'timezone',
  'valueType',
  'followers',
  'views',
  'completionRate',
  'completedViews',
  'completionViews',
  'clicks',
  'organicGmvUsd',
  'paidGmvUsd',
  'adSpendUsd',
  'skuId',
  'platformVideoId',
  'evidenceRef',
  'periodStart',
  'periodEnd'
] as const

export type MetricCsvColumn = (typeof METRIC_CSV_COLUMNS)[number]

export interface MetricCsvImportRequest {
  projectId: string
  csvText: string
  fileName?: string
  timezone?: string
}

export interface MetricCsvImportFailure {
  row: number
  message: string
}

export interface MetricCsvImportResult {
  imported: number
  failed: MetricCsvImportFailure[]
  snapshotIds: string[]
}

export const METRIC_CSV_TEMPLATE = [
  METRIC_CSV_COLUMNS.join(','),
  ',主账号,2026-12-23,Asia/Shanghai,point_in_time,,1200,,,,,,,,,,,',
  ''
].join('\n')
