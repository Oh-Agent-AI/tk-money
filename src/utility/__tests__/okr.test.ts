import { describe, expect, it } from 'vitest'
import type {
  KeyResult,
  KrMetricSpec,
  OkrDraft,
  OkrDraftKr,
  PlanPreview
} from '../../shared/contracts'
import { newId } from '../db/store-shared'
import { AdeStore } from '../db/store'
import { buildOkrDraft } from '../okr/draft'
import { platformBaseline } from '../okr/baseline'
import { computeMetric } from '../okr/metrics'
import { createObjectiveFromDraft, createOkrRuntime } from '../okr/service'
import { scoreKeyResult, scoreObjective } from '../okr/scoring'

// 固定时钟：周期 2026-12-12 起（30 天，到 2027-01-10）
const D0_MS = Date.parse('2026-12-12T10:00:00.000Z')
const D0 = '2026-12-12'
const D1 = '2026-12-13'
const D2 = '2026-12-14'
const D3 = '2026-12-15'
const D5 = '2026-12-17'

function iso(day: string, time = '09:00:00'): string {
  return `${day}T${time}.000Z`
}

function setupProject(
  store: AdeStore,
  stage: 'warmup' | 'selling' = 'selling',
  objectiveTarget?: number
): { projectId: string; accountId: string; skuId: string } {
  const project = store.createProject({
    name: 'OKR 测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  const account = store.createAccountTrack({
    projectId: project.id,
    name: `TK-${stage}`,
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage,
    ...(objectiveTarget != null ? { objectiveTarget } : {})
  })
  const sku = store.createSku({ projectId: project.id, code: 'SKU-A', name: '解压玩具', tier: 'S' })
  return { projectId: project.id, accountId: account.id, skuId: sku.id }
}

function addKr(
  store: AdeStore,
  objectiveId: string,
  projectId: string,
  metric: KrMetricSpec,
  extra?: Partial<Pick<KeyResult, 'direction' | 'baseline' | 'target' | 'unit' | 'weight'>>
): KeyResult {
  return store.createKeyResult({
    objectiveId,
    projectId,
    title: '测试 KR',
    metric,
    direction: extra?.direction ?? 'higher',
    baseline: extra?.baseline ?? 0,
    target: extra?.target ?? 100,
    unit: extra?.unit ?? '粉',
    dataSource: '测试数据来源',
    weight: extra?.weight ?? 1,
    sortOrder: 0
  })
}

function snap(
  store: AdeStore,
  accountId: string,
  skuId: string | null,
  videoId: string | null,
  day: string,
  values: {
    followers?: number
    views?: number
    completionRate?: number
    completedViews?: number
    completionViews?: number
    clicks?: number
    organicGmvUsd?: number
    paidGmvUsd?: number
    adSpendUsd?: number
  }
): void {
  store.insertMetricSnapshot({
    accountTrackId: accountId,
    skuId,
    platformVideoId: videoId,
    capturedAt: iso(day),
    ...values
  })
}

function markTaskDone(store: AdeStore, taskId: string, day: string): void {
  store.db
    .prepare(
      `UPDATE tasks SET status = 'done', created_at = ?, completed_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(iso(day), iso(day), iso(day), taskId)
}

function insertPublish(
  store: AdeStore,
  projectId: string,
  accountId: string,
  day: string
): void {
  const taskId = newId('task')
  store.db
    .prepare(`INSERT INTO tasks (id, project_id, title, agent_role, created_at, updated_at) VALUES (?, ?, '发布', 'channel_tiktok', ?, ?)`)
    .run(taskId, projectId, iso(day), iso(day))
  store.db
    .prepare(
      `INSERT INTO publish_records (id, project_id, task_id, account_track_id, platform, platform_content_id, published_at, created_at)
       VALUES (?, ?, ?, ?, 'tiktok', ?, ?, ?)`
    )
    .run(newId('pub'), projectId, taskId, accountId, `vid_${day}_${newId('p').slice(-4)}`, iso(day), iso(day))
}

function auditRow(
  store: AdeStore,
  projectId: string,
  day: string,
  eventType: string,
  decision: 'allowed' | 'blocked' | 'needs_you'
): void {
  const log = store.recordAudit({
    projectId,
    actor: 'creative',
    action: 'guardrail:tool_x',
    eventType,
    decision
  })
  store.db.prepare('UPDATE audit_logs SET created_at = ? WHERE id = ?').run(iso(day), log.id)
}

// ==================== 评分公式 ====================

describe('OKR 评分公式', () => {
  it('higher 方向按（实际-基线）/（目标-基线）计算并截断到 0-1', () => {
    const kr = { direction: 'higher' as const, baseline: 100, target: 300 }
    expect(scoreKeyResult(kr, 200).score).toBe(0.5)
    expect(scoreKeyResult(kr, 400).score).toBe(1)
    expect(scoreKeyResult(kr, 50).score).toBe(0)
  })

  it('lower 方向分子分母同时反向', () => {
    const kr = { direction: 'lower' as const, baseline: 10, target: 5 }
    expect(scoreKeyResult(kr, 7).score).toBe(0.6)
    expect(scoreKeyResult(kr, 12).score).toBe(0)
    expect(scoreKeyResult(kr, 3).score).toBe(1)
    // lower 方向基线为 0 时基线已优于目标 → 退化成按是否达标计
    const degenerate = scoreKeyResult({ direction: 'lower', baseline: 0, target: 0.6 }, 0.3)
    expect(degenerate.score).toBe(1)
    expect(degenerate.note).toContain('方向不一致')
  })

  it('实际值为 null 时分数为 null（无数据）', () => {
    const result = scoreKeyResult({ direction: 'higher', baseline: 0, target: 10 }, null)
    expect(result.score).toBeNull()
    expect(result.note).toContain('没有可用数据')
  })

  it('目标等于基线时按是否达标计 1/0，并在 note 里说明退化', () => {
    const kr = { direction: 'higher' as const, baseline: 100, target: 100 }
    const met = scoreKeyResult(kr, 100)
    const missed = scoreKeyResult(kr, 80)
    expect(met.score).toBe(1)
    expect(missed.score).toBe(0)
    expect(met.note).toContain('退化')
  })

  it('基线比目标还好（方向不一致）时按是否达标计 1/0', () => {
    const kr = { direction: 'higher' as const, baseline: 200, target: 100 }
    expect(scoreKeyResult(kr, 150).score).toBe(1)
    expect(scoreKeyResult(kr, 50).score).toBe(0)
    expect(scoreKeyResult(kr, 150).note).toContain('方向不一致')
  })

  it('O 得分 = 有数据 KR 的加权平均；全部无数据为 no_data', () => {
    const score = scoreObjective({
      scores: [
        { weight: 0.6, score: 1 },
        { weight: 0.4, score: 0 }
      ]
    })
    expect(score.score).toBe(0.6)
    expect(score.verdict).toBe('partial')

    expect(scoreObjective({ scores: [{ weight: 1, score: 0.7 }] }).verdict).toBe('achieved')
    expect(scoreObjective({ scores: [{ weight: 1, score: 0.39 }] }).verdict).toBe('missed')

    const none = scoreObjective({ scores: [{ weight: 1, score: null }] })
    expect(none.score).toBeNull()
    expect(none.verdict).toBe('no_data')
    expect(none.missingDataCount).toBe(1)
  })
})

// ==================== 五种指标口径 ====================

describe('computeMetric 五种口径', () => {
  it('platform_metric latest：按组取窗口内最新值求和，窗口外快照不计', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D0, { views: 90 })
      snap(store, accountId, skuId, 'v1', D1, { views: 100 })
      snap(store, accountId, skuId, 'v1', D2, { views: 150 })
      snap(store, accountId, skuId, 'v2', D1, { views: 200 })
      snap(store, accountId, skuId, 'v2', D2, { views: 250 })
      snap(store, accountId, skuId, 'v1', D5, { views: 500 })

      const kr = addKr(store, objective.id, projectId, {
        kind: 'platform_metric',
        field: 'views',
        aggregate: 'latest'
      })
      const result = computeMetric(store, kr, { start: D1, end: D3 })
      expect(result.actual).toBe(400)
      expect(result.inputs.groups).toBe(2)
      expect(result.inputs.sum).toBe(400)

      // 无快照的窗口 → 无数据
      const empty = computeMetric(store, kr, { start: D3, end: D3 })
      expect(empty.actual).toBeNull()
      expect(empty.note).toContain('没有平台指标快照')
    } finally {
      store.close()
    }
  })

  it('platform_metric avg：以完播次数和播放次数加权', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D1, { completedViews: 20, completionViews: 100 })
      snap(store, accountId, skuId, 'v1', D2, { completedViews: 40, completionViews: 100 })
      snap(store, accountId, skuId, 'v2', D1, { completedViews: 50, completionViews: 100 })
      snap(store, accountId, skuId, 'v2', D2, { completedViews: 60, completionViews: 100 })

      const avgKr = addKr(store, objective.id, projectId, {
        kind: 'platform_metric',
        field: 'completion_rate',
        aggregate: 'avg'
      })
      const result = computeMetric(store, avgKr, { start: D1, end: D3 })
      expect(result.actual).toBe(0.5)
      expect(result.inputs.groups).toBe(2)
    } finally {
      store.close()
    }
  })

  it('带 scale 的比率指标换算成百分数，实际值与目标在同一单位下比较', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D1, { completedViews: 20, completionViews: 100 })
      snap(store, accountId, skuId, 'v2', D1, { completedViews: 40, completionViews: 100 })
      const percentKr = addKr(
        store,
        objective.id,
        projectId,
        { kind: 'platform_metric', field: 'completion_rate', aggregate: 'avg', scale: 100 },
        { target: 30, unit: '%' }
      )
      const result = computeMetric(store, percentKr, { start: D1, end: D3 })
      expect(result.actual).toBe(30)
      expect(result.inputs.scale).toBe(100)
      expect(scoreKeyResult(percentKr, result.actual).score).toBe(1)
    } finally {
      store.close()
    }
  })

  it('getOverview.score 取每条 KR 最近一次评分；一次都没评过时为 null', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const okr = createOkrRuntime({
        store,
        postMessage: () => null,
        now: () => new Date(D0_MS)
      })
      const objective = okr.setObjective(projectId, {
        objectiveTitle: 'O',
        cycleDays: 30,
        keyResults: [
          {
            title: '发布条数',
            metric: { kind: 'publish_count' },
            direction: 'higher',
            baseline: 0,
            target: 10,
            unit: '条',
            dataSource: '测试',
            weight: 1
          },
          {
            title: '任务完成率',
            metric: { kind: 'task_completion_rate', scale: 100 },
            direction: 'higher',
            baseline: 0,
            target: 100,
            unit: '%',
            dataSource: '测试',
            weight: 1
          }
        ]
      })
      expect(okr.getOverview(projectId).score).toBeNull()

      okr.evaluate(objective.id, 'manual')
      // 发布条数没有记录时是确定的 0；任务完成率没有任务时无数据
      expect(okr.getOverview(projectId).score).toEqual({
        score: 0,
        verdict: 'missed',
        evaluatedCount: 1,
        missingDataCount: 1
      })
    } finally {
      store.close()
    }
  })

  it('platform_metric daily_avg：各组最新值合计 ÷ 周期已过天数（含首日）', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D1, { organicGmvUsd: 100 })
      snap(store, accountId, skuId, 'v1', D3, { organicGmvUsd: 300 })

      const dailyKr = addKr(store, objective.id, projectId, {
        kind: 'platform_metric',
        field: 'organic_gmv_usd',
        aggregate: 'daily_avg'
      })
      const daily = computeMetric(store, dailyKr, { start: D1, end: D3 })
      expect(daily.actual).toBe(100)
      expect(daily.inputs.days).toBe(3)
      expect(daily.inputs.sum).toBe(300)
    } finally {
      store.close()
    }
  })

  it('daily_avg baseline uses the same observed window divisor as scoring', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      snap(store, accountId, null, null, D0, { organicGmvUsd: 100 })
      snap(store, accountId, null, null, D2, { organicGmvUsd: 300 })
      const account = store.getAccountTrack(accountId)!
      const baseline = platformBaseline(
        store,
        projectId,
        [account],
        { field: 'organic_gmv_usd', aggregate: 'daily_avg' },
        D3
      )
      // D0..D2 = 3 days (D3 is the cycle start, excluded as beforeDate)
      expect(baseline).toBe(100)
    } finally {
      store.close()
    }
  })

  it('platform_metric roas：Σ 最新付费 GMV ÷ Σ 最新花费，花费 0 视为无数据', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D3, { paidGmvUsd: 400, adSpendUsd: 200 })

      const roasKr = addKr(store, objective.id, projectId, {
        kind: 'platform_metric',
        field: 'paid_gmv_usd',
        aggregate: 'roas'
      })
      expect(computeMetric(store, roasKr, { start: D1, end: D3 }).actual).toBe(2)

      // 花费为 0：单独窗口里只有花费 0 的快照
      snap(store, accountId, skuId, 'v9', D5, { paidGmvUsd: 100, adSpendUsd: 0 })
      const noSpend = computeMetric(store, roasKr, { start: D5, end: D5 })
      expect(noSpend.actual).toBeNull()
      expect(noSpend.note).toContain('花费为 0')
    } finally {
      store.close()
    }
  })

  it('platform_metric 支持按账号 / SKU 过滤', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const other = store.createAccountTrack({
        projectId,
        name: 'TK-other',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const otherSku = store.createSku({ projectId, code: 'SKU-B', name: '其他', tier: 'A' })
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      snap(store, accountId, skuId, 'v1', D1, { views: 100 })
      snap(store, accountId, skuId, 'v1', D2, { views: 150 })
      snap(store, accountId, skuId, 'v2', D2, { views: 250 })
      snap(store, other.id, skuId, 'v1', D2, { views: 1000 })
      snap(store, accountId, otherSku.id, 'v3', D2, { views: 777 })

      const all = addKr(store, objective.id, projectId, { kind: 'platform_metric', field: 'views', aggregate: 'latest' })
      expect(computeMetric(store, all, { start: D1, end: D3 }).actual).toBe(2177)

      const byAccount = addKr(store, objective.id, projectId, {
        kind: 'platform_metric', field: 'views', aggregate: 'latest', accountTrackId: accountId
      })
      // A 账号下的两组 + A 账号上未关联 SKU-B 的一组
      expect(computeMetric(store, byAccount, { start: D1, end: D3 }).actual).toBe(1177)

      const bySku = addKr(store, objective.id, projectId, {
        kind: 'platform_metric', field: 'views', aggregate: 'latest', skuId
      })
      expect(computeMetric(store, bySku, { start: D1, end: D3 }).actual).toBe(1400)
    } finally {
      store.close()
    }
  })

  it('cost_per_output：成本合计 ÷ 完成任务数，按角色与任务类型过滤', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      const creativeContent = (n: number) =>
        store.createTask({ projectId, taskType: 'content', agentRole: 'creative', title: `创意 ${n}` })
      const t1 = creativeContent(1)
      const t2 = creativeContent(2)
      const t3 = store.createTask({ projectId, taskType: 'publish', agentRole: 'creative', title: '发布 1' })
      const t4 = store.createTask({ projectId, taskType: 'content', agentRole: 'research', title: '研究 1' })
      markTaskDone(store, t1.id, D2)
      markTaskDone(store, t2.id, D2)
      markTaskDone(store, t3.id, D2)
      markTaskDone(store, t4.id, D2)
      store.recordCost({ projectId, taskId: t2.id, provider: 'x', model: 'y', amountUsd: 0 })
      store.recordCost({ projectId, taskId: t1.id, provider: 'x', model: 'y', amountUsd: 1.0 })
      store.recordCost({ projectId, taskId: t1.id, provider: 'x', model: 'y', amountUsd: 0.5 })
      store.recordCost({ projectId, taskId: t3.id, provider: 'x', model: 'y', amountUsd: 3.0 })
      store.recordCost({ projectId, taskId: t4.id, provider: 'x', model: 'y', amountUsd: 9.0 })
      const unfinished = creativeContent(6)
      store.recordCost({ projectId, taskId: unfinished.id, provider: 'x', model: 'y', amountUsd: 5.0 })
      // 成本时间落到窗口内的指定日期
      store.db.prepare('UPDATE cost_entries SET created_at = ?').run(iso(D2))

      const kr = addKr(store, objective.id, projectId, {
        kind: 'cost_per_output',
        agentRole: 'creative',
        taskType: 'content'
      })
      const result = computeMetric(store, kr, { start: D1, end: D3 })
      expect(result.actual).toBe(0.75)
      expect(result.inputs.doneTasks).toBe(2)
      expect(result.inputs.costTotal).toBe(1.5)

      // 完成数为 0 → 无数据
      const none = computeMetric(store, kr, { start: D5, end: D5 })
      expect(none.actual).toBeNull()
      expect(none.note).toContain('没有符合条件的已完成任务')

      // 有完成任务但窗口内没有真实成本记录 → 无数据，绝不能算成"成本为 0"
      const t5 = creativeContent(5)
      markTaskDone(store, t5.id, D3)
      const noCost = computeMetric(store, kr, { start: D3, end: D3 })
      expect(noCost.actual).toBeNull()
      expect(noCost.note).toContain('没有真实成本记录')
    } finally {
      store.close()
    }
  })

  it('publish_count：窗口内登记条数；没有记录是确定的 0 而非无数据', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      insertPublish(store, projectId, accountId, D2)
      insertPublish(store, projectId, accountId, D3)
      insertPublish(store, projectId, accountId, D5)

      const kr = addKr(store, objective.id, projectId, { kind: 'publish_count' })
      expect(computeMetric(store, kr, { start: D1, end: D3 }).actual).toBe(2)
      expect(computeMetric(store, kr, { start: D1, end: D1 }).actual).toBe(0)
    } finally {
      store.close()
    }
  })

  it('task_completion_rate：窗口内创建且未取消的任务中 done 占比；没有任务为无数据', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      const statuses = ['done', 'done', 'failed', 'cancelled'] as const
      for (const status of statuses) {
        const task = store.createTask({ projectId, taskType: 'content', agentRole: 'creative', title: `任务 ${status}` })
        store.db
          .prepare(`UPDATE tasks SET status = ?, created_at = ?, updated_at = ? WHERE id = ?`)
          .run(status, iso(D2), iso(D2), task.id)
      }

      const kr = addKr(store, objective.id, projectId, { kind: 'task_completion_rate' })
      const result = computeMetric(store, kr, { start: D1, end: D3 })
      expect(result.actual).toBeCloseTo(2 / 3, 3)
      expect(result.inputs.tasks).toBe(3)
      expect(result.inputs.done).toBe(2)

      const none = computeMetric(store, kr, { start: D5, end: D5 })
      expect(none.actual).toBeNull()
    } finally {
      store.close()
    }
  })

  it('guardrail_blocks：只统计护栏硬拦截（guardrail_check + blocked）', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const objective = store.createObjective({ projectId, title: 'O', cycleStart: D0, cycleEnd: D0, source: 'ceo' })
      auditRow(store, projectId, D2, 'guardrail_check', 'blocked')
      auditRow(store, projectId, D3, 'guardrail_check', 'blocked')
      auditRow(store, projectId, D2, 'guardrail_check', 'needs_you') // 转人工审批不算拦截
      auditRow(store, projectId, D2, 'task.transition', 'blocked') // 与护栏无关
      auditRow(store, projectId, D5, 'guardrail_check', 'blocked') // 窗口外

      const kr = addKr(store, objective.id, projectId, { kind: 'guardrail_blocks' })
      const result = computeMetric(store, kr, { start: D1, end: D3 })
      expect(result.actual).toBe(2)
      expect(result.note).toContain('guardrail_check')

      const zero = computeMetric(store, kr, { start: D1, end: D1 })
      expect(zero.actual).toBe(0)
    } finally {
      store.close()
    }
  })
})

// ==================== KR 草案 ====================

describe('OKR 草案', () => {
  it('养号项目草案：3-5 条 KR 且都有数据来源，粉丝目标复用阶段目标', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, 'warmup')
      const draft = buildOkrDraft(store, projectId, '养号 30 天冲 1000 粉', null)
      expect(draft.objectiveTitle).toBe('养号 30 天冲 1000 粉')
      expect(draft.cycleDays).toBe(30)
      expect(draft.keyResults.length).toBeGreaterThanOrEqual(3)
      expect(draft.keyResults.length).toBeLessThanOrEqual(5)
      for (const kr of draft.keyResults) {
        expect(kr.dataSource.trim()).not.toBe('')
      }
      const followers = draft.keyResults[0]
      expect(followers.metric).toMatchObject({ kind: 'platform_metric', field: 'followers', aggregate: 'latest' })
      expect(followers.target).toBe(1000) // 账号阶段目标默认 1000 粉
      expect(draft.keyResults.some((k) => k.metric.kind === 'task_completion_rate')).toBe(true)
      // 不再提出「单条成本」KR：cost_entries 没有真实数据来源（权重规则见 draft.ts 头注释）
      expect(draft.keyResults.some((k) => k.metric.kind === 'cost_per_output')).toBe(false)
      expect(draft.keyResults.map((k) => k.weight)).toEqual([0.3, 0.25, 0.25, 0.2])
      expect(draft.keyResults.reduce((sum, k) => sum + k.weight, 0)).toBeCloseTo(1, 5)
    } finally {
      store.close()
    }
  })

  it('可挂车项目草案：GMV 日均兜底 500、发布目标取计划、ROAS 只在有花费快照时提出', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store, 'selling')
      const preview: PlanPreview = {
        previewToken: 'plan_test',
        projectId,
        prompt: '挂车放量',
        scope: {},
        summary: '',
        items: [
          {
            key: 'p1', title: '发布 1', deliverable: '', description: '', taskType: 'publish',
            agentRole: 'channel_tiktok', accountTrackId: accountId, accountName: 'a', accountStage: 'selling',
            skuId: null, skuCode: null, skills: [], estimatedCostUsd: 0, requiresHumanConfirm: true,
            humanConfirmNote: null, dependsOnKey: null, executorSupported: false
          },
          {
            key: 'p2', title: '发布 2', deliverable: '', description: '', taskType: 'publish',
            agentRole: 'channel_tiktok', accountTrackId: accountId, accountName: 'a', accountStage: 'selling',
            skuId: null, skuCode: null, skills: [], estimatedCostUsd: 0, requiresHumanConfirm: true,
            humanConfirmNote: null, dependsOnKey: null, executorSupported: false
          },
          {
            key: 'c1', title: '创意 1', deliverable: '', description: '', taskType: 'content',
            agentRole: 'creative', accountTrackId: accountId, accountName: 'a', accountStage: 'selling',
            skuId: null, skuCode: null, skills: [], estimatedCostUsd: 0.5, requiresHumanConfirm: false,
            humanConfirmNote: null, dependsOnKey: null, executorSupported: true
          }
        ],
        totalEstimatedCostUsd: 0.5,
        accountStageSnapshot: { [accountId]: 'selling' },
        warnings: [],
        okrDraft: null,
        createdAt: iso(D0)
      }

      const withoutAd = buildOkrDraft(store, projectId, '挂车放量', preview)
      expect(withoutAd.keyResults.length).toBe(3)
      const gmv = withoutAd.keyResults[0]
      expect(gmv.metric).toMatchObject({ kind: 'platform_metric', field: 'organic_gmv_usd', aggregate: 'daily_avg' })
      expect(gmv.target).toBe(500)
      const publish = withoutAd.keyResults.find((k) => k.metric.kind === 'publish_count')!
      expect(publish.target).toBe(2) // 计划里的发布任务数（p1、p2）
      expect(withoutAd.keyResults.some((k) => k.metric.kind === 'platform_metric' && k.metric.aggregate === 'roas')).toBe(false)
      // 成本 KR 不再提出；没有 ROAS 时权重 GMV 0.5 / 发布 0.3 / 护栏 0.2（合计 1）
      expect(withoutAd.keyResults.some((k) => k.metric.kind === 'cost_per_output')).toBe(false)
      expect(withoutAd.keyResults.map((k) => k.weight)).toEqual([0.5, 0.3, 0.2])

      // 有了广告花费快照之后才提付费 ROAS（基线计算的"今天"注入为快照之后）
      snap(store, accountId, null, 'v1', D1, { paidGmvUsd: 300, adSpendUsd: 100 })
      const withAd = buildOkrDraft(store, projectId, '挂车放量', preview, D2)
      expect(withAd.keyResults.length).toBe(4)
      const roas = withAd.keyResults.find((k) => k.metric.aggregate === 'roas')!
      expect(roas.direction).toBe('higher')
      expect(roas.target).toBe(2.5)
      expect(withAd.keyResults.some((k) => k.metric.kind === 'cost_per_output')).toBe(false)
      // 有 ROAS 时权重 GMV 0.4 / 发布 0.25 / 护栏 0.15 / ROAS 0.2（合计 1）
      expect(withAd.keyResults.map((k) => k.weight)).toEqual([0.4, 0.25, 0.15, 0.2])
    } finally {
      store.close()
    }
  })
})

// ==================== OKR 运行时 ====================

function simpleDraft(title = '测试周期目标'): OkrDraft {
  return {
    objectiveTitle: title,
    cycleDays: 30,
    keyResults: [
      {
        title: '粉丝总数',
        metric: { kind: 'platform_metric', field: 'followers', aggregate: 'latest' },
        direction: 'higher',
        baseline: 0,
        target: 1000,
        unit: '粉',
        dataSource: '平台后台粉丝快照',
        weight: 0.6
      },
      {
        title: '发布条数',
        metric: { kind: 'publish_count' },
        direction: 'higher',
        baseline: 0,
        target: 10,
        unit: '条',
        dataSource: '发布登记记录',
        weight: 0.4
      }
    ]
  }
}

function makeService(store: AdeStore, atMs = D0_MS) {
  const posted: Array<{
    kind: string
    text: string
    retrospectiveId: string | null
    actionTypes: string[]
  }> = []
  let current = atMs
  const okr = createOkrRuntime({
    store,
    postMessage: (input) => {
      const message = store.createBotMessage({
        projectId: input.projectId,
        role: 'bot',
        kind: input.kind,
        text: input.text,
        actions: input.actions ?? [],
        retrospectiveId: input.retrospectiveId ?? null
      })
      posted.push({
        kind: input.kind,
        text: input.text,
        retrospectiveId: input.retrospectiveId ?? null,
        actionTypes: (input.actions ?? []).map((a) => a.type)
      })
      return message
    },
    now: () => new Date(current)
  })
  return {
    okr,
    posted,
    setNow: (ms: number) => {
      current = ms
    }
  }
}

describe('OKR 运行时', () => {
  it('setObjective：重复创建抛错；草案缺数据来源拒绝写入', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { okr } = makeService(store)
      // 先验证缺数据来源的草案会被整体拒绝（不会留下半截周期）
      const badDraft = simpleDraft()
      badDraft.keyResults[0].dataSource = ''
      expect(() => createObjectiveFromDraft(store, projectId, badDraft, 'ceo', new Date(D0_MS))).toThrow(
        '没有数据来源'
      )
      expect(store.getActiveObjective(projectId)).toBeNull()

      const objective = okr.setObjective(projectId, simpleDraft(), 'ceo')
      expect(objective.cycleStart).toBe(D0)
      expect(objective.cycleEnd).toBe('2027-01-10')
      expect(store.listKeyResults(objective.id)).toHaveLength(2)

      expect(() => okr.setObjective(projectId, simpleDraft('第二个'), 'ceo')).toThrow('已有进行中的周期')
    } finally {
      store.close()
    }
  })

  it('recordMetric：校验非负，完播率百分数按 0-1 解释并换算', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const { okr } = makeService(store)

      const snapshot = okr.recordMetric({
        projectId,
        accountTrackId: accountId,
        followers: 120,
        completionRate: 25
      })
      expect(snapshot.completionRate).toBe(0.25)
      const exact = okr.recordMetric({ projectId, accountTrackId: accountId, completionRate: 0.35 })
      expect(exact.completionRate).toBe(0.35)

      expect(() => okr.recordMetric({ projectId, accountTrackId: accountId, views: -5 })).toThrow('不能为负数')
      expect(() => okr.recordMetric({ projectId, accountTrackId: accountId, completionRate: -1 })).toThrow('不能为负数')
      expect(() => okr.recordMetric({ projectId, accountTrackId: accountId, completionRate: 150 })).toThrow('完播率超出')
      expect(() => okr.recordMetric({ projectId, accountTrackId: 'acct_missing', followers: 1 })).toThrow('不存在')
    } finally {
      store.close()
    }
  })

  it('evaluate：按口径评分并落证据；无数据 KR 分数为 null', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const { okr } = makeService(store)
      const objective = okr.setObjective(projectId, simpleDraft(), 'ceo')
      snap(store, accountId, null, null, D0, { followers: 500 })

      const evaluations = okr.evaluate(objective.id)
      expect(evaluations).toHaveLength(2)
      const followersEval = evaluations.find((e) => e.keyResultId === store.listKeyResults(objective.id)[0].id)!
      expect(followersEval.actual).toBe(500)
      expect(followersEval.score).toBe(0.5)
      expect(followersEval.evidence.recomputable).toBe(true)
      expect(followersEval.evidence.inputs.sum).toBe(500)

      const publishEval = evaluations.find((e) => e.keyResultId === store.listKeyResults(objective.id)[1].id)!
      // publish_count 没有记录是确定的 0：actual 0 → 得分 0
      expect(publishEval.actual).toBe(0)
      expect(publishEval.score).toBe(0)
    } finally {
      store.close()
    }
  })

  it('下一周期草案：过难的目标下调 30%，但不会落到新基线的另一侧', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const { okr } = makeService(store)
      const followersOnly = (): OkrDraft => {
        const draft = simpleDraft()
        draft.keyResults = [draft.keyResults[0]]
        return draft
      }

      // 基线 0 → 目标 1000，实际 320：得分 0.32（过难）→ 目标下调到 700，基线换成本期实际值
      const first = okr.setObjective(projectId, followersOnly(), 'ceo')
      snap(store, accountId, null, null, D0, { followers: 320 })
      okr.evaluate(first.id)
      const lowered = okr.closeCycle(first.id).report.nextCycleDraft!.keyResults[0]
      expect(lowered).toMatchObject({ baseline: 320, target: 700 })

      // 基线 600 → 目标 1000，实际 759：得分同样过难，但 700 已经不高于实际值，这时沿用原目标
      // （快照沿用同一个分组，latest 取后录入的 759）
      const raised = followersOnly()
      raised.keyResults[0] = { ...raised.keyResults[0], baseline: 600, target: 1000 }
      const second = okr.setObjective(projectId, raised, 'ceo')
      snap(store, accountId, null, null, D1, { followers: 759 })
      okr.evaluate(second.id)
      const kept = okr.closeCycle(second.id).report.nextCycleDraft!.keyResults[0]
      expect(kept).toMatchObject({ baseline: 759, target: 1000 })
    } finally {
      store.close()
    }
  })

  it('下一周期草案：过易的目标收紧到比实际值更进一层；越低越好的指标松紧方向相反', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const { okr } = makeService(store)
      const nextTargetOf = (kr: OkrDraftKr): { baseline: number; target: number } => {
        const objective = okr.setObjective(
          projectId,
          { objectiveTitle: '下一周期目标调整', cycleDays: 30, keyResults: [kr] },
          'ceo'
        )
        okr.evaluate(objective.id)
        const next = okr.closeCycle(objective.id).report.nextCycleDraft!.keyResults[0]
        return { baseline: next.baseline, target: next.target }
      }
      const followers: OkrDraftKr = {
        title: '粉丝总数',
        metric: { kind: 'platform_metric', field: 'followers', aggregate: 'latest' },
        direction: 'higher',
        baseline: 0,
        target: 1000,
        unit: '粉',
        dataSource: '平台后台粉丝快照',
        weight: 1
      }
      const adSpend: OkrDraftKr = {
        title: '广告花费',
        metric: { kind: 'platform_metric', field: 'ad_spend_usd', aggregate: 'latest' },
        direction: 'lower',
        baseline: 20,
        target: 10,
        unit: 'USD',
        dataSource: '平台后台花费快照',
        weight: 1
      }

      // 越高越好、过易（2000 ≥ 1.5 × 1000）：目标要比实际值再高 30%，不能只是 1300（开局即达成）
      snap(store, accountId, null, null, D0, { followers: 2000 })
      expect(nextTargetOf(followers)).toEqual({ baseline: 2000, target: 2600 })

      // 越低越好、没达标（花了 50）：下一周期要放宽到 13，不是收紧到 7
      snap(store, accountId, null, 'v1', D1, { adSpendUsd: 50 })
      expect(nextTargetOf(adSpend)).toEqual({ baseline: 50, target: 13 })

      // 越低越好、过易（只花了 3）：收紧到比实际值低 30%
      snap(store, accountId, null, 'v1', D2, { adSpendUsd: 3 })
      expect(nextTargetOf(adSpend)).toEqual({ baseline: 3, target: 2.1 })
    } finally {
      store.close()
    }
  })

  it('复盘的技能建议：完播率这条越线达标后，不再同时建议强化前 3 秒钩子', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const { okr } = makeService(store)
      const completionDraft = (): OkrDraft => ({
        objectiveTitle: '完播率周期',
        cycleDays: 30,
        keyResults: [
          {
            title: '平均完播率',
            metric: { kind: 'platform_metric', field: 'completion_rate', aggregate: 'avg', scale: 100 },
            direction: 'higher',
            baseline: 0,
            target: 30,
            unit: '%',
            dataSource: '平台创作者后台完播率快照',
            weight: 1
          }
        ]
      })

      // 28% 对目标 30%：得分 0.93，经验里是做得最好的一条，不能再给改进建议
      const nearly = okr.setObjective(projectId, completionDraft(), 'ceo')
      snap(store, accountId, null, "v1", D0, { completionRate: 0.28 })
      okr.evaluate(nearly.id)
      const nearlyReport = okr.closeCycle(nearly.id).report
      expect(nearlyReport.lessons.join('\n')).toContain('达成最好')
      expect(nearlyReport.lessons.join('\n')).not.toContain('主要短板')
      expect(nearlyReport.skillRevisionProposals.join('\n')).not.toContain('前 3 秒钩子')

      // 20%：得分 0.67 没越线，这时才提建议，并写明低于目标多少
      const low = okr.setObjective(projectId, completionDraft(), 'ceo')
      snap(store, accountId, null, "v1", D1, { completionRate: 0.2 })
      okr.evaluate(low.id)
      const lowReport = okr.closeCycle(low.id).report
      expect(lowReport.skillRevisionProposals.join('\n')).toContain(
        '本周期平均完播率 20.0%，低于目标 30%'
      )
    } finally {
      store.close()
    }
  })

  it('既有周期里的单条成本 KR：没有真实成本时评分为无数据，记了花费才有数字，复盘照常生成', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const svc = makeService(store)
      const draft = simpleDraft()
      draft.keyResults.push({
        title: '单条成片制作成本',
        metric: { kind: 'cost_per_output', agentRole: 'creative', taskType: 'content' },
        direction: 'lower',
        baseline: 0.8,
        target: 0.6,
        unit: 'USD/条',
        dataSource: '成本台账（cost_entries）合计 ÷ 窗口内完成的创意任务数',
        weight: 0.2
      })
      const objective = svc.okr.setObjective(projectId, draft, 'ceo')
      snap(store, accountId, null, null, D0, { followers: 500 })
      const costKrId = store.listKeyResults(objective.id)[2].id

      // 没有真实成本记录：actual / score 都是 null（不能按 0 成本给满分），其余 KR 照常评分
      const evaluations = svc.okr.evaluate(objective.id)
      expect(evaluations).toHaveLength(3)
      const noCost = evaluations.find((e) => e.keyResultId === costKrId)!
      expect(noCost.actual).toBeNull()
      expect(noCost.score).toBeNull()

      // 记一笔真实花费（台账与任务完成时间都落在窗口内）后再评：这条 KR 才有数字
      const task = store.createTask({ projectId, taskType: 'content', agentRole: 'creative', title: '创意 1' })
      markTaskDone(store, task.id, D2)
      store.recordCost({ projectId, taskId: task.id, provider: 'x', model: 'y', amountUsd: 0.3 })
      store.db.prepare('UPDATE cost_entries SET created_at = ?').run(iso(D2))
      svc.setNow(Date.parse('2026-12-14T10:00:00.000Z'))
      const withCost = svc.okr.evaluate(objective.id).find((e) => e.keyResultId === costKrId)!
      expect(withCost.actual).toBe(0.3)
      expect(withCost.score).not.toBeNull()

      // 带成本 KR 的旧周期照常出期末评分与复盘，不崩
      svc.setNow(Date.parse('2027-01-13T10:00:00.000Z'))
      const retro = svc.okr.closeCycle(objective.id)
      expect(retro.report.keyResults).toHaveLength(3)
      expect(retro.report.nextCycleDraft!.keyResults).toHaveLength(3)
    } finally {
      store.close()
    }
  })

  it('周报花费行：没有真实成本台账时如实说暂无数据，记了花费才显示金额并核对月预算', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const svc = makeService(store)
      svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      snap(store, accountId, null, null, D0, { followers: 400 })

      svc.setNow(Date.parse('2026-12-19T10:00:00.000Z'))
      const first = svc.okr.runDueChecks(projectId)
      expect(first.kind).toBe('weekly')
      expect(first.message?.text).toContain('- 本期花费：暂无真实用量数据，未与月预算 $500.00 核对')
      expect(first.message?.text).not.toContain('本期花费 $0.00')

      // 记一笔真实花费（台账时间落在周期内）后，周报按台账金额与月预算核对
      const task = store.createTask({ projectId, taskType: 'content', agentRole: 'creative', title: '创意 1' })
      store.recordCost({ projectId, taskId: task.id, provider: 'x', model: 'y', amountUsd: 1.5 })
      store.db.prepare('UPDATE cost_entries SET created_at = ?').run(iso(D3))

      svc.setNow(Date.parse('2026-12-26T10:00:01.000Z'))
      const second = svc.okr.runDueChecks(projectId)
      expect(second.kind).toBe('weekly')
      expect(second.message?.text).toContain('- 本期花费 $1.50，对比项目月预算 $500.00（已用 0.3%）')
    } finally {
      store.close()
    }
  })

  it('复盘的工作流成本行：没有真实成本台账时如实说暂无数据，记了花费才显示金额', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const svc = makeService(store)
      const objective = svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      const task = store.createTask({ projectId, taskType: 'content', agentRole: 'creative', title: '创意 1' })
      markTaskDone(store, task.id, D1)
      svc.okr.evaluate(objective.id)

      const retro = svc.okr.closeCycle(objective.id)
      const workflow = retro.report.workflow.lines.join('\n')
      expect(workflow).toContain('成本：暂无真实用量数据')
      expect(workflow).not.toContain('成本 $0.00')

      // 记一笔真实花费（台账时间落在周期内）后，工作流按台账显示该角色的成本
      store.recordCost({ projectId, taskId: task.id, provider: 'x', model: 'y', amountUsd: 2 })
      store.db.prepare('UPDATE cost_entries SET created_at = ?').run(iso(D2))
      const regenerated = svc.okr.closeCycle(objective.id)
      expect(regenerated.report.workflow.lines.join('\n')).toContain('成本 $2.00')
    } finally {
      store.close()
    }
  })

  it('updateKeyResult：无备注报错；有备注时更新并写审计（改前改后留痕）', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { okr } = makeService(store)
      const objective = okr.setObjective(projectId, simpleDraft(), 'ceo')
      const kr = store.listKeyResults(objective.id)[0]

      expect(() => okr.updateKeyResult({ keyResultId: kr.id, target: 1200, note: '   ' })).toThrow('必须填写原因')
      const updated = okr.updateKeyResult({ keyResultId: kr.id, target: 1200, note: '粉丝基数比预期高' })
      expect(updated.target).toBe(1200)

      const audit = store.listAuditLogs(projectId, 50).find((l) => l.action === 'okr.kr_updated')
      expect(audit).toBeTruthy()
      expect(audit!.actor).toBe('ceo')
      expect(JSON.parse(audit!.beforeJson!)).toMatchObject({ target: 1000 })
      expect(JSON.parse(audit!.afterJson!)).toMatchObject({ target: 1200 })
    } finally {
      store.close()
    }
  })

  it('runDueChecks：开满 7 天发周报，同一到期点重复调用不重发，7 天后周期内再发', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const svc = makeService(store)
      svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      snap(store, accountId, null, null, D0, { followers: 400 })

      // 第 4 天：不到期
      svc.setNow(Date.parse('2026-12-16T10:00:00.000Z'))
      expect(svc.okr.runDueChecks(projectId).kind).toBe('none')

      // 第 7 天：首次周报到期
      svc.setNow(Date.parse('2026-12-19T10:00:00.000Z'))
      const first = svc.okr.runDueChecks(projectId)
      expect(first.kind).toBe('weekly')
      expect(first.message?.kind).toBe('report')
      expect(first.message?.text).toContain('【周报】')
      expect(first.message?.text).toContain('周期第 8 / 30 天')
      const reportCount = svc.posted.length

      // 同一到期点重复调用：幂等
      expect(svc.okr.runDueChecks(projectId).kind).toBe('none')
      expect(svc.posted.length).toBe(reportCount)

      // 满 7 天后再次到期（中间粉丝涨到 800，周报里应体现进步）
      snap(store, accountId, null, null, '2026-12-20', { followers: 800 })
      svc.setNow(Date.parse('2026-12-26T10:00:01.000Z'))
      const second = svc.okr.runDueChecks(projectId)
      expect(second.kind).toBe('weekly')
      expect(svc.posted.length).toBe(reportCount + 1)
      expect(svc.posted[svc.posted.length - 1].text).toContain('较上次周评分 +0.40')
    } finally {
      store.close()
    }
  })

  it('周期结束自动出期末评分、复盘（pending）和对话里的复盘卡片', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId, skuId } = setupProject(store)
      const svc = makeService(store)
      const objective = svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      snap(store, accountId, null, null, D0, { followers: 800 })

      // 今天已超过 cycle_end（2027-01-10）
      svc.setNow(Date.parse('2027-01-13T10:00:00.000Z'))
      const result = svc.okr.runDueChecks(projectId)
      expect(result.kind).toBe('closed')

      const closed = store.getObjective(objective.id)!
      expect(closed.status).toBe('closed')
      expect(closed.closedAt).toBeTruthy()

      const evaluations = store.listKrEvaluations(objective.id, 'cycle_end')
      expect(evaluations).toHaveLength(2)

      const retros = store.listRetrospectives(objective.id)
      expect(retros).toHaveLength(1)
      expect(retros[0].reviewStatus).toBe('pending')
      expect(retros[0].report.keyResults).toHaveLength(2)
      expect(retros[0].report.lessons.length).toBeGreaterThanOrEqual(2)
      expect(retros[0].report.nextCycleDraft).not.toBeNull()
      expect(retros[0].report.nextCycleDraft!.keyResults.length).toBe(2)

      const card = svc.posted[svc.posted.length - 1]
      expect(card.kind).toBe('retro')
      expect(card.retrospectiveId).toBe(retros[0].id)
      expect(card.actionTypes).toEqual(['approve_retro', 'reject_retro'])
      expect(card.text).toContain('【周期复盘】')

      // 周期已结束后再跑到点检查：无事可做
      expect(svc.okr.runDueChecks(projectId).kind).toBe('none')
    } finally {
      store.close()
    }
  })

  it('closeCycle 对已结束周期再次调用 = 重新生成复盘（CEO 退回后的路径）', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const svc = makeService(store)
      const objective = svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      svc.setNow(Date.parse('2027-01-13T10:00:00.000Z'))
      svc.okr.runDueChecks(projectId)
      const before = store.listRetrospectives(objective.id).length

      const regenerated = svc.okr.closeCycle(objective.id)
      expect(regenerated.reviewStatus).toBe('pending')
      expect(store.listRetrospectives(objective.id)).toHaveLength(before + 1)
      expect(svc.posted.filter((p) => p.kind === 'retro')).toHaveLength(before + 1)
    } finally {
      store.close()
    }
  })

  it('确认复盘写入项目记忆（幂等）；退回保存备注', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const svc = makeService(store)
      const objective = svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      svc.setNow(Date.parse('2027-01-13T10:00:00.000Z'))
      const retro = svc.okr.closeCycle(objective.id)

      const approved = svc.okr.approveRetro(retro.id, '同意')
      expect(approved.reviewStatus).toBe('approved')
      expect(approved.reviewedAt).toBeTruthy()
      const memory = store.listProjectMemory(projectId)
      expect(memory.length).toBe(retro.report.lessons.length)
      expect(memory.every((m) => m.sourceRetrospectiveId === retro.id)).toBe(true)

      // 重复确认：不重复写记忆
      svc.okr.approveRetro(retro.id)
      expect(store.listProjectMemory(projectId)).toHaveLength(memory.length)

      // 第二份复盘退回：备注落库
      const retro2 = svc.okr.closeCycle(objective.id)
      const rejected = svc.okr.rejectRetro(retro2.id, '归因粒度不够')
      expect(rejected.reviewStatus).toBe('rejected')
      expect(rejected.reviewNote).toBe('归因粒度不够')
      const audit = store.listAuditLogs(projectId, 50).find((l) => l.action === 'okr.retro_rejected')
      expect(audit).toBeTruthy()
    } finally {
      store.close()
    }
  })

  it('getOverview：进行中的周期优先；结束后取最近一个已结束的', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const svc = makeService(store)
      expect(svc.okr.getOverview(projectId).objective).toBeNull()

      const objective = svc.okr.setObjective(projectId, simpleDraft(), 'ceo')
      const overview = svc.okr.getOverview(projectId)
      expect(overview.objective?.id).toBe(objective.id)
      expect(overview.keyResults).toHaveLength(2)
      expect(overview.retrospectives).toHaveLength(0)

      svc.setNow(Date.parse('2027-01-13T10:00:00.000Z'))
      const retro = svc.okr.closeCycle(objective.id)
      svc.okr.approveRetro(retro.id)

      const after = svc.okr.getOverview(projectId)
      expect(after.objective?.status).toBe('closed')
      expect(after.latestEvaluations.length).toBeGreaterThan(0)
      expect(after.retrospectives).toHaveLength(1)
      expect(after.memory.length).toBe(retro.report.lessons.length)
    } finally {
      store.close()
    }
  })
})
