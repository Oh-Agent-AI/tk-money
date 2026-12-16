import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import {
  MANAGER_EVENT_TYPE_LABEL,
  formatManagerTime,
  isCostRelatedManagerError,
  manualEventNextStep
} from '@renderer/lib/manager-settings-helpers'

const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

/** 项目设置 → 待人工恢复的事件：展示 needs_manual 事件，人工恢复后由宿主重新处理。 */
export function ManagerEventsSection() {
  const projectId = useManagerSettingsStore((s) => s.projectId)
  const events = useManagerSettingsStore((s) => s.manualEvents)
  const eventsLoading = useManagerSettingsStore((s) => s.eventsLoading)
  const eventsError = useManagerSettingsStore((s) => s.eventsError)
  const retryingEventId = useManagerSettingsStore((s) => s.retryingEventId)
  const eventNotice = useManagerSettingsStore((s) => s.eventNotice)
  const refreshEvents = useManagerSettingsStore((s) => s.refreshManualEvents)
  const retryEvent = useManagerSettingsStore((s) => s.retryManualEvent)

  if (!projectId) return null
  const goToCost = (): void => {
    document.getElementById('project-settings-cost')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <section
      id="project-settings-events"
      data-testid="manager-events-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">待人工恢复的事件</h2>
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            自动重试已用完或因登录失效、额度用完、运行时未绑定、费用门禁拒绝等原因停下的事件。
            恢复后事件回到待处理，宿主只继续未完成的动作，已生效的动作不会重放。
          </p>
        </div>
        <button
          type="button"
          className={secondaryButton}
          disabled={eventsLoading}
          data-testid="events-refresh"
          onClick={() => void refreshEvents(projectId)}
        >
          {eventsLoading ? '刷新中…' : '刷新事件列表'}
        </button>
      </header>
      <p className="text-[10px] text-fg-muted">
        列表刷新只更新事件区，不会覆盖设置或费用草稿；恢复后以宿主回执为准，不把列表消失当成成功。
      </p>

      {eventsError && (
        <p
          role="alert"
          data-testid="events-error"
          className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-danger-fg break-words"
        >
          {eventsError}
        </p>
      )}
      {eventNotice && (
        <p
          role="status"
          data-testid="events-notice"
          className="rounded-lg border border-emerald-500/30 bg-success-surface px-3 py-2 text-success-fg break-words"
        >
          {eventNotice}
        </p>
      )}

      {events.length === 0 ? (
        <p data-testid="events-empty" className="text-[11px] text-fg-muted">
          暂无待人工恢复的 Manager 事件。
        </p>
      ) : (
        <ul className="space-y-2">
          {events.map((event) => {
            const retrying = retryingEventId === event.eventId
            const costRelated = isCostRelatedManagerError(event.lastError)
            return (
              <li
                key={event.eventId}
                data-testid={`manual-event-${event.eventId}`}
                className="rounded-xl border border-border bg-panel/60 p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {MANAGER_EVENT_TYPE_LABEL[event.type] ?? event.type}
                  </span>
                  <span className="text-[10px] font-mono text-fg-muted break-all">{event.eventId}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded-md border border-amber-500/35 bg-warning-surface text-warning-fg">
                    待人工恢复
                  </span>
                </div>
                <p className="text-[11px] text-fg-subtle break-all">
                  关联对象：{event.ref} · 自动尝试 {event.attemptCount} / {event.maxAttempts} 次
                </p>
                <p className="text-[11px] text-fg-subtle">
                  收到：{formatManagerTime(event.receivedAt)} · 最近尝试：{formatManagerTime(event.latestAttemptAt)} ·
                  发生：{formatManagerTime(event.occurredAt)}
                </p>
                <p className="text-[11px] text-danger-fg break-words leading-relaxed">
                  最近失败原因：{event.lastError ?? '未记录'}
                </p>
                <p className="text-[11px] text-fg-subtle leading-relaxed">下一步：{manualEventNextStep(event)}</p>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    className={primaryButton}
                    disabled={retryingEventId !== null}
                    data-testid={`manual-event-retry-${event.eventId}`}
                    onClick={() => void retryEvent(event.eventId)}
                  >
                    {retrying ? '正在核对结果…' : '恢复并重试'}
                  </button>
                  {costRelated && (
                    <button
                      type="button"
                      className={secondaryButton}
                      data-testid={`manual-event-go-cost-${event.eventId}`}
                      onClick={goToCost}
                    >
                      前往费用授权
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
