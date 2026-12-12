import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Globe, RefreshCw, Save } from 'lucide-react'
import type { AccountStage, BrowserBounds } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

const STAGE_OPTIONS: { value: AccountStage; label: string }[] = [
  { value: 'setup', label: '建号 (setup)' },
  { value: 'warmup', label: '养号 (warmup)' },
  { value: 'limited', label: '受限/试点带货 (limited)' },
  { value: 'selling', label: '带货期 (selling)' },
  { value: 'scaling', label: '放量期 (scaling)' },
  { value: 'paused', label: '已暂停 (paused)' }
]

function measureBounds(el: HTMLElement): BrowserBounds {
  const rect = el.getBoundingClientRect()
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }
}

interface BrowserWorkspaceViewProps {
  nativeViewSuppressed?: boolean
}

export function BrowserWorkspaceView({
  nativeViewSuppressed = false
}: BrowserWorkspaceViewProps) {
  const {
    accounts,
    selectedAccountId,
    selectAccount,
    browserState,
    rightPanel,
    selectedTaskId,
    updateAccountStage,
    updateAccountProxy
  } = useAdeStore()

  const selectedAccount = accounts.find((a) => a.id === selectedAccountId) ?? null
  const hostRef = useRef<HTMLDivElement | null>(null)

  const [urlInput, setUrlInput] = useState('')
  const [proxyInput, setProxyInput] = useState('')
  const [savingProxy, setSavingProxy] = useState(false)
  const [browserError, setBrowserError] = useState<string | null>(null)
  const [attachAttempt, setAttachAttempt] = useState(0)

  // Sync proxy input when selected account changes
  useEffect(() => {
    setProxyInput(selectedAccount?.proxyUrl ?? '')
  }, [selectedAccount?.id, selectedAccount?.proxyUrl])

  // Sync URL bar when browser state updates
  useEffect(() => {
    if (browserState?.url) {
      setUrlInput(browserState.url)
    } else if (selectedAccount) {
      setUrlInput(
        selectedAccount.platform === 'tiktok'
          ? 'https://www.tiktok.com'
          : 'https://studio.youtube.com'
      )
    } else {
      setUrlInput('')
    }
  }, [browserState?.url, selectedAccount?.id, selectedAccount?.platform])

  // CRITICAL native Electron WebContentsView safety:
  // Hide whenever the right panel is not on 'browser', no account selected,
  // or any modal/drawer is open.
  const shouldShowBrowser =
    rightPanel === 'browser' &&
    Boolean(selectedAccountId) &&
    !nativeViewSuppressed &&
    !selectedTaskId

  useEffect(() => {
    if (!shouldShowBrowser || !selectedAccountId) {
      void window.ade.browser.hide().catch(() => undefined)
      return
    }

    const hostEl = hostRef.current
    if (!hostEl) return

    setBrowserError(null)
    let cancelled = false
    let attached = false

    const attachOrResize = () => {
      if (cancelled || !hostRef.current) return
      const bounds = measureBounds(hostRef.current)
      if (bounds.width <= 0 || bounds.height <= 0) return

      if (!attached) {
        attached = true
        void window.ade.browser.attach(selectedAccountId, bounds).catch(() => {
          if (!cancelled) setBrowserError('无法打开此账号的浏览器，请重试。')
        })
      } else {
        void window.ade.browser.resize(bounds).catch(() => undefined)
      }
    }

    // Attach on next animation frame so layout is settled
    const rafId = window.requestAnimationFrame(attachOrResize)

    const observer = new ResizeObserver(() => {
      attachOrResize()
    })
    observer.observe(hostEl)
    window.addEventListener('resize', attachOrResize)

    return () => {
      cancelled = true
      window.cancelAnimationFrame(rafId)
      observer.disconnect()
      window.removeEventListener('resize', attachOrResize)
      void window.ade.browser.hide().catch(() => undefined)
    }
  }, [shouldShowBrowser, selectedAccountId, attachAttempt])

  // Defensive cleanup on unmount even if shouldShowBrowser was false
  useEffect(() => {
    return () => {
      void window.ade.browser.hide().catch(() => undefined)
    }
  }, [])

  const handleNavigate = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedAccountId || !urlInput.trim()) return
    const raw = urlInput.trim()
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    setBrowserError(null)
    await window.ade.browser.navigate(selectedAccountId, normalized).catch(() => {
      setBrowserError('页面打开失败，请检查网址和网络后重试。')
    })
  }

  const handleSaveProxy = async () => {
    if (!selectedAccountId) return
    setSavingProxy(true)
    try {
      await updateAccountProxy(
        selectedAccountId,
        proxyInput.trim() ? proxyInput.trim() : null
      )
    } finally {
      setSavingProxy(false)
    }
  }

  const overlayReason = nativeViewSuppressed
    ? '设置窗口打开期间，原生浏览器视图已自动隐藏'
    : selectedTaskId
      ? '任务卡片打开期间，原生浏览器视图已自动隐藏'
      : null

  return (
    <section className="h-full w-full min-w-0 flex flex-col bg-slate-950">
      {selectedAccount ? (
        <>
          {/* Top Toolbar */}
          <div className="p-3 border-b border-slate-800/80 bg-slate-900/55 space-y-2.5 shrink-0">
            {/* Row 1: Account Switcher + Stage Selector + Proxy Input */}
            <div className="flex items-center gap-2 flex-wrap">
              <select
                aria-label="切换账号轨道"
                value={selectedAccount.id}
                onChange={(e) => void selectAccount(e.target.value)}
                className="bg-slate-950 border border-slate-700 hover:border-indigo-500 rounded-md px-2.5 py-1 text-xs font-semibold text-slate-100 focus:outline-none focus:border-indigo-500 cursor-pointer max-w-[240px]"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} · {acc.platform === 'tiktok' ? 'TikTok' : 'YT Shorts'}
                  </option>
                ))}
              </select>

              <select
                aria-label="账号运营阶段"
                value={selectedAccount.stage}
                onChange={(e) =>
                  void updateAccountStage(
                    selectedAccount.id,
                    e.target.value as AccountStage
                  )
                }
                className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
              >
                {STAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="flex-1 flex items-center gap-1.5 min-w-[220px]">
                <input
                  type="text"
                  value={proxyInput}
                  onChange={(e) => setProxyInput(e.target.value)}
                  placeholder="独立代理 socks5://...（留空直连）"
                  className="flex-1 min-w-0 bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1 text-xs text-slate-200 placeholder:text-slate-500 font-mono focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  disabled={savingProxy}
                  onClick={() => void handleSaveProxy()}
                  className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white text-xs flex items-center gap-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                  title="保存代理设置"
                >
                  <Save className="w-3 h-3" />
                  保存
                </button>
              </div>
            </div>

            {/* Row 2: URL Bar + Back / Reload / Go */}
            <form onSubmit={handleNavigate} className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  void window.ade.browser
                    .goBack(selectedAccount.id)
                    .catch(() => undefined)
                }
                disabled={!browserState?.canGoBack}
                className="p-1.5 rounded-md bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-300 disabled:opacity-35 cursor-pointer"
                title="后退"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  void window.ade.browser
                    .reload(selectedAccount.id)
                    .catch(() => undefined)
                }
                className="p-1.5 rounded-md bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-300 cursor-pointer"
                title="刷新"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    browserState?.isLoading ? 'animate-spin text-indigo-400' : ''
                  }`}
                />
              </button>
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="输入目标网址..."
                className="flex-1 bg-slate-950 border border-slate-800 focus:border-indigo-500 rounded-md px-2.5 py-1 text-xs text-slate-200 font-mono focus:outline-none"
              />
              <button
                type="submit"
                className="px-3 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors cursor-pointer"
              >
                前往
              </button>
            </form>
          </div>

          {browserError && (
            <div
              role="alert"
              className="shrink-0 flex items-center justify-between gap-3 px-3.5 py-2 text-xs text-rose-200 bg-rose-950/80 border-b border-rose-500/35"
            >
              <span>{browserError}</span>
              <button
                type="button"
                onClick={() => setAttachAttempt((attempt) => attempt + 1)}
                className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium cursor-pointer shrink-0"
              >
                重试
              </button>
            </div>
          )}

          {/* Native WebContentsView Host Container */}
          <div
            ref={hostRef}
            className="flex-1 relative bg-slate-900/30 flex items-center justify-center"
          >
            {overlayReason ? (
              <div className="text-xs text-slate-400 bg-slate-900/80 border border-slate-800 rounded-lg px-4 py-2.5">
                {overlayReason}
              </div>
            ) : (
              <div className="text-xs text-slate-500">
                {browserError ? '浏览器暂不可用' : '正在打开账号隔离浏览器…'}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-slate-500">
          <Globe className="w-10 h-10 mb-3 text-slate-700" />
          <div className="text-sm font-medium text-slate-300 mb-1">
            未选择账号轨道
          </div>
          <p className="text-xs max-w-xs leading-relaxed">
            在左侧创建或选择任意账号轨道，即可在此打开其专属 Cookie / 代理隔离的原生浏览器。
          </p>
        </div>
      )}
    </section>
  )
}
