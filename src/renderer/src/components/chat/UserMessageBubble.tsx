export interface UserMessageBubbleProps {
  text: string
  senderLabel?: string
  fullTimestamp?: string
}

export function UserMessageBubble({ text, senderLabel, fullTimestamp }: UserMessageBubbleProps) {
  return (
    <div className="flex w-full flex-col items-end gap-0.5" data-testid="user-message-bubble-wrap">
      {senderLabel && (
        <span className="px-1 text-[10px] text-fg-muted" title={fullTimestamp}>
          {senderLabel}
        </span>
      )}
      <div
        data-testid="user-message-bubble"
        className="chat-body w-fit max-w-[78%] min-w-[2.5rem] rounded-2xl border border-chat-user-border bg-user-bubble bg-chat-user-surface px-3.5 py-2 text-chat-foreground-strong whitespace-pre-wrap break-words"
      >
        {text}
      </div>
    </div>
  )
}
