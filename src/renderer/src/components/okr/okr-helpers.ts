import type {
  BotAction,
  BotMessage,
  KrDirection,
  KrEvaluation,
  ObjectiveScore,
  ObjectiveVerdict,
  OkrOverview,
  RetroReviewStatus
} from '@shared/contracts'

// OKR 面板与侧栏入口共用的纯函数：数值格式化、徽标映射、周期天数计算、
// 以及「复盘审阅要走对话卡片」的消息查找。全部无副作用，方便单测。

export interface OkrBadge {
  label: string
  className: string
}

/** 千分位 + 最多两位小数；不猜单位语义（百分数等由 unit 原样带上）。 */
export function formatMetricValue(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** KR 实际值展示：无数据给固定文案，其余带单位（% 与数字连写，其余隔开）。 */
export function formatKrActual(value: number | null, unit: string): string {
  if (value === null || Number.isNaN(value)) return '暂无数据'
  if (!unit) return formatMetricValue(value)
  return unit === '%' ? `${formatMetricValue(value)}%` : `${formatMetricValue(value)} ${unit}`
}

/** 得分（0–1）显示为百分数；null 表示没有可用数据。 */
export function formatScore(score: number | null, fallback = '无数据'): string {
  if (score === null) return fallback
  return `${Math.round(score * 100)}%`
}

/** 进度条颜色跟随得分档位，阈值（0.7 / 0.4）与 O 的结论徽标一致。 */
export function scoreBarClass(score: number | null): string {
  if (score === null) return 'bg-slate-700'
  if (score >= 0.7) return 'bg-emerald-500'
  if (score >= 0.4) return 'bg-amber-500'
  return 'bg-rose-500'
}

/** O 的结论徽标；verdict 由后端评分给出，前端不做计算，只在无评分时显示「尚未评分」。 */
export function verdictBadge(verdict: ObjectiveVerdict | null | undefined): OkrBadge {
  switch (verdict) {
    case 'achieved':
      return {
        label: '达成',
        className: 'bg-success-surface text-success-fg border-success-fg/30'
      }
    case 'partial':
      return {
        label: '部分达成',
        className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
      }
    case 'missed':
      return {
        label: '未达成',
        className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
      }
    case 'no_data':
      return {
        label: '数据不足',
        className: 'bg-surface text-fg-subtle border-border'
      }
    default:
      return {
        label: '尚未评分',
        className: 'bg-surface text-fg-muted border-border'
      }
  }
}

/** 侧栏与周期头共用的 O 评分徽标：有分值时把百分数并进徽标文案。 */
export function objectiveScoreBadge(score: ObjectiveScore | null): OkrBadge | null {
  if (!score) return null
  const badge = verdictBadge(score.verdict)
  if (score.score === null) return badge
  return { ...badge, label: `${formatScore(score.score)} · ${badge.label}` }
}

export function retroStatusBadge(status: RetroReviewStatus): OkrBadge {
  switch (status) {
    case 'pending':
      return {
        label: '待审阅',
        className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
      }
    case 'approved':
      return {
        label: '已确认',
        className: 'bg-success-surface text-success-fg border-success-fg/30'
      }
    case 'rejected':
      return {
        label: '已退回',
        className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
      }
  }
}

export function krDirectionLabel(direction: KrDirection): string {
  return direction === 'lower' ? '越低越好' : '越高越好'
}

/**
 * 周期头的「第 X / 共 N 天」。cycleStart / cycleEnd 为 ISO 日期（含当天）；
 * 今天的取值可以注入便于测试，超出周期时收敛到边界。
 */
export function cycleDayInfo(
  cycleStart: string,
  cycleEnd: string,
  today = new Date()
): { day: number; totalDays: number } | null {
  const start = parseIsoDateParts(cycleStart)
  const end = parseIsoDateParts(cycleEnd)
  if (!start || !end) return null
  const totalDays = diffDays(start, end) + 1
  if (totalDays <= 0) return null
  const day = Math.min(Math.max(diffDays(start, today) + 1, 1), totalDays)
  return { day, totalDays }
}

/**
 * 把 YYYY-MM-DD 转成 ISO 时间戳（作为采集时间）；格式非法返回 null。
 * 评分按 UTC 日历日判断快照是否落在周期窗口内，所以必须存 UTC 当天零点：
 * 存本地零点的话，东八区任何一天录入的数据都会被算到前一天、落到窗口外。
 */
export function isoDateToStartIso(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim())
  if (!match) return null
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** 今天（本地时区）的 YYYY-MM-DD，用作采集日期默认值。 */
export function todayIsoDate(now = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 可选数值输入：空串视为不录入（null）；不是数字返回 'invalid' 由表单提示。 */
export function parseOptionalNumber(text: string): number | null | 'invalid' {
  const trimmed = text.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : 'invalid'
}

/** 完播率按百分数输入（如 25 或 25%），转成契约要求的 0–1 比例。 */
export function percentInputToRatio(text: string): number | null | 'invalid' {
  const trimmed = text.trim().replace(/%\s*$/, '')
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value / 100 : 'invalid'
}

/** MM-DD HH:mm 本地时间显示；与待你处理列表的格式保持一致。 */
export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

/** KR 的最近一次评分（contract 已按最近返回，这里按时间兜底取最新）。 */
export function latestEvaluationMap(evaluations: KrEvaluation[]): Map<string, KrEvaluation> {
  const byKr = new Map<string, KrEvaluation>()
  for (const evaluation of evaluations) {
    const existing = byKr.get(evaluation.keyResultId)
    if (!existing || evaluation.evaluatedAt > existing.evaluatedAt) {
      byKr.set(evaluation.keyResultId, evaluation)
    }
  }
  return byKr
}

/**
 * 周期头的 O 得分与结论：用后端给出的目标当前得分（按每条 KR 最近一次评分算出），
 * 前端不按 KR 得分另算。后端没给时才退回该目标最近一份复盘里的得分。
 */
export function objectiveScoreFromOverview(overview: OkrOverview | null): ObjectiveScore | null {
  if (!overview) return null
  if (overview.score) return overview.score
  const objectiveId = overview.objective?.id
  if (!objectiveId) return null
  const retro = overview.retrospectives.find((item) => item.objectiveId === objectiveId)
  return retro ? retro.report.score : null
}

/**
 * 找到对应复盘、还没被处理过且带可执行操作的对话消息（确认 / 退回必须走对话卡片）。
 * actedIds 是本会话里已点过按钮的消息（actedAt 可能还没落库）。
 */
export function findRetroChatMessage(
  messages: BotMessage[],
  retrospectiveId: string,
  actedIds: readonly string[] = []
): BotMessage | null {
  const acted = new Set(actedIds)
  return (
    messages.find(
      (message) =>
        message.kind === 'retro' &&
        message.retrospectiveId === retrospectiveId &&
        message.actedAt === null &&
        !acted.has(message.id) &&
        message.actions.length > 0
    ) ?? null
  )
}

/** 从复盘卡片消息里取确认（approve_retro）或退回（reject_retro）操作。 */
export function retroActionOf(
  message: BotMessage,
  type: 'approve_retro' | 'reject_retro'
): BotAction | null {
  return message.actions.find((action) => action.type === type) ?? null
}

// ---- 内部工具 ----

/** 解析 YYYY-MM-DD（允许带时间后缀）为本地日期；非法返回 null。 */
function parseIsoDateParts(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim())
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

const DAY_MS = 24 * 60 * 60 * 1000

function diffDays(from: Date, to: Date): number {
  // round 抹平夏令时带来的 ±1 小时偏移
  return Math.round((to.getTime() - from.getTime()) / DAY_MS)
}
