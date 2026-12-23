import { useEffect, useRef, useState } from 'react'
import type { AgentSession, AgentSessionSummary } from '@shared/contracts'
import { sessionModelLabel, sessionRuntimeLabel } from './runtime-options'
import { sessionStateLabel } from './session-list-helpers'

export interface SessionDetailHeaderProps {
  session: AgentSession
  summary: AgentSessionSummary | null
  sending: boolean
  cancelling: boolean
  onRename: (title: string) => Promise<void>
  onCancelTurn: () => void
  onClose: () => void
}

export function SessionDetailHeader(props: SessionDetailHeaderProps) {
  const { session, summary } = props
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const titleInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (editingTitle) titleInputRef.current?.select()
  }, [editingTitle])

  useEffect(() => {
    setEditingTitle(false)
  }, [session.id])

  const commitTitle = async (): Promise<void> => {
    setEditingTitle(false)
    const trimmed = titleDraft.trim()
    const currentTitle = summary?.title ?? session.title
    if (!trimmed || trimmed === currentTitle) return
    await props.onRename(trimmed)
  }

  const sessionStatus = summary?.status ?? session.status
  const state = sessionStateLabel(sessionStatus, summary?.resident ?? false)

  return (
    <header className="px-6 pt-3 pb-1 shrink-0 flex items-start justify-between gap-3">
      <div className="min-w-0">
        {editingTitle ? (
          <input
            ref={titleInputRef}
            data-testid="session-title-edit"
            type="text"
            value={titleDraft}
            maxLength={40}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void commitTitle()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setEditingTitle(false)
              }
            }}
            className="w-full rounded-lg bg-input border border-border-hover focus:border-border-hover px-2 py-1 text-sm font-semibold text-foreground focus:outline-none"
          />
        ) : (
          <button
            type="button"
            data-testid="session-title"
            title="点击修改标题"
            onClick={() => {
              setTitleDraft(summary?.title || session.title || '')
              setEditingTitle(true)
            }}
            className="block max-w-full truncate text-sm font-semibold text-foreground text-left rounded-md px-1 -ml-1 hover:bg-hover transition-colors cursor-pointer"
          >
            {summary?.title || '新会话'}
          </button>
        )}
        <div className="mt-0.5 text-[11px] text-fg-muted truncate">
          {sessionRuntimeLabel(session.runtimeId)} · {sessionModelLabel(session.runtimeId, session.modelOverride)}
          <span className="mx-1.5" aria-hidden="true">·</span>
          {state.label}
          {sessionStatus === 'closed' && '（发消息会续接）'}
          {sessionStatus === 'failed' && '（发消息会重试）'}
        </div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {props.sending && (
          <button
            type="button"
            data-testid="session-cancel-turn"
            onClick={props.onCancelTurn}
            disabled={props.cancelling}
            title="只取消当前正在运行的根回合，不关闭会话"
            className="px-2 py-1 rounded-lg border border-border text-[11px] text-fg-subtle hover:text-foreground hover:border-border-hover cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {props.cancelling ? '正在取消…' : '取消当前回合'}
          </button>
        )}
        {sessionStatus === 'active' && (
          <button
            type="button"
            onClick={props.onClose}
            className="px-2 py-1 rounded-lg border border-border text-[11px] text-fg-subtle hover:text-danger-fg hover:border-danger-fg/40 cursor-pointer shrink-0"
          >
            结束会话
          </button>
        )}
      </div>
    </header>
  )
}
