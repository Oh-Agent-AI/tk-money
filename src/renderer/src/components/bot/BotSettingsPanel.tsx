import { AlertCircle, Loader2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { BotProfileSection } from './BotProfileSection'
import { BotCoordinatorSection } from './BotCoordinatorSection'
import { BotExecutorsSection } from './BotExecutorsSection'

/**
 * 右栏「Bot 设置」面板（spec §9.3）：介绍（名字 / 一句话定位 / 工作方式说明 + 模板）、
 * 主 Agent（本项目自设）、执行 Agent（全局共用，只读）。
 */
export function BotSettingsPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const profile = useBotStore((s) => s.profile)
  const profileError = useBotStore((s) => s.profileError)

  if (!selectedProjectId) {
    return <PanelHint text="请先选择项目" />
  }

  // getProfile 首次读取会写入默认值，所以正常情况下不会一直是 null；
  // null 且没有错误，说明介绍还在加载
  if (!profile && !profileError) {
    return (
      <PanelHint
        text="Bot 介绍加载中…"
        icon={<Loader2 className="w-4 h-4 animate-spin text-fg-muted" />}
      />
    )
  }

  if (!profile) {
    return (
      <PanelHint
        text={profileError ?? 'Bot 介绍加载失败'}
        icon={<AlertCircle className="w-4 h-4 text-danger-fg" />}
        action={
          <button
            type="button"
            onClick={() => void useBotStore.getState().loadProfile(selectedProjectId)}
            className="px-3 py-1.5 rounded-lg bg-card hover:bg-hover border border-border text-xs text-foreground transition-colors cursor-pointer"
          >
            重试
          </button>
        }
      />
    )
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 bg-background text-foreground">
      <BotProfileSection profile={profile} />
      <BotCoordinatorSection projectId={selectedProjectId} />
      <BotExecutorsSection />
    </div>
  )
}

function PanelHint({
  text,
  icon,
  action
}: {
  text: string
  icon?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6 text-center bg-background text-foreground">
      {icon}
      <p className="text-xs text-fg-subtle leading-relaxed">{text}</p>
      {action}
    </div>
  )
}
