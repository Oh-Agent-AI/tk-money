import type { WorkBrief, WorkBriefIssueType } from '@shared/work-brief'

const OUTCOME_LABELS: Record<WorkBrief['outcome'], string> = {
  succeeded: '完成',
  failed: '失败',
  cancelled: '已取消',
  uncertain: '不确定'
}

const ISSUE_TYPE_LABELS: Record<WorkBriefIssueType, string> = {
  blocked: '阻塞',
  missing_input: '缺输入',
  tool_failure: '工具失败',
  quality: '质量',
  scope_change: '范围变化',
  other: '其它'
}

function durationText(durationMs: number | null): string | null {
  if (durationMs == null || !Number.isFinite(durationMs)) return null
  const seconds = Math.round(durationMs / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  return `${minutes} 分 ${seconds % 60} 秒`
}

function formatTime(timestamp: string | null): string | null {
  if (!timestamp) return null
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleString('zh-CN', { hour12: false })
}

/**
 * 任务卡时间线上的成员工作简报卡（规格 §2.4）：事实段与成员自述段在视觉上分开，
 * 自述明确标注「成员自述」；成本只在已知时显示，未知不显示数字；没有自述时写
 * 「这一轮成员没有留下自述」；管家附言单独一行标「管家附言」。
 */
export function WorkBriefCard({ brief, memberLabel, timestamp }: {
  brief: WorkBrief
  memberLabel?: string
  timestamp?: string
}) {
  const facts = brief.facts
  const duration = durationText(facts.durationMs)
  const timeLabel = timestamp ?? formatTime(brief.createdAt) ?? formatTime(facts.finishedAt)
  const report = brief.selfReport
  return (
    <div
      className="rounded-lg border border-border bg-panel p-2.5 space-y-1.5 text-xs"
      data-testid="work-brief-card"
      data-brief-outcome={brief.outcome}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[10px] font-semibold text-foreground">
          工作简报 · {memberLabel ?? '成员'}
          {timeLabel ? <span className="ml-1 font-normal text-fg-muted">{timeLabel}</span> : null}
        </span>
        <span
          className={`text-[10px] px-1.5 py-0.5 rounded border ${
            brief.outcome === 'succeeded'
              ? 'bg-success-surface text-success-fg border-success-fg/30'
              : brief.outcome === 'uncertain'
                ? 'bg-warning-surface text-warning-fg border-warning-fg/30'
                : 'bg-danger-surface text-danger-fg border-danger-fg/30'
          }`}
        >
          {OUTCOME_LABELS[brief.outcome]}
        </span>
      </div>

      <section className="space-y-0.5" data-testid="work-brief-facts" aria-label="事实">
        <p className="text-[10px] font-medium text-fg-subtle">事实</p>
        {duration && <p className="text-[10px] text-fg-muted">耗时：{duration}</p>}
        {facts.artifacts.length > 0 && (
          <p className="text-[10px] text-fg-muted">
            产物：{facts.artifacts.map((artifact) => `${artifact.artifactId} v${artifact.versionNo}`).join('、')}
          </p>
        )}
        {facts.stopReason && <p className="text-[10px] text-fg-muted">停止原因：{facts.stopReason}</p>}
        {facts.hostNote && <p className="text-[10px] text-fg-muted">宿主说明：{facts.hostNote}</p>}
        {facts.costUsd != null && <p className="text-[10px] text-fg-muted">成本：${facts.costUsd.toFixed(4)}</p>}
        {facts.outputSummary && <p className="text-[10px] text-fg-muted">输出摘要：{facts.outputSummary}</p>}
      </section>

      <section className="space-y-0.5 border-t border-border pt-1" data-testid="work-brief-self-report" aria-label="成员自述">
        <p className="text-[10px] font-medium text-fg-subtle">成员自述</p>
        {report ? (
          <>
            {report.done && <p className="text-[10px] text-fg-muted">做成了什么：{report.done}</p>}
            {report.remaining && <p className="text-[10px] text-fg-muted">没做完：{report.remaining}</p>}
            {report.issues.map((issue, index) => (
              <p key={`${issue.type}-${index}`} className="text-[10px] text-fg-muted">
                问题：
                <span className="mr-1 rounded border border-border px-1 text-[9px] text-fg-subtle">
                  {ISSUE_TYPE_LABELS[issue.type]}
                </span>
                {issue.text}
              </p>
            ))}
            {report.needsDecision && <p className="text-[10px] text-fg-muted">需要决定：{report.needsDecision}</p>}
            {report.nextStep && <p className="text-[10px] text-fg-muted">建议下一步：{report.nextStep}</p>}
            {report.outputs.length > 0 && (
              <p className="text-[10px] text-fg-muted">
                引用产物：{report.outputs.map((output) => `${output.artifactId} v${output.versionNo}`).join('、')}
              </p>
            )}
            {report.truncated && <p className="text-[10px] text-warning-fg">内容过长，已截断</p>}
          </>
        ) : (
          <p className="text-[10px] text-fg-muted">这一轮成员没有留下自述</p>
        )}
      </section>

      {brief.managerNote && (
        <p className="border-t border-border pt-1 text-[10px] text-info-fg" data-testid="work-brief-manager-note">
          管家附言：{brief.managerNote}
        </p>
      )}
    </div>
  )
}
