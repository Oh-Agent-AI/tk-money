import type { ReactNode } from 'react'
import type { BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import type { MemberRouteReceipt } from '@shared/member-contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import {
  blockMeta,
  canDiscussMessageInDirect,
  canReplyToMessage
} from '@shared/chat/presentation'
import { formatMessageTime } from '@shared/chat/grouping'
import { Kanban, CornerDownLeft, Copy, MessagesSquare } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { TASK_STATUS_META } from '@renderer/components/task-card/meta'
import type { ChatCopy } from '@shared/chat/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { AuthorAvatar, MessageAuthorRow } from './MessageAuthorRow'
import { MessageBlockRenderer } from './MessageBlockRenderer'
import { MemberRouteReceiptList } from './MemberRouteReceiptList'
import { extractLinkedTasksForMessage } from './chat-task-links'
import type {
  AnswerPermissionHandler,
  OpenTaskHandler,
  ReplyPreviewView,
  TranscriptMemberMeta
} from './transcript-types'

export interface MessageRowProps {
  message: ChatMessage
  continuedSender?: boolean
  timeLabel?: string
  fullTimestamp?: string
  highlighted?: boolean
  compact?: boolean
  memberMeta?: TranscriptMemberMeta
  replyPreview?: ReplyPreviewView | null
  memberReceipts?: readonly MemberRouteReceipt[]
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  linkedHandoffs?: Readonly<Record<string, TaskHandoffRecordView>>
  pendingToken?: string | null
  tasks?: readonly Task[]
  acting?: boolean
  actedMessageIds?: readonly string[]
  onReply?: (message: ChatMessage) => void
  onDiscussInDirect?: (message: ChatMessage) => void
  onOpenMember?: (memberId: string) => void
  onOpenTask?: OpenTaskHandler
  onAnswerPermission?: AnswerPermissionHandler
  currentTaskId?: string | null
  defaultOpenDisclosure?: boolean
  extraFooter?: ReactNode
  /**
   * 发送者分组内的位置：由 Transcript 计算。
   * 'start' = 该组第一条尚未署名过的消息（即使这条只有思考，也占头像列）；
   * 'continued' = 组内已经有消息署过名。不传时退回按 continuedSender 判定。
   */
  groupPosition?: 'start' | 'continued'
}

export function messagePlainText(message: Pick<ChatMessage, 'blocks'>): string {
  return message.blocks
    .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
}

function DeliveryDedupNotice({ copy, targetMessageId }: { copy: ChatCopy; targetMessageId: string }) {
  const { t } = useI18n()
  const jump = (): void => {
    const target = typeof document !== 'undefined'
      ? document.getElementById(`chat-msg-${targetMessageId}`)
      : null
    target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    target?.focus?.()
  }
  return (
    <button
      type="button"
      data-testid={`delivery-dedup-link-${targetMessageId}`}
      onClick={jump}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-info-fg underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
    >
      {t(copy)}
    </button>
  )
}

export function MessageRow(props: MessageRowProps) {
  const { message } = props
  const continued = props.continuedSender ?? false
  const timeLabel = props.timeLabel ?? formatMessageTime(message.createdAt)
  const fullTimestamp = props.fullTimestamp ?? message.createdAt
  const isUser = message.author.kind === 'user'
  const isSystem = message.author.kind === 'system'
  const headerEligible = message.blocks.some((block) => blockMeta[block.kind].showAuthorHeader)
  const groupPosition = props.groupPosition
  const showAuthorHeader =
    !isUser &&
    !isSystem &&
    headerEligible &&
    (groupPosition ? groupPosition === 'start' : !continued)

  // 有署名的消息统一走「头像列 + 内容列」：名字、思考、正文共用同一条左边界，
  // 连续消息保留空头像列，正文不会左右跳动。
  const useGutter = !isUser && !isSystem && (groupPosition ? true : showAuthorHeader || continued)

  const structuredOnly = message.blocks.length > 0 && message.blocks.every(block =>
    ['plan', 'approval', 'handoff', 'summary', 'status', 'timeline_event', 'work_brief', 'activity_group'].includes(block.kind)
  )
  const showReply = Boolean(props.onReply) && canReplyToMessage(message) && !structuredOnly
  const showDiscuss = Boolean(props.onDiscussInDirect) && canDiscussMessageInDirect(message) && !structuredOnly
  const showTask = Boolean(message.taskId) && message.taskId !== props.currentTaskId
  const plainText = structuredOnly ? '' : messagePlainText(message)
  const planFailed = !isUser && plainText.startsWith('计划制定失败')
  const linkedBots = Object.values(props.linkedBotMessages ?? {})
  const sourceBot = planFailed
    ? linkedBots.find((bot) => (
        bot.projectId === message.projectId &&
        bot.text.trim() === plainText &&
        bot.actions.some((action) => action.type === 'regenerate_plan')
      )) ?? null
    : message.source.kind === 'bot_message'
      ? props.linkedBotMessages?.[message.source.id] ?? null
      : null
  const planRetryAction = sourceBot?.actions.find((action) => action.type === 'regenerate_plan') ?? null
  const linkedTasks = extractLinkedTasksForMessage({
    message,
    sourceBot,
    tasks: props.tasks,
    currentTaskId: props.currentTaskId,
    structuredOnly,
    plainText
  })

  const handleCopy = (): void => {
    if (!plainText) return
    void globalThis.navigator?.clipboard?.writeText?.(plainText).catch(() => undefined)
  }

  return (
    <article
      id={`chat-msg-${message.id}`}
      data-testid={`chat-message-${message.id}`}
      data-message-id={message.id}
      className={`group relative py-1 ${props.highlighted ? 'rounded-lg bg-info-surface/30 ring-1 ring-info-fg/40 px-2' : ''} ${props.compact ? 'text-xs' : ''}`}
    >
      <div className={useGutter ? 'flex items-start gap-2.5' : ''}>
        {useGutter && (
          <div className="w-6 shrink-0 pt-0.5">
            {showAuthorHeader ? (
              <AuthorAvatar author={message.author} onOpenMember={props.onOpenMember} />
            ) : null}
          </div>
        )}

        <div className="min-w-0 flex-1">
          {showAuthorHeader && (
            <MessageAuthorRow
              author={message.author}
              shortId={props.memberMeta?.shortId}
              roleLabel={props.memberMeta?.roleLabel}
              timeLabel={timeLabel}
              fullTimestamp={fullTimestamp}
              onOpenMember={props.onOpenMember}
              hideAvatar
            />
          )}

          <div className={isUser ? 'flex flex-col items-end space-y-1' : 'space-y-1.5'}>
            {message.deliveryDeduplicated && (
              <DeliveryDedupNotice
                copy={message.deliveryDeduplicated.copy}
                targetMessageId={message.deliveryDeduplicated.targetMessageId}
              />
            )}
            {message.blocks.map((block, index) => (
              <MessageBlockRenderer
                key={`${message.id}:${block.kind}:${index}`}
                author={message.author}
                block={block}
                projectId={message.projectId}
                blockKey={`${message.id}:${block.kind}:${index}`}
                defaultOpenDisclosure={
                  props.defaultOpenDisclosure || props.highlighted ? true : undefined
                }
                linkedBotMessages={props.linkedBotMessages}
                linkedHandoffs={props.linkedHandoffs}
                pendingToken={props.pendingToken}
                tasks={props.tasks}
                acting={props.acting}
                actedMessageIds={props.actedMessageIds}
                senderLabel={
                  isUser && block.kind === 'text' && !continued
                    ? message.author.displayName
                    : undefined
                }
                fullTimestamp={fullTimestamp}
                onOpenTask={props.onOpenTask}
                onAnswerPermission={props.onAnswerPermission}
              />
            ))}
          </div>

          {linkedTasks.length > 0 && (
            <div
              data-testid="message-task-links"
              className="mt-1.5 flex flex-wrap items-center gap-1.5"
            >
              {linkedTasks.map((item) => {
                const statusMeta = item.status ? TASK_STATUS_META[item.status] : null
                return (
                  <button
                    key={item.taskId}
                    type="button"
                    data-testid={`message-task-chip-${item.taskId}`}
                    onClick={() => {
                      if (props.onOpenTask) props.onOpenTask(item.taskId)
                      else useAdeStore.getState().selectTask(item.taskId)
                    }}
                    title={`查看任务：${item.title}`}
                    className="inline-flex items-center gap-1.5 max-w-full rounded-lg border border-border/80 bg-surface/70 hover:bg-hover hover:border-info-fg/40 px-2.5 py-1 text-[11px] transition-colors cursor-pointer"
                  >
                    <Kanban className="w-3 h-3 shrink-0 text-info-fg" aria-hidden="true" />
                    <span className="truncate max-w-[260px] font-medium text-foreground">
                      {item.title}
                    </span>
                    {statusMeta && (
                      <span
                        className={`text-[10px] px-1.5 py-0.2 rounded border shrink-0 ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {planFailed && sourceBot && planRetryAction && (
            <div className="mt-1.5">
              <button
                type="button"
                data-testid="plan-retry-button"
                disabled={sourceBot.actedAt !== null || props.acting === true}
                onClick={() => {
                  void useBotStore.getState().act(message.projectId, sourceBot.id, planRetryAction.id)
                }}
                className="rounded-lg border border-danger-fg/40 bg-card px-3 py-1 text-xs font-medium text-danger-fg hover:bg-hover cursor-pointer disabled:opacity-50"
              >
                {sourceBot.actedAt !== null ? '已重试规划' : '重试规划'}
              </button>
            </div>
          )}

          {props.memberReceipts && props.memberReceipts.length > 0 && (
            <div className="mt-1">
              <MemberRouteReceiptList receipts={props.memberReceipts} compact />
            </div>
          )}

          {props.extraFooter}

          {(showReply || showDiscuss || showTask || plainText) && (
            <div className={`mt-1 flex items-center gap-3 flex-wrap text-[11px] text-fg-muted opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto ${isUser ? 'justify-end' : ''}`}>
              {showTask && (
                <button
                  type="button"
                  data-testid={`message-open-task-${message.id}`}
                  onClick={() => {
                    if (!message.taskId) return
                    if (props.onOpenTask) props.onOpenTask(message.taskId)
                    else useAdeStore.getState().selectTask(message.taskId)
                  }}
                  className="inline-flex items-center gap-1 text-info-fg hover:underline cursor-pointer"
                  title="打开关联任务"
                >
                  <Kanban className="w-3 h-3" />
                  定位任务
                </button>
              )}
              {showReply && (
                <button
                  type="button"
                  data-testid={`message-reply-${message.id}`}
                  onClick={() => props.onReply?.(message)}
                  className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                >
                  <CornerDownLeft className="w-3 h-3" />
                  回复
                </button>
              )}
              {showDiscuss && (
                <button
                  type="button"
                  data-testid={`message-discuss-direct-${message.id}`}
                  onClick={() => props.onDiscussInDirect?.(message)}
                  className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                >
                  <MessagesSquare className="w-3 h-3" />
                  打开跟进继续讨论
                </button>
              )}
              {plainText && (
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                  aria-label="复制消息正文"
                >
                  <Copy className="w-3 h-3" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  )
}
