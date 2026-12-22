/**
 * 审查 FIX-02 / FIX-05 回归：六阶段与真实验收/检查状态一致、停止风险与关注区去重及取消风险可见。
 */
import { describe, expect, it } from 'vitest'
import type {
  AgentRun,
  Asset,
  Task,
  TaskCandidateCheckSummaryView,
  TaskStatus,
  TaskStopSummaryView
} from '@shared/contracts'
import { taskCollaborationOwner } from '@shared/task-collaboration-view-contracts'
import {
  buildStageBoardModel,
  isAllocatedAssignee,
  projectTaskStage,
  selectStageReconcileTasks,
  summarizeStageFocus,
  type TaskStageProjection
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
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides
  }
}

function makeAsset(
  overrides: Partial<Asset> & { id: string; taskId: string; verificationStatus: Asset['verificationStatus'] }
): Asset {
  return {
    projectId: 'proj-1',
    skuId: null,
    runId: null,
    versionNo: 1,
    inputHash: null,
    outputLabel: null,
    kind: 'document',
    filePath: `/tmp/${overrides.id}.md`,
    sha256: `sha-${overrides.id}`,
    durationMs: null,
    metadataJson: '{}',
    createdAt: '2026-12-20T00:00:00.000Z',
    ...overrides
  }
}

function makeRun(overrides: Partial<AgentRun> & { id: string; taskId: string }): AgentRun {
  return {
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
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

describe('审查 FIX-02：六阶段与验收/检查状态一致（五种场景 + 未指派区分）', () => {
  it('人工内容包 / Workflow 已提交验收（review + 资产 pending_verification）进入待验收并计入 review 关注', () => {
    for (const taskType of ['content', 'general'] as const) {
      const task = makeTask({
        status: 'review',
        taskType,
        targetArtifactId: 'cand-1'
      })
      const assets = [
        makeAsset({ id: 'cand-1', taskId: task.id, verificationStatus: 'pending_verification' })
      ]
      const model = buildStageBoardModel([task], assets)
      const projection = model.projections.get(task.id)!
      expect(projection.stage).toBe('review')
      expect(projection.focus).toContain('review')
      expect(projection.note ?? '').not.toContain('检查排队中')
      expect(model.focus.counts.review).toBe(1)
      const reviewCol = model.columns.find((c) => c.col.id === 'review')!
      expect(reviewCol.tasks.map((t) => t.id)).toEqual([task.id])
      const checkingCol = model.columns.find((c) => c.col.id === 'checking')!
      expect(checkingCol.tasks).toHaveLength(0)
    }
  })

  it('用户已退回修改（todo + reviewFeedback）：回到待执行列，被退回旧候选只留历史，不再显示检查排队', () => {
    const oldPending = makeAsset({
      id: 'old-pending',
      taskId: 'task-returned-1',
      verificationStatus: 'pending_verification'
    })
    const oldFailed = makeAsset({
      id: 'old-failed',
      taskId: 'task-returned-2',
      verificationStatus: 'unplayable'
    })
    const assignedReturned = makeTask({
      id: 'task-returned-1',
      status: 'todo',
      assignee: '小林',
      reviewFeedback: '请补充来源',
      targetArtifactId: 'old-pending'
    })
    const backlogReturned = makeTask({
      id: 'task-returned-2',
      status: 'todo',
      assignee: '未指派',
      reviewFeedback: '请补充来源',
      targetArtifactId: 'old-failed'
    })
    const model = buildStageBoardModel(
      [assignedReturned, backlogReturned],
      [oldPending, oldFailed]
    )
    const p1 = model.projections.get(assignedReturned.id)!
    const p2 = model.projections.get(backlogReturned.id)!
    expect(p1.stage).toBe('assigned')
    expect(p2.stage).toBe('backlog')
    for (const p of [p1, p2]) {
      expect(p.stage).not.toBe('checking')
      expect(p.note ?? '').not.toContain('检查排队中')
      expect(p.note).toContain('已退回待返工')
      expect(p.focus).not.toContain('review')
    }
  })

  it('review 下当前候选检查失败仍留在待检查并标阻塞（不把 review 简单提到失败检查之前）', () => {
    const task = makeTask({ status: 'review', targetArtifactId: 'bad-1' })
    const bad = makeAsset({ id: 'bad-1', taskId: task.id, verificationStatus: 'unplayable' })
    const model = buildStageBoardModel([task], [bad])
    const p = model.projections.get(task.id)!
    expect(p.stage).toBe('checking')
    expect(p.blocked).toBe(true)
    expect(p.focus).toContain('blocked')
    expect(p.focus).not.toContain('review')
    expect(model.focus.counts.review).toBe(0)
  })

  it('旧产物残留不劫持当前候选；重做中保持执行中', () => {
    const task = makeTask({
      status: 'review',
      targetArtifactId: 'cand-new',
      startedAt: '2026-12-20T01:00:00.000Z'
    })
    const assets = [
      makeAsset({ id: 'cand-old', taskId: task.id, verificationStatus: 'unplayable' }),
      makeAsset({ id: 'cand-new', taskId: task.id, verificationStatus: 'pending_verification' })
    ]
    const model = buildStageBoardModel([task], assets)
    expect(model.projections.get(task.id)!.stage).toBe('review')

    const rework = makeTask({ status: 'running', targetArtifactId: 'cand-old' })
    const reworkModel = buildStageBoardModel([rework], [
      makeAsset({ id: 'cand-old', taskId: rework.id, verificationStatus: 'unplayable' })
    ])
    const reworkP = reworkModel.projections.get(rework.id)!
    expect(reworkP.stage).toBe('running')
    expect(reworkP.note).toContain('返工中')
  })

  it('未指派与角色名歧义按 taskCollaborationOwner 区分：明确未指派不显示「负责人待核实」', () => {
    for (const label of ['', '未指派']) {
      expect(taskCollaborationOwner(label)).toEqual({ owner: null, unverified: false })
      expect(isAllocatedAssignee(label)).toBe(false)
      const p = projectTaskStage(makeTask({ status: 'todo', assignee: label }))
      expect(p.stage).toBe('backlog')
      expect(p.assigneeUnverified).toBe(false)
      expect(p.note ?? '').not.toContain('负责人待核实')
    }
    const roleAssignee = makeTask({ status: 'todo', assignee: 'research' })
    expect(taskCollaborationOwner('research').unverified).toBe(true)
    const roleP = projectTaskStage(roleAssignee)
    expect(roleP.stage).toBe('backlog')
    expect(roleP.assigneeUnverified).toBe(true)
    expect(roleP.note).toContain('负责人待核实')
  })
})

describe('审查 FIX-05：停止风险、归档风险可见与关注去重（AT42）', () => {
  it('done 同时有阻断与费用/停止风险时 blocked 只出现一次；分类计数与去重总数一致', () => {
    const done = makeTask({
      status: 'done',
      blockedReason: '外部风险说明',
      actualCostUsd: 2,
      actualCostRecorded: false
    })
    const runs = [
      makeRun({ id: 'r-stop', taskId: done.id, stopBlockedReason: '停止未确认（外部进程未退出）' })
    ]
    const p = projectTaskStage(done, { runs })
    expect(p.focus.filter((f) => f === 'blocked')).toHaveLength(1)
    expect(p.note?.split('；').length).toBe(new Set(p.note?.split('；')).size)

    const duplicateSummary = summarizeStageFocus([
      { task: done, projection: { ...p, focus: ['blocked', 'review'] } },
      { task: done, projection: { ...p, focus: ['blocked', 'failed'] } }
    ])
    expect(duplicateSummary.total).toBe(1)
    expect(duplicateSummary.counts).toEqual({
      blocked: 1,
      needs_you: 0,
      failed: 1,
      review: 1
    })
  })

  it('任意非最新 Run 上未清除的 stopBlockedReason 也判停止未核实（与宿主 hasUnresolvedStopBlockedRun 一致）', () => {
    const task = makeTask({ status: 'running' })
    const runs = [
      makeRun({
        id: 'r-old',
        taskId: task.id,
        startedAt: '2026-12-20T00:00:00.000Z',
        stopBlockedReason: '停止未确认（外部调用在途）'
      }),
      makeRun({
        id: 'r-new',
        taskId: task.id,
        startedAt: '2026-12-20T02:00:00.000Z',
        stopBlockedReason: null
      })
    ]
    const p = projectTaskStage(task, { runs })
    expect(p.stopUnverified).toBe(true)
    expect(p.dangerActionsBlocked).toBe(true)
    expect(p.focus).toContain('blocked')
  })

  it('取消任务：干净取消归档无关注；有停止风险的取消任务保留对账入口与唯一关注，不随归档隐藏', () => {
    const clean = makeTask({ id: 'clean-cancel', status: 'cancelled' })
    const risky = makeTask({ id: 'risky-cancel', status: 'cancelled' })
    const stopSummary: TaskStopSummaryView = {
      taskId: risky.id,
      projectId: risky.projectId,
      stopUnverified: true,
      reason: '在途操作未结算（外部进程仍存活）'
    }
    const model = buildStageBoardModel([clean, risky], [], undefined, {
      [risky.id]: stopSummary
    })
    const cleanP = model.projections.get(clean.id)!
    const riskyP = model.projections.get(risky.id)!
    expect(cleanP.stage).toBe('archived')
    expect(cleanP.focus).toEqual([])
    expect(riskyP.stage).toBe('archived')
    expect(riskyP.stopUnverified).toBe(true)
    expect(riskyP.dangerActionsBlocked).toBe(true)
    expect(riskyP.focus).toEqual(['blocked'])

    const reconcileTasks = selectStageReconcileTasks(model)
    expect(reconcileTasks.map((t) => t.id)).toEqual([risky.id])
    expect(model.focus.total).toBe(1)
    expect(model.focus.counts.blocked).toBe(1)

    // 同一输入在两个看板各建一次模型：投影、归档与对账风险清单完全一致（项目页 / 全局页 AT42）
    const projectModel = buildStageBoardModel([clean, risky], [], undefined, {
      [risky.id]: stopSummary
    })
    expect(projectModel.projections.get(risky.id)).toEqual(riskyP)
    expect(selectStageReconcileTasks(projectModel).map((t) => t.id)).toEqual([risky.id])
    // 关注筛选只选待验收时，对账区不被误混进其它类别
    expect(selectStageReconcileTasks(model, new Set())).toEqual([])
    expect(selectStageReconcileTasks(model, new Set([risky.id]))).toHaveLength(1)
  })

  it('AT42 同一任务同时失败、待授权、停止未知：关注总数为一，保留多项原因，危险动作不可用', () => {
    const task = makeTask({
      status: 'failed',
      blockedReason: '预算待授权',
      startedAt: '2026-12-20T01:00:00.000Z'
    })
    const stopSummary: TaskStopSummaryView = {
      taskId: task.id,
      projectId: task.projectId,
      stopUnverified: true,
      reason: '停止未确认（子进程仍在运行）'
    }
    const model = buildStageBoardModel([task], [], undefined, { [task.id]: stopSummary })
    const p: TaskStageProjection = model.projections.get(task.id)!
    expect(model.focus.total).toBe(1)
    expect(model.focus.counts.failed).toBe(1)
    expect(model.focus.counts.blocked).toBe(1)
    expect(p.reasons.length).toBeGreaterThanOrEqual(2)
    expect(p.note).toContain('预算待授权')
    expect(p.note).toContain('停止')
    expect(p.dangerActionsBlocked).toBe(true)
    expect(p.stopUnverified).toBe(true)
  })
})


describe('第三轮审查：多输出候选不依赖 Run 缓存', () => {
  function multiOutputFixture() {
    const task = makeTask({ status: 'review', targetArtifactId: 'candidate-a' })
    const assetA = makeAsset({
      id: 'candidate-a', taskId: task.id, runId: 'run-shared', verificationStatus: 'verified'
    })
    const assetB = makeAsset({
      id: 'candidate-b', taskId: task.id, runId: 'run-shared', verificationStatus: 'unplayable'
    })
    return { task, assets: [assetA, assetB] }
  }

  it('Run 缓存未加载时回退到同 Run 资产，A 通过而 B 失败仍显示待检查', () => {
    const { task, assets } = multiOutputFixture()
    const projection = buildStageBoardModel([task], assets).projections.get(task.id)!
    expect(projection.stage).toBe('checking')
    expect(projection.blocked).toBe(true)
    expect(projection.note).toContain('检查未通过')
  })

  it('宿主摘要提供时优先于本地候选回退；打开详情加载 Run 前后阶段不变', () => {
    const { task, assets } = multiOutputFixture()
    const summary: TaskCandidateCheckSummaryView = {
      taskId: task.id,
      projectId: task.projectId,
      targetArtifactId: 'candidate-a',
      candidateRunId: 'run-shared',
      candidateArtifactIds: ['candidate-a', 'candidate-b'],
      pending: false,
      failed: true,
      verified: false
    }
    const withoutRuns = buildStageBoardModel([task], assets, undefined, undefined, { [task.id]: summary })
    const withRuns = buildStageBoardModel(
      [task],
      assets,
      { [task.id]: [makeRun({ id: 'run-shared', taskId: task.id, artifactIds: ['candidate-a', 'candidate-b'] })] },
      undefined,
      { [task.id]: summary }
    )
    expect(withoutRuns.projections.get(task.id)).toEqual(withRuns.projections.get(task.id))
    expect(withoutRuns.projections.get(task.id)?.stage).toBe('checking')
  })
})


describe('R4：换版后的候选摘要身份匹配', () => {
  it('旧候选 A 的失败摘要不能阻断新版 B；身份不匹配时显示待同步，匹配后使用新摘要', () => {
    const task = makeTask({ status: 'review', targetArtifactId: 'candidate-b' })
    const assets = [
      makeAsset({ id: 'candidate-a', taskId: task.id, runId: 'run-a', verificationStatus: 'unplayable' }),
      makeAsset({ id: 'candidate-b', taskId: task.id, runId: 'run-b', verificationStatus: 'verified' })
    ]
    const stale: TaskCandidateCheckSummaryView = {
      taskId: task.id,
      projectId: task.projectId,
      targetArtifactId: 'candidate-a',
      candidateRunId: 'run-a',
      candidateArtifactIds: ['candidate-a'],
      pending: false,
      failed: true,
      verified: false
    }
    const staleProjection = buildStageBoardModel(
      [task], assets, undefined, undefined, { [task.id]: stale }
    ).projections.get(task.id)!
    expect(staleProjection.stage).toBe('review')
    expect(staleProjection.candidateCheckStale).toBe(true)
    expect(staleProjection.note).toContain('候选检查待同步')
    expect(staleProjection.note).not.toContain('检查未通过')
    expect(staleProjection.blocked).toBe(false)

    const current: TaskCandidateCheckSummaryView = {
      ...stale,
      targetArtifactId: 'candidate-b',
      candidateRunId: 'run-b',
      candidateArtifactIds: ['candidate-b'],
      failed: false,
      verified: true
    }
    const currentProjection = buildStageBoardModel(
      [task], assets, undefined, undefined, { [task.id]: current }
    ).projections.get(task.id)!
    expect(currentProjection.candidateCheckStale).toBe(false)
    expect(currentProjection.stage).toBe('review')
    expect(currentProjection.note).toBeNull()
  })
})


describe('D5-C：必需质检进度与候选等待可见', () => {
  it('目标保持待验收，同时显示必需检查进度、失败原因和报告引用；旧摘要可整体失效', () => {
    const task = makeTask({ status: 'review', targetArtifactId: 'candidate-v2' })
    const projection = projectTaskStage(task, {
      quality: {
        requiredTotal: 3,
        requiredPassed: 2,
        checks: [{
          reviewTaskId: 'review-mobile', title: '移动端交互测试', required: true,
          status: 'done', verdict: 'changes_required', reportArtifactId: 'report-3',
          reason: '第三个剧情选择按钮无法进入下一章节'
        }],
        blockers: [{
          reviewTaskId: 'review-mobile', code: 'REVIEW_CHANGES_REQUIRED',
          reason: '第三个剧情选择按钮无法进入下一章节'
        }]
      }
    })
    expect(projection.stage).toBe('review')
    expect(projection.blocked).toBe(true)
    expect(projection.focus).toEqual(expect.arrayContaining(['review', 'blocked']))
    expect(projection.note).toContain('必需检查 2/3')
    expect(projection.note).toContain('第三个剧情选择按钮无法进入下一章节')
  })

  it('质检卡等待候选与检查中使用派生说明，不新增任务状态', () => {
    const waiting = makeTask({ status: 'todo', reviewTarget: { targetTaskId: 'target', required: true, independentReviewer: true } })
    const waitingProjection = projectTaskStage(waiting, {
      quality: {
        requiredTotal: 0, requiredPassed: 0, blockers: [],
        checks: [{
          reviewTaskId: waiting.id, title: waiting.title, required: true, status: 'todo',
          verdict: null, reportArtifactId: null, reason: '等待候选：目标尚未进入待验收'
        }]
      }
    })
    expect(waitingProjection.note).toContain('等待候选')

    const running = makeTask({ status: 'running', reviewTarget: { targetTaskId: 'target', required: true, independentReviewer: true } })
    expect(projectTaskStage(running, {
      quality: { requiredTotal: 0, requiredPassed: 0, blockers: [], checks: [] }
    }).note).toContain('检查中')
  })
})
