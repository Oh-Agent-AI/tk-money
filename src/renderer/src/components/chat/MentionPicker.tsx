import type { TeamMemberView } from '@shared/team-contracts'
import { memberKindLabel } from '../member/member-profile-helpers'
import { filterMentionCandidates } from './mention-query'

export function MentionPicker({
  candidates,
  query,
  selectedIds,
  onPick
}: {
  candidates: readonly TeamMemberView[]
  query: string
  selectedIds: readonly string[]
  onPick: (member: TeamMemberView) => void
}) {
  const filtered = filterMentionCandidates(candidates, query)
  return (
    <div
      data-testid="team-mention-menu"
      role="listbox"
      aria-label="选择要点名的成员"
      className="max-h-[45vh] overflow-y-auto rounded-xl border border-border bg-panel p-1.5 shadow-lg"
    >
      {filtered.length === 0 ? (
        <p className="px-2 py-1.5 text-[11px] text-fg-muted">没有匹配的成员</p>
      ) : (
        filtered.map((member) => {
          const selected =
            member.kind === 'manager'
              ? selectedIds.length === 0
              : selectedIds.includes(member.id)
          return (
            <button
              key={member.id}
              type="button"
              role="option"
              aria-selected={selected}
              data-testid={`team-mention-option-${member.id}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(member)}
              className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-xs focus-visible:outline-2 focus-visible:outline-chat-focus-ring ${
                selected ? 'bg-selected text-foreground' : 'text-fg-subtle hover:bg-hover'
              }`}
            >
              <span className="min-w-0 truncate text-foreground">{member.displayName}</span>
              <span className="shrink-0 text-[11px] text-fg-muted">{memberKindLabel(member)}</span>
            </button>
          )
        })
      )}
    </div>
  )
}
