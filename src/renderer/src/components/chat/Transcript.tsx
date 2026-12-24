import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import type { MemberRouteReceipt } from '@shared/member-contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import { buildTranscriptDisplayRows, toGroupableMessage } from '@shared/chat/grouping'
import { blockMeta } from '@shared/chat/presentation'
import { Loader2, ArrowDown, Lock } from 'lucide-react'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { MessageRow } from './MessageRow'
import { ConversationErrorBoundary } from './ConversationErrorBoundary'
import type {
  AnswerPermissionHandler,
  OpenTaskHandler,
  ReplyPreviewView,
  TranscriptMemberMeta,
  TranscriptMessageMeta
} from './transcript-types'

const NEAR_BOTTOM_PX = 80

export interface TranscriptProps {
  projectId: string
  messages: readonly ChatMessage[]
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  linkedHandoffs?: Readonly<Record<string, TaskHandoffRecordView>>
  pendingToken?: string | null
  tasks?: readonly Task[]
  acting?: boolean
  actedMessageIds?: readonly string[]
  loading?: boolean
  loadingMore?: boolean
  hasMore?: boolean
  onLoadMore?: () => void
  loadMoreLabel?: string
  emptyState?: ReactNode
  liveTurnSlot?: ReactNode
  unreadDividerId?: string | null
  highlightedId?: string | null
  compact?: boolean
  memberMetaById?: Readonly<Record<string, TranscriptMemberMeta>>
  replyPreviewsById?: Readonly<Record<string, ReplyPreviewView>>
  memberReceiptsById?: Readonly<Record<string, readonly MemberRouteReceipt[]>>
  messageMetaById?: Readonly<Record<string, TranscriptMessageMeta>>
  onReply?: (message: ChatMessage) => void
  onDiscussInDirect?: (message: ChatMessage) => void
  onOpenMember?: (memberId: string) => void
  onOpenTask?: OpenTaskHandler
  onAnswerPermission?: AnswerPermissionHandler
  currentTaskId?: string | null
  className?: string
  maxHeightPx?: number
  renderMessageFooter?: (message: ChatMessage) => ReactNode
}

export function Transcript(props: TranscriptProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const previousCountRef = useRef(0)
  const previousScrollHeightRef = useRef<number | null>(null)
  const previousFirstIdRef = useRef('')
  const anchorRef = useRef<{ height: number; top: number } | null>(null)
  const wasLoadingMoreRef = useRef(false)
  const [hasNewBelow, setHasNewBelow] = useState(false)

  const messages = props.messages
  const firstMessageId = messages.length > 0 ? messages[0]!.id : ''
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1]!.id : ''
  const lastOrderKey = messages.length > 0 ? messages[messages.length - 1]!.orderKey : ''

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (wasLoadingMoreRef.current) {
      wasLoadingMoreRef.current = false
      if (anchorRef.current) {
        el.scrollTop = el.scrollHeight - anchorRef.current.height + anchorRef.current.top
        anchorRef.current = null
      }
      previousCountRef.current = messages.length
      previousScrollHeightRef.current = el.scrollHeight
      previousFirstIdRef.current = firstMessageId
      return
    }
    if (props.loadingMore) {
      wasLoadingMoreRef.current = true
      anchorRef.current = { height: el.scrollHeight, top: el.scrollTop }
      return
    }
    const prependedInReload =
      !stickToBottomRef.current &&
      previousFirstIdRef.current !== '' &&
      firstMessageId !== previousFirstIdRef.current
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
      setHasNewBelow(false)
    } else {
      if (prependedInReload && previousScrollHeightRef.current !== null) {
        el.scrollTop = Math.max(0, el.scrollTop + (el.scrollHeight - previousScrollHeightRef.current))
      } else if (messages.length > previousCountRef.current) {
        setHasNewBelow(true)
      }
    }
    previousCountRef.current = messages.length
    previousScrollHeightRef.current = el.scrollHeight
    previousFirstIdRef.current = firstMessageId
  }, [firstMessageId, lastMessageId, lastOrderKey, props.loadingMore, props.liveTurnSlot, messages])

  const rows = useMemo(() => {
    const groupables = messages.map(toGroupableMessage)
    const displayRows = buildTranscriptDisplayRows(groupables, {
      unreadDividerId: props.unreadDividerId ?? null
    })
    const byId = new Map(messages.map((m) => [m.id, m]))
    // 署名只在该发送者分组里出现一次：分组以「思考」这类不署名的块开头时，
    // 署名顺延到组内第一条可署名的消息，避免整组消息都没有 Agent 名字。
    let headerShownInGroup = false
    return displayRows.map((row) => {
      if (row.kind !== 'message') {
        headerShownInGroup = false
        return row
      }
      const message = byId.get(row.message.id)!
      const attributed = message.author.kind !== 'user' && message.author.kind !== 'system'
      if (!attributed || !row.continuedSender) headerShownInGroup = false
      const eligible = message.blocks.some((block) => blockMeta[block.kind].showAuthorHeader)
      const showHeader = attributed && eligible && !headerShownInGroup
      if (showHeader) headerShownInGroup = true
      const groupPosition: 'start' | 'continued' = showHeader || !headerShownInGroup ? 'start' : 'continued'
      return { ...row, message, groupPosition }
    })
  }, [messages, props.unreadDividerId])

  const handleOpenMember = (memberId: string): void => {
    if (props.onOpenMember) {
      props.onOpenMember(memberId)
      return
    }
    useUiShellStore.getState().openGroupInspector(props.projectId, memberId)
  }

  const scrollToBottom = (): void => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    stickToBottomRef.current = true
    setHasNewBelow(false)
  }

  return (
    <div
      className={`relative ${props.maxHeightPx === undefined ? 'flex-1 min-h-0' : 'min-h-0'} flex flex-col ${props.className ?? ''}`}
      data-testid="chat-transcript"
    >
      <div
        ref={scrollRef}
        style={props.maxHeightPx !== undefined ? { maxHeight: props.maxHeightPx } : undefined}
        onScroll={() => {
          const el = scrollRef.current
          if (!el) return
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
          if (stickToBottomRef.current) setHasNewBelow(false)
        }}
        className={`flex-1 min-h-0 overflow-y-auto ${props.compact ? 'px-2 py-2' : 'px-4 py-3'}`}
      >
        <div className={`mx-auto w-full ${props.compact ? 'max-w-none space-y-1' : 'chat-content-track space-y-2'}`}>
          {props.hasMore && props.onLoadMore && (
            <div className="flex justify-center pb-2">
              <button
                type="button"
                onClick={props.onLoadMore}
                disabled={props.loadingMore || props.loading}
                data-testid="transcript-load-more"
                className="px-3 py-1 rounded-lg border border-border bg-surface text-xs text-fg-subtle hover:text-foreground cursor-pointer disabled:opacity-60"
              >
                {props.loadingMore ? '加载中…' : (props.loadMoreLabel ?? '加载更早消息')}
              </button>
            </div>
          )}

          {props.loading && messages.length === 0 ? (
            <div className="py-12 flex items-center justify-center gap-2 text-sm text-fg-muted" role="status">
              <Loader2 className="w-4 h-4 animate-spin" />
              消息加载中…
            </div>
          ) : messages.length === 0 && !props.liveTurnSlot ? (
            props.emptyState ?? (
              <div className="py-10 text-center text-xs text-fg-muted">暂无消息。</div>
            )
          ) : (
            rows.map((row) => {
              if (row.kind === 'date') {
                return (
                  <div key={row.id} className="flex items-center gap-3 py-2" data-testid="transcript-date-divider" title={row.createdAt}>
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                    <span className="text-[10px] text-fg-muted">{row.label}</span>
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                  </div>
                )
              }
              if (row.kind === 'unread') {
                return (
                  <div key={row.id} className="flex items-center gap-2 py-1" data-testid="transcript-unread-divider">
                    <span className="h-px flex-1 bg-info-fg/50" />
                    <span className="text-[10px] text-info-fg">未读</span>
                    <span className="h-px flex-1 bg-info-fg/50" />
                  </div>
                )
              }
              const m = row.message
              const meta = props.messageMetaById?.[m.id]
              return (
                <div key={m.id}>
                  {(meta?.audienceLabel || meta?.queueLabel) && (
                    <div
                      className="flex flex-wrap items-center gap-1.5 px-1 text-[10px] text-fg-muted"
                      data-testid={`message-meta-${m.id}`}
                    >
                      {meta.audienceLabel && (
                        <span className="inline-flex items-center gap-1" data-testid={`message-audience-${m.id}`}>
                          {m.audience === 'private' && <Lock className="h-2.5 w-2.5" aria-hidden="true" />}
                          {meta.audienceLabel}
                        </span>
                      )}
                      {meta.queueLabel && (
                        <span data-testid={`message-queue-${m.id}`}>{meta.queueLabel}</span>
                      )}
                    </div>
                  )}
                <MessageRow
                  message={m}
                  continuedSender={row.continuedSender}
                  groupPosition={row.kind === 'message' ? row.groupPosition : undefined}
                  timeLabel={row.timeLabel}
                  fullTimestamp={row.fullTimestamp}
                  highlighted={props.highlightedId === m.id}
                  compact={props.compact}
                  memberMeta={m.author.kind !== 'system' && m.author.memberId ? props.memberMetaById?.[m.author.memberId] : undefined}
                  replyPreview={m.replyToId ? (props.replyPreviewsById?.[m.id] ?? null) : undefined}
                  memberReceipts={props.memberReceiptsById?.[m.id]}
                  linkedBotMessages={props.linkedBotMessages}
                  linkedHandoffs={props.linkedHandoffs}
                  pendingToken={props.pendingToken}
                  tasks={props.tasks}
                  acting={props.acting}
                  actedMessageIds={props.actedMessageIds}
                  onReply={props.onReply}
                  onDiscussInDirect={props.onDiscussInDirect}
                  onOpenMember={handleOpenMember}
                  onOpenTask={props.onOpenTask}
                  onAnswerPermission={props.onAnswerPermission}
                  currentTaskId={props.currentTaskId}
                  extraFooter={props.renderMessageFooter?.(m)}
                />
                </div>
              )
            })
          )}

          {props.liveTurnSlot && <div data-testid="transcript-live-turn-slot">{props.liveTurnSlot}</div>}
        </div>
      </div>

      {hasNewBelow && (
        <button
          type="button"
          onClick={scrollToBottom}
          data-testid="transcript-new-messages"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 px-3 py-1 rounded-full bg-primary text-primary-fg text-xs shadow cursor-pointer"
        >
          <ArrowDown className="w-3 h-3" />
          有新消息
        </button>
      )}
    </div>
  )
}

export { ConversationErrorBoundary }
