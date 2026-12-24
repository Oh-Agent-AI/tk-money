import { Info, CircleAlert } from 'lucide-react'

export interface SystemNoticeLineProps {
  text: string
  label?: string
  tone?: 'info' | 'error' | 'neutral'
}

export function SystemNoticeLine({ text, label, tone = 'neutral' }: SystemNoticeLineProps) {
  const Icon = tone === 'error' ? CircleAlert : Info
  const color = tone === 'error' ? 'text-danger-fg' : label ? 'text-chat-foreground' : 'text-chat-muted'
  return (
    <div
      data-testid="system-notice-line"
      className={`flex items-start gap-1.5 py-1 text-[length:var(--chat-text-label)] leading-relaxed ${
        label ? 'rounded-lg border border-chat-card-border bg-surface px-2.5 hover:bg-hover' : ''
      } ${color}`}
    >
      <Icon className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
      {label && (
        <span className="px-1.5 py-0 rounded border border-border bg-surface text-[10px] text-fg-subtle shrink-0">
          {label}
        </span>
      )}
      <span className="break-words min-w-0">{text}</span>
    </div>
  )
}
