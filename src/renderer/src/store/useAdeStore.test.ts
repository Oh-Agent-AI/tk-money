/**
 * V1.5-02：useAdeStore 里两段与验收、协作摘要有关的胶水。
 *
 * - reviewTask：签收因候选版本变化被拒时，保留操作说明并刷新任务数据（AT43，冲突时刷新）；
 * - loadTaskCollaboration：同一任务的并发请求合并为一次，onLoaded 在写缓存之前调用（AT44）。
 *
 * 只替换 window.ade，其余走真实的 store 代码。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REVIEW_CANDIDATE_CHANGED_PREFIX, type Task } from '@shared/contracts'
import type { TaskCollaborationSummaryView } from '@shared/task-collaboration-view-contracts'
import { useAdeStore } from './useAdeStore'

const summary: TaskCollaborationSummaryView = {
  taskId: 'task-1',
  projectId: 'proj-1',
  taskStatus: 'running',
  owner: '小周',
  ownerUnverified: false,
  runtimeId: 'cli_codex',
  activeWorkerCount: 2,
  workerCount: 2,
  workers: [],
  messages: [],
  readAt: '2026-12-19T03:00:00.000Z'
}

function installAdeMock(tasks: Record<string, ReturnType<typeof vi.fn>>) {
  const empty = vi.fn(async () => [])
  const ade = {
    tasks: { list: empty, ...tasks },
    publish: { list: empty },
    approvals: { list: empty },
    workbench: { summary: vi.fn(async () => null) },
    accounts: { list: empty },
    assets: { list: empty },
    audit: { list: empty }
  }
  vi.stubGlobal('window', { ade })
  return ade
}

afterEach(() => {
  vi.unstubAllGlobals()
  useAdeStore.setState({ error: null, taskCollaborationByTaskId: {}, tasks: [], selectedProjectId: null })
})

describe('reviewTask 的候选冲突处理（AT43）', () => {
  const staleTask = { id: 'task-1', projectId: 'proj-1', status: 'review' } as Task
  const currentTask = {
    id: 'task-1',
    projectId: 'proj-1',
    status: 'review',
    targetArtifactId: 'artifact-v2'
  } as Task

  it('签收因候选版本变化被拒：保留操作说明，并刷新任务数据让卡片显示当前候选', async () => {
    // Electron 的 IPC 把宿主抛出的原因包在 Error 里，渲染层拿到的不是裸字符串
    const review = vi.fn(async () => {
      throw new Error(
        `Error invoking remote method 'ade:tasks:review': Error: ${REVIEW_CANDIDATE_CHANGED_PREFIX}这次审批针对的是 v1，当前候选是 v2`
      )
    })
    const list = vi.fn(async () => [currentTask])
    installAdeMock({ review, list })
    useAdeStore.setState({ selectedProjectId: 'proj-1', tasks: [staleTask], projects: [] })

    const result = await useAdeStore.getState().reviewTask({
      taskId: 'task-1',
      decision: 'approve',
      candidateArtifactId: 'artifact-v1'
    })

    expect(result).toBeNull()
    expect(review).toHaveBeenCalledTimes(1)
    expect(review).toHaveBeenCalledWith({
      taskId: 'task-1',
      decision: 'approve',
      candidateArtifactId: 'artifact-v1'
    })
    // 卡片上原来的 v1 换成了当前候选 v2，操作说明还在
    expect(useAdeStore.getState().tasks[0]!.targetArtifactId).toBe('artifact-v2')
    expect(useAdeStore.getState().error).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
  })

  it('其他验收失败不触发额外刷新，错误原样保留', async () => {
    const review = vi.fn(async () => {
      throw new Error('只有处于「待验收 (review)」状态的任务才能执行验收')
    })
    const list = vi.fn(async () => [currentTask])
    installAdeMock({ review, list })
    useAdeStore.setState({ selectedProjectId: 'proj-1', tasks: [staleTask], projects: [] })

    const result = await useAdeStore.getState().reviewTask({ taskId: 'task-1', decision: 'approve' })

    expect(result).toBeNull()
    expect(list).not.toHaveBeenCalled()
    expect(useAdeStore.getState().tasks).toEqual([staleTask])
    expect(useAdeStore.getState().error).toContain('待验收')
  })
})

describe('loadTaskCollaboration 的请求合并（AT44）', () => {
  it('同一任务的并发请求合并为一次；onLoaded 在写缓存之前调用', async () => {
    let release!: (value: TaskCollaborationSummaryView) => void
    const collaborationSummary = vi.fn(
      () => new Promise<TaskCollaborationSummaryView>((resolve) => { release = resolve })
    )
    installAdeMock({ collaborationSummary })

    const order: string[] = []
    const unsubscribe = useAdeStore.subscribe((state, previous) => {
      if (state.taskCollaborationByTaskId !== previous.taskCollaborationByTaskId) order.push('cache')
    })
    const onLoaded = vi.fn(() => { order.push('onLoaded') })

    const first = useAdeStore.getState().loadTaskCollaboration('task-1', onLoaded)
    const second = useAdeStore.getState().loadTaskCollaboration('task-1')
    expect(collaborationSummary).toHaveBeenCalledTimes(1)

    release(summary)
    expect(await first).toEqual(summary)
    expect(await second).toEqual(summary)
    unsubscribe()

    expect(onLoaded).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['onLoaded', 'cache'])
    expect(useAdeStore.getState().taskCollaborationByTaskId['task-1']).toEqual(summary)
  })

  it('读取失败返回 null 且不写缓存，之后可以重试', async () => {
    const collaborationSummary = vi.fn()
      .mockRejectedValueOnce(new Error('Task not found'))
      .mockResolvedValueOnce(summary)
    installAdeMock({ collaborationSummary })
    const onLoaded = vi.fn()

    expect(await useAdeStore.getState().loadTaskCollaboration('task-1', onLoaded)).toBeNull()
    expect(onLoaded).not.toHaveBeenCalled()
    expect(useAdeStore.getState().taskCollaborationByTaskId['task-1']).toBeUndefined()

    expect(await useAdeStore.getState().loadTaskCollaboration('task-1', onLoaded)).toEqual(summary)
    expect(onLoaded).toHaveBeenCalledTimes(1)
  })
})
