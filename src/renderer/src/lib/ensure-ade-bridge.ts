const FALLBACK_MESSAGE_HTML = `<div class="h-full w-full flex flex-col items-center justify-center gap-3 bg-slate-950 px-6 text-center">
  <div class="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-xs font-bold text-indigo-300" aria-hidden="true">TK</div>
  <p class="text-sm font-semibold text-slate-100">请在 TK-Money 桌面客户端中打开此页面</p>
  <p class="text-xs text-slate-400 max-w-sm leading-relaxed">当前页面缺少本地后端桥接（window.ade），无法访问 SQLite 数据、账号隔离浏览器与 CLI 执行引擎。</p>
</div>`

/**
 * In the real Electron desktop window, preload injects `window.ade` and this is a no-op.
 * When the dev-server URL is opened in a regular browser tab there is no backend bridge,
 * so we render a notice instead of the app and report that mounting must be skipped.
 */
export function ensureAdeBridge(): boolean {
  if (typeof window === 'undefined' || window.ade) {
    return true
  }

  const rootEl = document.getElementById('root')
  if (rootEl && rootEl.childElementCount === 0) {
    rootEl.innerHTML = FALLBACK_MESSAGE_HTML
  }
  return false
}
