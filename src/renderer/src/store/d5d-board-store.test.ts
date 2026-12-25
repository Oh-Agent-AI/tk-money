import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { chunkTaskIds, useAdeStore } from './useAdeStore'

function summary(taskId: string, satisfied: number, label: string): TaskBoardSummaryView {
  return {
    taskId,
    projectId: 'proj-1',
    status: 'todo',
    ready: satisfied === 3,
    dependency: { satisfied, total: 3, upstreams: [] },
    inputPorts: [],
    quality: null,
    primaryReason: { kind: satisfied === 3 ? 'ready' : 'waiting_upstream', label, detail: null },
    discussionCount: 0,
    handoffAvailable: false,
    briefCount: 0,
    hasOpenIssues: false,
    checkedAt: '2026-12-22T00:00:00.000Z'
  }
}

function installAdeMock(boardSummaries: ReturnType<typeof vi.fn>) {
  const empty = vi.fn(async () => [])
  vi.stubGlobal('window', {
    ade: {
      tasks: { list: empty, boardSummaries },
      publish: { list: empty },
      approvals: { list: empty },
      workbench: { summary: vi.fn(async () => null) },
      accounts: { list: empty },
      assets: { list: empty },
      audit: { list: empty }
    }
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  useAdeStore.setState({
    taskBoardSummaryByTaskId: {},
    taskWorkContextByTaskId: {},
    taskPlanChangeHistoryByTaskId: {}
  })
})

describe('D5-D BD06 · 看板摘要批量分页与乱序保护', () => {
  it('批量摘要每批最多 100 张，随可见卡片增长分批请求', async () => {
    expect(chunkTaskIds(Array.from({ length: 250 }, (_, index) => `task-${index}`), 100).map((chunk) => chunk.length))
      .toEqual([100, 100, 50])
    const boardSummaries = vi.fn(async (_projectId: string, taskIds: string[]) =>
      taskIds.map((taskId) => summary(taskId, 3, '可推进'))
    )
    installAdeMock(boardSummaries)
    const ids = Array.from({ length: 250 }, (_, index) => `task-${index}`)
    const result = await useAdeStore.getState().loadTaskBoardSummaries('proj-1', ids)
    expect(result).toHaveLength(250)
    expect(boardSummaries).toHaveBeenCalledTimes(3)
    expect(boardSummaries.mock.calls.map((call) => call[1].length)).toEqual([100, 100, 50])
  })

  it('旧请求迟到不覆盖同一任务的新结果，仍写入其他任务', async () => {
    let resolveOld!: (value: TaskBoardSummaryView[]) => void
    const boardSummaries = vi.fn()
      .mockImplementationOnce(() => new Promise<TaskBoardSummaryView[]>((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce([summary('task-1', 2, '等待上游签收 2/3')])
    installAdeMock(boardSummaries)

    const oldRequest = useAdeStore.getState().loadTaskBoardSummaries('proj-1', ['task-1', 'task-2'])
    const newRequest = useAdeStore.getState().loadTaskBoardSummaries('proj-1', ['task-1'])
    expect(await newRequest).toEqual([summary('task-1', 2, '等待上游签收 2/3')])
    expect(useAdeStore.getState().taskBoardSummaryByTaskId['task-1']?.primaryReason.label).toBe('等待上游签收 2/3')

    resolveOld([summary('task-1', 0, '等待上游签收 0/3'), summary('task-2', 0, '等待上游签收 0/3')])
    await oldRequest
    expect(useAdeStore.getState().taskBoardSummaryByTaskId['task-1']?.primaryReason.label).toBe('等待上游签收 2/3')
    expect(useAdeStore.getState().taskBoardSummaryByTaskId['task-2']?.primaryReason.label).toBe('等待上游签收 0/3')
  })
})

it('保留上次看板数据并标明失败，成功刷新后恢复', async () => {
  const read = vi.fn().mockResolvedValueOnce([summary('task', 2, '等待')])
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([summary('task', 3, '已就绪')])
  installAdeMock(read)
  const refresh = () => useAdeStore.getState().loadTaskBoardSummaries('proj-1', ['task'])
  await refresh()
  await refresh()
  expect(useAdeStore.getState().boardReadFailed.task).toBe(true)
  expect(useAdeStore.getState().taskBoardSummaryByTaskId.task?.dependency.satisfied).toBe(2)
  await refresh()
  expect(useAdeStore.getState().boardReadFailed.task).toBe(false)
  expect(useAdeStore.getState().taskBoardSummaryByTaskId.task?.dependency.satisfied).toBe(3)
})
