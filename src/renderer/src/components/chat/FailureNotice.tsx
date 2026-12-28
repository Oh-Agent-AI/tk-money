import { AlertCircle, Info, ShieldAlert } from 'lucide-react'
import type { ChatFailurePresentation } from '@shared/chat/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useI18n } from '../../i18n/I18nProvider'
import { DiagnosticDisclosure } from './DiagnosticDisclosure'

export interface FailureNoticeProps {
  recovered?: boolean
  failure: ChatFailurePresentation
  defaultDiagnosticOpen?: boolean
  storageKey?: string
}

export function FailureNotice({
  failure,
  recovered,
  defaultDiagnosticOpen = false,
  storageKey
}: FailureNoticeProps) {
  const { t } = useI18n()
  const neutral = failure.failureKind === 'cancelled'
  const isPermission = failure.failureKind === 'permission_denied'
  const isAuth = failure.failureKind === 'auth_required'
  const isUnknown = failure.failureKind === 'result_unknown'

  const openApprovals = (): void => {
    useUiShellStore.getState().setNeedsYouOpen(true)
  }

  const openEngineSettings = (): void => {
    const store = useAdeStore.getState()
    store.setSettingsTab('engine')
    store.setSettingsOpen(true)
  }

  if (recovered) return (
    <details className="text-xs text-fg-muted" open={defaultDiagnosticOpen}>
      <summary className="cursor-pointer">{t(failure.title)} · {t('chat.progress.recovered')}</summary>
      <p>{t(failure.summary)}</p>
      <DiagnosticDisclosure detail={failure.detail} defaultOpen={defaultDiagnosticOpen} />
    </details>
  )

  return (
    <div
      className={`max-w-full rounded-lg border px-3 py-2 text-xs space-y-1.5 ${
        neutral
          ? 'border-border bg-surface/70 text-fg-subtle'
          : isUnknown
            ? 'border-warning-fg/30 bg-warning-surface/20 text-foreground'
            : 'border-danger-fg/25 bg-card text-foreground'
      }`}
      data-testid="failure-notice"
      data-failure-kind={failure.failureKind}
      data-tone={neutral ? 'neutral' : isUnknown ? 'caution' : 'alert'}
      role={neutral || isUnknown ? 'status' : 'alert'}
    >
      <div className="flex items-start gap-2">
        {neutral ? (
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        ) : isPermission ? (
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning-fg" aria-hidden="true" />
        ) : (
          <AlertCircle className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${isUnknown ? 'text-warning-fg' : 'text-danger-fg'}`} aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="font-medium">{t(failure.title)}</div>
          <p className="m-0 text-fg-subtle break-words">{t(failure.summary)}</p>
          {failure.nextAction && (
            <p className="m-0 text-[11px] text-fg-muted break-words">
              <span className="sr-only">{t('chat.failure.nextActionLabel')}: </span>
              {t(failure.nextAction)}
            </p>
          )}
        </div>
      </div>

      {(isPermission || isAuth) && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {isPermission && (
            <button
              type="button"
              data-testid="failure-open-approvals"
              onClick={openApprovals}
              className="rounded-md border border-border bg-panel px-2 py-1 text-[11px] text-info-fg hover:bg-hover focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
            >
              {t('chat.failure.openApprovals')}
            </button>
          )}
          <button
            type="button"
            data-testid="failure-open-settings"
            onClick={openEngineSettings}
            className="rounded-md border border-border bg-panel px-2 py-1 text-[11px] text-info-fg hover:bg-hover focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
          >
            {t('chat.failure.openSettings')}
          </button>
        </div>
      )}

      <DiagnosticDisclosure
        detail={failure.detail}
        defaultOpen={defaultDiagnosticOpen}
        {...(storageKey ? { storageKey: `${storageKey}:diagnostic` } : {})}
      />
    </div>
  )
}
