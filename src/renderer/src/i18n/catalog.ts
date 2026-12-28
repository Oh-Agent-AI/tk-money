import { enUSMessages } from './locales/en-US'
import { zhCNMessages } from './locales/zh-CN'

export type AppLocale = 'zh-CN' | 'en-US'

export const APP_LOCALES: readonly AppLocale[] = ['zh-CN', 'en-US']
export const FALLBACK_LOCALE: AppLocale = 'en-US'

export type TranslationCatalog = Readonly<Record<string, string>>

export const CATALOGS: Record<AppLocale, TranslationCatalog> = {
  'zh-CN': zhCNMessages,
  'en-US': enUSMessages
}

export function isAppLocale(value: unknown): value is AppLocale {
  return value === 'zh-CN' || value === 'en-US'
}
