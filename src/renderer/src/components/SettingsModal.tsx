import { useEffect } from 'react'
import {
  Activity,
  Cpu,
  KeyRound,
  ScrollText,
  Settings as SettingsIcon,
  X
} from 'lucide-react'
import { useAdeStore, type SettingsTab } from '@renderer/store/useAdeStore'
import { APP_LOCALES, type AppLocale } from '../i18n/catalog'
import { useI18n } from '../i18n/I18nProvider'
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
  const auditLogs = useAdeStore((s) => s.auditLogs)
  const runtimes = useAdeStore((s) => s.runtimes)
  const { locale, setLocale, t } = useI18n()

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
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={() => onOpenChange(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl h-[82vh] rounded-2xl bg-card border border-border shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header + Tabs */}
        <div className="px-5 py-3.5 border-b border-border bg-surface flex items-center justify-between gap-3 shrink-0 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-info-surface border border-info-fg/30 flex items-center justify-center">
                <SettingsIcon className="w-4 h-4 text-fg-subtle" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-foreground">设置</h2>
                <p className="text-[11px] text-fg-subtle">
                  执行引擎、API 密钥与运行诊断
                </p>
              </div>
            </div>

            {/* Tab Switcher */}
            <div className="inline-flex rounded-lg bg-surface border border-border p-0.5 text-xs">
              <button
                type="button"
                onClick={() => onTabChange('engine')}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'engine'
                    ? 'bg-primary text-primary-fg font-medium'
                    : 'text-fg-subtle hover:text-foreground'
                }`}
              >
                <Cpu className="w-3.5 h-3.5" />
                <span>执行引擎</span>
                {availableExternalCliCount > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono leading-4 ${
                      activeTab === 'engine'
                        ? 'bg-success-fg text-primary-fg font-semibold'
                        : 'bg-success-surface text-success-fg border border-success-fg/30'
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
                    ? 'bg-primary text-primary-fg font-medium'
                    : 'text-fg-subtle hover:text-foreground'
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
                    ? 'bg-primary text-primary-fg font-medium'
                    : 'text-fg-subtle hover:text-foreground'
                }`}
              >
                <Activity className="w-3.5 h-3.5" />
                <span>诊断</span>
                {auditLogs.length > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono leading-4 ${
                      activeTab === 'diagnostics'
                        ? 'bg-success-fg text-primary-fg font-semibold'
                        : 'bg-success-surface text-success-fg border border-success-fg/30'
                    }`}
                  >
                    {auditLogs.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          <div className="ml-auto flex items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-fg-subtle" htmlFor="settings-language-select">
              <span>{t('chat.settings.language')}</span>
              <select
                id="settings-language-select"
                data-testid="settings-language-select"
                value={locale}
                onChange={(event) => setLocale(event.target.value as AppLocale)}
                className="rounded-md border border-border bg-panel px-2 py-1 text-xs text-foreground cursor-pointer focus-visible:outline-2 focus-visible:outline-chat-focus-ring"
              >
                {APP_LOCALES.map((item) => (
                  <option key={item} value={item}>
                    {item === 'zh-CN' ? t('chat.language.zhCN') : t('chat.language.enUS')}
                  </option>
                ))}
              </select>
            </label>
            <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-surface-hover transition-colors cursor-pointer"
            title="关闭 (Esc)"
            aria-label="关闭设置窗口"
          >
            <X className="w-4 h-4" />
          </button>
          </div>
        </div>

        {/* Body */}
        {activeTab === 'engine' && <EngineSettingsContent />}
        {activeTab === 'secrets' && (
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="px-5 pt-4 pb-1 text-[11px] text-fg-subtle flex items-center gap-1.5">
              <ScrollText className="w-3.5 h-3.5 text-info-fg shrink-0" />
              仅在主进程使用系统 safeStorage 加密落盘，界面永不回显明文
            </div>
            <SecretsSettingsContent />
          </div>
        )}
        {activeTab === 'diagnostics' && <DiagnosticsSettingsContent />}

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border bg-surface flex justify-end shrink-0">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-fg-subtle hover:text-foreground text-xs font-medium transition-colors cursor-pointer"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
