import {
  METRIC_CSV_COLUMNS,
  type MetricCsvColumn,
  type MetricCsvImportFailure
} from '../../shared/metric-csv'
import type { MetricValueType, RecordMetricInput } from '../../shared/contracts'
import type { AdeStore } from '../db/store'

export interface ParsedMetricCsvRow {
  row: number
  input: RecordMetricInput
}

export interface MetricCsvParseResult {
  rows: ParsedMetricCsvRow[]
  failed: MetricCsvImportFailure[]
}

const INTEGER_FIELDS = ['followers', 'views', 'completedViews', 'completionViews', 'clicks'] as const
const NUMBER_FIELDS = ['completionRate', 'organicGmvUsd', 'paidGmvUsd', 'adSpendUsd'] as const
const METRIC_FIELDS = [...INTEGER_FIELDS, ...NUMBER_FIELDS] as const

export function parseCsvTable(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        cell += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === ',') {
      row.push(cell)
      cell = ''
      continue
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1
      row.push(cell)
      cell = ''
      if (row.some((value) => value.trim() !== '')) rows.push(row)
      row = []
      continue
    }
    cell += char
  }
  if (quoted) throw new Error('CSV 引号没有闭合')
  row.push(cell)
  if (row.some((value) => value.trim() !== '')) rows.push(row)
  return rows
}

function headerIndex(header: string[]): Map<string, number> {
  const index = new Map<string, number>()
  header.forEach((raw, column) => {
    const name = raw.trim()
    if (!name) return
    if (index.has(name)) throw new Error('CSV 表头重复: ' + name)
    index.set(name, column)
  })
  if (!index.has('observedDate')) throw new Error('CSV 必须包含 observedDate 列')
  if (!index.has('accountTrackId') && !index.has('accountName')) {
    throw new Error('CSV 必须包含 accountTrackId 或 accountName 列')
  }
  const known = new Set<string>(METRIC_CSV_COLUMNS)
  for (const name of index.keys()) {
    if (name === 'source') throw new Error('CSV 不能自报 source，导入来源由宿主记为 csv')
    if (!known.has(name)) throw new Error('CSV 含有未知列: ' + name)
  }
  return index
}

function cell(row: string[], index: Map<string, number>, name: MetricCsvColumn): string {
  const column = index.get(name)
  if (column === undefined) return ''
  return (row[column] ?? '').trim()
}

function parseOptionalNumber(raw: string, field: string, integer: boolean): number | null {
  if (raw === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error(field + ' 不是数字')
  if (integer && !Number.isSafeInteger(value)) throw new Error(field + ' 必须是整数')
  return value
}

function optionalText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error('字段必须是字符串或数字')
  }
  return String(value).trim()
}

function resolveAccountId(store: AdeStore, projectId: string, accountTrackId: string, accountName: string): string {
  if (accountTrackId) {
    const account = store.getAccountTrack(accountTrackId)
    if (!account || account.projectId !== projectId) throw new Error('账号不属于当前项目')
    if (accountName && account.name !== accountName) throw new Error('accountTrackId 与 accountName 不一致')
    return account.id
  }
  if (!accountName) throw new Error('需要 accountTrackId 或 accountName')
  const matches = store.listAccountTracks(projectId).filter((account) => account.name === accountName)
  if (matches.length === 0) throw new Error('找不到账号: ' + accountName)
  if (matches.length > 1) throw new Error('账号名称不唯一: ' + accountName)
  return matches[0].id
}

function parseValueType(raw: string): MetricValueType {
  if (raw === '') return 'point_in_time'
  if (raw === 'point_in_time' || raw === 'cumulative' || raw === 'period_total') return raw
  throw new Error('valueType 必须是 point_in_time / cumulative / period_total')
}

function rejectSelfReportedSource(record: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(record, 'source')) {
    throw new Error('调用方不能自报 source，来源由宿主按入口写入')
  }
}

function readMetricNumber(
  record: Record<string, unknown>,
  field: (typeof METRIC_FIELDS)[number],
  integer: boolean
): number | null {
  if (!Object.prototype.hasOwnProperty.call(record, field) || record[field] === undefined || record[field] === null) {
    return null
  }
  if (typeof record[field] === 'string' && record[field].trim() === '') return null
  if (typeof record[field] !== 'number' && typeof record[field] !== 'string') {
    throw new Error(field + ' 不是数字')
  }
  return parseOptionalNumber(String(record[field]).trim(), field, integer)
}

export function parseStructuredMetricRow(
  store: AdeStore,
  projectId: string,
  raw: unknown,
  defaults: { timezone?: string; evidenceRef?: string } = {}
): RecordMetricInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('指标行必须是对象')
  }
  const record = raw as Record<string, unknown>
  rejectSelfReportedSource(record)
  const accountTrackId = resolveAccountId(
    store,
    projectId,
    optionalText(record.accountTrackId),
    optionalText(record.accountName)
  )
  const observedDate = optionalText(record.observedDate)
  if (!observedDate) throw new Error('observedDate 不能为空')
  const valueType = parseValueType(optionalText(record.valueType))
  const timezone = optionalText(record.timezone) || defaults.timezone?.trim() || 'UTC'
  const input: RecordMetricInput = {
    projectId,
    accountTrackId,
    skuId: optionalText(record.skuId) || null,
    platformVideoId: optionalText(record.platformVideoId) || null,
    observedDate,
    timezone,
    valueType,
    evidenceRef: optionalText(record.evidenceRef) || defaults.evidenceRef || undefined
  }
  for (const field of INTEGER_FIELDS) {
    input[field] = readMetricNumber(record, field, true)
  }
  for (const field of NUMBER_FIELDS) {
    input[field] = readMetricNumber(record, field, false)
  }
  const periodStart = optionalText(record.periodStart)
  const periodEnd = optionalText(record.periodEnd)
  if (periodStart) input.periodStart = periodStart
  if (periodEnd) input.periodEnd = periodEnd
  const filled = METRIC_FIELDS.some((field) => input[field] != null)
  if (!filled) throw new Error('至少填写一项指标，空字段保持未知')
  return input
}

export function parseMetricCsv(
  store: AdeStore,
  projectId: string,
  csvText: string,
  defaults: { timezone?: string; fileName?: string } = {}
): MetricCsvParseResult {
  if (!store.getProject(projectId)) throw new Error('项目不存在: ' + projectId)
  const table = parseCsvTable(csvText)
  if (table.length === 0) throw new Error('CSV 是空的')
  const index = headerIndex(table[0])
  const rows: ParsedMetricCsvRow[] = []
  const failed: MetricCsvImportFailure[] = []
  const defaultTimezone = defaults.timezone?.trim() || 'UTC'
  const fileName = defaults.fileName?.trim() || 'metrics.csv'

  for (let i = 1; i < table.length; i += 1) {
    const line = i + 1
    const raw = table[i]
    try {
      const record: Record<string, unknown> = {}
      for (const column of METRIC_CSV_COLUMNS) {
        record[column] = cell(raw, index, column)
      }
      rows.push({
        row: line,
        input: parseStructuredMetricRow(store, projectId, record, {
          timezone: defaultTimezone,
          evidenceRef: `${fileName}#${line}`
        })
      })
    } catch (error) {
      failed.push({
        row: line,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }
  return { rows, failed }
}
