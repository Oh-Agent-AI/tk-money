import type { KrPlatformField, RetroSection } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { platformObservation } from './platform-observations'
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
  channel_discourse: 'Discourse 渠道',
  growth_analyst: '增长分析'
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

/** 复盘采用与 KR 相同的粒度和统计窗口，缺数据按未知展示。 */
export function buildAttribution(store: AdeStore, input: RetroInput): RetroSection {
  const projectId = input.objective.projectId
  const window = { start: input.objective.cycleStart, end: input.objective.cycleEnd }
  const lines: string[] = []
  const observed = (field: KrPlatformField, filters: { accountTrackId?: string; skuId?: string }) =>
    platformObservation(store, projectId, { ...filters, field, aggregate: 'latest' }, { window }).actual
  const shown = (amount: number | null) => amount == null ? '未知' : String(round(amount))
  const usd = (amount: number | null) => amount == null ? '未知' : formatUsd(amount)
  for (const account of store.listAccountTracks(projectId)) {
    const scope = { accountTrackId: account.id }
    const followers = observed('followers', scope)
    const views = observed('views', scope)
    const organic = observed('organic_gmv_usd', scope)
    const paid = observed('paid_gmv_usd', scope)
    const spend = observed('ad_spend_usd', scope)
    if ([followers, views, organic, paid, spend].some((value) => value != null)) {
      lines.push(`账号「${account.name}」：粉丝 ${shown(followers)}、播放 ${shown(views)}、自然流 GMV ${usd(organic)}、付费 GMV ${usd(paid)}（花费 ${usd(spend)}）`)
    }
  }
  for (const sku of store.listSkus(projectId)) {
    const scope = { skuId: sku.id }
    const organic = observed('organic_gmv_usd', scope)
    const paid = observed('paid_gmv_usd', scope)
    const spend = observed('ad_spend_usd', scope)
    if ([organic, paid, spend].some((value) => value != null)) {
      lines.push(`SKU「${sku.code}」：自然流 GMV ${usd(organic)}、付费 GMV ${usd(paid)}（花费 ${usd(spend)}）`)
    }
  }
  if (!lines.length) lines.push('周期内没有可按同口径汇总的平台数据，请补录平台数据或周期基线。')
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
        `SELECT agent_role, started_at, finished_at FROM agent_runs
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
    finishedAt: new Date(String(r.finished_at)).getTime()
  }))
  const durationByRole = new Map<string, number[]>()
  for (const run of runs) {
    if (Number.isNaN(run.startedAt) || Number.isNaN(run.finishedAt)) continue
    const minutes = Math.max(0, (run.finishedAt - run.startedAt) / 60000)
    const list = durationByRole.get(run.role) ?? []
    list.push(minutes)
    durationByRole.set(run.role, list)
  }

  const costRows = store.db.prepare(
    `SELECT t.agent_role AS role, COUNT(ce.amount_usd) AS known, SUM(ce.amount_usd) AS paid_usd,
       COUNT(*) - COUNT(ce.amount_usd) AS pending
     FROM cost_entries ce JOIN tasks t ON t.id = ce.task_id
     WHERE ce.project_id = ? AND ce.category = 'production'
       AND substr(COALESCE(ce.occurred_at, ce.created_at), 1, 10) BETWEEN ? AND ?
     GROUP BY t.agent_role`
  ).all(input.objective.projectId, input.objective.cycleStart, input.objective.cycleEnd)
  const costByRole = new Map(costRows.map((row) => [String(row.role), row]))
  const stageStats: Array<{ role: string; trouble: number; text: string }> = []
  for (const [role, list] of byRole) {
    const failed = list.filter((t) => t.status === 'failed').length
    const pending = list.filter((t) => t.status === 'needs_you' || t.status === 'review').length
    const durations = durationByRole.get(role) ?? []
    const avgMinutes =
      durations.length > 0
        ? round(durations.reduce((s, m) => s + m, 0) / durations.length, 1)
        : null
    const cost = costByRole.get(role)
    const known = Number(cost?.known ?? 0)
    const pendingCosts = Number(cost?.pending ?? 0)
    const costText = (known > 0 ? `，已登记成本 ${formatUsd(Number(cost?.paid_usd))}` : '，成本：暂无真实用量数据') +
      (pendingCosts > 0 ? `，另有 ${pendingCosts} 条待对账` : '')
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
