import { useEffect, useState } from 'react'
import { Copy, Minus, Square, X } from 'lucide-react'
import type { WindowChromeState } from '@shared/ipc'

/**
 * Custom 28x28 window chrome controls for frameless Windows/Linux windows.
 * Hidden automatically on macOS or when the preload window bridge is unavailable.
 */
export function DesktopWindowControls() {
  const windowApi = typeof window !== 'undefined' ? window.ade?.window : undefined
  const [chromeState, setChromeState] = useState<WindowChromeState | null>(null)

  useEffect(() => {
    if (!windowApi) return
    let disposed = false
    let receivedEvent = false

    const unsubscribe = windowApi.onStateChange((nextState) => {
      receivedEvent = true
      if (!disposed) {
        setChromeState(nextState)
      }
    })

    void windowApi
      .getState()
      .then((initialState) => {
        if (!disposed && !receivedEvent) {
          setChromeState(initialState)
        }
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [windowApi])

  if (!windowApi || !chromeState || chromeState.platform === 'darwin') {
    return null
  }

  const isMaximized = chromeState.isMaximized

  return (
    <div
      data-testid="desktop-window-controls"
      className="flex items-center gap-0.5 shrink-0 app-no-drag"
    >
      <button
        type="button"
        aria-label="最小化窗口"
        title="最小化"
        onClick={() => {
          void windowApi.minimize().catch(() => undefined)
        }}
        className="w-7 h-7 rounded-md flex items-center justify-center text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer app-no-drag"
      >
        <Minus className="w-4 h-4" aria-hidden="true" />
      </button>

      <button
        type="button"
        aria-label={isMaximized ? '还原窗口' : '最大化窗口'}
        title={isMaximized ? '还原' : '最大化'}
        onClick={() => {
          void windowApi.toggleMaximize().catch(() => undefined)
        }}
        className="w-7 h-7 rounded-md flex items-center justify-center text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer app-no-drag"
      >
        {isMaximized ? (
          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
        ) : (
          <Square className="w-3.5 h-3.5" aria-hidden="true" />
        )}
      </button>

      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭"
        onClick={() => {
          void windowApi.close().catch(() => undefined)
        }}
        className="w-7 h-7 rounded-md flex items-center justify-center text-fg-subtle hover:bg-red-500 hover:text-white transition-colors cursor-pointer app-no-drag"
      >
        <X className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  )
}
