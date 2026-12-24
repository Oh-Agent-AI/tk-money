import type { ReactNode } from 'react'

export type ChatMessageSurfaceRole = 'reply' | 'action' | 'inline'
export type ChatCardTone = 'neutral' | 'info' | 'warning' | 'danger'

function accentClass(tone: ChatCardTone): string {
  if (tone === 'danger') return 'bg-danger-fg'
  if (tone === 'warning') return 'bg-warning-fg'
  if (tone === 'info') return 'bg-info-fg'
  return 'bg-border-hover'
}

/**
 * 卡片左侧色条：让「这是需要你处理/查看的结构化卡片」与普通正文、状态行区分开。
 * 卡片外框需自带 `relative overflow-hidden`。
 */
export function ChatCardAccent({ tone }: { tone: ChatCardTone }) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute inset-y-0 left-0 w-[3px] ${accentClass(tone)}`}
    />
  )
}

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
      className={`relative w-full overflow-hidden rounded-xl border px-3.5 py-2.5 ${toneClass} ${className}`}
    >
      <ChatCardAccent tone={tone} />
      {children}
    </div>
  )
}
