import { useState } from 'react'
import { ArrowRightLeft, ExternalLink, Settings, ShieldAlert, UserPlus } from 'lucide-react'
import type { MemberProfileDetail } from '@shared/member-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import { formatMemberSaveError } from './member-profile-helpers'
import { openMemberTaskOnBoard } from './MemberWorkSection'

export function MemberCapabilitySections({
  detail,
  busy = false,
  onRefreshDetail,
  onNotice,
  onError
}: {
  detail: MemberProfileDetail
  busy?: boolean
  onRefreshDetail: () => Promise<void>
  onNotice: (message: string) => void
  onError: (message: string) => void
}) {
  const tasks = useAdeStore((s) => s.tasks)
  const [confirming, setConfirming] = useState(false)
  const [deactivating, setDeactivating] = useState(false)
  const locked = busy || deactivating

  const goProjectSettings = () => {
    useUiShellStore.getState().openProjectBoard('settings')
  }
  const goBoard = () => {
    useUiShellStore.getState().openProjectBoard('board')
  }
  const goGlobalEngineSettings = () => {
    useAdeStore.getState().openSettings('engine')
  }

  const handleDeactivate = async (): Promise<void> => {
    if (deactivating || !detail.capabilities.canDeactivate || detail.status !== 'active') return
    setDeactivating(true)
    onError('')
    try {
      const result = await window.ade.team.deactivateMember({
        projectId: detail.projectId,
        memberId: detail.memberId,
        strategy: 'wait',
        reason: '项目负责人从成员资料页停用'
      })
      setConfirming(false)
      onNotice(
        result.outcome === 'waiting'
          ? '尚有在途工作，成员仍启用。请在工作结束后再次停用。'
          : '已停用，历史消息保留；已停用成员不能再发消息或修改配置'
      )
      await useMemberDirectoryStore.getState().refreshSummaries(detail.projectId).catch(() => {})
      await onRefreshDetail()
    } catch (err) {
      onError(formatMemberSaveError(err).message)
    } finally {
      setDeactivating(false)
    }
  }

  const currentTaskIds = detail.work?.currentTaskIds ?? []

  return (
    <div className="space-y-3" data-testid="member-capability-section">
      {detail.kind === 'manager' && (
        <>
          <p className="text-[10px] text-fg-muted leading-relaxed">
            管家自动化策略、项目目录、团队共享记忆与全局角色默认引擎统一在对应设置页维护，这里仅提供深链接。
          </p>
          <div className="space-y-1.5">
            <button
              type="button"
              data-testid="member-link-manager-policy"
              onClick={goProjectSettings}
              className="w-full rounded-lg border border-border bg-surface hover:bg-hover px-3 py-2 text-left text-xs text-foreground flex items-center justify-between cursor-pointer transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <Settings className="w-3.5 h-3.5 text-info-fg" />
                管家自动化策略 / 项目设置
              </span>
              <ExternalLink className="w-3 h-3 text-fg-muted" />
            </button>
            <button
              type="button"
              data-testid="member-link-project-directory-memory"
              onClick={goProjectSettings}
              className="w-full rounded-lg border border-border bg-surface hover:bg-hover px-3 py-2 text-left text-xs text-foreground flex items-center justify-between cursor-pointer transition-colors"
            >
              <span>项目目录与团队共享记忆设置</span>
              <ExternalLink className="w-3 h-3 text-fg-muted" />
            </button>
            <button
              type="button"
              data-testid="member-link-global-engine"
              onClick={goGlobalEngineSettings}
              className="w-full rounded-lg border border-border bg-surface hover:bg-hover px-3 py-2 text-left text-xs text-foreground flex items-center justify-between cursor-pointer transition-colors"
            >
              <span>全局执行角色默认引擎绑定</span>
              <ExternalLink className="w-3 h-3 text-fg-muted" />
            </button>
          </div>
        </>
      )}

      {detail.kind === 'agent' && (
        <>
          <div className="space-y-1.5">
            <button
              type="button"
              data-testid="member-assign-task-link"
              disabled={!detail.capabilities.canAssignTasks || detail.status !== 'active'}
              title={
                detail.capabilities.canAssignTasks
                  ? '前往项目任务看板指派任务'
                  : '当前成员不可指派任务（可能已停用或身份受限）'
              }
              onClick={goBoard}
              className="w-full rounded-lg border border-border bg-surface hover:bg-hover disabled:hover:bg-surface px-3 py-2 text-left text-xs text-foreground flex items-center justify-between cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-1.5">
                <UserPlus className="w-3.5 h-3.5 text-info-fg" />
                任务指派（前往任务看板）
              </span>
              <ExternalLink className="w-3 h-3 text-fg-muted" />
            </button>

            <div className="rounded-lg border border-border bg-surface px-3 py-2 space-y-1.5">
              <div className="text-[11px] text-fg-subtle flex items-center gap-1.5">
                <ArrowRightLeft className="w-3.5 h-3.5 text-info-fg" />
                工作移交（Handoff）
              </div>
              {currentTaskIds.length === 0 ? (
                <p className="text-[10px] text-fg-muted">当前无负责任务；移交需在具体任务的详情抽屉中发起。</p>
              ) : (
                <div className="space-y-1">
                  {currentTaskIds.map((taskId) => {
                    const task = tasks.find((item) => item.id === taskId)
                    return (
                      <button
                        key={taskId}
                        type="button"
                        onClick={() => openMemberTaskOnBoard(detail.projectId, taskId)}
                        className="w-full text-left rounded-md px-2 py-1 hover:bg-hover text-[11px] text-foreground truncate cursor-pointer"
                      >
                        打开「{task?.title ?? taskId}」进行移交 →
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {detail.capabilities.canDeactivate && detail.status === 'active' && (
            <div className="rounded-lg border border-danger-fg/25 bg-danger-surface/40 p-2.5 space-y-2">
              {!confirming ? (
                <button
                  type="button"
                  data-testid="member-deactivate-button"
                  disabled={locked}
                  onClick={() => setConfirming(true)}
                  className="text-xs text-danger-fg hover:opacity-80 cursor-pointer disabled:opacity-50"
                >
                  停用成员
                </button>
              ) : (
                <div className="space-y-2">
                  <p className="text-[11px] text-danger-fg leading-relaxed flex items-start gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
                    <span>
                      确认停用 {detail.displayName}？停用后无法再向该成员发消息或修改资料，保留历史消息与在途工作（策略：等待在途完成）。
                    </span>
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="member-deactivate-confirm"
                      disabled={locked}
                      onClick={() => void handleDeactivate()}
                      className="rounded-md border border-danger-fg/40 bg-surface px-2.5 py-1 text-[11px] text-danger-fg cursor-pointer disabled:opacity-50"
                    >
                      {deactivating ? '正在处理…' : '确认停用'}
                    </button>
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => setConfirming(false)}
                      className="rounded-md border border-border bg-surface px-2.5 py-1 text-[11px] text-foreground cursor-pointer disabled:opacity-50"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {detail.kind === 'user' && (
        <div className="space-y-1.5 text-[11px] text-fg-muted leading-relaxed">
          <p>项目负责人身份受保护：不可停用，不可通过资料页修改运行引擎或他人授权。</p>
          <p>
            可审批计划：{detail.capabilities.canApprovePlans ? '是' : '否'} · 可管理 Agent：
            {detail.capabilities.canManageAgents ? '是' : '否'}
          </p>
        </div>
      )}

      {detail.status === 'inactive' && (
        <p className="text-[11px] text-fg-muted">该成员已停用，仅保留历史消息与工作足迹查看。</p>
      )}
    </div>
  )
}
