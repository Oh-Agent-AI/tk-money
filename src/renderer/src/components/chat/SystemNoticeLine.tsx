import { CircleAlert, Info } from 'lucide-react'

export interface SystemNoticeLineProps {
  text: string
  label?: string
  tone?: 'info' | 'error' | 'neutral'
}

/**
 * 系统 / 状态行：安静的一行文字，不带边框和底色。
 * 边框只留给需要用户动作的卡片，状态与卡片因此一眼可分。
 */
export function SystemNoticeLine({ text, label, tone = 'neutral' }: SystemNoticeLineProps) {
  const Icon = tone === 'error' ? CircleAlert : Info
  const color = tone === 'error' ? 'text-danger-fg' : label ? 'text-chat-foreground' : 'text-chat-muted'
  return (
    <div
      data-testid="system-notice-line"
      className={`flex items-start gap-1.5 py-0.5 text-[length:var(--chat-text-label)] leading-relaxed ${color}`}
    >
      <Icon className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      {label && (
        <span className="shrink-0 rounded bg-surface px-1 py-0 text-[10px] text-fg-subtle">{label}</span>
      )}
      <span className="min-w-0 break-words">{text}</span>
    </div>
  )
}
