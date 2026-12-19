import { describe, expect, it } from 'vitest'
import type { AgentRun, Asset, Task, TaskStatus } from '@shared/contracts'
import {
  BOARD_STAGE_COLUMNS,
  buildStageBoardModel,
  isAllocatedAssignee,
  projectTaskStage,
  summarizeStageFocus
} from './board-stages'

let seq = 0

function makeTask(overrides: Partial<Task> & { status: TaskStatus }): Task {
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

function makeAsset(
  overrides: Partial<Asset> & { taskId: string; verificationStatus: Asset['verificationStatus'] }
): Asset {
  seq += 1
  return {
    id: overrides.id ?? `asset-${seq}`,
    projectId: 'proj-1',
    skuId: null,
    runId: null,
    versionNo: 1,
    inputHash: null,
    outputLabel: null,
    kind: 'generated_video',
    filePath: '/tmp/asset.mp4',
    sha256: 'abc',
    durationMs: null,
    metadataJson: '{}',
    createdAt: '2026-12-19T00:00:00.000Z',
    ...overrides
  }
}

function makeRun(overrides: Partial<AgentRun> & { taskId: string }): AgentRun {
  seq += 1
  return {
    id: overrides.id ?? `run-${seq}`,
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

describe('isAllocatedAssignee', () => {
  it('默认占位与角色名不能独立证明已分配（§4.2 规则 5）', () => {
    expect(isAllocatedAssignee('')).toBe(false)
    expect(isAllocatedAssignee('  ')).toBe(false)
    expect(isAllocatedAssignee('未指派')).toBe(false)
    expect(isAllocatedAssignee('research')).toBe(false)
    expect(isAllocatedAssignee('growth_analyst')).toBe(false)
    expect(isAllocatedAssignee('小林')).toBe(true)
  })
})

describe('projectTaskStage', () => {
  it('AT41：默认角色、有效指派、撤销指派、启动运行依次投影为待分配、已分配、待分配、执行中', () => {
    const roleOnly = projectTaskStage(makeTask({ status: 'todo', assignee: 'research' }))
    expect(roleOnly.stage).toBe('backlog')
    expect(roleOnly.assigneeUnverified).toBe(true)

    const assigned = projectTaskStage(makeTask({ status: 'todo', assignee: '小林' }))
    expect(assigned.stage).toBe('assigned')
    expect(assigned.assigneeUnverified).toBe(false)

    const revoked = projectTaskStage(makeTask({ status: 'todo', assignee: '未指派' }))
    expect(revoked.stage).toBe('backlog')

    const running = projectTaskStage(
      makeTask({ status: 'running', assignee: '小林', startedAt: '2026-12-19T01:00:00.000Z' })
    )
    expect(running.stage).toBe('running')
  })

  it('AT42：同一任务同时失败、待授权、停止未知——关注总数为一，保留多项原因，标记禁用重试与转交', () => {
    const task = makeTask({
      status: 'failed',
      blockedReason: '预算待授权',
      startedAt: '2026-12-19T01:00:00.000Z'
    })
    const runs = [makeRun({ taskId: task.id, stopBlockedReason: '停止请求未确认' })]
    const projection = projectTaskStage(task, { runs })

    expect(projection.failed).toBe(true)
    expect(projection.stopUnverified).toBe(true)
    expect(projection.focus).toContain('failed')
    expect(projection.focus).toContain('blocked')
    expect(projection.note).toContain('预算待授权')
    expect(projection.note).toContain('禁用重试与转交')

    const summary = summarizeStageFocus([{ task, projection }])
    expect(summary.counts.failed).toBe(1)
    expect(summary.counts.blocked).toBe(1)
    expect(summary.total).toBe(1)

    // 停止未确认时不得恢复为可重派状态：仍显示待核实
    expect(projection.attention).toBe(true)
  })

  it('检查排队与失败未决留在待检查；返工启动回到执行中（§4.2 规则 2）', () => {
    const queued = makeTask({ status: 'running' })
    const pendingAsset = makeAsset({ taskId: queued.id, verificationStatus: 'pending_verification' })
    const queuedProjection = projectTaskStage(queued, { candidateAssets: [pendingAsset] })
    expect(queuedProjection.stage).toBe('checking')
    expect(queuedProjection.note).toContain('检查排队中')

    const rejected = makeTask({ status: 'review' })
    const badAsset = makeAsset({ taskId: rejected.id, verificationStatus: 'unplayable' })
    const rejectedProjection = projectTaskStage(rejected, { candidateAssets: [badAsset] })
    expect(rejectedProjection.stage).toBe('checking')
    expect(rejectedProjection.blocked).toBe(true)
    expect(rejectedProjection.focus).toContain('blocked')

    const rework = makeTask({ status: 'running' })
    const staleAsset = makeAsset({ taskId: rework.id, verificationStatus: 'missing_source' })
    const reworkProjection = projectTaskStage(rework, { candidateAssets: [staleAsset] })
    expect(reworkProjection.stage).toBe('running')
    expect(reworkProjection.note).toContain('返工中')
  })

  it('review 且检查通过进入待验收；报告通过而宿主尚未提交 review 保持原阶段（§4.2 规则 3）', () => {
    const ready = makeTask({ status: 'review' })
    const goodAsset = makeAsset({ taskId: ready.id, verificationStatus: 'verified' })
    expect(projectTaskStage(ready, { candidateAssets: [goodAsset] }).stage).toBe('review')

    // 历史任务未声明检查要求：沿用现有规则直接进入待验收
    expect(projectTaskStage(makeTask({ status: 'review' })).stage).toBe('review')

    const notSubmitted = makeTask({ status: 'running' })
    const verifiedAsset = makeAsset({
      taskId: notSubmitted.id,
      verificationStatus: 'verified'
    })
    const projection = projectTaskStage(notSubmitted, { candidateAssets: [verifiedAsset] })
    expect(projection.stage).toBe('running')
    expect(projection.awaitingSubmit).toBe(true)
    expect(projection.note).toContain('等待提交验收')
  })

  it('needs_you、failed 按已启动、有效指派、待分配依次回退并保留关注标记（§4.2 规则 4）', () => {
    const started = projectTaskStage(
      makeTask({ status: 'needs_you', startedAt: '2026-12-19T01:00:00.000Z' })
    )
    expect(started.stage).toBe('running')
    expect(started.attention).toBe(true)
    expect(started.focus).toContain('needs_you')

    const assignedOnly = projectTaskStage(
      makeTask({ status: 'failed', assignee: '小林' })
    )
    expect(assignedOnly.stage).toBe('assigned')
    expect(assignedOnly.failed).toBe(true)
    expect(assignedOnly.focus).toContain('failed')

    const bare = projectTaskStage(makeTask({ status: 'failed' }))
    expect(bare.stage).toBe('backlog')
    expect(bare.failed).toBe(true)
  })

  it('done 保留未结清费用与停止风险的对账提示（§4.2 规则 1）', () => {
    const clean = projectTaskStage(
      makeTask({ status: 'done', actualCostUsd: 2, actualCostRecorded: true })
    )
    expect(clean.stage).toBe('done')
    expect(clean.note).toBeNull()

    const unclear = makeTask({
      status: 'done',
      actualCostUsd: 1.5,
      actualCostRecorded: false
    })
    const runs = [makeRun({ taskId: unclear.id, stopBlockedReason: '停止请求未确认' })]
    const flagged = projectTaskStage(unclear, { runs })
    expect(flagged.blocked).toBe(true)
    expect(flagged.note).toContain('费用待对账')
    expect(flagged.note).toContain('停止待核实')
    expect(flagged.focus).toContain('blocked')
  })

  it('cancelled 归档且不占主列（§4.2 规则 1）', () => {
    const projection = projectTaskStage(makeTask({ status: 'cancelled' }))
    expect(projection.stage).toBe('archived')
    expect(projection.focus).toEqual([])
  })
})

describe('buildStageBoardModel', () => {
  it('AT40：七种历史状态同一投影，每张卡片只进一个主列，取消可查，失败不丢失', () => {
    const tasks: Task[] = [
      makeTask({ id: 't-todo', status: 'todo', assignee: '小林' }),
      makeTask({ id: 't-running', status: 'running' }),
      makeTask({ id: 't-needs', status: 'needs_you', blockedReason: '等待素材' }),
      makeTask({ id: 't-review', status: 'review' }),
      makeTask({ id: 't-done', status: 'done' }),
      makeTask({ id: 't-failed', status: 'failed', startedAt: '2026-12-19T01:00:00.000Z' }),
      makeTask({ id: 't-cancelled', status: 'cancelled' })
    ]
    const assets = [
      makeAsset({ id: 'asset-review', taskId: 't-review', verificationStatus: 'verified' })
    ]

    const first = buildStageBoardModel(tasks, assets)
    const second = buildStageBoardModel(tasks, assets)
    // 项目视图与全局视图共用同一模型：同一任务两处阶段一致
    expect(second.projections.get('t-running')).toEqual(first.projections.get('t-running'))

    const stagedIds = first.columns.flatMap((entry) => entry.tasks.map((t) => t.id))
    const allIds = [...stagedIds, ...first.archived.map((t) => t.id)]
    expect(new Set(allIds).size).toBe(allIds.length)
    expect(allIds.sort()).toEqual(tasks.map((t) => t.id).sort())

    expect(first.archived.map((t) => t.id)).toEqual(['t-cancelled'])
    expect(stagedIds).toContain('t-failed')
    expect(first.columns.map((entry) => entry.col.id)).toEqual(
      BOARD_STAGE_COLUMNS.map((col) => col.id)
    )
    expect(first.projections.get('t-needs')?.focus).toContain('needs_you')
    expect(first.projections.get('t-review')?.stage).toBe('review')
  })

  it('关注总数按任务去重：一个任务命中多类只计一（§4.3）', () => {
    const multi = makeTask({
      status: 'failed',
      blockedReason: '资源冲突',
      startedAt: '2026-12-19T01:00:00.000Z'
    })
    const review = makeTask({ status: 'review' })
    const model = buildStageBoardModel([multi, review], [])
    expect(model.focus.total).toBe(2)
    expect(model.focus.counts.blocked).toBe(1)
    expect(model.focus.counts.failed).toBe(1)
    expect(model.focus.counts.review).toBe(1)
  })

  it('候选产物按 targetArtifactId 精确匹配，历史任务回退任务关联（§4.2 规则 2）', () => {
    const task = makeTask({ status: 'running', targetArtifactId: 'asset-new' })
    const assets = [
      makeAsset({ id: 'asset-old', taskId: task.id, verificationStatus: 'unplayable' }),
      makeAsset({ id: 'asset-new', taskId: task.id, verificationStatus: 'verified' })
    ]
    const projection = buildStageBoardModel([task], assets).projections.get(task.id)
    expect(projection?.stage).toBe('running')
    expect(projection?.awaitingSubmit).toBe(true)
  })
})
