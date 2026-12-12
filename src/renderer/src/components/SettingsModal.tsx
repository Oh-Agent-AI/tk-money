import { useEffect } from 'react'
import {
  Activity,
  Cpu,
  KeyRound,
  ScrollText,
  Settings as SettingsIcon,
  ShieldCheck,
  X
} from 'lucide-react'
import { useAdeStore, type SettingsTab } from '@renderer/store/useAdeStore'
import { DiagnosticsSettingsContent, EngineSettingsContent } from './AuditDrawerModal'
import { SecretsSettingsContent } from './SecretsModal'

// 页签类型定义在 useAdeStore（settingsTab 状态放那里，支持「打开设置并停在指定页签」），
// 这里原样 re-export，老代码的导入路径不变
export type { SettingsTab } from '@renderer/store/useAdeStore'

interface SettingsModalProps {
  open: boolean
  activeTab: SettingsTab
  onOpenChange: (open: boolean) => void
  onTabChange: (tab: SettingsTab) => void
}

export function SettingsModal({
  open,
  activeTab,
  onOpenChange,
  onTabChange
}: SettingsModalProps) {
  const { auditLogs, runtimes } = useAdeStore()

  const availableExternalCliCount = runtimes.filter(
    (r) => r.id !== 'local_builtin' && r.available
  ).length

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onOpenChange(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onOpenChange])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={() => onOpenChange(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl h-[82vh] rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header + Tabs */}
        <div className="px-5 py-3.5 border-b border-slate-800 bg-slate-900/90 flex items-center justify-between gap-3 shrink-0 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
                <SettingsIcon className="w-4 h-4 text-indigo-300" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-100">设置</h2>
                <p className="text-[11px] text-slate-400">
                  执行引擎、API 密钥与运行诊断
                </p>
              </div>
            </div>

            {/* Tab Switcher */}
            <div className="inline-flex rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => onTabChange('engine')}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'engine'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Cpu className="w-3.5 h-3.5" />
                <span>执行引擎</span>
                {availableExternalCliCount > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono leading-4 ${
                      activeTab === 'engine'
                        ? 'bg-emerald-400 text-slate-950 font-semibold'
                        : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                    }`}
                  >
                    {availableExternalCliCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => onTabChange('secrets')}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'secrets'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                密钥
              </button>
              <button
                type="button"
                onClick={() => onTabChange('diagnostics')}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'diagnostics'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Activity className="w-3.5 h-3.5" />
                <span>诊断</span>
                {auditLogs.length > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono leading-4 ${
                      activeTab === 'diagnostics'
                        ? 'bg-emerald-400 text-slate-950 font-semibold'
                        : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                    }`}
                  >
                    {auditLogs.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
            title="关闭 (Esc)"
            aria-label="关闭设置窗口"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        {activeTab === 'engine' && <EngineSettingsContent />}
        {activeTab === 'secrets' && (
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="px-5 pt-4 pb-1 text-[11px] text-slate-400 flex items-center gap-1.5">
              <ScrollText className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
              仅在主进程使用系统 safeStorage 加密落盘，界面永不回显明文
            </div>
            <SecretsSettingsContent />
          </div>
        )}
        {activeTab === 'diagnostics' && <DiagnosticsSettingsContent />}

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/70 flex justify-end shrink-0">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
