import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AtSign,
  ChevronRight,
  Users,
  CircleAlert,
  CornerDownLeft,
  FolderKanban,
  Gauge,
  Kanban,
  Loader2,
  Send,
  Settings2,
  X
} from 'lucide-react'
import type { BotMessage, Task } from '@shared/contracts'
import type { TeamMemberView, TeamMessageView } from '@shared/team-contracts'
import { TEAM_MAX_MENTIONS, TEAM_TEXT_MAX_CHARS } from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  TEAM_SYNC_POLL_MS,
  describeTeamReceipt,
  isVisibleProjectMessage,
  resolveBotMessageForRow,
  resolveTeamAuthor,
  useTeamStore
} from '@renderer/store/useTeamStore'
import { DEFAULT_BOT_NAME } from '@renderer/lib/workspace-views'
import { formatDateTime } from '@renderer/components/task-card/meta'
import { BotTextBody, ChatMessageItem } from '../chat/ChatMessage'
import { PlanMessageCard } from '../chat/PlanMessageCard'
import { coordinatorHasAgent, findCoordinatorBinding, RUNTIME_SHORT_NAME } from '../chat/agent-switcher-helpers'

export function openTeamTaskOnBoard(taskId: string): void {
  useUiShellStore.getState().openProjectBoard('board')
  useAdeStore.getState().selectTask(taskId)
}

export function openTeamBudgetSettings(): void {
  useUiShellStore.getState().openProjectBoard('settings')
}

export interface TeamMessageRowProps {
  message: TeamMessageView
  projectId: string
  members: readonly TeamMemberView[]
  botName: string
  botMessage?: BotMessage | null
  replyParent?: TeamMessageView | null
  replyParentLabel?: string | null
  tasks: readonly Task[]
  acted: boolean
  acting: boolean
  pendingToken: string | null
  highlighted?: boolean
  onJumpToMessage?: (messageId: string) => void
  onReply?: (messageId: string) => void
  onOpenMember?: (memberId: string) => void
  onOpenTask?: (taskId: string) => void
}

export function TeamMessageRow(props: TeamMessageRowProps) {
  const { message, projectId } = props
  if (!isVisibleProjectMessage(message, projectId)) return null

  const botMessage = props.botMessage ?? resolveBotMessageForRow(message, {})
  const author = resolveTeamAuthor(message, props.members, props.botName, botMessage)
  const member = props.members.find(m =>
    m.projectId === projectId && m.id === message.authorMemberId && m.kind === author.kind
  )
  const task = message.taskId
    ? props.tasks.find((t) => t.id === message.taskId && t.projectId === projectId) ?? null
    : null
  const showChatCard =
    botMessage != null &&
    botMessage.projectId === projectId &&
    (botMessage.kind === 'needs_you' || botMessage.kind === 'progress')
  const bodyText = message.body ?? botMessage?.text ?? ''

  return (
    <article
      id={`team-msg-${message.id}`}
      data-testid={`team-message-${message.id}`}
      className={`rounded-xl border px-3.5 py-2.5 space-y-2 transition-colors ${
        props.highlighted
          ? 'border-info-fg/60 bg-info-surface/40'
          : author.kind === 'system'
            ? 'border-border/70 bg-surface/60'
            : 'border-border bg-panel'
      }`}
    >
      <div className="flex items-center gap-2 flex-wrap text-xs">
        {member && member.kind !== 'user' && props.onOpenMember && (
          <button
            type="button"
            aria-label={`查看 ${author.label} 的成员资料`}
            title={member.shortId ? `${author.label} · #${member.shortId}` : author.label}
            onClick={() => props.onOpenMember?.(member.id)}
            className="grid size-7 shrink-0 place-items-center rounded-full bg-selected text-foreground cursor-pointer hover:bg-hover focus-visible:outline-2"
          >
            {Array.from(author.label)[0]}
          </button>
        )}
        <span className="font-semibold text-foreground" data-testid={`team-author-${message.id}`}>
          {author.label}
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded-md border bg-surface border-border text-fg-subtle">
          {author.badge}
        </span>
        {message.mode !== 'discuss' && (
          <span className="text-[10px] text-fg-muted">{message.mode === 'notice' ? '通知' : '提问'}</span>
        )}
        <span className="text-[10px] text-fg-muted font-mono ml-auto shrink-0">
          {formatDateTime(message.createdAt)}
        </span>
      </div>

      {message.replyToId && (
        <div className="text-[11px] text-fg-muted">
          {props.replyParent && props.onJumpToMessage ? (
            <button
              type="button"
              onClick={() => props.onJumpToMessage?.(props.replyParent!.id)}
              className="text-info-fg hover:underline text-left cursor-pointer truncate max-w-full"
              data-testid={`team-reply-jump-${message.id}`}
            >
              回复 {props.replyParentLabel ?? '消息'}：
              {(props.replyParent.body ?? '').slice(0, 40) || '查看原文'}
            </button>
          ) : (
            <span data-testid={`team-reply-unavailable-${message.id}`}>
              回复一条消息（原文不在当前可见范围，不显示标题或路径）
            </span>
          )}
        </div>
      )}

      {botMessage?.kind === 'plan' && botMessage.projectId === projectId ? (
        <div data-testid={`team-plan-card-${message.id}`}>
          <PlanMessageCard
            message={botMessage}
            projectId={projectId}
            acted={props.acted}
            acting={props.acting}
            pendingToken={props.pendingToken}
          />
        </div>
      ) : showChatCard && botMessage ? (
        <ChatMessageItem
          message={botMessage}
          projectId={projectId}
          tasks={props.tasks as Task[]}
          acted={props.acted}
          acting={props.acting}
          pendingToken={props.pendingToken}
          botName={props.botName}
        />
      ) : (
        bodyText && (
          <div className="text-sm text-foreground leading-relaxed" data-testid={`team-body-${message.id}`}>
            <BotTextBody text={bodyText} />
          </div>
        )
      )}

      {message.artifactRefs.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {message.artifactRefs.map((ref, index) => (
            <span
              key={`${ref.artifactId}-${ref.versionNo}-${index}`}
              className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle"
            >
              产物引用 v{ref.versionNo}
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap pt-0.5">
        {message.taskId && (
          <button
            type="button"
            onClick={() => (props.onOpenTask ?? openTeamTaskOnBoard)(message.taskId!)}
            data-testid={`team-open-task-${message.id}`}
            title={task?.title ?? '在项目看板打开并定位该任务'}
            className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md border border-border bg-surface text-info-fg hover:underline cursor-pointer"
          >
            <Kanban className="w-3 h-3" />
            {task?.title ? `看板定位：${task.title}` : '返回看板定位任务'}
          </button>
        )}
        {props.onReply && (
          <button
            type="button"
            onClick={() => props.onReply?.(message.id)}
            className="inline-flex items-center gap-1 text-[11px] text-fg-muted hover:text-foreground cursor-pointer"
          >
            <CornerDownLeft className="w-3 h-3" />
            回复
          </button>
        )}
      </div>
    </article>
  )
}

export function ProjectTeamChatPanel({ projectId: explicitProjectId }: { projectId?: string }) {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const projectId = explicitProjectId !== undefined ? explicitProjectId : selectedProjectId
  const project = useAdeStore(
    (s) => s.projects.find((p) => p.id === projectId) ?? null
  )
  const tasks = useAdeStore((s) => s.tasks)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)

  const botProfile = useBotStore((s) => s.profile)
  const botStatus = useBotStore((s) => s.status)
  const botStoreMessages = useBotStore((s) => s.messages)
  const botActing = useBotStore((s) => s.acting)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)

  const groupTitle = useTeamStore(s => s.projectId === projectId ? s.groupTitle : null)
  const teamMembers = useTeamStore((s) => s.members)
  const members = useMemo(() => {
    if (!botProfile || botProfile.projectId !== projectId) return teamMembers
    return teamMembers.map(member => member.kind === 'manager' && member.projectId === projectId
      ? { ...member, displayName: botProfile.name }
      : member)
  }, [botProfile, projectId, teamMembers])
  const messages = useTeamStore((s) => s.messages)
  const teamBotMessagesById = useTeamStore((s) => s.botMessagesById)
  const hasMore = useTeamStore((s) => s.hasMore)
  const loading = useTeamStore((s) => s.loading)
  const loadingMore = useTeamStore((s) => s.loadingMore)
  const syncing = useTeamStore((s) => s.syncing)
  const sending = useTeamStore((s) => s.sending)
  const error = useTeamStore((s) => s.error)
  const sendError = useTeamStore((s) => s.sendError)
  const lastReceipt = useTeamStore((s) => s.lastReceipt)
  const lastSentTaskId = useTeamStore((s) => s.lastSentTaskId)
  const draft = useTeamStore((s) => s.draft)
  const selectedMentionIds = useTeamStore((s) => s.selectedMentionIds)
  const requestReply = useTeamStore((s) => s.requestReply)
  const replyToId = useTeamStore((s) => s.replyToId)
  const taskContextId = useTeamStore((s) => s.taskId)

  const [mentionMenuOpen, setMentionMenuOpen] = useState(false)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    void useTeamStore.getState().openProject(projectId ?? null)
    if (projectId) void useAdeStore.getState().loadRuntimeBindings(projectId)
  }, [projectId])

  useEffect(() => {
    if (!projectId) return
    const unsubscribe = window.ade?.team?.onChanged?.((hint) => {
      if (hint.projectId === projectId) {
        void useTeamStore.getState().syncChanges()
      }
    })
    const timer = setInterval(() => {
      void useTeamStore.getState().refresh()
    }, TEAM_SYNC_POLL_MS)
    return () => {
      unsubscribe?.()
      clearInterval(timer)
    }
  }, [projectId])

  const botName =
    botProfile && botProfile.projectId === projectId && botProfile.name.trim()
      ? botProfile.name.trim()
      : DEFAULT_BOT_NAME
  const managerBinding = findCoordinatorBinding(runtimeBindings)
  const hasAgent = coordinatorHasAgent(runtimeBindings)

  const botById = useMemo(() => {
    const merged: Record<string, BotMessage> = { ...teamBotMessagesById }
    for (const m of botStoreMessages) {
      if (m.projectId === projectId) merged[m.id] = m
    }
    return merged
  }, [teamBotMessagesById, botStoreMessages, projectId])

  const visibleMessages = useMemo(
    () => (projectId ? messages.filter((m) => isVisibleProjectMessage(m, projectId)) : []),
    [messages, projectId]
  )
  const messageById = useMemo(
    () => new Map(visibleMessages.map((m) => [m.id, m])),
    [visibleMessages]
  )

  const projectTasks = useMemo(
    () => (projectId ? tasks.filter((t) => t.projectId === projectId) : []),
    [tasks, projectId]
  )
  const runningCount = projectTasks.filter((t) => t.status === 'running').length
  const activeMembers = members.filter((m) => m.status === 'active')
  const mentionCandidates = activeMembers.filter((m) => m.kind !== 'user')
  const lastMessageId = visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : ''

  useEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
  }, [lastMessageId, loading])

  const pendingToken =
    botStatus && projectId && botStatus.projectId === projectId
      ? botStatus.pendingPlanPreviewToken
      : null
  const replyParent = replyToId ? messageById.get(replyToId) ?? null : null
  const canSend = Boolean(draft.trim()) && !sending && Boolean(projectId) && lastReceipt?.sendState !== 'uncertain'
  const overLimit = draft.length > TEAM_TEXT_MAX_CHARS

  const handleOpenBoard = (): void => {
    useUiShellStore.getState().openProjectBoard('board')
  }

  const handleJumpToMessage = (targetId: string): void => {
    setHighlightedId(targetId)
    if (typeof document !== 'undefined') {
      document.getElementById(`team-msg-${targetId}`)?.scrollIntoView?.({ block: 'center' })
    }
  }

  if (!projectId) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-fg-muted bg-background">
        请先在左侧选择或创建项目以进入工作群
      </div>
    )
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-background text-foreground" data-testid="project-team-chat">
      <header className="px-4 py-2.5 border-b border-border bg-panel/70 space-y-2 shrink-0" data-testid="team-chat-header">
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            aria-label="群信息与设置"
            className="flex items-center gap-2 min-w-0 max-w-full rounded-md px-2 py-1 hover:bg-hover cursor-pointer"
            onClick={() => useUiShellStore.getState().openGroupInspector(projectId)}
          >
            <Users className="size-4 shrink-0 text-info-fg" aria-hidden="true" />
            <strong className="truncate text-sm">{groupTitle ?? `${project?.name ?? '项目'} · 工作群`}</strong>
            <span className="text-xs text-fg-muted shrink-0">成员 {activeMembers.length}</span>
            <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
          </button>

          <div className="ml-auto flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={handleOpenBoard}
              data-testid="team-runs-entry"
              title="打开任务看板查看运行中的任务"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-[11px] text-fg-subtle hover:text-foreground cursor-pointer"
            >
              <Gauge className="w-3 h-3" />
              运行 {runningCount}
            </button>
            <button
              type="button"
              onClick={openTeamBudgetSettings}
              data-testid="team-budget-entry"
              title="打开项目设置中的费用授权与预算"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-[11px] text-fg-subtle hover:text-foreground cursor-pointer"
            >
              预算 {project ? (project.productionBudgetConfirmed ? `$${project.budgetDailyUsd}/日` : '未授权') : '—'}
            </button>
            <button
              type="button"
              onClick={handleOpenBoard}
              data-testid="team-board-entry"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-[11px] text-foreground hover:bg-hover cursor-pointer"
            >
              <FolderKanban className="w-3 h-3" />
              看板
            </button>
            <button
              type="button"
              onClick={() => useUiShellStore.getState().setMainView('chat')}
              title="打开原管家独立对话（原入口保留）"
              data-testid="team-legacy-chat-entry"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-[11px] text-fg-subtle hover:text-foreground cursor-pointer"
            >
              原管家对话
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 text-[11px] text-fg-muted flex-wrap">
          <span>默认收件人：{botName}</span>
          {hasAgent && managerBinding ? (
            <span>管家 Runtime：{RUNTIME_SHORT_NAME[managerBinding.runtimeId] ?? managerBinding.runtimeId}（已绑定）</span>
          ) : (
            <span className="text-warning-fg">管家 Runtime：待配置</span>
          )}
          {syncing && <span className="inline-flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" />同步中</span>}
        </div>
      </header>

      {!hasAgent && (
        <div
          data-testid="team-runtime-unconfigured"
          className="px-4 py-2 border-b border-amber-500/30 bg-warning-surface text-[11px] text-warning-fg flex items-center justify-between gap-2 shrink-0"
        >
          <span>管家 Runtime 待配置：仍可正常进入、发言和查看历史，未配置前不会启动模型进程或生成回复。</span>
          <button
            type="button"
            onClick={() => useUiShellStore.getState().openRightPanel('bot')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-500/40 bg-panel text-foreground cursor-pointer shrink-0"
          >
            <Settings2 className="w-3 h-3" />
            配置 Runtime
          </button>
        </div>
      )}

      {error && (
        <div className="px-4 py-1.5 border-b border-border bg-danger-surface text-[11px] text-danger-fg flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">同步提示：{error}</span>
          <button
            type="button"
            onClick={() => void useTeamStore.getState().refresh()}
            className="underline cursor-pointer shrink-0"
          >
            重试同步
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current
          if (el) stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
        className="flex-1 min-h-0 overflow-y-auto px-4 py-3"
      >
        <div className="max-w-[820px] mx-auto w-full space-y-3">
          {hasMore && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => void useTeamStore.getState().loadMore()}
                disabled={loadingMore}
                data-testid="team-load-more"
                className="px-3 py-1 rounded-lg border border-border bg-surface text-xs text-fg-subtle hover:text-foreground cursor-pointer disabled:opacity-60"
              >
                {loadingMore ? '加载中…' : '加载更多历史消息'}
              </button>
            </div>
          )}
          {loading && visibleMessages.length === 0 ? (
            <div className="py-12 flex items-center justify-center gap-2 text-sm text-fg-muted">
              <Loader2 className="w-4 h-4 animate-spin" />
              群消息加载中…
            </div>
          ) : visibleMessages.length === 0 ? (
            <div className="py-10 text-center space-y-2 text-xs text-fg-muted">
              <p>还没有群消息。可直接在下方输入目标或问题，默认发给管家。</p>
              {!hasAgent && <p className="text-warning-fg">当前管家 Runtime 待配置，消息会先保存，不会假装已有回复。</p>}
            </div>
          ) : (
            visibleMessages.map((m) => {
              const linkedBot = resolveBotMessageForRow(m, botById)
              const parent = m.replyToId ? messageById.get(m.replyToId) ?? null : null
              const parentAuthor = parent
                ? resolveTeamAuthor(parent, members, botName, resolveBotMessageForRow(parent, botById))
                : null
              const botRowId = linkedBot?.id ?? m.botMessageId ?? m.sourceId
              return (
                <TeamMessageRow
                  key={m.id}
                  message={m}
                  projectId={projectId}
                  members={members}
                  botName={botName}
                  botMessage={linkedBot}
                  replyParent={parent}
                  replyParentLabel={parentAuthor?.label ?? null}
                  tasks={projectTasks}
                  acted={
                    (m.actedAt ?? linkedBot?.actedAt) != null ||
                    (botRowId != null && actedMessageIds.includes(botRowId))
                  }
                  acting={botActing}
                  pendingToken={pendingToken}
                  highlighted={highlightedId === m.id}
                  onJumpToMessage={handleJumpToMessage}
                  onReply={(id) => {
                    useTeamStore.getState().setReplyTo(id)
                    textareaRef.current?.focus()
                  }}
                  onOpenMember={id => {
                    const shell = useUiShellStore.getState()
                    if (members.some(member => member.id === id && member.kind === 'manager')) {
                      shell.setRightPanelExpanded(false)
                      shell.openRightPanel('bot')
                    } else {
                      shell.openGroupInspector(projectId, id)
                    }
                  }}
                  onOpenTask={openTeamTaskOnBoard}
                />
              )
            })
          )}
        </div>
      </div>

      <div className="px-4 pb-3 pt-1.5 border-t border-border bg-panel/50 space-y-2 shrink-0">
        <div className="max-w-[820px] mx-auto w-full space-y-2">
          {replyToId && (
            <div className="flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg bg-surface border border-border text-fg-subtle">
              <span className="truncate">
                {replyParent
                  ? `回复：${(replyParent.body ?? '').slice(0, 60) || '所选消息'}`
                  : '回复所选消息（原消息不在当前可见范围）'}
              </span>
              <button
                type="button"
                onClick={() => useTeamStore.getState().setReplyTo(null)}
                aria-label="取消回复"
                className="p-0.5 rounded hover:bg-hover cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="flex items-center gap-1.5 flex-wrap relative">
            <span className="text-[11px] text-fg-muted" data-testid="team-default-target">
              {selectedMentionIds.length === 0
                ? `默认发给管家（${botName}）`
                : `已显式选择 ${selectedMentionIds.length} 位收件人`}
            </span>
            <button
              type="button"
              onClick={() => setMentionMenuOpen((open) => !open)}
              data-testid="team-mention-trigger"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border bg-surface text-[11px] text-fg-subtle hover:text-foreground cursor-pointer"
            >
              <AtSign className="w-3 h-3" />
              选择 @成员
            </button>
            {selectedMentionIds.map((id) => {
              const m = members.find((member) => member.id === id)
              const label = m ? m.displayName + (m.shortId ? " #" + m.shortId : "") : "已失效成员"
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30"
                >
                  {label}
                  <button
                    type="button"
                    onClick={() => useTeamStore.getState().toggleMention(id)}
                    aria-label={`移除提及 ${label}`}
                    className="cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </span>
              )
            })}
            {selectedMentionIds.length > 0 && (
              <label
                data-testid="team-request-reply-toggle"
                className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-md border border-border bg-surface text-fg-subtle cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  checked={requestReply}
                  onChange={(e) => useTeamStore.getState().setRequestReply(e.target.checked)}
                  className="accent-info-fg cursor-pointer"
                />
                请求回复
              </label>
            )}
            <select
              value={taskContextId ?? ''}
              onChange={(e) => useTeamStore.getState().setTaskContext(e.target.value || null)}
              aria-label="关联任务（可选）"
              className="ml-auto text-[11px] rounded-md bg-surface border border-border px-2 py-1 text-fg-subtle"
            >
              <option value="">不关联任务</option>
              {projectTasks.map((t) => (
                <option key={t.id} value={t.id}>
                  关联：{t.title.slice(0, 24)}
                </option>
              ))}
            </select>

            {mentionMenuOpen && (
              <div
                data-testid="team-mention-menu"
                className="absolute left-0 bottom-7 z-20 max-h-[45vh] overflow-y-auto w-64 rounded-xl border border-border bg-panel shadow-lg p-2 space-y-1"
              >
                <div className="flex items-center justify-between text-[11px] text-fg-muted px-1">
                  <span>仅点选成员才产生定向提及（最多 {TEAM_MAX_MENTIONS} 人）</span>
                  <button
                    type="button"
                    onClick={() => setMentionMenuOpen(false)}
                    aria-label="关闭成员选择"
                    className="cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
                {mentionCandidates.length === 0 ? (
                  <p className="text-[11px] text-fg-muted px-1 py-1">暂无可选择的成员</p>
                ) : (
                  mentionCandidates.map((m) => {
                    const selected = selectedMentionIds.includes(m.id)
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => useTeamStore.getState().toggleMention(m.id)}
                        className={`w-full flex items-center justify-between text-left text-xs px-2 py-1 rounded-md cursor-pointer ${
                          selected ? 'bg-selected text-foreground' : 'text-fg-subtle hover:bg-hover'
                        }`}
                      >
                        <span className="truncate">
                          {m.displayName}（{m.kind === 'manager' ? '管家' : m.role || '成员'}）
                        </span>
                        {m.shortId && <span className="shrink-0 text-fg-muted">#{m.shortId}</span>}
                        {selected && <span className="text-[10px]">已选</span>}
                      </button>
                    )
                  })
                )}
              </div>
            )}
          </div>

          <div className="rounded-xl bg-input border border-border focus-within:border-border-hover p-2 space-y-1.5">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => useTeamStore.getState().setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                e.preventDefault()
                if (canSend && !overLimit) void useTeamStore.getState().send()
              }}
              rows={2}
              placeholder={
                hasAgent
                  ? `向 ${botName} 提问或讨论目标（默认发给管家；正文 @/代码块不激活成员）`
                  : '管家 Runtime 待配置：仍可发言并保存到群消息'
              }
              className="w-full resize-none bg-transparent text-sm text-foreground placeholder:text-fg-muted focus:outline-none px-1"
            />
            <div className="flex items-center justify-between text-[11px] text-fg-muted">
              <span>Enter 发送 · Shift+Enter 换行 · 文本 @ / 代码块 / 邮箱不触发成员</span>
              <button
                type="button"
                onClick={() => void useTeamStore.getState().send()}
                disabled={!canSend || overLimit}
                data-testid="team-send-button"
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-info-surface text-info-fg border border-info-fg/30 font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {sending ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                发送
              </button>
            </div>
          </div>

          {(sendError || lastReceipt) && (
            <div className="space-y-1">
              {sendError && (
                <div
                  role="alert"
                  data-testid="team-send-error"
                  className="flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg bg-danger-surface text-danger-fg border border-danger-fg/30"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <CircleAlert className="w-3.5 h-3.5 shrink-0" />
                    <span className="break-words">{sendError}</span>
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void useTeamStore.getState().send(lastReceipt?.sendState === 'uncertain')}
                      disabled={sending}
                      data-testid="team-retry-send"
                      className="px-2 py-0.5 rounded border border-danger-fg/40 underline cursor-pointer disabled:opacity-50"
                    >
                      {lastReceipt?.sendState === 'uncertain' ? '核对结果' : '重试'}
                    </button>
                    <button
                      type="button"
                      onClick={() => useTeamStore.getState().clearSendFeedback()}
                      aria-label="关闭发送错误"
                      className="cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              )}
              {!sendError && lastReceipt && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted" data-testid="team-receipt">
                  <span className="min-w-0 break-words">{describeTeamReceipt(lastReceipt)}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    {lastReceipt.displaySurface === 'task' && lastSentTaskId && (
                      <button
                        type="button"
                        onClick={() => openTeamTaskOnBoard(lastSentTaskId)}
                        data-testid="team-receipt-open-task"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border bg-surface text-info-fg hover:underline cursor-pointer"
                      >
                        <Kanban className="w-3 h-3" />
                        打开该任务卡
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => useTeamStore.getState().clearSendFeedback()}
                      aria-label="关闭回执提示"
                      className="cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
