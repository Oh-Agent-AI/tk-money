import { useEffect, useRef, useState } from 'react'
import { CircleAlert, Loader2 } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { DEFAULT_BOT_NAME } from '@shared/bot-profile'
import {
  MANAGER_MODE_DETAIL,
  MANAGER_MODE_LABEL,
  deriveManagerMode
} from '@renderer/lib/manager-settings-helpers'
import { buildExamplePrompts } from './chat-helpers'
import { coordinatorHasAgent } from './agent-switcher-helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { ChatMessageItem } from './ChatMessage'
import { LiveTurnBlock } from './LiveTurnBlock'
import { ConversationComposer } from './ConversationComposer'
import { BotPauseButton } from '../bot/BotPauseButton'
import { BotResumeActionButton } from '../bot/BotResumeActionButton'

const NEAR_BOTTOM_THRESHOLD_PX = 80

export function ChatStream() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const selectedProjectName = useAdeStore(
    (s) => s.projects.find((project) => project.id === s.selectedProjectId)?.name ?? null
  )
  const tasks = useAdeStore((s) => s.tasks)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)

  const messages = useBotStore((s) => s.messages)
  const status = useBotStore((s) => s.status)
  const profile = useBotStore((s) => s.profile)
  const loading = useBotStore((s) => s.loading)
  const sending = useBotStore((s) => s.sending)
  const sendState = useBotStore((s) => s.sendState)
  const acting = useBotStore((s) => s.acting)
  const error = useBotStore((s) => s.error)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)
  const liveTurn = useBotStore((s) => s.liveTurn)
  const managerView = useManagerSettingsStore((s) =>
    s.view && s.view.projectId === s.projectId ? s.view : null
  )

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

  const handleSend = async (reconcile = false): Promise<void> => {
    const text = draft.trim()
    if (!text || sending || !selectedProjectId) return
    const visibleDraft = draft
    const outcome = await useBotStore.getState().send(selectedProjectId, text, reconcile)
    if (outcome.state === 'completed') {
      if (!reconcile || visibleDraft.trim() === outcome.submittedText) {
        setDraft('')
        resetComposerHeight()
      }
    }
  }

  const activeTask = status?.activeTaskId
    ? tasks.find((task) => task.id === status.activeTaskId) ?? null
    : null
  const examples = buildExamplePrompts({
    accountName: accounts[0]?.name ?? null,
    skuName: skus.find((sku) => sku.tier === 'S')?.name ?? null
  })
  const canSend = Boolean(draft.trim()) && !sending && Boolean(selectedProjectId) && sendState !== 'uncertain'
  // 每条消息都交给绑定的 Agent 理解：没绑 Agent 时发送只会得到一条系统提示，不算等待回复
  const hasAgent = coordinatorHasAgent(runtimeBindings)
  const waitingForModelReply = sending && hasAgent
  // 没选中项目时谈不上「有没有接入 Agent」：空状态保持原样，不出接入提示
  const emptyStateHasAgent = !selectedProjectId || hasAgent
  const botName = profile?.name?.trim() || DEFAULT_BOT_NAME
  const paused = status?.state === 'paused'
  const mode = deriveManagerMode(managerView?.settings, paused)

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {status?.state === 'planning' && (
        <div className="px-4 py-1.5 border-b border-border bg-info-surface text-[11px] text-info-fg flex items-center gap-1.5 shrink-0">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span className="truncate">管家正在制定计划，交给外部模型时可能需要几分钟…</span>
        </div>
      )}
      {status?.state === 'running' && (
        <div className="px-4 py-1.5 border-b border-border bg-info-surface text-[11px] text-info-fg flex items-center gap-1.5 shrink-0">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span className="truncate">
            管家正在执行…{activeTask ? `（${activeTask.title}）` : ''}
          </span>
        </div>
      )}

      {/* 对话页的模式与暂停状态：只读 store 快照，暂停/恢复复用现有控件与 resume 动作 */}
      <div
        data-testid="chat-manager-status"
        className="px-4 py-1.5 border-b border-border bg-panel/60 text-[11px] flex flex-wrap items-center gap-x-3 gap-y-1 shrink-0"
      >
        <span className="text-fg-muted shrink-0">
          当前项目：<span className="text-foreground font-medium">{selectedProjectName ?? '—'}</span>
        </span>
        <span className="text-fg-muted shrink-0">
          管理模式：
          <span data-testid="chat-manager-mode" className="text-foreground font-medium">
            {MANAGER_MODE_LABEL[mode]}
          </span>
        </span>
        <span className="text-fg-muted shrink-0">
          暂停状态：<span className="text-foreground">{paused ? '已暂停' : '未暂停'}</span>
        </span>
        <span className="text-fg-subtle min-w-0 flex-1 truncate" title={MANAGER_MODE_DETAIL[mode]}>
          {MANAGER_MODE_DETAIL[mode]}
        </span>
        {selectedProjectId && managerView?.settings.enabled && !paused && (
          <BotPauseButton
            label="暂停自动动作"
            title="暂停自动动作（与对话输入舱的暂停控件相同）"
            onPause={() => void useBotStore.getState().pause(selectedProjectId)}
          />
        )}
        {selectedProjectId && paused && <BotResumeActionButton projectId={selectedProjectId} />}
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto px-4 py-4"
      >
        {loading && messages.length === 0 ? (
          <div className="h-full flex items-center justify-center gap-2 text-sm text-fg-muted">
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
          <div className="max-w-[780px] mx-auto w-full space-y-5 py-1">
            {messages.map((message) => (
              <ChatMessageItem
                key={message.id}
                message={message}
                projectId={selectedProjectId ?? ''}
                tasks={tasks}
                acted={message.actedAt !== null || actedMessageIds.includes(message.id)}
                acting={acting}
                pendingToken={status?.pendingPlanPreviewToken ?? null}
                botName={botName}
              />
            ))}
            {/* 有会话驱动的实时回合就展示阶段 / 思考 / 工具行；还没有事件时保留原来的等待行 */}
            {liveTurn ? (
              <LiveTurnBlock turn={liveTurn} />
            ) : (
              waitingForModelReply && (
                <div className="flex items-center gap-1.5 text-[11px] text-fg-muted pt-0.5">
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  {botName} 正在回复…
                </div>
              )
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="max-w-[780px] mx-auto w-full px-4 pb-1.5 text-[11px] text-danger-fg flex items-center gap-1.5 shrink-0">
          <CircleAlert className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{error}</span>
          {sendState === 'uncertain' && (
            <button
              type="button"
              onClick={() => void handleSend(true)}
              className="shrink-0 underline cursor-pointer"
            >
              核对结果
            </button>
          )}
        </div>
      )}

      <div className="px-4 pb-3.5 pt-1.5 shrink-0">
        <ConversationComposer
          draft={draft}
          onDraftChange={(value) => {
            setDraft(value)
            useBotStore.getState().noteDraftEdit()
          }}
          onSend={() => void handleSend()}
          onPause={
            selectedProjectId
              ? () => void useBotStore.getState().pause(selectedProjectId)
              : undefined
          }
          disabled={!selectedProjectId}
          canSend={canSend}
          sending={sending}
          isRunning={status?.state === 'running'}
          placeholder={
            selectedProjectId
              ? `向 ${botName} 下达目标或提问（Enter 发送，Shift+Enter 换行）`
              : '请先在左侧选择或创建项目'
          }
          textareaRef={textareaRef}
        />
      </div>
    </div>
  )
}
