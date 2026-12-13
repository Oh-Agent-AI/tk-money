import {
  useEffect,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { ArrowUp, Loader2, Pause, Plus } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { AgentSwitcher } from './AgentSwitcher'

const COMPOSER_MAX_HEIGHT_PX = 132

export interface ConversationComposerProps {
  draft: string
  onDraftChange: (value: string) => void
  onSend: () => void
  onPause?: () => void
  disabled?: boolean
  canSend: boolean
  sending: boolean
  isRunning: boolean
  placeholder?: string
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  /** 左下角的素材入口；不涉及素材的对话（Agent 会话）关掉它 */
  showAssetButton?: boolean
  /**
   * 右下角的 Agent 选择器。不传时是项目 Bot 的选择器；别的对话可以换成自己的，
   * 传 null 则不放——输入舱因此是全应用唯一的那一个（Orca 也是这么做的）
   */
  agentSwitcher?: ReactNode
}

export function ConversationComposer({
  draft,
  onDraftChange,
  onSend,
  onPause,
  disabled = false,
  canSend,
  sending,
  isRunning,
  placeholder = '向项目管家下达目标或提问（Enter 发送，Shift+Enter 换行）',
  textareaRef,
  showAssetButton = true,
  agentSwitcher
}: ConversationComposerProps) {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const setAssetLibraryProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)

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
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing) return
    e.preventDefault()
    if (canSend) {
      onSend()
    }
  }

  const handleOpenAssetLibrary = () => {
    setAssetLibraryProjectFilter(selectedProjectId ?? 'all')
    setMainView('asset-library')
  }

  return (
    <div className="rounded-2xl bg-input border border-border focus-within:border-border-hover composer-shadow px-3.5 pt-2.5 pb-2 transition-colors max-w-[780px] mx-auto w-full">
      <textarea
        ref={textareaRef}
        rows={1}
        value={draft}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        placeholder={placeholder}
        className="bg-transparent border-0 focus:outline-none text-sm text-foreground placeholder:text-fg-muted w-full resize-none leading-relaxed max-h-[132px]"
      />

      <div className="flex items-center justify-between gap-2 pt-1.5">
        {showAssetButton && (
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={handleOpenAssetLibrary}
              title="打开素材与资料库 / 导入实拍"
              aria-label="打开素材与资料库 / 导入实拍"
              className="w-7 h-7 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center transition-colors cursor-pointer shrink-0"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Agent 选择器与发送钮同属一组，贴在输入舱右下（ZCode 的提交控件组）；窄栏时先截断选择器文字。
            ml-auto：左下角没有素材入口的对话里，这一组仍然靠右 */}
        <div className="flex items-center gap-1.5 min-w-0 ml-auto">
          {agentSwitcher === undefined ? <AgentSwitcher placement="composer" /> : agentSwitcher}

          {isRunning && onPause && (
            <button
              type="button"
              onClick={onPause}
              title="暂停 Bot 执行"
              className="px-2.5 py-1 rounded-full bg-warning-surface border border-amber-500/35 text-warning-fg text-xs font-medium flex items-center gap-1 hover:opacity-90 transition-opacity cursor-pointer"
            >
              <Pause className="w-3.5 h-3.5" />
              <span>暂停</span>
            </button>
          )}

          <button
            type="button"
            onClick={onSend}
            disabled={!canSend}
            title="发送消息"
            aria-label="发送消息"
            className="w-7 h-7 rounded-full bg-primary text-primary-fg disabled:bg-surface disabled:text-fg-muted flex items-center justify-center transition-colors cursor-pointer disabled:cursor-not-allowed shrink-0"
          >
            {sending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ArrowUp className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
