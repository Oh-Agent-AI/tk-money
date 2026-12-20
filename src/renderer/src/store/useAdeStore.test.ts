/**
 * V1.5-02：useAdeStore 里两段与验收、协作摘要有关的胶水。
 *
 * - reviewTask：签收因候选版本变化被拒时，保留操作说明并刷新任务数据（AT43，冲突时刷新）；
 * - loadTaskCollaboration：同一任务的并发请求合并为一次，onLoaded 在写缓存之前调用（AT44）；
 * - 停止摘要：不同集合与人工对账后的请求按 taskId 防乱序覆盖（AT-R03）。
 *
 * 只替换 window.ade，其余走真实的 store 代码。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REVIEW_CANDIDATE_CHANGED_PREFIX, type Task, type TaskStopSummaryView } from '@shared/contracts'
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
  useAdeStore.setState({
    error: null,
    taskCollaborationByTaskId: {},
    taskStopSummaryByTaskId: {},
    taskCandidateCheckByTaskId: {},
    taskRunsByTaskId: {},
    tasks: [],
    selectedProjectId: null
  })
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


function stopSummary(taskId: string, stopUnverified: boolean): TaskStopSummaryView {
  return {
    taskId,
    projectId: 'proj-1',
    stopUnverified,
    reason: stopUnverified ? '停止结果待核实' : null
  }
}

describe('AT-R03：停止风险摘要按 taskId 防止异步乱序覆盖', () => {
  it('不同任务集合交叉查询时，旧批量响应不能覆盖同一任务的新状态，但仍能写入其他任务', async () => {
    let resolveOld!: (value: TaskStopSummaryView[]) => void
    const stopSummaries = vi.fn()
      .mockImplementationOnce(() => new Promise<TaskStopSummaryView[]>((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce([stopSummary('task-1', false)])
    installAdeMock({ stopSummaries })

    const oldRequest = useAdeStore.getState().loadTaskStopSummaries(['task-1', 'task-2'])
    const newRequest = useAdeStore.getState().loadTaskStopSummaries(['task-1'])
    expect(stopSummaries).toHaveBeenCalledTimes(2)
    expect(await newRequest).toEqual([stopSummary('task-1', false)])
    expect(useAdeStore.getState().taskStopSummaryByTaskId['task-1']?.stopUnverified).toBe(false)

    resolveOld([stopSummary('task-1', true), stopSummary('task-2', true)])
    await oldRequest
    expect(useAdeStore.getState().taskStopSummaryByTaskId['task-1']?.stopUnverified).toBe(false)
    expect(useAdeStore.getState().taskStopSummaryByTaskId['task-2']?.stopUnverified).toBe(true)
  })

  it('人工对账成功会强制发起新读取并使旧请求失效；旧风险响应迟到也不复活', async () => {
    let resolveOld!: (value: TaskStopSummaryView[]) => void
    const stopSummaries = vi.fn()
      .mockImplementationOnce(() => new Promise<TaskStopSummaryView[]>((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce([stopSummary('task-1', false)])
    const task = { id: 'task-1', projectId: 'proj-1', status: 'needs_you' } as Task
    const reconcileStop = vi.fn(async () => task)
    const listRuns = vi.fn(async () => [])
    installAdeMock({ stopSummaries, reconcileStop, listRuns })
    useAdeStore.setState({ taskStopSummaryByTaskId: { 'task-1': stopSummary('task-1', true) } })

    const oldRequest = useAdeStore.getState().loadTaskStopSummaries(['task-1'])
    expect(await useAdeStore.getState().reconcileStoppedTask('task-1', '已核实进程退出')).toEqual(task)
    expect(reconcileStop).toHaveBeenCalledWith('task-1', '已核实进程退出')
    expect(stopSummaries).toHaveBeenCalledTimes(2)
    expect(stopSummaries).toHaveBeenNthCalledWith(2, ['task-1'])
    expect(useAdeStore.getState().taskStopSummaryByTaskId['task-1']?.stopUnverified).toBe(false)

    resolveOld([stopSummary('task-1', true)])
    await oldRequest
    expect(useAdeStore.getState().taskStopSummaryByTaskId['task-1']?.stopUnverified).toBe(false)
  })
})
