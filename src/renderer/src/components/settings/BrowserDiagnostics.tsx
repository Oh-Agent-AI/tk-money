import { Globe, Shield } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'

export function BrowserDiagnostics() {
  const { accounts, selectedAccountId, browserState } = useAdeStore()

  const selectedAccount = accounts.find((a) => a.id === selectedAccountId) ?? null

  if (!selectedAccount) {
    return (
      <div className="px-5 py-4 border-b border-slate-800/80 bg-slate-950/50 space-y-1.5">
        <h3 className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-emerald-400" />
          浏览器会话诊断
        </h3>
        <div className="text-xs text-slate-500 p-4 rounded-xl border border-dashed border-slate-800 text-center">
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

  return (
    <div className="px-5 py-4 border-b border-slate-800/80 bg-slate-950/50 space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-emerald-400" />
          浏览器会话诊断
        </h3>
        <span className="text-[11px] text-slate-300 flex items-center gap-1.5 min-w-0">
          <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          <span className="truncate">
            {selectedAccount.name} · {selectedAccount.platform === 'tiktok' ? 'TikTok' : 'YT Shorts'}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <div className="rounded-lg px-3 py-2 bg-slate-950/70 border border-slate-800 space-y-1">
          <div className="text-[10px] text-slate-500">Session Partition</div>
          <div
            className="text-xs font-mono text-slate-200 truncate"
            title={partitionId}
          >
            {partitionId}
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-slate-950/70 border border-slate-800 space-y-1">
          <div className="text-[10px] text-slate-500">WebRTC IP 防泄漏策略</div>
          <div className="flex items-center gap-1.5">
            <span
              className={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${
                webrtcPolicy === 'disable_non_proxied_udp'
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
            >
              {webrtcPolicy}
            </span>
            <span className="text-[11px] text-slate-400">
              {selectedAccount.proxyUrl ? '已配置独立代理' : '直连（未配置代理）'}
            </span>
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-slate-950/70 border border-slate-800 space-y-1">
          <div className="text-[10px] text-slate-500">CDP 租约</div>
          <div className="flex items-center gap-1.5">
            <span
              className={`px-1.5 py-0.5 rounded border text-[10px] ${
                cdpAttached
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  : 'bg-slate-900 text-slate-400 border-slate-800'
              }`}
            >
              {cdpAttached ? '租约挂载中' : '闲置未挂载'}
            </span>
          </div>
        </div>
        <div className="rounded-lg px-3 py-2 bg-slate-950/70 border border-slate-800 space-y-1">
          <div className="text-[10px] text-slate-500">当前页面</div>
          <div
            className="text-xs font-mono text-slate-200 truncate"
            title={browserState?.url ?? ''}
          >
            {browserState?.url ?? '尚未打开页面'}
          </div>
        </div>
      </div>
    </div>
  )
}
