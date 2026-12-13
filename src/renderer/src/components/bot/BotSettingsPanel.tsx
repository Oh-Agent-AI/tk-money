import { AlertCircle, Loader2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { BotProfileSection } from './BotProfileSection'
import { BotCoordinatorSection } from './BotCoordinatorSection'
import { BotExecutorsSection } from './BotExecutorsSection'
import { BotMemorySection } from './BotMemorySection'
import { ProjectDirectorySection } from './ProjectDirectorySection'

/**
 * 右栏「Bot 设置」面板（spec §9.3）：介绍（名字 / 一句话定位 / 工作方式说明 + 模板）、
 * 主 Agent（本项目自设）、执行 Agent（全局共用，只读）、项目目录、记忆。
 */
export function BotSettingsPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const projects = useAdeStore((s) => s.projects)
  const profile = useBotStore((s) => s.profile)
  const profileError = useBotStore((s) => s.profileError)

  if (!selectedProjectId) {
    return <PanelHint text="请先选择项目" />
  }

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 bg-background text-foreground">
      {/* 介绍：首次读取会写入默认值；加载或失败时占位提示，不挡下面的设置项 */}
      {profile ? (
        <BotProfileSection profile={profile} />
      ) : (
        <ProfilePlaceholder projectId={selectedProjectId} error={profileError} />
      )}
      <BotCoordinatorSection projectId={selectedProjectId} />
      <BotExecutorsSection />
      <ProjectDirectorySection project={selectedProject} />
      <BotMemorySection projectId={selectedProjectId} />
    </div>
  )
}

/** 介绍加载中 / 加载失败时的占位卡片（失败时给重试按钮） */
function ProfilePlaceholder({ projectId, error }: { projectId: string; error: string | null }) {
  if (error) {
    return (
      <div className="rounded-xl border border-border bg-card p-3.5 space-y-2">
        <div className="text-xs font-semibold text-foreground">介绍</div>
        <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
        <button
          type="button"
          onClick={() => void useBotStore.getState().loadProfile(projectId)}
          className="px-3 py-1.5 rounded-lg bg-card hover:bg-hover border border-border text-xs text-foreground transition-colors cursor-pointer"
        >
          重试
        </button>
      </div>
    )
  }
  return (
    <div className="rounded-xl border border-border bg-card p-3.5 flex items-center gap-2 text-xs text-fg-subtle">
      <Loader2 className="w-3.5 h-3.5 animate-spin text-fg-muted" />
      Bot 介绍加载中…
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
