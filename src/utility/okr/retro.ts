import type {
  KeyResult,
  KrEvaluation,
  Objective,
  ObjectiveScore,
  OkrDraft,
  OkrDraftKr,
  RetroKeyResultLine,
  RetroReport,
  RetroSection
} from '../../shared/contracts'
import {
  parseWorkBrief,
  WORK_BRIEF_ISSUE_TYPES,
  WORK_BRIEF_ISSUE_TYPE_LABELS,
  WORK_BRIEF_OUTCOME_LABELS,
  type WorkBrief,
  type WorkBriefIssueType
} from '../../shared/work-brief'
import type { AdeStore } from '../db/store'
import { listBriefRowsForTask } from '../db/work-brief'
import { daysBetweenInclusive } from './dates'
import { COMPLETION_RATE_TARGET } from './kr-templates'
import { buildAttribution, buildWorkflow, ROLE_LABELS } from './retro-analysis'

// ==================== 复盘报告（确定性、由数据生成，不调用 LLM） ====================
//
// 归因与工作流两节在 retro-analysis.ts；本文件负责目标设定、经验沉淀、
// 下一周期草案与整体组装。writeReflection 是留给后续接入 LLM 反思的可选注入点：
// 默认走确定性实现，注入时收到的也是确定性报告，可以在其基础上改写内容。

export interface RetroInput {
  objective: Objective
  keyResults: KeyResult[]
  /** 期末评分（每条 KR 一条） */
  evaluations: KrEvaluation[]
  score: ObjectiveScore
}

export type ReflectionFn = (report: RetroReport) => RetroReport

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

function evaluationFor(input: RetroInput, keyResultId: string): KrEvaluation | null {
  return input.evaluations.find((e) => e.keyResultId === keyResultId) ?? null
}

// ==================== 目标设定 ====================

function buildGoalSetting(input: RetroInput): RetroSection {
  const lines: string[] = []
  for (const kr of input.keyResults) {
    const evaluation = evaluationFor(input, kr.id)
    if (!evaluation || evaluation.score == null) {
      lines.push(
        `「${kr.title}」无数据：口径或数据来源有问题（${kr.dataSource}），下一周期前先接通数据来源。`
      )
      continue
    }
    if (evaluation.score >= 1 && evaluation.actual != null) {
      // higher 方向按"实际超过目标 1.5 倍"；lower 方向按对称口径"实际压到目标一半以下"
      const tooEasy =
        kr.direction === 'lower'
          ? evaluation.actual <= kr.target * 0.5
          : evaluation.actual >= kr.target * 1.5
      if (tooEasy) {
        lines.push(
          `「${kr.title}」得分 1 且实际值（${round(evaluation.actual)}）远超目标（${round(kr.target)}），可能定得太容易。`
        )
        continue
      }
    }
    if (evaluation.score <= 0) {
      lines.push(`「${kr.title}」得分为 0，可能定得太难，或执行前提（素材 / 账号 / 预算）没有到位。`)
    }
  }
  if (lines.length === 0) {
    lines.push('各 KR 的得分与实际值匹配目标设定，没有明显的过易或过难信号。')
  }
  return { heading: '目标设定', lines }
}

// ==================== 经验与建议 ====================

function tasksInCycle(store: AdeStore, input: RetroInput) {
  return store.listTasks(input.objective.projectId).filter(
    (t) =>
      t.createdAt.slice(0, 10) >= input.objective.cycleStart &&
      t.createdAt.slice(0, 10) <= input.objective.cycleEnd
  )
}

// ==================== 工作简报（V1.5 第二包 §2.4） ====================

/** 「同类问题」的计数门槛：在 2 轮以上出现才值得回头看计划（只出现一轮可能只是偶然） */
const WORK_BRIEF_RETRO_REPEAT_THRESHOLD = 2
/** 取一个任务名下全部简报行：SQLite 里 LIMIT 为负数表示不设上限 */
const WORK_BRIEF_RETRO_ALL_ROWS = -1

interface RetroBriefEntry {
  brief: WorkBrief
  taskId: string
  /** 任务内的轮次，从旧到新数（回合表没有轮次列） */
  ordinal: number
}

/**
 * 周期内创建的任务（与「工作流设计」同一批、同一口径）名下的全部简报。
 * 行序复用 listBriefRowsForTask 的取行口径（finished_at / created_at / id 从新到旧），
 * 反转即从旧到新，轮次按下标计。损坏的 brief_json 按没有简报处理，不报错。
 */
function collectRetroBriefs(store: AdeStore, input: RetroInput): RetroBriefEntry[] {
  const entries: RetroBriefEntry[] = []
  for (const task of tasksInCycle(store, input)) {
    const rows = listBriefRowsForTask(store, task.id, WORK_BRIEF_RETRO_ALL_ROWS)
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const brief = parseWorkBrief(rows[index]!.brief_json == null ? null : String(rows[index]!.brief_json))
      if (brief) entries.push({ brief, taskId: task.id, ordinal: rows.length - index })
    }
  }
  return entries
}

/** 复盘的「工作简报」一节：确定性统计，问题计数全部出自成员自述（M6 防的是把自述写成宿主事实）。 */
function buildWorkBriefsSection(store: AdeStore, input: RetroInput): RetroSection {
  const entries = collectRetroBriefs(store, input)
  if (entries.length === 0) {
    return { heading: '工作简报', lines: ['本周期没有工作简报。'] }
  }
  const taskTitleById = new Map(store.listTasks(input.objective.projectId).map((task) => [task.id, task.title]))
  const lines: string[] = []

  // 1. 总量与结果分布
  const outcomeCounts = new Map<WorkBrief['outcome'], number>()
  for (const { brief } of entries) {
    outcomeCounts.set(brief.outcome, (outcomeCounts.get(brief.outcome) ?? 0) + 1)
  }
  const taskCount = new Set(entries.map(({ taskId }) => taskId)).size
  // 结果的措辞与唤醒渲染、任务摘要共用同一份标签（shared/work-brief），不另写一套
  const outcomeText = (['succeeded', 'failed', 'cancelled', 'uncertain'] as const)
    .map((outcome) => `${WORK_BRIEF_OUTCOME_LABELS[outcome]} ${outcomeCounts.get(outcome) ?? 0}`)
    .join('、')
  lines.push(`本期共 ${entries.length} 条工作简报，涉及 ${taskCount} 个任务；结果：${outcomeText}。`)

  // 2. 成员报告的问题类型分布（出自成员自述）
  const issueCounts = new Map<WorkBriefIssueType, number>()
  for (const { brief } of entries) {
    for (const issue of brief.selfReport?.issues ?? []) {
      issueCounts.set(issue.type, (issueCounts.get(issue.type) ?? 0) + 1)
    }
  }
  lines.push(
    `成员报告的问题（出自成员自述）：` +
      WORK_BRIEF_ISSUE_TYPES.map((type) => `${WORK_BRIEF_ISSUE_TYPE_LABELS[type]} ${issueCounts.get(type) ?? 0} 次`).join('、') +
      '。'
  )

  // 3. 同类问题反复出现的任务：计划需要调整的信号。按轮次计——同一轮里同类问题出现多次只算一轮
  //    （一轮里报两个阻塞不是「反复」；两轮各报一次才是）
  const repeatByTask = new Map<string, Map<WorkBriefIssueType, number>>()
  for (const { brief, taskId } of entries) {
    const byType = repeatByTask.get(taskId) ?? new Map<WorkBriefIssueType, number>()
    const typesThisRound = new Set((brief.selfReport?.issues ?? []).map((issue) => issue.type))
    for (const type of typesThisRound) {
      byType.set(type, (byType.get(type) ?? 0) + 1)
    }
    repeatByTask.set(taskId, byType)
  }
  const repeated: string[] = []
  for (const [taskId, byType] of repeatByTask) {
    for (const [type, rounds] of byType) {
      if (rounds >= WORK_BRIEF_RETRO_REPEAT_THRESHOLD) {
        repeated.push(
          `- 「${taskTitleById.get(taskId) ?? taskId}」：${WORK_BRIEF_ISSUE_TYPE_LABELS[type]}在 ${rounds} 轮里出现`
        )
      }
    }
  }
  lines.push(
    repeated.length > 0
      ? `同类问题反复出现（达到 ${WORK_BRIEF_RETRO_REPEAT_THRESHOLD} 轮）的任务：`
      : `同类问题反复出现（达到 ${WORK_BRIEF_RETRO_REPEAT_THRESHOLD} 轮）的任务：没有。`
  )
  lines.push(...repeated)

  // 4. 周期结束时仍有未解决问题的任务：只看每个任务最新一条简报
  const latestByTask = new Map<string, WorkBrief>()
  for (const { brief, taskId } of entries) {
    // entries 按任务内从旧到新push，后写入的覆盖成最新
    latestByTask.set(taskId, brief)
  }
  const unresolved: string[] = []
  for (const [taskId, brief] of latestByTask) {
    const report = brief.selfReport
    const parts = (report?.issues ?? []).map(
      (issue) => `[${WORK_BRIEF_ISSUE_TYPE_LABELS[issue.type]}] ${issue.text}`
    )
    if (report?.needsDecision) parts.push(`需要决定：${report.needsDecision}`)
    if (parts.length === 0) continue
    unresolved.push(`- 「${taskTitleById.get(taskId) ?? taskId}」：${parts.join('；')}`)
  }
  lines.push(unresolved.length > 0 ? '周期结束时仍有未解决问题的任务：' : '周期结束时仍有未解决问题的任务：没有。')
  lines.push(...unresolved)

  // 5. 没有成员自述的简报：只有事实段，看不出成员怎么说
  const withoutSelfReport = entries.filter(({ brief }) => brief.selfReport === null).length
  lines.push(`没有成员自述的简报 ${withoutSelfReport} 条。`)

  return { heading: '工作简报', lines }
}

function buildLessons(store: AdeStore, input: RetroInput): string[] {
  const candidates: string[] = []
  const tasks = tasksInCycle(store, input)
  if (tasks.length > 0) {
    const done = tasks.filter((t) => t.status === 'done').length
    const failed = tasks.filter((t) => t.status === 'failed').length
    const cancelled = tasks.filter((t) => t.status === 'cancelled').length
    const pending = tasks.filter((t) => t.status === 'needs_you' || t.status === 'review').length
    candidates.push(
      `本周期共创建 ${tasks.length} 项任务，完成 ${done} 项，失败 ${failed} 项，取消 ${cancelled} 项，待处理 ${pending} 项，失败率 ${Math.round((failed / tasks.length) * 100)}%。`
    )
  }

  const scored = input.keyResults
    .map((kr) => ({ kr, evaluation: evaluationFor(input, kr.id) }))
    .filter((e) => e.evaluation?.score != null)
  if (scored.length > 0) {
    const lowest = scored.reduce((min, cur) =>
      (cur.evaluation!.score as number) < (min.evaluation!.score as number) ? cur : min
    )
    const lowestScore = lowest.evaluation!.score as number
    // 最低的一条都越线了（≥ 0.7）就不算短板，不能把达成的 KR 写成问题
    if (lowestScore < 0.7) {
      candidates.push(
        `「${lowest.kr.title}」是本周期主要短板：实际 ${lowest.evaluation!.actual ?? '无数据'} / 目标 ${lowest.kr.target}，得分 ${lowestScore.toFixed(2)}。`
      )
    }
    const best = scored.reduce((max, cur) =>
      (cur.evaluation!.score as number) > (max.evaluation!.score as number) ? cur : max
    )
    const bestScore = best.evaluation!.score as number
    // 只评了一条且越线时，它既是最低也是最高，照常表扬
    if (bestScore >= 0.7 && !(best.kr.id === lowest.kr.id && lowestScore < 0.7)) {
      candidates.push(
        `「${best.kr.title}」达成最好（得分 ${bestScore.toFixed(2)}），下一周期可复测相关做法，当前结果不能证明因果。`
      )
    }
  }

  const guardrailKr = input.keyResults.find((kr) => kr.metric.kind === 'guardrail_blocks')
  const guardrailEval = guardrailKr ? evaluationFor(input, guardrailKr.id) : null
  if (guardrailEval?.actual != null && guardrailEval.actual > 0) {
    candidates.push(`护栏本周期拦截 ${guardrailEval.actual} 次，相关操作已记录拦截，请核对原因和后续处理。`)
  }

  if (candidates.length < 2) {
    candidates.push(
      '本周期数据很少，可复算的经验有限：先按各 KR 的数据来源录入快照，下一周期复盘才有依据。'
    )
  }
  return candidates.slice(0, 5)
}

function buildSkillProposals(store: AdeStore, input: RetroInput): string[] {
  const proposals: string[] = []
  const tasks = tasksInCycle(store, input)
  const failedByRole = new Map<string, number>()
  const totalByRole = new Map<string, number>()
  for (const task of tasks) {
    totalByRole.set(task.agentRole, (totalByRole.get(task.agentRole) ?? 0) + 1)
    if (task.status === 'failed') {
      failedByRole.set(task.agentRole, (failedByRole.get(task.agentRole) ?? 0) + 1)
    }
  }
  for (const [role, failed] of failedByRole) {
    const total = totalByRole.get(role) ?? 0
    proposals.push(
      `建议复核「${ROLE_LABELS[role] ?? role}」相关技能的产出标准：本周期该角色失败 ${failed}/${total} 项任务。（仅是建议，系统不会自动改技能文件）`
    )
  }

  const completionKr = input.keyResults.find(
    (kr) => kr.metric.kind === 'platform_metric' && kr.metric.field === 'completion_rate'
  )
  const completionEval = completionKr ? evaluationFor(input, completionKr.id) : null
  // 实际值的单位跟随 KR 的 scale（带 scale 的比率以百分数计）
  const completionScale = completionKr?.metric.scale ?? 1
  // 这条 KR 越线了（得分 ≥ 0.7）就不再提：经验里刚把它列为做得好的，不能同时又建议改进
  if (
    completionKr &&
    completionEval?.actual != null &&
    completionEval.score != null &&
    completionEval.score < 0.7 &&
    completionEval.actual < COMPLETION_RATE_TARGET * completionScale
  ) {
    proposals.push(
      `建议在内容技能中强化前 3 秒钩子与节奏要求：本周期平均完播率 ${completionEval.actual.toFixed(1)}${completionScale === 100 ? '%' : ''}，低于目标 ${completionKr.target}${completionKr.unit === '%' ? '%' : ''}。（仅是建议）`
    )
  }

  const costKr = input.keyResults.find((kr) => kr.metric.kind === 'cost_per_output')
  const costEval = costKr ? evaluationFor(input, costKr.id) : null
  if (costKr && costEval?.actual != null && costEval.actual > costKr.target) {
    proposals.push(
      `建议检视创意生成环节的模型与时长配置：单条成本 ${formatUsd(costEval.actual)} 高于目标 ${formatUsd(costKr.target)}。（仅是建议）`
    )
  }

  if (proposals.length === 0) {
    proposals.push('本周期数据未显示明显的技能修订信号，暂不提出修订建议。')
  }
  return proposals.slice(0, 3)
}

// ==================== 下一周期草案 ====================

function buildNextCycleDraft(input: RetroInput): OkrDraft {
  const keyResults: OkrDraftKr[] = input.keyResults.map((kr) => {
    const evaluation = evaluationFor(input, kr.id)
    const score = evaluation?.score ?? null
    const actual = evaluation?.actual ?? null
    const noData = score == null
    const easy =
      score != null &&
      score >= 1 &&
      actual != null &&
      (kr.direction === 'lower' ? actual <= kr.target * 0.5 : actual >= kr.target * 1.5)
    const severe = score != null && score < 0.4

    // 下一周期的基线：连续型指标（平台快照 / 单条成本）从本期实际值起步；计数与比率类仍从 0 起步
    const continuous = kr.metric.kind === 'platform_metric' || kr.metric.kind === 'cost_per_output'
    const baseline = continuous && actual != null ? round(actual, 4) : kr.baseline

    // 过难要放宽、过易要收紧，各调 30%。越低越好的指标"更难"是数值更小，倍数方向相反。
    const harder = kr.direction === 'lower' ? 0.7 : 1.3
    const easier = kr.direction === 'lower' ? 1.3 : 0.7
    // 越高越好时向上取整：计数型目标至少要加 1，否则 1 × 1.3 取整后还是 1
    const tighten = (value: number): number =>
      kr.direction === 'lower'
        ? Math.max(round(value * harder), 0)
        : Math.ceil(value * harder - 1e-9)
    let target = kr.target
    if (easy && kr.target > 0) {
      // 基线已换成本期实际值，收紧后的目标还要比实际值更进一层，否则下个周期一开始就已达成
      target =
        kr.direction === 'lower'
          ? Math.min(tighten(kr.target), tighten(baseline))
          : Math.max(tighten(kr.target), tighten(baseline))
    } else if (severe && kr.target > 0) {
      target = Math.max(round(kr.target * easier), 0)
      // 放宽后若不比新基线更进一层（等于已经达成，或达成率算不出来），就不放宽
      if (kr.direction === 'lower' ? target >= baseline : target <= baseline) target = kr.target
    }
    const dataSource = noData
      ? `${kr.dataSource}；本周期无数据，需要先接数据来源`
      : `${kr.dataSource}；基线取本周期期末实际值`

    return {
      title: kr.title,
      metric: continuous && actual != null ? { ...kr.metric, baselineUnknown: false } : kr.metric,
      direction: kr.direction,
      baseline,
      target,
      unit: kr.unit,
      dataSource,
      weight: kr.weight
    }
  })

  return {
    objectiveTitle: `${input.objective.title}（下一周期草案）`,
    cycleDays: daysBetweenInclusive(input.objective.cycleStart, input.objective.cycleEnd),
    keyResults
  }
}

// ==================== 组装 ====================

export function buildRetrospective(
  store: AdeStore,
  input: RetroInput,
  writeReflection?: ReflectionFn
): RetroReport {
  const keyResultLines: RetroKeyResultLine[] = input.keyResults.map((kr) => {
    const evaluation = evaluationFor(input, kr.id)
    return {
      keyResultId: kr.id,
      title: kr.title,
      actual: evaluation?.actual ?? null,
      target: kr.target,
      unit: kr.unit,
      score: evaluation?.score ?? null
    }
  })

  const report: RetroReport = {
    score: input.score,
    keyResults: keyResultLines,
    attribution: buildAttribution(store, input),
    workflow: buildWorkflow(store, input),
    workBriefs: buildWorkBriefsSection(store, input),
    goalSetting: buildGoalSetting(input),
    lessons: buildLessons(store, input),
    skillRevisionProposals: buildSkillProposals(store, input),
    nextCycleDraft: buildNextCycleDraft(input)
  }

  return writeReflection ? writeReflection(report) : report
}
