import {
  useEffect,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { ArrowUp, Loader2, Plus } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { AgentSwitcher } from './AgentSwitcher'
import { BotPauseButton } from '../bot/BotPauseButton'

const COMPOSER_MAX_HEIGHT_PX = 132

export function resolveComposerEnterAction(
  event: { key: string; shiftKey: boolean; isComposing?: boolean; defaultPrevented?: boolean },
  canSend: boolean,
  sending: boolean,
  allowWhileSending = false
): { preventDefault: boolean; send: boolean } {
  if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.isComposing) {
    return { preventDefault: false, send: false }
  }
  return { preventDefault: true, send: canSend && (allowWhileSending || !sending) }
}

export interface ConversationComposerProps {
  draft: string
  onDraftChange: (value: string) => void
  onSend: () => void
  onPause?: () => void
  disabled?: boolean
  canSend: boolean
  sending: boolean
  /** 在途时仍允许发送（交给宿主输入队列排队）；默认 false 保持既有阻塞语义 */
  allowSendWhileSending?: boolean
  isRunning: boolean
  placeholder?: string
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  showAssetButton?: boolean
  agentSwitcher?: ReactNode
  contextSlot?: ReactNode
  toolbarSlot?: ReactNode
  footerSlot?: ReactNode
  onKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void
  maxLength?: number
  sendTestId?: string
  variant?: 'default' | 'compact'
  privateAudience?: boolean
  hideOverLimitMessage?: boolean
}

export function ConversationComposer({
  draft,
  onDraftChange,
  onSend,
  onPause,
  disabled = false,
  canSend,
  sending,
  allowSendWhileSending = false,
  isRunning,
  placeholder = '向项目管家下达目标或提问（Enter 发送，Shift+Enter 换行）',
  textareaRef,
  showAssetButton = true,
  agentSwitcher,
  contextSlot,
  toolbarSlot,
  footerSlot,
  onKeyDown,
  maxLength,
  sendTestId,
  variant = 'default',
  privateAudience = false,
  hideOverLimitMessage = false
}: ConversationComposerProps) {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const setAssetLibraryProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)
  const compact = variant === 'compact'
  const overLimit = maxLength !== undefined && draft.length > maxLength
  const effectiveCanSend = canSend && !overLimit

  useEffect(() => {
    const el = textareaRef?.current
    if (!el) return
    el.style.height = 'auto'
    if (draft) {
      el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
    }
  }, [draft, textareaRef])

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    onDraftChange(e.target.value)
    const el = e.target
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    onKeyDown?.(e)
    const action = resolveComposerEnterAction(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: e.nativeEvent.isComposing || e.keyCode === 229,
        defaultPrevented: e.defaultPrevented
      },
      effectiveCanSend,
      sending,
      allowSendWhileSending
    )
    if (action.preventDefault) e.preventDefault()
    if (action.send) onSend()
  }

  const handleOpenAssetLibrary = () => {
    setAssetLibraryProjectFilter(selectedProjectId ?? 'all')
    setMainView('asset-library')
  }

  return (
    <div className={compact ? 'space-y-1' : 'space-y-1.5'}>
      {contextSlot && (
        <div data-testid="composer-context-slot" className={compact ? 'w-full' : 'chat-content-track mx-auto w-full'}>
          {contextSlot}
        </div>
      )}
      <div
        className={`composer-shadow mx-auto w-full rounded-2xl border border-chat-composer-border bg-chat-composer-surface ${privateAudience ? 'border-info-fg/45' : ''} focus-within:border-chat-composer-border focus-within:ring-2 focus-within:ring-chat-focus-ring ${
          compact ? 'max-w-none px-2.5 pt-2 pb-1.5' : 'chat-content-track px-3.5 pt-2.5 pb-2'
        }`}
      >
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          placeholder={placeholder}
          aria-label="聊天消息输入"
          className={`chat-body w-full resize-none border-0 bg-transparent text-chat-foreground-strong outline-none placeholder:text-chat-muted focus-visible:outline-none max-h-[132px] ${
            compact ? 'text-xs' : ''
          }`}
        />

        <div className="flex items-center justify-between gap-2 pt-1.5 flex-wrap">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            {showAssetButton && (
              <button
                type="button"
                onClick={handleOpenAssetLibrary}
                title="打开素材与资料库 / 导入实拍"
                aria-label="打开素材与资料库 / 导入实拍"
                className="w-7 h-7 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0"
              >
                <Plus className="w-4 h-4" />
              </button>
            )}
            {toolbarSlot}
          </div>

          <div className="flex items-center gap-1.5 min-w-0 ml-auto">
            {maxLength !== undefined && (overLimit || draft.length >= Math.floor(maxLength * 0.8)) && (
              <span
                data-testid="composer-char-count"
                className={`text-[10px] font-mono ${overLimit ? 'text-danger-fg font-semibold' : 'text-fg-muted'}`}
              >
                {draft.length}/{maxLength}
              </span>
            )}
            {agentSwitcher === undefined ? <AgentSwitcher placement="composer" /> : agentSwitcher}
            {isRunning && onPause && <BotPauseButton onPause={onPause} />}
            <button
              type="button"
              data-testid={sendTestId}
              onClick={onSend}
              disabled={!effectiveCanSend || (sending && !allowSendWhileSending)}
              title={sending && allowSendWhileSending && effectiveCanSend ? '发送（将排队等待当前回合结束）' : '发送消息'}
              aria-label="发送消息"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-fg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-chat-focus-ring disabled:cursor-not-allowed disabled:bg-surface disabled:text-fg-muted"
            >
              {sending && (!allowSendWhileSending || !effectiveCanSend) ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ArrowUp className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>
        {overLimit && maxLength !== undefined && !hideOverLimitMessage && (
          <p data-testid="composer-over-limit" role="alert" className="pt-1 text-[length:var(--chat-text-caption)] text-danger-fg">
            已超出字数上限（{draft.length}/{maxLength}，超 {draft.length - maxLength} 字），请删减后再发送
          </p>
        )}
      </div>
      {footerSlot && <div data-testid="composer-footer-slot">{footerSlot}</div>}
    </div>
  )
}
