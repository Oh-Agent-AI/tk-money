import type { MetricSnapshot, RetroSection } from '../../shared/contracts'
import { listMetricSnapshots } from '../db/metrics'
import type { AdeStore } from '../db/store'
import { latestPerGroup } from './metrics'
import type { RetroInput } from './retro'

// ==================== 复盘的归因与工作流两节 ====================

export const ROLE_LABELS: Record<string, string> = {
  coordinator: '协调',
  research: '研究',
  creative: '创意',
  compliance: '合规',
  channel_tiktok: 'TikTok 渠道',
  channel_youtube: 'YouTube 渠道',
  channel_x: 'X 渠道',
  channel_xiaohongshu: '小红书渠道',
  growth_analyst: '增长分析'
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

interface PlatformTotals {
  followers: number
  views: number
  clicks: number
  organicGmvUsd: number
  paidGmvUsd: number
  adSpendUsd: number
}

const EMPTY_TOTALS: PlatformTotals = {
  followers: 0,
  views: 0,
  clicks: 0,
  organicGmvUsd: 0,
  paidGmvUsd: 0,
  adSpendUsd: 0
}

function sumTotals(
  snaps: Array<Pick<MetricSnapshot, 'followers' | 'views' | 'clicks' | 'organicGmvUsd' | 'paidGmvUsd' | 'adSpendUsd'>>
): PlatformTotals {
  return snaps.reduce<PlatformTotals>(
    (acc, s) => ({
      followers: acc.followers + s.followers,
      views: acc.views + s.views,
      clicks: acc.clicks + s.clicks,
      organicGmvUsd: acc.organicGmvUsd + s.organicGmvUsd,
      paidGmvUsd: acc.paidGmvUsd + s.paidGmvUsd,
      adSpendUsd: acc.adSpendUsd + s.adSpendUsd
    }),
    { ...EMPTY_TOTALS }
  )
}

/** 结果归因：按账号 / SKU 汇总平台指标，指出谁贡献了结果 */
export function buildAttribution(store: AdeStore, input: RetroInput): RetroSection {
  const lines: string[] = []
  const accountTracks = store.listAccountTracks(input.objective.projectId)
  const snapshots = store.listMetricSnapshots({
    accountTrackIds: accountTracks.map((a) => a.id),
    start: input.objective.cycleStart,
    end: input.objective.cycleEnd
  })

  if (snapshots.length === 0) {
    return {
      heading: '结果归因',
      lines: ['周期内没有平台指标快照，无法归因；请按各 KR 的数据来源人工录入平台后台数据。']
    }
  }

  const latest = latestPerGroup(snapshots)

  // 按账号汇总
  const byAccount = new Map<string, MetricSnapshot[]>()
  const accountNameById = new Map(accountTracks.map((a) => [a.id, a.name]))
  for (const snap of latest) {
    const list = byAccount.get(snap.accountTrackId) ?? []
    list.push(snap)
    byAccount.set(snap.accountTrackId, list)
  }
  for (const [accountId, snaps] of byAccount) {
    const t = sumTotals(snaps)
    lines.push(
      `账号「${accountNameById.get(accountId) ?? accountId}」：粉丝 ${round(t.followers)}、播放 ${round(t.views)}、自然流 GMV ${formatUsd(t.organicGmvUsd)}、付费 GMV ${formatUsd(t.paidGmvUsd)}（花费 ${formatUsd(t.adSpendUsd)}）`
    )
  }

  // 按 SKU 汇总（快照可能不关联 SKU）
  const bySku = new Map<string, MetricSnapshot[]>()
  const skuCodeById = new Map(store.listSkus(input.objective.projectId).map((s) => [s.id, s.code]))
  for (const snap of latest) {
    if (snap.skuId == null) continue
    const list = bySku.get(snap.skuId) ?? []
    list.push(snap)
    bySku.set(snap.skuId, list)
  }
  for (const [skuId, snaps] of bySku) {
    const t = sumTotals(snaps)
    lines.push(
      `SKU「${skuCodeById.get(skuId) ?? skuId}」：自然流 GMV ${formatUsd(t.organicGmvUsd)}、付费 GMV ${formatUsd(t.paidGmvUsd)}（花费 ${formatUsd(t.adSpendUsd)}）`
    )
  }

  // 结论：按 GMV 找主要贡献者，没有 GMV 数据就按播放找
  let topLine: string | null = null
  const gmvEntries = [...byAccount.entries()].map(
    ([id, snaps]) => ({ id, gmv: sumTotals(snaps).organicGmvUsd + sumTotals(snaps).paidGmvUsd })
  )
  const totalGmv = gmvEntries.reduce((sum, e) => sum + e.gmv, 0)
  if (totalGmv > 0) {
    const top = gmvEntries.reduce((max, e) => (e.gmv > max.gmv ? e : max), gmvEntries[0])
    const pct = Math.round((top.gmv / totalGmv) * 100)
    topLine = `GMV 主要来自账号「${accountNameById.get(top.id) ?? top.id}」（占 ${pct}%）。`
  } else {
    const viewEntries = [...byAccount.entries()].map(([id, snaps]) => ({
      id,
      views: sumTotals(snaps).views
    }))
    const totalViews = viewEntries.reduce((sum, e) => sum + e.views, 0)
    if (totalViews > 0) {
      const top = viewEntries.reduce((max, e) => (e.views > max.views ? e : max), viewEntries[0])
      const pct = Math.round((top.views / totalViews) * 100)
      topLine = `周期内没有 GMV 数据；播放主要来自账号「${accountNameById.get(top.id) ?? top.id}」（占 ${pct}%）。`
    }
  }
  if (topLine) lines.push(topLine)

  return { heading: '结果归因', lines }
}

/** 工作流设计：按任务角色统计任务数、失败与待处理数、平均耗时、成本 */
export function buildWorkflow(store: AdeStore, input: RetroInput): RetroSection {
  const lines: string[] = []
  const tasks = store.listTasks(input.objective.projectId).filter(
    (t) =>
      t.createdAt.slice(0, 10) >= input.objective.cycleStart &&
      t.createdAt.slice(0, 10) <= input.objective.cycleEnd
  )

  if (tasks.length === 0) {
    return { heading: '工作流设计', lines: ['周期内没有创建任务，无工作流数据可复盘。'] }
  }

  const byRole = new Map<string, typeof tasks>()
  for (const task of tasks) {
    const list = byRole.get(task.agentRole) ?? []
    list.push(task)
    byRole.set(task.agentRole, list)
  }

  // 平均耗时取该角色 agent_runs 的 started_at / finished_at（仅统计已结束的运行）
  const runs = (
    store.db
      .prepare(
        `SELECT agent_role, started_at, finished_at, cost_usd FROM agent_runs
         WHERE project_id = ?
           AND substr(started_at, 1, 10) >= ? AND substr(started_at, 1, 10) <= ?
           AND finished_at IS NOT NULL`
      )
      .all(
        input.objective.projectId,
        input.objective.cycleStart,
        input.objective.cycleEnd
      ) as Array<Record<string, unknown>>
  ).map((r) => ({
    role: String(r.agent_role),
    startedAt: new Date(String(r.started_at)).getTime(),
    finishedAt: new Date(String(r.finished_at)).getTime(),
    costUsd: Number(r.cost_usd ?? 0)
  }))
  const durationByRole = new Map<string, number[]>()
  const costByRole = new Map<string, number>()
  for (const run of runs) {
    if (Number.isNaN(run.startedAt) || Number.isNaN(run.finishedAt)) continue
    const minutes = Math.max(0, (run.finishedAt - run.startedAt) / 60000)
    const list = durationByRole.get(run.role) ?? []
    list.push(minutes)
    durationByRole.set(run.role, list)
    costByRole.set(run.role, (costByRole.get(run.role) ?? 0) + run.costUsd)
  }

  // 成本只认真实台账（cost_entries）：系统不把计划估价记成花费，
  // 没有台账时不能按角色显示成本 $0.00，必须如实说没有数据
  const hasCostEntries =
    Number(
      (
        store.db
          .prepare('SELECT COUNT(*) AS cnt FROM cost_entries WHERE project_id = ?')
          .get(input.objective.projectId) as Record<string, unknown>
      ).cnt ?? 0
    ) > 0

  const stageStats: Array<{ role: string; trouble: number; text: string }> = []
  for (const [role, list] of byRole) {
    const failed = list.filter((t) => t.status === 'failed').length
    const pending = list.filter((t) => t.status === 'needs_you' || t.status === 'review').length
    const durations = durationByRole.get(role) ?? []
    const avgMinutes =
      durations.length > 0
        ? round(durations.reduce((s, m) => s + m, 0) / durations.length, 1)
        : null
    const costText = hasCostEntries
      ? `，成本 ${formatUsd(costByRole.get(role) ?? list.reduce((s, t) => s + t.actualCostUsd, 0))}`
      : '，成本：暂无真实用量数据'
    lines.push(
      `${ROLE_LABELS[role] ?? role}：任务 ${list.length}，失败 ${failed}，待处理 ${pending}，平均耗时 ${
        avgMinutes != null ? `${avgMinutes} 分钟` : '无运行记录'
      }${costText}`
    )
    stageStats.push({
      role,
      trouble: failed + pending,
      text: `${ROLE_LABELS[role] ?? role}（失败 ${failed}、待处理 ${pending}）`
    })
  }

  const worst = stageStats.reduce(
    (max, cur) => (cur.trouble > max.trouble ? cur : max),
    stageStats[0]
  )
  if (worst && worst.trouble > 0) {
    lines.push(`返工多 / 待处理最集中的阶段：${worst.text}，优先改进该环节的输入质量与依赖顺序。`)
  } else {
    lines.push('各阶段没有失败或待处理任务，流程运转顺畅。')
  }

  return { heading: '工作流设计', lines }
}
