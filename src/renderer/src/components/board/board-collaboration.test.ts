import { describe, expect, it } from 'vitest'
import type { AgentRun, Task } from '@shared/contracts'
import type { TaskCollaborationSummaryView } from '@shared/task-collaboration-view-contracts'
import { collaborationCardLine, latestObservedRun } from './board-collaboration'

let seq = 0

function makeTask(overrides: Partial<Task> = {}): Task {
  seq += 1
  const id = overrides.id ?? `task-${seq}`
  return {
    id,
    projectId: 'proj-1',
    accountTrackId: null,
    skuId: null,
    benchmarkId: null,
    parentTaskId: null,
    sprintId: null,
    addedInSprint: false,
    taskType: 'content',
    title: `任务 ${id}`,
    deliverable: '交付物',
    description: '',
    status: 'running',
    assignee: '',
    priority: 'P1',
    blockedReason: null,
    acceptanceCriteria: [],
    reviewFeedback: null,
    publishCopy: null,
    targetArtifactId: null,
    agentRole: 'research',
    skills: [],
    execution: null,
    executionContractError: null,
    objectiveId: null,
    contributesTo: null,
    inputRefs: null,
    stepCursor: null,
    estimatedCostUsd: 0,
    actualCostUsd: 0,
    retryCount: 0,
    outputSummary: null,
    errorMessage: null,
    isDemo: false,
    startedAt: null,
    completedAt: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides
  }
}

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  seq += 1
  return {
    id: overrides.id ?? `run-${seq}`,
    taskId: 'task-1',
    projectId: 'proj-1',
    agentRole: 'research',
    runtimeId: 'cli_codex',
    modelUsed: null,
    logPath: null,
    triggeredBy: 'user',
    status: 'succeeded',
    inputVersion: null,
    summary: null,
    artifactIds: [],
    errorMessage: null,
    costUsd: null,
    retryOfRunId: null,
    startedAt: '2026-12-19T00:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function makeSummary(overrides: Partial<TaskCollaborationSummaryView> = {}): TaskCollaborationSummaryView {
  return {
    taskId: 'task-1',
    projectId: 'proj-1',
    taskStatus: 'running',
    owner: null,
    ownerUnverified: false,
    runtimeId: null,
    activeWorkerCount: 0,
    workerCount: 0,
    workers: [],
    messages: [],
    readAt: '2026-12-19T00:00:00.000Z',
    ...overrides
  }
}

describe('collaborationCardLine（V1.5-02 卡片第二行）', () => {
  it('AT44：责任人不丢失——needs_you 等待时摘要里的主责人保持原值，活跃数按实际证据为 0', () => {
    const task = makeTask({ assignee: '小周', status: 'needs_you', blockedReason: '租约冲突' })
    const summary = makeSummary({
      taskId: task.id,
      owner: '小周',
      activeWorkerCount: 0,
      workerCount: 1
    })
    const line = collaborationCardLine(task, [], summary)
    expect(line.owner).toBe('小周')
    expect(line.ownerUnverified).toBe(false)
    expect(line.activeCollaborators).toBe(0)
  })

  it('两个 Worker 同时工作：活跃数来自宿主证据，Runtime 取最近运行观测', () => {
    const task = makeTask({ assignee: '小陈' })
    const runs = [
      makeRun({ taskId: task.id, runtimeId: 'cli_dsh', startedAt: '2026-12-19T01:00:00.000Z' }),
      makeRun({ taskId: task.id, runtimeId: 'cli_codex', startedAt: '2026-12-19T02:00:00.000Z' })
    ]
    const summary = makeSummary({ taskId: task.id, runtimeId: 'cli_codex', activeWorkerCount: 1, workerCount: 1 })
    const line = collaborationCardLine(task, runs, summary)
    expect(line.activeCollaborators).toBe(1)
    expect(line.runtimeId).toBe('cli_codex')
  })

  it('缺少观测值显示未确认：无摘要时活跃数为 null，Runtime 回退本地运行缓存，仍无则 null', () => {
    const task = makeTask({ assignee: 'research' })
    const withoutAnything = collaborationCardLine(task, undefined, undefined)
    expect(withoutAnything.owner).toBeNull()
    expect(withoutAnything.ownerUnverified).toBe(true)
    expect(withoutAnything.runtimeId).toBeNull()
    expect(withoutAnything.activeCollaborators).toBeNull()
    expect(withoutAnything.hasSummary).toBe(false)

    const withCachedRun = collaborationCardLine(task, [makeRun({ taskId: task.id })], undefined)
    expect(withCachedRun.runtimeId).toBe('cli_codex')
    expect(withCachedRun.activeCollaborators).toBeNull()

    // 未指派占位不算责任人，也不标记歧义
    const unassigned = collaborationCardLine(makeTask({ assignee: '未指派' }), [], undefined)
    expect(unassigned.owner).toBeNull()
    expect(unassigned.ownerUnverified).toBe(false)
  })
})

describe('latestObservedRun', () => {
  it('按开始时间取最近一次运行；无运行时为 null', () => {
    expect(latestObservedRun(undefined)).toBeNull()
    expect(latestObservedRun([])).toBeNull()
    const runs = [
      makeRun({ id: 'run-a', startedAt: '2026-12-19T01:00:00.000Z' }),
      makeRun({ id: 'run-b', startedAt: '2026-12-19T02:00:00.000Z' })
    ]
    expect(latestObservedRun(runs)?.id).toBe('run-b')
    const sameTime = [
      makeRun({ id: 'run-b', startedAt: '2026-12-19T02:00:00.000Z' }),
      makeRun({ id: 'run-a', startedAt: '2026-12-19T02:00:00.000Z' })
    ]
    expect(latestObservedRun(sameTime)?.id).toBe('run-b')
  })
})
