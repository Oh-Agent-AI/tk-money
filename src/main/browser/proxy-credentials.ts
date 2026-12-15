import type { SecretsStore } from '../secrets'
import { parseAndValidateProxy } from './account-browser-manager'

export const PROXY_CREDENTIAL_KEY_PREFIX = 'proxy_credential:'

export interface ProxyCredential {
  username: string
  password: string
}

export interface SanitizedProxyConfig {
  /** URL persisted in ordinary account fields — never contains userinfo. */
  proxyUrl: string | null
  auth: ProxyCredential | null
  hasCredential: boolean
}

export function proxyCredentialKey(accountId: string): string {
  return `${PROXY_CREDENTIAL_KEY_PREFIX}${accountId}`
}

/**
 * Splits a user-supplied proxy URL into a credential-free URL plus credentials.
 * Throws the same validation errors as parseAndValidateProxy (auth SOCKS etc.).
 */
export function sanitizeProxyForStorage(raw: string | null): SanitizedProxyConfig {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) {
    return { proxyUrl: null, auth: null, hasCredential: false }
  }
  const parsed = parseAndValidateProxy(trimmed)
  if (parsed.auth) {
    return { proxyUrl: parsed.proxyRules, auth: parsed.auth, hasCredential: true }
  }
  return { proxyUrl: trimmed, auth: null, hasCredential: false }
}

/** Stores credentials only in the encrypted Secrets Store. */
export function saveProxyCredential(
  secrets: SecretsStore,
  accountId: string,
  auth: ProxyCredential | null
): string | null {
  const key = proxyCredentialKey(accountId)
  if (!auth) {
    secrets.delete(key)
    return null
  }
  secrets.set(key, JSON.stringify({ username: auth.username, password: auth.password }))
  return key
}

export function readProxyCredential(secrets: SecretsStore, accountId: string): ProxyCredential | null {
  const key = proxyCredentialKey(accountId)
  if (!secrets.has(key)) return null
  try {
    const parsed = JSON.parse(secrets.getPlaintext(key) ?? '') as Partial<ProxyCredential>
    if (typeof parsed.username === 'string' && typeof parsed.password === 'string') {
      return { username: parsed.username, password: parsed.password }
    }
  } catch {
    // Corrupt/unreadable credential reference behaves like "no credential".
  }
  return null
}
