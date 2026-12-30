import { useState } from 'react'
import { Globe, RefreshCw, Shield } from 'lucide-react'
import { platformDisplayLabel } from '@shared/platform-registry'
import type { BrowserProxyStatus } from '@shared/browser-harness'
import { useAdeStore } from '@renderer/store/useAdeStore'

function proxyStatusText(status: BrowserProxyStatus | null | undefined, hasConfiguredProxy: boolean): string {
  if (!status) return hasConfiguredProxy ? '已配置代理，尚未打开浏览器' : '直连（未配置代理）'
  switch (status.state) {
    case 'direct':
      return '直连（未配置代理）'
    case 'configured':
      return '已配置，尚未应用到浏览器'
    case 'applied':
      return '代理配置已应用，尚未验证连通'
    case 'verified':
      return '代理连接已验证'
    case 'failed':
      return `代理验证失败：${status.lastError ?? '未知原因'}`
  }
}

export function BrowserDiagnostics() {
  const accounts = useAdeStore((s) => s.accounts)
  const selectedAccountId = useAdeStore((s) => s.selectedAccountId)
  const browserState = useAdeStore((s) => s.browserState)
  const [verifying, setVerifying] = useState(false)
  const [verifyError, setVerifyError] = useState<string | null>(null)

  const selectedAccount = accounts.find((a) => a.id === selectedAccountId) ?? null

  if (!selectedAccount) {
    return (
      <div className="px-5 py-4 border-b border-border bg-surface space-y-1.5">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-success-fg" />
          浏览器会话诊断
        </h3>
        <div className="text-xs text-fg-muted p-4 rounded-xl border border-dashed border-border text-center">
          未选择账号轨道，选择后可查看其隔离浏览器的 Partition / WebRTC / CDP 状态
        </div>
      </div>
    )
  }

  const partitionId = browserState?.partitionId ?? selectedAccount.partitionId
  const webrtcPolicy =
    browserState?.webrtcPolicy ??
    (selectedAccount.proxyUrl ? 'disable_non_proxied_udp' : 'default')
  const cdpAttached = browserState?.cdpAttached ?? false
  const proxyStatus = browserState?.proxyStatus
  const proxyState = proxyStatus?.state ?? (selectedAccount.proxyUrl ? 'configured' : 'direct')
  const proxyVerified = proxyState === 'verified'
  const proxyFailed = proxyState === 'failed'

  const verify = async (): Promise<void> => {
    setVerifying(true)
    setVerifyError(null)
    try {
      await window.ade.browser.verifyProxy(selectedAccount.id)
    } catch (error) {
      setVerifyError(error instanceof Error ? error.message : String(error))
    } finally {
      setVerifying(false)
    }
  }

  return (
    <div className="px-5 py-4 border-b border-border bg-surface space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-success-fg" />
          浏览器会话诊断
        </h3>
        <span className="text-[11px] text-fg-subtle flex items-center gap-1.5 min-w-0">
          <Globe className="w-3.5 h-3.5 text-info-fg shrink-0" />
          <span className="truncate">
            {selectedAccount.name} · {platformDisplayLabel(selectedAccount.platform, 'YT Shorts')}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <div className="rounded-lg px-3 py-2 bg-surface border border-border space-y-1">
          <div className="text-[10px] text-fg-muted">Session Partition</div>
          <div
            className="text-xs font-mono text-foreground truncate"
            title={partitionId}
          >
            {partitionId}
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-surface border border-border space-y-1">
          <div className="text-[10px] text-fg-muted">WebRTC IP 防泄漏策略</div>
          <div className="flex items-center gap-1.5">
            <span
              className={`px-1.5 py-0.5 rounded-md border font-mono text-[10px] ${
                webrtcPolicy === 'disable_non_proxied_udp'
                  ? 'bg-success-surface text-success-fg border-success-fg/30'
                  : 'bg-surface text-fg-subtle border-border'
              }`}
            >
              {webrtcPolicy}
            </span>
            <span className="text-[11px] text-fg-subtle">
              {selectedAccount.proxyUrl ? '已配置独立代理' : '直连（未配置代理）'}
            </span>
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-surface border border-border space-y-1">
          <div className="text-[10px] text-fg-muted">代理连接（配置 ≠ 已验证）</div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span
              className={`px-1.5 py-0.5 rounded-md border text-[10px] ${
                proxyVerified
                  ? 'bg-success-surface text-success-fg border-success-fg/30'
                  : proxyFailed
                    ? 'bg-danger-surface text-danger-fg border-danger-fg/30'
                    : 'bg-surface text-fg-subtle border-border'
              }`}
            >
              {proxyState}
            </span>
            <span className="text-[11px] text-fg-subtle">
              {proxyStatusText(proxyStatus, Boolean(selectedAccount.proxyUrl))}
            </span>
            {(selectedAccount.proxyUrl || proxyStatus?.configured) && (
              <button
                type="button"
                disabled={verifying}
                onClick={() => void verify()}
                className="px-1.5 py-0.5 rounded-md bg-surface hover:bg-hover border border-border text-[10px] text-foreground flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${verifying ? 'animate-spin' : ''}`} />
                验证代理
              </button>
            )}
          </div>
          {verifyError && <div className="text-[11px] text-danger-fg">{verifyError}</div>}
          {proxyStatus?.lastError && !verifyError && (
            <div className="text-[11px] text-danger-fg">{proxyStatus.lastError}</div>
          )}
        </div>
        <div className="rounded-lg px-3 py-2 bg-surface border border-border space-y-1">
          <div className="text-[10px] text-fg-muted">CDP 租约</div>
          <div className="flex items-center gap-1.5">
            <span
              className={`px-1.5 py-0.5 rounded-md border text-[10px] ${
                cdpAttached
                  ? 'bg-warning-surface text-warning-fg border-warning-fg/30'
                  : 'bg-surface text-fg-subtle border-border'
              }`}
            >
              {cdpAttached ? '租约挂载中' : '闲置未挂载'}
            </span>
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-surface border border-border space-y-1">
          <div className="text-[10px] text-fg-muted">当前页面</div>
          <div
            className="text-xs font-mono text-foreground truncate"
            title={browserState?.url ?? ''}
          >
            {browserState?.url ?? '尚未打开页面'}
          </div>
          {browserState?.navigation && browserState.navigation.status !== 'loaded' && (
            <div className="text-[11px] text-danger-fg">
              {browserState.navigation.status} · {browserState.navigation.errorCode ?? 'NAVIGATION_FAILED'}
              {browserState.navigation.reason ? ` · ${browserState.navigation.reason}` : ''}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
