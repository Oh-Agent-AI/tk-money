import type { BotAction } from '@shared/contracts'

export interface BotActionButtonProps {
  action: BotAction
  disabled?: boolean
  onClick: () => void
}

/** Bot 消息动作的统一按钮：推荐动作用主色，其余用描边。消息卡片与项目设置共用。 */
export function BotActionButton({ action, disabled = false, onClick }: BotActionButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-bot-action={action.type}
      className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
        action.recommended
          ? 'bg-primary text-primary-fg hover:opacity-90 border border-transparent'
          : 'bg-surface hover:bg-hover border border-border text-foreground'
      }`}
    >
      {action.label}
    </button>
  )
}
