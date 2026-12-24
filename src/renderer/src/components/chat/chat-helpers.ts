import type {
  BotPreFlightIssue,
  KrMetricKind,
  KrMetricSpec,
  KrPlatformAggregate,
  KrPlatformField
} from '@shared/contracts'

export interface ChatInlineSegment {
  kind: 'text' | 'bold' | 'code'
  text: string
}

export interface ChatTextBlock {
  kind: 'line' | 'bullet'
  segments: ChatInlineSegment[]
}

export interface ChatTableBlock {
  kind: 'table'
  headers: ChatInlineSegment[][]
  rows: ChatInlineSegment[][][]
}

export type ChatRichBlock = ChatTextBlock | ChatTableBlock

function isTableRowLine(line: string): boolean {
  if (!line.includes('|')) return false
  const pipeCount = (line.match(/\|/g) ?? []).length
  return pipeCount >= 2 || (line.startsWith('|') && line.endsWith('|'))
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim()
  const unwrapped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  return unwrapped.split('|').map((cell) => cell.trim())
}

function isTableSeparatorLine(line: string): boolean {
  if (!isTableRowLine(line)) return false
  const cells = splitTableCells(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))
}

/**
 * 旧回执里的「等待 CEO 确认」记录的是创建计划当时的状态，改写后避免被读成实时状态。
 * 只在【管理动作回执】段落内生效，历史正文与新渲染器共用同一份措辞口径。
 */
export function applyLegacyReceiptWording(text: string): string {
  const lines = text.split(/(\r?\n)/)
  let inManagementReceipts = false
  for (let index = 0; index < lines.length; index += 2) {
    if (lines[index].trim() === '【管理动作回执】') {
      inManagementReceipts = true
      continue
    }
    if (inManagementReceipts && /^【.+】$/.test(lines[index].trim())) inManagementReceipts = false
    if (inManagementReceipts) {
      lines[index] = lines[index].replace(
        /(已生成计划预览 [^\s（）]+（消息 [^（）]+），)等待 CEO 确认(?=）|$)/g,
        '$1创建时等待 CEO 确认，当前状态请查看计划卡片'
      )
    }
  }
  return lines.join('')
}

export function parseBotRichBlocks(text: string): ChatRichBlock[] {
  const blocks: ChatRichBlock[] = []
  // 旧回执记录的是创建计划时的状态，避免将历史状态理解为实时状态。
  const lines = applyLegacyReceiptWording(text).split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    const line = lines[i].trim()
    if (!line) {
      i += 1
      continue
    }

    if (
      isTableRowLine(line) &&
      i + 1 < lines.length &&
      isTableRowLine(lines[i + 1].trim())
    ) {
      const tableLines: string[] = [line]
      let j = i + 1
      while (j < lines.length && isTableRowLine(lines[j].trim())) {
        tableLines.push(lines[j].trim())
        j += 1
      }

      const rawHeaders = splitTableCells(tableLines[0])
      const hasSeparator = tableLines.length >= 2 && isTableSeparatorLine(tableLines[1])
      const bodyStart = hasSeparator ? 2 : 1
      const colCount = rawHeaders.length
      const headers = rawHeaders.map((cell) => parseInlineSegments(cell))
      const rows = tableLines.slice(bodyStart).map((rowLine) => {
        const rawCells = splitTableCells(rowLine)
        const normalized: ChatInlineSegment[][] = []
        for (let c = 0; c < colCount; c += 1) {
          normalized.push(parseInlineSegments(rawCells[c] ?? ''))
        }
        return normalized
      })

      blocks.push({ kind: 'table', headers, rows })
      i = j
      continue
    }

    const bulletMatch = /^[-•]\s+(.*)$/.exec(line)
    if (bulletMatch) {
      blocks.push({ kind: 'bullet', segments: parseInlineSegments(bulletMatch[1]) })
    } else {
      blocks.push({ kind: 'line', segments: parseInlineSegments(line) })
    }
    i += 1
  }

  return blocks
}

const INLINE_PATTERN = /\*\*([^*]+)\*\*|`([^`]+)`/g

export function parseInlineSegments(line: string): ChatInlineSegment[] {
  const segments: ChatInlineSegment[] = []
  let cursor = 0
  for (const match of line.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0
    if (index > cursor) segments.push({ kind: 'text', text: line.slice(cursor, index) })
    if (match[1] !== undefined) segments.push({ kind: 'bold', text: match[1] })
    else if (match[2] !== undefined) segments.push({ kind: 'code', text: match[2] })
    cursor = index + match[0].length
  }
  if (cursor < line.length) segments.push({ kind: 'text', text: line.slice(cursor) })
  return segments
}

export function parseBotText(text: string): ChatTextBlock[] {
  const blocks: ChatTextBlock[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const bulletMatch = /^[-•]\s+(.*)$/.exec(line)
    if (bulletMatch) {
      blocks.push({ kind: 'bullet', segments: parseInlineSegments(bulletMatch[1]) })
    } else {
      blocks.push({ kind: 'line', segments: parseInlineSegments(line) })
    }
  }
  return blocks
}

export function sortPreFlightIssues(issues: BotPreFlightIssue[]): BotPreFlightIssue[] {
  return [...issues].sort((a, b) => Number(b.blocking) - Number(a.blocking))
}

export function getPlanConfirmBlockReason(input: {
  acted: boolean
  acting: boolean
  tokenMatches: boolean
}): string | null {
  if (input.acting) return '正在处理，请稍候…'
  if (input.acted) return '该计划已确认，执行进展见后续消息'
  if (!input.tokenMatches) return '该计划已处理或已过期'
  return null
}

export interface ChatExamplePrompt {
  text: string
  hint: string
}

export function buildExamplePrompts(input: {
  accountName: string | null
  skuName: string | null
}): ChatExamplePrompt[] {
  const skuLabel = input.skuName ?? '主推 SKU'
  const accountLabel = input.accountName ?? '主力账号'
  return [
    { text: `把「${skuLabel}」做成 30 天小爆款，先出计划和预算`, hint: '下达目标' },
    { text: `${accountLabel} 现在进展如何？`, hint: '询问状态' },
    { text: '本周有哪些风险需要我决策？', hint: '查看风险' }
  ]
}

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`
}

// ---- OKR 指标口径的中文标签（计划卡片的 OKR 草案与 OKR 面板共用）----

export const METRIC_KIND_LABEL: Record<KrMetricKind, string> = {
  platform_metric: '平台指标',
  cost_per_output: '单条产出成本',
  publish_count: '发布条数',
  task_completion_rate: '任务完成率',
  guardrail_blocks: '护栏拦截'
}

export const METRIC_FIELD_LABEL: Record<KrPlatformField, string> = {
  followers: '粉丝数',
  views: '播放量',
  completion_rate: '完播率',
  clicks: '点击',
  organic_gmv_usd: '自然流 GMV',
  paid_gmv_usd: '付费 GMV',
  ad_spend_usd: '广告花费'
}

export const METRIC_AGGREGATE_LABEL: Record<KrPlatformAggregate, string> = {
  latest: '最新值求和',
  avg: '最新值平均',
  daily_avg: '日均',
  roas: 'ROAS'
}

/** 一条 KR 的简短口径标签，例如「完播率 · 最新值平均」「单条产出成本」。 */
export function metricScopeLabel(spec: KrMetricSpec): string {
  if (spec.kind === 'platform_metric') {
    // ROAS 由付费 GMV 与广告花费两个流量算出，单独展示比「付费 GMV · ROAS」更清楚
    if (spec.aggregate === 'roas') return '付费 ROAS'
    const field = spec.field ? METRIC_FIELD_LABEL[spec.field] : null
    const aggregate = spec.aggregate ? METRIC_AGGREGATE_LABEL[spec.aggregate] : null
    if (field && aggregate) return `${field} · ${aggregate}`
    if (field) return field
    if (aggregate) return aggregate
    return METRIC_KIND_LABEL[spec.kind]
  }
  return METRIC_KIND_LABEL[spec.kind]
}
