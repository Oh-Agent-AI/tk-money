import type { KrEvaluation, KrEvaluationKind, Objective, Retrospective } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { diffDays, toDayStr } from './dates'
import { scoreKeyResults } from './scoring'
import type { OkrDueCheckResult, OkrPostMessage } from './types'
import { buildWeeklyReport } from './weekly'

// ==================== 周报与周期结束的自动检查（幂等） ====================

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const WEEKLY_FIRST_DUE_DAYS = 7

export interface DueCheckDeps {
  store: AdeStore
  now: () => Date
  postMessage: OkrPostMessage
  evaluateObjective: (objective: Objective, kind: KrEvaluationKind) => KrEvaluation[]
  closeCycle: (objectiveId: string) => Retrospective
}

/** 取每条 KR 最近一次的指定类型评分 */
function latestPerKr(evaluations: KrEvaluation[]): Map<string, KrEvaluation> {
  const byKr = new Map<string, KrEvaluation>()
  for (const evaluation of evaluations) {
    const current = byKr.get(evaluation.keyResultId)
    if (!current || evaluation.evaluatedAt >= current.evaluatedAt) {
      byKr.set(evaluation.keyResultId, evaluation)
    }
  }
  return byKr
}

/**
 * 单个项目的到点检查：
 * - 周期结束：周期进行中且今天已超过 cycle_end → 走 closeCycle（期末评分 + 复盘卡片）。
 * - 周报：今天不超过 cycle_end，且（开满 7 天还没有周评分）或（上次周评分距今满 7 天）→
 *   做一次 weekly 评分并发周报。
 * 同一个到期点重复调用不会重复发消息：评分落库后，"距上次评分"立即被重置。
 */
export function runDueChecksForProject(deps: DueCheckDeps, projectId: string): OkrDueCheckResult {
  const { store, now, postMessage, evaluateObjective, closeCycle } = deps
  const objective = store.getActiveObjective(projectId)
  if (!objective) {
    return { kind: 'none', message: null }
  }
  const today = toDayStr(now())
  if (today > objective.cycleEnd) {
    closeCycle(objective.id)
    return { kind: 'closed', message: null }
  }

  const previousWeekly = store.listKrEvaluations(objective.id, 'weekly')
  const lastWeekly = previousWeekly[previousWeekly.length - 1] ?? null
  const daysSinceStart = diffDays(objective.cycleStart, today)
  const dueFirst =
    daysSinceStart >= WEEKLY_FIRST_DUE_DAYS && previousWeekly.length === 0
  const dueNext =
    lastWeekly != null &&
    now().getTime() - Date.parse(lastWeekly.evaluatedAt) >= WEEK_MS
  if (!dueFirst && !dueNext) {
    return { kind: 'none', message: null }
  }

  const evaluations = evaluateObjective(objective, 'weekly')
  const keyResults = store.listKeyResults(objective.id)
  const scores = new Map(evaluations.map((e) => [e.keyResultId, e.score]))
  const score = scoreKeyResults(keyResults, scores)
  const text = buildWeeklyReport(store, {
    objective,
    keyResults,
    evaluations,
    previousEvaluations: latestPerKr(previousWeekly),
    score,
    today
  })
  const message = postMessage({ projectId, kind: 'report', text })
  store.recordAudit({
    projectId,
    actor: 'bot',
    action: 'okr.weekly_report',
    eventType: 'okr',
    decision: 'allowed',
    reason: `周期第 ${daysSinceStart + 1} 天周报已生成（${score.verdict}）`,
    metadataJson: JSON.stringify({ objectiveId: objective.id, score: score.score })
  })
  return { kind: 'weekly', message }
}

/** 遍历所有项目逐个检查；单个项目出错只记录，不影响其他项目 */
export function runDueChecksForAllProjects(deps: DueCheckDeps): OkrDueCheckResult[] {
  const results: OkrDueCheckResult[] = []
  for (const project of deps.store.listProjects()) {
    try {
      results.push(runDueChecksForProject(deps, project.id))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[okr] 项目 ${project.id} 周期检查失败: ${msg}`)
      results.push({ kind: 'none', message: null })
    }
  }
  return results
}
