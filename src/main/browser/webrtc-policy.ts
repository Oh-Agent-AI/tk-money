import { app, powerMonitor, type WebContents } from 'electron'

export type WebRtcPolicy = 'disable_non_proxied_udp' | 'default'

/**
 * Applies the WebRTC IP handling policy to a WebContents instance.
 * When a proxy is active, non-proxied UDP is disabled to prevent local/public IP leaks.
 */
export function applyWebRtcPolicy(webContents: WebContents, hasProxy: boolean): WebRtcPolicy {
  const policy: WebRtcPolicy = hasProxy ? 'disable_non_proxied_udp' : 'default'
  if (!webContents.isDestroyed()) {
    webContents.setWebRTCIPHandlingPolicy(policy)
  }
  return policy
}

/**
 * Hooks OS resume, screen unlock, and window focus events so active browser views
 * can re-verify their WebRTC IP handling policy after sleep/lock transitions.
 * Returns a disposer function that removes all installed listeners.
 */
export function installSystemWebRtcReverifyListeners(reverifyAll: () => void): () => void {
  const safeReverify = (): void => {
    try {
      reverifyAll()
    } catch (err) {
      console.error('[webrtc-policy] Failed to re-verify WebRTC policies:', err)
    }
  }

  powerMonitor.on('resume', safeReverify)
  powerMonitor.on('unlock-screen', safeReverify)
  app.on('browser-window-focus', safeReverify)

  return () => {
    powerMonitor.removeListener('resume', safeReverify)
    powerMonitor.removeListener('unlock-screen', safeReverify)
    app.removeListener('browser-window-focus', safeReverify)
  }
}
