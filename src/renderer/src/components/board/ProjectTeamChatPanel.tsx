import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Users,
  Gauge,
  Kanban,
  Loader2,
  MoreHorizontal,
  X
} from 'lucide-react'
import type { ConversationRef, ChatMessage } from '@shared/chat/contracts'
import type { MemberRouteReceipt } from '@shared/member-contracts'
import { TEAM_TEXT_MAX_CHARS, type TeamMemberView } from '@shared/team-contracts'
import { parseMessageAudience } from '@shared/orchestrator-audience'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { AgentSwitcher } from '../chat/AgentSwitcher'
import { shouldRenderLiveTurn } from '@renderer/store/live-turn'
import { useProjectMemberDirectory } from '@renderer/store/useMemberDirectoryStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useRuntimeSetupStore } from '@renderer/store/useRuntimeSetupStore'
import {
  TEAM_INPUT_QUEUE_POLL_MS,
  TEAM_SYNC_POLL_MS,
  PRIVATE_COMPOSER_HINT,
  composerAudienceLabel,
  describeTeamReceipt,
  isTeamQueuedInputReceipt,
  messageAudienceLabel,
  useTeamStore
} from '@renderer/store/useTeamStore'
import {
  buildMemberChatTargetFromMember,
  buildStagedConversationQuote,
  pickDefaultQuoteTargetMemberId,
  useConversationQuoteStore
} from '@renderer/store/conversation-quote'
import { displayManagerName } from '@shared/bot-profile'
import { DEFAULT_BOT_NAME } from '@renderer/lib/workspace-views'
import { ConversationSurface } from '../chat/ConversationSurface'
import { MentionPicker } from '../chat/MentionPicker'
import { insertMentionToken, readActiveMentionQuery } from '../chat/mention-query'
import { LiveTurnBlock } from '../chat/LiveTurnBlock'
import { pickConversationStatus } from '../chat/ConversationStatusStrip'
import { formatMemberRouteReceipt } from '../chat/MemberRouteReceiptList'
import { useConversationTranscript } from '../chat/useConversationTranscript'
import type { ReplyPreviewView, TranscriptMemberMeta } from '../chat/transcript-types'
import { coordinatorHasAgent, findCoordinatorBinding, managerEngineLabel as formatManagerEngineLabel } from '../chat/agent-switcher-helpers'
import { requestProgress } from '@shared/chat/request-progress'
import { DelegationProgress } from './DelegationProgress'
import { sessionRuntimeLabel } from '../agent-session/runtime-options'
import {
  filterProjectGroupMessages,
  type ProjectGroupMessageFilter
} from '@shared/chat/group-filter'
import { memberRoleLabel } from '../member/member-profile-helpers'
import { LegacyPrivateChatArchive } from '../legacy-archive/LegacyPrivateChatArchive'
import { useI18n } from '../../i18n/I18nProvider'

const PROJECT_GROUP_FILTER_IDS: readonly ProjectGroupMessageFilter[] = ['all', 'discuss', 'cards', 'updates']

const FILTER_LABEL_KEYS: Record<ProjectGroupMessageFilter, string> = {
  all: 'chat.filter.all',
  discuss: 'chat.filter.discuss',
  cards: 'chat.filter.cards',
  updates: 'chat.filter.updates'
}

const FILTER_EMPTY_KEYS: Record<ProjectGroupMessageFilter, string> = {
  all: 'chat.filter.emptyAll',
  discuss: 'chat.filter.emptyDiscuss',
  cards: 'chat.filter.emptyCards',
  updates: 'chat.filter.emptyUpdates'
}

function readHashMessageId(): string | null {
  if (typeof window === 'undefined' || !window.location) return null
  const hash = window.location.hash ?? ''
  const match = /(?:^#chat-msg-|^#msg=)([^&]+)$/.exec(hash)
  return match?.[1] ? decodeURIComponent(match[1]) : null
}

export function summarizeQueuedInputText(text: string, limit = 40): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return '（空消息）'
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

export function projectChatMentionCandidates(members: readonly TeamMemberView[]): TeamMemberView[] {
  return members.filter((m) => m.status === 'active' && (m.kind === 'agent' || m.kind === 'manager'))
}

export function openTeamTaskOnBoard(taskId: string): void {
  useUiShellStore.getState().openProjectBoard('board')
  useAdeStore.getState().selectTask(taskId)
}

export function openTeamBudgetSettings(): void {
  useUiShellStore.getState().openProjectBoard('settings')
}

export function ProjectTeamChatPanel({ projectId: explicitProjectId }: { projectId?: string }) {
  const { t } = useI18n()
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const projectId = explicitProjectId !== undefined ? explicitProjectId : selectedProjectId
  const project = useAdeStore((s) => s.projects.find((p) => p.id === projectId) ?? null)
  const tasks = useAdeStore((s) => s.tasks)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)

  const botProfile = useBotStore((s) => s.profile)
  const botStatus = useBotStore((s) => s.status)
  const botMessages = useBotStore((s) => s.messages)
  const liveTurn = useBotStore((s) => s.liveTurn)
  const hiddenLiveTurnPromptAt = useBotStore((s) => s.hiddenLiveTurnPromptAt)
  const teamTurnCount = useBotStore((s) => s.teamTurnCount)
  const botActing = useBotStore((s) => s.acting)
  const botPlanNonce = useBotStore((s) => s.planStateNonce)
  const botError = useBotStore((s) => s.error)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)

  const { members: directoryMembers, groupMeta } = useProjectMemberDirectory(projectId)
  const fallbackTeamMembers = useTeamStore((s) => s.members)
  const storeGroupTitle = useTeamStore((s) => (s.projectId === projectId ? s.groupTitle : null))
  const groupTitle = groupMeta?.title ?? storeGroupTitle
  const members = useMemo<TeamMemberView[]>(() => {
    if (directoryMembers.length > 0) {
      return directoryMembers.map((summary) => ({
        id: summary.memberId,
        projectId: summary.projectId,
        kind: summary.kind,
        displayName: summary.displayName,
        role: summary.role,
        runtimeBindingRef:
          runtimeBindings.find(
            (b) => b.agentRole === (summary.kind === 'manager' ? 'coordinator' : summary.role)
          )?.runtimeId ?? null,
        status: summary.status,
        createdAt: ''
      }))
    }
    if (!botProfile || botProfile.projectId !== projectId) return fallbackTeamMembers
    return fallbackTeamMembers.map((member) =>
      member.kind === 'manager' && member.projectId === projectId
        ? { ...member, displayName: botProfile.name }
        : member
    )
  }, [botProfile, directoryMembers, fallbackTeamMembers, projectId, runtimeBindings])
  const syncing = useTeamStore((s) => s.syncing)
  const sending = useTeamStore((s) => s.sending)
  const error = useTeamStore((s) => s.error)
  const sendError = useTeamStore((s) => s.sendError)
  const lastReceipt = useTeamStore((s) => s.lastReceipt)
  const uncertainAttempts = useTeamStore((s) => s.uncertainAttempts)
  const hasUncertain = lastReceipt?.sendState === 'uncertain' || uncertainAttempts.length > 0
  const lastSentTaskId = useTeamStore((s) => s.lastSentTaskId)
  const draft = useTeamStore((s) => s.draft)
  const selectedMentionIds = useTeamStore((s) => s.selectedMentionIds)
  const requestReply = useTeamStore((s) => s.requestReply)
  const replyToId = useTeamStore((s) => s.replyToId)
  const taskContextId = useTeamStore((s) => s.taskId)
  const composerAudience = useTeamStore((s) => s.audience)
  const audienceFloor = useTeamStore((s) => s.audienceFloor)
  const teamMessages = useTeamStore((s) => s.messages)
  const queuedInputs = useTeamStore((s) => s.queuedInputs)
  const queueError = useTeamStore((s) => s.queueError)
  const hasQueuedInputs = queuedInputs.items.length > 0

  const [mentionMenuOpen, setMentionMenuOpen] = useState(false)
  const [mentionQuery, setMentionQuery] = useState('')
  const mentionStartRef = useRef<number | null>(null)
  const [composerExtrasOpen, setComposerExtrasOpen] = useState(false)
  const [messageFilter, setMessageFilter] = useState<ProjectGroupMessageFilter>('all')
  const [hashMessageId, setHashMessageId] = useState<string | null>(readHashMessageId)
  const chatFocusMessage = useUiShellStore((s) => s.chatFocusMessage)
  const effectiveDeepLinkMessageId =
    chatFocusMessage && chatFocusMessage.projectId === projectId
      ? chatFocusMessage.messageId
      : hashMessageId
  const [engineNoticeDismissed, setEngineNoticeDismissed] = useState(false)
  const [quotePickerMessage, setQuotePickerMessage] = useState<ChatMessage | null>(null)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [legacyArchiveOpen, setLegacyArchiveOpen] = useState(false)
  const [receiptsById, setReceiptsById] = useState<Record<string, MemberRouteReceipt[]>>({})
  const receiptsGenRef = useRef(0)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const conversation: ConversationRef | null = projectId
    ? { kind: 'project_group', projectId, conversationId: `group:${projectId}` }
    : null
  const transcript = useConversationTranscript(conversation, { limit: 50 })
  const reloadTranscriptRef = useRef(transcript.reload)
  reloadTranscriptRef.current = transcript.reload
  useEffect(() => {
    if (!projectId) return
    void reloadTranscriptRef.current()
  }, [projectId, botActing, botPlanNonce])

  const refreshMemberReceipts = useCallback(async (projectIdArg: string, messageIds: string[]) => {
    const api = typeof window !== 'undefined' ? window.ade?.team?.messageMemberReceipts : undefined
    if (!api || messageIds.length === 0) return
    const gen = ++receiptsGenRef.current
    const pairs = await Promise.all(
      messageIds.map(async (messageId) => {
        try {
          const receipts = await api({ projectId: projectIdArg, messageId })
          return [messageId, receipts] as const
        } catch {
          return [messageId, null] as const
        }
      })
    )
    if (gen !== receiptsGenRef.current) return
    setReceiptsById((prev) => {
      const next = { ...prev }
      for (const [id, receipts] of pairs) {
        if (receipts) next[id] = receipts
      }
      return next
    })
  }, [])

  useEffect(() => {
    const onHashChange = () => setHashMessageId(readHashMessageId())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  useEffect(() => {
    if (chatFocusMessage && chatFocusMessage.projectId === projectId) {
      setMessageFilter('all')
    }
  }, [chatFocusMessage, projectId])

  useEffect(() => {
    receiptsGenRef.current += 1
    setReceiptsById({})
    setQuotePickerMessage(null)
    setMessageFilter('all')
    setEngineNoticeDismissed(false)
    void useTeamStore.getState().openProject(projectId ?? null)
    if (projectId) {
      void useTeamStore.getState().refreshQueuedInputs()
      void useAdeStore.getState().loadRuntimeBindings(projectId)
    }
  }, [projectId])

  const messages = transcript.page.items
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const lastReceiptId = lastReceipt?.messageId ?? null

  useEffect(() => {
    if (!projectId) return
    const collectReceiptIds = () => {
      const ids = messagesRef.current
        .filter((m) => m.mentionIds.length > 0)
        .slice(-15)
        .map((m) => m.id)
      if (lastReceiptId && !ids.includes(lastReceiptId)) ids.push(lastReceiptId)
      return ids
    }
    const unsubscribe = window.ade?.team?.onChanged?.((hint) => {
      if (hint.projectId !== projectId) return
      void useTeamStore.getState().syncChanges()
      void reloadTranscriptRef.current()
      void refreshMemberReceipts(projectId, collectReceiptIds())
    })
    const timer = setInterval(() => {
      void reloadTranscriptRef.current()
      void refreshMemberReceipts(projectId, collectReceiptIds())
      void useAdeStore.getState().loadRuntimeBindings(projectId)
      void useTeamStore.getState().refreshQueuedInputs()
    }, TEAM_SYNC_POLL_MS)
    return () => {
      unsubscribe?.()
      clearInterval(timer)
    }
  }, [projectId, lastReceiptId, refreshMemberReceipts])

  // 队列非空时低频刷新宿主队列；排空后停止轮询
  useEffect(() => {
    if (!projectId || !hasQueuedInputs) return
    const timer = setInterval(() => {
      void useTeamStore.getState().refreshQueuedInputs()
    }, TEAM_INPUT_QUEUE_POLL_MS)
    return () => clearInterval(timer)
  }, [projectId, hasQueuedInputs])

  const receiptTargetKey = useMemo(() => {
    const ids = messages
      .filter((m) => m.mentionIds.length > 0)
      .slice(-15)
      .map((m) => m.id)
    if (lastReceiptId && !ids.includes(lastReceiptId)) ids.push(lastReceiptId)
    return ids.sort().join(',')
  }, [messages, lastReceiptId])

  useEffect(() => {
    if (!projectId || !receiptTargetKey) return
    void refreshMemberReceipts(projectId, receiptTargetKey.split(',').filter(Boolean))
  }, [projectId, receiptTargetKey, refreshMemberReceipts])

  const directoryManagerName = directoryMembers.find((m) => m.kind === 'manager')?.displayName.trim()
  const botName =
    directoryManagerName ||
    (botProfile && botProfile.projectId === projectId && botProfile.name.trim()
      ? botProfile.name.trim()
      : DEFAULT_BOT_NAME)
  const displayBotName = displayManagerName(botName)
  const hasAgent = coordinatorHasAgent(runtimeBindings)

  const projectTasks = useMemo(
    () => (projectId ? tasks.filter((t) => t.projectId === projectId) : []),
    [tasks, projectId]
  )
  const runningCount = projectTasks.filter((t) => t.status === 'running').length
  const activeMembers = members.filter((m) => m.status === 'active')
  const mentionCandidates = projectChatMentionCandidates(activeMembers)
  const agentDirectCandidates = activeMembers.filter((m) => m.kind === 'agent')
  const managerMember = members.find((m) => m.kind === 'manager') ?? null
  const coordinatorBinding = findCoordinatorBinding(runtimeBindings)
  const managerEngineLabel = formatManagerEngineLabel(
    coordinatorBinding?.runtimeId,
    sessionRuntimeLabel
  )
  const progress = useMemo(
    () => requestProgress(filterProjectGroupMessages(messages, messageFilter)),
    [messages, messageFilter]
  )

  const visibleMessages = progress.items
  const pendingToken =
    transcript.page.pendingPlanPreviewToken ??
    (botStatus && projectId && botStatus.projectId === projectId
      ? botStatus.pendingPlanPreviewToken
      : null)
  const overLimit = draft.length > TEAM_TEXT_MAX_CHARS
  // 有在途回合时仍允许发送：宿主会把普通发言放进输入队列
  const canSend = Boolean(draft.trim()) && Boolean(projectId) && !hasUncertain

  const messageById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages])
  const replyParent = replyToId ? messageById.get(replyToId) ?? null : null
  const replyDraftSummary = replyParent
    ? `${replyParent.author.displayName}：${replyParent.blocks
        .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
        .join(' ')
        .trim()
        .slice(0, 60) || '所选消息'}`
    : null
  const replyPreviewsById = useMemo(() => {
    const out: Record<string, ReplyPreviewView> = {}
    for (const m of messages) {
      if (!m.replyToId) continue
      const parent = messageById.get(m.replyToId)
      if (!parent) continue
      const text = parent.blocks
        .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
        .join(' ')
        .trim()
      out[m.id] = { label: parent.author.displayName, text: text.slice(0, 40) || '查看消息' }
    }
    return out
  }, [messages, messageById])

  const teamMessageById = useMemo(() => new Map(teamMessages.map((m) => [m.id, m])), [teamMessages])
  const messageMetaById = useMemo(() => {
    const out: Record<string, { audienceLabel?: string | null; queueLabel?: string | null }> = {}
    for (const m of messages) {
      const team = teamMessageById.get(m.id) ?? teamMessageById.get(m.source.id)
      const audience = team ? parseMessageAudience(team.audience, 'team') : m.audience ?? null
      const audienceLabel = messageAudienceLabel(audience)
      let queueLabel: string | null = null
      const receipts = receiptsById[m.id] ?? []
      if (receipts.some((item) => item.status === 'queued' || item.status === 'processing' || item.status === 'stored')) {
        queueLabel = '排队中'
      }
      if (lastReceipt?.messageId === m.id && lastReceipt.status === 'queued') {
        queueLabel = '已排队'
      }
      if (audienceLabel || queueLabel) out[m.id] = { audienceLabel, queueLabel }
    }
    return out
  }, [lastReceipt, messages, receiptsById, teamMessageById])

  const liveManagerName = useMemo(
    () => members.find((m) => m.kind === 'manager')?.displayName?.trim() || '项目管家',
    [members]
  )

  const memberMetaById = useMemo(() => {
    const out: Record<string, TranscriptMemberMeta> = {}
    for (const m of members) {
      const duplicateName = members.filter(item => item.displayName === m.displayName).length > 1
      out[m.id] = {
        ...(duplicateName && m.shortId ? { shortId: m.shortId } : {}),
        ...(m.kind === 'agent' && m.role ? { roleLabel: memberRoleLabel(m.role) } : {})
      }
    }
    return out
  }, [members])

  const lastMemberReceipts = lastReceipt
    ? (receiptsById[lastReceipt.messageId] ?? lastReceipt.memberReceipts ?? [])
    : []
  const receiptSummaryText = useMemo(() => {
    if (!lastReceipt) return null
    if (lastMemberReceipts.length > 0) {
      if (lastMemberReceipts.every((item) => item.status === 'completed')) {
        return '已保存到群消息，目标成员均已回复'
      }
      const stillPending = lastMemberReceipts.some(
        (item) => item.status === 'queued' || item.status === 'processing' || item.status === 'stored'
      )
      if (!stillPending) {
        return lastMemberReceipts.map(formatMemberRouteReceipt).join('；')
      }
    }
    return describeTeamReceipt(lastReceipt)
  }, [lastMemberReceipts, lastReceipt])

  const handleOpenBoard = (): void => {
    useUiShellStore.getState().openProjectBoard('board')
  }

  const linkedBotMessages = useMemo(() => {
    const out: Record<string, (typeof botMessages)[number]> = {
      ...(transcript.page.linkedBotMessages ?? {})
    }
    for (const bot of botMessages) {
      if (bot.projectId === projectId) out[bot.id] = bot
    }
    return out
  }, [botMessages, projectId, transcript.page.linkedBotMessages])

  // 命中「这条 prompt 的回复已落库」时不渲染实时块：落库正文是权威，避免两份正文同时可见
  const liveTurnSlot = shouldRenderLiveTurn(liveTurn, hiddenLiveTurnPromptAt) ? (
    <LiveTurnBlock
      key={liveTurn.streamKey ?? `streaming:${liveTurn.sessionId}:${liveTurn.startedAt}`}
      turn={liveTurn}
      authorName={liveManagerName}
    />
  ) : botStatus?.state === 'planning' || teamTurnCount > 0 || sending ? (
    <div className="flex items-center gap-1.5 pt-0.5 text-[11px] text-fg-muted" data-testid="team-manager-progress">
      <Loader2 className="h-3 w-3 animate-spin shrink-0" />
      {botStatus?.state === 'planning' ? '管家正在制定计划，可能需要几分钟…' : '消息已落库，管家处理中…'}
    </div>
  ) : null

  const openQuoteInDirect = (message: ChatMessage, targetMemberId: string): void => {
    if (!projectId) return
    const staged = buildStagedConversationQuote({ message, targetMemberId })
    const member = members.find(
      (m) => m.id === targetMemberId && (m.kind === 'agent' || m.kind === 'manager') && m.status === 'active'
    )
    if (!staged || !member) return
    if (member.kind === 'manager') {
      useTeamStore.getState().setReplyTo(message.id)
      useTeamStore.getState().setQuoteAudienceFloor(
        parseMessageAudience(teamMessageById.get(message.id)?.audience, 'team')
      )
      textareaRef.current?.focus()
      return
    }
    useUiShellStore.getState().openMemberChat(buildMemberChatTargetFromMember(member))
    useConversationQuoteStore.getState().stage(staged)
  }

  const lockAudienceFromMessage = (message: ChatMessage): void => {
    const team = teamMessageById.get(message.id) ?? teamMessageById.get(message.source.id)
    const quotedId = message.quotedRef?.messageId
    const quoted = quotedId ? teamMessageById.get(quotedId) : null
    const floor = parseMessageAudience(team?.audience ?? quoted?.audience, 'team')
    useTeamStore.getState().setQuoteAudienceFloor(floor)
  }

  const handleDiscussInDirect = (message: ChatMessage): void => {
    if (message.author.kind === 'manager') {
      useTeamStore.getState().setReplyTo(message.id)
      lockAudienceFromMessage(message)
      textareaRef.current?.focus()
      return
    }
    const defaultTargetId = pickDefaultQuoteTargetMemberId(message, members)
    if (message.author.kind === 'agent' && defaultTargetId) {
      openQuoteInDirect(message, defaultTargetId)
      return
    }
    setQuotePickerMessage(message)
  }

  const handleSend = async (reconcile = false): Promise<void> => {
    const result = await useTeamStore.getState().send(reconcile)
    await reloadTranscriptRef.current()
    if (projectId && result && !isTeamQueuedInputReceipt(result) && result.messageId) {
      void refreshMemberReceipts(projectId, [result.messageId])
    }
  }

  const handleCancelQueuedInput = (queueItemId: string): void => {
    void useTeamStore.getState().cancelQueuedInput(queueItemId)
  }

  if (!projectId) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-fg-muted bg-background">
        请先在左侧选择或创建项目以进入工作群
      </div>
    )
  }

  const teamAudienceLocked = audienceFloor !== 'team'
  const extrasVisible =
    composerExtrasOpen ||
    selectedMentionIds.length > 0 ||
    composerAudience === 'private' ||
    teamAudienceLocked ||
    Boolean(taskContextId)
  const budgetAttention = transcript.page.budgetAttention ?? (
    project && !project.productionBudgetConfirmed
      ? { state: 'informational' as const, copy: { id: 'chat.budget.unconfirmedInfo' as const } }
      : { state: 'none' as const }
  )
  const composerErrorText = sendError || botError || error || transcript.error
  const conversationStatus = pickConversationStatus([
    overLimit
      ? {
          priority: 1,
          tone: 'error' as const,
          testId: 'composer-over-limit',
          text: `已超出字数上限（${draft.length}/${TEAM_TEXT_MAX_CHARS}，超 ${draft.length - TEAM_TEXT_MAX_CHARS} 字），请删减后再发送`
        }
      : null,
    composerErrorText
      ? {
          priority: 2,
          tone: 'error' as const,
          testId: 'team-chat-error-banner',
          text: composerErrorText
        }
      : null,
    !hasAgent && !engineNoticeDismissed
      ? {
          priority: 3,
          tone: 'warning' as const,
          testId: 'team-runtime-unconfigured',
          text: '管家尚未配置 AI 引擎。发言会先保存在群里，Manager 还不能回复。'
        }
      : null,
    budgetAttention.state === 'action_required'
      ? {
          priority: 4,
          tone: 'warning' as const,
          testId: 'team-budget-status',
          text: t(budgetAttention.copy)
        }
      : null
  ])
  const composerContextSlot = (
    <>
      {(hasQueuedInputs || queuedInputs.lastDispatchError || queueError) && (
        <div
          data-testid="team-queued-inputs"
          className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs space-y-1"
        >
          {hasQueuedInputs && (
            <div className="space-y-1">
              <div data-testid="team-queued-inputs-title" className="text-[11px] text-fg-muted">
                已排队 {queuedInputs.items.length} 条（当前回合结束后依次发送）
              </div>
              <ul className="space-y-1">
                {queuedInputs.items.map((item) => (
                  <li
                    key={item.queueItemId}
                    data-testid={`team-queued-input-${item.queueItemId}`}
                    className="flex items-center justify-between gap-2 rounded-md bg-panel px-2 py-1"
                  >
                    <span className="min-w-0 truncate text-fg-subtle">
                      <span className="mr-1.5 font-mono text-[10px] text-fg-muted">{item.position}.</span>
                      {summarizeQueuedInputText(item.text)}
                    </span>
                    <button
                      type="button"
                      data-testid={`team-queued-input-cancel-${item.queueItemId}`}
                      aria-label={`取消排队消息 ${item.position}`}
                      onClick={() => handleCancelQueuedInput(item.queueItemId)}
                      className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-foreground"
                    >
                      取消
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {queuedInputs.lastDispatchError && (
            <p data-testid="team-queued-input-dispatch-error" className="text-[11px] text-warning-fg">
              最近一条排队消息派发失败：{queuedInputs.lastDispatchError.message}
            </p>
          )}
          {queueError && (
            <p data-testid="team-queued-input-action-error" className="text-[11px] text-warning-fg">
              {queueError}
            </p>
          )}
        </div>
      )}
      {mentionMenuOpen && composerAudience !== 'private' && (
        <MentionPicker
          candidates={mentionCandidates}
          query={mentionQuery}
          selectedIds={selectedMentionIds}
          taskCandidates={projectTasks.map((task) => ({ id: task.id, title: task.title }))}
          activeTaskId={taskContextId}
          onPickTask={(task) => {
            useTeamStore.getState().setTaskContext(task ? task.id : null)
            setMentionMenuOpen(false)
            setMentionQuery('')
            mentionStartRef.current = null
          }}
          onPick={(member) => {
            const start = mentionStartRef.current
            const cursor = textareaRef.current?.selectionStart ?? draft.length
            if (start != null) {
              const inserted = insertMentionToken(draft, start, cursor, member.displayName)
              useTeamStore.getState().setDraft(inserted.text)
              requestAnimationFrame(() => {
                const el = textareaRef.current
                if (!el) return
                el.focus()
                el.setSelectionRange(inserted.cursor, inserted.cursor)
              })
            }
            if (member.kind === 'manager') {
              for (const id of selectedMentionIds) useTeamStore.getState().toggleMention(id)
            } else if (!selectedMentionIds.includes(member.id)) {
              useTeamStore.getState().toggleMention(member.id)
            }
            setMentionMenuOpen(false)
            setMentionQuery('')
            mentionStartRef.current = null
          }}
        />
      )}
      {extrasVisible && (
        <>
      {/* 审查修正：主Agent+subAgent 下成员不读聊天，受众对成员可见性无效果；宿主默认 team。
          私密/楼层锁定仍按提示行呈现（仅影响管家上下文线程），不再提供手动切换。 */}
      {composerAudience === 'private' && (
        <p data-testid="team-private-hint" className="text-[11px] text-fg-muted px-0.5">
          {PRIVATE_COMPOSER_HINT}
        </p>
      )}
      {teamAudienceLocked && (
        <p data-testid="team-audience-lock" className="text-[11px] text-fg-muted px-0.5">
          回复或引用的消息受众更窄，输入框已锁定为{composerAudienceLabel(audienceFloor)}。
        </p>
      )}
        </>
      )}
      {replyToId && (
        <div className="flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg bg-surface border border-border text-fg-subtle">
          <span className="truncate">
            {replyDraftSummary ? `回复 ${replyDraftSummary}` : '回复所选消息（原消息不在当前可见范围）'}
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
      {quotePickerMessage && (
        <div
          data-testid="quote-target-picker"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs"
        >
          <span className="text-fg-subtle">选择成员继续讨论这条消息：</span>
          {agentDirectCandidates.map((m) => {
            const defaultId = pickDefaultQuoteTargetMemberId(quotePickerMessage, members)
            return (
              <button
                key={m.id}
                type="button"
                data-testid={`quote-target-${m.id}`}
                onClick={() => {
                  openQuoteInDirect(quotePickerMessage, m.id)
                  setQuotePickerMessage(null)
                }}
                className={`px-2 py-1 rounded-md border cursor-pointer ${
                  defaultId === m.id
                    ? 'border-info-fg/50 bg-info-surface text-info-fg'
                    : 'border-border bg-panel text-foreground hover:bg-hover'
                }`}
              >
                {m.displayName}{defaultId === m.id ? '（默认）' : ''}
              </button>
            )
          })}
          {agentDirectCandidates.length === 0 && (
            <span className="text-[11px] text-fg-muted">暂无可选的 Agent</span>
          )}
          <button
            type="button"
            onClick={() => setQuotePickerMessage(null)}
            aria-label="取消选择私聊成员"
            className="ml-auto p-0.5 text-fg-muted hover:text-foreground cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </>
  )

  const composerToolbarSlot = (
    <div className="relative flex items-center gap-1.5 flex-wrap min-w-0">
      <button
        type="button"
        data-testid="team-composer-extras"
        onClick={() => setComposerExtrasOpen((open) => !open)}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border bg-surface text-[11px] text-fg-subtle hover:text-foreground cursor-pointer"
      >
        {composerExtrasOpen ? '收起选项' : '更多选项'}
      </button>
      {extrasVisible && selectedMentionIds.map((id) => {
        const m = members.find((member) => member.id === id)
        const label = m ? m.displayName + (m.shortId ? ' #' + m.shortId : '') : '已失效成员'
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
      {extrasVisible && selectedMentionIds.length > 0 && (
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

    </div>
  )

  const composerFooterSlot = (
    <div className="chat-content-track mx-auto w-full space-y-1.5">
      {!sendError && lastReceipt && receiptSummaryText && lastReceipt.displaySurface === 'task' ? (
            <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted" data-testid="team-receipt">
              <span className="min-w-0 break-words">{receiptSummaryText}</span>
              <div className="flex items-center gap-2 shrink-0">
                {lastSentTaskId && (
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
      ) : null}
    </div>
  )

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-background text-foreground" data-testid="project-team-chat">
      <ConversationSurface
        header={
      <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border bg-panel/70 px-4 py-1.5" data-testid="team-chat-header">
        <button
          type="button"
          aria-label="群信息与设置"
          className="flex items-center gap-2 min-w-0 max-w-full rounded-md px-2 py-1 hover:bg-hover cursor-pointer"
          onClick={() => useUiShellStore.getState().openGroupInspector(projectId)}
        >
          <Users className="size-4 shrink-0 text-info-fg" aria-hidden="true" />
          <strong className="truncate text-sm">{groupTitle ?? `${project?.name ?? '项目'} · 工作群`}</strong>
          <span className="text-xs text-fg-muted shrink-0">{activeMembers.length} 人</span>
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
          {syncing && <Loader2 className="w-3 h-3 animate-spin text-fg-muted" aria-label="同步中" />}
        </button>

        <div data-testid="team-message-filters" className="inline-flex items-center gap-0.5 rounded-lg bg-surface p-0.5" role="group" aria-label={t('chat.filter.label')}>
          {PROJECT_GROUP_FILTER_IDS.map(filterId => (
            <button
              key={filterId}
              type="button"
              data-testid={`team-filter-${filterId}`}
              aria-pressed={messageFilter === filterId}
              onClick={() => setMessageFilter(filterId)}
              className={`px-2 py-1 rounded-md text-[11px] cursor-pointer ${
                messageFilter === filterId
                  ? 'bg-selected text-foreground'
                  : 'text-fg-muted hover:text-foreground hover:bg-hover'
              }`}
            >
              {t(FILTER_LABEL_KEYS[filterId])}
            </button>
          ))}
        </div>
        {budgetAttention.state === 'informational' && (
          <button
            type="button"
            data-testid="team-budget-info"
            data-budget-state="informational"
            onClick={openTeamBudgetSettings}
            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-fg-muted hover:text-foreground hover:bg-hover cursor-pointer"
          >
            {t(budgetAttention.copy)}
          </button>
        )}

        <div className="relative ml-auto">
          <button
            type="button"
            data-testid="team-more-menu"
            aria-label="更多"
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen}
            onClick={() => setMoreMenuOpen((open) => !open)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-fg-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            更多
          </button>
          {moreMenuOpen && (
            <div
              role="menu"
              data-testid="team-more-menu-panel"
              className="absolute right-0 top-full z-30 mt-1 min-w-[12rem] rounded-lg border border-border bg-panel p-1 shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                data-testid="team-manager-config"
                aria-label="打开 Manager 配置"
                onClick={() => {
                  setMoreMenuOpen(false)
                  if (managerMember) {
                    useUiShellStore.getState().openMemberInspector(projectId, managerMember.id)
                    return
                  }
                  useUiShellStore.getState().openGroupInspector(projectId)
                }}
                className="flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-xs text-fg-subtle hover:bg-hover hover:text-foreground"
              >
                <span data-testid="team-manager-name" className="truncate">{displayBotName}</span>
                <span data-testid="team-manager-engine" className="text-fg-muted">{managerEngineLabel}</span>
              </button>
              {runningCount > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="team-runs-entry"
                  onClick={() => {
                    setMoreMenuOpen(false)
                    handleOpenBoard()
                  }}
                  className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1.5 text-left text-xs text-fg-subtle hover:bg-hover hover:text-foreground"
                >
                  <Gauge className="h-3 w-3" />
                  运行 {runningCount}
                </button>
              )}
              {project && !project.productionBudgetConfirmed && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="team-budget-entry"
                  onClick={() => {
                    setMoreMenuOpen(false)
                    openTeamBudgetSettings()
                  }}
                  className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-xs text-fg-muted hover:bg-hover"
                >
                  {t('chat.budget.unconfirmedInfo')}
                </button>
              )}
              {!hasAgent && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false)
                    void useRuntimeSetupStore.getState().resumeOnboarding(projectId)
                  }}
                  className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-xs text-fg-subtle hover:bg-hover hover:text-foreground"
                >
                  配置管家引擎
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                data-testid="team-legacy-archive-open"
                onClick={() => {
                  setMoreMenuOpen(false)
                  setLegacyArchiveOpen(true)
                }}
                className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-xs text-fg-subtle hover:bg-hover hover:text-foreground"
              >
                旧私聊归档
              </button>
            </div>
          )}
        </div>
      </header>
        }
        transcript={{
          projectId,
          messages: visibleMessages,
          groupWorkRounds: true,
          deepLinkMessageId: effectiveDeepLinkMessageId,
          linkedBotMessages,
          linkedHandoffs: transcript.page.linkedHandoffs,
          pendingToken,
          tasks: projectTasks,
          acting: botActing,
          actedMessageIds,
          loading: transcript.loading,
          loadingMore: transcript.loadingMore,
          hasMore: transcript.page.hasMore,
          onLoadMore: () => void transcript.loadMore(),
          memberMetaById,
          replyPreviewsById,
          memberReceiptsById: receiptsById,
          renderMessageFooter: (message) => {
            const steps = progress.chains.get(message.id)
            if (!steps || message.projectId !== projectId) return null
            return <DelegationProgress steps={steps} members={members}
              task={projectTasks.find(task => task.id === steps.at(-1)?.taskId)}
              onTask={openTeamTaskOnBoard} />
          },
          messageMetaById,
          liveTurnSlot,
          onReply: (msg) => {
            useTeamStore.getState().setReplyTo(msg.id)
            lockAudienceFromMessage(msg)
            textareaRef.current?.focus()
          },
          onDiscussInDirect: handleDiscussInDirect,
          onOpenMember: (memberId) => {
            useUiShellStore.getState().openMemberInspector(projectId, memberId)
          },
          onOpenTask: openTeamTaskOnBoard,
          emptyState: messageFilter === 'all' ? (
            <div className="py-10 text-center space-y-2 text-xs text-chat-muted">
              <p>{t('chat.filter.emptyAllHint')}</p>
            </div>
          ) : (
            <div className="py-10 text-center space-y-2 text-xs text-fg-muted">
              <p>{t(FILTER_EMPTY_KEYS[messageFilter])}</p>
              <button type="button" onClick={() => setMessageFilter('all')} className="underline cursor-pointer">
                {t('chat.filter.showAll')}
              </button>
            </div>
          )
        }}
        status={
          conversationStatus
            ? {
                tone: conversationStatus.tone,
                text: conversationStatus.text,
                testId: conversationStatus.testId,
                onDismiss:
                  conversationStatus.testId === 'team-runtime-unconfigured'
                    ? () => setEngineNoticeDismissed(true)
                    : conversationStatus.testId === 'team-chat-error-banner' && botError
                      ? () => useBotStore.setState({ error: null })
                      : conversationStatus.testId === 'team-chat-error-banner' && sendError && !hasUncertain
                        ? () => useTeamStore.getState().clearSendFeedback()
                        : undefined,
                actions:
                  conversationStatus.testId === 'team-runtime-unconfigured' ? (
                    <button
                      type="button"
                      onClick={() => void useRuntimeSetupStore.getState().resumeOnboarding(projectId)}
                      className="shrink-0 cursor-pointer underline focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
                    >
                      继续配置
                    </button>
                  ) : conversationStatus.testId === 'team-budget-status' ? (
                    <div className="flex shrink-0 items-center gap-2">
                      {budgetAttention.state === 'action_required' && budgetAttention.approvalId && (
                        <button
                          type="button"
                          data-testid="team-budget-approval-entry"
                          onClick={() => useUiShellStore.getState().setNeedsYouOpen(true)}
                          className="cursor-pointer underline focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
                        >
                          {t('chat.budget.viewApproval')}
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="team-budget-settings-entry"
                        onClick={openTeamBudgetSettings}
                        className="shrink-0 cursor-pointer underline focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
                      >
                        {t('chat.budget.openSettings')}
                      </button>
                    </div>
                  ) : conversationStatus.testId === 'team-chat-error-banner' ? (
                    <div className="flex shrink-0 items-center gap-2">
                      {sendError && (
                        <button
                          type="button"
                          onClick={() => void handleSend(hasUncertain)}
                          disabled={sending}
                          data-testid="team-retry-send"
                          className="cursor-pointer underline disabled:opacity-50"
                        >
                          {hasUncertain
                            ? uncertainAttempts.length > 1
                              ? `核对结果（${uncertainAttempts.length}）`
                              : '核对结果'
                            : '重试'}
                        </button>
                      )}
                      {!sendError && (
                        <button
                          type="button"
                          onClick={() => void useTeamStore.getState().refresh()}
                          className="cursor-pointer underline"
                        >
                          重试同步
                        </button>
                      )}
                    </div>
                  ) : undefined
              }
            : null
        }
        composer={{
          draft,
          onDraftChange: (value) => {
            useTeamStore.getState().setDraft(value)
            if (composerAudience === 'private') {
              setMentionMenuOpen(false)
              setMentionQuery('')
              mentionStartRef.current = null
              return
            }
            const cursor = textareaRef.current?.selectionStart ?? value.length
            const active = readActiveMentionQuery(value, cursor)
            if (!active) {
              setMentionMenuOpen(false)
              setMentionQuery('')
              mentionStartRef.current = null
              return
            }
            mentionStartRef.current = active.start
            setMentionQuery(active.query)
            setMentionMenuOpen(true)
          },
          onSend: () => void handleSend(),
          canSend: canSend && !overLimit,
          sending,
          // 在途仍可发送：输入交给宿主队列，按钮不禁用
          allowSendWhileSending: true,
          isRunning: false,
          maxLength: TEAM_TEXT_MAX_CHARS,
          sendTestId: 'team-send-button',
          privateAudience: composerAudience === 'private',
          showAssetButton: false,
          // 审查修正：项目聊天的管家引擎切换（D5-E 统一时误压掉）——改 Coordinator 绑定，下一条消息生效
          agentSwitcher: <AgentSwitcher placement="composer" />,
          hideOverLimitMessage: true,
          textareaRef,
          contextSlot: composerContextSlot,
          toolbarSlot: composerToolbarSlot,
          footerSlot: composerFooterSlot,
          placeholder: `发给${displayBotName}…（Enter 发送，Shift+Enter 换行）`
        }}
      />
      {projectId && (
        <LegacyPrivateChatArchive
          projectId={projectId}
          open={legacyArchiveOpen}
          onClose={() => setLegacyArchiveOpen(false)}
        />
      )}
    </div>
  )
}
