import { Pause } from 'lucide-react'

export interface BotPauseButtonProps {
  onPause: () => void
  label?: string
  title?: string
  disabled?: boolean
}

/**
 * 全应用唯一的「暂停 Bot 执行」控件。
 * 对话输入舱与项目设置 → Manager 共用它，只是 label 文案按入口区分。
 */
export function BotPauseButton({
  onPause,
  label = '暂停',
  title = '暂停 Bot 执行',
  disabled = false
}: BotPauseButtonProps) {
  return (
    <button
      type="button"
      onClick={onPause}
      disabled={disabled}
      title={title}
      data-testid="bot-pause-button"
      className="px-2.5 py-1 rounded-full bg-warning-surface border border-amber-500/35 text-warning-fg text-xs font-medium flex items-center gap-1 hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <Pause className="w-3.5 h-3.5" />
      <span>{label}</span>
    </button>
  )
}
