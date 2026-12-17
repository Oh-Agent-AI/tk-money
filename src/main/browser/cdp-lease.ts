import type { WebContents } from 'electron'

export interface ElectronDebuggerLease {
  release: () => void
  /**
   * `sessionId` is the flattened CDP child-session id (used by upstream
   * ZCode OOPIF helpers). Electron's debugger API accepts it as the third arg.
   */
  sendCommand: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ) => Promise<T>
}

interface DebuggerEntry {
  refCount: number
  attachedByUs: boolean
  cleanupListeners: () => void
}

const activeEntries = new WeakMap<WebContents, DebuggerEntry>()

function assertUsable(webContents: WebContents): void {
  if (webContents.isDestroyed()) {
    throw new Error('Cannot use Electron debugger: WebContents is destroyed')
  }
  if (webContents.isCrashed()) {
    throw new Error('Cannot use Electron debugger: WebContents has crashed')
  }
}

function detachIfNeeded(webContents: WebContents, entry: DebuggerEntry): void {
  entry.cleanupListeners()
  activeEntries.delete(webContents)

  if (!entry.attachedByUs) {
    return
  }

  if (webContents.isDestroyed()) {
    return
  }

  try {
    if (webContents.debugger.isAttached()) {
      webContents.debugger.detach()
    }
  } catch {
    // Ignore detach errors if WebContents tore down concurrently
  }
}

/**
 * Returns whether the Electron CDP debugger is currently attached to the given WebContents.
 */
export function isElectronDebuggerAttached(webContents: WebContents): boolean {
  if (webContents.isDestroyed()) {
    return false
  }
  try {
    return webContents.debugger.isAttached()
  } catch {
    return false
  }
}

/**
 * Acquires a reference-counted CDP debugger lease for a WebContents instance.
 * Attaches `debugger.attach('1.3')` on first lease and detaches automatically
 * when the final lease is released.
 */
export function acquireElectronDebugger(webContents: WebContents): ElectronDebuggerLease {
  assertUsable(webContents)

  let entry = activeEntries.get(webContents)
  if (!entry) {
    let attachedByUs = false
    if (!webContents.debugger.isAttached()) {
      webContents.debugger.attach('1.3')
      attachedByUs = true
    }

    const onExternalCleanup = (): void => {
      const current = activeEntries.get(webContents)
      if (current) {
        current.cleanupListeners()
        activeEntries.delete(webContents)
      }
    }

    const onDestroyed = (): void => onExternalCleanup()
    const onRenderProcessGone = (): void => onExternalCleanup()
    const onDetach = (): void => onExternalCleanup()

    webContents.once('destroyed', onDestroyed)
    webContents.once('render-process-gone', onRenderProcessGone)
    webContents.debugger.once('detach', onDetach)

    entry = {
      refCount: 0,
      attachedByUs,
      cleanupListeners: () => {
        if (!webContents.isDestroyed()) {
          webContents.removeListener('destroyed', onDestroyed)
          webContents.removeListener('render-process-gone', onRenderProcessGone)
          webContents.debugger.removeListener('detach', onDetach)
        }
      }
    }
    activeEntries.set(webContents, entry)
  }

  entry.refCount += 1
  let released = false

  return {
    release: () => {
      if (released) {
        return
      }
      released = true

      // Release strictly against the entry this lease was created with. After
      // an external cleanup (detach / crash / destroy) removed it, a newer
      // entry may own the debugger; decrementing that one here would detach
      // it out from under its own live leases.
      const current = activeEntries.get(webContents)
      if (!current || current !== entry) {
        return
      }

      current.refCount = Math.max(0, current.refCount - 1)
      if (current.refCount === 0) {
        detachIfNeeded(webContents, current)
      }
    },

    sendCommand: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ): Promise<T> => {
      if (released) {
        throw new Error(`Cannot send CDP command "${method}": debugger lease already released`)
      }
      assertUsable(webContents)
      if (!webContents.debugger.isAttached()) {
        throw new Error(`Cannot send CDP command "${method}": debugger is no longer attached`)
      }
      const result = await webContents.debugger.sendCommand(method, params, sessionId)
      return result as T
    }
  }
}
