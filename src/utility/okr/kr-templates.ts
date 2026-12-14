import type { AccountTrack, KrMetricSpec, OkrDraftKr } from '../../shared/contracts'

// ==================== KR 模板（给人看的标题、口径与数据来源） ====================
//
// 目标值出处：
// - 粉丝兜底 1000：账号阶段目标定义（db/account-tracks.ts defaultObjectiveFor），
//   warmup 阶段即「14 天冷启动养号冲 1,000 粉（禁止挂车）」/「冷启动冲刺 YPP 1,000 订阅（不挂车）」，
//   有账号行时直接复用行上的 objective_target。
// - 自然流 GMV 日均兜底 500 USD：selling 阶段目标「日均挂车 GMV 稳定放量，500 USD」。
// - 完播率 0.3：调整文档 §3.2 的 KR1（完播率 ≥ 30%）。
// - 其余兜底值（播放 5 万、ROAS 2.5）为本模块的模板默认值，
//   ROAS 2.5 对齐 scaling 阶段目标「投流 ROAS 稳定 > 2.5」。

export const FOLLOWERS_FALLBACK_TARGET = 1000
export const VIEWS_FALLBACK_TARGET = 50000
export const COMPLETION_RATE_TARGET = 0.3
/** 比率类 KR 一律换算成百分数展示和比较（快照里存的是 0–1） */
export const RATE_SCALE = 100
export const ORGANIC_GMV_DAILY_FALLBACK_TARGET = 500
export const ROAS_TARGET = 2.5

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function followersKr(
  accounts: AccountTrack[],
  baseline: number | null,
  weight = 0.3
): OkrDraftKr {
  const first = accounts[0]
  // 没有账号轨道时直接用阶段目标的兜底值 1000
  const target =
    accounts.length === 0
      ? FOLLOWERS_FALLBACK_TARGET
      : accounts.reduce(
          (sum, a) => sum + (a.objectiveTarget > 0 ? a.objectiveTarget : FOLLOWERS_FALLBACK_TARGET),
          0
        )
  const platform = first?.platform
  return {
    title: platform === 'youtube_shorts' ? '账号粉丝 / 订阅总数' : '账号粉丝总数',
    metric: {
      kind: 'platform_metric', baselineUnknown: baseline == null,
      field: 'followers',
      aggregate: 'latest',
      accountTrackId: accounts.length === 1 ? accounts[0].id : null,
      skuId: null
    },
    direction: 'higher',
    baseline: round(baseline ?? 0),
    target: Math.max(1, Math.round(target)),
    unit: platform === 'youtube_shorts' ? '订阅' : '粉',
    dataSource: '平台创作者后台 → 人工录入指标快照 → 按统一粒度和统计周期汇总；目标复用账号阶段目标',
    weight
  }
}

export function viewsKr(baseline: number | null, weight: number): OkrDraftKr {
  return {
    title: '账号累计播放量',
    metric: { kind: 'platform_metric', baselineUnknown: baseline == null, field: 'views', aggregate: 'latest', skuId: null },
    direction: 'higher',
    baseline: round(baseline ?? 0),
    target: VIEWS_FALLBACK_TARGET,
    unit: '次',
    dataSource: '平台创作者后台 → 人工录入指标快照 → 按统一粒度和统计周期汇总',
    weight
  }
}

export function completionRateKr(baseline: number | null, weight: number): OkrDraftKr {
  return {
    title: '平均完播率',
    metric: { kind: 'platform_metric', baselineUnknown: baseline == null, field: 'completion_rate', aggregate: 'avg', skuId: null, scale: RATE_SCALE },
    direction: 'higher',
    baseline: round(baseline ?? 0, 2),
    target: COMPLETION_RATE_TARGET * RATE_SCALE,
    unit: '%',
    dataSource: '平台创作者后台 → 人工录入完播率快照 → 按完播次数与播放次数加权汇总；目标 30% 出自调整文档 §3.2',
    weight
  }
}

export function organicGmvKr(accounts: AccountTrack[], baseline: number | null, weight: number): OkrDraftKr {
  const selling = accounts.filter((a) => a.stage === 'selling')
  const targets = (selling.length > 0 ? selling : accounts).map((a) =>
    a.objectiveTarget > 0 ? a.objectiveTarget : ORGANIC_GMV_DAILY_FALLBACK_TARGET
  )
  const target = targets.reduce((sum, t) => sum + t, 0)
  return {
    title: '自然流 GMV 日均',
    metric: { kind: 'platform_metric', baselineUnknown: baseline == null, field: 'organic_gmv_usd', aggregate: 'daily_avg', skuId: null },
    direction: 'higher',
    baseline: round(baseline ?? 0, 2),
    target: Math.max(1, round(target)),
    unit: 'USD/天',
    dataSource: '平台后台 GMV 快照 → 按统一粒度和统计周期汇总 ÷ 周期已过天数；目标对齐 selling 阶段日均 500 USD',
    weight
  }
}

export function publishCountKr(target: number, weight: number): OkrDraftKr {
  return {
    title: '周期内发布条数',
    metric: { kind: 'publish_count' },
    direction: 'higher',
    baseline: 0,
    target: Math.max(1, Math.round(target)),
    unit: '条',
    dataSource: '发布登记记录（publish_records）按 published_at 计数；目标取自计划中的发布任务数',
    weight
  }
}

export function guardrailKr(weight: number): OkrDraftKr {
  return {
    title: '护栏拦截次数',
    metric: { kind: 'guardrail_blocks' },
    direction: 'lower',
    baseline: 0,
    target: 0,
    unit: '次',
    dataSource: '审计日志（audit_logs）中护栏硬拦截（guardrail_check 且 decision=blocked）计数',
    weight
  }
}

export function costPerOutputKr(baseline: number, target: number, weight: number): OkrDraftKr {
  return {
    title: '单条成片制作成本',
    metric: { kind: 'cost_per_output', agentRole: 'creative', taskType: 'content' },
    direction: 'lower',
    baseline: round(baseline, 2),
    target: round(target),
    unit: 'USD/条',
    dataSource: '成本台账（cost_entries）合计 ÷ 窗口内完成的创意任务数；目标取计划中创意任务的平均估价',
    weight
  }
}

export function taskCompletionRateKr(weight: number): OkrDraftKr {
  return {
    title: '任务完成率',
    metric: { kind: 'task_completion_rate', scale: RATE_SCALE },
    direction: 'higher',
    baseline: 0,
    target: RATE_SCALE,
    unit: '%',
    dataSource: '任务表统计：周期内创建且未取消的任务中 done 占比',
    weight
  }
}

export function roasKr(baseline: number | null, weight: number): OkrDraftKr {
  return {
    title: '付费 ROAS',
    metric: { kind: 'platform_metric', baselineUnknown: baseline == null, field: 'paid_gmv_usd', aggregate: 'roas', skuId: null },
    direction: 'higher',
    baseline: round(baseline ?? 0, 2),
    target: ROAS_TARGET,
    unit: 'ROAS',
    dataSource: '广告花费与付费 GMV 快照 → 按统一粒度和统计周期汇总相除；只有已有花费快照才会提出',
    weight
  }
}
