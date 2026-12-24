import type { DirectChatState } from './direct-binding'
import { directContinuityLabel } from './direct-binding'
import type { DirectMemberTarget } from './direct-binding'
import { memberRoleLabel } from '../member/member-profile-helpers'

export function DirectSessionBanner({
  direct,
  state,
  onNewSession,
  quiet = false
}: {
  direct: DirectMemberTarget
  state: DirectChatState
  onNewSession: () => void
  onReconcile?: () => void
  onOpenMemberSession?: () => void
  quiet?: boolean
}) {
  if (quiet && !state.notice) return null
  return (
    <div className="shrink-0 space-y-1.5 border-b border-border bg-panel px-4 py-2">
      {!quiet && (
        <div className="flex items-center gap-2 text-sm text-foreground">
          <span className="truncate font-medium">{direct.displayName} · 私聊</span>
          <span className="truncate text-[11px] text-fg-muted">
            {memberRoleLabel(direct.role)}
          </span>
          <span className="ml-auto shrink-0 text-[11px] text-fg-muted" data-testid="direct-continuity-label">
            {directContinuityLabel(state.continuity, state.status)}
          </span>
          <button
            type="button"
            data-testid="direct-new-session"
            disabled={state.status === 'opening' || state.status === 'blocked'}
            onClick={onNewSession}
            className="shrink-0 cursor-pointer rounded-md border border-border px-2 py-0.5 text-[11px] text-fg-subtle hover:bg-hover hover:text-foreground disabled:opacity-50"
          >
            新建私聊
          </button>
        </div>
      )}
      {state.notice && (
        <details role="status" data-testid="direct-continuity-notice" className="text-[11px] leading-relaxed text-chat-muted">
          <summary className="cursor-pointer select-none">上下文已重建，查看说明</summary>
          <p className="mt-1">{state.notice}</p>
        </details>
      )}
    </div>
  )
}
