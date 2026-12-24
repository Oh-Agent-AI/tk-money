import type { InputQueueView } from '@shared/chat/input-queue'
import {
  queuedDispatchErrorText,
  queuedInputCountLabel,
  summarizeQueuedInputText
} from './panel-input-queue'

export interface QueuedInputListProps {
  view: InputQueueView | null
  cancellingId?: string | null
  onCancel: (queueItemId: string) => void
}

/** 输入框上方的排队列表：只展示宿主队列投影，不写进消息流、不归属当前回合 */
export function QueuedInputList({ view, cancellingId = null, onCancel }: QueuedInputListProps) {
  const items = view?.items ?? []
  const dispatchError = queuedDispatchErrorText(view?.lastDispatchError)
  if (items.length === 0 && !dispatchError) return null

  return (
    <div data-testid="queued-input-list" data-queued-count={items.length} className="space-y-1">
      {items.length > 0 && (
        <div className="rounded-lg border border-border bg-surface px-2.5 py-1.5 space-y-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
            <span data-testid="queued-input-count">{queuedInputCountLabel(items.length)}</span>
            <span className="text-[10px] text-fg-muted">等当前回合结束后按顺序发送</span>
          </div>
          <ul className="space-y-1">
            {items.map((item) => {
              const summary = summarizeQueuedInputText(item.text)
              const cancelling = cancellingId === item.queueItemId
              return (
                <li
                  key={item.queueItemId}
                  data-testid={'queued-input-item-' + item.queueItemId}
                  data-queue-item-id={item.queueItemId}
                  className="flex items-center gap-2 text-[11px] text-fg-subtle"
                >
                  <span data-testid="queued-input-position" className="shrink-0 font-mono text-fg-muted">
                    {item.position}.
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={item.text}>
                    {summary}
                  </span>
                  <button
                    type="button"
                    data-testid={'queued-input-cancel-' + item.queueItemId}
                    aria-label={'取消排队：' + summary}
                    disabled={cancelling}
                    onClick={() => onCancel(item.queueItemId)}
                    className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-fg-muted hover:bg-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {cancelling ? '正在取消…' : '取消'}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {dispatchError && (
        <p
          role="alert"
          data-testid="queued-input-dispatch-error"
          className="px-2.5 py-1 text-[11px] leading-relaxed text-danger-fg"
        >
          {dispatchError}
        </p>
      )}
    </div>
  )
}
