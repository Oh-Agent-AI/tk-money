import { describe, expect, it } from 'vitest'
import type { AgentRun, Task } from '@shared/contracts'
import type { TaskCollaborationSummaryView } from '@shared/task-collaboration-view-contracts'
import {
  COLLABORATION_SUMMARY_REFRESH_MS,
  CollaborationSummaryTracker,
  collaborationCardLine,
  collaborationEvidence,
  hasActiveRun,
  latestObservedRun
} from './board-collaboration'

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

describe('协作摘要何时重读（AT44：活跃数按实际证据更新）', () => {
  const T0 = Date.parse('2026-12-19T03:00:00.000Z')
  const fresh = makeSummary({ readAt: new Date(T0).toISOString() })

  it('运行证据签名：事实不变则不变，任务状态、候选、执行标记或运行状态任一变化则不同', () => {
    const task = makeTask({ id: 'task-ev', status: 'running' })
    const runs = [makeRun({ id: 'run-1', status: 'running' })]
    const base = collaborationEvidence(task, runs, true)
    expect(collaborationEvidence({ ...task }, [makeRun({ id: 'run-1', status: 'running' })], true)).toBe(base)
    expect(collaborationEvidence({ ...task, status: 'review' }, runs, true)).not.toBe(base)
    expect(collaborationEvidence({ ...task, targetArtifactId: 'artifact-v2' }, runs, true)).not.toBe(base)
    expect(collaborationEvidence(task, runs, false)).not.toBe(base)
    // Worker 的运行从 running 变成 failed（转人工等待）：证据变了
    expect(collaborationEvidence(task, [makeRun({ id: 'run-1', status: 'failed' })], true)).not.toBe(base)
    // 运行清单多出一个运行也算证据变化
    expect(
      collaborationEvidence(
        task,
        [makeRun({ id: 'run-1', status: 'running' }), makeRun({ id: 'run-2', status: 'running' })],
        true
      )
    ).not.toBe(base)
  })

  it('AT44：Worker 运行结束后证据变化，摘要重读，活跃数才会回落；空闲后证据不变则零请求', () => {
    const tracker = new CollaborationSummaryTracker()
    const task = makeTask({ id: 'task-at44', status: 'running' })
    const working = collaborationEvidence(task, [makeRun({ id: 'run-w1', status: 'running' })], true)
    // 没有缓存：读
    expect(tracker.due(task.id, working, undefined, true, T0)).toBe(true)
    tracker.markLoaded(task.id, working)
    // 证据没变且缓存还新：不读
    expect(tracker.due(task.id, working, fresh, true, T0 + 1_000)).toBe(false)

    // Worker 运行结束、任务不再执行：证据变了，重读
    const idle = collaborationEvidence(task, [makeRun({ id: 'run-w1', status: 'failed' })], false)
    expect(tracker.due(task.id, idle, fresh, false, T0 + 1_000)).toBe(true)
    tracker.markLoaded(task.id, idle)
    // 空闲后证据不变：即使缓存很旧也不重读
    expect(tracker.due(task.id, idle, fresh, false, T0 + 3_600_000)).toBe(false)
  })

  it('任务在跑时缓存过了刷新间隔就重读，活跃数不会停在第一次读取的值', () => {
    const tracker = new CollaborationSummaryTracker()
    tracker.markLoaded('task-live', 'same-evidence')
    expect(tracker.due('task-live', 'same-evidence', fresh, true, T0 + COLLABORATION_SUMMARY_REFRESH_MS - 1)).toBe(false)
    expect(tracker.due('task-live', 'same-evidence', fresh, true, T0 + COLLABORATION_SUMMARY_REFRESH_MS + 1)).toBe(true)
    // 读取时间无法解析：按需要重读处理
    expect(tracker.due('task-live', 'same-evidence', makeSummary({ readAt: 'not-a-date' }), true, T0)).toBe(true)
  })

  it('读取失败不会留下证据记录，下次仍会重读；缓存被清空后也重读', () => {
    const tracker = new CollaborationSummaryTracker()
    // 缓存里有值但本记录没有读取成功的证据（上次读取失败或缓存来自别处）：仍然要读
    expect(tracker.due('task-x', 'e1', fresh, false, T0)).toBe(true)
    tracker.markLoaded('task-x', 'e1')
    expect(tracker.due('task-x', 'e1', fresh, false, T0)).toBe(false)
    expect(tracker.due('task-x', 'e1', undefined, false, T0)).toBe(true)
  })

  it('有运行证据：任务自身在执行，或运行清单里有 running（含 Worker scope 的运行）', () => {
    expect(hasActiveRun(undefined, undefined)).toBe(false)
    expect(hasActiveRun([], false)).toBe(false)
    expect(hasActiveRun(undefined, true)).toBe(true)
    expect(hasActiveRun([makeRun({ status: 'succeeded' })], false)).toBe(false)
    expect(hasActiveRun([makeRun({ status: 'running' })], false)).toBe(true)
  })
})
