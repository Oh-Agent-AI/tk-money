import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Task } from '@shared/contracts'
import type { ConversationRef } from '@shared/chat/contracts'
import type { TaskTimelineFilter, TeamMessageView } from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { formatDateTime } from './meta'
import { TaskDiscussionController } from './task-discussion-controller'
import { Transcript } from '../chat/Transcript'
import { ConversationComposer } from '../chat/ConversationComposer'
import { useConversationTranscript } from '../chat/useConversationTranscript'
import { useProjectMemberDirectory } from '@renderer/store/useMemberDirectoryStore'
import { memberRoleLabel } from '../member/member-profile-helpers'
import {
  PUBLISH_TO_PROJECT_LABEL,
  canPublishTaskDiscussionMessage,
  loadTaskDiscussionMessageIndex,
  publishTargetMessageId,
  publishTaskDiscussionMessage
} from './task-discussion-publish'

const FILTERS: Array<{ id: TaskTimelineFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'discuss', label: '讨论' },
  { id: 'changes', label: '正式变更' },
  { id: 'quality', label: '质检' },
  { id: 'handoff', label: '交接' },
  { id: 'brief', label: '简报' }
]

/**
 * 留言框脚注（V1.5 任务卡评论可达性 §2.6）：按同步开关区分两句话。
 * 管家会被任务卡新评论唤醒并必读（宿主侧保证），这句话告诉用户留言不再「无人认领」；
 * 没勾同步时明确说明不会出现在项目聊天里。
 */
export function TaskCommentFooterHint({ syncToProject }: { syncToProject: boolean }) {
  return (
    <p className="text-[10px] text-fg-muted leading-snug" data-testid="task-comment-footer-hint">
      {syncToProject
        ? '管家会看到这条留言并处理；同步后也会出现在项目聊天里。'
        : '管家会看到这条留言并处理，不会出现在项目聊天里。'}
    </p>
  )
}

export function TaskDiscussionPanel({ task }: { task: Task }) {
  const [controller] = useState(
    () =>
      new TaskDiscussionController(task.projectId, task.id, {
        loadTimeline: false,
        timeline: (projectId, taskId, options) =>
          window.ade.tasks.timeline(projectId, taskId, options),
        handoff: (projectId, taskId) => window.ade.tasks.handoff(projectId, taskId),
        // 任务评论带 taskId，不进项目群输入队列；真收到排队回执说明接线被改坏，直接报错而不是当成功
        send: async (input) => {
          const receipt = await window.ade.team.send(input)
          if (receipt.sendState === 'queued') throw new Error('任务评论不应进入输入队列')
          return receipt
        },
        refreshBoardSummary: (projectId, taskIds) => {
          void useAdeStore.getState().loadTaskBoardSummaries(projectId, taskIds)
        },
        isAvailable: () => typeof window !== 'undefined' && Boolean(window.ade?.team)
      })
  )
  const {
    filter,
    draft,
    syncToProject,
    sending,
    sendUncertain,
    handoff,
    error
  } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  const conversation: ConversationRef = useMemo(
    () => ({
      kind: 'task_discussion',
      projectId: task.projectId,
      taskId: task.id,
      conversationId: `task:${task.projectId}:${task.id}`
    }),
    [task.projectId, task.id]
  )
  const transcript = useConversationTranscript(conversation, { taskFilter: filter, limit: 30 })
  const { members: directoryMembers } = useProjectMemberDirectory(task.projectId)
  const memberMetaById = useMemo(() => {
    const meta: Record<string, { shortId?: string; roleLabel?: string }> = {}
    for (const member of directoryMembers) {
      if (member.kind !== 'agent') continue
      const duplicate = directoryMembers.filter(item => item.displayName === member.displayName).length > 1
      meta[member.memberId] = {
        ...(duplicate && member.shortId ? { shortId: member.shortId } : {}),
        roleLabel: memberRoleLabel(member.role)
      }
    }
    return meta
  }, [directoryMembers])
  const reloadTranscriptRef = useRef(transcript.reload)
  reloadTranscriptRef.current = transcript.reload
  const [publishIndex, setPublishIndex] = useState<Record<string, TeamMessageView>>({})
  const [publishingId, setPublishingId] = useState<string | null>(null)
  const [publishError, setPublishError] = useState<string | null>(null)

  const reloadPublishIndex = async (): Promise<void> => {
    if (typeof window === 'undefined' || !window.ade?.team?.list) {
      setPublishIndex({})
      return
    }
    try {
      const index = await loadTaskDiscussionMessageIndex(
        (input) => window.ade.team.list(input),
        task.projectId,
        task.id
      )
      setPublishIndex(index)
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : '读取任务讨论公开状态失败')
    }
  }

  useEffect(() => {
    void controller.mountOrSync(task.projectId, task.id)
    void reloadTranscriptRef.current()
    void reloadPublishIndex()
  }, [controller, task.projectId, task.id, task.status, task.updatedAt, task.targetArtifactId])

  useEffect(() => () => controller.dispose(), [controller])

  const currentHandoff = handoff?.current ?? null
  const history = useMemo(() => handoff?.history ?? [], [handoff])

  const handleSend = async (reconcile = false): Promise<void> => {
    await controller.send(reconcile)
    await reloadTranscriptRef.current()
    await reloadPublishIndex()
  }

  const handlePublish = async (messageId: string): Promise<void> => {
    if (!window.ade?.team?.publishReference) {
      setPublishError('公开到项目聊天接口不可用')
      return
    }
    setPublishingId(messageId)
    setPublishError(null)
    const result = await publishTaskDiscussionMessage({
      projectId: task.projectId,
      taskId: task.id,
      messageId,
      publish: (input) => window.ade.team.publishReference(input)
    })
    setPublishingId(null)
    if (!result.ok) {
      setPublishError(result.error)
      return
    }
    await reloadTranscriptRef.current()
    await reloadPublishIndex()
  }

  return (
    <div className="space-y-3">
      <section aria-label="讨论与动态" className="rounded-xl bg-surface border border-border p-3 space-y-2" data-testid="d5d-discussion">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3 className="text-xs font-semibold text-foreground">讨论与动态</h3>
          <div className="flex items-center gap-1 flex-wrap">
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  void controller.setFilter(item.id)
                }}
                className={`px-1.5 py-0.5 rounded-md border text-[10px] cursor-pointer ${
                  filter === item.id ? 'bg-selected text-foreground border-border-hover' : 'bg-panel text-fg-subtle border-border'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-panel overflow-hidden">
          <Transcript
              compact
              maxHeightPx={300}
              projectId={task.projectId}
              messages={transcript.page.items}
              linkedBotMessages={transcript.page.linkedBotMessages}
              linkedHandoffs={transcript.page.linkedHandoffs}
              pendingToken={transcript.page.pendingPlanPreviewToken ?? null}
              tasks={[task]}
              loading={transcript.loading}
              loadingMore={transcript.loadingMore}
              hasMore={transcript.page.hasMore}
              onLoadMore={() => void transcript.loadMore()}
              loadMoreLabel="加载更早动态"
              currentTaskId={task.id}
              memberMetaById={memberMetaById}
              onOpenTask={(taskId) => useAdeStore.getState().selectTask(taskId)}
              renderMessageFooter={(message) => {
                const messageId = publishTargetMessageId(message)
                if (!messageId || !canPublishTaskDiscussionMessage(publishIndex[messageId], task.id)) {
                  return null
                }
                return (
                  <div className="mt-1">
                    <button
                      type="button"
                      data-testid={`task-publish-${messageId}`}
                      disabled={publishingId === messageId}
                      onClick={() => void handlePublish(messageId)}
                      className="text-[10px] text-info-fg hover:underline cursor-pointer disabled:opacity-60"
                    >
                      {publishingId === messageId ? '公开中…' : PUBLISH_TO_PROJECT_LABEL}
                    </button>
                  </div>
                )
              }}
              emptyState={
                !transcript.loading ? (
                  <p className="text-[10px] text-fg-muted py-2 text-center">暂无讨论或动态。</p>
                ) : undefined
              }
            />
          {transcript.error && (
            <p className="px-2 py-1 text-[10px] text-danger-fg border-t border-border">{transcript.error}</p>
          )}
          {publishError && (
            <p className="px-2 py-1 text-[10px] text-danger-fg border-t border-border" data-testid="task-publish-error">
              {publishError}
            </p>
          )}
          <div className="p-2 border-t border-border">
            <ConversationComposer
              variant="compact"
              draft={draft}
              onDraftChange={(value) => controller.setDraft(value)}
              onSend={() => void handleSend()}
              canSend={Boolean(draft.trim()) && !sending && !sendUncertain}
              sending={sending}
              isRunning={false}
              maxLength={8192}
              showAssetButton={false}
              agentSwitcher={null}
              placeholder="写下评论或问题（Enter 发送）"
              toolbarSlot={
                <label className="inline-flex items-center gap-1 text-[10px] text-fg-subtle cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={syncToProject}
                    onChange={(e) => controller.setSyncToProject(e.target.checked)}
                    className="accent-primary cursor-pointer"
                  />
                  <span>同步到项目聊天</span>
                </label>
              }
              footerSlot={
                <div className="space-y-1">
                  {error && (
                    <p className="text-[10px] text-danger-fg leading-snug">
                      {error}
                      {sendUncertain && (
                        <button type="button" onClick={() => void handleSend(true)} className="ml-2 underline cursor-pointer">
                          核对结果
                        </button>
                      )}
                    </p>
                  )}
                  <TaskCommentFooterHint syncToProject={syncToProject} />
                </div>
              }
            />
          </div>
        </div>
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
