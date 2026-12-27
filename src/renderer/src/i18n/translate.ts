import type { ChatCopy, ChatCopyValue } from '@shared/chat/copy'
import { CATALOGS, FALLBACK_LOCALE, type AppLocale } from './catalog'

export interface TranslateOptions {
  /** 指定该参数为计数键，按 Intl.PluralRules 尝试 `${id}.${form}` 资源键后再回退 `${id}`。 */
  pluralKey?: string
}

const missingEverywhere = new Map<string, Set<string>>()
const missingInLocale = new Map<string, Set<string>>()
const warnedMissing = new Set<string>()

function recordMissing(target: Map<string, Set<string>>, locale: string, id: string): void {
  const set = target.get(locale) ?? new Set<string>()
  set.add(id)
  target.set(locale, set)
}

export function getMissingCopyIds(): string[] {
  const ids = new Set<string>()
  for (const set of missingEverywhere.values()) for (const id of set) ids.add(id)
  return [...ids]
}

export function getLocaleMissingCopyIds(locale?: AppLocale): string[] {
  if (locale) return [...(missingInLocale.get(locale) ?? [])]
  const ids = new Set<string>()
  for (const set of missingInLocale.values()) for (const id of set) ids.add(id)
  return [...ids]
}

export function clearMissingCopyIds(): void {
  missingEverywhere.clear()
  missingInLocale.clear()
  warnedMissing.clear()
}

function lookupWithPlural(
  catalog: Readonly<Record<string, string>>,
  id: string,
  locale: AppLocale,
  pluralKey?: string,
  values?: Readonly<Record<string, ChatCopyValue>>
): string | undefined {
  if (pluralKey && values && typeof values[pluralKey] === 'number') {
    const count = Number(values[pluralKey])
    const form = new Intl.PluralRules(locale).select(count)
    const variant = catalog[`${id}.${form}`]
    if (variant !== undefined) return variant
  }
  return catalog[id]
}

function interpolate(template: string, values?: Readonly<Record<string, ChatCopyValue>>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (raw, name: string) => {
    if (!values || !(name in values) || values[name] === undefined) return raw
    return String(values[name])
  })
}

export function translate(
  copy: ChatCopy | string,
  locale: AppLocale,
  options?: TranslateOptions
): string {
  const id = typeof copy === 'string' ? copy : copy.id
  const values = typeof copy === 'string' ? undefined : copy.values
  const activeCatalog = CATALOGS[locale] ?? CATALOGS[FALLBACK_LOCALE]
  const activeTemplate = lookupWithPlural(activeCatalog, id, locale, options?.pluralKey, values)
  if (activeTemplate !== undefined) {
    return interpolate(activeTemplate, values)
  }

  recordMissing(missingInLocale, locale, id)
  const fallbackTemplate = lookupWithPlural(
    CATALOGS[FALLBACK_LOCALE],
    id,
    FALLBACK_LOCALE,
    options?.pluralKey,
    values
  )
  if (fallbackTemplate !== undefined) {
    if (!warnedMissing.has(`${locale}:${id}`)) {
      warnedMissing.add(`${locale}:${id}`)
      console.warn(`[i18n] missing chat copy in ${locale}, falling back to en-US: ${id}`)
    }
    return interpolate(fallbackTemplate, values)
  }

  recordMissing(missingEverywhere, locale, id)
  return id
}

export function formatLocaleDateTime(
  value: string | number | Date,
  locale: AppLocale,
  options?: Intl.DateTimeFormatOptions
): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return new Intl.DateTimeFormat(locale, options).format(date)
}

export function formatLocaleNumber(
  value: number,
  locale: AppLocale,
  options?: Intl.NumberFormatOptions
): string {
  return new Intl.NumberFormat(locale, options).format(value)
}

export function formatLocaleCurrency(
  amount: number,
  currency: string,
  locale: AppLocale
): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount)
}
