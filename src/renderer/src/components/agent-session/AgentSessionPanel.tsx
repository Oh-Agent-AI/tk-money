import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Bot, MoreHorizontal, X } from 'lucide-react'
import type {
  AgentSession,
  AgentSessionStage,
  AgentSessionSummary,
  RuntimeProviderId
} from '@shared/contracts'
import type { ChatMessage, ConversationPageResult, ConversationRef, QuotedMessageRef } from '@shared/chat/contracts'
import type { ReplyPreviewView } from '@renderer/components/chat/transcript-types'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useProjectMemberDirectory } from '@renderer/store/useMemberDirectoryStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { ChatSendAttemptRegistry } from '@renderer/store/chat-send-attempts'
import type { SendState } from '@shared/chat/send-contract'
import type { InputQueueView } from '@shared/chat/input-queue'
import { ConversationSurface } from '@renderer/components/chat/ConversationSurface'
import { pickConversationStatus } from '@renderer/components/chat/ConversationStatusStrip'
import { useConversationTranscript } from '@renderer/components/chat/useConversationTranscript'
import {
  directConversationId,
  useConversationQuoteStore
} from '@renderer/store/conversation-quote'
import {
  beginPending,
  beginTurn,
  bindTurn as bindTrackedTurn,
  endPending,
  endTurn,
  hasTurn,
  pendingCount,
  setTurnStage as setTrackedTurnStage,
  type PendingStarts,
  type TurnTracks
} from './turn-tracks'
import { MemberWorkHistory } from './MemberWorkHistory'
import { SessionRuntimePicker } from './SessionRuntimePicker'
import { DirectSessionBanner } from './DirectSessionBanner'
import { SessionListSidebar } from './SessionListSidebar'
import { SessionDetailHeader } from './SessionDetailHeader'
import { SessionLiveTurnSlot } from './SessionLiveTurnSlot'
import { QueuedInputList } from './QueuedInputList'
import { PanelInputQueueController } from './panel-input-queue'
import { LegacyPrivateChatArchive } from '@renderer/components/legacy-archive/LegacyPrivateChatArchive'
import {
  appendLiveStreamDelta,
  clearSessionLiveStream,
  reconcileLiveStreamWithTranscript,
  type SessionLiveStreamText
} from './live-stream-state'
import { QuotedMessagePreviewBar } from '@renderer/components/chat/QuotedMessagePreviewBar'
import {
  DirectChatSessionController,
  buildDirectPanelConversation,
  resolveDirectTarget,
  type DirectChatState
} from './direct-binding'
import { findCoordinatorBinding, managerEngineLabel as formatManagerEngineLabel } from '@renderer/components/chat/agent-switcher-helpers'
import { displayManagerName } from '@shared/bot-profile'
import {
  AGENT_SESSION_RUNTIME_OPTIONS,
  resolveSessionModel,
  sessionRuntimeLabel
} from './runtime-options'
import {
  LIST_EXPANDED_MIN_WIDTH_PX,
  RUNTIME_PREFERENCE_KEY,
  readPreferredRuntime,
  sessionErrorMessage as errorMessage
} from './session-list-helpers'

export function AgentSessionPanel({ followUp = false }: { followUp?: boolean } = {}) {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const memberChat = useUiShellStore((s) => s.memberChat)
  const direct = resolveDirectTarget(memberChat, selectedProjectId)

  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [panelSelectedId, setSelectedId] = useState<string | null>(null)
  const [panelSession, setSession] = useState<AgentSession | null>(null)
  const { members: directoryMembers } = useProjectMemberDirectory(selectedProjectId)
  const directoryManagerName = directoryMembers.find((member) => member.kind === 'manager')?.displayName.trim()
  const managerName = directoryManagerName ? displayManagerName(directoryManagerName) : undefined
  const coordinatorBinding = findCoordinatorBinding(runtimeBindings)
  const managerEngineLabel = formatManagerEngineLabel(coordinatorBinding?.runtimeId, sessionRuntimeLabel)
  const [draft, setDraft] = useState('')
  const [sendState, setSendState] = useState<SendState>('draft')
  const sendAttemptsRef = useRef(new ChatSendAttemptRegistry())
  const queueControllerRef = useRef<PanelInputQueueController | null>(null)
  if (!queueControllerRef.current) {
    queueControllerRef.current = new PanelInputQueueController({
      client: {
        listQueuedInputs: (sessionId) => window.ade.agentSession.listQueuedInputs(sessionId),
        cancelQueuedInput: (sessionId, queueItemId) =>
          window.ade.agentSession.cancelQueuedInput(sessionId, queueItemId)
      }
    })
  }
  const queueController = queueControllerRef.current
  const [queueView, setQueueView] = useState<InputQueueView>(() => queueController.getView())
  const [cancellingQueueItemId, setCancellingQueueItemId] = useState<string | null>(null)
  const enqueueInFlightRef = useRef(false)
  const [pendings, setPendings] = useState<PendingStarts>({})
  const [turnStages, setTurnStages] = useState<TurnTracks>({})
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const lastErrorEventRef = useRef<{ id: string | null; at: number }>({ id: null, at: 0 })
  const refreshSeqRef = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [cancelNotice, setCancelNotice] = useState<string | null>(null)
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [runtimeId, setRuntimeId] = useState<RuntimeProviderId>(() =>
    AGENT_SESSION_RUNTIME_OPTIONS.find((option) => option.id === direct?.runtimeId)?.id ?? readPreferredRuntime()
  )
  const [model, setModel] = useState('')
  const turnStartedAtRef = useRef<Record<string, number>>({})
  const [listOverride, setListOverride] = useState<boolean | null>(null)
  const [legacyArchiveOpen, setLegacyArchiveOpen] = useState(false)
  const [followMoreOpen, setFollowMoreOpen] = useState(false)
  const [followReplyToId, setFollowReplyToId] = useState<string | null>(null)
  const [viewWidth, setViewWidth] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [liveStreams, setLiveStreams] = useState<Record<string, SessionLiveStreamText>>({})
  const liveDirect = useMemo(() => {
    if (!direct) return null
    const live = directoryMembers.find((m) => m.memberId === direct.memberId)
    if (!live) return direct
    return {
      ...direct,
      displayName: live.displayName || direct.displayName,
      role: live.role || direct.role
    }
  }, [direct, directoryMembers])
  const liveRef = useRef<{ id: string | null; session: AgentSession | null; isDirect: boolean }>({
    id: null,
    session: null,
    isDirect: false
  })
  const sessionReloadRef = useRef<() => Promise<ConversationPageResult | null>>(async () => null)

  const refreshList = useCallback(async () => {
    const projectId = selectedProjectId
    if (!projectId) {
      setSessions([])
      return
    }
    const mySeq = ++refreshSeqRef.current
    try {
      const list = await window.ade.agentSession.summaries(projectId)
      if (mySeq === refreshSeqRef.current) setSessions(list)
    } catch (err) {
      if (mySeq === refreshSeqRef.current) setError(errorMessage(err))
    }
  }, [selectedProjectId])
  const refreshListRef = useRef(refreshList)
  refreshListRef.current = refreshList

  const controllerRef = useRef<DirectChatSessionController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = new DirectChatSessionController({
      openMemberContext: (input) => window.ade.agentSession.openMemberContext(input),
      events: (sessionId) => window.ade.agentSession.events(sessionId),
      send: (sessionId, text, sendContext) => window.ade.agentSession.send(sessionId, text, {
        clientRequestId: sendContext.clientRequestId,
        expectedProjectId: sendContext.projectId,
        expectedMemberId: sendContext.memberId,
        direct: true,
        ...(sendContext.quotedMessageRef ? { quotedMessageRef: sendContext.quotedMessageRef } : {}),
        ...(sendContext.replyToId ? { replyToId: sendContext.replyToId } : {})
      }),
      enqueue: (sessionId, text, sendContext) => window.ade.agentSession.enqueueInput(sessionId, text, {
        clientRequestId: sendContext.clientRequestId,
        ...(sendContext.quotedMessageRef ? { quotedMessageRef: sendContext.quotedMessageRef } : {}),
        ...(sendContext.replyToId ? { replyToId: sendContext.replyToId } : {})
      }),
      onTranscriptReset: () => {
        setError(null)
        setCancelNotice(null)
      },
      onHistory: () => {
        void sessionReloadRef.current()
      },
      onSendPhase: (sessionId, phase) => {
        if (phase === 'start') {
          turnStartedAtRef.current[sessionId] = Date.now()
          setLiveStreams((prev) => clearSessionLiveStream(prev, sessionId))
          setTurnStages((prev) => beginTurn(prev, sessionId))
        } else {
          setTurnStages((prev) => endTurn(prev, sessionId))
          delete turnStartedAtRef.current[sessionId]
          setLiveStreams((prev) => clearSessionLiveStream(prev, sessionId))
        }
        void refreshListRef.current()
        void queueControllerRef.current?.refresh()
      }
    })
  }
  const directController = controllerRef.current
  const [directState, setDirectState] = useState<DirectChatState>(() => directController.getState())
  useEffect(() => {
    directController.revive()
    const unsubscribe = directController.subscribe(setDirectState)
    return () => {
      unsubscribe()
      directController.dispose()
    }
  }, [directController])

  const selectedId = direct ? (directState.session?.id ?? null) : panelSelectedId
  const session = direct ? directState.session : panelSession
  liveRef.current = { id: selectedId, session, isDirect: Boolean(direct) }
  useEffect(() => {
    setFollowReplyToId(null)
  }, [selectedId, direct?.memberId, selectedProjectId])

  useEffect(() => {
    const unsubscribe = queueController.subscribe(setQueueView)
    setQueueView(queueController.getView())
    return unsubscribe
  }, [queueController])

  useEffect(() => {
    queueController.setSession(selectedId)
    return () => {
      queueController.setSession(null)
    }
  }, [queueController, selectedId])

  const fallbackMemberId =
    directoryMembers.find((m) => m.kind === 'manager')?.memberId ??
    directoryMembers[0]?.memberId ??
    null
  const activeConversation: ConversationRef | null =
    direct
      ? buildDirectPanelConversation(direct, directState.session)
      : !direct && session && selectedProjectId && fallbackMemberId
        ? {
            kind: 'member_direct',
            projectId: selectedProjectId,
            memberId: fallbackMemberId,
            conversationId: directConversationId(selectedProjectId, fallbackMemberId)
          }
        : null
  const sessionTranscript = useConversationTranscript(activeConversation, {
    limit: 100,
    ...(!direct && session ? { sessionId: session.id } : {})
  })
  sessionReloadRef.current = sessionTranscript.reload

  const refreshSessionTranscript = useCallback(
    async (
      targetSessionId?: string,
      options?: { clearStream?: boolean; turnEnded?: boolean }
    ): Promise<void> => {
      if (targetSessionId && options?.clearStream) {
        setLiveStreams((prev) => clearSessionLiveStream(prev, targetSessionId))
      }
      const page = await sessionReloadRef.current()
      if (page && targetSessionId && !options?.clearStream) {
        setLiveStreams((prev) => {
          const current = prev[targetSessionId]
          if (!current) return prev
          const nextStream = reconcileLiveStreamWithTranscript(current, page.items, {
            turnEnded: options?.turnEnded === true
          })
          if (nextStream === current) return prev
          const next = { ...prev }
          if (nextStream) next[targetSessionId] = nextStream
          else delete next[targetSessionId]
          return next
        })
      }
    },
    []
  )

  const stagedQuoteKey = direct
    ? directConversationId(direct.projectId, direct.memberId)
    : null
  const stagedQuote = useConversationQuoteStore((s) =>
    stagedQuoteKey ? (s.byConversationId[stagedQuoteKey] ?? null) : null
  )

  useEffect(() => {
    if (direct) {
      void directController.open(direct, { historyOnly: true })
      void refreshListRef.current()
    } else {
      directController.reset()
    }
  }, [direct, directController])

  useEffect(() => {
    let cancelled = false
    setSessions([])
    setSelectedId(null)
    setSession(null)
    setError(null)
    setCancelNotice(null)
    setCancellingId(null)
    setTurnStages({})
    setPendings({})
    setLiveStreams({})
    if (!selectedProjectId) return
    void window.ade.agentSession.summaries(selectedProjectId)
      .then((list) => {
        if (!cancelled) setSessions(list)
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [selectedProjectId])

  useEffect(() => {
    return window.ade.agentSession.onEvent((record) => {
      if (
        record.event.type === 'user' &&
        record.surface === 'panel' &&
        record.projectId === selectedProjectId
      ) {
        void refreshList()
      }
      if (record.event.type === 'error') {
        lastErrorEventRef.current = { id: record.sessionId, at: Date.now() }
      }
      if (
        record.sessionId === liveRef.current.id &&
        (record.event.type === 'user' || record.event.type === 'error' || record.event.type === 'notice')
      ) {
        void queueControllerRef.current?.refresh()
      }
      if (record.event.type === 'user' && typeof record.turnId === 'string') {
        setTurnStages((prev) =>
          hasTurn(prev, record.sessionId)
            ? bindTrackedTurn(prev, record.sessionId, record.turnId as string)
            : record.surface === 'panel' && record.sessionId === liveRef.current.id
              ? beginTurn(prev, record.sessionId, record.turnId as string)
              : prev
        )
      }

      if (record.event.type === 'turn-end') {
        setLiveStreams((prev) => clearSessionLiveStream(prev, record.sessionId))
        setTurnStages((prev) =>
          hasTurn(prev, record.sessionId) ? endTurn(prev, record.sessionId) : prev
        )
        delete turnStartedAtRef.current[record.sessionId]
        if (record.sessionId === liveRef.current.id) {
          void refreshSessionTranscript(record.sessionId, { turnEnded: true })
          void queueControllerRef.current?.refresh()
        }
        void refreshList()
        return
      }

      if (record.event.seq < 0 && (record.event.type === 'text' || record.event.type === 'thought')) {
        const payload = record.event.payload as { text?: unknown }
        const delta = typeof payload?.text === 'string' ? payload.text : ''
        if (delta) {
          const kind = record.event.type
          setLiveStreams((prev) => ({
            ...prev,
            [record.sessionId]: appendLiveStreamDelta(prev[record.sessionId], kind, delta, record)
          }))
        }
        return
      }

      if (record.sessionId !== liveRef.current.id) return
      if (
        record.event.type === 'user' ||
        record.event.type === 'tool' ||
        record.event.type === 'plan' ||
        record.event.type === 'permission' ||
        record.event.type === 'permission-answer' ||
        record.event.type === 'notice' ||
        record.event.type === 'error'
      ) {
        void refreshSessionTranscript(record.sessionId)
      }
    })
  }, [selectedProjectId, refreshList, refreshSessionTranscript])

  useEffect(() => {
    return window.ade.agentSession.onStatus((record) => {
      if (record.surface !== 'panel') return
      setTurnStages((prev) =>
        setTrackedTurnStage(prev, record.sessionId, record.stage, record.turnId)
      )
      if (record.sessionId === liveRef.current.id) {
        void queueControllerRef.current?.refresh()
      }
    })
  }, [])

  const openSession = useCallback(
    (summary: AgentSessionSummary) => {
      useUiShellStore.getState().clearMemberChat()
      directController.reset()
      setSendState('draft')
      setSelectedId(summary.id)
      setSession(summary)
      liveRef.current = { id: summary.id, session: summary, isDirect: false }
      setError(null)
      setCancelNotice(null)
    },
    [directController]
  )

  const handleNew = () => {
    useUiShellStore.getState().clearMemberChat()
    directController.reset()
    setSendState('draft')
    setSelectedId(null)
    setSession(null)
    liveRef.current = { id: null, session: null, isDirect: false }
    setError(null)
    setCancelNotice(null)
  }

  const handleRuntimeChange = (next: RuntimeProviderId) => {
    setRuntimeId(next)
    setModel('')
    try {
      window.localStorage.setItem(RUNTIME_PREFERENCE_KEY, next)
    } catch {
      // 忽略本地偏好写入失败
    }
  }

  const handleSend = async (reconcile = false): Promise<void> => {
    if (direct) {
      const quoteRef: QuotedMessageRef | null = stagedQuote?.pointer ?? null
      const clearStagedQuote = (): void => {
        if (stagedQuote) {
          useConversationQuoteStore
            .getState()
            .clear(stagedQuote.conversationId, stagedQuote.pointer.messageId)
        }
      }
      if (reconcile) {
        const result = await directController.send(true, quoteRef, followReplyToId)
        if (result.sent) setFollowReplyToId(null)
        if (result.sent) clearStagedQuote()
        await refreshSessionTranscript()
        return
      }
      const directBusy =
        directState.sending || (selectedId !== null && hasTurn(turnStages, selectedId))
      if (directBusy) {
        // 私聊已有在途回合：非阻塞入队，拿到回执后清空草稿并刷新队列视图
        if (enqueueInFlightRef.current) return
        enqueueInFlightRef.current = true
        try {
          const result = await directController.enqueueInput(quoteRef, followReplyToId)
          if (result.enqueued) {
            setFollowReplyToId(null)
            clearStagedQuote()
            void queueControllerRef.current?.refresh()
          }
        } finally {
          enqueueInFlightRef.current = false
        }
        return
      }
      const result = await directController.send(false, quoteRef, followReplyToId)
      if (result.sent) setFollowReplyToId(null)
      if (result.sent) clearStagedQuote()
      void queueControllerRef.current?.refresh()
      await refreshSessionTranscript()
      return
    }
    const existingAttempt = reconcile && selectedId ? sendAttemptsRef.current.get(selectedId) : null
    const text = existingAttempt?.fingerprint ?? draft.trim()
    const viewKey = selectedId ?? 'new'
    const busyHere = pendingCount(pendings, viewKey) > 0 || (selectedId !== null && hasTurn(turnStages, selectedId))
    if (!text || !selectedProjectId || (sendState === 'uncertain' && !reconcile) || (reconcile && (!session || !existingAttempt))) {
      return
    }
    if (busyHere) {
      // 会话已有在途回合：非阻塞入队（不阻塞等结果），不再静默丢弃用户输入
      if (reconcile || selectedId === null || enqueueInFlightRef.current) return
      enqueueInFlightRef.current = true
      const attempt = sendAttemptsRef.current.resolve(selectedId, text, 'agent')
      try {
        await window.ade.agentSession.enqueueInput(selectedId, text, {
          clientRequestId: attempt.clientRequestId
        })
        sendAttemptsRef.current.complete(selectedId, attempt.clientRequestId)
        setDraft((current) =>
          current.trim() === text
            ? ''
            : current.startsWith(text)
              ? current.slice(text.length).replace(/^\n/, '')
              : current
        )
        setError(null)
        setCancelNotice(null)
        void queueControllerRef.current?.refresh()
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        enqueueInFlightRef.current = false
      }
      return
    }
    if (!reconcile) setDraft('')
    setSendState('sending')
    setError(null)
    setCancelNotice(null)
    const originId = selectedId
    setPendings((prev) => beginPending(prev, viewKey))

    let target: AgentSession
    try {
      if (session) {
        const status = sessions.find((item) => item.id === session.id)?.status ?? session.status
        target = status === 'active' || reconcile ? session : await window.ade.agentSession.resume(session.id)
      } else {
        target = await window.ade.agentSession.open({
          projectId: selectedProjectId,
          agentRole: 'coordinator',
          runtimeId,
          surface: 'panel',
          fresh: true,
          modelOverride: resolveSessionModel(runtimeId, model)
        })
      }
    } catch (err) {
      setPendings((prev) => endPending(prev, viewKey))
      if (liveRef.current.id === originId) {
        if (!reconcile) setDraft((current) => (current.trim() ? `${text}\n${current}` : text))
        setSendState('failed')
        const recorded = lastErrorEventRef.current
        const shownInLive =
          recorded.id === originId && originId !== null && Date.now() - recorded.at < 5_000
        if (!shownInLive) setError(errorMessage(err))
      }
      void refreshList()
      return
    }
    setPendings((prev) => endPending(prev, viewKey))
    setLiveStreams((prev) => clearSessionLiveStream(prev, target.id))
    setTurnStages((prev) => beginTurn(prev, target.id))
    turnStartedAtRef.current[target.id] = Date.now()
    if (liveRef.current.id === originId) {
      setSelectedId(target.id)
      setSession(target)
      liveRef.current = { id: target.id, session: target, isDirect: false }
    }
    void refreshList()

    const attempt =
      existingAttempt?.clientRequestId && target.id === selectedId
        ? existingAttempt
        : sendAttemptsRef.current.resolve(target.id, text, 'agent')
    try {
      const response = await window.ade.agentSession.send(target.id, text, {
        clientRequestId: attempt.clientRequestId,
        expectedProjectId: target.projectId
      })
      if (response.sendState === 'uncertain') {
        if (liveRef.current.id === target.id) {
          if (!reconcile) setDraft((current) => (current.trim() ? `${text}\n${current}` : text))
          setSendState('uncertain')
          setError(response.message)
        }
        await refreshSessionTranscript(target.id)
        return
      }
      sendAttemptsRef.current.complete(target.id, attempt.clientRequestId)
      if (liveRef.current.id === target.id) {
        if (reconcile) {
          setDraft((current) =>
            current.trim() === text ? '' : current.startsWith(text) ? current.slice(text.length).replace(/^\n/, '') : current
          )
        }
        setSendState('completed')
      }
    } catch (err) {
      if (liveRef.current.id === target.id) {
        if (!reconcile) setDraft((current) => (current.trim() ? `${text}\n${current}` : text))
        setSendState('failed')
        setError(errorMessage(err))
      }
    } finally {
      setTurnStages((prev) => endTurn(prev, target.id))
      delete turnStartedAtRef.current[target.id]
      await refreshSessionTranscript(target.id, { clearStream: true })
      void refreshList()
      void queueControllerRef.current?.refresh()
    }
  }

  const handleAnswerPermission = async (
    sessionId: string,
    requestId: string | number,
    optionId: string | null
  ): Promise<{ answered: boolean }> => {
    try {
      const result = await window.ade.agentSession.answerPermission(sessionId, requestId, optionId)
      if (sessionId === liveRef.current.id) {
        await refreshSessionTranscript(sessionId)
      }
      return result
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      throw new Error(message)
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    setConfirmDeleteId(null)
    try {
      await window.ade.agentSession.remove(id)
    } catch (err) {
      if (liveRef.current.id === id) setError(errorMessage(err))
    }
    if (liveRef.current.id === id) handleNew()
    await refreshList()
  }

  const handleClose = async (): Promise<void> => {
    if (!session) return
    const target = session
    const closedSession: AgentSession = { ...target, status: 'closed' }
    if (direct) directController.updateSession(closedSession)
    else setSession(closedSession)
    liveRef.current = { id: target.id, session: closedSession, isDirect: Boolean(direct) }
    try {
      await window.ade.agentSession.close(target.id)
    } catch {
      // 界面状态已先更新
    }
    await refreshList()
  }

  const handleCancelTurn = async (): Promise<void> => {
    if (!session) return
    setCancellingId(session.id)
    setCancelNotice(null)
    try {
      const cancelled = await window.ade.agentSession.cancelTurn(session.id)
      if (!cancelled && liveRef.current.id === session.id) {
        setCancelNotice('未取消：当前没有可取消的活动回合，或这个引擎不支持取消回合。')
      }
    } catch (err) {
      if (liveRef.current.id === session.id) setError(errorMessage(err))
    } finally {
      setCancellingId((current) => (current === session.id ? null : current))
      void queueControllerRef.current?.refresh()
    }
  }

  const handleCancelQueuedInput = async (queueItemId: string): Promise<void> => {
    const sid = selectedId
    if (!sid) return
    setCancellingQueueItemId(queueItemId)
    try {
      const cancelled = await queueController.cancel(queueItemId)
      if (!cancelled && liveRef.current.id === sid) {
        setCancelNotice('未取消：该排队项已不在排队中（可能已开始执行）；在途回合请在会话标题栏取消当前回合。')
      }
    } catch (err) {
      if (liveRef.current.id === sid) setError(errorMessage(err))
    } finally {
      setCancellingQueueItemId((current) => (current === queueItemId ? null : current))
    }
  }

  const handleRename = async (title: string): Promise<void> => {
    if (!session) return
    try {
      const renamed = await window.ade.agentSession.rename(session.id, title)
      if (direct) directController.updateSession(renamed)
      else setSession(renamed)
      if (liveRef.current.id === renamed.id) {
        liveRef.current = { ...liveRef.current, session: renamed }
      }
      await refreshList()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => setViewWidth(el.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [selectedProjectId])

  const memberMetaById = useMemo(() => {
    const out: Record<string, { shortId?: string; roleLabel?: string }> = {}
    for (const m of directoryMembers) {
      out[m.memberId] = { shortId: m.shortId, ...(m.role ? { roleLabel: m.role } : {}) }
    }
    return out
  }, [directoryMembers])
  const memberMetadataForList = useMemo(() => {
    const out: Record<string, { displayName: string; detail?: string }> = {}
    for (const m of directoryMembers) {
      out[m.memberId] = {
        displayName: m.displayName,
        ...(m.role ? { detail: m.role } : {})
      }
    }
    return out
  }, [directoryMembers])

  const followMessages = sessionTranscript.page.items
  const followMessageById = useMemo(() => new Map(followMessages.map((m) => [m.id, m])), [followMessages])
  const followReplyPreviewsById = useMemo(() => {
    const out: Record<string, ReplyPreviewView> = {}
    for (const m of followMessages) {
      if (!m.replyToId) continue
      const parent = followMessageById.get(m.replyToId)
      if (!parent) continue
      const text = parent.blocks
        .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
        .join(' ')
        .trim()
      out[m.id] = { label: parent.author.displayName, text: text.slice(0, 40) || '查看消息' }
    }
    return out
  }, [followMessages, followMessageById])

  if (!selectedProjectId) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-fg-muted">
        请先在左侧选择一个项目
      </div>
    )
  }

  const selected = selectedId ? sessions.find((item) => item.id === selectedId) ?? null : null
  const viewKey = selectedId ?? (direct ? (directState.targetKey ?? 'direct') : 'new')
  const starting = direct ? directState.status === 'opening' : pendingCount(pendings, viewKey) > 0
  const sending =
    selectedId !== null && (hasTurn(turnStages, selectedId) || (direct ? directState.sending : false))
  const viewedStage: AgentSessionStage | null = selectedId !== null ? turnStages[selectedId] ?? null : null
  const listOpen = listOverride ?? viewWidth >= LIST_EXPANDED_MIN_WIDTH_PX
  const activeStream = selectedId ? (liveStreams[selectedId] ?? null) : null
  const currentError = direct ? null : error
  const currentSendState = direct ? directState.sendState : sendState
  const liveTurnSlot = (
    <SessionLiveTurnSlot
      starting={starting}
      startingLabel={session ? '正在续接会话…' : '正在启动会话…'}
      sending={sending}
      stage={viewedStage}
      startedAt={turnStartedAtRef.current[selectedId ?? ''] ?? 0}
      stream={activeStream}
      cancelNotice={cancelNotice}
      error={currentError}
      showReconcile={!direct && sendState === 'uncertain'}
      onReconcile={() => void handleSend(true)}
    />
  )
  const hasLiveSlotContent =
    starting || sending || Boolean(activeStream?.text || activeStream?.thought) || Boolean(cancelNotice) || Boolean(currentError)

  const followReplyParent = followReplyToId ? followMessageById.get(followReplyToId) ?? null : null
  const followReplySummary = followReplyParent
    ? `${followReplyParent.author.displayName}：${followReplyParent.blocks
        .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
        .join(' ')
        .trim()
        .slice(0, 60) || '所选消息'}`
    : null

  const quoteContextSlot =
    direct && stagedQuote ? (
      <QuotedMessagePreviewBar
        preview={stagedQuote.preview}
        onClear={() => useConversationQuoteStore.getState().clear(stagedQuote.conversationId)}
      />
    ) : followUp && followReplyToId ? (
      <div className="flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg bg-surface border border-border text-fg-subtle">
        <span className="truncate">
          {followReplySummary ? `回复 ${followReplySummary}` : '回复所选消息（原消息不在当前可见范围）'}
        </span>
        <button
          type="button"
          onClick={() => setFollowReplyToId(null)}
          aria-label="取消回复"
          className="p-0.5 rounded hover:bg-hover cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    ) : null

  const queueSlot =
    queueView.items.length > 0 || queueView.lastDispatchError ? (
      <QueuedInputList
        view={queueView}
        cancellingId={cancellingQueueItemId}
        onCancel={(queueItemId) => void handleCancelQueuedInput(queueItemId)}
      />
    ) : null
  const composerContextSlot =
    quoteContextSlot || queueSlot ? (
      <>
        {quoteContextSlot}
        {queueSlot}
      </>
    ) : null

  const canSend =
    (direct ? directState.draft : draft).trim().length > 0 &&
    !starting &&
    (!direct || directState.status === 'ready' || directState.status === 'idle') &&
    currentSendState !== 'uncertain'

  const followError = sessionTranscript.error || (direct ? directState.error : currentError)
  const followStatus = pickConversationStatus([
    followError
      ? {
          priority: 1,
          tone: 'error' as const,
          testId: followUp ? 'member-follow-up-error' : 'agent-session-error',
          text: followError
        }
      : null,
    direct && directState.status === 'blocked'
      ? {
          priority: 2,
          tone: 'warning' as const,
          testId: 'direct-blocked-strip',
          text: '当前跟进已暂停，恢复后可继续发言'
        }
      : null
  ])
  const openMemberSession = direct
    ? (() => {
        const conflict = sessions.find((item) => item.memberId === direct.memberId)
        return conflict ? () => openSession(conflict) : undefined
      })()
    : undefined

  return (
    <div ref={rootRef} className="h-full min-h-0 flex bg-background text-foreground" data-testid={followUp ? 'member-follow-up' : 'agent-session-panel'}>
      {!followUp && (
      <SessionListSidebar
        sessions={sessions}
        selectedId={selectedId}
        listOpen={listOpen}
        confirmDeleteId={confirmDeleteId}
        isSessionBusy={(id) => hasTurn(turnStages, id)}
        onListOpenChange={(open) => setListOverride(open)}
        onNew={handleNew}
        onSelect={openSession}
        onConfirmDeleteChange={setConfirmDeleteId}
        onDelete={(id) => void handleDelete(id)}
        onOpenLegacyArchive={() => setLegacyArchiveOpen(true)}
        managerName={managerName}
        managerEngineLabel={managerEngineLabel}
        memberMetadata={memberMetadataForList}
      />
      )}
      {selectedProjectId && (
        <LegacyPrivateChatArchive
          projectId={selectedProjectId}
          open={legacyArchiveOpen}
          onClose={() => setLegacyArchiveOpen(false)}
        />
      )}

      <section aria-label="会话内容" className="flex-1 min-w-0 flex flex-col min-h-0">
        <ConversationSurface
          header={followUp ? (
          <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border bg-panel/70 px-4 py-1.5" data-testid="member-follow-up-header">
            <button
              type="button"
              data-testid="member-follow-up-back"
              onClick={() => useUiShellStore.getState().closeMemberFollowUp()}
              className="cursor-pointer rounded-md px-2 py-1 text-xs text-fg-subtle hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
            >
              返回项目聊天
            </button>
            <strong className="min-w-0 flex-1 truncate text-sm">{direct?.displayName ?? '成员跟进'}</strong>
            <div className="relative">
              <button
                type="button"
                data-testid="member-follow-up-more"
                aria-label="更多"
                aria-haspopup="menu"
                aria-expanded={followMoreOpen}
                onClick={() => setFollowMoreOpen((open) => !open)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-fg-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
              >
                <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                更多
              </button>
              {followMoreOpen && (
                <div
                  role="menu"
                  data-testid="member-follow-up-more-panel"
                  className="absolute right-0 top-full z-30 mt-1 min-w-[12rem] rounded-lg border border-border bg-panel p-1 shadow-lg"
                >
                  {direct && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="direct-new-session"
                      disabled={directState.status === 'opening' || directState.status === 'blocked'}
                      onClick={() => {
                        setFollowMoreOpen(false)
                        void directController.open(direct, { fresh: true })
                      }}
                      className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-xs text-fg-subtle hover:bg-hover hover:text-foreground disabled:opacity-50"
                    >
                      新建私聊
                    </button>
                  )}
                  {direct && liveDirect && (
                    <div className="px-2 py-1.5 text-[11px] text-fg-muted" data-testid="direct-continuity-label">
                      {liveDirect.displayName} · {directState.status === 'blocked' ? '已暂停' : '跟进中'}
                    </div>
                  )}
                  <div className="px-1 py-1">
                    <SessionRuntimePicker
                      locked={Boolean(session || direct)}
                      runtimeId={
                        session
                          ? session.runtimeId
                          : (AGENT_SESSION_RUNTIME_OPTIONS.find((option) => option.id === direct?.runtimeId)?.id ?? runtimeId)
                      }
                      model={session ? (session.modelOverride ?? '') : (direct ? '' : model)}
                      onRuntimeChange={handleRuntimeChange}
                      onModelChange={setModel}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : undefined
          }
          banner={
            <>
              {direct && liveDirect && (
                <DirectSessionBanner
                  quiet={followUp}
                  direct={liveDirect}
                  state={directState}
                  onNewSession={() => void directController.open(direct, { fresh: true })}
                  onReconcile={() => void handleSend(true)}
                  onOpenMemberSession={openMemberSession}
                />
              )}
              {direct && followUp && (
                <MemberWorkHistory
                  key={JSON.stringify([direct.projectId, direct.memberId, memberChat?.workTurnId])}
                  target={direct}
                  focusId={memberChat?.workTurnId}
                  onQuote={(text) => directController.setDraft([directController.getState().draft, text].filter(Boolean).join('\n'))}
                />
              )}
              {session && !direct && (
                <SessionDetailHeader
                  session={session}
                  summary={selected}
                  sending={sending}
                  cancelling={cancellingId === session.id}
                  onRename={handleRename}
                  onCancelTurn={() => void handleCancelTurn()}
                  onClose={() => void handleClose()}
                />
              )}
            </>
          }
          transcript={{
            projectId: selectedProjectId,
            messages: sessionTranscript.page.items,
            linkedBotMessages: sessionTranscript.page.linkedBotMessages,
            linkedHandoffs: sessionTranscript.page.linkedHandoffs,
            pendingToken: sessionTranscript.page.pendingPlanPreviewToken ?? null,
            loading: sessionTranscript.loading || (!direct && Boolean(session && !activeConversation)),
            loadingMore: sessionTranscript.loadingMore,
            hasMore: sessionTranscript.page.hasMore,
            onLoadMore: () => void sessionTranscript.loadMore(),
            memberMetaById,
            ...(followUp
              ? {
                  replyPreviewsById: followReplyPreviewsById,
                  onReply: (msg: ChatMessage) => setFollowReplyToId(msg.id)
                }
              : {}),
            onAnswerPermission: (sid, rid, optionId) => handleAnswerPermission(sid, rid, optionId),
            liveTurnSlot: hasLiveSlotContent ? liveTurnSlot : null,
            emptyState:
              direct && !session ? (
                <p className="text-xs text-fg-muted" data-testid="direct-history-empty">
                  可引用上方工作记录继续讨论，发送时将连接成员引擎。
                </p>
              ) : !session && !direct ? (
                <div className="pt-10 pb-2 max-w-[520px]">
                  <div className="w-9 h-9 rounded-xl bg-surface border border-border flex items-center justify-center">
                    <Bot className="w-4 h-4 text-fg-subtle" aria-hidden="true" />
                  </div>
                  <h2 className="mt-4 text-base font-semibold text-foreground">开始一个 Agent 会话</h2>
                  <p className="mt-2 text-[13px] text-fg-subtle leading-relaxed">
                    在下面的输入舱里选好 Agent 和模型，直接发第一条消息——发出即创建会话。
                    DSH、Codex、mcode 是常驻进程，同一条会话里连续对话；ZCode 按会话 id 续接。
                  </p>
                  <p className="mt-2 text-[13px] text-fg-subtle leading-relaxed">
                    左边的会话列表里有这个项目的全部会话，点开任意一条就能接着聊，重启应用后也一样。
                  </p>
                </div>
              ) : (
                <p className="text-xs text-fg-muted">这个会话还没有消息，在下面发第一条就会续接它。</p>
              )
          }}
          status={
            followStatus
              ? {
                  tone: followStatus.tone,
                  text: followStatus.text,
                  testId: followStatus.testId,
                  actions: (
                    <div className="flex shrink-0 items-center gap-2">
                      {direct && directState.sendState === 'uncertain' && (
                        <button type="button" onClick={() => void handleSend(true)} className="cursor-pointer underline">
                          核对结果
                        </button>
                      )}
                      {openMemberSession && followError?.startsWith('无法打开') && (
                        <button
                          type="button"
                          data-testid="direct-open-member-session"
                          onClick={openMemberSession}
                          className="cursor-pointer underline"
                        >
                          查看该成员会话
                        </button>
                      )}
                    </div>
                  )
                }
              : null
          }
          composer={{
            draft: direct ? directState.draft : draft,
            onDraftChange: direct
              ? (value) => directController.setDraft(value)
              : (value) => {
                  setDraft(value)
                  if (sendState === 'uncertain' || sendState === 'completed') {
                    setSendState('draft')
                    setError(null)
                  }
                },
            onSend: () => void handleSend(),
            canSend,
            disabled: Boolean(direct && directState.status === 'blocked'),
            sending,
            // 在途回合期间仍可发送：宿主会把它排进输入队列，等当前回合结束后按顺序派发
            allowSendWhileSending: true,
            isRunning: false,
            showAssetButton: false,
            hideOverLimitMessage: false,
            contextSlot: composerContextSlot,
            agentSwitcher: followUp ? null : (
              <SessionRuntimePicker
                locked={Boolean(session || direct)}
                runtimeId={
                  session
                    ? session.runtimeId
                    : (AGENT_SESSION_RUNTIME_OPTIONS.find((option) => option.id === direct?.runtimeId)?.id ?? runtimeId)
                }
                model={session ? (session.modelOverride ?? '') : (direct ? '' : model)}
                onRuntimeChange={handleRuntimeChange}
                onModelChange={setModel}
              />
            ),
            placeholder: direct
              ? directState.status === 'blocked'
                ? '当前跟进已暂停，恢复后可继续发言'
                : `发给 ${(liveDirect ?? direct).displayName}…（Enter 发送，Shift+Enter 换行）`
              : '给 Agent 发消息（Enter 发送，Shift+Enter 换行）'
          }}
        />
      </section>
    </div>
  )
}
