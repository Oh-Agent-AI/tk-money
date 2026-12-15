import type { Session, WebContents } from 'electron'
import { isPrivateBrowserHost, normalizeBrowserUrl } from '../../shared/browser-harness'

export interface BrowserPolicyBlock {
  code: string
  url: string
  reason: string
  at: string
  kind: 'account' | 'research'
}

export interface BrowserSessionPolicyOptions {
  session: Session
  kind: 'account' | 'research'
  /** Required for research sessions. Main-frame navigation is confined to these origins. */
  allowedOrigins?: readonly string[] | null
  /** Only set by an explicit, isolated test harness. Never set from planner/model output. */
  allowPrivateOrigins?: boolean
  onBlock?: (block: BrowserPolicyBlock) => void
}

export interface BrowserSessionPolicyHandle {
  uninstall(): void
}

const ALLOWED_ACCOUNT_SCHEMES = new Set(['http:', 'https:', 'about:'])
const REQUEST_FILTER = { urls: ['*://*/*', 'ws://*/*', 'wss://*/*'] }

function nowIso(): string {
  return new Date().toISOString()
}

function schemeOf(url: string): string {
  try {
    return new URL(url).protocol
  } catch {
    return ''
  }
}

/** Account-mode navigations keep the historical protocol guard (http/https/about:blank). */
export function isAllowedAccountNavigationUrl(rawUrl: string): boolean {
  if (rawUrl === 'about:blank') return true
  const scheme = schemeOf(rawUrl)
  return ALLOWED_ACCOUNT_SCHEMES.has(scheme)
}

export type ResearchUrlDecision =
  | { allowed: true }
  | { allowed: false; code: string; reason: string }

export function checkResearchRequestUrl(
  rawUrl: string,
  options: { allowedOrigins: readonly string[]; isMainFrame: boolean; allowPrivateOrigins?: boolean }
): ResearchUrlDecision {
  const normalized = normalizeBrowserUrl(rawUrl)
  if (!normalized.ok) {
    return { allowed: false, code: normalized.errorCode, reason: normalized.reason }
  }
  if (options.isMainFrame && !options.allowedOrigins.includes(normalized.origin)) {
    return {
      allowed: false,
      code: 'ORIGIN_NOT_ALLOWED',
      reason: `目标 origin ${normalized.origin} 不在本次授权范围内`
    }
  }
  if (!options.allowPrivateOrigins) {
    const host = new URL(normalized.url).hostname
    if (isPrivateBrowserHost(host)) {
      return {
        allowed: false,
        code: 'PRIVATE_ADDRESS_BLOCKED',
        reason: `目标主机 ${host} 属于环回/内网地址，匿名研究 Grant 不允许访问`
      }
    }
  }
  return { allowed: true }
}

function recordBlock(options: BrowserSessionPolicyOptions, block: BrowserPolicyBlock): void {
  try {
    options.onBlock?.(block)
  } catch {
    // Policy reporting must never throw inside Electron's request pipeline.
  }
}

/**
 * Installs the default-deny permission, request, redirect and download policy for
 * a remote browsing Session. Every call is defensive about the Electron mock in
 * unit tests (which exposes only the proxy-related Session APIs).
 */
export function installBrowserSessionPolicy(
  options: BrowserSessionPolicyOptions
): BrowserSessionPolicyHandle {
  const { session: sess, kind } = options
  const allowedOrigins = options.allowedOrigins ?? []
  const anySession = sess as unknown as Record<string, unknown>

  if (typeof anySession.setPermissionRequestHandler === 'function') {
    ;(sess as Session).setPermissionRequestHandler((_wc, permission, callback) => {
      recordBlock(options, {
        code: 'PERMISSION_DENIED',
        url: '',
        reason: `远程页面权限请求默认拒绝: ${String(permission)}`,
        at: nowIso(),
        kind
      })
      callback(false)
    })
  }
  if (typeof anySession.setPermissionCheckHandler === 'function') {
    ;(sess as Session).setPermissionCheckHandler(() => false)
  }
  if (typeof anySession.setDevicePermissionHandler === 'function') {
    ;(sess as Session).setDevicePermissionHandler(() => false)
  }

  const onWillDownload = (event: Electron.Event): void => {
    event.preventDefault()
    recordBlock(options, {
      code: 'DOWNLOAD_BLOCKED',
      url: '',
      reason: '远程页面下载请求默认拒绝（未授权文件写入）',
      at: nowIso(),
      kind
    })
  }
  ;(sess as unknown as { on?: (event: string, listener: (...args: unknown[]) => void) => void }).on?.(
    'will-download',
    onWillDownload as (...args: unknown[]) => void
  )

  const webRequest = (sess as unknown as { webRequest?: Electron.WebRequest }).webRequest
  if (webRequest && typeof webRequest.onBeforeRequest === 'function') {
    webRequest.onBeforeRequest(REQUEST_FILTER, (details, callback) => {
      const url = details.url
      if (kind === 'research') {
        const isMainFrame = details.resourceType === 'mainFrame'
        const decision = checkResearchRequestUrl(url, {
          allowedOrigins,
          isMainFrame,
          allowPrivateOrigins: options.allowPrivateOrigins === true
        })
        if (!decision.allowed) {
          recordBlock(options, {
            code: decision.code,
            url,
            reason: decision.reason,
            at: nowIso(),
            kind
          })
          callback({ cancel: true })
          return
        }
        callback({})
        return
      }
      // Account sessions: only http(s)/ws network traffic. Local file access and
      // privileged schemes are denied at the session boundary as well as navigation.
      const scheme = schemeOf(url)
      if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ws:' && scheme !== 'wss:') {
        recordBlock(options, {
          code: 'URL_SCHEME_BLOCKED',
          url,
          reason: `未授权协议被 Session 请求策略阻断: ${scheme}`,
          at: nowIso(),
          kind
        })
        callback({ cancel: true })
        return
      }
      callback({})
    })
  }

  let uninstalled = false
  return {
    uninstall: () => {
      if (uninstalled) return
      uninstalled = true
      try {
        if (typeof anySession.setPermissionRequestHandler === 'function') {
          ;(sess as Session).setPermissionRequestHandler(null)
        }
        if (typeof anySession.setPermissionCheckHandler === 'function') {
          ;(sess as Session).setPermissionCheckHandler(null)
        }
        if (typeof anySession.setDevicePermissionHandler === 'function') {
          ;(sess as Session).setDevicePermissionHandler(null)
        }
        ;(sess as unknown as { removeListener?: (event: string, listener: (...args: unknown[]) => void) => void })
          .removeListener?.('will-download', onWillDownload as (...args: unknown[]) => void)
        if (webRequest && typeof webRequest.onBeforeRequest === 'function') {
          webRequest.onBeforeRequest(null)
        }
      } catch {
        // Best-effort cleanup during teardown.
      }
    }
  }
}

export interface WebContentsPolicyOptions {
  kind: 'account' | 'research'
  allowedOrigins?: readonly string[] | null
  allowPrivateOrigins?: boolean
  onBlock?: (block: BrowserPolicyBlock) => void
  /** Account mode can keep the old same-window popup behavior through a callback. */
  onAccountWindowOpen?: (url: string) => void
}

/**
 * Per-WebContents guard: main-frame navigation and redirects are re-checked at
 * commit time (not only at the loadURL call), new windows are denied and
 * <webview> attachment is disabled.
 */
export function installWebContentsNavigationPolicy(
  wc: WebContents,
  options: WebContentsPolicyOptions
): () => void {
  const kind = options.kind
  const allowedOrigins = options.allowedOrigins ?? []

  const decide = (url: string): ResearchUrlDecision => {
    if (kind === 'account') {
      return isAllowedAccountNavigationUrl(url)
        ? { allowed: true }
        : { allowed: false, code: 'URL_SCHEME_BLOCKED', reason: `只允许 http/https 导航，收到 ${schemeOf(url)}` }
    }
    return checkResearchRequestUrl(url, {
      allowedOrigins,
      isMainFrame: true,
      allowPrivateOrigins: options.allowPrivateOrigins === true
    })
  }

  const guard = (event: { preventDefault: () => void }, url: string): void => {
    const decision = decide(url)
    if (decision.allowed) return
    event.preventDefault()
    try {
      options.onBlock?.({
        code: decision.code,
        url,
        reason: decision.reason,
        at: nowIso(),
        kind
      })
    } catch {
      // ignore reporting failures
    }
  }

  const onWillNavigate = (event: Electron.Event, url: string): void => guard(event, url)
  const onWillRedirect = (event: Electron.Event, url: string): void => guard(event, url)
  const onWillAttachWebview = (event: Electron.Event): void => {
    event.preventDefault()
    try {
      options.onBlock?.({
        code: 'WEBVIEW_BLOCKED',
        url: '',
        reason: '远程页面不能嵌入 <webview>',
        at: nowIso(),
        kind
      })
    } catch {
      // ignore
    }
  }

  wc.on('will-navigate', onWillNavigate)
  wc.on('will-redirect', onWillRedirect)
  wc.on('will-attach-webview', onWillAttachWebview)

  if (typeof wc.setWindowOpenHandler === 'function') {
    wc.setWindowOpenHandler(({ url }) => {
      if (kind === 'account' && options.onAccountWindowOpen) {
        const decision = decide(url)
        if (decision.allowed) {
          options.onAccountWindowOpen(url)
        } else {
          try {
            options.onBlock?.({
              code: decision.code,
              url,
              reason: decision.reason,
              at: nowIso(),
              kind
            })
          } catch {
            // ignore
          }
        }
      } else {
        try {
          options.onBlock?.({
            code: 'WINDOW_OPEN_BLOCKED',
            url,
            reason: '远程页面新窗口已拒绝；需要人工流程时请使用外部人工浏览器',
            at: nowIso(),
            kind
          })
        } catch {
          // ignore
        }
      }
      return { action: 'deny' }
    })
  }

  return () => {
    try {
      wc.removeListener('will-navigate', onWillNavigate)
      wc.removeListener('will-redirect', onWillRedirect)
      wc.removeListener('will-attach-webview', onWillAttachWebview)
    } catch {
      // ignore
    }
  }
}
