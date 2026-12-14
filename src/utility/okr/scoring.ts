import type { KeyResult, ObjectiveScore, ObjectiveVerdict } from '../../shared/contracts'

// ==================== OKR 评分（纯函数，分数只能由这里算出） ====================

export interface KrScoreResult {
  /** 0–1；无数据时为 null */
  score: number | null
  /** 退化情况的说明，写进评分证据的 note */
  note: string
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 达成率 =（实际值 − 基线）÷（目标值 − 基线），截断到 0–1；direction 'lower' 时分子分母同时反向。
 * 退化情况：
 * - 实际值为 null → 分数 null（无数据）。
 * - 目标等于基线（分母为 0）→ 按是否达标计 1 / 0。
 * - 基线比目标还"好"（方向不一致，分母为负）→ 同样按是否达标计 1 / 0。
 */
export function scoreKeyResult(kr: Pick<KeyResult, 'direction' | 'baseline' | 'target'> & Partial<Pick<KeyResult, 'metric'>>, actual: number | null): KrScoreResult {
  if (actual == null || Number.isNaN(actual)) {
    return { score: null, note: '窗口内没有可用数据，无法计算达成率' }
  }

  if (kr.metric?.baselineUnknown) return { score: null, note: '基线未知，须先录入或确认基线' }

  const higher = kr.direction !== 'lower'
  // 分子：距基线走了多远；分母：基线到目标的全部路程
  const numerator = higher ? actual - kr.baseline : kr.baseline - actual
  const denominator = higher ? kr.target - kr.baseline : kr.baseline - kr.target

  if (denominator <= 0) {
    // 目标等于基线，或基线已优于目标：路程无意义，只判是否踩到目标线
    const met = higher ? actual >= kr.target : actual <= kr.target
    const reason =
      denominator === 0
        ? '目标值等于基线，达成率公式退化，按是否达到目标计 1 / 0'
        : '基线已优于目标（方向不一致），达成率公式退化，按是否达到目标计 1 / 0'
    return {
      score: met ? 1 : 0,
      note: `${reason}（实际 ${round(actual)}，目标 ${round(kr.target)}）`
    }
  }

  const ratio = numerator / denominator
  const score = Math.max(0, Math.min(1, ratio))
  const note =
    numerator < 0
      ? `实际值未超过基线，按 0 计（实际 ${round(actual)}，基线 ${round(kr.baseline)}）`
      : `达成率 = ${round(actual)} 相对基线 ${round(kr.baseline)} 与目标 ${round(kr.target)}`
  return { score: round(score), note }
}

export const SCORE_ACHIEVED_THRESHOLD = 0.7
export const SCORE_PARTIAL_THRESHOLD = 0.4

export function verdictForScore(score: number): ObjectiveVerdict {
  if (score >= SCORE_ACHIEVED_THRESHOLD) return 'achieved'
  if (score >= SCORE_PARTIAL_THRESHOLD) return 'partial'
  return 'missed'
}

export interface ObjectiveScoreInput {
  /** 每条 KR 的得分；null 表示该 KR 无数据 */
  scores: Array<{ weight: number; score: number | null }>
}

/**
 * O 得分 = 有数据的 KR 按权重平均；一条数据都没有时 score 为 null、verdict 为 no_data。
 * 权重合计 <= 0 时按等权处理。
 */
export function scoreObjective(input: ObjectiveScoreInput): ObjectiveScore {
  const evaluated = input.scores.filter((s) => s.score != null) as Array<{
    weight: number
    score: number
  }>
  const missingDataCount = input.scores.length - evaluated.length

  if (evaluated.length === 0) {
    return { score: null, verdict: 'no_data', evaluatedCount: 0, missingDataCount }
  }

  const totalWeight = evaluated.reduce((sum, s) => sum + s.weight, 0)
  let weighted: number
  if (totalWeight <= 0) {
    weighted = evaluated.reduce((sum, s) => sum + s.score, 0) / evaluated.length
  } else {
    weighted = evaluated.reduce((sum, s) => sum + s.score * s.weight, 0) / totalWeight
  }

  return {
    score: round(weighted),
    verdict: verdictForScore(weighted),
    evaluatedCount: evaluated.length,
    missingDataCount
  }
}

/** 供周报 / 复盘把一批 KR 评分聚合成 ObjectiveScore */
export function scoreKeyResults(
  keyResults: Array<Pick<KeyResult, 'id' | 'weight'>>,
  scoresByKeyResultId: Map<string, number | null>
): ObjectiveScore {
  return scoreObjective({
    scores: keyResults.map((kr) => ({
      weight: kr.weight,
      score: scoresByKeyResultId.get(kr.id) ?? null
    }))
  })
}
