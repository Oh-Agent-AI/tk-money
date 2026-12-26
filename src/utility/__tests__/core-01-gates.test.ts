import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import { classifyGeneratedVideo, deliveryRejectionReason } from '../acceptance/content-acceptance'
import { applyBotAction } from '../bot/actions'
import { applyReviewDecision } from '../review/apply-review'
import { buildAction } from '../bot/messages'
import { evaluateDependency } from '../bot/dependency-gate'
import { PlanValidationError, validatePlanGraph } from '../coordinator/plan-graph'
import { confirmPlan, previewPlan, rememberPlanPreview } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { resolveCreativeBenchmark, resolveResearchBenchmark, runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { buildOkrDraft } from '../okr/draft'
import { getToolSpec } from '../tools/tool-registry'
import type { SkillMeta } from '../../shared/contracts'

const SKILLS: SkillMeta[] = ['platform-tiktok', 'category-toy'].map((id) => ({
  id,
  name: id,
  description: id,
  scope: 'custom',
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok'],
  stages: ['selling'],
  content: `# ${id}`
}))

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function item(partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>): PlanPreviewItem {
  return {
    deliverable: '交付',
    description: '说明',
    taskType: 'content',
    agentRole: 'creative',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    ...partial
  }
}

function stagePreview(
  store: AdeStore,
  projectId: string,
  token: string,
  items: PlanPreviewItem[]
): PlanPreview {
  const preview: PlanPreview = {
    previewToken: token,
    projectId,
    prompt: '测试计划',
    scope: {},
    summary: '测试',
    items,
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  }
  rememberPlanPreview(preview)
  return preview
}

describe('CORE-01 plan graph (E01)', () => {
  it('rejects missing, duplicate, self and cyclic dependencies without creating tasks', () => {
    expect(() => validatePlanGraph([item({ key: 'a', title: 'A', dependsOnKey: 'missing' })])).toThrow(
      PlanValidationError
    )
    expect(() =>
      validatePlanGraph([
        item({ key: 'a', title: 'A' }),
        item({ key: 'a', title: 'A again' })
      ])
    ).toThrow(/重复/)
    expect(() => validatePlanGraph([item({ key: 'a', title: 'A', dependsOnKey: 'a' })])).toThrow(/依赖自己/)
    expect(() =>
      validatePlanGraph([
        item({ key: 'a', title: 'A', dependsOnKey: 'b' }),
        item({ key: 'b', title: 'B', dependsOnKey: 'a' })
      ])
    ).toThrow(/循环/)

    const reversed = validatePlanGraph([
      item({ key: 'child', title: 'Child', dependsOnKey: 'parent' }),
      item({ key: 'parent', title: 'Parent' })
    ])
    expect(reversed).toEqual(['parent', 'child'])

    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '图', category: '玩具' })
      stagePreview(store, project.id, 'bad_cycle', [
        item({ key: 'a', title: 'A', dependsOnKey: 'b' }),
        item({ key: 'b', title: 'B', dependsOnKey: 'a' })
      ])
      expect(() => confirmPlan(store, { previewToken: 'bad_cycle', projectId: project.id })).toThrow(/循环/)
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation('bad_cycle')).toBeNull()
    } finally {
      store.close()
    }
  })

  it('creates a reversed dependency list in topological order and keeps the legal ecommerce chain', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '顺序', category: '解压玩具' })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Order',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      stagePreview(store, project.id, 'reverse_ok', [
        item({
          key: 'publish',
          title: '发布',
          taskType: 'publish',
          agentRole: 'channel_tiktok',
          accountTrackId: account.id,
          dependsOnKey: 'creative',
          // 真实预览里的发布任务一律带人工确认；确认阶段会用同一套规则复核（INT-13）
          requiresHumanConfirm: true
        }),
        item({
          key: 'creative',
          title: '创作',
          accountTrackId: account.id,
          accountStage: 'selling'
        })
      ])
      const confirmed = confirmPlan(store, { previewToken: 'reverse_ok', projectId: project.id })
      const creative = confirmed.createdTasks.find((task) => task.agentRole === 'creative')!
      const publish = confirmed.createdTasks.find((task) => task.taskType === 'publish')!
      expect(publish.parentTaskId).toBe(creative.id)
      expect(confirmed.createdTasks.map((task) => task.id)).toEqual([creative.id, publish.id])

      const legal = previewPlan(store, SKILLS, project.id, '制作挂车带货视频', {
        accountTrackIds: [account.id]
      })
      const legalConfirm = confirmPlan(store, { previewToken: legal.previewToken, projectId: project.id })
      const legalCreative = legalConfirm.createdTasks.find((task) => task.agentRole === 'creative')!
      const legalCompliance = legalConfirm.createdTasks.find((task) => task.agentRole === 'compliance')!
      const legalPublish = legalConfirm.createdTasks.find((task) => task.taskType === 'publish')!
      expect(legalCompliance.parentTaskId).toBe(legalCreative.id)
      expect(legalPublish.parentTaskId).toBe(legalCompliance.id)
    } finally {
      store.close()
    }
  })
})

describe('CORE-01 selection closure and stage change (E02)', () => {
  it('refuses a partial selection that drops the upstream task', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '选择', category: '玩具' })
      stagePreview(store, project.id, 'partial', [
        item({ key: 'parent', title: '上游' }),
        item({ key: 'child', title: '下游', dependsOnKey: 'parent' })
      ])
      expect(() =>
        confirmPlan(store, {
          previewToken: 'partial',
          projectId: project.id,
          selectedKeys: ['child']
        })
      ).toThrow(/缺少上游/)
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation('partial')).toBeNull()
    } finally {
      store.close()
    }
  })

  it('does not create an orphan when the upstream account is paused at confirm time', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '阶段', category: '玩具' })
      const paused = store.createAccountTrack({
        projectId: project.id,
        name: 'Paused',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const selling = store.createAccountTrack({
        projectId: project.id,
        name: 'Selling',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      stagePreview(store, project.id, 'stage_pause', [
        item({
          key: 'research',
          title: '拆解',
          taskType: 'research',
          agentRole: 'research',
          accountTrackId: paused.id,
          accountStage: 'selling'
        }),
        item({
          key: 'creative',
          title: '创作',
          accountTrackId: selling.id,
          accountStage: 'selling',
          dependsOnKey: 'research'
        })
      ])
      store.updateAccountStage(paused.id, 'paused', '确认前暂停')
      const confirmed = confirmPlan(store, { previewToken: 'stage_pause', projectId: project.id })
      expect(confirmed.createdTasks).toHaveLength(0)
      expect(confirmed.warnings.some((warning) => warning.includes('不能脱离依赖'))).toBe(true)
      expect(store.listTasks(project.id).some((task) => task.parentTaskId === null && task.title === '创作')).toBe(
        false
      )
    } finally {
      store.close()
    }
  })
})

describe('CORE-01 OKR confirmation transaction (E03)', () => {
  it('rolls back tasks when OKR creation fails and a retry does not duplicate them', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-okr-'))
    const store = new AdeStore(':memory:')
    const starts: string[] = []
    try {
      const project = store.createProject({ name: '目标', category: '解压玩具', budgetMonthlyUsd: 500 })
      const preview = previewPlan(store, SKILLS, project.id, '做一轮竞品拆解并规划冷启动')
      const draft = buildOkrDraft(store, project.id, preview.prompt, preview)
      const badDraft = {
        ...draft,
        keyResults: draft.keyResults.map((kr, index) =>
          index === 0 ? { ...kr, dataSource: '   ' } : kr
        )
      }
      const message = store.createBotMessage({
        projectId: project.id,
        role: 'bot',
        kind: 'plan',
        text: preview.summary,
        plan: { ...preview, okrDraft: badDraft },
        actions: [buildAction({ type: 'confirm_plan', label: '确认并开始执行', recommended: true })]
      })
      const ctx = {
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        runTask: async () => {
          throw new Error('不应派工')
        },
        startWorkflow: (projectId: string) => {
          starts.push(projectId)
        },
        resetTaskFailures: () => undefined
      }
      const failed = await applyBotAction(ctx, {
        projectId: project.id,
        message,
        action: message.actions[0]
      })
      expect(failed[0].text).toContain('没有创建任务')
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
      expect(starts).toEqual([])

      const retryMessage = {
        ...message,
        plan: { ...preview, okrDraft: draft }
      }
      const retried = await applyBotAction(ctx, {
        projectId: project.id,
        message: retryMessage,
        action: message.actions[0]
      })
      expect(retried.some((entry) => entry.text.includes('本周期目标已锁定'))).toBe(true)
      expect(store.listTasks(project.id).length).toBeGreaterThan(0)
      expect(store.getActiveObjective(project.id)).not.toBeNull()
      expect(starts).toEqual([project.id])
      const taskCount = store.listTasks(project.id).length

      const again = await applyBotAction(ctx, {
        projectId: project.id,
        message: retryMessage,
        action: message.actions[0]
      })
      expect(again[0].text).toContain('已经确认过')
      expect(store.listTasks(project.id)).toHaveLength(taskCount)
      expect(starts).toEqual([project.id])
    } finally {
      store.close()
    }
  })
})

describe('CORE-01 dependency gate (E04)', () => {
  it('blocks review, missing and cancelled upstreams, then runs the child once after acceptance', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-dep-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '依赖', category: '玩具' })
      const parent = store.createTask({
        projectId: project.id,
        taskType: 'general',
        title: '上游',
        agentRole: 'creative'
      })
      const child = store.createTask({
        projectId: project.id,
        taskType: 'compliance',
        title: '下游',
        agentRole: 'compliance',
        parentTaskId: parent.id
      })
      store.db.prepare('UPDATE task_dependencies SET upstream_task_id = ? WHERE task_id = ?').run('task_missing', child.id)
      store.db.exec('PRAGMA foreign_keys = OFF')
      store.db.prepare(`UPDATE tasks SET parent_task_id = ? WHERE id = ?`).run('task_missing', child.id)
      store.db.exec('PRAGMA foreign_keys = ON')
      const missingParent = store.getTask(child.id)!
      expect(evaluateDependency(store, missingParent).blockedReason).toBe('上游任务不存在')
      const missingRun = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: child.id
      })
      expect(missingRun.task.status).toBe('needs_you')
      expect(missingRun.run.status).toBe('failed')
      expect(store.listAgentRuns(child.id).some((run) => run.status === 'running')).toBe(false)

      store.replaceTaskDependencies({
        projectId: project.id,
        taskId: child.id,
        dependencies: [{ upstreamTaskId: parent.id }]
      })
      store.db.prepare(`UPDATE tasks SET status = 'todo', blocked_reason = NULL WHERE id = ?`).run(child.id)
      store.db.prepare(`UPDATE tasks SET status = 'review' WHERE id = ?`).run(parent.id)
      const reviewBlocked = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: child.id
      })
      expect(reviewBlocked.task.blockedReason).toBe('等待上游任务完成')
      expect(reviewBlocked.run.errorMessage).toContain('review')

      store.reviewTask({
        taskId: parent.id,
        decision: 'reject',
        feedback: '退回重做',
        candidateArtifactId: store.getTask(parent.id)!.targetArtifactId
      })
      expect(store.getTask(parent.id)?.status).toBe('todo')
      store.db.prepare(`UPDATE tasks SET status = 'todo', blocked_reason = NULL WHERE id = ?`).run(child.id)
      const rejectedBlocked = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: child.id
      })
      expect(rejectedBlocked.task.blockedReason).toBe('等待上游任务完成')

      // 蜂群调度 V0.2：上游已取消时下游留在待办，不再被级联取消；依赖闸给出独立的短理由与说明。
      store.db.prepare(`UPDATE tasks SET status = 'cancelled' WHERE id = ?`).run(parent.id)
      store.db.prepare(`UPDATE tasks SET status = 'todo', blocked_reason = NULL WHERE id = ?`).run(child.id)
      const cancelledAttempt = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: child.id
      })
      expect(cancelledAttempt.task.status).toBe('needs_you')
      expect(cancelledAttempt.task.blockedReason).toBe('上游已取消')
      expect(cancelledAttempt.task.blockedReason).not.toBe('等待上游任务完成')
    } finally {
      store.close()
    }
  })

  it('starts a real retry after review rejection instead of leaving the task running', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-retry-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '退回', category: '玩具' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '待退回成片',
        agentRole: 'creative'
      })
      const filePath = join(tempDir, 'candidate.mp4')
      writeFileSync(filePath, 'candidate-bytes')
      store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath,
        sha256: 'candidate',
        verificationStatus: 'verified',
        durationMs: 15000
      })
      store.transitionTask({ taskId: task.id, toStatus: 'running' })
      store.transitionTask({ taskId: task.id, toStatus: 'review' })
      const retried = await applyReviewDecision(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir
        },
        {
          taskId: task.id,
          decision: 'reject',
          feedback: '镜头不对，重做',
          actor: 'user',
          candidateArtifactId: store.getTask(task.id)!.targetArtifactId
        }
      )
      expect(retried.task.status).toBe('needs_you')
      expect(retried.task.blockedReason).toContain('分镜蓝图')
      expect(retried.task.reviewFeedback).toContain('镜头不对')
      expect(retried.receipt.rework).toBe('start_failed')
      expect(retried.receipt.runStatus).toBe('failed')
      expect(retried.receipt.runId).toBeTruthy()
      const runs = store.listAgentRuns(task.id)
      expect(runs.some((run) => run.status === 'running')).toBe(false)
      expect(runs.some((run) => run.status === 'failed')).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe('CORE-01 blueprint binding (E05)', () => {
  it('does not fall back to the first blueprint and keeps parallel bindings distinct', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-bp-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '双蓝图', category: '玩具' })
      const videoA = join(tempDir, 'a.mp4')
      const videoB = join(tempDir, 'b.mp4')
      writeFileSync(videoA, 'video-a')
      writeFileSync(videoB, 'video-b')
      const blueprint = JSON.stringify({ shots: [{ shotId: 'S01' }] })
      const first = store.createBenchmark({
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: videoA,
        title: '第一条',
        cloneMode: 'fast',
        blueprintJson: blueprint
      })
      const second = store.createBenchmark({
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: videoB,
        title: '第二条',
        cloneMode: 'fast',
        blueprintJson: blueprint
      })
      const unbound = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '未绑定创作',
        agentRole: 'creative'
      })
      expect(resolveCreativeBenchmark(store, unbound).reason).toContain('必须明确指定')
      expect(resolveCreativeBenchmark(store, unbound).benchmarkId).toBeNull()

      const boundSecond = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '绑定第二条',
        agentRole: 'creative',
        benchmarkId: second.id
      })
      expect(resolveCreativeBenchmark(store, boundSecond).benchmarkId).toBe(second.id)

      const research = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '未绑定拆解',
        agentRole: 'research'
      })
      expect(resolveResearchBenchmark(store, research).reason).toContain('必须明确指定')

      const parent = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '已验收拆解',
        agentRole: 'research',
        benchmarkId: first.id
      })
      store.db.prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(parent.id)
      const child = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '跟随上游',
        agentRole: 'creative',
        parentTaskId: parent.id
      })
      expect(resolveCreativeBenchmark(store, child).benchmarkId).toBe(first.id)

      const other = store.createProject({ name: '其他项目', category: '玩具' })
      const foreign = store.createBenchmark({
        projectId: other.id,
        platform: 'tiktok',
        sourceUrl: videoA,
        title: '外项目',
        cloneMode: 'fast',
        blueprintJson: blueprint
      })
      const crossed = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '串项目',
        agentRole: 'creative',
        benchmarkId: foreign.id
      })
      expect(resolveCreativeBenchmark(store, crossed).reason).toContain('不属于当前项目')

      const publishTask = store.createTask({
        projectId: project.id,
        accountTrackId: store.createAccountTrack({
          projectId: project.id,
          name: 'TK-Pub',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling'
        }).id,
        taskType: 'publish',
        title: '发布',
        agentRole: 'channel_tiktok',
        publishCopy: '文案'
      })
      const v1 = store.createAsset({
        projectId: project.id,
        taskId: publishTask.id,
        kind: 'generated_video',
        filePath: videoA,
        sha256: sha256Of(videoA),
        versionNo: 1,
        verificationStatus: 'verified',
        durationMs: 1000
      })
      const v2 = store.createAsset({
        projectId: project.id,
        taskId: publishTask.id,
        kind: 'generated_video',
        filePath: videoB,
        sha256: sha256Of(videoB),
        versionNo: 2,
        verificationStatus: 'verified',
        durationMs: 1000
      })
      store.updateTask({ taskId: publishTask.id, targetArtifactId: v1.id })
      expect(() => store.requestPublishApproval(publishTask.id, 'user')).toThrow(/旧版本/)
      store.updateTask({ taskId: publishTask.id, targetArtifactId: v2.id })
      expect(store.requestPublishApproval(publishTask.id, 'user').artifactId).toBe(v2.id)
    } finally {
      store.close()
    }
  })
})

describe('CORE-01 content acceptance (E09)', () => {
  it('classifies invalid, placeholder and empty videos as not verified', () => {
    expect(
      classifyGeneratedVideo({
        fileBytes: 10,
        probeOk: false,
        durationMs: null,
        hasVideoStream: false,
        placeholderShotIds: []
      })
    ).toBe('unplayable')
    expect(
      classifyGeneratedVideo({
        fileBytes: 0,
        probeOk: true,
        durationMs: 1000,
        hasVideoStream: true,
        placeholderShotIds: []
      })
    ).toBe('unplayable')
    expect(
      classifyGeneratedVideo({
        fileBytes: 10,
        probeOk: true,
        durationMs: 1000,
        hasVideoStream: true,
        placeholderShotIds: ['S01']
      })
    ).toBe('pending_verification')
    expect(
      classifyGeneratedVideo({
        fileBytes: 10,
        probeOk: true,
        durationMs: 1000,
        hasVideoStream: true,
        placeholderShotIds: []
      })
    ).toBe('verified')
  })

  it('rejects empty files, placeholder shots, wrong-project files and videos without probe evidence', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-accept-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '验收', category: '玩具' })
      const other = store.createProject({ name: '别人的项目', category: '玩具' })
      const emptyPath = join(tempDir, 'empty.mp4')
      const bodyPath = join(tempDir, 'body.mp4')
      writeFileSync(emptyPath, '')
      writeFileSync(bodyPath, 'not-a-real-mp4-but-non-empty')

      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '成片',
        agentRole: 'creative'
      })

      const emptyAsset = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: emptyPath,
        sha256: sha256Of(emptyPath),
        verificationStatus: 'verified',
        durationMs: 1000
      })
      expect(deliveryRejectionReason(task, store.getAsset(emptyAsset.id)!)).toMatch(/为空/)

      const placeholder = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: bodyPath,
        sha256: sha256Of(bodyPath),
        verificationStatus: 'verified',
        durationMs: 1000,
        metadataJson: JSON.stringify({ placeholderShotIds: ['S02'] })
      })
      expect(deliveryRejectionReason(task, store.getAsset(placeholder.id)!)).toMatch(/占位镜头/)

      const foreign = store.createAsset({
        projectId: other.id,
        kind: 'generated_video',
        filePath: bodyPath,
        sha256: sha256Of(bodyPath),
        verificationStatus: 'verified',
        durationMs: 1000
      })
      expect(deliveryRejectionReason(task, store.getAsset(foreign.id)!)).toMatch(/其他项目/)

      const pending = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: bodyPath,
        sha256: sha256Of(bodyPath),
        verificationStatus: 'pending_verification',
        durationMs: 1000
      })
      expect(deliveryRejectionReason(task, store.getAsset(pending.id)!)).toMatch(/技术核验/)

      const good = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: bodyPath,
        sha256: sha256Of(bodyPath),
        verificationStatus: 'verified',
        durationMs: 15000
      })
      expect(deliveryRejectionReason(task, store.getAsset(good.id)!)).toBeNull()

      store.updateTask({ taskId: task.id, targetArtifactId: placeholder.id })
      store.transitionTask({ taskId: task.id, toStatus: 'running' })
      store.transitionTask({ taskId: task.id, toStatus: 'review' })
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '不行' })).toThrow(/占位镜头/)
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done' })).toThrow(/占位镜头/)

      store.updateTask({ taskId: task.id, targetArtifactId: good.id })
      const approved = store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '成片可接受' })
      expect(approved.status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('recomputes the file hash when accepting or binding a publish artifact and rejects a swapped file', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core01-hash-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '哈希', category: '玩具' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '待验收成片',
        agentRole: 'creative'
      })
      const clipPath = join(tempDir, 'clip.mp4')
      writeFileSync(clipPath, 'original-bytes')
      const clip = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: clipPath,
        sha256: sha256Of(clipPath),
        verificationStatus: 'verified',
        durationMs: 15000
      })
      expect(deliveryRejectionReason(task, store.getAsset(clip.id)!)).toBeNull()

      store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id)
      store.updateTask({ taskId: task.id, targetArtifactId: clip.id })
      writeFileSync(clipPath, 'swapped-bytes')
      expect(deliveryRejectionReason(task, store.getAsset(clip.id)!)).toMatch(/哈希/)
      expect(() =>
        store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '收下' })
      ).toThrow(/哈希/)
      expect(store.getTask(task.id)?.status).toBe('review')

      const account = store.createAccountTrack({
        projectId: project.id,
        name: '发布号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const publishTask = store.createTask({
        projectId: project.id,
        accountTrackId: account.id,
        taskType: 'publish',
        title: '发布',
        agentRole: 'channel_tiktok',
        publishCopy: '文案'
      })
      store.updateTask({ taskId: publishTask.id, targetArtifactId: clip.id })
      expect(() => store.requestPublishApproval(publishTask.id, 'user')).toThrow(/哈希/)

      // Obtain approval for the registered bytes before checking publish registration.
      writeFileSync(clipPath, 'original-bytes')
      const approval = store.requestPublishApproval(publishTask.id, 'user')
      store.resolveApproval(approval.id, 'approved')
      rmSync(clipPath)
      mkdirSync(clipPath)
      expect(deliveryRejectionReason(task, store.getAsset(clip.id)!)).toMatch(/不是普通文件/)
      expect(() =>
        store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '收下' })
      ).toThrow(/不是普通文件/)
      expect(() => store.requestPublishApproval(publishTask.id, 'user')).toThrow(/不是普通文件/)
      expect(() =>
        store.registerPublish({
          taskId: publishTask.id,
          accountTrackId: account.id,
          artifactId: clip.id,
          platformContentId: 'directory-replacement'
        })
      ).toThrow(/不是普通文件/)
    } finally {
      store.close()
    }
  })
})
