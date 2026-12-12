import { Bot, Clapperboard, Globe, PanelRightClose, Target } from 'lucide-react'
import { useAdeStore, type RightPanelView } from '@renderer/store/useAdeStore'
import { BrowserWorkspaceView } from '@renderer/components/BrowserWorkspaceView'
import { OkrPanel } from '@renderer/components/okr/OkrPanel'
import { ReplicationStudio } from '@renderer/components/ReplicationStudio'
import { BotSettingsPanel } from '@renderer/components/bot/BotSettingsPanel'

const PANEL_META: Record<
  RightPanelView,
  { label: string; icon: typeof Globe }
> = {
  studio: { label: '素材工坊', icon: Clapperboard },
  browser: { label: '账号浏览器', icon: Globe },
  okr: { label: '目标与考核', icon: Target },
  bot: { label: 'Bot 设置', icon: Bot }
}

// Collapsible right side panel hosting the 素材工坊 and the account browser.
// The native WebContentsView of the browser mounts/unmounts with the panel,
// so it attaches, resizes and hides through BrowserWorkspaceView's own effects.
export function RightPanel() {
  const { rightPanel, closeRightPanel, settingsOpen } = useAdeStore()

  if (!rightPanel) return null

  const meta = PANEL_META[rightPanel]

  return (
    <aside className="w-[540px] max-w-[55vw] shrink-0 h-full flex flex-col bg-slate-950 border-l border-slate-800/80 select-none">
      <div className="h-10 px-3 border-b border-slate-800/80 bg-slate-950/95 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <meta.icon className="w-3.5 h-3.5 text-indigo-400 shrink-0" aria-hidden="true" />
          <span className="text-xs font-semibold text-slate-200 truncate">
            {meta.label}
          </span>
        </div>
        <button
          type="button"
          onClick={closeRightPanel}
          title="收起右侧面板"
          aria-label={`收起${meta.label}面板`}
          className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
        >
          <PanelRightClose className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 min-h-0 flex flex-col">
        {rightPanel === 'studio' ? (
          <ReplicationStudio />
        ) : rightPanel === 'okr' ? (
          <OkrPanel />
        ) : rightPanel === 'bot' ? (
          <BotSettingsPanel />
        ) : (
          <BrowserWorkspaceView nativeViewSuppressed={settingsOpen} />
        )}
      </div>
    </aside>
  )
}
