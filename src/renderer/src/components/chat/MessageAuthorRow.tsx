import type { MessageAuthor } from '@shared/chat/contracts'

export interface MessageAuthorRowProps {
  author: MessageAuthor
  shortId?: string
  roleLabel?: string
  timeLabel?: string
  fullTimestamp?: string
  onOpenMember?: (memberId: string) => void
}

export function MessageAuthorRow({
  author,
  shortId,
  roleLabel,
  timeLabel,
  fullTimestamp,
  onOpenMember
}: MessageAuthorRowProps) {
  if (author.kind === 'system') return null
  const badge =
    author.kind === 'user' ? '用户' : author.kind === 'manager' ? '管家' : (roleLabel || '成员')
  const initial = Array.from(author.displayName || '?')[0] ?? '?'
  const canOpen = Boolean(author.canInspectProfile && author.memberId && onOpenMember)
  const hint = author.currentDisplayName && author.currentDisplayName !== author.displayName
    ? `${author.displayName}（现名：${author.currentDisplayName}）`
    : author.displayName

  return (
    <div
      data-testid="message-author-row"
      className="mb-1 flex items-center gap-2 text-[length:var(--chat-text-label)]"
    >
      {canOpen ? (
        <button
          type="button"
          aria-label={`查看 ${author.displayName} 的成员资料`}
          title={hint}
          onClick={() => onOpenMember?.(author.memberId!)}
          className="grid size-6 shrink-0 place-items-center rounded-full bg-selected text-foreground text-[11px] font-medium cursor-pointer hover:bg-hover focus-visible:outline-2"
        >
          {initial}
        </button>
      ) : (
        <span className="grid size-6 shrink-0 place-items-center rounded-full bg-surface border border-border text-foreground text-[11px]">
          {initial}
        </span>
      )}
      {canOpen ? (
        <button
          type="button"
          onClick={() => onOpenMember?.(author.memberId!)}
          title={hint}
          className="cursor-pointer truncate text-left font-medium text-chat-foreground-strong hover:underline focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
        >
          {author.displayName}
        </button>
      ) : (
        <span className="truncate font-medium text-chat-foreground-strong" title={hint}>
          {author.displayName}
        </span>
      )}
      <span className="shrink-0 rounded-md border border-border bg-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] text-chat-muted">
        {badge}
      </span>
      {shortId && <span className="text-[10px] text-fg-muted font-mono shrink-0">#{shortId}</span>}
      {timeLabel && (
        <span className="ml-auto text-[10px] text-fg-muted font-mono shrink-0" title={fullTimestamp ?? timeLabel}>
          {timeLabel}
        </span>
      )}
    </div>
  )
}
