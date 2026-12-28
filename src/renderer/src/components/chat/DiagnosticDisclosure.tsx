import { useState } from 'react'
import { Check, ChevronRight, Copy } from 'lucide-react'
import { useI18n } from '../../i18n/I18nProvider'
import { getRememberedOpen, setRememberedOpen } from './disclosure-state'

export interface DiagnosticDisclosureProps {
  detail: string | null
  defaultOpen?: boolean
  storageKey?: string
}

export function DiagnosticDisclosure({
  detail,
  defaultOpen = false,
  storageKey
}: DiagnosticDisclosureProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(() => getRememberedOpen(storageKey, defaultOpen))
  const [copied, setCopied] = useState(false)

  if (!detail || !detail.trim()) return null

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    setRememberedOpen(storageKey, next)
  }

  const copyDetail = (): void => {
    void globalThis.navigator?.clipboard?.writeText?.(detail)
      .then(() => {
        setCopied(true)
      })
      .catch(() => undefined)
  }

  return (
    <div className="min-w-0" data-testid="diagnostic-disclosure" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-fg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <span>{open ? t('chat.diagnostic.hide') : t('chat.diagnostic.show')}</span>
      </button>
      {open && (
        <div className="mt-1 rounded-md border border-border bg-panel/80 px-2.5 py-2 text-[11px] text-fg-subtle">
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono leading-relaxed m-0">{detail}</pre>
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              onClick={copyDetail}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
            >
              {copied ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
              <span>{copied ? t('chat.diagnostic.copied') : t('chat.diagnostic.copy')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
