import { useMemo, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  CornerDownRight,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  ShieldAlert
} from 'lucide-react'
import type {
  BoardDelegationAttemptStatus,
  BoardDelegationAttemptView,
  BoardDelegationGroupView,
  BoardDelegationObligationState,
  TeamMemberView
} from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useProjectMemberDirectory } from '@renderer/store/useMemberDirectoryStore'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { buildMemberChatTargetFromMember } from '@renderer/store/conversation-quote'
import { useBoardDelegations } from './useBoardDelegations'

type DelegationFilter = 'all' | 'inquiry' | 'task'

const OBLIGATION_STATE_META: Record<
  BoardDelegationObligationState,
  { label: string; className: string }
> = {
  open: { label: '待处理', className: 'bg-surface border-border text-fg-subtle' },
  answered: { label: '已回复', className: 'bg-info-surface border-info-fg/30 text-info-fg' },
  in_progress: { label: '进行中', className: 'bg-info-surface border-info-fg/30 text-info-fg' },
  needs_followup: { label: '待跟进', className: 'bg-warning-surface border-warning-fg/30 text-warning-fg' },
  waiting_ceo: { label: '待确认', className: 'bg-warning-surface border-warning-fg/30 text-warning-fg' },
  satisfied: { label: '已回复', className: 'bg-success-surface border-success-fg/30 text-success-fg' },
  closed: { label: '已关闭', className: 'bg-surface border-border text-fg-muted' }
}

const ATTEMPT_STATUS_META: Record<
  BoardDelegationAttemptStatus,
  { label: string; className: string }
> = {
  queued: { label: '排队中', className: 'text-fg-muted' },
  running: { label: '执行中', className: 'text-info-fg' },
  succeeded: { label: '已完成', className: 'text-success-fg' },
  failed: { label: '失败', className: 'text-danger-fg' },
  cancelled: { label: '已取消', className: 'text-fg-muted' },
  uncertain: { label: '待核对', className: 'text-warning-fg' }
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function attemptStatusLabel(attempt: BoardDelegationAttemptView): string {
  if (attempt.status === 'succeeded') {
    if (attempt.kind === 'task' || attempt.taskId) return '已执行'
    return attempt.hasResult ? '已回复' : '待核对'
  }
  return ATTEMPT_STATUS_META[attempt.status]?.label ?? attempt.status
}

function AttemptIcon({ attempt }: { attempt: BoardDelegationAttemptView }) {
  if (attempt.status === 'succeeded' && (attempt.hasResult || attempt.taskId)) {
    return <CheckCircle2 className="w-3.5 h-3.5 text-success-fg shrink-0 mt-0.5" aria-hidden="true" />
  }
  if (attempt.status === 'queued' || attempt.status === 'running') {
    return <Clock3 className="w-3.5 h-3.5 text-info-fg shrink-0 mt-0.5" aria-hidden="true" />
  }
  return <AlertCircle className="w-3.5 h-3.5 text-warning-fg shrink-0 mt-0.5" aria-hidden="true" />
}

export function DelegationsBoardPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const selectTask = useAdeStore((s) => s.selectTask)
  const openProjectBoard = useUiShellStore((s) => s.openProjectBoard)
  const openChatMessage = useUiShellStore((s) => s.openChatMessage)
  const openMemberChat = useUiShellStore((s) => s.openMemberChat)
  const setMainView = useUiShellStore((s) => s.setMainView)

  const [filter, setFilter] = useState<DelegationFilter>('all')
  const [includeClosed, setIncludeClosed] = useState(false)

  const { data, loading, error, refresh } = useBoardDelegations(selectedProjectId, {
    includeClosed
  })
  const { members: directoryMembers } = useProjectMemberDirectory(selectedProjectId)
  const fallbackMembers = useTeamStore((s) => s.members)

  const memberById = useMemo(() => {
    const map = new Map<string, TeamMemberView>()
    for (const m of fallbackMembers) {
      if (m.projectId === selectedProjectId) map.set(m.id, m)
    }
    for (const summary of directoryMembers) {
      if (summary.projectId !== selectedProjectId) continue
      map.set(summary.memberId, {
        id: summary.memberId,
        projectId: summary.projectId,
        kind: summary.kind,
        displayName: summary.displayName,
        role: summary.role,
        runtimeBindingRef:
          runtimeBindings.find(
            (b) => b.agentRole === (summary.kind === 'manager' ? 'coordinator' : summary.role)
          )?.runtimeId ?? null,
        status: summary.status,
        createdAt: ''
      })
    }
    return map
  }, [directoryMembers, fallbackMembers, runtimeBindings, selectedProjectId])

  const groups = data?.groups ?? []
  const filteredGroups = useMemo(() => {
    if (filter === 'inquiry') return groups.filter((g) => g.hasUnlinkedInquiry)
    if (filter === 'task') return groups.filter((g) => g.linkedTasks.length > 0)
    return groups
  }, [filter, groups])

  const openTaskOnBoard = (taskId: string) => {
    openProjectBoard('board')
    selectTask(taskId)
  }

  if (!selectedProjectId) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6 text-xs text-fg-muted">
        请先选择项目。
      </div>
    )
  }

  const renderAttempt = (
    group: BoardDelegationGroupView,
    attempt: BoardDelegationAttemptView,
    isRetryStep: boolean
  ) => {
    const member = memberById.get(attempt.memberId)
    const statusText = attemptStatusLabel(attempt)
    const statusClass = ATTEMPT_STATUS_META[attempt.status]?.className ?? 'text-fg-subtle'

    return (
      <div
        key={attempt.turnId}
        data-testid={`delegation-attempt-${attempt.turnId}`}
        className={`rounded-lg border border-border bg-panel/70 px-3 py-2 space-y-1.5 ${
          isRetryStep ? 'ml-5 border-l-2 border-l-info-fg/40' : ''
        }`}
      >
        <div className="flex items-center gap-2 flex-wrap text-xs">
          {isRetryStep && (
            <CornerDownRight className="w-3.5 h-3.5 text-fg-muted shrink-0" aria-hidden="true" />
          )}
          <AttemptIcon attempt={attempt} />
          <span className="font-medium text-foreground">{attempt.memberName}</span>
          <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
            {attempt.kind === 'task' || attempt.taskId ? '任务' : '问询'}
          </span>
          <span className={`text-[11px] font-medium ${statusClass}`}>{statusText}</span>
          {isRetryStep && (
            <span className="text-[10px] text-fg-muted">替补接手</span>
          )}
          <span className="ml-auto text-[10px] font-mono text-fg-muted">
            {formatTime(attempt.finishedAt ?? attempt.createdAt)}
          </span>
        </div>

        {attempt.blockerText && (
          <p className="text-[11px] text-danger-fg leading-snug break-words">
            失败原因：{attempt.blockerText}
          </p>
        )}

        {attempt.replyPreview && (
          <p className="text-[11px] text-fg-subtle leading-relaxed line-clamp-2 break-words">
            {attempt.replyPreview}
          </p>
        )}

        <div className="flex items-center gap-2 flex-wrap pt-0.5 text-[11px]">
          {attempt.replyMessageId ? (
            <button
              type="button"
              onClick={() => openChatMessage(selectedProjectId, attempt.replyMessageId!)}
              className="text-info-fg hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <MessageSquare className="w-3 h-3" aria-hidden="true" />
              查看回复
            </button>
          ) : attempt.delegationMessageId ? (
            <button
              type="button"
              onClick={() => openChatMessage(selectedProjectId, attempt.delegationMessageId!)}
              className="text-info-fg hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <MessageSquare className="w-3 h-3" aria-hidden="true" />
              查看委派
            </button>
          ) : null}

          {member && member.kind === 'agent' && (
            <button
              type="button"
              onClick={() =>
                openMemberChat({
                  ...buildMemberChatTargetFromMember(member),
                  workTurnId: attempt.turnId
                })
              }
              className="text-fg-subtle hover:text-foreground hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
              查看执行过程
            </button>
          )}

          {attempt.taskId && (
            <button
              type="button"
              onClick={() => openTaskOnBoard(attempt.taskId!)}
              className="text-info-fg hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              打开任务卡
            </button>
          )}

          {!attempt.replyMessageId && !attempt.delegationMessageId && (
            <button
              type="button"
              onClick={() => openChatMessage(selectedProjectId, group.sourceMessageId)}
              className="text-fg-subtle hover:text-foreground hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              查看原消息
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="px-5 py-2.5 border-b border-border bg-panel/80 shrink-0 flex items-center justify-between gap-3 flex-wrap">
        <p className="text-xs text-fg-subtle">
          群聊委派 {data?.totalGroups ?? 0} 组 · 未转任务问询 {data?.unlinkedInquiryGroups ?? 0} 组
          <span className="text-fg-muted">（问询型委派仅做进度追踪，不计入任务看板完成数）</span>
        </p>
        <button
          type="button"
          onClick={refresh}
          className="px-2.5 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-[11px] text-fg-subtle hover:text-foreground inline-flex items-center gap-1 cursor-pointer transition-colors"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          刷新
        </button>
      </div>

      <div className="px-5 py-2.5 border-b border-border bg-surface flex items-center gap-2 flex-wrap shrink-0">
        {(
          [
            { id: 'all', label: `全部（${groups.length}）` },
            { id: 'inquiry', label: `未转任务问询（${groups.filter((g) => g.hasUnlinkedInquiry).length}）` },
            { id: 'task', label: `已关联任务（${groups.filter((g) => g.linkedTasks.length > 0).length}）` }
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setFilter(item.id)}
            className={`px-2.5 py-1 rounded-lg border text-xs transition-colors cursor-pointer ${
              filter === item.id
                ? 'bg-selected border-border-hover text-foreground font-medium'
                : 'bg-background border-border text-fg-subtle hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}

        <label className="ml-auto inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover transition-colors">
          <input
            type="checkbox"
            checked={includeClosed}
            onChange={(e) => setIncludeClosed(e.target.checked)}
            className="accent-primary cursor-pointer"
          />
          <span>显示已关闭</span>
        </label>
      </div>

      <div className="flex-1 min-h-0 overflow-auto p-5">
        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-danger-fg/30 bg-danger-surface px-4 py-2.5 text-xs text-danger-fg"
          >
            读取群聊委派失败：{error}
          </div>
        )}

        {filteredGroups.length === 0 ? (
          <div className="h-full min-h-[240px] flex items-center justify-center">
            <div className="max-w-md w-full rounded-2xl border border-dashed border-border bg-panel p-6 text-center space-y-3">
              <MessageSquare className="w-8 h-8 text-fg-muted mx-auto" aria-hidden="true" />
              <p className="text-xs text-fg-subtle leading-relaxed">
                {loading
                  ? '正在读取群聊委派记录…'
                  : '暂无群聊委派记录。纯问答只留在聊天窗口，只有管家实际发起成员委派或关联任务后才会出现在这里。'}
              </p>
              <button
                type="button"
                onClick={() => setMainView('project-team')}
                className="px-3.5 py-2 rounded-lg bg-primary hover:opacity-90 text-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-opacity"
              >
                <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
                去对话
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 max-w-4xl">
            {filteredGroups.map((group) => {
              const stateMeta = OBLIGATION_STATE_META[group.state] ?? OBLIGATION_STATE_META.open
              return (
                <article
                  key={group.obligationId}
                  data-testid={`delegation-group-${group.obligationId}`}
                  className="rounded-xl border border-border bg-card p-4 space-y-3"
                >
                  <header className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${stateMeta.className}`}
                        >
                          {group.state === 'satisfied' && group.linkedTasks.length > 0
                            ? '已完成'
                            : stateMeta.label}
                        </span>
                        {group.hasUnlinkedInquiry && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-muted">
                            问询 · 未转任务
                          </span>
                        )}
                        {group.audience !== 'team' && (
                          <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-md bg-warning-surface border border-warning-fg/30 text-warning-fg">
                            <ShieldAlert className="w-2.5 h-2.5" aria-hidden="true" />
                            {group.audience === 'private' ? '仅私密' : '仅总控'}
                          </span>
                        )}
                      </div>
                      <h3 className="text-xs font-semibold text-foreground leading-snug break-words">
                        {group.sourceExcerpt}
                      </h3>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[10px] font-mono text-fg-muted">
                        {formatTime(group.updatedAt)}
                      </span>
                      <button
                        type="button"
                        onClick={() => openChatMessage(selectedProjectId, group.sourceMessageId)}
                        className="px-2 py-1 rounded-md bg-surface hover:bg-hover border border-border text-[11px] text-fg-subtle hover:text-foreground inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <MessageSquare className="w-3 h-3" aria-hidden="true" />
                        查看原消息
                      </button>
                    </div>
                  </header>

                  {group.linkedTasks.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] text-fg-muted">关联任务：</span>
                      {group.linkedTasks.map((task) => (
                        <button
                          key={task.taskId}
                          type="button"
                          onClick={() => openTaskOnBoard(task.taskId)}
                          className="px-2 py-0.5 rounded-md bg-info-surface border border-info-fg/30 text-[11px] text-info-fg hover:underline cursor-pointer"
                        >
                          {task.title} · {task.status}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="space-y-2.5">
                    {group.attemptChains.map((chain, chainIndex) => (
                      <div key={chain[0]?.turnId ?? chainIndex} className="space-y-1.5">
                        {group.attemptChains.length > 1 && (
                          <div className="text-[10px] text-fg-muted">
                            独立委派链 {chainIndex + 1}
                          </div>
                        )}
                        {chain.map((attempt, attemptIndex) =>
                          renderAttempt(group, attempt, attemptIndex > 0)
                        )}
                      </div>
                    ))}
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
