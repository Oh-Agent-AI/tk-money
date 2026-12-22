import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Task } from '@shared/contracts'
import type { TaskTimelineFilter, TaskTimelineItemView } from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { formatDateTime } from './meta'
import { TaskDiscussionController } from './task-discussion-controller'

const FILTERS: Array<{ id: TaskTimelineFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'discuss', label: '讨论' },
  { id: 'changes', label: '正式变更' },
  { id: 'quality', label: '质检' },
  { id: 'handoff', label: '交接' }
]

export function TimelineRow({ item }: { item: TaskTimelineItemView }) {
  const kindLabel: Record<TaskTimelineItemView['kind'], string> = {
    comment: '评论',
    reply: '回复',
    ask: '提问',
    system: '系统',
    change: '变更',
    quality: '质检',
    handoff: '交接'
  }
  return (
    <div className="rounded-lg border border-border bg-panel px-2 py-1.5 space-y-0.5" data-testid={`timeline-${item.sourceKey}`}>
      <div className="flex items-center gap-1.5 text-[10px] text-fg-muted">
        <span className="px-1 py-0.5 rounded bg-surface border border-border">{kindLabel[item.kind]}</span>
        <span className="truncate max-w-[120px]">{item.authorLabel}</span>
        <span className="font-mono ml-auto shrink-0">{formatDateTime(item.timestamp)}</span>
      </div>
      <p className="text-[11px] text-foreground leading-snug whitespace-pre-wrap break-words">{item.body}</p>
      {item.replyToId && <p className="text-[10px] text-fg-muted">回复 {item.replyToId}</p>}
      {item.artifactRefs.length > 0 && (
        <p className="text-[10px] text-fg-subtle font-mono truncate">
          引用：{item.artifactRefs.map((ref) => `${ref.artifactId} v${ref.versionNo}`).join('、')}
        </p>
      )}
    </div>
  )
}

export function TaskDiscussionPanel({ task }: { task: Task }) {
  const [controller] = useState(
    () =>
      new TaskDiscussionController(task.projectId, task.id, {
        timeline: (projectId, taskId, options) =>
          window.ade.tasks.timeline(projectId, taskId, options),
        handoff: (projectId, taskId) => window.ade.tasks.handoff(projectId, taskId),
        send: (input) => window.ade.team.send(input),
        refreshBoardSummary: (projectId, taskIds) => {
          void useAdeStore.getState().loadTaskBoardSummaries(projectId, taskIds)
        },
        isAvailable: () => typeof window !== 'undefined' && Boolean(window.ade?.team)
      })
  )
  const {
    filter,
    timeline,
    handoff,
    draft,
    syncToProject,
    sending,
    sendUncertain,
    loading,
    loadingMore,
    error
  } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  useEffect(() => {
    void controller.mountOrSync(task.projectId, task.id)
  }, [controller, task.projectId, task.id, task.status, task.updatedAt, task.targetArtifactId])

  useEffect(() => () => controller.dispose(), [controller])

  const currentHandoff = handoff?.current ?? null
  const history = useMemo(() => handoff?.history ?? [], [handoff])

  return (
    <div className="space-y-3">
      <section aria-label="讨论与动态" className="rounded-xl bg-surface border border-border p-3 space-y-2" data-testid="d5d-discussion">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">讨论与动态</h3>
          <div className="flex items-center gap-1 flex-wrap">
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => void controller.setFilter(item.id)}
                className={`px-1.5 py-0.5 rounded-md border text-[10px] cursor-pointer ${
                  filter === item.id ? 'bg-selected text-foreground border-border-hover' : 'bg-panel text-fg-subtle border-border'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-panel p-2 space-y-2">
          <textarea
            value={draft}
            onChange={(e) => controller.setDraft(e.target.value)}
            rows={2}
            maxLength={8192}
            placeholder="写下评论或问题；留言只产生讨论，不会自动返工或派工"
            className="w-full bg-input border border-border rounded-lg px-2 py-1.5 text-[11px] text-foreground resize-y focus:outline-none focus:border-border-hover"
            aria-label="任务评论输入"
          />
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="inline-flex items-center gap-1 text-[10px] text-fg-subtle cursor-pointer select-none">
              <input
                type="checkbox"
                checked={syncToProject}
                onChange={(e) => controller.setSyncToProject(e.target.checked)}
                className="accent-primary cursor-pointer"
              />
              <span>同步到项目群</span>
            </label>
            <button
              type="button"
              disabled={!draft.trim() || sending || sendUncertain}
              onClick={() => void controller.send()}
              className="px-2.5 py-1 rounded-lg bg-primary text-primary-fg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              {sending ? '发送中…' : '发送评论'}
            </button>
          </div>
          {error && (
            <p className="text-[10px] text-danger-fg leading-snug">
              {error}
              {sendUncertain && (
                <button type="button" onClick={() => void controller.send(true)} className="ml-2 underline cursor-pointer">
                  核对结果
                </button>
              )}
            </p>
          )}
          <p className="text-[10px] text-fg-muted leading-snug">
            留言只保存为讨论；没有投递能力时不表示 Agent 已收到或已读。
          </p>
        </div>
        {loading && (
          <p className="text-[10px] text-fg-muted" role="status">正在加载动态…</p>
        )}
        {timeline.items.length === 0 ? (
          !loading && <p className="text-[10px] text-fg-muted">暂无讨论或动态。</p>
        ) : (
          <div className="space-y-1.5">
            {timeline.items.map((item) => (
              <TimelineRow key={item.sourceKey} item={item} />
            ))}
          </div>
        )}
        {timeline.hasMore && (
          <button
            type="button"
            disabled={loading || loadingMore}
            onClick={() => void controller.loadMore()}
            className="text-[10px] text-info-fg cursor-pointer disabled:opacity-50"
          >
            {loadingMore ? '加载中…' : '加载更早动态'}
          </button>
        )}
      </section>

      {currentHandoff && (
        <section aria-label="交接与证据" className="rounded-xl bg-surface border border-border p-3 space-y-2" data-testid="d5d-handoff">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">交接与证据</h3>
            <span className={`text-[10px] px-1.5 py-0.5 rounded border ${
              currentHandoff.status === 'current'
                ? 'bg-info-surface text-info-fg border-info-fg/30'
                : 'bg-warning-surface text-warning-fg border-warning-fg/30'
            }`}>
              {currentHandoff.status === 'current' ? '当前交接' : '历史/已失效'}
            </span>
          </div>
          {currentHandoff.invalidReason && (
            <p className="text-[10px] text-warning-fg">{currentHandoff.invalidReason}</p>
          )}
          <p className="text-[10px] text-fg-muted">
            前任 {currentHandoff.previousAssignee || '未指派'} · 分派 v{currentHandoff.assignmentVersion}
            {currentHandoff.previousRunId ? ` · Run ${currentHandoff.previousRunId}` : ''}
            {currentHandoff.candidateVersionNo != null ? ` · 候选 v${currentHandoff.candidateVersionNo}` : ''}
          </p>
          {currentHandoff.unknownInFlight.length > 0 && (
            <div className="rounded-lg border border-danger-fg/35 bg-danger-surface/20 p-2 space-y-1">
              <p className="text-[10px] font-medium text-danger-fg">在途未知（先对账，禁止自动重试/接管）</p>
              {currentHandoff.unknownInFlight.map((item) => (
                <p key={item.id} className="text-[10px] text-fg-subtle leading-snug">{item.label}：{item.reason}</p>
              ))}
            </div>
          )}
          {currentHandoff.completed.length > 0 && (
            <div className="space-y-0.5">
              <p className="text-[10px] text-fg-subtle">已完成证据</p>
              {currentHandoff.completed.slice(0, 8).map((item) => (
                <p key={`${item.kind}-${item.id}`} className="text-[10px] text-fg-muted leading-snug">{item.label}</p>
              ))}
            </div>
          )}
          {currentHandoff.remaining.length > 0 && (
            <div className="space-y-0.5">
              <p className="text-[10px] text-fg-subtle">仍待处理</p>
              {currentHandoff.remaining.map((item) => (
                <p key={item.id} className="text-[10px] text-warning-fg leading-snug">{item.label}</p>
              ))}
            </div>
          )}
          {currentHandoff.nextSteps.length > 0 && (
            <div className="space-y-0.5">
              <p className="text-[10px] text-fg-subtle">下一步</p>
              {currentHandoff.nextSteps.map((item, index) => (
                <p key={`${item.sourceRef}-${index}`} className="text-[10px] text-fg-muted leading-snug">
                  {index + 1}. {item.kind === 'formal' ? '正式要求' : '前任建议'}：{item.label}
                </p>
              ))}
            </div>
          )}
          {history.length > 0 && (
            <div className="border-t border-border pt-1.5 space-y-0.5">
              <p className="text-[10px] text-fg-subtle">历史交接（{history.length}）</p>
              {history.slice(0, 4).map((record) => (
                <p key={record.id} className="text-[10px] text-fg-muted leading-snug">
                  {formatDateTime(record.createdAt)} · {record.status === 'current' ? '当前' : '历史'}
                  {record.invalidReason ? ` · ${record.invalidReason}` : ''}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
