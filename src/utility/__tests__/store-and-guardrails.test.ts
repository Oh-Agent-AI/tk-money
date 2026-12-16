import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { SkillMeta, ToolSpec } from '../../shared/contracts'
import { planTasksFromPrompt } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

const MOCK_TOOLS: Record<string, ToolSpec> = {
  read_metrics: {
    name: 'read_metrics',
    description: 'Read analytics snapshots',
    riskLevel: 'read',
    allowedRoles: ['growth_analyst', 'coordinator', 'research'],
    source: 'builtin'
  },
  generate_video: {
    name: 'generate_video',
    description: 'Generate short video clip via model pool',
    riskLevel: 'write',
    allowedRoles: ['creative'],
    estimatedCostUsd: 2.0,
    source: '4a_bridge'
  },
  attach_product: {
    name: 'attach_product',
    description: 'Attach TikTok Shop / YouTube Shopping product link',
    riskLevel: 'write',
    allowedRoles: ['channel_tiktok', 'channel_youtube'],
    requiredCapability: 'canAttachProduct',
    source: 'browser_cdp'
  },
  publish_video: {
    name: 'publish_video',
    description: 'Publish video to platform',
    riskLevel: 'publish',
    allowedRoles: ['channel_tiktok', 'channel_youtube'],
    requiredCapability: 'canPublish',
    source: 'browser_cdp'
  },
  launch_ads: {
    name: 'launch_ads',
    description: 'Spend paid ad budget',
    riskLevel: 'spend',
    allowedRoles: ['growth_analyst'],
    requiredCapability: 'canSpendAds',
    estimatedCostUsd: 10.0,
    source: 'platform_api'
  }
}

const MOCK_SKILLS: SkillMeta[] = [
  'platform-tiktok',
  'platform-youtube-shorts',
  'category-toy',
  'research-competitor-teardown',
  'replication-fast-clone',
  'export-jianying-draft',
  'stage-warmup',
  'stage-conversion'
].map((id) => ({
  id,
  name: id,
  description: `Mock skill ${id}`,
  scope: 'custom',
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok', 'youtube_shorts'],
  stages: ['warmup', 'limited', 'selling', 'scaling'],
  content: `# ${id}`
}))

describe('AdeStore, GuardrailEngine & Coordinator Planner', () => {
  let store: AdeStore
  let engine: GuardrailEngine

  beforeEach(() => {
    store = new AdeStore(':memory:')
    engine = new GuardrailEngine(store, (name) => MOCK_TOOLS[name])
  })

  afterEach(() => {
    store.close()
  })

  it('supports full CRUD for projects, SKUs, account tracks, tasks, approvals and demo seeding', () => {
    const seeded = store.seedDemoProjectIfEmpty()
    expect(seeded).not.toBeNull()
    expect(seeded!.name).toContain('东南亚解压玩具')
    // Second seed call should be a no-op
    expect(store.seedDemoProjectIfEmpty()).toBeNull()

    const projects = store.listProjects()
    expect(projects).toHaveLength(1)

    const skus = store.listSkus(seeded!.id)
    expect(skus).toHaveLength(3)
    expect(skus.map((s) => s.tier)).toEqual(['S', 'A', 'B'])

    const accounts = store.listAccountTracks(seeded!.id)
    expect(accounts).toHaveLength(2)
    expect(accounts[0].partitionId).toBe(`persist:acct_${accounts[0].id}`)

    // Stage transition updates capabilities and writes stage_runs
    const ytWarmup = accounts.find((a) => a.stage === 'warmup')!
    expect(ytWarmup.capabilities.canAttachProduct).toBe(false)
    const promoted = store.updateAccountStage(ytWarmup.id, 'selling', 'YPP 已通过')
    expect(promoted.stage).toBe('selling')
    expect(promoted.capabilities.canAttachProduct).toBe(true)

    // Proxy update
    const withProxy = store.updateAccountProxy(ytWarmup.id, 'http://127.0.0.1:7890')
    expect(withProxy.proxyUrl).toBe('http://127.0.0.1:7890')

    // Task status update — demo tasks are content-type, so a raw done is
    // refused (must pass reviewTask) and non-terminal updates still work.
    const tasks = store.listTasks(seeded!.id)
    expect(tasks.length).toBeGreaterThanOrEqual(2)
    const updatedTask = store.updateTaskStatus(tasks[0].id, 'running', '执行中测试')
    expect(updatedTask.status).toBe('running')
    expect(updatedTask.outputSummary).toBe('执行中测试')
    expect(() => store.updateTaskStatus(tasks[0].id, 'done', '已完成测试')).toThrow(
      /待验收 \(review\)/
    )

    // Approval resolution
    const approvals = store.listApprovals(seeded!.id)
    expect(approvals).toHaveLength(1)
    expect(approvals[0].status).toBe('pending')
    const resolved = store.resolveApproval(approvals[0].id, 'approved', '确认挂车发布')
    expect(resolved.status).toBe('approved')
    expect(resolved.decisionNote).toBe('确认挂车发布')
    expect(resolved.resolvedAt).not.toBeNull()
  })

  it('locks attach_product in warmup stage and blocks unauthorized agent roles', () => {
    const project = store.createProject({
      name: 'Test Project',
      category: '玩具'
    })
    const warmupAcct = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Warmup-01',
      platform: 'tiktok',
      accountKind: 'tiktok_affiliate',
      stage: 'warmup'
    })

    // Warmup blocks attach_product
    const blockedAttach = engine.check({
      projectId: project.id,
      accountTrackId: warmupAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'attach_product'
    })
    expect(blockedAttach.allowed).toBe(false)
    expect(blockedAttach.requiresApproval).toBe(false)
    expect(blockedAttach.reason).toContain('canAttachProduct')

    // Promoting to selling unlocks attach_product
    store.updateAccountStage(warmupAcct.id, 'selling')
    const allowedAttach = engine.check({
      projectId: project.id,
      accountTrackId: warmupAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'attach_product'
    })
    expect(allowedAttach.allowed).toBe(true)

    // Wrong role (creative trying to call attach_product) is blocked
    const wrongRole = engine.check({
      projectId: project.id,
      accountTrackId: warmupAcct.id,
      agentRole: 'creative',
      toolName: 'attach_product'
    })
    expect(wrongRole.allowed).toBe(false)
    expect(wrongRole.reason).toContain('无权调用')

    // Every check must be recorded in audit_logs
    const logs = store.listAuditLogs(project.id, 20)
    expect(logs.some((l) => l.action === 'guardrail:attach_product' && l.decision === 'blocked')).toBe(true)
    expect(logs.some((l) => l.action === 'guardrail:attach_product' && l.decision === 'allowed')).toBe(true)
  })

  it('enforces 3-level daily budget circuit breaker (80% warn, 100% block)', () => {
    const project = store.createProject({
      name: 'Budget Test',
      category: '玩具',
      budgetDailyUsd: 100
    })
    const sku = store.createSku({
      projectId: project.id,
      code: 'SKU-01',
      name: '解压玩具',
      tier: 'S',
      budgetDailyUsd: 20
    })
    const account = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Selling-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      dailyBudgetUsd: 50
    })

    // Spend $15 on SKU (limit $20). Next $2 call => 17/20 = 85% => allowed with 80% warning
    store.recordCost({
      projectId: project.id,
      skuId: sku.id,
      accountTrackId: account.id,
      provider: 'minimax',
      model: 'video-01',
      amountUsd: 15
    })

    const warnDecision = engine.check({
      projectId: project.id,
      skuId: sku.id,
      accountTrackId: account.id,
      agentRole: 'creative',
      toolName: 'generate_video',
      estimatedCostUsd: 2
    })
    expect(warnDecision.allowed).toBe(true)
    expect(warnDecision.budgetUtilizationPct).toBe(85)
    expect(warnDecision.reason).toContain('80%')

    // Next $5 call => 20/20 = 100% => blocked with budget_override approval
    const blockDecision = engine.check({
      projectId: project.id,
      skuId: sku.id,
      accountTrackId: account.id,
      agentRole: 'creative',
      toolName: 'generate_video',
      estimatedCostUsd: 5
    })
    expect(blockDecision.allowed).toBe(false)
    expect(blockDecision.requiresApproval).toBe(true)
    expect(blockDecision.approvalKind).toBe('budget_override')
    expect(blockDecision.budgetUtilizationPct).toBe(100)
  })

  it('enforces publish confirmation gate and daily publish limit', () => {
    const project = store.createProject({
      name: 'Publish Gate Test',
      category: '玩具'
    })
    const account = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Publish-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      dailyPublishLimit: 1
    })

    // Default canAutoPublish is false => requires publish_confirm approval
    const publishGate = engine.check({
      projectId: project.id,
      accountTrackId: account.id,
      agentRole: 'channel_tiktok',
      toolName: 'publish_video',
      isPublishAction: true
    })
    expect(publishGate.allowed).toBe(false)
    expect(publishGate.requiresApproval).toBe(true)
    expect(publishGate.approvalKind).toBe('publish_confirm')

    // Audit logs or approvals must NEVER count toward dailyPublishLimit
    store.recordAudit({
      projectId: project.id,
      accountTrackId: account.id,
      actor: 'channel_tiktok',
      action: 'guardrail:publish_video',
      decision: 'allowed',
      reason: '旧审计记录不应计入发布频次',
      metadataJson: JSON.stringify({ isPublishAction: true })
    })
    expect(store.getDailyPublishCount(account.id)).toBe(0)

    // Register 1 real publish via approval + registerPublish => hits dailyPublishLimit (1/1)
    const tempDir = mkdtempSync(join(tmpdir(), 'ade-guardrail-pub-'))
    try {
      const videoPath = join(tempDir, 'clip.mp4')
      writeFileSync(videoPath, 'mock-mp4-binary')

      const pubTask = store.createTask({
        projectId: project.id,
        accountTrackId: account.id,
        taskType: 'publish',
        title: '发布解压玩具测品片',
        publishCopy: '慢回弹猫咪捏捏乐实测',
        agentRole: 'channel_tiktok'
      })
      const asset = store.createAsset({
        projectId: project.id,
        taskId: pubTask.id,
        kind: 'generated_video',
        filePath: videoPath,
        sha256: sha256Of(videoPath),
        verificationStatus: 'verified',
        durationMs: 15000
      })
      store.updateTask({ taskId: pubTask.id, targetArtifactId: asset.id })

      const approval = store.requestPublishApproval(pubTask.id)
      store.resolveApproval(approval.id, 'approved', '确认发布')
      // Approval alone does not increment daily publish count
      expect(store.getDailyPublishCount(account.id)).toBe(0)

      store.registerPublish({
        taskId: pubTask.id,
        accountTrackId: account.id,
        artifactId: asset.id,
        platformContentId: 'tt_content_745001',
        publishedUrl: 'https://www.tiktok.com/@demo/video/745001'
      })
      expect(store.getDailyPublishCount(account.id)).toBe(1)

      const limitBlocked = engine.check({
        projectId: project.id,
        accountTrackId: account.id,
        agentRole: 'channel_tiktok',
        toolName: 'publish_video',
        isPublishAction: true
      })
      expect(limitBlocked.allowed).toBe(false)
      expect(limitBlocked.requiresApproval).toBe(false)
      expect(limitBlocked.reason).toContain('上限')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('plans stage-aware tasks from coordinator prompt (research + warmup vs selling)', () => {
    const seeded = store.seedDemoProjectIfEmpty()!
    const result = planTasksFromPrompt(
      store,
      MOCK_SKILLS,
      seeded.id,
      '请先做一轮竞品爆款拆解，然后为当前项目账号规划本周短视频生产和发布任务'
    )

    expect(result.reply).toContain('2026 Q4 东南亚解压玩具出海')
    // 1 research + 3 tasks for selling TK + 3 tasks for warmup YT = 7 tasks
    expect(result.createdTasks).toHaveLength(7)

    const researchTask = result.createdTasks.find((t) => t.agentRole === 'research')
    expect(researchTask).toBeDefined()
    expect(researchTask!.skills).toContain('research-competitor-teardown')

    const accounts = store.listAccountTracks(seeded.id)
    const sellingAcct = accounts.find((a) => a.stage === 'selling')!
    const warmupAcct = accounts.find((a) => a.stage === 'warmup')!

    const sellingCreative = result.createdTasks.find(
      (t) => t.accountTrackId === sellingAcct.id && t.agentRole === 'creative'
    )
    expect(sellingCreative).toBeDefined()
    expect(sellingCreative!.skills).toContain('stage-conversion')
    expect(sellingCreative!.skills).toContain('replication-fast-clone')
    expect(sellingCreative!.skills).not.toContain('export-jianying-draft')
    expect(sellingCreative!.skuId).not.toBeNull()

    const warmupCreative = result.createdTasks.find(
      (t) => t.accountTrackId === warmupAcct.id && t.agentRole === 'creative'
    )
    expect(warmupCreative).toBeDefined()
    expect(warmupCreative!.skills).toContain('stage-warmup')
    expect(warmupCreative!.skills).not.toContain('stage-conversion')
    expect(warmupCreative!.skuId).toBeNull()
  })
})
