import type { ReactNode } from 'react'
import { ClipboardCheck, Hourglass, MessageSquare } from 'lucide-react'

// ChatMessage 的可拆小件：消息类型徽标、头像与归属标注的渲染。

export function KindChip({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-warning-fg/35 bg-warning-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] font-semibold text-warning-fg">
      <Hourglass className="w-3 h-3" />
      {label}
    </span>
  )
}

export function ReportChip() {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-info-fg/30 bg-info-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] font-semibold text-info-fg">
      <MessageSquare className="w-3 h-3" />
      进展汇报
    </span>
  )
}

export function RetroChip() {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-success-fg/30 bg-success-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] font-semibold text-success-fg">
      <ClipboardCheck className="w-3 h-3" />
      周期复盘
    </span>
  )
}

/** 归属标注（spec §5.5）：模型生成的消息下方一行小字，如「Codex · gpt-5.5」；系统生成的消息 generatedBy 为 null，不显示 */
export function WithAttribution({ note, children }: { note: string | null; children: ReactNode }) {
  if (!note) return <>{children}</>
  return (
    <div className="space-y-1">
      {children}
      <div className="text-[10px] text-fg-muted truncate" title={note}>
        {note}
      </div>
    </div>
  )
}
