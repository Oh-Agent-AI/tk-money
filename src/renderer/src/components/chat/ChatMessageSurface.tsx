import type { ReactNode } from 'react'

export type ChatMessageSurfaceRole = 'reply' | 'action' | 'inline'

export function ChatMessageSurface({
  role,
  children,
  className = '',
  testId,
  tone = 'neutral'
}: {
  role: ChatMessageSurfaceRole
  children: ReactNode
  className?: string
  testId?: string
  tone?: 'neutral' | 'warning' | 'danger'
}) {
  if (role === 'reply') {
    return (
      <div
        data-testid={testId}
        data-chat-surface="reply"
        className={`chat-body max-w-full text-chat-foreground-strong ${className}`}
      >
        {children}
      </div>
    )
  }

  if (role === 'inline') {
    return (
      <div
        data-testid={testId}
        data-chat-surface="inline"
        className={`text-[length:var(--chat-text-label)] leading-relaxed text-chat-muted ${className}`}
      >
        {children}
      </div>
    )
  }

  const toneClass =
    tone === 'danger'
      ? 'border-danger-fg/40 bg-danger-surface'
      : tone === 'warning'
        ? 'border-warning-fg/35 bg-warning-surface'
        : 'border-chat-card-border bg-chat-card'

  return (
    <div
      data-testid={testId}
      data-chat-surface="action"
      className={`w-full rounded-xl border px-3.5 py-2.5 ${toneClass} ${className}`}
    >
      {children}
    </div>
  )
}
