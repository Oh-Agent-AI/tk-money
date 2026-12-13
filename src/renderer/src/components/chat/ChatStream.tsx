import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { CircleAlert, Loader2, Pause, Send } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { buildExamplePrompts } from './chat-helpers'
import { coordinatorHasAgent } from './agent-switcher-helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { ChatMessageItem } from './ChatMessage'
import { LiveTurnBlock } from './LiveTurnBlock'
import { AgentSwitcher } from './AgentSwitcher'

const NEAR_BOTTOM_THRESHOLD_PX = 80
const COMPOSER_MAX_HEIGHT_PX = 132

export function ChatStream() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const tasks = useAdeStore((s) => s.tasks)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)

  const messages = useBotStore((s) => s.messages)
  const status = useBotStore((s) => s.status)
  const profile = useBotStore((s) => s.profile)
  const loading = useBotStore((s) => s.loading)
  const sending = useBotStore((s) => s.sending)
  const acting = useBotStore((s) => s.acting)
  const error = useBotStore((s) => s.error)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)
  const liveTurn = useBotStore((s) => s.liveTurn)

  const [draft, setDraft] = useState('')
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : ''
  // 实时块每次更新（阶段变化、思考增长、工具行增减）都是新对象，跟着触发跟随滚动
  useEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
  }, [lastMessageId, loading, liveTurn])

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_THRESHOLD_PX
  }

  const resetComposerHeight = (): void => {
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
  }

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending || !selectedProjectId) return
    await useBotStore.getState().send(selectedProjectId, text)
    if (!useBotStore.getState().error) {
      setDraft('')
      resetComposerHeight()
    }
  }

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing) return
    e.preventDefault()
    void handleSend()
  }

  const handleDraftChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    setDraft(e.target.value)
    const el = e.target
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }

  const activeTask = status?.activeTaskId
    ? tasks.find((task) => task.id === status.activeTaskId) ?? null
    : null
  const examples = buildExamplePrompts({
    accountName: accounts[0]?.name ?? null,
    skuName: skus.find((sku) => sku.tier === 'S')?.name ?? null
  })
  const canSend = Boolean(draft.trim()) && !sending && Boolean(selectedProjectId)
  // 每条消息都交给绑定的 Agent 理解：没绑 Agent 时发送只会得到一条系统提示，不算等待回复
  const hasAgent = coordinatorHasAgent(runtimeBindings)
  const waitingForModelReply = sending && hasAgent
  // 没选中项目时谈不上「有没有接入 Agent」：空状态保持原样，不出接入提示
  const emptyStateHasAgent = !selectedProjectId || hasAgent

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-950 text-slate-200">
      {status?.state === 'planning' && (
        <div className="px-4 py-1.5 border-b border-slate-800/60 bg-sky-950/20 text-[11px] text-sky-300 flex items-center gap-1.5 shrink-0">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span className="truncate">Bot 正在制定计划，交给外部模型时可能需要几分钟…</span>
        </div>
      )}
      {status?.state === 'running' && (
        <div className="px-4 py-1.5 border-b border-slate-800/60 bg-sky-950/20 text-[11px] text-sky-300 flex items-center gap-1.5 shrink-0">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span className="truncate">
            Bot 正在执行…{activeTask ? `（${activeTask.title}）` : ''}
          </span>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto px-4 py-4"
      >
        {loading && messages.length === 0 ? (
          <div className="h-full flex items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            对话加载中…
          </div>
        ) : messages.length === 0 ? (
          <ChatEmptyState
            profile={profile}
            hasAgent={emptyStateHasAgent}
            examples={examples}
            onPick={(text) => {
              setDraft(text)
              textareaRef.current?.focus()
            }}
          />
        ) : (
          <div className="max-w-[760px] mx-auto space-y-3">
            {messages.map((message) => (
              <ChatMessageItem
                key={message.id}
                message={message}
                projectId={selectedProjectId ?? ''}
                tasks={tasks}
                acted={message.actedAt !== null || actedMessageIds.includes(message.id)}
                acting={acting}
                pendingToken={status?.pendingPlanPreviewToken ?? null}
              />
            ))}
            {/* 有会话驱动的实时回合就展示阶段 / 思考 / 工具行；还没有事件时保留原来的等待行 */}
            {liveTurn ? (
              <LiveTurnBlock turn={liveTurn} />
            ) : (
              waitingForModelReply && (
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500 pl-1 pt-0.5">
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  Bot 正在回复…
                </div>
              )
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="px-4 pb-1.5 text-[11px] text-rose-300 flex items-center gap-1.5 shrink-0">
          <CircleAlert className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{error}</span>
        </div>
      )}

      <div className="border-t border-slate-800/80 bg-slate-950/95 px-4 py-3 shrink-0">
        <div className="max-w-[760px] mx-auto flex items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleComposerKeyDown}
            disabled={!selectedProjectId}
            placeholder={
              selectedProjectId
                ? '向项目 Bot 下达目标或提问（Enter 发送，Shift+Enter 换行）'
                : '请先选择项目'
            }
            className="flex-1 resize-none rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500/70 focus:outline-none leading-relaxed max-h-[132px]"
          />
          {status?.state === 'running' && (
            <button
              type="button"
              onClick={() => selectedProjectId && void useBotStore.getState().pause(selectedProjectId)}
              title="暂停 Bot 执行"
              className="px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-200 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
            >
              <Pause className="w-4 h-4" />
              暂停
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={!canSend}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed shrink-0"
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            发送
          </button>
        </div>

        {/* 输入框底部工具栏：Agent + 模型选择（对齐 Orca 的位置，面板向上展开） */}
        <div className="max-w-[760px] mx-auto mt-1.5 flex items-center justify-between gap-2">
          <AgentSwitcher placement="composer" />
          <span className="text-[10px] text-slate-600 hidden sm:inline">
            Enter 发送 · Shift+Enter 换行
          </span>
        </div>
      </div>
    </div>
  )
}
