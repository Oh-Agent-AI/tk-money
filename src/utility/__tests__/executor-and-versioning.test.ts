import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  AgentRun,
  ExecutorCapability,
  PlanPreview,
  SkillMeta,
  StoryboardBlueprint,
  Task,
  WorkbenchSummary
} from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { confirmPlan, previewPlan } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { getExecutorCapabilities, runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createUtilityRuntime } from '../index'
import { analyzeCompetitorVideo } from '../replication/fast-clone-analyzer'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

async function detectPythonAvailable(): Promise<boolean> {
  const binaries = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  for (const bin of binaries) {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 15_000, windowsHide: true })
      return true
    } catch {
      // try next candidate
    }
  }
  return false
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

async function synthesizeTestVideo(outPath: string, durationSec = 2.5): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=#0f766e:s=720x1280:r=30:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      outPath
    ],
    { timeout: 30_000, windowsHide: true }
  )
}

describe('Plan Preview/Confirm Idempotency, Real Task Executor & Immutable Versioning', () => {
  let tempRoot: string
  let sampleVideoPath: string
  let hasPython = false

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-exec-'))
    sampleVideoPath = join(tempRoot, 'sample_competitor_2s.mp4')
    await synthesizeTestVideo(sampleVideoPath, 2.5)
    hasPython = await detectPythonAvailable()
  }, 60_000)

  afterAll(() => {
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('scopes previewPlan strictly to selected accountTrackIds, creates ZERO tasks until confirmPlan, and deduplicates repeat confirmation', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'Scoped Plan Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const skuS = store.createSku({
        projectId: project.id,
        code: 'TOY-A1',
        name: '慢回弹小猫',
        tier: 'S'
      })
      const acctTk = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Selling-01',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const acctYt = store.createAccountTrack({
        projectId: project.id,
        name: 'YT-Warmup-01',
        platform: 'youtube_shorts',
        accountKind: 'youtube_channel',
        stage: 'warmup'
      })

      expect(store.listTasks(project.id)).toHaveLength(0)

      // Preview scoped ONLY to acctTk
      const preview = previewPlan(
        store,
        MOCK_SKILLS,
        project.id,
        '为选中账号制作本周测款短视频计划',
        { accountTrackIds: [acctTk.id], skuIds: [skuS.id] }
      )

      expect(preview.previewToken).toMatch(/^plan_/)
      expect(preview.items.length).toBeGreaterThan(0)
      expect(preview.items.every((item) => item.accountTrackId === acctTk.id)).toBe(true)
      expect(preview.items.some((item) => item.accountTrackId === acctYt.id)).toBe(false)
      expect(preview.accountStageSnapshot[acctTk.id]).toBe('selling')
      expect(preview.accountStageSnapshot[acctYt.id]).toBeUndefined()
      expect(preview.summary).toContain('尚未创建任务')

      // 计划文案必须如实：发布 = 提交审批 + 人工在隔离浏览器发布 + 回来登记，系统不操作平台、不预填
      const publishItem = preview.items.find(
        (i) => i.taskType === 'publish' && i.accountName === 'TK-Selling-01'
      )!
      expect(publishItem.title).toBe('[TK-Selling-01] 挂车发布审批与人工发布登记')
      expect(publishItem.description).toContain('系统不操作平台')
      expect(publishItem.description).toContain('挂载 TOY-A1 慢回弹小猫')
      expect(publishItem.description).toContain('登记平台内容 ID')
      expect(publishItem.requiresHumanConfirm).toBe(true)
      expect(publishItem.estimatedCostUsd).toBe(0)

      // 内置模式只做文件/查重校验，标题不得夸成"双层门控审片"
      const complianceSelling = preview.items.find(
        (i) => i.agentRole === 'compliance' && i.accountName === 'TK-Selling-01'
      )!
      expect(complianceSelling.title).toBe(
        '[TK-Selling-01] 发布前合规复核（文件与查重校验，绑定模型时加 AI 审片）'
      )

      // Preview MUST create zero tasks in DB
      expect(store.listTasks(project.id)).toHaveLength(0)

      // First confirmation creates tasks for acctTk only
      const firstConfirm = confirmPlan(store, {
        previewToken: preview.previewToken,
        projectId: project.id,
        actor: 'lead_ops'
      })
      expect(firstConfirm.deduplicated).toBe(false)
      expect(firstConfirm.createdTasks).toHaveLength(preview.items.length)
      expect(firstConfirm.createdTasks.every((t) => t.accountTrackId === acctTk.id)).toBe(true)
      expect(store.listTasks(project.id)).toHaveLength(preview.items.length)

      // Verify parentTaskId dependency chain was linked
      const creativeTask = firstConfirm.createdTasks.find((t) => t.agentRole === 'creative')!
      const complianceTask = firstConfirm.createdTasks.find((t) => t.agentRole === 'compliance')!
      const publishTask = firstConfirm.createdTasks.find((t) => t.taskType === 'publish')!
      expect(complianceTask.parentTaskId).toBe(creativeTask.id)
      expect(publishTask.parentTaskId).toBe(complianceTask.id)

      // Second confirmation with the SAME previewToken is 100% idempotent
      const secondConfirm = confirmPlan(store, {
        previewToken: preview.previewToken,
        projectId: project.id,
        actor: 'lead_ops'
      })
      expect(secondConfirm.deduplicated).toBe(true)
      expect(secondConfirm.createdTasks.map((t) => t.id)).toEqual(
        firstConfirm.createdTasks.map((t) => t.id)
      )
      expect(store.listTasks(project.id)).toHaveLength(preview.items.length)
    } finally {
      store.close()
    }
  })

  it('re-validates account stage on confirmPlan and blocks product-attach publish tasks when account moved to warmup or paused', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'Stage Drift Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const sku = store.createSku({
        projectId: project.id,
        code: 'TOY-DRIFT-01',
        name: '捏捏乐礼盒',
        tier: 'S'
      })
      const acct = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Drift-01',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })

      const preview = previewPlan(store, MOCK_SKILLS, project.id, '制作挂车带货视频', {
        accountTrackIds: [acct.id],
        skuIds: [sku.id]
      })
      expect(preview.items.some((i) => i.taskType === 'publish' && i.skuId === sku.id)).toBe(true)

      // Account moves from selling -> warmup BEFORE user confirms
      store.updateAccountStage(acct.id, 'warmup', '风控降级回养号')

      const confirmed = confirmPlan(store, {
        previewToken: preview.previewToken,
        projectId: project.id
      })
      expect(confirmed.deduplicated).toBe(false)
      expect(confirmed.warnings.length).toBeGreaterThan(0)
      expect(confirmed.warnings.some((w) => w.includes('warmup'))).toBe(true)
      // Product-attach publish task must be blocked!
      expect(confirmed.createdTasks.some((t) => t.taskType === 'publish')).toBe(false)
      // Any remaining tasks must NOT attach SKU in warmup
      expect(confirmed.createdTasks.every((t) => t.skuId === null)).toBe(true)

      // Test paused stage blocks ALL tasks for that account
      const preview2 = previewPlan(store, MOCK_SKILLS, project.id, '再测一轮', {
        accountTrackIds: [acct.id]
      })
      store.updateAccountStage(acct.id, 'paused', '人工暂停排查')
      const confirmed2 = confirmPlan(store, {
        previewToken: preview2.previewToken,
        projectId: project.id
      })
      expect(confirmed2.warnings.some((w) => w.includes('paused'))).toBe(true)
      expect(confirmed2.createdTasks).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('keeps warmup publish tasks and warmup titles intact when the account was already warmup', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'Warmup Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const acct = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Warm-01',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'warmup'
      })

      const preview = previewPlan(store, MOCK_SKILLS, project.id, '做养号涨粉短视频', {
        accountTrackIds: [acct.id]
      })
      const previewTitles = preview.items.map((i) => i.title)

      const confirmed = confirmPlan(store, {
        previewToken: preview.previewToken,
        projectId: project.id
      })
      // “不挂车”是在声明不带车：养号发布登记不能被当成挂车发布拦掉，标题也不能被改写
      expect(confirmed.createdTasks.some((t) => t.taskType === 'publish')).toBe(true)
      expect(confirmed.createdTasks.map((t) => t.title)).toEqual(previewTitles)
      expect(confirmed.createdTasks.every((t) => t.skuId === null)).toBe(true)
      expect(confirmed.warnings).toEqual([])
    } finally {
      store.close()
    }
  })

  it('keeps plan copy honest: warmup publish/compliance titles, research deliverable and acceptance criteria name what really exists, and nothing promises 预填', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'Copy Honesty Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const acct = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Copy-01',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })

      const preview = previewPlan(
        store,
        MOCK_SKILLS,
        project.id,
        '拆解这个竞品爆款视频并出本周带货计划',
        { accountTrackIds: [acct.id] }
      )

      // 拆解交付物只承诺真实存在的东西：没有任何代码会写 visual_lock.json 文件
      const researchItem = preview.items.find((i) => i.taskType === 'research')!
      expect(researchItem.deliverable).toBe('分镜蓝图（存入项目的竞品记录）与抽帧证据')
      expect(researchItem.description).not.toContain('visual_lock.json')

      for (const item of preview.items) {
        const text = `${item.title}\n${item.deliverable}\n${item.description}`
        expect(text).not.toContain('预填')
        expect(text).not.toContain('visual_lock.json')
      }

      const confirmed = confirmPlan(store, {
        previewToken: preview.previewToken,
        projectId: project.id
      })
      const researchTask = confirmed.createdTasks.find((t) => t.taskType === 'research')!
      expect(researchTask.acceptanceCriteria).toEqual([
        '已完成本地竞品视频抽帧',
        '分镜骨架已保存，且已由模型改写或标记为模板待人工完成'
      ])

      // 养号分支同样如实：审批 + 人工发布登记（不挂车），合规只承诺内置真正做的校验
      const warmupAcct = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Warm-Copy',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'warmup'
      })
      const warmupPreview = previewPlan(store, MOCK_SKILLS, project.id, '做养号涨粉短视频', {
        accountTrackIds: [warmupAcct.id]
      })
      expect(warmupPreview.items.find((i) => i.taskType === 'publish')!.title).toBe(
        '[TK-Warm-Copy] 发布审批与人工发布登记（养号不挂车）'
      )
      expect(warmupPreview.items.find((i) => i.agentRole === 'compliance')!.title).toBe(
        '[TK-Warm-Copy] 发布前合规复核（养号，绑定模型时加 AI 审片）'
      )
      const warmupPublish = warmupPreview.items.find((i) => i.taskType === 'publish')!
      expect(warmupPublish.description).toContain('系统不操作平台')
      expect(warmupPublish.description).toContain('不挂载商品')
    } finally {
      store.close()
    }
  })

  it(
    'rejects unsupported channel_tiktok honestly, blocks creative with missing benchmark into needs_you, and produces immutable v1/v2 versions + independent AgentRuns on real creative execution',
    async () => {
      const dataDir = join(tempRoot, 'exec-case-1')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      try {
        // Capability matrix honesty check
        const caps = getExecutorCapabilities()
        expect(caps.find((c) => c.agentRole === 'research')?.supported).toBe(true)
        expect(caps.find((c) => c.agentRole === 'creative')?.supported).toBe(true)
        expect(caps.find((c) => c.agentRole === 'compliance')?.supported).toBe(true)
        expect(caps.find((c) => c.agentRole === 'channel_tiktok')?.supported).toBe(false)
        expect(caps.find((c) => c.agentRole === 'channel_youtube')?.supported).toBe(false)
        expect(caps.find((c) => c.agentRole === 'growth_analyst')?.supported).toBe(false)

        const project = store.createProject({
          name: 'Executor E2E Project',
          market: 'SEA',
          category: '解压玩具'
        })
        const sku = store.createSku({
          projectId: project.id,
          code: 'TOY-EX-01',
          name: '硅胶猫爪',
          tier: 'S'
        })
        const account = store.createAccountTrack({
          projectId: project.id,
          name: 'TK-Exec-01',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling'
        })

        // 1. Unsupported channel_tiktok must reject honestly with ZERO fake runs/progress
        const publishTask = store.createTask({
          projectId: project.id,
          accountTrackId: account.id,
          skuId: sku.id,
          taskType: 'publish',
          title: '发布挂车视频到 TikTok',
          agentRole: 'channel_tiktok'
        })

        await expect(
          runTaskExecutor({ store, guardrails, dataDir, taskId: publishTask.id })
        ).rejects.toThrow(/channel_tiktok.*尚未接入真实执行器/)

        expect(store.getTask(publishTask.id)?.status).toBe('todo')
        expect(store.listAgentRuns(publishTask.id)).toHaveLength(0)

        // 2. Creative with missing benchmark blocks cleanly into needs_you with clear blockedReason
        const creativeTask = store.createTask({
          projectId: project.id,
          accountTrackId: account.id,
          skuId: sku.id,
          taskType: 'content',
          title: 'TOY-EX-01 快复刻成片',
          deliverable: '成片 MP4 + 剪映草稿',
          agentRole: 'creative'
        })

        const missingRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id
        })
        expect(missingRes.task.status).toBe('needs_you')
        expect(missingRes.task.blockedReason).toBe(
          '缺少竞品分镜蓝图，请先在素材工坊完成拆解或关联蓝图'
        )
        expect(missingRes.run.status).toBe('failed')

        // 3. Downstream compliance task blocked when parent creative task is not done/review
        const complianceTask = store.createTask({
          projectId: project.id,
          accountTrackId: account.id,
          skuId: sku.id,
          parentTaskId: creativeTask.id,
          taskType: 'compliance',
          title: '发布前合规复核',
          agentRole: 'compliance'
        })
        const upstreamBlocked = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id
        })
        expect(upstreamBlocked.task.status).toBe('needs_you')
        expect(upstreamBlocked.task.blockedReason).toBe('等待上游任务完成')

        // 4. Research without a bound model stays honest: saves the template skeleton draft
        //    for a human to finish in 素材工坊, but never books the teardown as done/verified
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '测试竞品视频',
          cloneMode: 'fast'
        })

        const researchTask = store.createTask({
          projectId: project.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'research',
          title: '拆解竞品视频分镜蓝图',
          agentRole: 'research'
        })
        const researchRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: researchTask.id
        })
        expect(researchRes.run.status).toBe('failed')
        expect(researchRes.task.status).toBe('needs_you')
        const researchBlockedReason =
          '竞品拆解需要模型：请为「调研」角色绑定可用的 Agent 后重试，或在素材工坊人工完成分镜'
        expect(researchRes.task.blockedReason).toBe(researchBlockedReason)
        expect(researchRes.run.errorMessage).toBe(researchBlockedReason)
        expect(researchRes.run.costUsd).toBeNull()
        // 不登记任何"已验证"的拆解产物资产
        expect(store.listTaskArtifacts(researchTask.id)).toHaveLength(0)
        // 骨架草稿仍然落库，且如实标注为模板
        const templateBp = JSON.parse(
          store.getBenchmark(benchmark.id)!.blueprintJson!
        ) as StoryboardBlueprint
        expect(templateBp.analysisSource).toBe('template')
        expect(templateBp.hookSummary).toContain('骨架草稿')
        expect(templateBp.hookSummary).toContain('没有分析视频内容')
        expect(templateBp.pacingNotes).toContain('不代表对原片剪辑节奏的观测')

        // 5. Bind every shot to real footage so the creative run has no placeholder shots
        store.updateBenchmarkBlueprint(benchmark.id, {
          ...templateBp,
          shots: templateBp.shots.map((s) => ({
            ...s,
            boundAssetId: null,
            boundAssetPath: sampleVideoPath
          }))
        })

        // 5b. Run creative executor TWICE and verify TWO distinct immutable version dirs (v1_..., v2_...) + independent AgentRuns
        const run1 = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id,
          retryOfRunId: missingRes.run.id
        })
        expect(run1.run.status).toBe('succeeded')
        expect(run1.task.status).toBe('review')
        expect(run1.task.targetArtifactId).not.toBeNull()
        expect(run1.run.artifactIds.length).toBeGreaterThanOrEqual(1)

        const v1Mp4Asset = store.getAsset(run1.task.targetArtifactId!)!
        expect(v1Mp4Asset.versionNo).toBe(1)
        expect(existsSync(v1Mp4Asset.filePath)).toBe(true)
        const v1VersionDir = dirname(dirname(v1Mp4Asset.filePath))
        expect(basename(v1VersionDir)).toMatch(/^v1_/)
        const v1Size = statSync(v1Mp4Asset.filePath).size
        expect(v1Size).toBeGreaterThan(0)

        const run2 = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id,
          retryOfRunId: run1.run.id
        })
        expect(run2.run.status).toBe('succeeded')
        expect(run2.task.status).toBe('review')
        expect(run2.run.id).not.toBe(run1.run.id)
        expect(run2.run.retryOfRunId).toBe(run1.run.id)

        const v2Mp4Asset = store.getAsset(run2.task.targetArtifactId!)!
        expect(v2Mp4Asset.versionNo).toBe(2)
        expect(existsSync(v2Mp4Asset.filePath)).toBe(true)
        const v2VersionDir = dirname(dirname(v2Mp4Asset.filePath))
        expect(basename(v2VersionDir)).toMatch(/^v2_/)

        // Distinct immutable directories — v1 must still exist untouched!
        expect(v2VersionDir).not.toBe(v1VersionDir)
        expect(existsSync(v1Mp4Asset.filePath)).toBe(true)
        expect(statSync(v1Mp4Asset.filePath).size).toBe(v1Size)

        // AgentRuns history contains all 3 distinct runs (1 failed missing-blueprint + 2 succeeded)
        const allCreativeRuns = store.listAgentRuns(creativeTask.id)
        expect(allCreativeRuns).toHaveLength(3)
        expect(allCreativeRuns.filter((r) => r.status === 'succeeded')).toHaveLength(2)
        expect(allCreativeRuns.filter((r) => r.status === 'failed')).toHaveLength(1)

        // 6. Parent creative task is only a candidate while it stays in review.
        const blockedWhileReview = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id
        })
        expect(blockedWhileReview.task.status).toBe('needs_you')
        expect(blockedWhileReview.task.blockedReason).toBe('等待上游任务完成')
        expect(blockedWhileReview.run.status).toBe('failed')

        store.reviewTask({
          taskId: creativeTask.id,
          decision: 'approve',
          actor: 'user',
          feedback: '成片技术核验通过，接受这一版'
        })
        expect(store.getTask(creativeTask.id)?.status).toBe('done')

        const compPass = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id
        })
        expect(compPass.run.status).toBe('succeeded')
        expect(compPass.task.status).toBe('review')
        // 没绑模型时必须如实说明没做 AI 审片
        expect(compPass.task.outputSummary).toContain(
          '合规初审通过（未做 AI 审片：合规角色未绑定模型）：已核验'
        )

        // 7. Duplicate SHA-256 across another project triggers compliance failure -> needs_you
        const otherProject = store.createProject({
          name: 'Other Project',
          market: 'US',
          category: '解压玩具'
        })
        store.createAsset({
          projectId: otherProject.id,
          kind: 'generated_video',
          filePath: v2Mp4Asset.filePath,
          sha256: v2Mp4Asset.sha256,
          verificationStatus: 'verified'
        })

        const compDup = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id,
          retryOfRunId: compPass.run.id
        })
        expect(compDup.run.status).toBe('failed')
        expect(compDup.task.status).toBe('needs_you')
        expect(compDup.task.errorMessage).toContain('SHA-256')
      } finally {
        store.close()
      }
    },
    90_000
  )

  it(
    'wires coordinator preview/confirm, executor capabilities/runs, sprints, and workbench summary over utility RPC',
    async () => {
      const rpcDir = join(tempRoot, 'rpc-bridge')
      const runtime = createUtilityRuntime({
        dataDir: rpcDir,
        dbPath: join(rpcDir, 'rpc.sqlite'),
        skillsDir: join(tempRoot, 'no-skills')
      })

      try {
        const capRes = await runtime.handleRequest({
          id: 'c1',
          method: IPC_CHANNELS.EXECUTOR_CAPABILITIES
        })
        expect(capRes.ok).toBe(true)
        const caps = capRes.result as ExecutorCapability[]
        expect(caps.some((c) => c.agentRole === 'creative' && c.supported)).toBe(true)
        expect(caps.some((c) => c.agentRole === 'channel_tiktok' && !c.supported)).toBe(true)

        const projects = runtime.store.listProjects()
        const projectId = projects[0].id
        const accounts = runtime.store.listAccountTracks(projectId)
        const targetAcct = accounts[0]
        const beforeCount = runtime.store.listTasks(projectId).length

        const previewRes = await runtime.handleRequest({
          id: 'c2',
          method: IPC_CHANNELS.COORDINATOR_PREVIEW,
          params: {
            projectId,
            prompt: '生成本周测试内容',
            scope: { accountTrackIds: [targetAcct.id] }
          }
        })
        expect(previewRes.ok).toBe(true)
        const preview = previewRes.result as PlanPreview
        expect(runtime.store.listTasks(projectId)).toHaveLength(beforeCount)

        const confirmRes = await runtime.handleRequest({
          id: 'c3',
          method: IPC_CHANNELS.COORDINATOR_CONFIRM,
          params: {
            previewToken: preview.previewToken,
            projectId
          }
        })
        expect(confirmRes.ok).toBe(true)
        const confirmed = confirmRes.result as {
          createdTasks: Task[]
          deduplicated: boolean
          warnings: string[]
        }
        expect(confirmed.deduplicated).toBe(false)
        expect(confirmed.createdTasks.length).toBeGreaterThan(0)

        // Prepare a benchmark so creative task runs end-to-end via RPC
        // （每个镜头都绑定真实素材，避免执行器按占位镜头策略拒绝导出）
        const bmId = 'bm_rpc_exec'
        const bp = await analyzeCompetitorVideo({
          benchmarkId: bmId,
          videoPath: sampleVideoPath,
          cloneMode: 'fast',
          workDir: join(rpcDir, 'benchmarks', bmId)
        })
        runtime.store.createBenchmark({
          id: bmId,
          projectId,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: 'RPC 测试蓝图',
          cloneMode: 'fast',
          blueprintJson: JSON.stringify({
            ...bp,
            shots: bp.shots.map((s) => ({ ...s, boundAssetPath: sampleVideoPath }))
          }),
          visualLockJson: JSON.stringify(bp.visualLock)
        })

        const creativeTask = confirmed.createdTasks.find((t) => t.agentRole === 'creative')!
        const runRes = await runtime.handleRequest({
          id: 'c4',
          method: IPC_CHANNELS.TASKS_RUN_EXECUTOR,
          params: { taskId: creativeTask.id, triggeredBy: 'rpc_test' }
        })
        expect(runRes.ok).toBe(true)
        const runPayload = runRes.result as { task: Task; run: AgentRun }
        expect(runPayload.run.status).toBe('succeeded')
        expect(runPayload.task.status).toBe('review')

        const listRunsRes = await runtime.handleRequest({
          id: 'c5',
          method: IPC_CHANNELS.TASKS_LIST_RUNS,
          params: { taskId: creativeTask.id }
        })
        expect(listRunsRes.ok).toBe(true)
        expect((listRunsRes.result as AgentRun[]).length).toBe(1)

        const wbRes = await runtime.handleRequest({
          id: 'c6',
          method: IPC_CHANNELS.WORKBENCH_SUMMARY,
          params: { projectId }
        })
        expect(wbRes.ok).toBe(true)
        const wb = wbRes.result as WorkbenchSummary
        expect(wb.reviewTasks.some((t) => t.id === creativeTask.id)).toBe(true)

        const auditRes = await runtime.handleRequest({
          id: 'c7',
          method: IPC_CHANNELS.AUDIT_LIST,
          params: { projectId, limit: 20, taskId: creativeTask.id }
        })
        expect(auditRes.ok).toBe(true)
        expect((auditRes.result as Array<{ taskId: string | null }>).every((a) => a.taskId === creativeTask.id)).toBe(
          true
        )
      } finally {
        runtime.store.close()
      }
    },
    90_000
  )

  it(
    'never books executor estimates as real spend (no cost_entries, costUsd stays null on success) while the budget guard still blocks on actually-recorded spend',
    async () => {
      const dataDir = join(tempRoot, 'exec-cost-loop')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      try {
        // Part A: Daily budget closed loop ($5 daily cap)
        const dailyProject = store.createProject({
          name: 'Daily Cost Loop Project',
          market: 'SEA',
          category: '解压玩具',
          budgetDailyUsd: 5,
          budgetMonthlyUsd: 500
        })
        const dailySku = store.createSku({
          projectId: dailyProject.id,
          code: 'COST-D1',
          name: '日预算测款',
          tier: 'S',
          budgetDailyUsd: 5
        })
        const dailyAcct = store.createAccountTrack({
          projectId: dailyProject.id,
          name: 'TK-DailyBudget',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling',
          dailyBudgetUsd: 5
        })
        const dailyBenchmark = store.createBenchmark({
          projectId: dailyProject.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '成本闭环竞品视频-日',
          cloneMode: 'fast'
        })

        // 每个镜头都绑定真实素材，避免创意执行器按占位镜头策略拒绝导出
        const dailyBp = await analyzeCompetitorVideo({
          benchmarkId: dailyBenchmark.id,
          videoPath: sampleVideoPath,
          cloneMode: 'fast',
          workDir: join(dataDir, 'benchmarks', dailyBenchmark.id)
        })
        store.updateBenchmarkBlueprint(dailyBenchmark.id, {
          ...dailyBp,
          shots: dailyBp.shots.map((s) => ({ ...s, boundAssetPath: sampleVideoPath }))
        })

        // 1. Creative task ($2.0 estimate) succeeds but records ZERO cost:
        //    估价不是账单，没有任何真实引擎计费发生
        const creativeTask1 = store.createTask({
          projectId: dailyProject.id,
          skuId: dailySku.id,
          accountTrackId: dailyAcct.id,
          benchmarkId: dailyBenchmark.id,
          taskType: 'content',
          title: '快复刻成片 #1（日预算 $2）',
          agentRole: 'creative',
          estimatedCostUsd: 2.0
        })
        const creativeRes1 = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask1.id
        })
        expect(creativeRes1.run.status).toBe('succeeded')
        expect(creativeRes1.task.status).toBe('review')
        expect(creativeRes1.run.costUsd).toBeNull()
        expect(creativeRes1.task.actualCostUsd).toBe(0)
        expect(store.getDailySpend({ projectId: dailyProject.id })).toBe(0)
        const executorCostRows = store.db
          .prepare('SELECT * FROM cost_entries WHERE task_id = ?')
          .all(creativeTask1.id) as Array<Record<string, unknown>>
        expect(executorCostRows).toHaveLength(0)

        // 2. Simulate REAL spend booked directly（例如真实 CLI 用量）——预算熔断必须看真实花费
        store.recordCost({
          projectId: dailyProject.id,
          skuId: dailySku.id,
          accountTrackId: dailyAcct.id,
          taskId: creativeTask1.id,
          provider: 'cli_codex',
          model: 'gpt-5-codex',
          amountUsd: 4.0
        })
        expect(store.getDailySpend({ projectId: dailyProject.id })).toBeCloseTo(4.0, 5)

        // 3. Next estimate $1.5 => $4.0 + $1.5 = $5.5 >= $5.0 (110%) => blocked cleanly in needs_you!
        const creativeTask2 = store.createTask({
          projectId: dailyProject.id,
          skuId: dailySku.id,
          accountTrackId: dailyAcct.id,
          benchmarkId: dailyBenchmark.id,
          taskType: 'content',
          title: '快复刻成片 #2（触发日预算熔断）',
          agentRole: 'creative',
          estimatedCostUsd: 1.5
        })
        const creativeBlockedDaily = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask2.id
        })
        expect(creativeBlockedDaily.run.status).toBe('failed')
        expect(creativeBlockedDaily.run.costUsd).toBeNull()
        expect(creativeBlockedDaily.task.status).toBe('needs_you')
        expect(creativeBlockedDaily.task.blockedReason).toContain('熔断')
        expect(creativeBlockedDaily.task.actualCostUsd).toBe(0)
        expect(store.getDailySpend({ projectId: dailyProject.id })).toBeCloseTo(4.0, 5)

        // Part B: Monthly budget closed loop ($100 daily cap, $3 monthly cap)
        const monthlyProject = store.createProject({
          name: 'Monthly Cost Loop Project',
          market: 'SEA',
          category: '解压玩具',
          budgetDailyUsd: 100,
          budgetMonthlyUsd: 3
        })
        const monthlyAcct = store.createAccountTrack({
          projectId: monthlyProject.id,
          name: 'TK-MonthlyBudget',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling',
          dailyBudgetUsd: 100
        })
        const monthlyBenchmark = store.createBenchmark({
          projectId: monthlyProject.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '成本闭环竞品视频-月',
          cloneMode: 'fast'
        })

        // 直接插入 $2.0 真实花费，然后下一个 $1.5 估价 => $3.5 >= $3.0 月度上限 => needs_you
        store.recordCost({
          projectId: monthlyProject.id,
          accountTrackId: monthlyAcct.id,
          provider: 'cli_codex',
          model: 'gpt-5-codex',
          amountUsd: 2.0
        })
        expect(store.getMonthlySpend({ projectId: monthlyProject.id })).toBeCloseTo(2.0, 5)

        const mCreative = store.createTask({
          projectId: monthlyProject.id,
          accountTrackId: monthlyAcct.id,
          benchmarkId: monthlyBenchmark.id,
          taskType: 'content',
          title: '快复刻成片（触发月预算熔断）',
          agentRole: 'creative',
          estimatedCostUsd: 1.5
        })
        const mCreativeBlocked = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: mCreative.id
        })
        expect(mCreativeBlocked.run.status).toBe('failed')
        expect(mCreativeBlocked.run.costUsd).toBeNull()
        expect(mCreativeBlocked.task.status).toBe('needs_you')
        expect(mCreativeBlocked.task.blockedReason).toContain(`项目月度(${monthlyProject.name})`)
        expect(mCreativeBlocked.task.blockedReason).toContain('熔断')
        expect(mCreativeBlocked.task.actualCostUsd).toBe(0)
        expect(store.getMonthlySpend({ projectId: monthlyProject.id })).toBeCloseTo(2.0, 5)
      } finally {
        store.close()
      }
    },
    90_000
  )

  it(
    'research with a bound model stores a model_enriched blueprint, reports the honest summary/label, and injects the skill manual into the prompt',
    async () => {
      const dataDir = join(tempRoot, 'exec-research-model')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      try {
        const project = store.createProject({
          name: 'Research Model Project',
          market: 'SEA',
          category: '解压玩具'
        })
        const sku = store.createSku({
          projectId: project.id,
          code: 'TOY-RM-01',
          name: '慢回弹小猫',
          tier: 'S'
        })
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '模型增强竞品',
          cloneMode: 'fast'
        })
        store.setRuntimeBinding({
          agentRole: 'research',
          runtimeId: 'cli_codex',
          modelOverride: 'gpt-5-codex'
        })

        const researchTask = store.createTask({
          projectId: project.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'research',
          title: '模型拆解竞品',
          agentRole: 'research',
          // 重复挂载同一技能 id：手册只允许注入一次
          skills: ['platform-tiktok', 'category-toy', 'platform-tiktok']
        })

        const capturedPrompts: string[] = []
        const enrichCliMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          capturedPrompts.push(req.prompt)
          const payload = {
            hookSummary: 'AI增强钩子：0-1s 超近景捏压反差拉停留',
            pacingNotes: 'AI节奏建议：前2秒切三个微距角度，中段绑定工厂实拍',
            visualLock: {
              mustKeep: ['保留首屏特写挤压节奏'],
              mustNot: ['禁止保留竞品水印与文字贴片'],
              postOnly: ['多语种字幕与小黄车角标']
            },
            shots: [
              {
                shotId: 'S01',
                visualDesc: 'AI增强画面：工位特写单手捏压慢回弹小猫',
                scriptLine: '压力大到崩溃？捏一下这只3秒回弹小猫试试！',
                role: 'hook' as const,
                slotType: 'ai_generated' as const
              },
              {
                shotId: 'S02',
                visualDesc: 'AI增强画面：工厂微距展示硅胶纹理',
                scriptLine: '源头工厂直拍，食品级硅胶随便揉不变形！',
                role: 'product_demo' as const,
                slotType: 'factory_footage_slot' as const
              },
              {
                shotId: 'S03',
                visualDesc: 'AI增强画面：礼盒多色展示收尾',
                scriptLine: '东南亚限时特惠就在左下角小黄车！',
                role: 'cta' as const,
                slotType: 'ai_generated' as const
              }
            ]
          }
          return {
            data: req.zodSchema.parse(payload),
            rawOutput: JSON.stringify(payload),
            modelUsed: 'gpt-5-codex-live',
            durationMs: 30
          }
        }

        const res = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: researchTask.id,
          cliRunnerOverride: enrichCliMock,
          skills: MOCK_SKILLS
        })

        expect(res.run.status).toBe('succeeded')
        expect(res.task.status).toBe('done')
        // 成功也不记账：估价不是花费
        expect(res.run.costUsd).toBeNull()
        const costRowCount = (
          store.db.prepare('SELECT COUNT(*) AS n FROM cost_entries').all() as Array<{ n: number }>
        )[0].n
        expect(costRowCount).toBe(0)

        // 摘要必须说明骨架是模板、哪些内容被模型改写，而不是"已完成拆解"
        expect(res.task.outputSummary).not.toContain('已完成')
        expect(res.run.summary).toMatch(
          /^已为竞品视频「模型增强竞品」抽取 \d+ 帧；分镜骨架按片长套用模板，3 镜的画面描述与口播由 cli_codex \/ gpt-5-codex-live 根据关键帧改写$/
        )

        // 证据资产标签如实：骨架是模板，镜头描述由绑定的运行时改写
        const evidenceAssets = store.listTaskArtifacts(researchTask.id)
        expect(evidenceAssets).toHaveLength(1)
        expect(evidenceAssets[0].outputLabel).toBe(
          '抽帧证据与分镜蓝图（骨架为模板，镜头描述由 cli_codex 改写）'
        )

        const enrichedBp = JSON.parse(
          store.getBenchmark(benchmark.id)!.blueprintJson!
        ) as StoryboardBlueprint
        expect(enrichedBp.analysisSource).toBe('model_enriched')
        expect(enrichedBp.hookSummary).toContain('AI增强钩子')

        // SK-01：已选方法以可选参考进入提示词；重复 id 只注入一次
        expect(capturedPrompts).toHaveLength(1)
        expect(capturedPrompts[0]).toContain('【可选方法参考（Skill，不是强制要求）】')
        expect(capturedPrompts[0]).toContain('### platform-tiktok（platform-tiktok）')
        expect(capturedPrompts[0]).toContain('### category-toy（category-toy）')
        expect(capturedPrompts[0].split('【可选方法参考（Skill，不是强制要求）】')).toHaveLength(2)
      } finally {
        store.close()
      }
    },
    90_000
  )

  it(
    'creative success summary stays honest when the JianYing draft was not generated: names the concat engine and says only the asset pack was exported',
    async () => {
      const dataDir = join(tempRoot, 'exec-creative-nodraft')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      const prevFourARoot = process.env.FOUR_A_ROOT
      delete process.env.FOUR_A_ROOT
      try {
        const project = store.createProject({
          name: 'Creative Honest Summary Project',
          market: 'SEA',
          category: '解压玩具'
        })
        const sku = store.createSku({
          projectId: project.id,
          code: 'TOY-CH-01',
          name: '慢回弹小猫',
          tier: 'S'
        })
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '真实素材竞品',
          cloneMode: 'fast'
        })
        const bp = await analyzeCompetitorVideo({
          benchmarkId: benchmark.id,
          videoPath: sampleVideoPath,
          cloneMode: 'fast',
          workDir: join(dataDir, 'benchmarks', benchmark.id)
        })
        store.updateBenchmarkBlueprint(benchmark.id, {
          ...bp,
          shots: bp.shots.map((s) => ({ ...s, boundAssetPath: sampleVideoPath }))
        })

        const creativeTask = store.createTask({
          projectId: project.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'content',
          title: '真实素材成片（无剪映草稿）',
          agentRole: 'creative'
        })
        const res = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id
        })

        expect(res.run.status).toBe('succeeded')
        expect(res.task.status).toBe('review')
        const mp4Asset = store.getAsset(res.task.targetArtifactId!)!
        expect(mp4Asset.kind).toBe('generated_video')
        // 内置 FFmpeg 引擎的成片标签必须写明是拼接
        expect(mp4Asset.outputLabel).toBe('FFmpeg 拼接成片')
        expect(res.run.summary).toContain(
          `已生成 v${mp4Asset.versionNo} 成片（内置 FFmpeg 拼接，${bp.shots.length} 镜均为真实画面）`
        )
        expect(res.run.summary).toContain('剪映草稿未生成（未配置环境变量 FOUR_A_ROOT')
        expect(res.run.summary).toContain('只导出了素材包。待人工验收')
        expect(res.run.costUsd).toBeNull()
      } finally {
        if (prevFourARoot !== undefined) {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
        store.close()
      }
    },
    90_000
  )

  it.runIf(hasPython)(
    'creative success names the editable JianYing draft when the 4A script produces a verifiable one',
    async () => {
      const dataDir = join(tempRoot, 'exec-creative-verified-draft')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      // 一个最小可用的 4A 脚本：写出带 tracks 的 draft_content.json + 非空 Resources
      const mockFourARoot = join(tempRoot, 'mock-ok-4a')
      const mockScriptsDir = join(mockFourARoot, 'scripts')
      mkdirSync(mockScriptsDir, { recursive: true })
      writeFileSync(
        join(mockScriptsDir, 'generate_capcut_draft.py'),
        [
          'import argparse, json, pathlib, shutil',
          'p = argparse.ArgumentParser()',
          'p.add_argument("--storyboard")',
          'p.add_argument("--shots-dir")',
          'p.add_argument("--out", required=True)',
          'p.add_argument("--target")',
          'p.add_argument("--draft-name")',
          'args = p.parse_args()',
          'draft = pathlib.Path(args.out) / "capcut_draft"',
          'draft.mkdir(parents=True, exist_ok=True)',
          '(draft / "draft_content.json").write_text(json.dumps({"tracks": []}), encoding="utf-8")',
          'resources = draft / "Resources"',
          'resources.mkdir(parents=True, exist_ok=True)',
          'for clip in pathlib.Path(args.shots_dir).glob("*.mp4"):',
          '    shutil.copy(clip, resources / clip.name)'
        ].join('\n'),
        'utf-8'
      )

      const prevFourARoot = process.env.FOUR_A_ROOT
      process.env.FOUR_A_ROOT = mockFourARoot
      try {
        const project = store.createProject({
          name: 'Creative Verified Draft Project',
          market: 'SEA',
          category: '解压玩具'
        })
        const sku = store.createSku({
          projectId: project.id,
          code: 'TOY-CH-02',
          name: '慢回弹小猫',
          tier: 'S'
        })
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '真实素材竞品（有草稿）',
          cloneMode: 'fast'
        })
        const bp = await analyzeCompetitorVideo({
          benchmarkId: benchmark.id,
          videoPath: sampleVideoPath,
          cloneMode: 'fast',
          workDir: join(dataDir, 'benchmarks', benchmark.id)
        })
        store.updateBenchmarkBlueprint(benchmark.id, {
          ...bp,
          shots: bp.shots.map((s) => ({ ...s, boundAssetPath: sampleVideoPath }))
        })

        const creativeTask = store.createTask({
          projectId: project.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'content',
          title: '真实素材成片（有剪映草稿）',
          agentRole: 'creative'
        })
        const res = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id
        })

        expect(res.run.status).toBe('succeeded')
        expect(res.task.status).toBe('review')
        // 草稿验证通过时，摘要必须明确说出"可编辑剪映草稿"
        expect(res.run.summary).toContain('成片与可编辑剪映草稿')
        expect(res.run.summary).toContain('均为真实画面')
        expect(res.run.summary).toContain('待人工验收')

        const draftAsset = store
          .listAssets(project.id)
          .find((a) => a.kind === 'jianying_draft')!
        expect(draftAsset.outputLabel).toBe('可编辑剪映草稿')
        expect(draftAsset.verificationStatus).toBe('verified')
        expect(res.run.costUsd).toBeNull()
      } finally {
        if (prevFourARoot !== undefined) {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
        store.close()
      }
    },
    90_000
  )
})
