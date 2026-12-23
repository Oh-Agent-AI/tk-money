import type { DirectChatState } from './direct-binding'
import { directContinuityLabel } from './direct-binding'
import type { DirectMemberTarget } from './direct-binding'
import { memberRoleLabel } from '../member/member-profile-helpers'

export function DirectSessionBanner({
  direct,
  state,
  onNewSession,
  onReconcile
}: {
  direct: DirectMemberTarget
  state: DirectChatState
  onNewSession: () => void
  onReconcile: () => void
}) {
  return (
    <div className="px-4 py-2.5 bg-panel border-b border-border space-y-1.5 shrink-0">
      <div className="flex items-center gap-2 text-sm text-foreground">
        <span className="font-medium truncate">与 {direct.displayName} 单独会话</span>
        <span className="text-[11px] text-fg-muted truncate">
          {memberRoleLabel(direct.role)}
        </span>
        <span className="ml-auto text-[11px] text-fg-muted shrink-0" data-testid="direct-continuity-label">
          {directContinuityLabel(state.continuity, state.status)}
        </span>
        <button
          type="button"
          data-testid="direct-new-session"
          disabled={state.status === 'opening' || state.status === 'blocked'}
          onClick={onNewSession}
          className="text-[11px] px-2 py-0.5 rounded-md border border-border text-fg-subtle hover:text-foreground hover:bg-hover cursor-pointer disabled:opacity-50 shrink-0"
        >
          新建私聊
        </button>
      </div>
      {state.notice && (
        <p role="status" data-testid="direct-continuity-notice" className="text-[11px] text-info-fg leading-relaxed">
          {state.notice}
        </p>
      )}
      {state.error && (
        <div className="text-[11px] text-danger-fg leading-relaxed break-words" role="alert" data-testid="direct-blocked-notice">
          <span>{state.error}</span>
          {state.sendState === 'uncertain' && (
            <button type="button" onClick={onReconcile} className="ml-2 underline cursor-pointer">
              核对结果
            </button>
          )}
        </div>
      )}
    </div>
  )
}
