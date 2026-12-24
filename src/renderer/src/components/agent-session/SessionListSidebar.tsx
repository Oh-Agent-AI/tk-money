import { Archive, Bot, PanelLeftClose, PanelLeftOpen, Plus, Trash2 } from 'lucide-react'
import type { AgentSessionSummary } from '@shared/contracts'
import { getViewLabel } from '@renderer/lib/workspace-views'
import { sessionRuntimeLabel } from './runtime-options'
import {
  formatSessionTime,
  MANAGER_MAIN_SESSION_LABEL,
  openManagerMainSession,
  sessionStateLabel
} from './session-list-helpers'

export interface SessionListSidebarProps {
  sessions: readonly AgentSessionSummary[]
  selectedId: string | null
  listOpen: boolean
  confirmDeleteId: string | null
  isSessionBusy: (sessionId: string) => boolean
  onListOpenChange: (open: boolean) => void
  onNew: () => void
  onSelect: (summary: AgentSessionSummary) => void
  onConfirmDeleteChange: (id: string | null) => void
  onDelete: (id: string) => void
  onOpenLegacyArchive?: () => void
  managerName?: string
  managerEngineLabel?: string
  memberMetadata?: Readonly<Record<string, { displayName: string; detail?: string }>>
}

export function SessionListSidebar(props: SessionListSidebarProps) {
  const iconButtonClass =
    'w-7 h-7 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0'

  if (!props.listOpen) {
    return (
      <aside
        aria-label="Agent 会话列表（已收起）"
        className="w-12 shrink-0 border-r border-border flex flex-col items-center gap-1 pt-3 min-h-0"
      >
        <button
          type="button"
          onClick={() => props.onListOpenChange(true)}
          title="展开会话列表"
          aria-label="展开会话列表"
          className={iconButtonClass}
        >
          <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="manager-main-session"
          onClick={() => openManagerMainSession()}
          title={props.managerName?.trim() || MANAGER_MAIN_SESSION_LABEL}
          aria-label={props.managerName?.trim() || MANAGER_MAIN_SESSION_LABEL}
          className={iconButtonClass}
        >
          <Bot className="w-4 h-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={props.onNew}
          title="新建会话"
          aria-label="新建会话"
          aria-pressed={props.selectedId === null}
          className={`${iconButtonClass} ${props.selectedId === null ? 'bg-selected text-foreground' : ''}`}
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
        </button>
        {props.onOpenLegacyArchive && (
          <button
            type="button"
            data-testid="legacy-archive-open"
            onClick={props.onOpenLegacyArchive}
            title="旧私聊归档"
            aria-label="旧私聊归档"
            className={iconButtonClass}
          >
            <Archive className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
      </aside>
    )
  }

  return (
    <aside
      aria-label="Agent 会话列表"
      className="w-[268px] shrink-0 border-r border-border flex flex-col min-h-0"
    >
      <div className="px-2 pt-2.5 pb-2 shrink-0 min-w-0">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Bot className="w-4 h-4 text-fg-subtle shrink-0" aria-hidden="true" />
          <span className="truncate flex-1">{getViewLabel('agent-session')}</span>
          <button
            type="button"
            onClick={() => props.onListOpenChange(false)}
            title="收起会话列表"
            aria-label="收起会话列表"
            className="w-6 h-6 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0"
          >
            <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
        <div className="mt-0.5 pl-[26px] text-[11px] text-fg-muted truncate">
          常驻会话 · 按成员绑定引擎
        </div>
      </div>
      <div className="px-2 pb-2 shrink-0 space-y-0.5">
        <button
          type="button"
          data-testid="manager-main-session"
          onClick={() => openManagerMainSession()}
          className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-2 transition-colors cursor-pointer text-fg-subtle hover:text-foreground hover:bg-hover"
        >
          <Bot className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {props.managerName?.trim() || MANAGER_MAIN_SESSION_LABEL}
          </span>
          {props.managerEngineLabel && (
            <span data-testid="manager-session-engine" className="text-[10px] text-fg-muted shrink-0">
              {props.managerEngineLabel}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={props.onNew}
          aria-pressed={props.selectedId === null}
          className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-2 transition-colors cursor-pointer ${
            props.selectedId === null
              ? 'bg-selected text-foreground font-medium'
              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
          }`}
        >
          <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>新建会话</span>
        </button>
        {props.onOpenLegacyArchive && (
          <button
            type="button"
            data-testid="legacy-archive-open"
            onClick={props.onOpenLegacyArchive}
            className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-2 transition-colors cursor-pointer text-fg-subtle hover:text-foreground hover:bg-hover"
          >
            <Archive className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>旧私聊归档</span>
          </button>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 space-y-0.5">
        {props.sessions.length === 0 && (
          <p className="px-2 py-3 text-[11px] text-fg-muted leading-relaxed">
            这个项目还没有会话。在右边发一条消息，就开始第一条。
          </p>
        )}
        {props.sessions.map((item) => {
          const active = item.id === props.selectedId
          const itemState = sessionStateLabel(item.status, item.resident)
          const memberMeta = item.memberId ? props.memberMetadata?.[item.memberId] : undefined
          const rowTitle = memberMeta?.displayName || item.title || '新会话（还没有消息）'
          const rowDetail = item.lastMessagePreview?.trim() || ''
          const busy = props.isSessionBusy(item.id)
          return (
            <div key={item.id} className="relative group">
              {props.confirmDeleteId === item.id ? (
                <div className="px-2.5 py-2 rounded-lg bg-hover text-[11px] text-fg-subtle">
                  <div>删除这条会话？对话记录会一并删掉。</div>
                  <div className="mt-1.5 flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => props.onDelete(item.id)}
                      className="px-2 py-0.5 rounded-md bg-danger-surface border border-danger-fg/40 text-danger-fg cursor-pointer"
                    >
                      删除
                    </button>
                    <button
                      type="button"
                      onClick={() => props.onConfirmDeleteChange(null)}
                      className="px-2 py-0.5 rounded-md border border-border text-fg-subtle hover:bg-hover cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="session-row"
                    onClick={() => props.onSelect(item)}
                    aria-current={active ? 'true' : undefined}
                    className={`w-full text-left px-2.5 py-2 pr-8 rounded-lg transition-colors cursor-pointer ${
                      active ? 'bg-selected' : 'hover:bg-hover'
                    }`}
                  >
                    <span className={`block text-xs truncate ${active ? 'text-foreground font-medium' : 'text-foreground'}`}>
                      {rowTitle}
                    </span>
                    {rowDetail && rowDetail !== rowTitle && (
                      <span className="mt-0.5 block text-[11px] text-fg-subtle truncate">{rowDetail}</span>
                    )}
                    <span className="mt-1 flex items-center gap-1.5 text-[10px] text-fg-muted">
                      <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${itemState.dotClass}`} />
                      <span className="truncate">
                        {sessionRuntimeLabel(item.runtimeId)} · {formatSessionTime(item.lastActiveAt)}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="session-delete"
                    aria-label={`删除会话：${rowTitle}`}
                    title={busy ? '这条会话还在回合中，先结束会话再删除' : '删除会话'}
                    disabled={busy}
                    onClick={() => props.onConfirmDeleteChange(item.id)}
                    className="absolute right-1.5 top-1.5 w-5 h-5 rounded-md text-fg-subtle hover:text-danger-fg hover:bg-hover flex items-center justify-center cursor-pointer disabled:cursor-not-allowed opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                  >
                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          )
        })}
      </div>
    </aside>
  )
}
