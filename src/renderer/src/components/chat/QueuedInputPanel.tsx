import { X } from 'lucide-react'
import type { InputQueueView } from '@shared/chat/input-queue'

const SUMMARY_MAX_LENGTH = 60

/** 排队项展示用摘要：折叠空白并截断；只用于界面展示，不改写原话本身 */
export function summarizeQueuedInputText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return '（无文字内容）'
  return normalized.length > SUMMARY_MAX_LENGTH
    ? `${normalized.slice(0, SUMMARY_MAX_LENGTH)}…`
    : normalized
}

export interface QueuedInputPanelProps {
  /** 宿主权威队列投影；排队项不在消息流里，也不归属当前回合 */
  view: InputQueueView
  onCancel: (queueItemId: string) => void | Promise<void>
}

export function QueuedInputPanel({ view, onCancel }: QueuedInputPanelProps) {
  const { items, lastDispatchError } = view
  if (items.length === 0 && !lastDispatchError) return null
  return (
    <div data-testid="queued-input-panel" className="mb-1.5 space-y-1">
      {items.length > 0 && (
        <div className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px]">
          <p data-testid="queued-input-count" className="text-fg-muted">
            已排队 {items.length} 条
          </p>
          <ul className="mt-1 space-y-1">
            {items.map((item) => (
              <li
                key={item.queueItemId}
                data-testid={`queued-input-item-${item.queueItemId}`}
                className="flex items-start gap-2"
              >
                <span className="shrink-0 font-mono text-fg-muted">{item.position}.</span>
                <span className="min-w-0 flex-1 break-words text-fg-subtle">
                  {summarizeQueuedInputText(item.text)}
                </span>
                <button
                  type="button"
                  data-testid={`queued-input-cancel-${item.queueItemId}`}
                  aria-label={`取消排队消息：${summarizeQueuedInputText(item.text)}`}
                  onClick={() => void onCancel(item.queueItemId)}
                  className="flex shrink-0 cursor-pointer items-center gap-0.5 text-fg-muted hover:text-foreground"
                >
                  <X className="w-3 h-3" />
                  取消
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {lastDispatchError && (
        <p
          role="alert"
          data-testid="queued-input-dispatch-error"
          className="break-words rounded-lg border-l-2 border-danger-fg bg-danger-surface px-2.5 py-1.5 text-[length:var(--chat-text-caption)] text-danger-fg"
        >
          排队消息发送失败：{lastDispatchError.message}
        </p>
      )}
    </div>
  )
}
