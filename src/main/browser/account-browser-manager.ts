import { app, session, WebContentsView, type BrowserWindow } from 'electron'
import type { AccountTrack, BrowserBounds, BrowserViewState, Platform } from '@shared/contracts'
import { normalizeHttpUrl } from '@shared/landing-url'
import { IPC_CHANNELS } from '@shared/ipc'
import { isElectronDebuggerAttached } from './cdp-lease'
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
}

export interface ParsedProxyConfig {
  proxyRules: string | null
  auth: { username: string; password: string } | null
}

const DEFAULT_MAX_ACTIVE_VIEWS = 4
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

function buildCleanChromeUserAgent(rawUa: string): string {
  const escapedAppName = app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return rawUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(new RegExp(`\\s*${escapedAppName}\\/[^\\s]+`, 'gi'), '')
    .replace(/\s*tk-money-ade\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export class AccountBrowserManager {
  private readonly maxActiveViews: number
  private readonly views = new Map<string, ManagedAccountView>()
  private readonly proxyAuthByPartition = new Map<string, { username: string; password: string }>()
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

  constructor(maxActiveViews = DEFAULT_MAX_ACTIVE_VIEWS) {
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
        entry.proxyApplied = await this.applySessionProxy(entry.partitionId, normalizedProxy)
        entry.proxySourceUrl = normalizedProxy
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
      await this.loadUrlSafe(entry, normalizeUrl(trimmedInitial))
      entry.hasLoadedInitialUrl = true
      if (gen !== this.attachGeneration || win.isDestroyed()) {
        this.detachIfSuperseded(win, entry, account.id)
        return this.buildState(entry)
      }
    } else if (!entry.hasLoadedInitialUrl) {
      await this.loadUrlSafe(entry, getDefaultLandingUrl(account))
      entry.hasLoadedInitialUrl = true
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
    await this.loadUrlSafe(entry, normalizeUrl(url))
    entry.hasLoadedInitialUrl = true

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
    proxyUrl: string | null
  ): Promise<void> {
    const normalizedProxy = proxyUrl?.trim() || null
    const applied = await this.applySessionProxy(partitionId, normalizedProxy)

    const entry = this.views.get(accountTrackId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      return
    }

    entry.proxySourceUrl = normalizedProxy
    entry.proxyApplied = applied
    entry.webrtcPolicy = applyWebRtcPolicy(entry.view.webContents, Boolean(applied))
    this.emitState(this.buildState(entry))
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
    this.activeAccountId = null
    this.activeWindow = null
    this.lastBounds = null
  }

  private async applySessionProxy(
    partitionId: string,
    proxyUrl: string | null
  ): Promise<string | null> {
    const parsed = parseAndValidateProxy(proxyUrl)
    const sess = session.fromPartition(partitionId)

    if (parsed.proxyRules) {
      if (parsed.auth) {
        this.proxyAuthByPartition.set(partitionId, parsed.auth)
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

    const cleanUa = buildCleanChromeUserAgent(sess.getUserAgent())
    if (cleanUa) {
      sess.setUserAgent(cleanUa)
    }

    const proxySourceUrl = account.proxyUrl?.trim() || null
    const proxyApplied = await this.applySessionProxy(account.partitionId, proxySourceUrl)

    const view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    if (cleanUa) {
      view.webContents.setUserAgent(cleanUa)
    }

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
      isAttachedToWindow: false
    }

    // Keep popups inside the same isolated account view
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (url && /^https?:\/\//i.test(url)) {
        void this.loadUrlSafe(entry, url)
      }
      return { action: 'deny' }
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

  private async loadUrlSafe(entry: ManagedAccountView, url: string): Promise<void> {
    if (entry.view.webContents.isDestroyed()) {
      return
    }
    try {
      await entry.view.webContents.loadURL(url)
    } catch (err) {
      const code = (err as { code?: string } | null)?.code
      // ERR_ABORTED (-3) is expected when a redirect or subsequent navigation interrupts loadURL
      if (code !== 'ERR_ABORTED') {
        console.warn(`[browser] loadURL failed for ${entry.accountTrackId} (${url}):`, err)
      }
    }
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
        cdpAttached: false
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
      cdpAttached: isElectronDebuggerAttached(wc)
    }
  }

  private emitState(state: BrowserViewState): void {
    const win = this.activeWindow
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      return
    }
    win.webContents.send(IPC_CHANNELS.EVENT_BROWSER_STATE, state)
  }
}
