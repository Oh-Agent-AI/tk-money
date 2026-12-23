import type {
  TaskTimelineFilter,
  TaskTimelineItemView,
  TaskTimelinePageView,
  TeamReceipt,
  TeamSend
} from '@shared/team-contracts'
import type { TaskHandoffResultView } from '@shared/d5d-handoff-contracts'

export const TASK_DISCUSSION_PAGE_SIZE = 30

export function createDiscussionRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `d5d-${crypto.randomUUID()}`
  }
  return `d5d-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export interface TaskDiscussionState {
  taskKey: string
  filter: TaskTimelineFilter
  timeline: TaskTimelinePageView
  handoff: TaskHandoffResultView | null
  draft: string
  requestId: string
  syncToProject: boolean
  sending: boolean
  sendUncertain: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
}

export interface TaskDiscussionDeps {
  timeline: (
    projectId: string,
    taskId: string,
    options: { filter?: TaskTimelineFilter; cursor?: string | null; limit?: number }
  ) => Promise<TaskTimelinePageView>
  handoff: (projectId: string, taskId: string) => Promise<TaskHandoffResultView>
  send: (input: TeamSend) => Promise<TeamReceipt>
  refreshBoardSummary?: (projectId: string, taskIds: string[]) => void
  createRequestId?: () => string
  isAvailable?: () => boolean
  /** 为 false 时列表完全交给统一 ConversationTranscript 读取，控制器只维护交接卡，避免 timeline 双查询。 */
  loadTimeline?: boolean
}

function taskKeyOf(projectId: string, taskId: string): string {
  return `${projectId}:${taskId}`
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function mergeUniqueItems(
  current: readonly TaskTimelineItemView[],
  incoming: readonly TaskTimelineItemView[]
): TaskTimelineItemView[] {
  const seen = new Set(current.map((item) => item.sourceKey))
  const extra = incoming.filter((item) => !seen.has(item.sourceKey))
  return extra.length > 0 ? [...current, ...extra] : [...current]
}

export class TaskDiscussionController {
  private state: TaskDiscussionState
  private projectId: string
  private taskId: string
  private generation = 0
  private refreshSeq = 0
  private moreSeq = 0
  private sendSeq = 0
  private disposed = false
  private readonly listeners = new Set<() => void>()
  private readonly createRequestId: () => string

  constructor(projectId: string, taskId: string, private readonly deps: TaskDiscussionDeps) {
    this.projectId = projectId
    this.taskId = taskId
    this.createRequestId = deps.createRequestId ?? createDiscussionRequestId
    this.state = {
      taskKey: taskKeyOf(projectId, taskId),
      filter: 'all',
      timeline: { items: [], hasMore: false },
      handoff: null,
      draft: '',
      requestId: this.createRequestId(),
      syncToProject: true,
      sending: false,
      sendUncertain: false,
      loading: false,
      loadingMore: false,
      error: null
    }
  }

  getState = (): TaskDiscussionState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private patch(partial: Partial<TaskDiscussionState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...partial }
    for (const listener of this.listeners) listener()
  }

  private isAvailable(): boolean {
    return this.deps.isAvailable ? this.deps.isAvailable() : true
  }

  mountOrSync(projectId: string, taskId: string): Promise<void> | undefined {
    this.disposed = false
    const current = this.setTask(projectId, taskId)
    return current ?? this.reload()
  }

  setTask(projectId: string, taskId: string): Promise<void> | undefined {
    const nextKey = taskKeyOf(projectId, taskId)
    if (nextKey === this.state.taskKey) return undefined
    this.projectId = projectId
    this.taskId = taskId
    this.generation += 1
    this.refreshSeq += 1
    this.moreSeq += 1
    this.sendSeq += 1
    this.patch({
      taskKey: nextKey,
      filter: 'all',
      timeline: { items: [], hasMore: false },
      handoff: null,
      draft: '',
      requestId: this.createRequestId(),
      syncToProject: true,
      sending: false,
      sendUncertain: false,
      loading: false,
      loadingMore: false,
      error: null
    })
    return this.reload()
  }

  setFilter(filter: TaskTimelineFilter): Promise<void> | undefined {
    if (filter === this.state.filter) return undefined
    this.generation += 1
    this.moreSeq += 1
    this.patch({
      filter,
      timeline: { items: [], hasMore: false },
      loadingMore: false,
      error: null
    })
    return this.deps.loadTimeline === false ? undefined : this.reload()
  }

  setDraft(draft: string): void {
    this.patch({ draft, requestId: this.createRequestId(), sendUncertain: false })
  }

  setSyncToProject(syncToProject: boolean): void {
    this.patch({ syncToProject })
  }

  async reload(): Promise<void> {
    if (this.disposed) return
    const projectId = this.projectId
    const taskId = this.taskId
    const taskKey = this.state.taskKey
    const filter = this.state.filter
    const gen = ++this.generation
    const seq = ++this.refreshSeq
    this.moreSeq += 1

    if (!this.isAvailable()) {
      this.patch({ loading: false, loadingMore: false })
      return
    }

    this.patch({ loading: true, loadingMore: false, error: null })
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.generation === gen &&
      this.refreshSeq === seq &&
      this.state.taskKey === taskKey &&
      this.state.filter === filter

    try {
      const loadTimeline = this.deps.loadTimeline !== false
      const [page, handoffResult] = await Promise.all([
        loadTimeline ? this.deps.timeline(projectId, taskId, { filter, limit: TASK_DISCUSSION_PAGE_SIZE }) : Promise.resolve(null),
        this.deps.handoff(projectId, taskId)
      ])
      if (!isCurrent()) return
      this.patch({
        ...(page ? { timeline: page } : {}),
        handoff: handoffResult,
        loading: false,
        loadingMore: false,
        error: null
      })
    } catch (err) {
      if (!isCurrent()) return
      this.patch({ loading: false, loadingMore: false, error: errorMessage(err) })
    }
  }

  async loadMore(): Promise<void> {
    if (this.deps.loadTimeline === false) return
    if (this.disposed || this.state.loading || this.state.loadingMore) return
    if (!this.state.timeline.hasMore || !this.state.timeline.nextCursor || !this.isAvailable()) return

    const projectId = this.projectId
    const taskId = this.taskId
    const taskKey = this.state.taskKey
    const filter = this.state.filter
    const cursor = this.state.timeline.nextCursor
    const gen = this.generation
    const seq = ++this.moreSeq

    this.patch({ loadingMore: true, error: null })
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.generation === gen &&
      this.moreSeq === seq &&
      this.state.taskKey === taskKey &&
      this.state.filter === filter &&
      this.state.timeline.nextCursor === cursor

    try {
      const page = await this.deps.timeline(projectId, taskId, {
        filter,
        cursor,
        limit: TASK_DISCUSSION_PAGE_SIZE
      })
      if (!isCurrent()) return
      const items = mergeUniqueItems(this.state.timeline.items, page.items)
      this.patch({
        timeline: { ...page, items },
        loadingMore: false,
        error: null
      })
    } catch (err) {
      if (!isCurrent()) return
      this.patch({ loadingMore: false, error: errorMessage(err) })
    }
  }

  async send(reconcile = false): Promise<void> {
    if (this.state.sendUncertain && !reconcile) return
    const snapshot = {
      projectId: this.projectId,
      taskId: this.taskId,
      taskKey: this.state.taskKey,
      requestId: this.state.requestId,
      draft: this.state.draft,
      text: this.state.draft.trim(),
      syncToProject: this.state.syncToProject
    }
    if (!snapshot.text || this.state.sending || !this.isAvailable()) return

    const seq = ++this.sendSeq
    this.patch({ sending: true, error: null })
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.sendSeq === seq &&
      this.state.taskKey === snapshot.taskKey &&
      this.projectId === snapshot.projectId &&
      this.taskId === snapshot.taskId

    try {
      const receipt = await this.deps.send({
        projectId: snapshot.projectId,
        clientRequestId: snapshot.requestId,
        operationKind: 'message',
        text: snapshot.text,
        taskId: snapshot.taskId,
        mode: 'discuss',
        publishToProject: snapshot.syncToProject
      })
      if (!isCurrent()) return
      if (receipt.sendState === 'uncertain') {
        this.patch({
          sending: false,
          sendUncertain: true,
          error: '请求已发出但回执未确认，请先核对结果，不要直接重发'
        })
        if (reconcile) void this.reload()
        return
      }
      if (receipt.status === 'blocked') {
        this.patch({
          sending: false,
          error: `留言未发送：${receipt.reasonCode ?? '被宿主阻止'}`
        })
        return
      }

      const draftUnchanged = this.state.draft === snapshot.draft
      this.patch({
        sending: false,
        sendUncertain: false,
        ...(draftUnchanged ? { draft: '', requestId: this.createRequestId() } : {})
      })
      if (isCurrent()) {
        if (this.deps.loadTimeline !== false) void this.reload()
        this.deps.refreshBoardSummary?.(snapshot.projectId, [snapshot.taskId])
      }
    } catch (err) {
      if (!isCurrent()) return
      this.patch({ sending: false, sendUncertain: false, error: errorMessage(err) })
    }
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.refreshSeq += 1
    this.moreSeq += 1
    this.sendSeq += 1
  }
}
