import type { BotMessage, Task } from '../../shared/contracts'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { rowToAgentRun } from '../db/rows'
import type { AdeStore } from '../db/store'
import { appendBotMessage } from './messages'

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`
}

function describeTask(task: Task): string {
  const reason = task.blockedReason ?? task.errorMessage
  return `「${task.title}」${reason ? `：${reason}` : ''}`
}

export function buildStatusReport(store: AdeStore, projectId: string): BotMessage {
  const tasks = store.listTasks(projectId)
  const byStatus = new Map<string, number>()
  for (const task of tasks) {
    byStatus.set(task.status, (byStatus.get(task.status) ?? 0) + 1)
  }
  const count = (status: string): number => byStatus.get(status) ?? 0

  const lines: string[] = [`【项目进度报告】当前共 ${tasks.length} 项任务`]
  lines.push(
    `- 状态分布：待开始 ${count('todo')} · 进行中 ${count('running')} · 待验收 ${count(
      'review'
    )} · 待你处理 ${count('needs_you')} · 失败 ${count('failed')} · 已完成 ${count(
      'done'
    )} · 已取消 ${count('cancelled')}`
  )

  const humanTasks = tasks.filter((t) => t.status === 'needs_you' || t.status === 'failed')
  if (humanTasks.length > 0) {
    lines.push('- 需要你处理：')
    for (const task of humanTasks) {
      lines.push(`  - ${describeTask(task)}`)
    }
  } else {
    lines.push('- 需要你处理：无')
  }

  const reviewTasks = tasks.filter((t) => t.status === 'review')
  if (reviewTasks.length > 0) {
    lines.push('- 待验收：')
    for (const task of reviewTasks) {
      lines.push(`  - ${describeTask(task)}`)
    }
  }

  const pendingApprovals = store.listApprovals(projectId).filter((a) => a.status === 'pending')
  lines.push(
    `- 待审批：${pendingApprovals.length} 项${
      pendingApprovals.length > 0 ? `（${pendingApprovals.map((a) => a.title).join('、')}）` : ''
    }`
  )

  const recentRuns = (
    store.db
      .prepare(
        `SELECT * FROM agent_runs
         WHERE project_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT 3`
      )
      .all(projectId) as Array<Record<string, unknown>>
  ).map(rowToAgentRun)
  if (recentRuns.length > 0) {
    lines.push('- 最近执行：')
    for (const run of recentRuns) {
      const label = run.summary ?? run.errorMessage ?? run.status
      // 没有记下花费的运行不显示 $0.00：0 元和"没有数据"不是一回事
      const costText = run.costUsd != null && run.costUsd > 0 ? `（${formatUsd(run.costUsd)}）` : ''
      lines.push(`  - [${run.status}] ${run.agentRole}：${label}${costText}`)
    }
  } else {
    lines.push('- 最近执行：暂无执行记录')
  }

  // 花费只认真实台账（cost_entries）：系统不把计划估价记成花费，
  // 没有台账时必须如实说没有数据，不能显示成今日 $0.00 / 本月 $0.00
  const today = new Date().toISOString().slice(0, 10)
  const month = today.slice(0, 7) + '%'
  const booked = store.db.prepare(
    `SELECT COUNT(amount_usd) AS known,
       COUNT(CASE WHEN amount_usd IS NOT NULL AND substr(COALESCE(occurred_at, created_at), 1, 10) = ? THEN 1 END) AS daily,
       COUNT(*) - COUNT(amount_usd) AS pending
     FROM cost_entries WHERE project_id = ? AND category = 'production'
       AND COALESCE(occurred_at, created_at) LIKE ?`
  ).get(today, projectId, month) as Record<string, unknown>
  if (Number(booked.known) === 0) {
    lines.push('- 花费：暂无真实用量数据（系统不把计划估价记成花费）')
  } else {
    const daily = Number(booked.daily) ? formatUsd(store.getDailySpend({ projectId })) : '未知'
    lines.push(`- 花费：今日 ${daily} / 本月 ${formatUsd(store.getMonthlySpend({ projectId }))}`)
  }
  if (Number(booked.pending) > 0) lines.push(`- 本月另有 ${booked.pending} 条生产凭证金额未知或币种待折算。`)

  return appendBotMessage(store, { projectId, kind: 'report', text: lines.join('\n'), audience: 'control' })
}

export function projectTaskProgress(store: AdeStore, projectId: string) {
  const tasks = store.listTasks(projectId)
  const count = (status: Task['status']): number => tasks.filter((task) => task.status === status).length
  const blocked = tasks.filter((task) => Boolean(task.blockedReason)).length
  const unconfirmed = Boolean(store.db.prepare(
    `SELECT 1 FROM external_effect_operations
      WHERE project_id = ? AND status IN ('claimed', 'publishing', 'submitted', 'unknown') LIMIT 1`
  ).get(projectId)) || tasks.some((task) => Boolean(getTaskUnresolvedStopBlockReason(store, task)))
  return {
    total: tasks.length,
    done: count('done'),
    cancelled: count('cancelled'),
    todo: count('todo'),
    running: count('running'),
    review: count('review'),
    needsYou: count('needs_you'),
    failed: count('failed'),
    blocked,
    unconfirmed
  }
}

export function formatProjectTaskProgress(progress: ReturnType<typeof projectTaskProgress>): string {
  const { total, done, cancelled, todo, running, review, needsYou, failed, blocked, unconfirmed } = progress
  const counts = `任务共 ${total} 项 · 已完成 ${done} · 待开始 ${todo} · 进行中 ${running} · 待验收 ${review} · 待你处理 ${needsYou} · 失败 ${failed} · 已取消 ${cancelled} · 有阻塞 ${blocked}`
  return unconfirmed ? `${counts}。有执行结果待核实，请先对账。` : counts
}

export interface WorkflowReportSummary {
  completedCount: number
  humanItems: string[]
  waitingOnTasks: string[]
  stoppedEarlyReason?: string
}

export function buildWorkflowReport(
  store: AdeStore,
  projectId: string,
  summary: WorkflowReportSummary
): BotMessage {
  const progress = projectTaskProgress(store, projectId)
  // 标题只说本轮；计划整体状态（含往轮已取消的任务）放到收尾那一行
  const lines: string[] = [`【执行报告】本轮完成 ${summary.completedCount} 项任务`]
  if (summary.completedCount === 0) {
    lines[0] =
      summary.humanItems.length > 0
        ? `【执行报告】本轮有 ${summary.humanItems.length} 项任务需要你处理`
        : '【执行报告】本轮没有可执行的任务'
  }
  if (summary.stoppedEarlyReason) {
    lines.push(`- 提前停止：${summary.stoppedEarlyReason}`)
  }
  if (summary.humanItems.length > 0) {
    lines.push(`- 已在项目聊天生成 ${summary.humanItems.length} 张待处理卡片，请直接处理。`)
  }
  if (summary.waitingOnTasks.length > 0) {
    lines.push('- 等待前置条件：')
    for (const item of summary.waitingOnTasks) {
      lines.push(`  - ${item}`)
    }
  }
  lines.push(`- ${formatProjectTaskProgress(progress)}`)
  if (!summary.stoppedEarlyReason && !progress.unconfirmed && progress.blocked === 0 &&
      progress.total > 0 && progress.done === progress.total) {
    lines.push('- 本轮计划已全部完成。')
  }

  return appendBotMessage(store, { projectId, kind: 'report', text: lines.join('\n') })
}
