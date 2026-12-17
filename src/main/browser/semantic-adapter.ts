import type { WebContents } from 'electron'
import type { ElectronDebuggerLease } from './cdp-lease'
import type { ControlledView, ControlledViewKeyInputEvent } from './zcode/browserCommandTypes'
import {
  captureBrowserDomSnapshotDetailed,
  normalizeBrowserDomSnapshot
} from './zcode/browserPlaywrightDomSnapshot'
import { executeIabPlaywrightLocator, type IabLocatorExecution } from './zcode/browserPlaywrightLocatorExecutor'
import type { BrowserPlaywrightLocatorAction } from './zcode/types'

/** Keep the semantic result small enough for the existing 20 kB tool budget. */
export const MAX_SEMANTIC_ARIA_BYTES = 16_000
export const MAX_SEMANTIC_ELEMENTS = 200

/**
 * Adapter between an existing TK-Money WebContents + debugger lease and the
 * ZCode `ControlledView` seam. The model never receives this object and no
 * raw CDP method or Playwright selector crosses the tool boundary.
 */
export function createZCodeControlledView(
  webContents: WebContents,
  cdpLease: ElectronDebuggerLease
): ControlledView {
  return {
    webContents: {
      loadURL: (url: string) => webContents.loadURL(url),
      getURL: () => webContents.getURL(),
      getTitle: () => webContents.getTitle(),
      canGoBack: () => webContents.navigationHistory.canGoBack(),
      canGoForward: () => webContents.navigationHistory.canGoForward(),
      goBack: () => webContents.navigationHistory.goBack(),
      goForward: () => webContents.navigationHistory.goForward(),
      reload: () => webContents.reload(),
      executeJavaScript: (script: string) => webContents.executeJavaScript(script, true),
      sendInputEvent: (event: ControlledViewKeyInputEvent): void => {
        // Electron's event expects a broader shape than the upstream guest
        // interface; the host never exposes arbitrary key events in v0.1.
        void webContents.sendInputEvent(event as Parameters<WebContents['sendInputEvent']>[0])
      }
    },
    cdp: {
      send: (method: string, params?: unknown, sessionId?: string) =>
        cdpLease.sendCommand(method, params as Record<string, unknown> | undefined, sessionId)
    }
  }
}

export interface SemanticElementDraft {
  /** Upstream Playwright aria-ref, host-local. Must never be sent to the model. */
  internalRef: string
  role: string
  name: string
}

export interface SemanticSnapshotCapture {
  ariaTree: string
  elements: SemanticElementDraft[]
  truncated: boolean
  iframesOmitted: number
}

function truncateAtUtf8Boundary(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, middle), 'utf8') <= maxBytes) low = middle
    else high = middle - 1
  }
  // Avoid cutting a surrogate pair or a line in half when possible.
  let end = low
  const lastCodeUnit = text.charCodeAt(end - 1)
  if (end > 0 && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1
  const newline = text.lastIndexOf('\n', end - 1)
  return newline >= 0 ? text.slice(0, newline) : text.slice(0, end)
}

/**
 * Playwright renders aria-refs as [ref=eN]. Roles/names are page-controlled
 * strings and remain untrusted data when shown to the model.
 */
export function parseSemanticElements(rawTree: string): SemanticElementDraft[] {
  const elements: SemanticElementDraft[] = []
  const seen = new Set<string>()
  for (const line of rawTree.split('\n')) {
    const match = /^\s*-\s+([^\s"[\]:]+)(?:\s+("(?:\\.|[^"\\])*"))?.*?\[ref=(e\d+)\]/.exec(line)
    if (!match) continue
    const [, role, quotedName, internalRef] = match
    if (!role || !internalRef || seen.has(internalRef)) continue
    // Do not issue action refs for an iframe wrapper: clicking its center can
    // route a trusted pointer event into a cross-origin child document even
    // though this slice otherwise treats iframe content as unsupported.
    if (role === 'iframe' || role === 'frame') continue
    seen.add(internalRef)
    let name = ''
    if (quotedName) {
      try {
        const decoded: unknown = JSON.parse(quotedName)
        if (typeof decoded === 'string') name = decoded
      } catch {
        name = ''
      }
    }
    elements.push({
      internalRef,
      role,
      name: name.replace(/\s+/g, ' ').trim().slice(0, 300)
    })
  }
  return elements
}

/**
 * Capture the main-frame semantic tree using the ZCode/Playwright adapter.
 * Iframes are intentionally omitted in this slice; the caller exposes that
 * gap (`iframesOmitted`) instead of allowing unverified cross-frame actions.
 */
export async function captureSemanticSnapshot(
  view: ControlledView,
  signal?: AbortSignal
): Promise<SemanticSnapshotCapture> {
  // TK-Money's research view is intentionally hidden and not attached to a
  // window, so Chromium otherwise reports a 0x0 layout viewport. Use a stable
  // emulated viewport for semantic observation and coordinate-based actions.
  await view.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })
  const captured = await captureBrowserDomSnapshotDetailed(view, signal)
  let raw = captured.ariaSnapshotWithRefs
  let truncated = false
  if (Buffer.byteLength(raw, 'utf8') > MAX_SEMANTIC_ARIA_BYTES) {
    raw = truncateAtUtf8Boundary(raw, MAX_SEMANTIC_ARIA_BYTES)
    truncated = true
  }
  let elements = parseSemanticElements(raw)
  if (elements.length > MAX_SEMANTIC_ELEMENTS) {
    elements = elements.slice(0, MAX_SEMANTIC_ELEMENTS)
    truncated = true
  }
  return {
    ariaTree: normalizeBrowserDomSnapshot(raw),
    elements,
    truncated: truncated || captured.iframesOmitted > 0,
    iframesOmitted: captured.iframesOmitted
  }
}

/** Execute only the closed action shape constructed by the host, never model JSON. */
export async function executeSemanticLocatorAction(
  view: ControlledView,
  action: BrowserPlaywrightLocatorAction,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<IabLocatorExecution> {
  const allowed = action.name === 'locator' &&
    (action.operation === 'click' || action.operation === 'fill' || action.operation === 'waitFor') &&
    /^aria-ref=e\d+$/.test(action.selector) &&
    (action.operation !== 'waitFor' || action.state === 'visible' || action.state === 'hidden')
  if (!allowed) throw new Error('SEMANTIC_ACTION_NOT_ALLOWED')
  return executeIabPlaywrightLocator(view, action, timeoutMs, signal)
}

export type { BrowserPlaywrightLocatorAction, IabLocatorExecution }
