import { isAppLocale, type AppLocale } from './catalog'

export const LOCALE_STORAGE_KEY = 'tk-money.ui-locale'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    return null
  }
  return null
}

export function localeFromLanguageTag(tag?: string | null): AppLocale {
  return tag && tag.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}

export function resolveInitialLocale(
  storage?: StorageLike | null,
  navigatorLanguage?: string | null
): AppLocale {
  const store = storage === undefined ? defaultStorage() : storage
  try {
    const saved = store?.getItem(LOCALE_STORAGE_KEY) ?? null
    if (isAppLocale(saved)) return saved
  } catch {
    // 忽略本地偏好读取异常，回退浏览器语言
  }
  const nav =
    navigatorLanguage !== undefined
      ? navigatorLanguage
      : typeof globalThis.navigator?.language === 'string'
        ? globalThis.navigator.language
        : null
  return localeFromLanguageTag(nav)
}

export function saveLocalePreference(
  locale: AppLocale,
  storage?: StorageLike | null
): void {
  const store = storage === undefined ? defaultStorage() : storage
  try {
    store?.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // 持久化失败不影响当前会话切换
  }
}
