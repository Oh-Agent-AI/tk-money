import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Asset } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import { AdeStore } from '../db/store'

// ==================== 经营型管理上下文（SPEC V1.1 §8） ====================
// 全部直接用内存库装配，不做模型调用。

let store: AdeStore
let projectId: string
let tempDir: string
let seq = 0

function assetPath(name: string, content: string): { path: string; sha256: string } {
  seq += 1
  const path = join(tempDir, `${seq}-${name}`)
  writeFileSync(path, content, 'utf-8')
  return {
    path,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex')
  }
}

function createAsset(input: {
  kind?: Asset['kind']
  name?: string
  content?: string
  taskId?: string | null
  verificationStatus?: Asset['verificationStatus']
}): Asset {
  const content = input.content ?? 'asset content'
  const file = assetPath(input.name ?? 'asset.md', content)
  return store.createAsset({
    projectId,
    kind: input.kind ?? 'document',
    taskId: input.taskId ?? null,
    filePath: file.path,
    sha256: file.sha256,
    verificationStatus: input.verificationStatus ?? 'verified',
    metadataJson: '{}'
  })
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-management-context-'))
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '经营上下文项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500,
    businessProfile: { domain: 'ecommerce', goal: 'revenue', purpose: 'commerce' }
  }).id
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('buildManagementContext 八层上下文', () => {
  it('八层齐备：每层带 truncated 标记，数据来自既有 store 接口，渲染含八个中文分节', () => {
    const account = store.createAccountTrack({
      projectId,
      name: 'TikTok 主号',
      platform: 'tiktok',
      accountKind: 'tiktok_official',
      stage: 'warmup',
      objectiveTitle: '涨粉',
      objectiveTarget: 1000,
      dailyPublishLimit: 3,
      dailyBudgetUsd: 20
    })
    const sku = store.createSku({
      projectId,
      code: 'TOY-1',
      name: '解压魔方',
      tier: 'S',
      budgetDailyUsd: 30
    })
    const objective = store.createObjective({
      projectId,
      title: '三十天起号',
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-30',
      source: 'ceo'
    })
    const kr = store.createKeyResult({
      objectiveId: objective.id,
      projectId,
      title: '粉丝增长',
      metric: { kind: 'platform_metric', field: 'followers', aggregate: 'latest' },
      direction: 'higher',
      baseline: 0,
      target: 1000,
      unit: '人',
      dataSource: '平台后台人工录入',
      weight: 1,
      sortOrder: 1
    })
    store.createKrEvaluation({
      keyResultId: kr.id,
      objectiveId: objective.id,
      projectId,
      kind: 'weekly',
      actual: 400,
      score: 0.4,
      evidence: { recomputable: true, inputs: {}, note: '周报评分' }
    })
    const task = store.createTask({
      projectId,
      title: '写首条脚本',
      taskType: 'content',
      agentRole: 'creative',
      accountTrackId: account.id,
      skuId: sku.id
    })
    store.createSprint({
      projectId,
      name: 'Sprint 1',
      goal: '测品',
      startDate: '2026-12-01',
      endDate: '2026-12-07',
      taskIds: [task.id]
    })
    createAsset({ content: '导入素材正文' })
    store.insertMetricSnapshot({
      accountTrackId: account.id,
      capturedAt: '2026-12-02T00:00:00.000Z',
      observedDate: '2026-12-02',
      views: 120
    })
    store.createProjectMemory({
      projectId,
      content: '起号期先做内容不发广告',
      source: 'ceo',
      createdAt: '2026-12-02T00:00:00.000Z'
    })
    store.createApproval({
      projectId,
      accountTrackId: account.id,
      taskId: task.id,
      kind: 'publish_confirm',
      title: '待确认发布',
      detail: '确认首条视频'
    })

    const ctx = buildManagementContext(store, projectId)

    expect(ctx.projectId).toBe(projectId)
    for (const layer of [
      ctx.business,
      ctx.objective,
      ctx.delivery,
      ctx.resource,
      ctx.finance,
      ctx.growth,
      ctx.learning,
      ctx.constraint
    ]) {
      expect(typeof layer.truncated).toBe('boolean')
      expect(layer.truncated).toBe(false)
      expect(layer.truncationNote).toBeNull()
    }

    expect(ctx.business.project.name).toBe('经营上下文项目')
    expect(ctx.business.project.goal).toBe('revenue')
    expect(ctx.business.accounts.items[0]).toMatchObject({ name: 'TikTok 主号', stage: 'warmup' })
    expect(ctx.business.skus.items[0]).toMatchObject({ code: 'TOY-1', tier: 'S' })

    expect(ctx.objective.objective?.title).toBe('三十天起号')
    expect(ctx.objective.keyResults).toHaveLength(1)
    expect(ctx.objective.keyResults[0].latestEvaluation).toMatchObject({ actual: 400, score: 0.4 })
    expect(ctx.objective.score?.score).toBe(0.4)

    expect(ctx.delivery.activeSprint?.name).toBe('Sprint 1')
    expect(ctx.delivery.tasks.items).toHaveLength(1)
    expect(ctx.delivery.taskStatusCounts.todo).toBe(1)
    expect(ctx.delivery.artifacts.items).toHaveLength(1)
    expect(ctx.delivery.artifacts.items[0]).toMatchObject({
      isAccepted: true,
      origin: 'imported_asset',
      media: false
    })

    expect(ctx.resource.capabilities.length).toBeGreaterThan(0)
    expect(ctx.resource.capabilities.some((c) => c.executorId === 'generic_agent')).toBe(true)
    expect(ctx.resource.tools.some((t) => t.name === 'generic_text_delivery')).toBe(true)

    expect(ctx.finance.budget).toMatchObject({
      dailyLimitUsd: 50,
      monthlyLimitUsd: 500,
      dailySpentUsd: 0,
      monthlySpentUsd: 0
    })

    expect(ctx.growth.metrics.items).toHaveLength(1)
    expect(ctx.growth.metrics.items[0]).toMatchObject({ views: 120, accountName: 'TikTok 主号' })

    expect(ctx.learning.memories.items).toHaveLength(1)
    expect(ctx.learning.memories.items[0]).toMatchObject({
      kind: 'ceo_instruction',
      content: '起号期先做内容不发广告'
    })

    expect(ctx.constraint.accountCapabilities).toHaveLength(1)
    expect(ctx.constraint.platformProfiles.some((p) => p.id === 'tiktok')).toBe(true)
    expect(ctx.constraint.budgetLimits.dailyLimitUsd).toBe(50)
    expect(ctx.constraint.pendingApprovals.items).toHaveLength(1)

    const text = renderManagementContextAsText(ctx)
    // V1.5 管家团队名册：新增【团队】段补进标题清单；既有八项与顺序不动（规格 §5）
    for (const heading of ['【业务】', '【目标】', '【交付】', '【资源】', '【团队】', '【财务】', '【增长】', '【学习】', '【约束】']) {
      expect(text).toContain(heading)
    }
    expect(text).toContain('经营上下文项目')
    expect(text).toContain('起号期先做内容不发广告')
    expect(text).toContain('待确认发布')
    expect(text).not.toContain('更早的没有带')
  })

  it('索引超限时标记 truncated 并说明「更早的没有带」，渲染同步写明', () => {
    const account = store.createAccountTrack({
      projectId,
      name: '账号',
      platform: 'x',
      accountKind: 'x_profile',
      stage: 'warmup'
    })
    for (let i = 1; i <= 4; i++) {
      store.createTask({
        projectId,
        title: `任务${i}`,
        taskType: 'general',
        agentRole: 'coordinator'
      })
    }
    for (let i = 1; i <= 3; i++) {
      createAsset({ name: `a${i}.md`, content: `产物${i}` })
    }
    for (let i = 1; i <= 3; i++) {
      store.insertMetricSnapshot({
        accountTrackId: account.id,
        capturedAt: `2026-12-0${i}T00:00:00.000Z`,
        observedDate: `2026-12-0${i}`,
        views: i * 10
      })
    }
    for (let i = 1; i <= 3; i++) {
      store.createProjectMemory({
        projectId,
        content: `经验${i}`,
        source: 'ceo',
        createdAt: `2026-12-0${i}T00:00:00.000Z`
      })
    }

    const ctx = buildManagementContext(store, projectId, {
      taskLimit: 2,
      artifactLimit: 2,
      metricLimit: 2,
      memoryLimit: 2
    })

    expect(ctx.delivery.tasks).toMatchObject({ total: 4, limit: 2, truncated: true })
    expect(ctx.delivery.tasks.items).toHaveLength(2)
    expect(ctx.delivery.tasks.truncationNote).toContain('更早的没有带')
    // 最近创建的「任务4」保留，更早的被省略
    expect(ctx.delivery.tasks.items[0].title).toBe('任务4')

    expect(ctx.delivery.artifacts).toMatchObject({ total: 3, limit: 2, truncated: true })
    expect(ctx.delivery.artifacts.items).toHaveLength(2)
    expect(ctx.delivery.artifacts.truncationNote).toContain('更早的没有带')

    expect(ctx.growth.metrics).toMatchObject({ total: 3, limit: 2, truncated: true })
    expect(ctx.growth.metrics.items.map((m) => m.observedDate)).toEqual(['2026-12-03', '2026-12-02'])
    expect(ctx.growth.metrics.truncationNote).toContain('更早的没有带')

    expect(ctx.learning.memories).toMatchObject({ total: 3, limit: 2, truncated: true })
    expect(ctx.learning.memories.items.map((m) => m.content)).toEqual(['经验3', '经验2'])
    expect(ctx.learning.memories.truncationNote).toContain('更早的没有带')

    expect(ctx.delivery.truncated).toBe(true)
    expect(ctx.delivery.truncationNote).toContain('更早的没有带')
    expect(ctx.growth.truncated).toBe(true)
    expect(ctx.growth.truncationNote).toContain('更早的没有带')
    expect(ctx.learning.truncated).toBe(true)
    expect(ctx.learning.truncationNote).toContain('更早的没有带')

    const text = renderManagementContextAsText(ctx)
    expect(text).toContain('[已截断]')
    expect(text).toContain('更早的没有带')
  })

  it('产物层复用已验收判定：任务产出/导入素材/未验收产出与媒体标记区分清楚', () => {
    const doneTask = store.createTask({
      projectId,
      title: '已完成上游',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    const acceptedTaskOutput = createAsset({ taskId: doneTask.id, content: '已验收正文' })
    store.updateTask({
      taskId: doneTask.id,
      targetArtifactId: acceptedTaskOutput.id,
      actor: 'user'
    })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(doneTask.id)

    const pendingTask = store.createTask({
      projectId,
      title: '未完成上游',
      taskType: 'general',
      agentRole: 'coordinator'
    })
    const pendingOutput = createAsset({ taskId: pendingTask.id, content: '未验收草稿' })
    const importedMedia = createAsset({
      taskId: null,
      kind: 'generated_video',
      name: 'demo.mp4',
      content: 'binary-ish'
    })

    const ctx = buildManagementContext(store, projectId)
    const byId = new Map(ctx.delivery.artifacts.items.map((item) => [item.id, item]))

    expect(byId.get(acceptedTaskOutput.id)).toMatchObject({
      isAccepted: true,
      origin: 'task_output',
      rejectionReason: null,
      media: false
    })
    expect(byId.get(pendingOutput.id)).toMatchObject({
      isAccepted: false,
      origin: 'task_output'
    })
    expect(byId.get(pendingOutput.id)?.rejectionReason).toBe('ARTIFACT_PRODUCER_NOT_DONE')
    expect(byId.get(importedMedia.id)).toMatchObject({
      isAccepted: true,
      origin: 'imported_asset',
      media: true
    })
  })

  it('学习层只带 CEO 交代与已批准复盘经验，未批准复盘记忆不进上下文', () => {
    store.createProjectMemory({
      projectId,
      content: 'CEO 交代：不要用 AI 口播',
      source: 'ceo',
      createdAt: '2026-12-05T00:00:00.000Z'
    })
    store.createProjectMemory({
      projectId,
      content: '未批准复盘记忆',
      source: 'retro',
      createdAt: '2026-12-06T00:00:00.000Z'
    })
    const ctx = buildManagementContext(store, projectId)
    expect(ctx.learning.memories.total).toBe(1)
    expect(ctx.learning.memories.items[0].content).toBe('CEO 交代：不要用 AI 口播')
    expect(renderManagementContextAsText(ctx)).not.toContain('未批准复盘记忆')
  })
})
