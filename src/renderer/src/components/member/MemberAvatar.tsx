import type { ProjectMemberKind, ProjectMemberPresence } from '@shared/member-contracts'
import { MEMBER_PRESENCE_VIEW } from './member-profile-helpers'

export function MemberAvatar({
  name,
  kind = 'agent',
  presence,
  size = 'md',
  onClick
}: {
  name: string
  kind?: ProjectMemberKind
  presence?: ProjectMemberPresence
  size?: 'sm' | 'md' | 'lg'
  onClick?: () => void
}) {
  const initial = Array.from(name.trim())[0] || '?'
  const sizeClass =
    size === 'lg' ? 'w-12 h-12 text-base' : size === 'sm' ? 'w-7 h-7 text-xs' : 'w-9 h-9 text-sm'
  const bgClass =
    kind === 'manager'
      ? 'bg-info-surface text-info-fg'
      : kind === 'user'
        ? 'bg-selected text-foreground'
        : 'bg-selected text-foreground'

  const body = (
    <span className={`relative inline-grid place-items-center rounded-full shrink-0 font-medium ${sizeClass} ${bgClass}`}>
      <span aria-hidden="true">{initial}</span>
      {presence && (
        <span
          title={MEMBER_PRESENCE_VIEW[presence].label}
          className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border border-background ${MEMBER_PRESENCE_VIEW[presence].dot}`}
        />
      )}
    </span>
  )

  if (!onClick) return body
  return (
    <button
      type="button"
      onClick={onClick}
      title={`查看 ${name} 的资料`}
      className="rounded-full hover:opacity-85 transition-opacity cursor-pointer shrink-0"
    >
      {body}
    </button>
  )
}
