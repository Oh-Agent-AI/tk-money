const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/

/**
 * Landing pages a person typed in. Only http and https are stored or loaded.
 * A schemeless host is saved as https. javascript:, file:, data:, and about:
 * are rejected. Empty input is the caller's job: null means "use the platform default".
 */
export function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('落地页为空')
  }
  const match = SCHEME_RE.exec(trimmed)
  if (match) {
    const scheme = `${match[1].toLowerCase()}:`
    if (scheme !== 'http:' && scheme !== 'https:') {
      throw new Error(`不支持的 URL 协议 "${scheme}"，仅允许 http/https`)
    }
    return trimmed
  }
  return `https://${trimmed}`
}
