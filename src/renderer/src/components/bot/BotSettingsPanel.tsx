import { useEffect } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { MemberProfilePanel } from '@renderer/components/member/MemberProfilePanel'

/**
 * 原右栏「管家配置」深链接（V1.1 §9.3）：直接渲染默认 Manager 的 MemberProfilePanel，
 * 不再维护第二套管家资料 / Runtime / 目录 / 记忆表单。
 */
export function BotSettingsPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const manager = useMemberDirectoryStore((s) => {
    if (!selectedProjectId) return null
    const list = s.summariesByProject[selectedProjectId]
    return list?.find((m) => m.kind === 'manager') ?? null
  })
  const loading = useMemberDirectoryStore((s) =>
    selectedProjectId ? s.loadingSummariesByProject[selectedProjectId] === true : false
  )
  const error = useMemberDirectoryStore((s) =>
    selectedProjectId ? s.summariesErrorByProject[selectedProjectId] ?? null : null
  )

  useEffect(() => {
    if (!selectedProjectId) return
    return useMemberDirectoryStore.getState().ensureProject(selectedProjectId)
  }, [selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId || !manager) return
    useUiShellStore
      .getState()
      .openMemberInspector(selectedProjectId, manager.memberId, { section: 'runtime' })
  }, [selectedProjectId, manager?.memberId])

  if (!selectedProjectId) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 text-xs text-fg-subtle bg-background">
        请先选择项目
      </div>
    )
  }

  if (manager) {
    return (
      <MemberProfilePanel
        key={manager.memberId}
        projectId={selectedProjectId}
        memberId={manager.memberId}
      />
    )
  }

  if (error && !loading) {
    return (
      <div className="m-4 rounded-xl border border-border bg-card p-3.5 space-y-2 text-xs">
        <div className="text-danger-fg flex items-start gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
        <button
          type="button"
          onClick={() =>
            void useMemberDirectoryStore.getState().refreshSummaries(selectedProjectId).catch(() => {})
          }
          className="px-3 py-1.5 rounded-lg bg-card hover:bg-hover border border-border text-xs text-foreground transition-colors cursor-pointer"
        >
          重试
        </button>
      </div>
    )
  }

  return (
    <div className="flex-1 flex items-center justify-center gap-2 p-6 text-xs text-fg-subtle bg-background">
      <Loader2 className="w-3.5 h-3.5 animate-spin" />
      正在定位项目管家…
    </div>
  )
}
