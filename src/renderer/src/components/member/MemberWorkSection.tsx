import type { MemberProfileDetail } from '@shared/member-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { memberContinuityLabel } from './member-profile-helpers'

export function openMemberTaskOnBoard(projectId: string, taskId: string): void {
  useUiShellStore.getState().openProjectBoard('board')
  useAdeStore.getState().selectTask(taskId)
}

export function MemberWorkSection({
  projectId,
  detail
}: {
  projectId: string
  detail: MemberProfileDetail
}) {
  const tasks = useAdeStore((s) => s.tasks)
  const work = detail.work
  const currentTaskIds = work?.currentTaskIds ?? []
  const artifactRefs = work?.recentArtifactRefs ?? []

  return (
    <div className="space-y-2.5 text-xs" data-testid="member-work-section">
      <div className="space-y-1">
        <div className="text-[10px] text-fg-subtle">当前负责任务（{currentTaskIds.length}）</div>
        {currentTaskIds.length === 0 ? (
          <p className="text-[11px] text-fg-muted">当前没有未完成的负责任务</p>
        ) : (
          <ul className="space-y-1">
            {currentTaskIds.map((taskId) => {
              const task = tasks.find((item) => item.id === taskId && item.projectId === projectId)
              return (
                <li key={taskId}>
                  <button
                    type="button"
                    onClick={() => openMemberTaskOnBoard(projectId, taskId)}
                    className="w-full text-left rounded-lg border border-border bg-surface hover:bg-hover px-2.5 py-1.5 text-[11px] text-foreground transition-colors cursor-pointer"
                  >
                    <span className="block truncate">{task?.title ?? taskId}</span>
                    {task?.status && (
                      <span className="block text-[10px] text-fg-muted">状态：{task.status}</span>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="space-y-1">
        <div className="text-[10px] text-fg-subtle">最近交付产物</div>
        {artifactRefs.length === 0 ? (
          <p className="text-[11px] text-fg-muted">暂无最近交付产物记录</p>
        ) : (
          <ul className="space-y-0.5 text-[11px] font-mono text-fg-subtle">
            {artifactRefs.slice(0, 5).map((ref) => (
              <li key={ref} className="truncate">
                {ref}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-0.5">
        <div className="text-[10px] text-fg-subtle">私聊 / 工作线会话连续性</div>
        <p className="text-[11px] text-foreground" data-testid="member-continuity-status">
          {memberContinuityLabel(work?.continuity ?? null)}
        </p>
      </div>
    </div>
  )
}
