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
import { AuthorAvatar, MessageAuthorRow } from './MessageAuthorRow'
import { MessageBlockRenderer } from './MessageBlockRenderer'
import { MemberRouteReceiptList } from './MemberRouteReceiptList'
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
    ['plan', 'approval', 'handoff', 'summary', 'status', 'timeline_event'].includes(block.kind)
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

          {message.replyToId && (
            <div className="mb-1 text-[11px] text-fg-muted">
              {props.replyPreview ? (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-surface px-1.5 py-0.5"
                  data-testid={`reply-preview-${message.id}`}
                  title={`${props.replyPreview.label}：${props.replyPreview.text}`}
                >
                  <CornerDownLeft className="h-3 w-3 shrink-0" aria-hidden="true" />
                  回复 {props.replyPreview.label}
                </span>
              ) : (
                <span data-testid="reply-unavailable">回复一条消息（原文不在当前可见范围）</span>
              )}
            </div>
          )}

          <div className={isUser ? 'flex flex-col items-end space-y-1' : 'space-y-1.5'}>
            {message.blocks.map((block, index) => (
              <MessageBlockRenderer
                key={`${message.id}:${block.kind}:${index}`}
                author={message.author}
                block={block}
                projectId={message.projectId}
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
