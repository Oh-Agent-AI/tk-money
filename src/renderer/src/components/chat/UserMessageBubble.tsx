export interface UserMessageBubbleProps {
  text: string
  senderLabel?: string
  fullTimestamp?: string
}

export function UserMessageBubble({ text, senderLabel, fullTimestamp }: UserMessageBubbleProps) {
  return (
    <div className="flex flex-col items-end gap-0.5" data-testid="user-message-bubble-wrap">
      {senderLabel && (
        <span className="px-1 text-[10px] text-fg-muted" title={fullTimestamp}>
          {senderLabel}
        </span>
      )}
      <div
        data-testid="user-message-bubble"
        className="max-w-[78%] rounded-2xl bg-user-bubble text-foreground px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words"
      >
        {text}
      </div>
    </div>
  )
}
