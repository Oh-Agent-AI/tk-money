import type { KrEvaluation, Objective, ObjectiveScore, KeyResult } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { daysBetweenInclusive, minDay } from './dates'

// ==================== 周报（kind: 'report' 的 Bot 消息，模板化生成，不编造数据） ====================

export interface WeeklyReportInput {
  objective: Objective
  keyResults: KeyResult[]
  /** 本次周评分（每条 KR 一条） */
  evaluations: KrEvaluation[]
  /** 上一次周评分（每条 KR 一条）；没有则为 null */
  previousEvaluations: Map<string, KrEvaluation>
  score: ObjectiveScore
  /** 周报对应的"今天"，便于注入测试 */
  today: string
}

function formatValue(value: number | null, unit: string): string {
  if (value == null) return '无数据'
  if (unit.includes('USD')) return `$${value.toFixed(2)}`
  if (unit.startsWith('比率')) return value.toFixed(2)
  return String(Math.round(value * 100) / 100)
}

function formatScore(score: number | null): string {
  return score == null ? '无数据' : score.toFixed(2)
}

function krLines(input: WeeklyReportInput): string[] {
  const lines: string[] = []
  const previousById = input.previousEvaluations
  for (const kr of input.keyResults) {
    const current = input.evaluations.find((e) => e.keyResultId === kr.id) ?? null
    const actualText = formatValue(current?.actual ?? null, kr.unit)
    const scoreText = formatScore(current?.score ?? null)
    let trend = '（首次周评分）'
    const previous = previousById.get(kr.id)
    if (previous && previous.score != null && current?.score != null) {
      const diff = Math.round((current.score - previous.score) * 100) / 100
      trend =
        diff === 0
          ? '（与上次周评分持平）'
          : `（较上次周评分 ${diff > 0 ? '+' : ''}${diff.toFixed(2)}）`
    } else if (previous) {
      trend = '（较上次周评分变化无法比较：本期或上期无数据）'
    }
    lines.push(
      `- ${kr.title}：实际 ${actualText} / 目标 ${formatValue(kr.target, kr.unit)} ${kr.unit}，得分 ${scoreText}${trend}`
    )
  }
  return lines
}

function riskLines(store: AdeStore, input: WeeklyReportInput): string[] {
  const lines: string[] = []
  const tasks = store.listTasks(input.objective.projectId)
  const needsYou = tasks.filter((t) => t.status === 'needs_you')
  const failed = tasks.filter((t) => t.status === 'failed')
  const waiting = tasks.filter(
    (t) =>
      t.status === 'todo' &&
      t.parentTaskId != null &&
      (() => {
        const parent = t.parentTaskId ? store.getTask(t.parentTaskId) : null
        return parent != null && parent.status !== 'done' && parent.status !== 'review'
      })()
  )

  lines.push(`- 待你处理：${needsYou.length} 项${needsYou.length > 0 ? `（${needsYou.map((t) => `「${t.title}」`).join('、')}）` : ''}`)
  lines.push(`- 失败：${failed.length} 项${failed.length > 0 ? `（${failed.map((t) => `「${t.title}」`).join('、')}）` : ''}`)
  lines.push(
    `- 等待前置：${waiting.length} 项${waiting.length > 0 ? `（${waiting.map((t) => `「${t.title}」`).join('、')}）` : ''}`
  )

  // 本期花费：周期开始到今天的真实成本台账合计，对比项目月预算；
  // 没有台账时如实说没有数据，不能显示成本期花费 $0.00
  const project = store.getProject(input.objective.projectId)
  const spendRow = store.db
    .prepare(
      `SELECT COALESCE(SUM(amount_usd), 0) AS total, COUNT(amount_usd) AS entries,
         COUNT(*) - COUNT(amount_usd) AS pending FROM cost_entries
       WHERE project_id = ? AND category = 'production'
         AND substr(COALESCE(occurred_at, created_at), 1, 10) BETWEEN ? AND ?`
    )
    .get(
      input.objective.projectId,
      input.objective.cycleStart,
      minDay(input.objective.cycleEnd, input.today)
    ) as Record<string, unknown>
  const cycleSpend = Number(spendRow.total ?? 0)
  const hasCostEntries = Number(spendRow.entries ?? 0) > 0
  const monthlyBudget = project?.budgetMonthlyUsd ?? 0
  if (!hasCostEntries) {
    lines.push(`- 本期花费：暂无真实用量数据，未与月预算 $${monthlyBudget.toFixed(2)} 核对`)
  } else {
    const pct = monthlyBudget > 0 ? Math.round((cycleSpend / monthlyBudget) * 1000) / 10 : null
    lines.push(
      `- 本期花费 $${cycleSpend.toFixed(2)}，对比项目月预算 $${monthlyBudget.toFixed(2)}${
        pct != null ? `（已用 ${pct}%）` : ''
      }`
    )
  }
  if (Number(spendRow.pending) > 0) {
    lines.push(`- 另有 ${spendRow.pending} 条生产凭证待核对金额或币种。`)
  }

  return lines
}

/** 落后 KR 的下周调整建议：只按模板描述现状与动作，不编造数字 */
function adviceLines(input: WeeklyReportInput): string[] {
  const lines: string[] = []
  for (const kr of input.keyResults) {
    const current = input.evaluations.find((e) => e.keyResultId === kr.id) ?? null
    if (current == null || current.score == null) {
      lines.push(`- 「${kr.title}」还没有数据：先按数据来源录入快照或接通数据来源，下周才能评估。`)
      continue
    }
    if (current.score >= 0.7) continue
    if (kr.direction === 'lower') {
      lines.push(
        `- 「${kr.title}」当前得分 ${current.score.toFixed(2)}，高于目标线：下周压缩对应环节的投入并优先排查诱因。`
      )
    } else {
      lines.push(
        `- 「${kr.title}」当前得分 ${current.score.toFixed(2)}，落后于目标：下周把执行资源优先分给它，必要时由你在「待你处理」里调整资源或目标。`
      )
    }
  }
  if (lines.length === 0) {
    lines.push('- 各项关键结果暂无明显落后，按既定计划继续推进。')
  }
  return lines
}

export function buildWeeklyReport(store: AdeStore, input: WeeklyReportInput): string {
  const totalDays = daysBetweenInclusive(input.objective.cycleStart, input.objective.cycleEnd)
  const dayNo = daysBetweenInclusive(input.objective.cycleStart, input.today)

  const lines: string[] = [
    `【周报】「${input.objective.title}」周期第 ${dayNo} / ${totalDays} 天`
  ]
  lines.push(`- 整体得分：${formatScore(input.score.score)}（${verdictText(input.score.verdict)}；有数据 ${input.score.evaluatedCount} 条，无数据 ${input.score.missingDataCount} 条）`)
  lines.push(...krLines(input))
  lines.push('- 风险：')
  lines.push(...riskLines(store, input).map((l) => `  ${l}`))
  lines.push('- 下周调整建议：')
  lines.push(...adviceLines(input).map((l) => `  ${l}`))
  return lines.join('\n')
}

function verdictText(verdict: ObjectiveScore['verdict']): string {
  switch (verdict) {
    case 'achieved':
      return '达标'
    case 'partial':
      return '部分达成'
    case 'missed':
      return '未达成'
    case 'no_data':
      return '尚无数据'
    default:
      return verdict
  }
}
