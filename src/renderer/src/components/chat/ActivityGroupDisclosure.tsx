import { useEffect, useId, useState } from 'react'
import { Activity, ChevronRight } from 'lucide-react'
import type { ChatActivityItem } from '@shared/chat/contracts'
import type { ChatCopy } from '@shared/chat/copy'
import { useI18n } from '../../i18n/I18nProvider'
import { activityStatusCopyId, buildGroupSummaryCopy } from './activity-summary'
import { getRememberedOpen, setRememberedOpen } from './disclosure-state'

export interface ActivityGroupDisclosureProps {
  title: ChatCopy
  items: readonly ChatActivityItem[]
  groupKey?: string
  defaultOpen?: boolean
  forceOpen?: boolean
}

export function ActivityGroupDisclosure({
  title,
  items,
  groupKey,
  defaultOpen = false,
  forceOpen = false
}: ActivityGroupDisclosureProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(() => getRememberedOpen(groupKey, defaultOpen || forceOpen))
  const contentId = useId()

  useEffect(() => {
    if (forceOpen) setOpen(true)
  }, [forceOpen])

  const summaryCopy = buildGroupSummaryCopy(
    items,
    (copy) => t(copy),
    t(title)
  )
  const summaryText = t(summaryCopy, { pluralKey: 'count' })
  const effectiveOpen = open || forceOpen

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    setRememberedOpen(groupKey, next)
  }

  const copyDiagnostics = (): void => {
    const detailText = items
      .map((item) => item.detail)
      .filter((line): line is string => Boolean(line && line.trim()))
      .join('\n')
    if (!detailText) return
    void globalThis.navigator?.clipboard?.writeText?.(detailText).catch(() => undefined)
  }

  return (
    <div
      className="min-w-0 rounded-md text-[12px]"
      data-testid="activity-group"
      data-open={effectiveOpen ? 'true' : 'false'}
      data-group-key={groupKey}
    >
      <button
        type="button"
        aria-expanded={effectiveOpen}
        aria-controls={contentId}
        aria-label={summaryText}
        onClick={toggle}
        className="flex w-full items-center gap-1.5 rounded-md py-0.5 text-left text-chat-muted transition-colors hover:text-chat-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${effectiveOpen ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <Activity className="h-3 w-3 shrink-0 text-info-fg" aria-hidden="true" />
        <span className="min-w-0 truncate" data-testid="activity-group-summary">{summaryText}</span>
      </button>
      {effectiveOpen && (
        <div
          id={contentId}
          role="region"
          aria-label={summaryText}
          className="mt-1 ml-1.5 border-l-2 border-border pl-3 space-y-1.5"
          data-testid="activity-group-items"
        >
          {items.map((item) => (
            <div key={item.key} className="text-xs space-y-0.5" data-activity-key={item.key}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-fg-muted text-[11px]">{t(item.label)}</span>
                <span
                  className={`inline-flex rounded px-1 py-0 text-[10px] ${
                    item.status === 'failed'
                      ? 'bg-danger-surface text-danger-fg'
                      : item.status === 'unknown' || item.status === 'pending'
                        ? 'bg-surface text-warning-fg'
                        : 'bg-surface text-fg-muted'
                  }`}
                  data-status={item.status}
                >
                  {t(activityStatusCopyId(item.status))}
                </span>
                <span className="min-w-0 break-words text-foreground">{t(item.summary)}</span>
              </div>
              {item.detail && (
                <p className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-fg-muted">
                  {item.detail}
                </p>
              )}
            </div>
          ))}
          {items.some((item) => item.detail) && (
            <div className="pt-0.5">
              <button
                type="button"
                onClick={copyDiagnostics}
                className="rounded px-1 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
              >
                {t('chat.activity.copyDiagnostics')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
