import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  CircleAlert,
  Loader2,
  Send,
  ShieldAlert,
  Terminal
} from 'lucide-react'
import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventRecord,
  AgentSessionStage,
  RuntimeProviderId
} from '@shared/contracts'
import { getAgentModelChoices } from '@shared/agent-model-catalog'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { stageText } from '@renderer/store/live-turn'

/** 与 utility 侧 AGENT_SESSION_RUNTIMES 对应的 UI 目录 */
const AGENT_SESSION_RUNTIME_OPTIONS: Array<{
  id: RuntimeProviderId
  label: string
  hint: string
}> = [
  { id: 'cli_dsh', label: 'DSH', hint: 'DSH 账号模型；留空会走需要 API Key 的默认路由' },
  {
    id: 'cli_codex',
    label: 'Codex',
    hint: 'Codex 常驻线程；不出思考文字，回合里显示阶段进度'
  },
  {
    id: 'cli_zcode',
    label: 'ZCode',
    hint: 'ZCode headless 不接受模型参数；模型请在 ZCode 内切换，会话经 --resume 续接'
  },
  {
    id: 'cli_mcode',
    label: 'mcode',
    hint: 'MiniMax Code 常驻进程（mcode acp）；模型留空走账号默认'
  }
]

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
  | { key: string; kind: 'notice'; text: string; tone: 'error' | 'info' }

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
      className="flex items-center gap-1.5 text-[11px] text-slate-500"
    >
      <Loader2 className="w-3 h-3 animate-spin" />
      <span>{stage ? stageText(stage, null) : 'Agent 正在处理…'}</span>
      <span className="font-mono text-[10px] text-slate-600">{elapsedSeconds}s</span>
    </div>
  )
}

export function AgentSessionPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const [runtimeId, setRuntimeId] = useState<RuntimeProviderId>('cli_dsh')
  const modelChoices = useMemo(() => getAgentModelChoices(runtimeId), [runtimeId])
  const [model, setModel] = useState(modelChoices[0]?.id ?? '')
  const [session, setSession] = useState<AgentSession | null>(null)
  const [items, setItems] = useState<TimelineItem[]>([])
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 发送在途时驱动报告的阶段；回合结束清空 */
  const [turnStage, setTurnStage] = useState<AgentSessionStage | null>(null)
  const turnStartedAtRef = useRef(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sessionRef = useRef<AgentSession | null>(null)
  sessionRef.current = session

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  const loadSession = useCallback(
    async (target: AgentSession) => {
      setSession(target)
      const events = await window.ade.agentSession.events(target.id)
      let next: TimelineItem[] = []
      for (const event of events) next = applyEvent(next, event)
      setItems(next)
      requestAnimationFrame(scrollToBottom)
    },
    [scrollToBottom]
  )

  // 首次进入：恢复项目里 active 的会话，没有就停在空状态由用户手动开始
  useEffect(() => {
    let cancelled = false
    setSession(null)
    setItems([])
    setError(null)
    if (!selectedProjectId) return
    void (async () => {
      try {
        const sessions = await window.ade.agentSession.list(selectedProjectId)
        // 项目 Bot 的对话回合也记在这张表里（surface = bot），面板只恢复自己的会话
        const active = sessions.find(
          (candidate) => candidate.status === 'active' && candidate.surface === 'panel'
        )
        if (!cancelled && active) await loadSession(active)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [selectedProjectId, loadSession])

  // 订阅流式事件
  useEffect(() => {
    return window.ade.agentSession.onEvent((record: AgentSessionEventRecord) => {
      if (record.sessionId !== sessionRef.current?.id) return
      setItems((prev) => applyEvent(prev, record.event))
      requestAnimationFrame(scrollToBottom)
    })
  }, [scrollToBottom])

  // 订阅阶段变化（已提交 / 思考中 / 输出中）；只认当前面板会话的
  useEffect(() => {
    return window.ade.agentSession.onStatus((record) => {
      if (record.sessionId !== sessionRef.current?.id || record.surface !== 'panel') return
      setTurnStage(record.stage)
    })
  }, [])

  const handleOpen = async (): Promise<void> => {
    if (!selectedProjectId || loading) return
    setLoading(true)
    setError(null)
    try {
      const opened = await window.ade.agentSession.open({
        projectId: selectedProjectId,
        agentRole: 'coordinator',
        runtimeId,
        surface: 'panel',
        // zcode headless 不接受模型参数；传空由 CLI 自己的会话配置决定
        modelOverride: runtimeId === 'cli_zcode' ? null : model || null
      })
      await loadSession(opened)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || !session || sending) return
    setDraft('')
    setSending(true)
    setError(null)
    setTurnStage(null)
    turnStartedAtRef.current = Date.now()
    try {
      await window.ade.agentSession.send(session.id, text)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
      setTurnStage(null)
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
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClose = async (): Promise<void> => {
    if (!session) return
    const target = session
    setSession(null)
    setItems([])
    try {
      await window.ade.agentSession.close(target.id)
    } catch {
      // 关闭失败不影响界面回到空状态
    }
  }

  if (!selectedProjectId) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-slate-500">
        请先在左侧选择一个项目
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 flex flex-col bg-slate-950 text-slate-200">
      <header className="px-4 py-2 border-b border-slate-800/70 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Bot className="w-4 h-4 text-indigo-400 shrink-0" />
          <span className="text-sm font-semibold text-slate-100">Agent 会话</span>
          <span className="text-[11px] text-slate-500">常驻会话 · DSH/Codex/mcode/zcode</span>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={runtimeId}
            onChange={(event) => setRuntimeId(event.target.value as RuntimeProviderId)}
            disabled={Boolean(session) || loading}
            className="rounded-lg bg-slate-900 border border-slate-800 px-2 py-1 text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
            title="会话引擎：DSH、Codex、mcode 是常驻进程；zcode 每条消息一个进程，用会话 id 续接"
          >
            {AGENT_SESSION_RUNTIME_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <select
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={Boolean(session) || loading || runtimeId === 'cli_zcode'}
            className="rounded-lg bg-slate-900 border border-slate-800 px-2 py-1 text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
            title={
              AGENT_SESSION_RUNTIME_OPTIONS.find((option) => option.id === runtimeId)?.hint ?? ''
            }
          >
            {modelChoices.length === 0 && (
              <option value="">{runtimeId === 'cli_zcode' ? 'ZCode 内选模型' : '默认模型'}</option>
            )}
            {modelChoices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label}
              </option>
            ))}
          </select>
          {session && (
            <button
              type="button"
              onClick={() => void handleClose()}
              className="px-2 py-1 rounded-lg border border-slate-800 text-[11px] text-slate-400 hover:text-rose-300 hover:border-rose-500/40 cursor-pointer"
            >
              结束会话
            </button>
          )}
        </div>
      </header>

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-4 py-4">
        <div className="max-w-[760px] mx-auto space-y-3">
          {!session && (
            <div className="mt-10 rounded-xl border border-slate-800 bg-slate-900/40 p-5 space-y-3">
              <div className="text-sm font-medium text-slate-200">开始一个常驻 Agent 会话</div>
              <p className="text-xs text-slate-400 leading-relaxed">
                顶部可选择会话引擎：DSH、Codex、mcode 都是常驻进程（同一条会话里连续对话，不重复启动），
                DSH 和 mcode 流式给出文本、思考与工具事件，Codex 只给出阶段进度；DSH 另有权限审批卡。
                ZCode 每条消息一个进程，用会话 id 续接上下文，无流式与权限卡。
                结束应用后再次打开会尝试恢复同一个会话。
              </p>
              <button
                type="button"
                disabled={loading}
                onClick={() => void handleOpen()}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
              >
                {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
                开始会话
              </button>
            </div>
          )}

          {items.map((item) => {
            if (item.kind === 'user') {
              return (
                <div key={item.key} className="flex justify-end">
                  <div className="max-w-[85%] rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap text-slate-100">
                    {item.text}
                  </div>
                </div>
              )
            }
            if (item.kind === 'text') {
              return (
                <div
                  key={item.key}
                  className="rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap"
                >
                  {item.text}
                </div>
              )
            }
            if (item.kind === 'thought') {
              return (
                <details
                  key={item.key}
                  className="rounded-lg border border-slate-800/80 bg-slate-900/30 px-3 py-1.5 text-[11px] text-slate-400"
                >
                  <summary className="cursor-pointer flex items-center gap-1.5 select-none">
                    <Brain className="w-3 h-3" />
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
                  className="rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2 text-xs flex items-start gap-2"
                >
                  <Terminal className="w-3.5 h-3.5 text-sky-400 mt-0.5 shrink-0" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-slate-200 truncate">{item.title}</span>
                      {item.status && (
                        <span className="text-[10px] font-mono text-slate-500">{item.status}</span>
                      )}
                    </div>
                    {item.detail && (
                      <div className="mt-1 text-[10px] text-slate-500 break-all">{item.detail}</div>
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
                      ? 'border-slate-800 bg-slate-900/30 text-slate-500'
                      : 'border-amber-500/40 bg-amber-500/10 text-amber-100'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    权限请求：{item.request.title}
                  </div>
                  {answered ? (
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <Check className="w-3 h-3" />
                      已选择 {item.answeredWith}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {item.request.options.map((option) => (
                        <button
                          key={option.optionId}
                          type="button"
                          onClick={() => void handleAnswer(item.request, option.optionId)}
                          className="px-2 py-1 rounded-md border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-[11px] text-amber-100 cursor-pointer"
                        >
                          {option.name}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => void handleAnswer(item.request, null)}
                        className="px-2 py-1 rounded-md border border-slate-600 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </div>
              )
            }
            return (
              <div
                key={item.key}
                className={`rounded-lg border px-3 py-2 text-[11px] flex items-start gap-1.5 ${
                  item.tone === 'error'
                    ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                    : 'border-slate-800 bg-slate-900/40 text-slate-400'
                }`}
              >
                <CircleAlert className="w-3 h-3 mt-0.5 shrink-0" />
                <span className="break-words">{item.text}</span>
              </div>
            )
          })}

          {sending && session && (
            <PanelTurnStage stage={turnStage} startedAt={turnStartedAtRef.current} />
          )}
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200 flex items-start gap-1.5">
              <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{error}</span>
            </div>
          )}
        </div>
      </div>

      {session && (
        <div className="border-t border-slate-800/80 bg-slate-950/95 px-4 py-3 shrink-0">
          <div className="max-w-[760px] mx-auto flex items-end gap-2">
            <textarea
              rows={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void handleSend()
                }
              }}
              placeholder="给 Agent 发消息（Enter 发送，Shift+Enter 换行）"
              className="flex-1 resize-none rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500/70 focus:outline-none max-h-[132px]"
            />
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!draft.trim() || sending}
              className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed shrink-0"
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              发送
            </button>
          </div>
          <div className="max-w-[760px] mx-auto mt-1 flex items-center gap-1 text-[10px] text-slate-600">
            <ChevronRight className="w-3 h-3" />
            会话 {session.id} · {session.status}
            {session.nativeSessionId ? ` · ${session.nativeSessionId}` : ''}
          </div>
        </div>
      )}
    </div>
  )
}
