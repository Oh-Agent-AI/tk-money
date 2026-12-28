import { Terminal } from 'lucide-react'
import type { BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import {
  assertNever,
  type ChatBlock,
  type MessageAuthor
} from '@shared/chat/contracts'
import { getBlockPresentation } from '@shared/chat/presentation'
import { ChatMarkdown } from './ChatMarkdown'
import { ThoughtDisclosure } from './ThoughtDisclosure'
import { ChatMessageSurface } from './ChatMessageSurface'
import { UserMessageBubble } from './UserMessageBubble'
import { SystemNoticeLine } from './SystemNoticeLine'
import { SummaryDividerRow } from './SummaryDividerRow'
import { RuntimePermissionCard } from './RuntimePermissionCard'
import { PlanMessageCard } from './PlanMessageCard'
import { WorkOrderConfirmCard } from './WorkOrderConfirmCard'
import { WorkBriefCard } from './WorkBriefCard'
import { ActivityGroupDisclosure } from './ActivityGroupDisclosure'
import { FailureNotice } from './FailureNotice'
import {
  BusinessApprovalCard,
  DocumentBotCard,
  HandoffCardShell,
  ProgressCardView
} from './BotCardShells'
import type {
  AnswerPermissionHandler,
  OpenTaskHandler
} from './transcript-types'

export interface MessageBlockRendererProps {
  author: MessageAuthor
  block: ChatBlock
  projectId: string
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  linkedHandoffs?: Readonly<Record<string, TaskHandoffRecordView>>
  pendingToken?: string | null
  tasks?: readonly Task[]
  acting?: boolean
  actedMessageIds?: readonly string[]
  senderLabel?: string
  fullTimestamp?: string
  blockKey?: string
  defaultOpenDisclosure?: boolean
  onOpenTask?: OpenTaskHandler
  onAnswerPermission?: AnswerPermissionHandler
}

export function MessageBlockRenderer(props: MessageBlockRendererProps) {
  const { author, block, projectId } = props
  const botById = props.linkedBotMessages ?? {}
  const isBotActed = (bot: BotMessage): boolean =>
    bot.actedAt !== null || (props.actedMessageIds?.includes(bot.id) ?? false)
  const resolveBot = (sourceMessageId: string): BotMessage | null => {
    const found = botById[sourceMessageId]
    return found && found.projectId === projectId ? found : null
  }

  switch (block.kind) {
    case 'text': {
      const presentation = getBlockPresentation(author, block)
      if (presentation === 'user_bubble') {
        return (
          <UserMessageBubble
            text={block.text}
            senderLabel={props.senderLabel}
            fullTimestamp={props.fullTimestamp}
          />
        )
      }
      if (presentation === 'compact_status') {
        return <SystemNoticeLine text={block.text} />
      }
      const planFailure = author.kind !== 'user' && block.text.startsWith('计划制定失败')
      return (
        <ChatMessageSurface
          role={planFailure ? 'action' : 'reply'}
          tone={planFailure ? 'danger' : 'neutral'}
          className={planFailure ? 'chat-body text-danger-fg' : undefined}
        >
          <div role={planFailure ? 'alert' : undefined}>
            {block.format === 'plain' ? (
              <p className="whitespace-pre-wrap break-words">{block.text}</p>
            ) : (
              <ChatMarkdown text={block.text} />
            )}
          </div>
        </ChatMessageSurface>
      )
    }

    case 'thought':
      return <ThoughtDisclosure text={block.text} />

    case 'plan': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot || bot.kind !== 'plan') {
        return <SystemNoticeLine text="计划卡片原记录不存在或当前不可见" />
      }
      return (
        <div data-testid={`chat-plan-card-${block.sourceMessageId}`}>
          <PlanMessageCard
            message={bot}
            projectId={projectId}
            acted={isBotActed(bot)}
            acting={props.acting ?? false}
            pendingToken={props.pendingToken ?? null}
          />
        </div>
      )
    }

    case 'approval': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot || bot.kind !== 'needs_you') {
        return <SystemNoticeLine text="审批卡片原记录不存在或当前不可见" />
      }
      return (
        <BusinessApprovalCard
          message={bot}
          acted={isBotActed(bot)}
          acting={props.acting ?? false}
          onOpenTask={props.onOpenTask}
        />
      )
    }

    case 'work_order': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot || bot.kind !== 'work_order') {
        return <SystemNoticeLine text="工单确认卡原记录不存在或当前不可见" />
      }
      return (
        <WorkOrderConfirmCard
          message={bot}
          acted={isBotActed(bot)}
          acting={props.acting ?? false}
        />
      )
    }

    case 'progress': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot || bot.kind !== 'progress') {
        return <SystemNoticeLine text="进度原记录不存在或当前不可见" />
      }
      return <ProgressCardView message={bot} tasks={props.tasks} onOpenTask={props.onOpenTask} />
    }

    case 'report':
    case 'retrospective': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot) {
        return (
          <SystemNoticeLine
            text={block.kind === 'report' ? '报告原记录不存在或当前不可见' : '复盘原记录不存在或当前不可见'}
          />
        )
      }
      return (
        <DocumentBotCard
          message={bot}
          variant={block.kind}
          acted={isBotActed(bot)}
          acting={props.acting ?? false}
          onOpenTask={props.onOpenTask}
        />
      )
    }

    case 'summary': {
      const bot = resolveBot(block.sourceMessageId)
      if (!bot || bot.kind !== 'summary') {
        return <SystemNoticeLine text="摘要原记录不存在或当前不可见" />
      }
      return <SummaryDividerRow message={bot} />
    }

    case 'runtime_permission':
      return <RuntimePermissionCard block={block} onAnswer={props.onAnswerPermission} />

    case 'artifact_refs':
      return (
        <div className="flex items-center gap-1.5 flex-wrap" data-testid="artifact-refs-row">
          {block.refs.map((ref, index) => (
            <span
              key={`${ref.artifactId}-${ref.versionNo}-${index}`}
              className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle"
            >
              产物 {ref.artifactId} · v{ref.versionNo}
            </span>
          ))}
        </div>
      )

    case 'quoted_message':
      if (!block.quote.authorized) {
        return (
          <div className="max-w-[78%] text-[11px] text-fg-muted px-2.5 py-1.5 rounded-lg bg-surface" data-testid="quoted-message-redacted">
            引用消息当前不可见（无权限或已撤权）
          </div>
        )
      }
      return (
        <div
          className="max-w-full text-xs border-l-2 border-info-fg/50 pl-2.5 py-1 text-fg-subtle"
          data-testid="quoted-message-card"
        >
          <div className="text-[10px] text-fg-muted mb-0.5">引用 {block.quote.authorLabel ?? '成员'}</div>
          <p className="whitespace-pre-wrap break-words">{block.quote.excerpt}</p>
        </div>
      )

    case 'handoff': {
      const handoff = props.linkedHandoffs?.[block.handoffId]
      if (!handoff) return <SystemNoticeLine text="交接卡片原记录不存在或当前不可见" />
      return <HandoffCardShell handoff={handoff} />
    }

    case 'work_brief':
      // 简报卡：事实段只由宿主生成，自述段标注成员说法（WorkBriefCard 内部分区展示）
      return (
        <WorkBriefCard
          brief={block.brief}
          memberLabel={author.kind === 'system' ? undefined : author.displayName}
          timestamp={props.fullTimestamp}
        />
      )

    case 'tool_activity':
      return (
        <div
          className="flex items-center gap-2 py-0.5 text-[length:var(--chat-text-caption)] text-chat-muted"
          data-testid="tool-activity-row"
        >
          <Terminal className="h-3 w-3 shrink-0 text-info-fg" aria-hidden="true" />
          <span className="truncate text-chat-foreground">{block.label}</span>
          {block.status && <span className="shrink-0 font-mono text-[10px] text-fg-muted">{block.status}</span>}
        </div>
      )

    case 'timeline_event':
      return (
        <SystemNoticeLine
          text={block.summary}
          label={block.eventKind === 'change' ? '正式变更' : '任务动态'}
        />
      )

    case 'status':
      return (
        <SystemNoticeLine
          text={block.text}
          label={block.text.startsWith('欢迎来到') ? undefined : '任务动态'}
          tone={block.text.startsWith('会话错误') ? 'error' : 'neutral'}
        />
      )

    case 'activity_group':
      return (
        <ActivityGroupDisclosure
          title={block.title}
          items={block.items}
          {...(props.blockKey ? { groupKey: props.blockKey } : {})}
          defaultOpen={props.defaultOpenDisclosure ?? false}
        />
      )

    case 'failure_notice':
      return (
        <FailureNotice
          failure={block.failure}
          recovered={block.recovered}
          defaultDiagnosticOpen={props.defaultOpenDisclosure ?? false}
          {...(props.blockKey ? { storageKey: props.blockKey } : {})}
        />
      )

    default:
      return assertNever(block)
  }
}
