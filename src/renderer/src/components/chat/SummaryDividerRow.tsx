import type { BotMessage } from '@shared/contracts'

export function SummaryDividerRow({ message }: { message: BotMessage }) {
  if (!message.generatedBy) {
    return (
      <div
        data-testid="chat-summary-row"
        data-ok="false"
        className="flex items-center gap-3 py-0.5"
      >
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
        <span className="text-[11px] text-fg-muted text-center leading-relaxed min-w-0">
          {message.text}
        </span>
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
      </div>
    )
  }
  return (
    <details data-testid="chat-summary-row" data-ok="true" className="py-0.5">
      <summary className="flex items-center gap-3 cursor-pointer select-none text-[11px] text-fg-muted">
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
        <span className="text-center leading-relaxed min-w-0 hover:text-foreground transition-colors">
          以上对话已整理为摘要（由 {message.generatedBy} 生成）
        </span>
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
      </summary>
      <div className="mt-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg-subtle leading-relaxed whitespace-pre-wrap break-words">
        {message.text}
      </div>
    </details>
  )
}
