import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ChatCopy } from '@shared/chat/copy'
import type { AppLocale } from './catalog'
import { resolveInitialLocale, saveLocalePreference } from './locale-settings'
import { translate, type TranslateOptions } from './translate'

export interface I18nContextValue {
  locale: AppLocale
  setLocale: (locale: AppLocale) => void
  t: (copy: ChatCopy | string, options?: TranslateOptions) => string
}

const defaultContextValue: I18nContextValue = {
  locale: 'zh-CN',
  setLocale: () => undefined,
  t: (copy, options) => translate(copy, 'zh-CN', options)
}

const I18nContext = createContext<I18nContextValue>(defaultContextValue)

export function I18nProvider({
  children,
  initialLocale
}: {
  children?: ReactNode
  initialLocale?: AppLocale
}) {
  const [locale, setLocaleState] = useState<AppLocale>(() => initialLocale ?? resolveInitialLocale())

  const setLocale = useCallback((next: AppLocale) => {
    setLocaleState(next)
    saveLocalePreference(next)
  }, [])

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale
    }
  }, [locale])

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      t: (copy, options) => translate(copy, locale, options)
    }),
    [locale, setLocale]
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
