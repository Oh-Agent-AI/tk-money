import { describe, expect, it } from 'vitest'
import type {
  BotMessage,
  KrEvaluation,
  ObjectiveScore,
  OkrOverview,
  Retrospective
} from '@shared/contracts'
import {
  cycleDayInfo,
  findRetroChatMessage,
  formatDateTime,
  formatKrActual,
  formatMetricValue,
  formatScore,
  isoDateToStartIso,
  krDirectionLabel,
  latestEvaluationMap,
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  parseOptionalNumber,
  percentInputToRatio,
  retroActionOf,
  retroStatusBadge,
  scoreBarClass,
  todayIsoDate,
  verdictBadge
} from './okr-helpers'

describe('formatMetricValue', () => {
  it('adds thousands separators and keeps at most two decimals', () => {
    expect(formatMetricValue(1250)).toBe('1,250')
    expect(formatMetricValue(1234.5)).toBe('1,234.5')
    expect(formatMetricValue(0.25)).toBe('0.25')
    expect(formatMetricValue(0)).toBe('0')
  })
})

describe('formatKrActual', () => {
  it('shows a fixed label when there is no data', () => {
    expect(formatKrActual(null, 'USD')).toBe('暂无数据')
  })

  it('appends the unit', () => {
    expect(formatKrActual(1250, 'USD')).toBe('1,250 USD')
    expect(formatKrActual(3, '条')).toBe('3 条')
    expect(formatKrActual(0.32, '%')).toBe('0.32%')
    expect(formatKrActual(5, '')).toBe('5')
  })
})

describe('formatScore', () => {
  it('formats a 0-1 score as a percentage', () => {
    expect(formatScore(0)).toBe('0%')
    expect(formatScore(0.725)).toBe('73%')
    expect(formatScore(1)).toBe('100%')
  })

  it('uses a fallback label when there is no score', () => {
    expect(formatScore(null)).toBe('无数据')
    expect(formatScore(null, '尚未评分')).toBe('尚未评分')
  })
})

describe('scoreBarClass', () => {
  it('follows the same thresholds as the verdict badge', () => {
    expect(scoreBarClass(null)).toBe('bg-slate-700')
    expect(scoreBarClass(0.7)).toBe('bg-emerald-500')
    expect(scoreBarClass(0.45)).toBe('bg-amber-500')
    expect(scoreBarClass(0.1)).toBe('bg-rose-500')
  })
})

describe('verdictBadge', () => {
  it('maps every verdict to a label', () => {
    expect(verdictBadge('achieved').label).toBe('达成')
    expect(verdictBadge('partial').label).toBe('部分达成')
    expect(verdictBadge('missed').label).toBe('未达成')
    expect(verdictBadge('no_data').label).toBe('数据不足')
  })

  it('shows not-scored for missing verdicts', () => {
    expect(verdictBadge(null).label).toBe('尚未评分')
    expect(verdictBadge(undefined).label).toBe('尚未评分')
  })
})

describe('objectiveScoreBadge', () => {
  it('merges the percentage into the verdict label', () => {
    const score: ObjectiveScore = { score: 0.72, verdict: 'partial', evaluatedCount: 3, missingDataCount: 1 }
    expect(objectiveScoreBadge(score)?.label).toBe('72% · 部分达成')
  })

  it('keeps only the verdict when the score is null', () => {
    const score: ObjectiveScore = { score: null, verdict: 'no_data', evaluatedCount: 0, missingDataCount: 4 }
    expect(objectiveScoreBadge(score)?.label).toBe('数据不足')
  })

  it('returns null when there is no score at all', () => {
    expect(objectiveScoreBadge(null)).toBeNull()
  })
})

describe('retroStatusBadge', () => {
  it('maps review statuses', () => {
    expect(retroStatusBadge('pending').label).toBe('待审阅')
    expect(retroStatusBadge('approved').label).toBe('已确认')
    expect(retroStatusBadge('rejected').label).toBe('已退回')
  })
})

describe('krDirectionLabel', () => {
  it('explains both directions', () => {
    expect(krDirectionLabel('higher')).toBe('越高越好')
    expect(krDirectionLabel('lower')).toBe('越低越好')
  })
})

describe('cycleDayInfo', () => {
  it('counts the current day inside an inclusive cycle', () => {
    const info = cycleDayInfo('2026-12-01', '2026-12-30', new Date(2026, 11, 15))
    expect(info).toEqual({ day: 15, totalDays: 30 })
  })

  it('clamps to the cycle boundaries before the start and after the end', () => {
    expect(cycleDayInfo('2026-12-01', '2026-12-30', new Date(2026, 10, 20))).toEqual({
      day: 1,
      totalDays: 30
    })
    expect(cycleDayInfo('2026-12-01', '2026-12-30', new Date(2027, 0, 5))).toEqual({
      day: 30,
      totalDays: 30
    })
  })

  it('returns null for broken dates', () => {
    expect(cycleDayInfo('bad', '2026-12-30')).toBeNull()
    expect(cycleDayInfo('2026-12-30', '2026-12-01')).toBeNull()
  })
})

describe('isoDateToStartIso', () => {
  it('stores the chosen calendar day as its UTC start, so scoring sees it on that day', () => {
    expect(isoDateToStartIso('2026-12-15')).toBe('2026-12-15T00:00:00.000Z')
    // 评分用 substr(captured_at, 1, 10) 取日历日；东八区本地零点是前一天 16:00Z，不能那样存
    expect(isoDateToStartIso('2026-12-15')?.slice(0, 10)).toBe('2026-12-15')
  })

  it('rejects non-date input', () => {
    expect(isoDateToStartIso('')).toBeNull()
    expect(isoDateToStartIso('not-a-date')).toBeNull()
  })
})

describe('todayIsoDate', () => {
  it('formats the local date as YYYY-MM-DD', () => {
    expect(todayIsoDate(new Date(2026, 11, 12))).toBe('2026-12-12')
  })
})

describe('parseOptionalNumber', () => {
  it('treats blank input as not recorded', () => {
    expect(parseOptionalNumber('')).toBeNull()
    expect(parseOptionalNumber('  ')).toBeNull()
  })

  it('parses numbers and flags invalid input', () => {
    expect(parseOptionalNumber('1250')).toBe(1250)
    expect(parseOptionalNumber(' 12.5 ')).toBe(12.5)
    expect(parseOptionalNumber('abc')).toBe('invalid')
  })
})

describe('percentInputToRatio', () => {
  it('converts a percentage input into a 0-1 ratio', () => {
    expect(percentInputToRatio('25')).toBeCloseTo(0.25)
    expect(percentInputToRatio('25%')).toBeCloseTo(0.25)
    expect(percentInputToRatio('0.5')).toBeCloseTo(0.005)
  })

  it('treats blank input as not recorded and flags invalid input', () => {
    expect(percentInputToRatio('')).toBeNull()
    expect(percentInputToRatio('abc')).toBe('invalid')
  })
})

describe('formatDateTime', () => {
  it('round-trips a local timestamp into MM-DD HH:mm', () => {
    const iso = new Date(2026, 11, 12, 9, 5).toISOString()
    expect(formatDateTime(iso)).toBe('12-12 09:05')
  })

  it('returns an empty string for broken input', () => {
    expect(formatDateTime('not-a-date')).toBe('')
  })
})

describe('latestEvaluationMap', () => {
  it('keeps the newest evaluation per key result', () => {
    const evals: KrEvaluation[] = [
      evaluation('kr1', 'e1', '2026-12-01T00:00:00.000Z'),
      evaluation('kr2', 'e2', '2026-12-02T00:00:00.000Z'),
      evaluation('kr1', 'e3', '2026-12-08T00:00:00.000Z')
    ]
    const map = latestEvaluationMap(evals)
    expect(map.get('kr1')?.id).toBe('e3')
    expect(map.get('kr2')?.id).toBe('e2')
  })
})

describe('objectiveScoreFromOverview', () => {
  const retroScore: ObjectiveScore = { score: 0.6, verdict: 'partial', evaluatedCount: 2, missingDataCount: 1 }

  it('prefers the current objective score computed by the backend', () => {
    const current: ObjectiveScore = { score: 0.9, verdict: 'achieved', evaluatedCount: 3, missingDataCount: 0 }
    const overview: OkrOverview = {
      objective: objective('o1'),
      keyResults: [],
      latestEvaluations: [],
      score: current,
      retrospectives: [retro('r2', 'o1', retroScore)],
      memory: []
    }
    expect(objectiveScoreFromOverview(overview)).toBe(current)
  })

  it('falls back to the latest retrospective of the objective when there is no current score', () => {
    const overview: OkrOverview = {
      objective: objective('o1'),
      keyResults: [],
      latestEvaluations: [],
      score: null,
      retrospectives: [retro('r2', 'o1', retroScore), retro('r1', 'o1', retroScore), retro('r0', 'o0', retroScore)],
      memory: []
    }
    expect(objectiveScoreFromOverview(overview)).toBe(retroScore)
  })

  it('returns null without an objective or overview', () => {
    expect(objectiveScoreFromOverview(null)).toBeNull()
    expect(objectiveScoreFromOverview(overviewWithNoObjective())).toBeNull()
  })
})

describe('findRetroChatMessage', () => {
  it('finds the un-acted retro card that still has actions', () => {
    const messages = [
      botMessage('m1', 'plan', 'r1'),
      botMessage('m2', 'retro', 'r2'),
      botMessage('m3', 'retro', 'r2', { actedAt: '2026-12-12T01:00:00.000Z' }),
      botMessage('m4', 'retro', 'r3', { actions: [] })
    ]
    expect(findRetroChatMessage(messages, 'r2')?.id).toBe('m2')
    expect(findRetroChatMessage(messages, 'r3')).toBeNull()
  })

  it('excludes messages already acted within this session', () => {
    const messages = [botMessage('m2', 'retro', 'r2')]
    expect(findRetroChatMessage(messages, 'r2', ['m2'])).toBeNull()
  })
})

describe('retroActionOf', () => {
  it('returns the approve / reject action of the retro card', () => {
    const message = {
      ...botMessage('m1', 'retro', 'r1'),
      actions: [
        { id: 'a1', label: '确认复盘', recommended: true, type: 'approve_retro' as const, taskId: null, approvalId: null },
        { id: 'a2', label: '需要修改', recommended: false, type: 'reject_retro' as const, taskId: null, approvalId: null }
      ]
    }
    expect(retroActionOf(message, 'approve_retro')?.id).toBe('a1')
    expect(retroActionOf(message, 'reject_retro')?.id).toBe('a2')
  })
})

// ---- 夹具 ----

function evaluation(keyResultId: string, id: string, evaluatedAt: string): KrEvaluation {
  return {
    id,
    keyResultId,
    objectiveId: 'o1',
    projectId: 'p1',
    kind: 'weekly',
    actual: 10,
    score: 0.5,
    evidence: { recomputable: true, inputs: {}, note: '' },
    evaluatedAt
  }
}

function objective(id: string) {
  return {
    id,
    projectId: 'p1',
    title: '30 天把童鞋做成小爆款',
    cycleStart: '2026-12-01',
    cycleEnd: '2026-12-30',
    status: 'active' as const,
    source: 'bot_draft' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    closedAt: null
  }
}

function overviewWithNoObjective(): OkrOverview {
  return { objective: null, keyResults: [], latestEvaluations: [], retrospectives: [], memory: [], score: null }
}

function retro(id: string, objectiveId: string, score: ObjectiveScore): Retrospective {
  return {
    id,
    objectiveId,
    projectId: 'p1',
    report: {
      score,
      keyResults: [],
      attribution: { heading: '结果归因', lines: [] },
      workflow: { heading: '工作流设计', lines: [] },
      goalSetting: { heading: '目标设定', lines: [] },
      lessons: [],
      skillRevisionProposals: [],
      nextCycleDraft: null
    },
    reviewStatus: 'pending',
    createdAt: '2026-12-12T00:00:00.000Z',
    reviewedAt: null,
    reviewNote: null
  }
}

function botMessage(
  id: string,
  kind: BotMessage['kind'],
  retrospectiveId: string | null,
  overrides: Partial<BotMessage> = {}
): BotMessage {
  return {
    id,
    projectId: 'p1',
    role: 'bot',
    kind,
    text: id,
    plan: null,
    preFlight: [],
    actions: [
      { id: 'a1', label: '确认复盘', recommended: true, type: 'approve_retro', taskId: null, approvalId: null }
    ],
    taskId: null,
    runId: null,
    createdAt: '2026-12-12T00:00:00.000Z',
    actedAt: null,
    retrospectiveId,
    generatedBy: null,
    ...overrides
  }
}
