import type { ReactNode } from 'react'
import { CircleAlert, X } from 'lucide-react'

export type ConversationStatusTone = 'warning' | 'error'

export function ConversationStatusStrip({
  tone,
  text,
  testId,
  actions,
  onDismiss
}: {
  tone: ConversationStatusTone
  text: string
  testId: string
  actions?: ReactNode
  onDismiss?: () => void
}) {
  const warning = tone === 'warning'
  return (
    <div
      role={warning ? 'status' : 'alert'}
      data-testid={testId}
      className={`mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[length:var(--chat-text-caption)] ${
        warning
          ? 'border-warning-fg/30 bg-warning-surface text-warning-fg'
          : 'border-danger-fg/30 bg-danger-surface text-danger-fg'
      }`}
    >
      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{text}</span>
      {actions}
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭提示"
          className="shrink-0 cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}

export function pickConversationStatus<T extends { priority: number }>(items: Array<T | null | undefined>): T | null {
  const present = items.filter((item): item is T => Boolean(item))
  if (present.length === 0) return null
  return present.reduce((best, item) => (item.priority < best.priority ? item : best))
}
