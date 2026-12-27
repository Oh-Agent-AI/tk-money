import { useEffect, useId, useState } from 'react'
import type { BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import type { MemberRouteReceipt } from '@shared/member-contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import { Layers, ChevronRight } from 'lucide-react'
import { useI18n } from '../../i18n/I18nProvider'
import { buildGroupSummaryCopy } from './activity-summary'
import { getRememberedOpen, setRememberedOpen } from './disclosure-state'
import { MessageRow } from './MessageRow'
import type {
  AnswerPermissionHandler,
  OpenTaskHandler,
  ReplyPreviewView,
  TranscriptMemberMeta
} from './transcript-types'

export interface WorkRoundGroupRowProps {
  groupKey: string
  messages: readonly ChatMessage[]
  highlightedId?: string | null
  expandedByDeepLink?: boolean
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  linkedHandoffs?: Readonly<Record<string, TaskHandoffRecordView>>
  pendingToken?: string | null
  tasks?: readonly Task[]
  acting?: boolean
  actedMessageIds?: readonly string[]
  memberMetaById?: Readonly<Record<string, TranscriptMemberMeta>>
  replyPreviewsById?: Readonly<Record<string, ReplyPreviewView>>
  memberReceiptsById?: Readonly<Record<string, readonly MemberRouteReceipt[]>>
  onReply?: (message: ChatMessage) => void
  onDiscussInDirect?: (message: ChatMessage) => void
  onOpenMember?: (memberId: string) => void
  onOpenTask?: OpenTaskHandler
  onAnswerPermission?: AnswerPermissionHandler
  currentTaskId?: string | null
  renderMessageFooter?: (message: ChatMessage) => React.ReactNode
}

export function WorkRoundGroupRow(props: WorkRoundGroupRowProps) {
  const { t } = useI18n()
  const containsHighlight = Boolean(
    props.highlightedId && props.messages.some((m) => m.id === props.highlightedId)
  )
  const forceOpen = Boolean(props.expandedByDeepLink || containsHighlight)
  const [open, setOpen] = useState(() =>
    getRememberedOpen(props.groupKey, forceOpen)
  )
  const bodyId = useId()

  useEffect(() => {
    if (forceOpen) setOpen(true)
  }, [forceOpen])

  const allItems = props.messages.flatMap((message) =>
    message.blocks.flatMap((block) => (block.kind === 'activity_group' ? block.items : []))
  )
  const summaryCopy = buildGroupSummaryCopy(
    allItems,
    (copy) => t(copy),
    t('chat.group.label'),
    props.messages.length
  )
  const summaryText = t(summaryCopy, { pluralKey: 'count' })
  const effectiveOpen = open || forceOpen

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    setRememberedOpen(props.groupKey, next)
  }

  return (
    <section
      className="min-w-0 rounded-lg px-1 py-0.5"
      data-testid="work-round-group"
      data-group-key={props.groupKey}
      data-open={effectiveOpen ? 'true' : 'false'}
    >
      <button
        type="button"
        aria-expanded={effectiveOpen}
        aria-controls={bodyId}
        aria-label={summaryText}
        onClick={toggle}
        className="flex w-full items-center gap-1.5 rounded-md py-0.5 text-left text-[12px] text-chat-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${effectiveOpen ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <Layers className="h-3 w-3 shrink-0 text-info-fg" aria-hidden="true" />
        <span className="min-w-0 truncate">{summaryText}</span>
      </button>
      {effectiveOpen && (
        <div id={bodyId} className="mt-1 ml-3 border-l border-border pl-3 space-y-1">
          {props.messages.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              continuedSender={false}
              highlighted={props.highlightedId === message.id}
              memberMeta={message.author.kind !== 'system' && message.author.memberId ? props.memberMetaById?.[message.author.memberId] : undefined}
              replyPreview={message.replyToId ? (props.replyPreviewsById?.[message.id] ?? null) : undefined}
              memberReceipts={props.memberReceiptsById?.[message.id]}
              linkedBotMessages={props.linkedBotMessages}
              linkedHandoffs={props.linkedHandoffs}
              pendingToken={props.pendingToken}
              tasks={props.tasks}
              acting={props.acting}
              actedMessageIds={props.actedMessageIds}
              defaultOpenDisclosure
              onReply={props.onReply}
              onDiscussInDirect={props.onDiscussInDirect}
              onOpenMember={props.onOpenMember}
              onOpenTask={props.onOpenTask}
              onAnswerPermission={props.onAnswerPermission}
              currentTaskId={props.currentTaskId}
              extraFooter={props.renderMessageFooter?.(message)}
            />
          ))}
        </div>
      )}
    </section>
  )
}
