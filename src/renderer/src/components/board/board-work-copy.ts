import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'

/** 卡片最多新增一行关键原因与一行计数（D5-D §2.1）。 */
export function boardWorkReasonText(summary: TaskBoardSummaryView | null | undefined): string | null {
  if (!summary) return null
  if (summary.primaryReason.kind === 'ready' && (summary.status === 'done' || summary.status === 'cancelled')) {
    return null
  }
  const label = summary.primaryReason.label
  const detail = summary.primaryReason.detail?.trim()
  return detail ? `${label} · ${detail}` : label
}

export function boardWorkCountText(summary: TaskBoardSummaryView | null | undefined): string | null {
  if (!summary) return null
  const parts: string[] = []
  if (summary.dependency.total > 0) parts.push(`上游 ${summary.dependency.satisfied}/${summary.dependency.total}`)
  if (summary.inputPorts.length > 0) parts.push(`输入 ${summary.inputPorts.length}`)
  if (summary.quality && summary.quality.requiredTotal > 0) {
    parts.push(`必需检查 ${summary.quality.requiredPassed}/${summary.quality.requiredTotal}`)
  }
  if (summary.discussionCount > 0) parts.push(`讨论 ${summary.discussionCount}`)
  if (summary.handoffAvailable) parts.push('交接 1')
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
