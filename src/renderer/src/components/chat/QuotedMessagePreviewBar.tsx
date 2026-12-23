import { X } from 'lucide-react'
import type { QuotedMessageRefView } from '@shared/chat/contracts'

export function QuotedMessagePreviewBar({
  preview,
  onClear
}: {
  preview: QuotedMessageRefView
  onClear: () => void
}) {
  return (
    <div
      data-testid="quoted-message-preview-bar"
      className="flex items-start gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px]"
    >
      <div className="min-w-0 flex-1">
        <p className="text-fg-muted">转到私聊引用 · {preview.authorLabel ?? '成员'}</p>
        <p className="text-fg-subtle break-words whitespace-pre-wrap line-clamp-2">
          {preview.authorized ? preview.excerpt : '引用消息当前不可见（无权限或已撤权）'}
        </p>
      </div>
      <button
        type="button"
        data-testid="clear-quoted-message"
        aria-label="取消引用消息"
        onClick={onClear}
        className="p-0.5 text-fg-muted hover:text-foreground cursor-pointer shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
