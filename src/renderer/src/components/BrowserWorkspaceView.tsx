import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Globe, RefreshCw, Save } from 'lucide-react'
import { platformDisplayLabel } from '@shared/platform-registry'
import type { AccountStage, BrowserBounds } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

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

export interface BrowserWorkspaceViewProps {
  nativeViewSuppressed?: boolean
}

export function BrowserWorkspaceView({
  nativeViewSuppressed = false
}: BrowserWorkspaceViewProps) {
  const accounts = useAdeStore((s) => s.accounts)
  const selectedAccountId = useAdeStore((s) => s.selectedAccountId)
  const selectAccount = useAdeStore((s) => s.selectAccount)
  const browserState = useAdeStore((s) => s.browserState)
  const selectedTaskId = useAdeStore((s) => s.selectedTaskId)
  const updateAccountStage = useAdeStore((s) => s.updateAccountStage)
  const updateAccountProxy = useAdeStore((s) => s.updateAccountProxy)

  const rightPanelOpen = useUiShellStore((s) => s.rightPanelOpen)
  const rightPanelTab = useUiShellStore((s) => s.rightPanelTab)
  const needsYouOpen = useUiShellStore((s) => s.needsYouOpen)
  const activeCreateModal = useUiShellStore((s) => s.activeCreateModal)
  const isResizingSplit = useUiShellStore((s) => s.isResizingSplit)
  const agentMenuOpen = useUiShellStore((s) => s.agentMenuOpen)
  const shellMenuOpen = useUiShellStore((s) => s.shellMenuOpen)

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
      const override = selectedAccount.landingUrlOverride?.trim()
      setUrlInput(
        override ||
          (selectedAccount.platform === 'tiktok'
            ? 'https://www.tiktok.com'
            : selectedAccount.platform === 'youtube_shorts'
              ? 'https://studio.youtube.com'
              : '')
      )
    } else {
      setUrlInput('')
    }
  }, [browserState?.url, selectedAccount?.id, selectedAccount?.platform])

  // CRITICAL native Electron WebContentsView safety:
  // Hide whenever the right panel is closed or not on 'browser', no account selected,
  // or any modal/drawer/menu/split-drag overlay is active.
  const shouldShowBrowser =
    rightPanelOpen &&
    rightPanelTab === 'browser' &&
    Boolean(selectedAccountId) &&
    !nativeViewSuppressed &&
    !selectedTaskId &&
    !needsYouOpen &&
    activeCreateModal === null &&
    !isResizingSplit &&
    !agentMenuOpen &&
    !shellMenuOpen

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
        void window.ade.browser
          .attach(selectedAccountId, bounds)
          .then((state) => {
            if (!cancelled && state.navigation && state.navigation.status !== 'loaded') {
              setBrowserError(
                `${state.navigation.errorCode ?? state.navigation.status}：${state.navigation.reason ?? '页面加载失败，未确认成功。'}`
              )
            }
          })
          .catch(() => {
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
    await window.ade.browser
      .navigate(selectedAccountId, normalized)
      .then((state) => {
        const receipt = state.navigation
        if (receipt && receipt.status !== 'loaded') {
          setBrowserError(
            `${receipt.errorCode ?? receipt.status}：${receipt.reason ?? '页面打开失败，请检查网址和网络后重试。'}`
          )
        }
      })
      .catch(() => {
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
      ? '任务详情抽屉打开期间，原生浏览器视图已自动隐藏'
      : needsYouOpen
        ? '待你处理抽屉打开期间，原生浏览器视图已自动隐藏'
        : activeCreateModal !== null
          ? '新建弹窗打开期间，原生浏览器视图已自动隐藏'
          : isResizingSplit
            ? '拖拽调整面板宽度期间，原生浏览器视图已暂避'
            : agentMenuOpen
              ? 'Agent 切换菜单打开期间，原生浏览器视图已暂避'
              : null

  return (
    <section className="h-full w-full min-w-0 flex flex-col bg-background text-foreground">
      {selectedAccount ? (
        <>
          {/* Top Toolbar */}
          <div className="p-3 border-b border-border bg-panel space-y-2.5 shrink-0">
            {/* Row 1: Account Switcher + Stage Selector + Proxy Input */}
            <div className="flex items-center gap-2 flex-wrap">
              <select
                aria-label="切换账号轨道"
                value={selectedAccount.id}
                onChange={(e) => void selectAccount(e.target.value)}
                className="bg-input border border-border hover:border-border-hover rounded-lg px-2.5 py-1 text-xs font-semibold text-foreground focus:outline-none focus:border-border-hover cursor-pointer max-w-[240px]"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} · {platformDisplayLabel(acc.platform, 'YT Shorts')}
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
                className="bg-input border border-border hover:border-border-hover rounded-lg px-2 py-1 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer"
              >
                {STAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="flex-1 flex items-center gap-1.5 min-w-[200px]">
                <input
                  type="text"
                  value={proxyInput}
                  onChange={(e) => setProxyInput(e.target.value)}
                  placeholder="独立代理，如 http://user:pass@主机:端口（凭据加密保存，留空直连）"
                  className="flex-1 min-w-0 bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1 text-xs text-foreground placeholder:text-fg-muted font-mono focus:outline-none"
                />
                <button
                  type="button"
                  disabled={savingProxy}
                  onClick={() => void handleSaveProxy()}
                  className="px-2.5 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-foreground text-xs flex items-center gap-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                  title="保存代理设置"
                >
                  <Save className="w-3 h-3" />
                  保存
                </button>
              </div>
            </div>

            {selectedAccount.proxyCredentialRef && (
              <div className="text-[11px] text-fg-subtle">
                代理凭据已加密保存（不会回显）；如需更换代理或凭据，请填写完整地址后保存。
              </div>
            )}
            {browserState?.proxyStatus?.state === 'failed' && (
              <div className="text-[11px] text-danger-fg">
                代理验证失败：{browserState.proxyStatus.lastError ?? '未知原因'}（尚未确认网络可用）
              </div>
            )}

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
                className="p-1.5 rounded-lg bg-surface border border-border hover:bg-hover text-foreground disabled:opacity-35 cursor-pointer"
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
                className="p-1.5 rounded-lg bg-surface border border-border hover:bg-hover text-foreground cursor-pointer"
                title="刷新"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    browserState?.isLoading ? 'animate-spin text-info-fg' : ''
                  }`}
                />
              </button>
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="输入目标网址..."
                className="flex-1 min-w-0 bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1 text-xs text-foreground placeholder:text-fg-muted font-mono focus:outline-none"
              />
              <button
                type="submit"
                className="px-3 py-1 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-xs font-medium transition-opacity cursor-pointer shrink-0"
              >
                前往
              </button>
            </form>
          </div>

          {browserError && (
            <div
              role="alert"
              className="shrink-0 flex items-center justify-between gap-3 px-3.5 py-2 text-xs text-danger-fg bg-danger-surface border-b border-rose-500/35"
            >
              <span>{browserError}</span>
              <button
                type="button"
                onClick={() => setAttachAttempt((attempt) => attempt + 1)}
                className="px-2.5 py-1 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-xs font-medium cursor-pointer shrink-0"
              >
                重试
              </button>
            </div>
          )}

          {/* Native WebContentsView Host Container */}
          <div
            ref={hostRef}
            className="flex-1 min-h-0 relative bg-surface flex items-center justify-center"
          >
            {overlayReason ? (
              <div className="text-xs text-fg-subtle bg-card border border-border rounded-lg px-4 py-2.5 shadow-sm">
                {overlayReason}
              </div>
            ) : (
              <div className="text-xs text-fg-muted">
                {browserError ? '浏览器暂不可用' : '正在打开账号隔离浏览器…'}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-fg-muted">
          <Globe className="w-10 h-10 mb-3 text-fg-muted opacity-50" />
          <div className="text-sm font-medium text-foreground mb-1">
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
