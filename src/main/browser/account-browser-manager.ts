import { createHash, randomUUID } from 'node:crypto'
import { app, net, session, WebContentsView, type BrowserWindow } from 'electron'
import type { AccountTrack, BrowserBounds, BrowserViewState, Platform } from '@shared/contracts'
import { normalizeHttpUrl } from '@shared/landing-url'
import { IPC_CHANNELS } from '@shared/ipc'
import type {
  BrowserProxyStatus,
  NavigationReceipt
} from '../../shared/browser-harness'
import { isElectronDebuggerAttached } from './cdp-lease'
import {
  installBrowserSessionPolicy,
  installWebContentsNavigationPolicy,
  type BrowserSessionPolicyHandle
} from './session-policy'
import {
  applyWebRtcPolicy,
  installSystemWebRtcReverifyListeners,
  type WebRtcPolicy
} from './webrtc-policy'

interface ManagedAccountView {
  accountTrackId: string
  partitionId: string
  platform: Platform
  view: WebContentsView
  proxySourceUrl: string | null
  proxyApplied: string | null
  webrtcPolicy: WebRtcPolicy
  lastUsedAt: number
  hasLoadedInitialUrl: boolean
  isAttachedToWindow: boolean
  proxyStatus: BrowserProxyStatus
  lastNavigation: NavigationReceipt | null
  sessionPolicy?: BrowserSessionPolicyHandle
  uninstallWebContentsPolicy?: () => void
}

export interface ParsedProxyConfig {
  proxyRules: string | null
  auth: { username: string; password: string } | null
}

export interface ProxyAuthGrant {
  username: string
  password: string
  host: string | null
  port: string | null
}

interface AccountLeaseRecord {
  leaseId: string
  accountTrackId: string
  expiresAt: number
}

function probeViaSession(
  sess: Electron.Session,
  probeUrl: string,
  timeoutMs: number
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let finished = false
    let request: Electron.ClientRequest | null = null
    const timer = setTimeout(() => {
      try { request?.abort() } catch { /* ignore */ }
      finish({ ok: false, error: 'PROXY_VERIFY_TIMEOUT' })
    }, timeoutMs)
    const finish = (result: { ok: boolean; error?: string }): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(result)
    }
    try {
      request = net.request({
        url: probeUrl,
        method: 'HEAD',
        session: sess,
        useSessionCookies: false,
        credentials: 'omit'
      })
      request.on('response', (response) => {
        const ok = response.statusCode >= 200 && response.statusCode < 400
        try { response.on('data', () => undefined) } catch { /* ignore */ }
        finish(ok ? { ok } : { ok, error: `PROXY_PROBE_HTTP_${response.statusCode}` })
      })
      request.on('error', (error) => finish({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      request.end()
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })
}

const DEFAULT_MAX_ACTIVE_VIEWS = 4
const ACCOUNT_NAVIGATION_TIMEOUT_MS = 30_000
const SOCKS_SCHEMES = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function parseAndValidateProxy(rawProxyUrl: string | null): ParsedProxyConfig {
  if (!rawProxyUrl || rawProxyUrl.trim().length === 0) {
    return { proxyRules: null, auth: null }
  }

  const trimmed = rawProxyUrl.trim()
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  const urlToParse = hasScheme ? trimmed : `http://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(urlToParse)
  } catch {
    throw new Error(`代理地址格式无效: ${trimmed}`)
  }

  const protocol = parsed.protocol.toLowerCase()
  const hasCredentials = Boolean(parsed.username || parsed.password)

  if (SOCKS_SCHEMES.has(protocol) && hasCredentials) {
    throw new Error(
      'Chromium/Electron 原生不支持带用户名密码的 SOCKS 代理，请改用 HTTP(S) 代理或配置本地无鉴权转发端口'
    )
  }

  if ((protocol === 'http:' || protocol === 'https:') && hasCredentials) {
    const username = safeDecodeURIComponent(parsed.username)
    const password = safeDecodeURIComponent(parsed.password)
    const proxyRules = `${protocol}//${parsed.host}`
    return {
      proxyRules,
      auth: { username, password }
    }
  }

  return { proxyRules: trimmed, auth: null }
}

function getDefaultLandingUrl(account: { platform: Platform; landingUrlOverride?: string | null }): string {
  const override = account.landingUrlOverride?.trim()
  if (override) return normalizeHttpUrl(override)
  // These two URLs are the previous behavior. They are not newly verified,
  // and TikTok's default page is still an open product choice.
  if (account.platform === 'youtube_shorts') return 'https://studio.youtube.com'
  if (account.platform === 'tiktok') return 'https://seller-id.tiktok.com'
  return 'about:blank'
}

// The embedded account view must never load privileged schemes: file:// would
// turn (navigate + captureScreenshot) into a local-file read primitive for the
// renderer, and javascript:/data: URLs have no legitimate use here.
const ALLOWED_BROWSER_SCHEMES = new Set(['http:', 'https:', 'about:'])

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return 'about:blank'
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const scheme = trimmed.slice(0, trimmed.indexOf(':') + 1).toLowerCase()
    if (!ALLOWED_BROWSER_SCHEMES.has(scheme)) {
      throw new Error(`不支持的 URL 协议 "${scheme}"，仅允许 http/https`)
    }
    return trimmed
  }
  return `https://${trimmed}`
}

function sanitizeBounds(bounds: BrowserBounds): Electron.Rectangle {
  return {
    x: Math.max(0, Math.round(bounds.x)),
    y: Math.max(0, Math.round(bounds.y)),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height))
  }
}

export class AccountBrowserManager {
  private readonly maxActiveViews: number
  private readonly views = new Map<string, ManagedAccountView>()
  private readonly proxyAuthByPartition = new Map<string, ProxyAuthGrant>()
  private readonly disposeWebRtcListeners: () => void
  private readonly onAppLogin: (
    event: Electron.Event,
    webContents: Electron.WebContents,
    authenticationResponseDetails: Electron.AuthenticationResponseDetails,
    authInfo: Electron.AuthInfo,
    callback: (username?: string, password?: string) => void
  ) => void

  private attachGeneration = 0
  private intendedAccountId: string | null = null
  private destroyed = false
  private activeAccountId: string | null = null
  private activeWindow: BrowserWindow | null = null
  private lastBounds: BrowserBounds | null = null
  private readonly resolveProxyAuth?: (account: AccountTrack) => { username: string; password: string } | null
  /** Task-level locks: a leased account view is never evicted by the UI LRU. */
  private readonly leases = new Map<string, AccountLeaseRecord>()

  constructor(
    maxActiveViews = DEFAULT_MAX_ACTIVE_VIEWS,
    options?: { resolveProxyAuth?: (account: AccountTrack) => { username: string; password: string } | null }
  ) {
    this.resolveProxyAuth = options?.resolveProxyAuth
    this.maxActiveViews = Math.max(1, maxActiveViews)
    this.disposeWebRtcListeners = installSystemWebRtcReverifyListeners(() => {
      this.reverifyAllWebRtcPolicies()
    })

    this.onAppLogin = (event, webContents, _details, authInfo, callback) => {
      if (!authInfo?.isProxy || !webContents || webContents.isDestroyed()) {
        return
      }
      for (const [partitionId, creds] of this.proxyAuthByPartition.entries()) {
        if (session.fromPartition(partitionId) === webContents.session) {
          // Authorize only the proxy host/port this credential was attached to.
          if (creds.host && authInfo.host && creds.host.toLowerCase() !== String(authInfo.host).toLowerCase()) {
            continue
          }
          if (creds.port && authInfo.port && String(creds.port) !== String(authInfo.port)) {
            continue
          }
          event.preventDefault()
          callback(creds.username, creds.password)
          return
        }
      }
    }
    app.on('login', this.onAppLogin)
  }

  async attach(
    win: BrowserWindow,
    account: AccountTrack,
    bounds: BrowserBounds,
    initialUrl?: string
  ): Promise<BrowserViewState> {
    this.attachGeneration += 1
    const gen = this.attachGeneration
    this.intendedAccountId = account.id

    this.activeWindow = win
    this.lastBounds = bounds

    let entry = this.views.get(account.id)
    if (entry && entry.view.webContents.isDestroyed()) {
      this.views.delete(account.id)
      entry = undefined
    }

    if (!entry) {
      this.evictIfNeeded(account.id)
      entry = await this.createManagedView(account)
      if (gen !== this.attachGeneration || win.isDestroyed()) {
        const state = this.buildState(entry)
        if (this.destroyed || this.views.has(account.id) || win.isDestroyed()) {
          this.destroyEntry(entry)
        } else {
          this.views.set(account.id, entry)
          this.detachIfSuperseded(win, entry, account.id)
        }
        return state
      }
      // A concurrent attach for the same account (double-click, StrictMode
      // double-invoke) may have placed its view first while this one awaited
      // createManagedView. Destroy this duplicate instead of overwriting and
      // leaking the other entry's webContents + listeners.
      const existingEntry = this.views.get(account.id)
      if (existingEntry) {
        this.destroyEntry(entry)
        entry = existingEntry
      } else {
        this.views.set(account.id, entry)
      }
    } else {
      const normalizedProxy = account.proxyUrl?.trim() || null
      if (entry.proxySourceUrl !== normalizedProxy) {
        entry.proxyApplied = await this.applySessionProxy(
          entry.partitionId,
          normalizedProxy,
          this.resolveProxyAuth?.(account) ?? null
        )
        entry.proxySourceUrl = normalizedProxy
        entry.proxyStatus = this.nextProxyStatus(normalizedProxy, entry.proxyApplied)
        if (gen !== this.attachGeneration || win.isDestroyed()) {
          this.detachIfSuperseded(win, entry, account.id)
          return this.buildState(entry)
        }
      }
      entry.webrtcPolicy = applyWebRtcPolicy(entry.view.webContents, Boolean(entry.proxyApplied))
    }

    entry.lastUsedAt = Date.now()

    // Detach any previously active view from this window
    if (this.activeAccountId && this.activeAccountId !== account.id) {
      const prev = this.views.get(this.activeAccountId)
      if (prev && prev.isAttachedToWindow) {
        this.detachFromWindow(win, prev)
      }
    }

    if (!entry.isAttachedToWindow && !win.isDestroyed()) {
      win.contentView.addChildView(entry.view)
      entry.isAttachedToWindow = true
    }

    entry.view.setBounds(sanitizeBounds(bounds))
    this.activeAccountId = account.id

    const trimmedInitial = initialUrl?.trim()
    if (trimmedInitial) {
      const receipt = await this.loadUrlSafe(entry, normalizeUrl(trimmedInitial))
      entry.hasLoadedInitialUrl = receipt.status === 'loaded'
      if (gen !== this.attachGeneration || win.isDestroyed()) {
        this.detachIfSuperseded(win, entry, account.id)
        return this.buildState(entry)
      }
    } else if (!entry.hasLoadedInitialUrl) {
      const receipt = await this.loadUrlSafe(entry, getDefaultLandingUrl(account))
      entry.hasLoadedInitialUrl = receipt.status === 'loaded'
      if (gen !== this.attachGeneration || win.isDestroyed()) {
        this.detachIfSuperseded(win, entry, account.id)
        return this.buildState(entry)
      }
    }

    const state = this.buildState(entry)
    this.emitState(state)
    return state
  }

  hide(win: BrowserWindow): void {
    this.attachGeneration += 1
    this.intendedAccountId = null

    const targetWin = !win.isDestroyed() ? win : this.activeWindow
    if (this.activeAccountId) {
      const current = this.views.get(this.activeAccountId)
      if (current && current.isAttachedToWindow && targetWin && !targetWin.isDestroyed()) {
        this.detachFromWindow(targetWin, current)
      }
      this.activeAccountId = null
    }
  }

  resize(bounds: BrowserBounds): void {
    this.lastBounds = bounds
    if (!this.activeAccountId) {
      return
    }
    const current = this.views.get(this.activeAccountId)
    if (!current || current.view.webContents.isDestroyed() || !current.isAttachedToWindow) {
      return
    }
    current.view.setBounds(sanitizeBounds(bounds))
  }

  async navigate(accountTrackId: string, url: string): Promise<BrowserViewState> {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`No active browser view found for account "${accountTrackId}"`)
    }

    entry.lastUsedAt = Date.now()
    const receipt = await this.loadUrlSafe(entry, normalizeUrl(url))
    if (receipt.status === 'loaded') entry.hasLoadedInitialUrl = true

    const state = this.buildState(entry)
    this.emitState(state)
    return state
  }

  goBack(accountTrackId: string): void {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return
    }
    entry.lastUsedAt = Date.now()
    if (entry.view.webContents.navigationHistory.canGoBack()) {
      entry.view.webContents.navigationHistory.goBack()
    }
  }

  reload(accountTrackId: string): void {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return
    }
    entry.lastUsedAt = Date.now()
    entry.view.webContents.reload()
  }

  getState(accountTrackId: string): BrowserViewState | null {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return null
    }
    return this.buildState(entry)
  }

  async captureScreenshot(accountTrackId: string): Promise<string | null> {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return null
    }
    entry.lastUsedAt = Date.now()
    const image = await entry.view.webContents.capturePage()
    return image.toDataURL()
  }

  async updateProxy(
    accountTrackId: string,
    partitionId: string,
    proxyUrl: string | null,
    auth?: { username: string; password: string } | null
  ): Promise<void> {
    const normalizedProxy = proxyUrl?.trim() || null
    const applied = await this.applySessionProxy(partitionId, normalizedProxy, auth ?? null)

    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return
    }

    entry.proxySourceUrl = normalizedProxy
    entry.proxyApplied = applied
    entry.proxyStatus = this.nextProxyStatus(normalizedProxy, applied)
    entry.webrtcPolicy = applyWebRtcPolicy(entry.view.webContents, Boolean(applied))
    this.emitState(this.buildState(entry))
  }

  /**
   * Actually exercise the configured network path. setProxy only changes config;
   * only a successful request marks the proxy as verified. Any failure is shown
   * as failed and is never silently treated as connected.
   */
  async verifyProxyConnectivity(
    accountTrackId: string,
    options?: { probeUrl?: string; timeoutMs?: number }
  ): Promise<BrowserViewState | null> {
    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) return null
    const updatedAt = new Date().toISOString()
    if (!entry.proxyStatus.configured) {
      entry.proxyStatus = { ...entry.proxyStatus, state: 'direct', verifiedAt: null, lastError: null, updatedAt }
      this.emitState(this.buildState(entry))
      return this.buildState(entry)
    }
    const probeUrl = options?.probeUrl ?? 'https://www.gstatic.com/generate_204'
    const timeoutMs = Math.max(500, options?.timeoutMs ?? 8_000)
    const sess = entry.view.webContents.session as Electron.Session
    let verifyError: string | null = null
    try {
      if (typeof sess.resolveProxy === 'function') {
        const routing = await sess.resolveProxy(probeUrl)
        if (entry.proxyApplied && !/\b(PROXY|HTTPS|SOCKS)\b/i.test(routing)) {
          verifyError = 'PROXY_ROUTE_NOT_APPLIED'
        }
      }
      if (!verifyError) {
        const probe = await probeViaSession(sess, probeUrl, timeoutMs)
        if (!probe.ok) verifyError = probe.error ?? 'PROXY_VERIFY_FAILED'
      }
    } catch (error) {
      verifyError = error instanceof Error ? error.message : String(error)
    }
    entry.proxyStatus = verifyError
      ? { ...entry.proxyStatus, state: 'failed', lastError: verifyError, updatedAt, verifiedAt: null }
      : { ...entry.proxyStatus, state: 'verified', lastError: null, updatedAt, verifiedAt: updatedAt }
    entry.webrtcPolicy = applyWebRtcPolicy(entry.view.webContents, Boolean(entry.proxyApplied))
    this.emitState(this.buildState(entry))
    return this.buildState(entry)
  }

  destroyAll(): void {
    this.attachGeneration += 1
    this.intendedAccountId = null
    this.destroyed = true

    app.removeListener('login', this.onAppLogin)
    this.proxyAuthByPartition.clear()
    this.disposeWebRtcListeners()

    for (const entry of this.views.values()) {
      this.destroyEntry(entry)
    }

    this.views.clear()
    this.leases.clear()
    this.activeAccountId = null
    this.activeWindow = null
    this.lastBounds = null
  }

  private async applySessionProxy(
    partitionId: string,
    proxyUrl: string | null,
    authOverride: { username: string; password: string } | null = null
  ): Promise<string | null> {
    const parsed = parseAndValidateProxy(proxyUrl)
    const auth = parsed.auth ?? authOverride
    const sess = session.fromPartition(partitionId)

    if (parsed.proxyRules) {
      if (auth) {
        const proxyUrlObject = new URL(parsed.proxyRules)
        this.proxyAuthByPartition.set(partitionId, {
          username: auth.username,
          password: auth.password,
          host: proxyUrlObject.hostname,
          port: proxyUrlObject.port || null
        })
      } else {
        this.proxyAuthByPartition.delete(partitionId)
      }
      await sess.setProxy({ proxyRules: parsed.proxyRules })
    } else {
      this.proxyAuthByPartition.delete(partitionId)
      await sess.setProxy({ mode: 'direct' })
    }

    return parsed.proxyRules
  }

  private detachIfSuperseded(
    win: BrowserWindow,
    entry: ManagedAccountView,
    accountId: string
  ): void {
    if (entry.isAttachedToWindow && (this.intendedAccountId !== accountId || win.isDestroyed())) {
      this.detachFromWindow(win, entry)
      if (this.activeAccountId === accountId) {
        this.activeAccountId = null
      }
    }
  }

  private async createManagedView(account: AccountTrack): Promise<ManagedAccountView> {
    const sess = session.fromPartition(account.partitionId)

    const proxySourceUrl = account.proxyUrl?.trim() || null
    const proxyApplied = await this.applySessionProxy(
      account.partitionId,
      proxySourceUrl,
      this.resolveProxyAuth?.(account) ?? null
    )

    const view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    const webrtcPolicy = applyWebRtcPolicy(view.webContents, Boolean(proxyApplied))

    const entry: ManagedAccountView = {
      accountTrackId: account.id,
      partitionId: account.partitionId,
      platform: account.platform,
      view,
      proxySourceUrl,
      proxyApplied,
      webrtcPolicy,
      lastUsedAt: Date.now(),
      hasLoadedInitialUrl: false,
      isAttachedToWindow: false,
      proxyStatus: this.nextProxyStatus(proxySourceUrl, proxyApplied),
      lastNavigation: null
    }

    // Default-deny permission/request policy for this remote account Session.
    entry.sessionPolicy = installBrowserSessionPolicy({
      session: sess,
      kind: 'account',
      onBlock: (block) => this.recordPolicyBlock(entry, block.code, block.url, block.reason, block.at)
    })
    // Main-frame navigation/redirect/popup and <webview> guard for this view.
    // Popups stay in the same isolated account view (historical manual flow).
    entry.uninstallWebContentsPolicy = installWebContentsNavigationPolicy(view.webContents, {
      kind: 'account',
      onAccountWindowOpen: (url) => { void this.loadUrlSafe(entry, url) },
      onBlock: (block) => this.recordPolicyBlock(entry, block.code, block.url, block.reason, block.at)
    })

    const pushCurrentState = (): void => {
      if (!view.webContents.isDestroyed()) {
        this.emitState(this.buildState(entry))
      }
    }

    view.webContents.on('did-start-loading', pushCurrentState)
    view.webContents.on('did-stop-loading', pushCurrentState)
    view.webContents.on('did-navigate', pushCurrentState)
    view.webContents.on('did-navigate-in-page', pushCurrentState)
    view.webContents.on('page-title-updated', pushCurrentState)
    view.webContents.on('did-fail-load', pushCurrentState)

    if (this.lastBounds) {
      view.setBounds(sanitizeBounds(this.lastBounds))
    }

    return entry
  }

  private evictIfNeeded(incomingAccountId: string): void {
    while (this.views.size >= this.maxActiveViews) {
      let oldest: ManagedAccountView | null = null
      for (const candidate of this.views.values()) {
        if (candidate.accountTrackId === incomingAccountId) {
          continue
        }
        if (this.hasActiveLease(candidate.accountTrackId)) {
          continue
        }
        if (candidate.accountTrackId === this.activeAccountId && this.views.size > 1) {
          continue
        }
        if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) {
          oldest = candidate
        }
      }

      if (!oldest) {
        break
      }

      this.views.delete(oldest.accountTrackId)
      if (this.activeAccountId === oldest.accountTrackId) {
        this.activeAccountId = null
      }
      this.destroyEntry(oldest)
    }
  }

  private detachFromWindow(win: BrowserWindow, entry: ManagedAccountView): void {
    try {
      if (!win.isDestroyed()) {
        win.contentView.removeChildView(entry.view)
      }
    } catch {
      // View may already be detached
    }
    entry.isAttachedToWindow = false
  }

  private destroyEntry(entry: ManagedAccountView): void {
    if (this.activeWindow && entry.isAttachedToWindow) {
      this.detachFromWindow(this.activeWindow, entry)
    }
    try {
      entry.uninstallWebContentsPolicy?.()
    } catch {
      // ignore cleanup errors during teardown
    }
    try {
      entry.sessionPolicy?.uninstall()
    } catch {
      // ignore cleanup errors during teardown
    }
    if (!entry.view.webContents.isDestroyed()) {
      try {
        entry.view.webContents.close()
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  private reverifyAllWebRtcPolicies(): void {
    for (const entry of this.views.values()) {
      if (entry.view.webContents.isDestroyed()) {
        continue
      }
      entry.webrtcPolicy = applyWebRtcPolicy(entry.view.webContents, Boolean(entry.proxyApplied))
    }
  }

  private async loadUrlSafe(entry: ManagedAccountView, url: string): Promise<NavigationReceipt> {
    const wc = entry.view.webContents
    const requestId = `bnav_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const startedAt = Date.now()
    if (wc.isDestroyed()) {
      const receipt: NavigationReceipt = {
        requestId, sessionId: entry.partitionId, status: 'failed', requestedUrl: url,
        capturedAt: new Date().toISOString(), errorCode: 'WEBCONTENTS_DESTROYED',
        reason: '浏览器视图已销毁，无法导航'
      }
      entry.lastNavigation = receipt
      return receipt
    }
    entry.lastNavigation = null
    let timeoutHandle: NodeJS.Timeout | undefined
    const result = await new Promise<{ status: NavigationReceipt['status']; errorCode?: string; reason?: string }>((resolve) => {
      let settled = false
      const finish = (value: { status: NavigationReceipt['status']; errorCode?: string; reason?: string }): void => {
        if (settled) return
        settled = true
        if (timeoutHandle) clearTimeout(timeoutHandle)
        resolve(value)
      }
      timeoutHandle = setTimeout(() => {
        try { wc.stop() } catch { /* ignore */ }
        finish({ status: 'failed', errorCode: 'NAVIGATION_TIMEOUT', reason: '页面加载超时，已停止导航' })
      }, ACCOUNT_NAVIGATION_TIMEOUT_MS)
      Promise.resolve(wc.loadURL(url)).then(
        () => finish({ status: 'loaded' }),
        (err) => {
          const blocked = entry.lastNavigation?.status === 'blocked' && Date.parse(entry.lastNavigation.capturedAt) >= startedAt
            ? entry.lastNavigation
            : null
          if (blocked) {
            finish({ status: 'blocked', errorCode: blocked.errorCode, reason: blocked.reason })
            return
          }
          const code = (err as { code?: string } | null)?.code ?? 'NAVIGATION_ERROR'
          if (code === 'ERR_ABORTED' || code.includes('ABORTED')) {
            finish({ status: 'cancelled', errorCode: code, reason: '导航被中断或取消，未确认加载成功' })
            return
          }
          finish({ status: 'failed', errorCode: code, reason: `页面加载失败：${err instanceof Error ? err.message : String(err)}` })
        }
      )
    })
    const receipt: NavigationReceipt = {
      requestId, sessionId: entry.partitionId, status: result.status, requestedUrl: url,
      capturedAt: new Date().toISOString(),
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.reason ? { reason: result.reason } : {})
    }
    if (result.status === 'loaded') {
      try {
        receipt.finalUrl = wc.getURL() || url
        receipt.pageRevision = createHash('sha256')
          .update(`${receipt.finalUrl}\n${wc.getTitle()}\n${Date.now()}\n${Math.random()}`)
          .digest('hex').slice(0, 24)
      } catch {
        receipt.status = 'failed'
        receipt.errorCode = 'PAGE_STATE_UNAVAILABLE'
        receipt.reason = '页面已返回但无法读取最终 URL，不能确认加载成功'
      }
    }
    if (result.status === 'failed' && result.errorCode !== 'NAVIGATION_TIMEOUT') {
      console.warn(`[browser] loadURL failed for ${entry.accountTrackId} (${url})`, receipt.errorCode, receipt.reason)
    }
    entry.lastNavigation = receipt
    if (receipt.status !== 'loaded') entry.hasLoadedInitialUrl = false
    return receipt
  }

  private buildState(entry: ManagedAccountView): BrowserViewState {
    const wc = entry.view.webContents
    if (wc.isDestroyed()) {
      return {
        accountTrackId: entry.accountTrackId,
        partitionId: entry.partitionId,
        url: '',
        title: '',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        proxyApplied: entry.proxyApplied,
        webrtcPolicy: entry.webrtcPolicy,
        cdpAttached: false,
        navigation: entry.lastNavigation,
        proxyStatus: entry.proxyStatus
      }
    }
    return {
      accountTrackId: entry.accountTrackId,
      partitionId: entry.partitionId,
      url: wc.getURL(),
      title: wc.getTitle(),
      isLoading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      proxyApplied: entry.proxyApplied,
      webrtcPolicy: entry.webrtcPolicy,
      cdpAttached: isElectronDebuggerAttached(wc),
      navigation: entry.lastNavigation,
      proxyStatus: entry.proxyStatus
    }
  }

  private emitState(state: BrowserViewState): void {
    const win = this.activeWindow
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      return
    }
    win.webContents.send(IPC_CHANNELS.EVENT_BROWSER_STATE, state)
  }

  // ---------------------------------------------------------------------
  // Proxy state, account leases (kept separate from the UI-visible view)
  // ---------------------------------------------------------------------

  private nextProxyStatus(proxyUrl: string | null, applied: string | null): BrowserProxyStatus {
    const configured = Boolean(proxyUrl && proxyUrl.trim())
    return {
      configured,
      state: configured ? (applied ? 'applied' : 'configured') : 'direct',
      proxyRules: applied,
      updatedAt: new Date().toISOString(),
      verifiedAt: null,
      lastError: null
    }
  }

  private recordPolicyBlock(entry: ManagedAccountView, code: string, url: string, reason: string, at: string): void {
    console.warn(`[browser] blocked ${code} ${url || ''}: ${reason}`)
    if (!url || code === 'PERMISSION_DENIED' || code === 'DOWNLOAD_BLOCKED' || code === 'WEBVIEW_BLOCKED') return
    entry.lastNavigation = {
      requestId: `bpolicy_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      sessionId: entry.partitionId,
      status: 'blocked',
      requestedUrl: url,
      capturedAt: at,
      errorCode: code,
      reason
    }
    this.emitState(this.buildState(entry))
  }

  /** Task-level lock: while held, LRU never evicts this account view. */
  acquireLease(accountTrackId: string, ttlMs = 30 * 60_000): { leaseId: string; accountTrackId: string; expiresAt: string } {
    if (!this.views.has(accountTrackId)) {
      throw new Error(`No active browser view found for account "${accountTrackId}"`)
    }
    this.pruneLeases()
    const leaseId = `ale_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const expiresAt = Date.now() + Math.max(1_000, ttlMs)
    this.leases.set(leaseId, { leaseId, accountTrackId, expiresAt })
    return { leaseId, accountTrackId, expiresAt: new Date(expiresAt).toISOString() }
  }

  releaseLease(leaseId: string): { leaseId: string; released: boolean; alreadyReleased: boolean } {
    const lease = this.leases.get(leaseId)
    if (!lease) return { leaseId, released: false, alreadyReleased: true }
    this.leases.delete(leaseId)
    return { leaseId, released: true, alreadyReleased: false }
  }

  hasActiveLease(accountTrackId: string): boolean {
    this.pruneLeases()
    for (const lease of this.leases.values()) {
      if (lease.accountTrackId === accountTrackId) return true
    }
    return false
  }

  private pruneLeases(): void {
    const now = Date.now()
    for (const [leaseId, lease] of this.leases.entries()) {
      if (lease.expiresAt <= now) this.leases.delete(leaseId)
    }
  }
}
