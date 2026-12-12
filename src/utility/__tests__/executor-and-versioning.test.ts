import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  AgentRun,
  ExecutorCapability,
  PlanPreview,
  SkillMeta,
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
import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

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

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-exec-'))
    sampleVideoPath = join(tempRoot, 'sample_competitor_2s.mp4')
    await synthesizeTestVideo(sampleVideoPath, 2.5)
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

        // 4. Create real synthesized benchmark via research executor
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
        expect(researchRes.run.status).toBe('succeeded')
        expect(researchRes.task.status).toBe('done')
        expect(store.getBenchmark(benchmark.id)?.blueprintJson).not.toBeNull()

        // 5. Run creative executor TWICE and verify TWO distinct immutable version dirs (v1_..., v2_...) + independent AgentRuns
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

        // 6. Now parent creative task is in 'review' -> compliance executor passes cleanly
        const compPass = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id
        })
        expect(compPass.run.status).toBe('succeeded')
        expect(compPass.task.status).toBe('review')
        expect(compPass.task.outputSummary).toContain('合规初审通过')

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
          blueprintJson: JSON.stringify(bp),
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
    'records real cost_entries & tasks.actualCostUsd on research/creative execution and blocks in needs_you once daily or monthly budget hits 100%',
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

        // 1. Research task ($2.0) succeeds and writes cost_entries + tasks.actualCostUsd + AgentRun.costUsd
        const researchTask = store.createTask({
          projectId: dailyProject.id,
          skuId: dailySku.id,
          accountTrackId: dailyAcct.id,
          benchmarkId: dailyBenchmark.id,
          taskType: 'research',
          title: '竞品拆解（日预算 $2）',
          agentRole: 'research',
          estimatedCostUsd: 2.0
        })
        const researchRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: researchTask.id
        })
        expect(researchRes.run.status).toBe('succeeded')
        expect(researchRes.run.costUsd).toBeCloseTo(2.0, 5)
        expect(researchRes.task.status).toBe('done')
        expect(researchRes.task.actualCostUsd).toBeCloseTo(2.0, 5)
        expect(store.getDailySpend({ projectId: dailyProject.id })).toBeCloseTo(2.0, 5)

        const researchCosts = store.db
          .prepare('SELECT * FROM cost_entries WHERE task_id = ?')
          .all(researchTask.id) as Array<Record<string, unknown>>
        expect(researchCosts).toHaveLength(1)
        expect(Number(researchCosts[0].amount_usd)).toBeCloseTo(2.0, 5)
        expect(String(researchCosts[0].provider)).toBe('ade_executor')
        expect(String(researchCosts[0].model)).toBe('research')

        // 2. Creative task #1 ($2.0) succeeds => total daily spend = $4.0 (80% of $5)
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
        expect(creativeRes1.run.costUsd).toBeCloseTo(2.0, 5)
        expect(creativeRes1.task.status).toBe('review')
        expect(creativeRes1.task.actualCostUsd).toBeCloseTo(2.0, 5)
        expect(store.getDailySpend({ projectId: dailyProject.id })).toBeCloseTo(4.0, 5)

        // 3. Creative task #2 ($1.5) => $4.0 + $1.5 = $5.5 >= $5.0 (110%) => blocked cleanly in needs_you!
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
        expect(creativeBlockedDaily.run.costUsd).toBe(0)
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

        const mResearch = store.createTask({
          projectId: monthlyProject.id,
          accountTrackId: monthlyAcct.id,
          benchmarkId: monthlyBenchmark.id,
          taskType: 'research',
          title: '竞品拆解（月预算 $2）',
          agentRole: 'research',
          estimatedCostUsd: 2.0
        })
        const mResearchRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: mResearch.id
        })
        expect(mResearchRes.run.status).toBe('succeeded')
        expect(mResearchRes.task.actualCostUsd).toBeCloseTo(2.0, 5)
        expect(store.getMonthlySpend({ projectId: monthlyProject.id })).toBeCloseTo(2.0, 5)

        // Next creative task ($1.5) => $2.0 + $1.5 = $3.5 >= $3.0 monthly cap => paused cleanly in needs_you!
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
        expect(mCreativeBlocked.run.costUsd).toBe(0)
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
})
