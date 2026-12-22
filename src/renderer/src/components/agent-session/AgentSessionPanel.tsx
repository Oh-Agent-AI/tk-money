import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Bot,
  Brain,
  Check,
  CircleAlert,
  Info,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ShieldAlert,
  Terminal,
  Trash2
} from 'lucide-react'
import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventRecord,
  AgentSessionStage,
  AgentSessionSummary,
  RuntimeProviderId
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { ChatSendAttemptRegistry } from '@renderer/store/chat-send-attempts'
import type { SendState } from '@shared/chat/send-contract'
import { stageText } from '@renderer/store/live-turn'
import { getViewLabel } from '@renderer/lib/workspace-views'
import { ConversationComposer } from '@renderer/components/chat/ConversationComposer'
import { pushLiveBuffer, replayWithLive, takeLiveBuffer } from './replay'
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
import { SessionRuntimePicker } from './SessionRuntimePicker'
import {
  DirectChatSessionController,
  createInitialDirectChatState,
  directContinuityLabel,
  resolveDirectTarget,
  type DirectChatState
} from './direct-binding'
import {
  AGENT_SESSION_RUNTIME_OPTIONS,
  resolveSessionModel,
  sessionModelLabel,
  sessionRuntimeLabel
} from './runtime-options'

interface PermissionOption {
  optionId: string
  name: string
  kind?: string
}

interface PermissionPayload {
  requestId: number | string
  title: string
  options: PermissionOption[]
}

type TimelineItem =
  | { key: string; kind: 'user'; text: string }
  | { key: string; kind: 'text'; text: string }
  | { key: string; kind: 'thought'; text: string }
  | {
      key: string
      kind: 'tool'
      toolId: string
      title: string
      status: string
      detail?: string
    }
  | {
      key: string
      kind: 'permission'
      request: PermissionPayload
      answeredWith: string | null
    }
  | {
      key: string
      kind: 'notice'
      text: string
      tone: 'error' | 'info'
      /** 原生会话续接失败、退回新开（spec §8.4）：按一行状态显示，不走提示卡片 */
      replaced?: boolean
    }

function appendItem(items: TimelineItem[], next: TimelineItem): TimelineItem[] {
  // 连续文本/思考合并成同一段，避免每个 chunk 一行
  const last = items[items.length - 1]
  if (
    last &&
    (next.kind === 'text' || next.kind === 'thought') &&
    last.kind === next.kind
  ) {
    return [...items.slice(0, -1), { ...last, text: last.text + next.text }]
  }
  return [...items, next]
}

function applyEvent(items: TimelineItem[], event: AgentSessionEvent): TimelineItem[] {
  const payload = event.payload as Record<string, unknown>
  switch (event.type) {
    // 用户自己发的话：会话服务在每回合开始前落一条，面板重开后还能看到问过什么
    case 'user':
      return [
        ...items,
        {
          key: `e${event.seq}`,
          kind: 'user',
          text: typeof payload.text === 'string' ? payload.text : ''
        }
      ]
    case 'text':
      return appendItem(items, {
        key: `e${event.seq}`,
        kind: 'text',
        text: typeof payload.text === 'string' ? payload.text : ''
      })
    case 'thought':
      return appendItem(items, {
        key: `e${event.seq}`,
        kind: 'thought',
        text: typeof payload.text === 'string' ? payload.text : ''
      })
    case 'tool': {
      const toolId = String(payload.id ?? '')
      if (!toolId) return items
      const title = typeof payload.title === 'string' ? payload.title : '工具调用'
      const status = typeof payload.status === 'string' ? payload.status : ''
      const index = items.findIndex((item) => item.kind === 'tool' && item.toolId === toolId)
      const detail =
        payload.output === undefined ? undefined : String(JSON.stringify(payload.output)).slice(0, 200)
      if (index >= 0) {
        const next = [...items]
        next[index] = { ...(next[index] as Extract<TimelineItem, { kind: 'tool' }>), title, status, detail }
        return next
      }
      return [...items, { key: `e${event.seq}`, kind: 'tool', toolId, title, status, detail }]
    }
    case 'permission': {
      const request = payload as unknown as PermissionPayload
      return [
        ...items,
        { key: `e${event.seq}`, kind: 'permission', request, answeredWith: null }
      ]
    }
    case 'permission-answer': {
      const requestId = String(payload.requestId ?? '')
      return items.map((item) =>
        item.kind === 'permission' && String(item.request.requestId) === requestId
          ? { ...item, answeredWith: payload.optionId ? String(payload.optionId) : 'rejected' }
          : item
      )
    }
    // 取消当前回合是正常结算，不是失败：用一行状态说明，不显示成错误横幅
    case 'turn-end':
      if (payload.stopReason !== 'cancelled') return items
      return [
        ...items,
        {
          key: `e${event.seq}`,
          kind: 'notice',
          tone: 'info',
          text: '已取消当前回合（仅根回合，会话未关闭）'
        }
      ]
    case 'error':
      return [
        ...items,
        {
          key: `e${event.seq}`,
          kind: 'notice',
          tone: 'error',
          text: typeof payload.message === 'string' ? payload.message : '会话出错'
        }
      ]
    case 'notice':
      // 原生会话悄悄换了（闲置回收后续接失败，驱动退回新开，spec §8.4）：
      // 落库的 notice 事件渲染成一行状态，重开面板读历史时也能看到
      if (payload.kind !== 'native_session_replaced') return items
      return [
        ...items,
        {
          key: `e${event.seq}`,
          kind: 'notice',
          tone: 'info',
          text: '已在新会话中继续',
          replaced: true
        }
      ]
    default:
      return items
  }
}

/** 面板回合的阶段行：阶段文案 + 已用秒数。Codex 不出思考文字，阶段是它唯一的进度提示 */
function PanelTurnStage({
  stage,
  startedAt
}: {
  stage: AgentSessionStage | null
  startedAt: number
}) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return (
    <div
      data-testid="panel-turn-stage"
      data-stage={stage ?? ''}
      className="flex items-center gap-1.5 text-[11px] text-fg-muted"
    >
      <Loader2 className="w-3 h-3 animate-spin" />
      <span>{stage ? stageText(stage, null) : 'Agent 正在处理…'}</span>
      <span className="font-mono text-[10px] text-fg-muted">{elapsedSeconds}s</span>
    </div>
  )
}

const RUNTIME_PREFERENCE_KEY = 'tk-money:agent-session:runtime'

/**
 * 这块区域的总宽度不到这个数时，会话列表默认收成一条窄栏，把宽度留给对话
 * （右栏开着时主区只有 670 左右，再放 268 的列表，输入舱就只剩一半）。手动展开/收起后以手动为准。
 */
const LIST_EXPANDED_MIN_WIDTH_PX = 828

/** 上次新建会话时选的引擎；读到不认识的值就用默认的 */
function readPreferredRuntime(): RuntimeProviderId {
  try {
    const saved = window.localStorage.getItem(RUNTIME_PREFERENCE_KEY)
    if (saved && AGENT_SESSION_RUNTIME_OPTIONS.some((option) => option.id === saved)) {
      return saved as RuntimeProviderId
    }
  } catch {
    // 读不到偏好就用默认引擎
  }
  return 'cli_dsh'
}

/** 列表里的时间：近期的说「多久以前」，更早的给日期 */
function formatSessionTime(iso: string): string {
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return ''
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days} 天前`
  const date = new Date(time)
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 进程此刻在不在应用里；所有会话都在列表里、都能点开续接，标签只是说明状态 */
function sessionStateLabel(status: AgentSessionSummary['status'], resident: boolean): {
  label: string
  dotClass: string
} {
  if (status === 'failed') return { label: '出错', dotClass: 'bg-danger-fg' }
  if (status === 'active') {
    return resident
      ? { label: '在线', dotClass: 'bg-success-fg' }
      : { label: '可继续', dotClass: 'bg-fg-muted' }
  }
  return { label: '已结束', dotClass: 'bg-fg-muted' }
}

/** 给人看的错误文案：去掉 Electron 给 IPC 错误外面套的那层「Error invoking remote method …」 */
function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

export function AgentSessionPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  /** null = 新会话：还没创建，发出第一条消息时才创建 */
  const [panelSelectedId, setSelectedId] = useState<string | null>(null)
  const [panelSession, setSession] = useState<AgentSession | null>(null)
  const [items, setItems] = useState<TimelineItem[]>([])
  const [draft, setDraft] = useState('')
  const [sendState, setSendState] = useState<SendState>('draft')
  const sendAttemptsRef = useRef(new ChatSendAttemptRegistry())
  /** 在途的那一次建立按发起的那一屏记：别的屏在续接，不影响这一屏发消息 */
  const [pendings, setPendings] = useState<PendingStarts>({})
  /** 正在跑回合的会话按 id 记：两条会话的回合可以并行，谁结束只清谁（replay 之外的另一半串扰） */
  const [turnStages, setTurnStages] = useState<TurnTracks>({})
  /** 列表里正在等确认删除的那一条 */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  /** 会话标题就地改名（spec §8.2）：编辑状态与草稿 */
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const titleInputRef = useRef<HTMLInputElement | null>(null)

  // 进入标题编辑时聚焦并全选（同 BotNameField 的就地编辑样式）
  useEffect(() => {
    if (editingTitle) titleInputRef.current?.select()
  }, [editingTitle])
  /** 最近一条记进会话事件流的错误：同一个失败不在横幅里再报一遍 */
  const lastErrorEventRef = useRef<{ id: string | null; at: number }>({ id: null, at: 0 })
  /** 每个会话最近的实时事件：打开会话时补回取历史期间到达的部分（replay.ts） */
  const liveBufferRef = useRef(new Map<string, AgentSessionEventRecord[]>())
  /** 打开会话的序号：连续点开两条时，先返回的那份历史不许覆盖后点开的 */
  const openSeqRef = useRef(0)
  const refreshSeqRef = useRef(0)
  const [error, setError] = useState<string | null>(null)
  /** 取消请求没能生效时的中性说明（不是失败横幅）：没有活动回合，或引擎不支持取消 */
  const [cancelNotice, setCancelNotice] = useState<string | null>(null)
  /** 正在等待 cancelTurn IPC 回复的会话 id */
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  /** 每条在途回合的最新阶段：按会话记，切到别的会话再看回来还在 */
  const memberChat = useUiShellStore((s) => s.memberChat)
  const direct = resolveDirectTarget(memberChat, selectedProjectId)
  const [runtimeId, setRuntimeId] = useState<RuntimeProviderId>(() =>
    AGENT_SESSION_RUNTIME_OPTIONS.find(option => option.id === direct?.runtimeId)?.id ?? readPreferredRuntime()
  )
  const [model, setModel] = useState('')
  const turnStartedAtRef = useRef<Record<string, number>>({})
  const scrollRef = useRef<HTMLDivElement | null>(null)
  /** 用户手动展开/收起过列表之后，不再按宽度自动判断 */
  const [listOverride, setListOverride] = useState<boolean | null>(null)
  /** 会话视图占到的总宽度：决定列表默认展开还是收起 */
  const [viewWidth, setViewWidth] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  /** 事件订阅和异步回调里读的「当前打开的会话」，不随渲染节流 */
  const liveRef = useRef<{ id: string | null; session: AgentSession | null }>({
    id: null,
    session: null
  })

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  const refreshList = useCallback(async () => {
    const projectId = selectedProjectId
    if (!projectId) {
      setSessions([])
      return
    }
    // 只认最新一次刷新（2026-12-14 审查的「多会话并发 UI 状态」）：
    // 事件、发送、删除都会触发刷新，旧请求后返回不能把新数据盖掉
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

  /** direct 私聊绑定控制器：恢复 contextKey='direct' 会话并统一做 generation 校验 */
  const controllerRef = useRef<DirectChatSessionController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = new DirectChatSessionController({
      openMemberContext: (input) => window.ade.agentSession.openMemberContext(input),
      events: (sessionId) => window.ade.agentSession.events(sessionId),
      send: (sessionId, text, sendContext) => window.ade.agentSession.send(sessionId, text, {
        clientRequestId: sendContext.clientRequestId,
        expectedProjectId: sendContext.projectId,
        expectedMemberId: sendContext.memberId,
        direct: true
      }),
      onTranscriptReset: () => {
        setItems([])
        setError(null)
        setCancelNotice(null)
        setEditingTitle(false)
      },
      onHistory: (sessionId, history) => {
        if (controllerRef.current?.getState().session?.id !== sessionId) return
        const merged = replayWithLive(history, takeLiveBuffer(liveBufferRef.current, sessionId))
        let next: TimelineItem[] = []
        for (const event of merged) next = applyEvent(next, event)
        setItems(next)
        requestAnimationFrame(scrollToBottom)
      },
      onSendPhase: (sessionId, phase) => {
        if (phase === 'start') {
          turnStartedAtRef.current[sessionId] = Date.now()
          setTurnStages((prev) => beginTurn(prev, sessionId))
        } else {
          setTurnStages((prev) => endTurn(prev, sessionId))
          delete turnStartedAtRef.current[sessionId]
        }
        void refreshListRef.current()
      }
    })
  }
  const directController = controllerRef.current
  const [directState, setDirectState] = useState<DirectChatState>(() => directController.getState())
  useEffect(() => {
    const unsubscribe = directController.subscribe(setDirectState)
    return () => {
      unsubscribe()
    }
  }, [directController])

  // 当前展示会话：direct 模式下由 directState 决定，普通面板模式用列表选择状态
  const selectedId = direct ? (directState.session?.id ?? null) : panelSelectedId
  const session = direct ? directState.session : panelSession
  liveRef.current = { id: selectedId, session }

  // 订阅 store 里的 memberChat（不在挂载时消费清空）：点击成员或面板已挂载时切换成员都会恢复对应 direct 会话
  useEffect(() => {
    if (direct) {
      void directController.open(direct)
      void refreshListRef.current()
    } else {
      directController.reset()
    }
  }, [direct, directController])

  // 进入项目：列出这个项目的会话；不自动打开任何一条，停在「新建会话」等用户点
  useEffect(() => {
    let cancelled = false
    setSessions([])
    setSelectedId(null)
    setSession(null)
    setItems([])
    setError(null)
    setCancelNotice(null)
    setCancellingId(null)
    setTurnStages({})
    setPendings({})
    if (!selectedProjectId) return
    void (async () => {
      try {
        const list = await window.ade.agentSession.summaries(selectedProjectId)
        if (!cancelled) setSessions(list)
      } catch (err) {
        if (!cancelled) setError(errorMessage(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [selectedProjectId])

  // 订阅流式事件
  useEffect(() => {
    return window.ade.agentSession.onEvent((record: AgentSessionEventRecord) => {
      // 第一句话落库后列表里的标题才有内容：不用等整回合结束再刷新。
      // 只认本项目的面板会话——别的项目、管家会话的事件不该牵动这份列表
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
      // 每条事件先进缓冲：正在打开的会话取回历史后，靠它把取历史期间到达的事件补回
      pushLiveBuffer(liveBufferRef.current, record)
      // 宿主为这次 send 落的第一条 user 事件带回可信 turnId：把它绑定到这一屏的在途条目，
      // 之后旧回合迟到的 status/turnId 就匹配不上，不会污染新回合的舞台状态
      if (record.event.type === 'user' && typeof record.turnId === 'string') {
        const boundTurnId = record.turnId
        setTurnStages((prev) => bindTrackedTurn(prev, record.sessionId, boundTurnId))
      }
      if (record.sessionId !== liveRef.current.id) return
      setItems((prev) => applyEvent(prev, record.event))
      requestAnimationFrame(scrollToBottom)
    })
  }, [scrollToBottom, refreshList])

  // 订阅阶段变化（已提交 / 思考中 / 输出中）：按会话记进表里，不限定当前打开的那条——
  // 切到别的会话再切回来，这条会话的舞台行还在；两条并行时谁结束都不动别人的
  useEffect(() => {
    return window.ade.agentSession.onStatus((record) => {
      if (record.surface !== 'panel') return
      setTurnStages((prev) =>
        setTrackedTurnStage(prev, record.sessionId, record.stage, record.turnId)
      )
    })
  }, [])

  /** 点列表里的一条：立刻显示历史；进程不在这时就等用户发消息再续接，读历史不花启动时间 */
  const openSession = useCallback(
    async (summary: AgentSessionSummary) => {
      useUiShellStore.getState().clearMemberChat()
      directController.reset()
      setSendState('draft')
      setSelectedId(summary.id)
      setSession(summary)
      liveRef.current = { id: summary.id, session: summary }
      setError(null)
      setCancelNotice(null)
      // 先清掉上一条会话的内容，历史读回来之前不留别人的对话
      setItems([])
      // 换会话时退出标题编辑，避免把上一个会话的草稿存到新会话上
      setEditingTitle(false)
      // 连续点开两条：先返回的那份历史不许覆盖后点开的（openSeq 谁新谁算）
      const mySeq = ++openSeqRef.current
      try {
        const events = await window.ade.agentSession.events(summary.id)
        // 期间用户又点了别的会话：这份历史不再属于当前打开的
        if (liveRef.current.id !== summary.id || openSeqRef.current !== mySeq) return
        // 取历史期间订阅里推到的事件补回（未落库的流式增量也在里面），否则会被这份历史整体覆盖掉
        const merged = replayWithLive(events, takeLiveBuffer(liveBufferRef.current, summary.id))
        let next: TimelineItem[] = []
        for (const event of merged) next = applyEvent(next, event)
        setItems(next)
        requestAnimationFrame(scrollToBottom)
      } catch (err) {
        if (liveRef.current.id === summary.id && openSeqRef.current === mySeq) setError(errorMessage(err))
      }
    },
    [scrollToBottom, directController]
  )

  const handleNew = () => {
    useUiShellStore.getState().clearMemberChat()
    directController.reset()
    setSendState('draft')
    setSelectedId(null)
    setSession(null)
    liveRef.current = { id: null, session: null }
    setItems([])
    setError(null)
    setCancelNotice(null)
    // 不清在途回合表：切到「新建会话」不等于别的会话停了
    setEditingTitle(false)
  }

  const handleRuntimeChange = (next: RuntimeProviderId) => {
    setRuntimeId(next)
    setModel('')
    try {
      window.localStorage.setItem(RUNTIME_PREFERENCE_KEY, next)
    } catch {
      // 偏好存不下也不影响这次选择
    }
  }

  const handleSend = async (reconcile = false): Promise<void> => {
    // direct 私聊只向 openMemberContext 恢复的当前 direct 会话发送，绝不走 fresh:true 或旧成员会话
    if (direct) {
      await directController.send(reconcile)
      return
    }
    const existingAttempt = reconcile && selectedId ? sendAttemptsRef.current.get(selectedId) : null
    const text = existingAttempt?.fingerprint ?? draft.trim()
    // 在途判定只看这一屏自己：别的会话在启动或跑回合，这里照常能发
    const viewKey = selectedId ?? 'new'
    const busyHere = pendingCount(pendings, viewKey) > 0 || (selectedId !== null && hasTurn(turnStages, selectedId))
    if (!text || !selectedProjectId || busyHere || (sendState === 'uncertain' && !reconcile) || (reconcile && (!session || !existingAttempt))) {
      return
    }
    if (!reconcile) setDraft('')
    setSendState('sending')
    setError(null)
    setCancelNotice(null)
    // 启动期间用户可能点了别的会话：话照样送到目标会话，但不把界面拽回来
    const originId = selectedId
    setPendings((prev) => beginPending(prev, viewKey))

    let target: AgentSession
    try {
      if (session) {
        // 应用重启或「结束会话」之后记录是 closed：先按原生会话 id 把进程续接起来。
        // 状态以列表为准：续接失败、闲置被收走进程，都是服务端先知道
        const status = sessions.find((item) => item.id === session.id)?.status ?? session.status
        target = status === 'active' || reconcile ? session : await window.ade.agentSession.resume(session.id)
      } else {
        // 新会话：发出第一条消息才创建；同引擎已在线的旧会话先结束，它仍留在列表里可以续接
        target = await window.ade.agentSession.open({
          projectId: selectedProjectId,
          agentRole: 'coordinator',
          runtimeId,
          surface: 'panel',
          fresh: true,
          // 留空用目录里的默认模型；zcode headless 不接受模型参数，由它自己的会话配置决定
          modelOverride: resolveSessionModel(runtimeId, model)
        })
      }
    } catch (err) {
      // 会话没建立起来：把话还给输入框，不用重打（用户已换到别的会话时，错误只记在日志里不打扰）
      setPendings((prev) => endPending(prev, viewKey))
      if (liveRef.current.id === originId) {
        if (!reconcile) setDraft((current) => current.trim() ? `${text}\n${current}` : text)
        setSendState('failed')
        // 已有会话续接失败时，服务端把原因记进了这条会话的事件流（时间线里会有一条）：不再叠一条横幅
        const recorded = lastErrorEventRef.current
        const shownInTimeline =
          recorded.id === originId && originId !== null && Date.now() - recorded.at < 5_000
        if (!shownInTimeline) setError(errorMessage(err))
      }
      void refreshList()
      return
    }
    setPendings((prev) => endPending(prev, viewKey))
    setTurnStages((prev) => beginTurn(prev, target.id))
    turnStartedAtRef.current[target.id] = Date.now()
    if (liveRef.current.id === originId) {
      setSelectedId(target.id)
      setSession(target)
      liveRef.current = { id: target.id, session: target }
    }
    void refreshList()

    const attempt = existingAttempt?.clientRequestId && target.id === selectedId
      ? existingAttempt
      : sendAttemptsRef.current.resolve(target.id, text, 'agent')
    try {
      const response = await window.ade.agentSession.send(target.id, text, {
        clientRequestId: attempt.clientRequestId,
        expectedProjectId: target.projectId
      })
      if (response.sendState === 'uncertain') {
        if (liveRef.current.id === target.id) {
          if (!reconcile) setDraft((current) => current.trim() ? `${text}\n${current}` : text)
          setSendState('uncertain')
          setError(response.message)
        }
        try {
          const history = await window.ade.agentSession.events(target.id)
          if (liveRef.current.id === target.id) {
            let next: TimelineItem[] = []
            for (const event of replayWithLive(history, takeLiveBuffer(liveBufferRef.current, target.id))) {
              next = applyEvent(next, event)
            }
            setItems(next)
          }
        } catch {
          // 保留原请求 uncertain；历史刷新失败不触发新回合。
        }
        return
      }
      sendAttemptsRef.current.complete(target.id, attempt.clientRequestId)
      if (liveRef.current.id === target.id) {
        if (reconcile) {
          setDraft((current) => current.trim() === text
            ? ''
            : current.startsWith(text)
              ? current.slice(text.length).replace(/^\n/, '')
              : current)
        }
        setSendState('completed')
      }
    } catch (err) {
      if (liveRef.current.id === target.id) {
        if (!reconcile) setDraft((current) => current.trim() ? `${text}\n${current}` : text)
        setSendState('failed')
        setError(errorMessage(err))
      }
    } finally {
      // 这条会话的回合结束了：只清它自己的条目，别的会话的舞台行不动
      setTurnStages((prev) => endTurn(prev, target.id))
      delete turnStartedAtRef.current[target.id]
      void refreshList()
    }
  }

  const handleAnswer = async (
    request: PermissionPayload,
    optionId: string | null
  ): Promise<void> => {
    if (!session) return
    try {
      await window.ade.agentSession.answerPermission(session.id, request.requestId, optionId)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  /** 删除一条会话（列表里确认过）：记录和对话一起删；删的是打开着的这条就回到「新建会话」 */
  const handleDelete = async (id: string): Promise<void> => {
    setConfirmDeleteId(null)
    try {
      await window.ade.agentSession.remove(id)
    } catch (err) {
      // 删的是别的会话时失败不进当前横幅（这条会话的时间线里会有）
      if (liveRef.current.id === id) setError(errorMessage(err))
    }
    if (liveRef.current.id === id) handleNew()
    await refreshList()
  }

  /** 结束会话只收掉进程：会话还在列表里，点开再发消息就续接 */
  const handleClose = async (): Promise<void> => {
    if (!session) return
    const target = session
    const closedSession = { ...target, status: 'closed' as const }
    setSession(closedSession)
    if (direct) directController.updateSession(closedSession)
    liveRef.current = { id: target.id, session: closedSession }
    try {
      await window.ade.agentSession.close(target.id)
    } catch {
      // 界面状态已先改好；关闭失败不影响继续操作
    }
    await refreshList()
  }

  /**
   * 取消当前会话正在运行的根回合：不关闭会话、也不影响其他会话。
   * 没有可取消的回合（或该引擎不支持，例如 zcode）时如实提示，不假装成功。
   */
  const handleCancelTurn = async (): Promise<void> => {
    const target = session
    if (!target) return
    setCancellingId(target.id)
    setCancelNotice(null)
    try {
      const cancelled = await window.ade.agentSession.cancelTurn(target.id)
      if (!cancelled && liveRef.current.id === target.id) {
        setCancelNotice('未取消：当前没有可取消的活动回合，或这个引擎不支持取消回合。')
      }
    } catch (err) {
      if (liveRef.current.id === target.id) setError(errorMessage(err))
    } finally {
      setCancellingId((current) => (current === target.id ? null : current))
    }
  }

  /**
   * 会话标题就地改名（spec §8.2）：Enter 保存、Esc 取消，title_source 记为 user。
   * 内容没变就不发请求；改完当前标题与列表那一行一起刷新（都读 summaries 的 title）。
   */
  const commitTitle = async (): Promise<void> => {
    const target = session
    setEditingTitle(false)
    if (!target) return
    const trimmed = titleDraft.trim()
    const currentTitle = sessions.find((item) => item.id === target.id)?.title ?? target.title
    if (!trimmed || trimmed === currentTitle) return
    try {
      const renamed = await window.ade.agentSession.rename(target.id, trimmed)
      if (direct) directController.updateSession(renamed)
      setSession(renamed)
      if (liveRef.current.id === renamed.id) {
        liveRef.current = { id: renamed.id, session: renamed }
      }
      await refreshList()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  // 量这一屏有多宽（开合右栏、拖窗口都会变）：先量再画，列表不会先展开再收起地闪一下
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

  if (!selectedProjectId) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-fg-muted">
        请先在左侧选择一个项目
      </div>
    )
  }

  const selected = selectedId ? sessions.find((item) => item.id === selectedId) ?? null : null
  // 打开着的会话此刻的状态：列表里的最新（续接失败、闲置被收走进程都先反映在那里），没有就用手上的记录
  const sessionStatus = selected?.status ?? session?.status
  const state = sessionStatus ? sessionStateLabel(sessionStatus, selected?.resident ?? false) : null
  // 启动中 / 回合中只作用于对应的那一屏：别的会话照常能发消息。
  // 切走的会话回合没停：点回来舞台行还在（阶段表按会话记）
  const viewKey = selectedId ?? (direct ? (directState.targetKey ?? 'direct') : 'new')
  const starting = direct ? directState.status === 'opening' : pendingCount(pendings, viewKey) > 0
  const sending = selectedId !== null && (hasTurn(turnStages, selectedId) || (direct ? directState.sending : false))
  const viewedStage = selectedId !== null ? turnStages[selectedId] ?? null : null
  const listOpen = listOverride ?? viewWidth >= LIST_EXPANDED_MIN_WIDTH_PX
  const iconButtonClass =
    'w-7 h-7 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0'

  return (
    <div ref={rootRef} className="h-full min-h-0 flex bg-background text-foreground">
      {!listOpen ? (
        // 收起的会话列表：只留展开和新建两个按钮
        <aside
          aria-label="Agent 会话列表（已收起）"
          className="w-12 shrink-0 border-r border-border flex flex-col items-center gap-1 pt-3 min-h-0"
        >
          <button
            type="button"
            onClick={() => setListOverride(true)}
            title="展开会话列表"
            aria-label="展开会话列表"
            className={iconButtonClass}
          >
            <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={handleNew}
            title="新建会话"
            aria-label="新建会话"
            aria-pressed={selectedId === null}
            className={`${iconButtonClass} ${selectedId === null ? 'bg-selected text-foreground' : ''}`}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
        </aside>
      ) : (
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
                onClick={() => setListOverride(false)}
                title="收起会话列表"
                aria-label="收起会话列表"
                className="w-6 h-6 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
            <div className="mt-0.5 pl-[26px] text-[11px] text-fg-muted truncate">
              常驻会话 · DSH/Codex/mcode/zcode
            </div>
          </div>
          <div className="px-2 pb-2 shrink-0">
            <button
              type="button"
              onClick={handleNew}
              aria-pressed={selectedId === null}
              className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                selectedId === null
                  ? 'bg-selected text-foreground font-medium'
                  : 'text-fg-subtle hover:text-foreground hover:bg-hover'
              }`}
            >
              <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>新建会话</span>
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 space-y-0.5">
            {sessions.length === 0 && (
              <p className="px-2 py-3 text-[11px] text-fg-muted leading-relaxed">
                这个项目还没有会话。在右边发一条消息，就开始第一条。
              </p>
            )}
            {sessions.map((item) => {
              const active = item.id === selectedId
              const itemState = sessionStateLabel(item.status, item.resident)
              const rowTitle = item.title || '新会话（还没有消息）'
              return (
                <div key={item.id} className="relative group">
                  {confirmDeleteId === item.id ? (
                    // 删除要确认一次：对话记录会一并删掉，没有撤销
                    <div className="px-2.5 py-2 rounded-lg bg-hover text-[11px] text-fg-subtle">
                      <div>删除这条会话？对话记录会一并删掉。</div>
                      <div className="mt-1.5 flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleDelete(item.id)}
                          className="px-2 py-0.5 rounded-md bg-danger-surface border border-danger-fg/40 text-danger-fg cursor-pointer"
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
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
                        onClick={() => void openSession(item)}
                        aria-current={active ? 'true' : undefined}
                        className={`w-full text-left px-2.5 py-2 pr-8 rounded-lg transition-colors cursor-pointer ${
                          active ? 'bg-selected' : 'hover:bg-hover'
                        }`}
                      >
                        <span
                          className={`block text-xs truncate ${active ? 'text-foreground font-medium' : 'text-foreground'}`}
                        >
                          {rowTitle}
                        </span>
                        <span className="mt-1 flex items-center gap-1.5 text-[10px] text-fg-muted">
                          <span
                            aria-hidden="true"
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${itemState.dotClass}`}
                          />
                          <span className="truncate">
                            {sessionRuntimeLabel(item.runtimeId)} · {formatSessionTime(item.lastActiveAt)}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid="session-delete"
                        aria-label={`删除会话：${rowTitle}`}
                        title={
                          hasTurn(turnStages, item.id) ? '这条会话还在回合中，先结束会话再删除' : '删除会话'
                        }
                        disabled={hasTurn(turnStages, item.id)}
                        onClick={() => setConfirmDeleteId(item.id)}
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
      )}

      {/* 会话内容：与管家对话同一种文档流，底部是同一个悬浮输入舱 */}
      <section aria-label="会话内容" className="flex-1 min-w-0 flex flex-col min-h-0">
        {direct && (
          <div className="px-4 py-2.5 bg-panel border-b border-border space-y-1.5 shrink-0">
            <div className="flex items-center gap-2 text-sm text-foreground">
              <span className="font-medium truncate">与 {direct.displayName} 单独会话</span>
              <span className="text-[11px] text-fg-muted truncate">
                {direct.role} · 消息不会发到项目群
              </span>
              <span className="ml-auto text-[11px] text-fg-muted shrink-0" data-testid="direct-continuity-label">
                {directContinuityLabel(directState.continuity, directState.status)}
              </span>
              <button
                type="button"
                data-testid="direct-new-session"
                disabled={directState.status === 'opening'}
                onClick={() => void directController.open(direct, { fresh: true })}
                className="text-[11px] px-2 py-0.5 rounded-md border border-border text-fg-subtle hover:text-foreground hover:bg-hover cursor-pointer disabled:opacity-50 shrink-0"
              >
                新建私聊
              </button>
            </div>
            {directState.notice && (
              <p role="status" data-testid="direct-continuity-notice" className="text-[11px] text-info-fg leading-relaxed">
                {directState.notice}
              </p>
            )}
            {directState.error && (
              <div className="text-[11px] text-danger-fg leading-relaxed break-words" role="alert" data-testid="direct-blocked-notice">
                <span>{directState.error}</span>
                {directState.sendState === 'uncertain' && (
                  <button type="button" onClick={() => void directController.send(true)} className="ml-2 underline cursor-pointer">
                    核对结果
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {session && (
          <header className="px-6 pt-3 pb-1 shrink-0 flex items-start justify-between gap-3">
            <div className="min-w-0">
              {editingTitle ? (
                // 就地改名（spec §8.2）：Enter 保存、Esc 取消，失焦也按保存处理
                <input
                  ref={titleInputRef}
                  data-testid="session-title-edit"
                  type="text"
                  value={titleDraft}
                  maxLength={40}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void commitTitle()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setEditingTitle(false)
                    }
                  }}
                  className="w-full rounded-lg bg-input border border-border-hover focus:border-border-hover px-2 py-1 text-sm font-semibold text-foreground focus:outline-none"
                />
              ) : (
                <button
                  type="button"
                  data-testid="session-title"
                  title="点击修改标题"
                  onClick={() => {
                    setTitleDraft(selected?.title || session.title || '')
                    setEditingTitle(true)
                  }}
                  className="block max-w-full truncate text-sm font-semibold text-foreground text-left rounded-md px-1 -ml-1 hover:bg-hover transition-colors cursor-pointer"
                >
                  {selected?.title || '新会话'}
                </button>
              )}
              <div className="mt-0.5 text-[11px] text-fg-muted truncate">
                {sessionRuntimeLabel(session.runtimeId)} ·{' '}
                {sessionModelLabel(session.runtimeId, session.modelOverride)}
                {state && (
                  <>
                    <span className="mx-1.5" aria-hidden="true">
                      ·
                    </span>
                    {state.label}
                    {sessionStatus === 'closed' && '（发消息会续接）'}
                    {sessionStatus === 'failed' && '（发消息会重试）'}
                  </>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {sending && (
                <button
                  type="button"
                  data-testid="session-cancel-turn"
                  onClick={() => void handleCancelTurn()}
                  disabled={cancellingId === session.id}
                  title="只取消当前正在运行的根回合，不关闭会话"
                  className="px-2 py-1 rounded-lg border border-border text-[11px] text-fg-subtle hover:text-foreground hover:border-border-hover cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {cancellingId === session.id ? '正在取消…' : '取消当前回合'}
                </button>
              )}
              {sessionStatus === 'active' && (
                <button
                  type="button"
                  onClick={() => void handleClose()}
                  className="px-2 py-1 rounded-lg border border-border text-[11px] text-fg-subtle hover:text-danger-fg hover:border-danger-fg/40 cursor-pointer shrink-0"
                >
                  结束会话
                </button>
              )}
            </div>
          </header>
        )}

        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
          <div className="max-w-[780px] mx-auto px-6 py-5 space-y-4">
            {!session && !direct && (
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
            )}

            {/* 刚建好、第一条消息还在路上的那一瞬不提示「没有消息」 */}
            {session && items.length === 0 && !sending && !starting && (
              <p className="text-xs text-fg-muted">这个会话还没有消息，在下面发第一条就会续接它。</p>
            )}

            {items.map((item) => {
              if (item.kind === 'user') {
                return (
                  <div key={item.key} className="flex justify-end">
                    <div className="max-w-[78%] rounded-2xl bg-user-bubble text-foreground px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap">
                      {item.text}
                    </div>
                  </div>
                )
              }
              if (item.kind === 'text') {
                // 与管家对话一致：Agent 的回复是无边框的文档流
                return (
                  <div key={item.key} className="text-sm leading-relaxed whitespace-pre-wrap text-foreground">
                    {item.text}
                  </div>
                )
              }
              if (item.kind === 'thought') {
                return (
                  <details
                    key={item.key}
                    className="rounded-lg border border-border bg-surface px-3 py-1.5 text-[11px] text-fg-subtle"
                  >
                    <summary className="cursor-pointer flex items-center gap-1.5 select-none">
                      <Brain className="w-3 h-3" aria-hidden="true" />
                      思考
                    </summary>
                    <div className="mt-1.5 whitespace-pre-wrap leading-relaxed">{item.text}</div>
                  </details>
                )
              }
              if (item.kind === 'tool') {
                return (
                  <div
                    key={item.key}
                    className="rounded-lg border border-border bg-surface px-3 py-2 text-xs flex items-start gap-2"
                  >
                    <Terminal className="w-3.5 h-3.5 text-info-fg mt-0.5 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-foreground truncate">{item.title}</span>
                        {item.status && (
                          <span className="text-[10px] font-mono text-fg-muted">{item.status}</span>
                        )}
                      </div>
                      {item.detail && (
                        <div className="mt-1 text-[10px] text-fg-muted break-all">{item.detail}</div>
                      )}
                    </div>
                  </div>
                )
              }
              if (item.kind === 'permission') {
                const answered = item.answeredWith !== null
                return (
                  <div
                    key={item.key}
                    className={`rounded-xl border px-3 py-2.5 text-xs space-y-2 ${
                      answered
                        ? 'border-border bg-surface text-fg-muted'
                        : 'border-warning-fg/40 bg-warning-surface text-warning-fg'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-medium">
                      <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                      权限请求：{item.request.title}
                    </div>
                    {answered ? (
                      <div className="flex items-center gap-1.5 text-[11px] text-fg-subtle">
                        <Check className="w-3 h-3" aria-hidden="true" />
                        已选择 {item.answeredWith}
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {item.request.options.map((option) => (
                          <button
                            key={option.optionId}
                            type="button"
                            onClick={() => void handleAnswer(item.request, option.optionId)}
                            className="px-2 py-1 rounded-md border border-warning-fg/40 bg-warning-surface hover:opacity-90 text-[11px] text-warning-fg cursor-pointer"
                          >
                            {option.name}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => void handleAnswer(item.request, null)}
                          className="px-2 py-1 rounded-md border border-border text-[11px] text-fg-subtle hover:bg-hover cursor-pointer"
                        >
                          拒绝
                        </button>
                      </div>
                    )}
                  </div>
                )
              }
              if (item.kind === 'notice' && item.replaced) {
                // 「已在新会话中继续」：一行状态，不是出错卡片（spec §8.4）
                return (
                  <div
                    key={item.key}
                    data-testid="session-notice-replaced"
                    className="flex items-center gap-1.5 text-[11px] text-fg-muted py-0.5"
                  >
                    <Info className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span>{item.text}</span>
                  </div>
                )
              }
              return (
                <div
                  key={item.key}
                  className={`rounded-lg border px-3 py-2 text-[11px] flex items-start gap-1.5 ${
                    item.tone === 'error'
                      ? 'border-danger-fg/40 bg-danger-surface text-danger-fg'
                      : 'border-border bg-surface text-fg-subtle'
                  }`}
                >
                  <CircleAlert className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="break-words">{item.text}</span>
                </div>
              )
            })}

            {starting && (
              <div
                data-testid="panel-turn-stage"
                data-stage="starting"
                className="flex items-center gap-1.5 text-[11px] text-fg-muted"
              >
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                <span>{session ? '正在续接会话…' : '正在启动会话…'}</span>
              </div>
            )}
            {sending && (
              <PanelTurnStage stage={viewedStage} startedAt={turnStartedAtRef.current[selectedId ?? ''] ?? 0} />
            )}
            {cancelNotice && (
              <div
                data-testid="session-cancel-notice"
                className="rounded-lg border border-border bg-surface px-3 py-2 text-[11px] text-fg-subtle flex items-start gap-1.5"
              >
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="break-words">{cancelNotice}</span>
              </div>
            )}
            {error && (
              <div className="rounded-lg border border-danger-fg/40 bg-danger-surface px-3 py-2 text-[11px] text-danger-fg flex items-start gap-1.5">
                <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="break-words">{error}</span>
                {!direct && sendState === 'uncertain' && (
                  <button type="button" onClick={() => void handleSend(true)} className="ml-auto shrink-0 underline cursor-pointer">
                    核对结果
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="px-4 pb-3.5 pt-1.5 shrink-0">
          <ConversationComposer
            draft={direct ? directState.draft : draft}
            onDraftChange={direct ? (value) => directController.setDraft(value) : (value) => {
              setDraft(value)
              if (sendState === 'uncertain' || sendState === 'completed') {
                setSendState('draft')
                setError(null)
              }
            }}
            onSend={() => void handleSend()}
            canSend={(direct ? directState.draft : draft).trim().length > 0 && !sending && !starting && (!direct || directState.status === 'ready') && (direct ? directState.sendState : sendState) !== 'uncertain'}
            sending={sending || starting}
            isRunning={false}
            showAssetButton={false}
            agentSwitcher={
              <SessionRuntimePicker
                locked={Boolean(session)}
                runtimeId={session ? session.runtimeId : (AGENT_SESSION_RUNTIME_OPTIONS.find(option => option.id === direct?.runtimeId)?.id ?? runtimeId)}
                model={session ? session.modelOverride ?? '' : (direct ? '' : model)}
                onRuntimeChange={handleRuntimeChange}
                onModelChange={setModel}
              />
            }
            placeholder={direct ? `私聊 ${direct.displayName}（Enter 发送，消息只进此私聊）` : '给 Agent 发消息（Enter 发送，Shift+Enter 换行）'}
          />
        </div>
      </section>
    </div>
  )
}
