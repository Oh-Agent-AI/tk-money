import { useEffect, useRef, useState } from 'react'
import type { BotMessage } from '@shared/contracts'
import { X } from 'lucide-react'
import { formatDateTime } from '../task-card/meta'
import {
  LEGACY_ARCHIVE_TITLE,
  hostErrorText,
  selectLegacyPrivateChatArchive
} from './legacy-private-chat-archive'

export interface LegacyPrivateChatArchiveProps {
  projectId: string
  open: boolean
  onClose: () => void
  listMessages?: (projectId: string) => Promise<BotMessage[]>
}

async function defaultListMessages(projectId: string): Promise<BotMessage[]> {
  if (!window.ade?.bot?.listMessages) {
    throw new Error('旧私聊归档读取接口不可用')
  }
  return window.ade.bot.listMessages(projectId)
}

export function LegacyPrivateChatArchive(props: LegacyPrivateChatArchiveProps) {
  const [messages, setMessages] = useState<BotMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const listMessagesRef = useRef(props.listMessages ?? defaultListMessages)
  listMessagesRef.current = props.listMessages ?? defaultListMessages

  useEffect(() => {
    if (!props.open || !props.projectId) return
    let cancelled = false
    setLoading(true)
    setError(null)
    void listMessagesRef.current(props.projectId)
      .then((rows) => {
        if (!cancelled) setMessages(selectLegacyPrivateChatArchive(rows))
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setMessages([])
          setError(hostErrorText(err, '读取旧私聊归档失败'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [props.open, props.projectId])

  if (!props.open) return null

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/40"
      data-testid="legacy-private-chat-archive"
      role="dialog"
      aria-modal="true"
      aria-label={LEGACY_ARCHIVE_TITLE}
    >
      <section className="w-full max-w-[420px] h-full bg-background border-l border-border flex flex-col min-h-0">
        <header className="px-4 py-3 border-b border-border flex items-center gap-2 shrink-0">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">{LEGACY_ARCHIVE_TITLE}</h2>
            <p className="mt-0.5 text-[11px] text-fg-muted">只读。内容不会写入项目聊天，也不能在此发送。</p>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="关闭旧私聊归档"
            className="w-7 h-7 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </header>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
          {loading && <p className="text-xs text-fg-muted">正在读取归档…</p>}
          {error && (
            <p className="text-xs text-danger-fg" role="alert">
              {error}
            </p>
          )}
          {!loading && !error && messages.length === 0 && (
            <p className="text-xs text-fg-muted">这个项目没有旧私聊记录。</p>
          )}
          {messages.map((message) => (
            <article
              key={message.id}
              data-testid={`legacy-archive-row-${message.id}`}
              className="rounded-lg border border-border bg-panel px-3 py-2"
            >
              <p className="text-[10px] text-fg-muted">
                {message.role === 'user' ? '用户' : message.role === 'bot' ? '管家' : '系统'}
                {' · '}
                {formatDateTime(message.createdAt)}
              </p>
              <p className="mt-1 text-xs text-foreground whitespace-pre-wrap break-words">
                {message.text || '（无正文）'}
              </p>
            </article>
          ))}
        </div>
      </section>
    </div>
  )
}
