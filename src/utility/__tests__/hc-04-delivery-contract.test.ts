import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PlanPreviewItem, TaskExecution } from '../../shared/contracts'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan, planAcceptanceCriteria, previewPlan } from '../coordinator/planner'
import { AdeStore } from '../db/store'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc04-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function videoReplicationExecution(acceptanceCriteria: string[]): TaskExecution {
  return {
    mode: 'agent',
    executorId: 'video_replication',
    runtimeBindingId: null,
    skillIds: [],
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria }]
  }
}

function managerItem(execution: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'clip',
    title: '视频交付',
    deliverable: 'MP4',
    description: '按显式契约交付',
    taskType: 'content',
    agentRole: 'creative',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 1,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution,
    ...overrides
  }
}

describe('HC-04 视频复刻验收绑定显式交付契约', () => {
  it('只要求 MP4 的软件演示不带入商品外观或剪映草稿验收标准', () => {
    const criteria = planAcceptanceCriteria(
      { taskType: 'content', agentRole: 'creative' } as PlanPreviewItem,
      videoReplicationExecution(['软件演示 MP4 可播放，画面清晰']),
      false
    )
    expect(criteria).toContain('软件演示 MP4 可播放，画面清晰')
    expect(criteria.join('；')).not.toMatch(/剪映|草稿包|核心商品|实拍槽位|外观一致/)
  })

  it('显式声明商品复刻/剪映草稿时保留逐项验收要求', () => {
    const declared = ['可播放成片 MP4', '剪映草稿包可编辑', '核心商品实拍槽位外观一致无畸变']
    const criteria = planAcceptanceCriteria(
      { taskType: 'content', agentRole: 'creative' } as PlanPreviewItem,
      videoReplicationExecution(declared),
      false
    )
    for (const item of declared) expect(criteria).toContain(item)
  })

  it('确认计划时任务验收严格来自显式契约，不按 creative 角色写死交付要求', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'HC-04 契约',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      for (const agentRole of ['coordinator', 'research', 'creative'] as const) {
        store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex', projectId: project.id })
      }
      const softwareCriteria = ['软件演示 MP4 可播放']
      const productCriteria = ['可播放成片 MP4', '剪映草稿包可编辑', '核心商品实拍槽位外观一致无畸变']
      const preview = buildPlanPreviewFromManagerProposal({
        store,
        projectId: project.id,
        prompt: '做两条视频：一条软件演示只要求 MP4，一条商品复刻并要剪映草稿',
        proposal: {
          summary: '两条视频任务',
          items: [
            managerItem(videoReplicationExecution(softwareCriteria), { key: 'software', title: '软件演示' }),
            managerItem(videoReplicationExecution(productCriteria), { key: 'product', title: '商品复刻' })
          ] as never
        }
      })
      const confirmed = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken })
      const software = confirmed.createdTasks.find((task) => task.title === '软件演示')!
      const product = confirmed.createdTasks.find((task) => task.title === '商品复刻')!
      expect(software.acceptanceCriteria).toEqual(['交付物已核验并满足任务目标', ...softwareCriteria])
      expect(product.acceptanceCriteria).toEqual(['交付物已核验并满足任务目标', ...productCriteria])
    } finally {
      store.close()
    }
  })

  it('规则预览基线不再默认写死剪映草稿包和商品外观验收', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'HC-04 电商基线', category: '解压玩具' })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-HC04',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const sku = store.createSku({ projectId: project.id, code: 'HC04-SKU', name: '演示商品', tier: 'S' })
      const preview = previewPlan(store, [], project.id, '做一条带货成片', {
        accountTrackIds: [account.id],
        skuIds: [sku.id]
      })
      const creative = preview.items.find((item) => item.taskType === 'content')!
      expect(creative.title).not.toMatch(/剪映/)
      expect(creative.deliverable).not.toMatch(/剪映/)
      expect(creative.skills).not.toContain('export-jianying-draft')
      const confirmed = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken })
      const task = confirmed.createdTasks.find((candidate) => candidate.taskType === 'content')!
      expect(task.acceptanceCriteria.join('；')).not.toMatch(/剪映|草稿包|商品外观|实拍槽位|外观一致/)
      expect(task.acceptanceCriteria).toContain('可播放的视频成片')
    } finally {
      store.close()
    }
  })

  it.each(['content', 'general'] as const)('显式要求剪映草稿时校验 %s 任务的当前交付版本', (taskType) => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'HC-04 验收', category: '解压玩具' })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-HC04-Acceptance',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const sku = store.createSku({ projectId: project.id, code: 'HC04-ACCEPT', name: '验收商品', tier: 'S' })
      const explicit = videoReplicationExecution([
        '可播放成片 MP4',
        '剪映草稿包可编辑',
        '核心商品实拍槽位外观一致无畸变'
      ])
      const task = store.createTask({
        projectId: project.id,
        accountTrackId: account.id,
        skuId: sku.id,
        taskType,
        agentRole: 'creative',
        title: '商品复刻成片',
        execution: explicit
      })
      const videoPath = join(tempDir, 'final.mp4')
      writeFileSync(videoPath, 'verified-video-fixture')
      const video = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: videoPath,
        sha256: sha256(readFileSync(videoPath)),
        verificationStatus: 'verified',
        durationMs: 15_000,
        versionNo: 1
      })
      store.updateTask({ taskId: task.id, targetArtifactId: video.id, actor: 'creative' })
      store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'creative' })
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'creative' })

      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'creative' }))
        .toThrow(/人工验收/)
      // 没有草稿产物：显式契约要求的必需项缺失，不能验收通过。
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' }))
        .toThrow(/缺少.*剪映草稿|剪映草稿包/)

      // 只有空壳目录：逐项核验实际文件失败。
      const emptyDraftDir = join(tempDir, 'empty-draft')
      mkdirSync(emptyDraftDir, { recursive: true })
      const emptyDraft = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'jianying_draft',
        filePath: emptyDraftDir,
        sha256: 'irrelevant',
        versionNo: 1
      })
      expect(emptyDraft.kind).toBe('jianying_draft')
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' }))
        .toThrow(/draft_content\.json/)

      writeFileSync(join(emptyDraftDir, 'draft_content.json'), JSON.stringify({ tracks: [] }))
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' })).toThrow(/tracks/)
      store.db.prepare('DELETE FROM assets WHERE id = ?').run(emptyDraft.id)

      // 真实可编辑草稿（轨道结构、素材文件与登记哈希都匹配）才通过。
      const draftDir = join(tempDir, 'valid-draft')
      mkdirSync(join(draftDir, 'Resources'), { recursive: true })
      const draftContent = JSON.stringify({ tracks: [{ type: 'video', segments: [] }] })
      writeFileSync(join(draftDir, 'draft_content.json'), draftContent)
      writeFileSync(join(draftDir, 'Resources', 'clip.mp4'), 'resource')
      const laterDraft = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'jianying_draft',
        filePath: draftDir,
        sha256: sha256(draftContent),
        verificationStatus: 'verified',
        versionNo: 2
      })
      // 同一任务的另一执行版本有效，也不能替当前成片通过验收。
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' }))
        .toThrow(/同一执行版本/)
      const laterVideo = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: videoPath,
        sha256: video.sha256,
        verificationStatus: 'verified',
        durationMs: 15_000,
        versionNo: laterDraft.versionNo
      })
      store.updateTask({ taskId: task.id, targetArtifactId: laterVideo.id, actor: 'creative' })
      const done = store.reviewTask({ taskId: task.id, decision: 'approve' })
      expect(done.status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('显式要求商品复刻时缺少目标 SKU 不能验收通过', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'HC-04 商品复刻', category: '解压玩具' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        agentRole: 'creative',
        title: '商品复刻成片',
        execution: videoReplicationExecution(['核心商品实拍槽位外观一致无畸变'])
      })
      const videoPath = join(tempDir, 'product.mp4')
      writeFileSync(videoPath, 'verified-video-fixture')
      const video = store.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath: videoPath,
        sha256: sha256(readFileSync(videoPath)),
        verificationStatus: 'verified',
        durationMs: 15_000,
        versionNo: 1
      })
      store.updateTask({ taskId: task.id, targetArtifactId: video.id, actor: 'creative' })
      store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'creative' })
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'creative' })
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' }))
        .toThrow(/商品实拍复刻.*SKU|未绑定目标 SKU/)
    } finally {
      store.close()
    }
  })
})
