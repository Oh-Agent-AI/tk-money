import type { RetroKeyResultLine, RetroSection } from '@shared/contracts'
import { formatKrActual, formatMetricValue, formatScore } from './okr-helpers'

/** 复盘报告的 KR 结果表：实际 / 目标 / 得分。 */
export function RetroKrTable({ lines }: { lines: RetroKeyResultLine[] }) {
  if (lines.length === 0) {
    return <p className="text-[11px] text-fg-muted">本周期没有关键结果记录。</p>
  }
  return (
    <div className="rounded-lg border border-border overflow-hidden">
      <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3 px-2.5 py-1.5 bg-surface text-[10px] text-fg-muted">
        <span>关键结果</span>
        <span>实际</span>
        <span>目标</span>
        <span>得分</span>
      </div>
      {lines.map((line) => (
        <div
          key={line.keyResultId}
          className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3 px-2.5 py-1.5 text-[11px] border-t border-border items-baseline"
        >
          <span className="text-foreground min-w-0 truncate" title={line.title}>
            {line.title}
          </span>
          <span className="font-mono text-fg-subtle text-right whitespace-nowrap">
            {formatKrActual(line.actual, line.unit)}
          </span>
          <span className="font-mono text-fg-muted text-right whitespace-nowrap">
            {formatMetricValue(line.target)} {line.unit}
          </span>
          <span className="font-mono text-fg-subtle text-right">{formatScore(line.score)}</span>
        </div>
      ))}
    </div>
  )
}

/** 复盘的三个分析小节（结果归因 / 工作流设计 / 目标设定），默认折叠。 */
export function RetroSectionBox({ section }: { section: RetroSection }) {
  return (
    <details className="rounded-lg border border-border bg-surface px-2.5 py-1.5">
      <summary className="text-[11px] font-medium text-foreground cursor-pointer select-none flex items-center justify-between gap-2">
        <span>{section.heading}</span>
        <span className="text-[10px] text-fg-muted font-mono">{section.lines.length}</span>
      </summary>
      <div className="pt-1.5 space-y-1">
        {section.lines.length === 0 ? (
          <p className="text-[11px] text-fg-muted">暂无内容</p>
        ) : (
          section.lines.map((line, idx) => (
            <p
              key={idx}
              className="text-[11px] text-fg-subtle leading-relaxed whitespace-pre-wrap"
            >
              {line}
            </p>
          ))
        )}
      </div>
    </details>
  )
}

/** 经验沉淀 / Skill 修订建议；为空时整块不渲染。 */
export function ReportList({ title, lines }: { title: string; lines: string[] }) {
  if (lines.length === 0) return null
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-foreground">{title}</div>
      {lines.map((line, idx) => (
        <div key={idx} className="flex gap-1.5 text-[11px] text-fg-subtle leading-relaxed">
          <span className="text-success-fg shrink-0">•</span>
          <span className="min-w-0">{line}</span>
        </div>
      ))}
    </div>
  )
}
