import type { KeyResult, KrMetricSpec } from '../../shared/contracts'
import { platformObservation } from './platform-observations'
import type { AdeStore } from '../db/store'

// ==================== KR 指标口径（computeMetric） ====================
//
// 窗口统一为 [start, end] 两个 UTC 日历日（含当天）。
// 除 publish_count / guardrail_blocks / task_completion_rate 这类"计数就是确定值"的口径外，
// 窗口内没有数据时返回 actual = null（无数据），绝不猜数。

export interface MetricWindow {
  /** YYYY-MM-DD（含） */
  start: string
  /** YYYY-MM-DD（含） */
  end: string
}

export interface ComputedMetric {
  /** null 表示窗口内无数据 */
  actual: number | null
  /** 复算用的中间量（组数、合计、天数、任务数等） */
  inputs: Record<string, number>
  note: string
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function computePlatformMetric(store: AdeStore, kr: KeyResult, window: MetricWindow): ComputedMetric {
  const result = platformObservation(store, kr.projectId, kr.metric, { window })
  return { actual: result.actual == null ? null : round(result.actual), inputs: { groups: result.groups, ...result.inputs }, note: result.note }
}

function computeCostPerOutput(
  store: AdeStore,
  kr: KeyResult,
  window: MetricWindow
): ComputedMetric {
  const spec = kr.metric
  const taskType = spec.taskType ?? 'content'

  // 完成数：窗口内完成（completed_at 优先，缺省用 updated_at）、未取消、按角色 / 任务类型过滤
  const taskConds = [
    "project_id = ?",
    "status = 'done'",
    'substr(COALESCE(completed_at, updated_at), 1, 10) BETWEEN ? AND ?'
  ]
  const taskParams: string[] = [kr.projectId, window.start, window.end]
  if (spec.agentRole) {
    taskConds.push('agent_role = ?')
    taskParams.push(spec.agentRole)
  }
  taskConds.push('task_type = ?')
  taskParams.push(taskType)
  const doneTasks = Number(
    (
      store.db
        .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE ${taskConds.join(' AND ')}`)
        .get(...taskParams) as Record<string, unknown>
    ).cnt ?? 0
  )

  // 成本：窗口内的 cost_entries，按关联任务的口径过滤（成本记录挂在任务上）
  const costConds = [
    'ce.project_id = ?',
    "ce.category = 'production'",
    'substr(COALESCE(ce.occurred_at, ce.created_at), 1, 10) BETWEEN ? AND ?',
    "t.status = 'done'",
    'substr(COALESCE(t.completed_at, t.updated_at), 1, 10) BETWEEN ? AND ?'
  ]
  const costParams: Array<string | number> = [
    kr.projectId, window.start, window.end, window.start, window.end
  ]
  if (spec.agentRole) {
    costConds.push('t.agent_role = ?')
    costParams.push(spec.agentRole)
  }
  costConds.push('t.task_type = ?')
  costParams.push(taskType)
  const costRow = store.db
    .prepare(
      `SELECT COALESCE(SUM(ce.amount_usd), 0) AS total, COUNT(ce.amount_usd) AS entries,
         COUNT(*) - COUNT(ce.amount_usd) AS unconverted,
         COUNT(DISTINCT CASE WHEN ce.amount_usd IS NOT NULL AND t.status = 'done' AND substr(COALESCE(t.completed_at, t.updated_at), 1, 10) BETWEEN ? AND ? THEN t.id END) AS covered
       FROM cost_entries ce
       JOIN tasks t ON t.id = ce.task_id
       WHERE ${costConds.join(' AND ')}`
    )
    .get(window.start, window.end, ...costParams) as Record<string, unknown>
  const costTotal = round(Number(costRow.total ?? 0), 2)
  const costEntries = Number(costRow.entries ?? 0)

  const covered = Number(costRow.covered ?? 0)
  const unconverted = Number(costRow.unconverted ?? 0)
  const inputs: Record<string, number> = { costTotal, costEntries, doneTasks, covered, unconverted }

  if (doneTasks === 0) {
    return {
      actual: null,
      inputs,
      note: '窗口内没有符合条件的已完成任务，单位产出成本视为无数据'
    }
  }

  // 系统不把计划估价记成花费：窗口内没有真实成本台账时宁可无数据，
  // 也绝不能把 0 当成"每条成本为 0"——那会让越低越好的这条 KR 白拿满分。
  if (costEntries === 0) {
    return {
      actual: null,
      inputs,
      note: '窗口内没有真实成本记录：系统不把计划估价记成花费，无法计算单条成本'
    }
  }

  if (covered !== doneTasks || unconverted > 0) {
    return { actual: null, inputs, note: `已知 USD 成本覆盖 ${covered}/${doneTasks} 个产出，有 ${unconverted} 条待对账，无法计算完整单位成本` }
  }

  return {
    actual: round(costTotal / doneTasks),
    inputs,
    note: `单条产出成本 = 窗口内成本合计 ${costTotal}（${costEntries} 条）÷ 完成任务 ${doneTasks} 条（类型 ${taskType}${spec.agentRole ? `，角色 ${spec.agentRole}` : ''}）`
  }
}

function computePublishCount(store: AdeStore, kr: KeyResult, window: MetricWindow): ComputedMetric {
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM publish_records
       WHERE project_id = ?
         AND substr(published_at, 1, 10) BETWEEN ? AND ?`
    )
    .get(kr.projectId, window.start, window.end) as Record<string, unknown>
  const count = Number(row.cnt ?? 0)
  // 发布是确定发生或没发生的事件：0 条是确定的零，不算无数据
  return {
    actual: count,
    inputs: { count },
    note: `窗口内登记的发布记录条数（按 published_at）`
  }
}

function computeTaskCompletionRate(
  store: AdeStore,
  kr: KeyResult,
  window: MetricWindow
): ComputedMetric {
  const spec = kr.metric
  const conds = ['project_id = ?', "status != 'cancelled'", 'substr(created_at, 1, 10) BETWEEN ? AND ?']
  const params: string[] = [kr.projectId, window.start, window.end]
  if (spec.agentRole) {
    conds.push('agent_role = ?')
    params.push(spec.agentRole)
  }
  if (spec.taskType) {
    conds.push('task_type = ?')
    params.push(spec.taskType)
  }
  const rows = store.db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM tasks WHERE ${conds.join(' AND ')} GROUP BY status`)
    .all(...params) as Array<Record<string, unknown>>
  const total = rows.reduce((sum, r) => sum + Number(r.cnt ?? 0), 0)
  const done = rows
    .filter((r) => String(r.status) === 'done')
    .reduce((sum, r) => sum + Number(r.cnt ?? 0), 0)

  if (total === 0) {
    return {
      actual: null,
      inputs: { tasks: 0, done: 0 },
      note: '窗口内没有创建过任务，完成率视为无数据'
    }
  }

  return {
    actual: round(done / total),
    inputs: { tasks: total, done },
    note: `完成率 = 窗口内创建且未取消的任务中 done ${done} / ${total}`
  }
}

function computeGuardrailBlocks(
  store: AdeStore,
  kr: KeyResult,
  window: MetricWindow
): ComputedMetric {
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM audit_logs
       WHERE project_id = ?
         AND event_type = 'guardrail_check'
         AND decision = 'blocked'
         AND substr(created_at, 1, 10) BETWEEN ? AND ?`
    )
    .get(kr.projectId, window.start, window.end) as Record<string, unknown>
  const count = Number(row.cnt ?? 0)
  // 判定依据：护栏引擎（guardrail-engine.ts finalize）在"不允许且无需审批"时写
  // decision = 'blocked'、event_type = 'guardrail_check'；转人工审批写 needs_you，
  // 任务状态机等其他模块的 blocked 与护栏无关，不纳入统计。
  return {
    actual: count,
    inputs: { blocked: count },
    note: '护栏硬拦截次数：仅统计护栏引擎写出的 guardrail_check 且 decision=blocked 的审计记录（转人工审批的 needs_you 不算拦截）'
  }
}

/** 按 KR 的口径从窗口数据算出实际值。分数不在这里算，见 scoring.ts。 */
export function computeMetric(store: AdeStore, kr: KeyResult, window: MetricWindow): ComputedMetric {
  const raw = computeMetricRaw(store, kr, window)
  const scale = kr.metric.scale
  if (scale == null || scale === 1 || raw.actual == null) return raw
  return {
    ...raw,
    actual: round(raw.actual * scale, 4),
    inputs: { ...raw.inputs, scale },
    note: `${raw.note}；按 scale=${scale} 换算成展示单位`
  }
}

function computeMetricRaw(store: AdeStore, kr: KeyResult, window: MetricWindow): ComputedMetric {
  switch (kr.metric.kind) {
    case 'platform_metric':
      return computePlatformMetric(store, kr, window)
    case 'cost_per_output':
      return computeCostPerOutput(store, kr, window)
    case 'publish_count':
      return computePublishCount(store, kr, window)
    case 'task_completion_rate':
      return computeTaskCompletionRate(store, kr, window)
    case 'guardrail_blocks':
      return computeGuardrailBlocks(store, kr, window)
    default:
      throw new Error(`未知的指标类型: ${String((kr.metric as KrMetricSpec).kind)}`)
  }
}
