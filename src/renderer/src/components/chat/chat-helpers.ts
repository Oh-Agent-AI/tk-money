import type {
  BotMessage,
  BotPreFlightIssue,
  KrMetricKind,
  KrMetricSpec,
  KrPlatformAggregate,
  KrPlatformField
} from '@shared/contracts'
import { BOT_FALLBACK_NOTICE_PREFIX } from '@shared/bot-profile'

export interface ChatInlineSegment {
  kind: 'text' | 'bold' | 'code'
  text: string
}

export interface ChatTextBlock {
  kind: 'line' | 'bullet'
  segments: ChatInlineSegment[]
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

// ---- 外部 Agent 失败回退的说明消息 ----
//
// 以 BOT_FALLBACK_NOTICE_PREFIX 开头的消息是「外部 Agent 没响应、这一条已按内置规则
// 处理」的说明（见 spec §6.6）：渲染成一行的灰色小字，不要头像、不要大气泡。

export function isFallbackNoticeText(text: string): boolean {
  return text.trimStart().startsWith(BOT_FALLBACK_NOTICE_PREFIX)
}

export function isFallbackNoticeMessage(message: BotMessage): boolean {
  return message.role === 'bot' && message.kind === 'text' && isFallbackNoticeText(message.text)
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
