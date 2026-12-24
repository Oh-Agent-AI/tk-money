import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { ConversationRef } from '@shared/chat/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { shouldRenderLiveTurn } from '@renderer/store/live-turn'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { useProjectMemberDirectory } from '@renderer/store/useMemberDirectoryStore'
import { DEFAULT_BOT_NAME, displayManagerName } from '@shared/bot-profile'
import { deriveManagerMode } from '@renderer/lib/manager-settings-helpers'
import { buildExamplePrompts } from './chat-helpers'
import { coordinatorHasAgent } from './agent-switcher-helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { LiveTurnBlock } from './LiveTurnBlock'
import { ConversationComposer } from './ConversationComposer'
import { ConversationStatusStrip } from './ConversationStatusStrip'
import { Transcript } from './Transcript'
import { ConversationErrorBoundary } from './ConversationErrorBoundary'
import { QuotedMessagePreviewBar } from './QuotedMessagePreviewBar'
import { QueuedInputPanel } from './QueuedInputPanel'
import { directConversationId, useConversationQuoteStore } from '@renderer/store/conversation-quote'
import { useConversationTranscript } from './useConversationTranscript'
import { BotPauseButton } from '../bot/BotPauseButton'
import { BotResumeActionButton } from '../bot/BotResumeActionButton'

export function ChatStream() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const tasks = useAdeStore((s) => s.tasks)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)

  const botMessages = useBotStore((s) => s.messages)
  const status = useBotStore((s) => s.status)
  const profile = useBotStore((s) => s.profile)
  const sending = useBotStore((s) => s.sending)
  const sendState = useBotStore((s) => s.sendState)
  const acting = useBotStore((s) => s.acting)
  const error = useBotStore((s) => s.error)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)
  const liveTurn = useBotStore((s) => s.liveTurn)
  const hiddenLiveTurnPromptAt = useBotStore((s) => s.hiddenLiveTurnPromptAt)
  const planStateNonce = useBotStore((s) => s.planStateNonce)
  const queuedInputs = useBotStore((s) => s.queuedInputs)
  const managerView = useManagerSettingsStore((s) =>
    s.view && s.view.projectId === s.projectId ? s.view : null
  )

  const { members: directoryMembers, loading: directoryLoading } = useProjectMemberDirectory(selectedProjectId)
  const managerMemberId = directoryMembers.find((m) => m.kind === 'manager')?.memberId ?? null
  const [draft, setDraft] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const draftRef = useRef('')
  draftRef.current = draft

  const conversation: ConversationRef | null = selectedProjectId && managerMemberId
    ? {
        kind: 'member_direct',
        projectId: selectedProjectId,
        conversationId: directConversationId(selectedProjectId, managerMemberId),
        memberId: managerMemberId
      }
    : null

  const transcript = useConversationTranscript(conversation, { limit: 100 })
  const stagedQuoteKey = conversation?.conversationId ?? null
  const stagedQuote = useConversationQuoteStore((s) =>
    stagedQuoteKey ? (s.byConversationId[stagedQuoteKey] ?? null) : null
  )

  const reloadRef = useRef(transcript.reload)
  reloadRef.current = transcript.reload
  useEffect(() => {
    if (!selectedProjectId || !managerMemberId) return
    void reloadRef.current()
  }, [botMessages, acting, planStateNonce, selectedProjectId, managerMemberId])

  const handleSend = async (reconcile = false): Promise<void> => {
    const text = draft.trim()
    if ((!text && !reconcile) || !selectedProjectId) return
    const visibleDraft = draft
    const quoteRef = stagedQuote?.pointer ?? null
    const outcome = await useBotStore.getState().send(selectedProjectId, text, reconcile, quoteRef)
    // completed 与 queued 都表示这条输入已被宿主接收（queued 是排进队列，等前面的回合结束按 FIFO 派发）
    if (outcome.state === 'completed' || outcome.state === 'queued') {
      if (stagedQuote) {
        const currentQuote =
          useConversationQuoteStore.getState().byConversationId[stagedQuote.conversationId] ?? null
        if (currentQuote?.pointer.messageId === stagedQuote.pointer.messageId) {
          useConversationQuoteStore
            .getState()
            .clear(stagedQuote.conversationId, stagedQuote.pointer.messageId)
        }
      }
      if (
        (!reconcile || visibleDraft.trim() === outcome.submittedText) &&
        draftRef.current === visibleDraft
      ) {
        setDraft('')
        draftRef.current = ''
        if (textareaRef.current) textareaRef.current.style.height = 'auto'
      }
    }
    await reloadRef.current()
  }

  const activeTask = status?.activeTaskId
    ? tasks.find((task) => task.id === status.activeTaskId) ?? null
    : null
  const examples = buildExamplePrompts({
    accountName: accounts[0]?.name ?? null,
    skuName: skus.find((sku) => sku.tier === 'S')?.name ?? null
  })
  // 在途回合时仍允许发送：宿主会把它排进输入队列，不等当前回合结束
  const canSend = Boolean(draft.trim()) && Boolean(selectedProjectId) && sendState !== 'uncertain'
  const hasAgent = coordinatorHasAgent(runtimeBindings)
  const waitingForModelReply = sending && hasAgent
  const emptyStateHasAgent = !selectedProjectId || hasAgent
  const directoryManagerName = directoryMembers.find((m) => m.kind === 'manager')?.displayName?.trim() || null
  const rawBotName = directoryManagerName || profile?.name?.trim() || DEFAULT_BOT_NAME
  const botName = displayManagerName(rawBotName)
  const paused = status?.state === 'paused'
  const mode = deriveManagerMode(managerView?.settings, paused)
  // 命中「这条 prompt 的回复已落库」时不渲染实时块：落库正文是权威，避免两份正文同时可见
  const liveTurnSlot = shouldRenderLiveTurn(liveTurn, hiddenLiveTurnPromptAt) ? (
    <LiveTurnBlock
      key={liveTurn.streamKey ?? `streaming:${liveTurn.sessionId}:${liveTurn.startedAt}`}
      turn={liveTurn}
      authorName={botName}
    />
  ) : waitingForModelReply ? (
    <div className="flex items-center gap-1.5 text-[11px] text-fg-muted pt-0.5">
      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
      {botName} 正在回复…
    </div>
  ) : null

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

      <div
        data-testid="chat-manager-status"
        className="px-4 py-1.5 border-b border-border bg-panel/60 text-[11px] flex items-center gap-2 shrink-0"
      >
        <span className="text-foreground font-medium truncate">{botName}</span>
        <span data-testid="chat-manager-mode" className="px-1.5 py-0.5 rounded bg-surface text-fg-subtle">
          {paused ? '已暂停' : status?.state === 'running' ? '执行中' : mode === 'enabled' ? '自动推进：已开启' : '自动推进：未开启'}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              useUiShellStore.getState().setMainView('project-team')
              useUiShellStore.getState().openRightPanel('bot')
            }}
            className="px-2 py-0.5 rounded-md border border-border bg-surface text-fg-subtle hover:text-foreground cursor-pointer"
          >
            资料与引擎
          </button>
          {selectedProjectId && managerView?.settings.enabled && !paused && (
            <BotPauseButton
              label="暂停"
              title="暂停自动动作"
              onPause={() => void useBotStore.getState().pause(selectedProjectId)}
            />
          )}
          {selectedProjectId && paused && <BotResumeActionButton projectId={selectedProjectId} />}
        </span>
      </div>

      <ConversationErrorBoundary>
        <Transcript
          projectId={selectedProjectId ?? ''}
          messages={transcript.page.items}
          linkedBotMessages={transcript.page.linkedBotMessages}
          linkedHandoffs={transcript.page.linkedHandoffs}
          pendingToken={transcript.page.pendingPlanPreviewToken ?? status?.pendingPlanPreviewToken ?? null}
          tasks={tasks}
          acting={acting}
          actedMessageIds={actedMessageIds}
          loading={transcript.loading || (Boolean(selectedProjectId) && !managerMemberId && directoryLoading)}
          loadingMore={transcript.loadingMore}
          hasMore={transcript.page.hasMore}
          onLoadMore={() => void transcript.loadMore()}
          liveTurnSlot={liveTurnSlot}
          onOpenTask={(taskId) => useAdeStore.getState().selectTask(taskId)}
          emptyState={
            selectedProjectId ? (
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
              <p className="text-center text-xs text-fg-muted">请先在左侧选择或创建项目</p>
            )
          }
        />
      </ConversationErrorBoundary>

      {(error || transcript.error) && (
        <div className="shrink-0 px-4 pb-1.5">
          <ConversationStatusStrip
            tone="error"
            text={error || transcript.error || ''}
            testId="chat-stream-error"
            actions={
              sendState === 'uncertain' ? (
                <button
                  type="button"
                  onClick={() => void handleSend(true)}
                  className="shrink-0 cursor-pointer underline"
                >
                  核对结果
                </button>
              ) : undefined
            }
          />
        </div>
      )}

      <div className="px-4 pb-3.5 pt-1.5 shrink-0">
        <div className="chat-content-track mx-auto w-full">
        <QueuedInputPanel
          view={queuedInputs}
          onCancel={(queueItemId) => {
            if (selectedProjectId) {
              void useBotStore.getState().cancelQueuedInput(selectedProjectId, queueItemId)
            }
          }}
        />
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
          allowSendWhileSending
          isRunning={status?.state === 'running'}
          placeholder={
            selectedProjectId
              ? `向 ${botName} 下达目标或提问（Enter 发送，Shift+Enter 换行）`
              : '请先在左侧选择或创建项目'
          }
          textareaRef={textareaRef}
          contextSlot={
            stagedQuote ? (
              <QuotedMessagePreviewBar
                preview={stagedQuote.preview}
                onClear={() => useConversationQuoteStore.getState().clear(stagedQuote.conversationId)}
              />
            ) : undefined
          }
        />
        </div>
      </div>
    </div>
  )
}
