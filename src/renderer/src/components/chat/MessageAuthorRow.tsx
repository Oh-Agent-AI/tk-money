import type { MessageAuthor } from '@shared/chat/contracts'

export interface MessageAuthorRowProps {
  author: MessageAuthor
  shortId?: string
  roleLabel?: string
  timeLabel?: string
  fullTimestamp?: string
  onOpenMember?: (memberId: string) => void
  /** 头像由外层消息行的头像列渲染时置 true，避免同一行出现两个头像。 */
  hideAvatar?: boolean
}

export function authorRoleBadge(author: MessageAuthor, roleLabel?: string): string {
  return author.kind === 'user' ? '用户' : author.kind === 'manager' ? '管家' : roleLabel || '成员'
}

function avatarToneClass(author: MessageAuthor): string {
  if (author.kind === 'manager') return 'bg-primary text-primary-fg'
  if (author.kind === 'agent') return 'bg-info-surface text-info-fg'
  return 'bg-surface text-foreground border border-border'
}

function authorHint(author: MessageAuthor): string {
  if (author.kind === 'system') return author.displayName
  return author.currentDisplayName && author.currentDisplayName !== author.displayName
    ? `${author.displayName}（现名：${author.currentDisplayName}）`
    : author.displayName
}

/** 身份头像：管家 / 成员 / 用户用三种底色区分，让「谁在说话」在列表里一眼可辨。 */
export function AuthorAvatar({
  author,
  onOpenMember,
  className = ''
}: {
  author: MessageAuthor
  onOpenMember?: (memberId: string) => void
  className?: string
}) {
  if (author.kind === 'system') return null
  const initial = Array.from(author.displayName || '?')[0] ?? '?'
  const hint = authorHint(author)
  const base = `grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-medium ${avatarToneClass(author)} ${className}`
  if (author.canInspectProfile && author.memberId && onOpenMember) {
    return (
      <button
        type="button"
        aria-label={`查看 ${author.displayName} 的成员资料`}
        title={hint}
        onClick={() => onOpenMember(author.memberId!)}
        className={`${base} cursor-pointer hover:opacity-90 focus-visible:outline-2 focus-visible:outline-chat-focus-ring`}
      >
        {initial}
      </button>
    )
  }
  return (
    <span aria-hidden="true" title={hint} className={base}>
      {initial}
    </span>
  )
}

/** 作者头：名字是主信息，角色与时间是次要信息，全部无边框，避免与卡片混淆。 */
export function MessageAuthorRow({
  author,
  shortId,
  roleLabel,
  timeLabel,
  fullTimestamp,
  onOpenMember,
  hideAvatar = false
}: MessageAuthorRowProps) {
  if (author.kind === 'system') return null
  const badge = authorRoleBadge(author, roleLabel)
  const hint = authorHint(author)
  const canOpen = Boolean(author.canInspectProfile && author.memberId && onOpenMember)

  return (
    <div
      data-testid="message-author-row"
      className="mb-1 flex items-center gap-1.5 text-[length:var(--chat-text-label)]"
    >
      {!hideAvatar && <AuthorAvatar author={author} onOpenMember={onOpenMember} />}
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
      <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] text-chat-muted">
        {badge}
      </span>
      {shortId && <span className="shrink-0 font-mono text-[10px] text-fg-muted">#{shortId}</span>}
      {timeLabel && (
        <span
          className="ml-auto shrink-0 font-mono text-[10px] text-fg-muted tabular-nums"
          title={fullTimestamp ?? timeLabel}
        >
          {timeLabel}
        </span>
      )}
    </div>
  )
}
