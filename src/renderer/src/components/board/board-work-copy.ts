import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { TASK_STATUS_META } from '@renderer/components/task-card/meta'
import type { TaskStatus } from '@shared/contracts'

const CONCISE_REASON_KINDS = new Set([
  'waiting_upstream',
  'quality_required',
  'stop_unverified',
  'waiting_candidate'
])
const CURRENT_TASK_STATUS_PATTERN = new RegExp(
  `(当前状态[：:]\\s*|当前\\s+)(${Object.keys(TASK_STATUS_META).join('|')})(?=\\s*(?:$|[，。；）)]))`,
  'g'
)

/** 卡片最多新增一行关键原因与一行计数（D5-D §2.1）。 */
export function boardWorkReasonText(summary: TaskBoardSummaryView | null | undefined): string | null {
  if (!summary || summary.primaryReason.kind === 'ready') return null
  const label = summary.primaryReason.label
  if (CONCISE_REASON_KINDS.has(summary.primaryReason.kind)) return label
  const detail = summary.primaryReason.detail?.trim()
  return detail ? `${label} · ${detail}` : label
}

export function boardTaskStatusText(status: TaskStatus | null): string {
  return status ? TASK_STATUS_META[status]?.label ?? status : '不存在'
}

export function boardWorkReasonDetailText(detail: string | null): string | null {
  return detail?.replace(
    CURRENT_TASK_STATUS_PATTERN,
    (_match, prefix: string, status: TaskStatus) => `${prefix}${boardTaskStatusText(status)}`
  ) ?? null
}

export function boardWorkCountText(summary: TaskBoardSummaryView | null | undefined): string | null {
  if (!summary) return null
  const parts: string[] = []
  if (summary.discussionCount > 0) parts.push(`讨论 ${summary.discussionCount}`)
  if (summary.handoffAvailable) parts.push('交接 1')
  if (summary.briefCount > 0) parts.push(`简报 ${summary.briefCount}`)
  if (summary.hasOpenIssues) parts.push('有未解决问题')
  return parts.length > 0 ? parts.join(' · ') : null
}

export function inputPortVersionLine(port: TaskBoardSummaryView['inputPorts'][number]): string {
  const planned = port.planned
    ? `计划 ${port.planned.versionNo != null ? `v${port.planned.versionNo}` : port.planned.artifactId}`
    : '计划 未指定'
  const actual = port.actual ? `实际 v${port.actual.versionNo}` : '实际 未知'
  const current = port.current ? `当前 v${port.current.versionNo}` : '当前 不可用'
  return `端口「${port.port}」：${planned} · ${actual} · ${current}${port.reason ? `（${port.reason}）` : ''}`
}
