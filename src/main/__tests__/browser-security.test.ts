import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from('enc:' + plain, 'utf8'),
    decryptString: (buf: Buffer) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('Invalid ciphertext')
      return text.slice(4)
    }
  }
}))

import {
  isPrivateBrowserHost,
  normalizeBrowserUrl,
  normalizeResearchOrigins,
  isUrlAllowedByOrigins
} from '../../shared/browser-harness'
import {
  checkResearchRequestUrl,
  installBrowserSessionPolicy,
  installWebContentsNavigationPolicy
} from '../browser/session-policy'
import { SecretsStore } from '../secrets'
import {
  readProxyCredential,
  sanitizeProxyForStorage,
  saveProxyCredential
} from '../browser/proxy-credentials'

describe('shared URL / origin validation', () => {
  it('accepts only absolute http(s) URLs without credentials', () => {
    expect(normalizeBrowserUrl('https://example.com/a').ok).toBe(true)
    expect(normalizeBrowserUrl('javascript:alert(1)').ok).toBe(false)
    expect(normalizeBrowserUrl('file:///etc/passwd').ok).toBe(false)
    expect(normalizeBrowserUrl('https://user:pass@example.com/').ok).toBe(false)
    expect(normalizeBrowserUrl('example.com').ok).toBe(false)
  })

  it('rejects loopback, private, link-local and internal hosts', () => {
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.1.1', '172.16.0.1', '::1', 'service.internal']) {
      expect(isPrivateBrowserHost(host)).toBe(true)
    }
    for (const host of ['example.com', '8.8.8.8', 'docs.example.org']) {
      expect(isPrivateBrowserHost(host)).toBe(false)
    }
  })

  it('normalizes origins, rejects private and non-http entries', () => {
    const result = normalizeResearchOrigins([
      'https://Example.com/path',
      'https://example.com/other',
      'http://127.0.0.1:3000',
      'javascript:alert(1)',
      'https://docs.example.org'
    ])
    expect(result.origins).toEqual(['https://example.com', 'https://docs.example.org'])
    expect(result.rejected).toHaveLength(2)
    expect(result.rejected.some((item) => item.raw.includes('127.0.0.1'))).toBe(true)
    expect(isUrlAllowedByOrigins('https://example.com/a?b=1', result.origins)).toBe(true)
    expect(isUrlAllowedByOrigins('https://evil.example.net/a', result.origins)).toBe(false)

    // Explicit isolated test mode may opt in to loopback origins (never planner-driven).
    const local = normalizeResearchOrigins(['http://localhost:3000'], { allowPrivateOrigins: true })
    expect(local.origins).toEqual(['http://localhost:3000'])
  })

  it('blocks private requests even when a host is allowed, and rejects out-of-grant main frames', () => {
    expect(checkResearchRequestUrl('https://example.com/', { allowedOrigins: ['https://example.com'], isMainFrame: true }).allowed).toBe(true)
    const outside = checkResearchRequestUrl('https://evil.example.net/', { allowedOrigins: ['https://example.com'], isMainFrame: true })
    expect(outside.allowed).toBe(false)
    expect(!outside.allowed && outside.code).toBe('ORIGIN_NOT_ALLOWED')
    const privateFrame = checkResearchRequestUrl('http://127.0.0.1/x', { allowedOrigins: ['http://127.0.0.1'], isMainFrame: true })
    expect(privateFrame.allowed).toBe(false)
    expect(!privateFrame.allowed && privateFrame.code).toBe('PRIVATE_ADDRESS_BLOCKED')
  })
})

function makeSessionMock() {
  let permissionRequest: ((...args: any[]) => void) | null = null
  let permissionCheck: ((...args: any[]) => boolean) | null = null
  let beforeRequest: ((details: any, cb: (r: any) => void) => void) | null = null
  const listeners: Record<string, Array<(...args: any[]) => void>> = {}
  return {
    setPermissionRequestHandler: (h: any) => { permissionRequest = h },
    setPermissionCheckHandler: (h: any) => { permissionCheck = h },
    setDevicePermissionHandler: () => undefined,
    on: (event: string, listener: (...args: any[]) => void) => {
      ;(listeners[event] ??= []).push(listener)
    },
    removeListener: (event: string, listener: (...args: any[]) => void) => {
      listeners[event] = (listeners[event] ?? []).filter((item) => item !== listener)
    },
    webRequest: {
      onBeforeRequest: (filter: any, listener?: any) => {
        beforeRequest = typeof filter === 'function' ? filter : listener ?? null
      }
    },
    fire: (event: string, ...args: any[]) => {
      for (const listener of listeners[event] ?? []) listener(...args)
    },
    permissionRequest: (...args: any[]) => permissionRequest?.(...args),
    permissionCheck: (...args: any[]) => permissionCheck?.(...args),
    beforeRequest: (details: any) => {
      let reply: any
      beforeRequest?.(details, (r: any) => { reply = r })
      return reply
    }
  }
}

describe('remote Session default-deny policy', () => {
  it('denies permissions by default, cancels downloads, blocks main-frame URLs and records blocks', () => {
    const sess = makeSessionMock()
    const blocks: Array<{ code: string }> = []
    const handle = installBrowserSessionPolicy({
      session: sess as any,
      kind: 'research',
      allowedOrigins: ['https://example.com'],
      onBlock: (block) => blocks.push(block)
    })
    const callback = vi.fn()
    sess.permissionRequest(null, 'camera', callback)
    expect(callback).toHaveBeenCalledWith(false)
    expect(sess.permissionCheck(null, 'notifications', 'https://example.com', {})).toBe(false)
    expect(sess.beforeRequest({ url: 'https://example.com/app.js', resourceType: 'script' })).toEqual({})
    expect(sess.beforeRequest({ url: 'https://evil.example.net/', resourceType: 'mainFrame' })).toEqual({ cancel: true })
    expect(sess.beforeRequest({ url: 'http://127.0.0.1/a', resourceType: 'xhr' })).toEqual({ cancel: true })

    const event = { preventDefault: vi.fn() }
    sess.fire('will-download', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(blocks.map((b) => b.code)).toEqual(expect.arrayContaining(['PERMISSION_DENIED', 'ORIGIN_NOT_ALLOWED', 'PRIVATE_ADDRESS_BLOCKED', 'DOWNLOAD_BLOCKED']))
    handle.uninstall()
    expect(sess.permissionCheck(null, 'notifications', 'https://example.com', {})).toBeFalsy()
  })

  it('guards will-navigate and will-redirect and denies new windows / webviews', () => {
    const wc = makeSessionMock()
    let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null
    ;(wc as any).setWindowOpenHandler = (handler: any) => { windowOpenHandler = handler }
    const blocks: string[] = []
    installWebContentsNavigationPolicy(wc as any, {
      kind: 'research',
      allowedOrigins: ['https://example.com'],
      onBlock: (block) => blocks.push(block.code)
    })
    const allowed = { preventDefault: vi.fn() }
    wc.fire('will-navigate', allowed, 'https://example.com/ok')
    expect(allowed.preventDefault).not.toHaveBeenCalled()
    const bad = { preventDefault: vi.fn() }
    wc.fire('will-navigate', bad, 'https://evil.example.net/')
    expect(bad.preventDefault).toHaveBeenCalledTimes(1)
    const redirect = { preventDefault: vi.fn() }
    wc.fire('will-redirect', redirect, 'https://evil.example.net/next')
    expect(redirect.preventDefault).toHaveBeenCalledTimes(1)
    expect(windowOpenHandler!({ url: 'https://example.com/new' })).toEqual({ action: 'deny' })
    const attach = { preventDefault: vi.fn() }
    wc.fire('will-attach-webview', attach)
    expect(attach.preventDefault).toHaveBeenCalledTimes(1)
    expect(blocks).toContain('ORIGIN_NOT_ALLOWED')
    expect(blocks).toContain('WINDOW_OPEN_BLOCKED')
    expect(blocks).toContain('WEBVIEW_BLOCKED')
  })

  it('account sessions keep protocol guard but allow http(s) navigation', () => {
    const sess = makeSessionMock()
    installBrowserSessionPolicy({ session: sess as any, kind: 'account' })
    expect(sess.beforeRequest({ url: 'https://example.com/', resourceType: 'mainFrame' })).toEqual({})
    expect(sess.beforeRequest({ url: 'file:///c:/secret.txt', resourceType: 'mainFrame' })).toEqual({ cancel: true })
  })
})

describe('proxy credential protection', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('stores proxy credentials only in the encrypted store, leaving a credential-free URL in ordinary fields', () => {
    dir = mkdtempSync(join(tmpdir(), 'ade-proxy-cred-'))
    const secrets = new SecretsStore(join(dir, 'secrets.json'))
    const parsed = sanitizeProxyForStorage('http://alice:s3cr3t@1.2.3.4:8080')
    expect(parsed.proxyUrl).toBe('http://1.2.3.4:8080')
    expect(parsed.auth).toEqual({ username: 'alice', password: 's3cr3t' })
    expect(parsed.hasCredential).toBe(true)

    const ref = saveProxyCredential(secrets, 'acct_1', parsed.auth)
    expect(ref).toBe('proxy_credential:acct_1')
    expect(readProxyCredential(secrets, 'acct_1')).toEqual({ username: 'alice', password: 's3cr3t' })
    const saved = readFileSync(join(dir, 'secrets.json'), 'utf8')
    expect(saved).not.toContain('alice')
    expect(saved).not.toContain('s3cr3t')

    saveProxyCredential(secrets, 'acct_1', null)
    expect(readProxyCredential(secrets, 'acct_1')).toBeNull()

    expect(sanitizeProxyForStorage(null)).toEqual({ proxyUrl: null, auth: null, hasCredential: false })
    expect(() => sanitizeProxyForStorage('socks5://u:p@127.0.0.1:1080')).toThrow(/SOCKS/)
  })
})
