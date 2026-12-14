import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CloneRunResult, StoryboardBlueprint } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createUtilityRuntime } from '../index'
import { computeFileSha256, probeVideo } from '../media/ffprobe-ffmpeg'
import { analyzeCompetitorVideo } from '../replication/fast-clone-analyzer'
import { PlaceholderShotsError, runFastCloneReplication } from '../replication/four-a-bridge'
import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

async function synthesizeTestVideo(
  outPath: string,
  durationSec: number,
  color: string,
  size = '720x1280',
  withAudio = true
): Promise<void> {
  const args = [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=${size}:r=30:d=${durationSec}`
  ]

  if (withAudio) {
    args.push(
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
    )
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-an',
      outPath
    )
  }

  await execFileAsync('ffmpeg', args, { timeout: 30_000, windowsHide: true })
}

describe('Fast Clone Video Teardown & 4A Dual Export Pipeline', () => {
  let tempRoot: string
  let competitorVideoPath: string
  let factoryVideoPath: string
  let store: AdeStore
  let guardrails: GuardrailEngine
  let dataDir: string
  let prevFourARoot: string | undefined

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-repl-'))
    dataDir = join(tempRoot, 'ade-data')
    competitorVideoPath = join(tempRoot, 'competitor_sample_3s.mp4')
    factoryVideoPath = join(tempRoot, 'factory_product_2s.mp4')

    await synthesizeTestVideo(competitorVideoPath, 3, '#1e293b', '720x1280', true)
    await synthesizeTestVideo(factoryVideoPath, 2, '#0284c7', '1280x720', false)

    store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    guardrails = new GuardrailEngine(store, getToolSpec)

    // 本机如果装有 4A-creative-team，把它通过环境变量暴露给断言用例
    // （桥接实现只认 FOUR_A_ROOT，不再写死任何本机路径）
    const realFourARoot = 'C:\\Users\\gold3\\Code\\4A-creative-team'
    if (
      !process.env.FOUR_A_ROOT &&
      existsSync(join(realFourARoot, 'scripts', 'generate_capcut_draft.py'))
    ) {
      prevFourARoot = undefined
      process.env.FOUR_A_ROOT = realFourARoot
    }
  }, 60_000)

  afterAll(() => {
    store?.close()
    if (prevFourARoot === undefined && process.env.FOUR_A_ROOT === 'C:\\Users\\gold3\\Code\\4A-creative-team') {
      delete process.env.FOUR_A_ROOT
    }
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it(
    'analyzes competitor video, binds factory footage slot, exports MP4 + CapCut draft, and supports single-shot local re-render',
    async () => {
      const project = store.createProject({
        name: 'Fast Clone Pipeline Test',
        market: 'SEA',
        category: '解压玩具'
      })
      const sku = store.createSku({
        projectId: project.id,
        code: 'TOY-TEST-01',
        name: '慢回弹测试款',
        tier: 'S'
      })

      // 1. Analyze competitor video
      const benchmarkId = 'bm_e2e_test01'
      const workDir = join(dataDir, 'benchmarks', benchmarkId)
      const blueprint = await analyzeCompetitorVideo({
        benchmarkId,
        videoPath: competitorVideoPath,
        cloneMode: 'fast',
        workDir
      })

      expect(blueprint.benchmarkId).toBe(benchmarkId)
      expect(blueprint.mode).toBe('fast')
      expect(blueprint.videoMeta.width).toBe(720)
      expect(blueprint.videoMeta.height).toBe(1280)
      expect(blueprint.videoMeta.durationSec).toBeGreaterThanOrEqual(2.5)
      expect(blueprint.videoMeta.hasAudio).toBe(true)

      // 蓝图必须如实标注：骨架是模板，没有分析视频内容
      expect(blueprint.analysisSource).toBe('template')
      expect(blueprint.hookSummary).toContain('骨架草稿')
      expect(blueprint.hookSummary).toContain(`按片长 ${Math.round(blueprint.videoMeta.durationSec * 10) / 10}s`)
      expect(blueprint.hookSummary).toContain('没有分析视频内容')
      expect(blueprint.hookSummary).not.toContain('强视觉切入')
      expect(blueprint.pacingNotes).toContain('不代表对原片剪辑节奏的观测')
      expect(blueprint.pacingNotes).not.toContain('平均单镜')

      expect(blueprint.shots.length).toBeGreaterThanOrEqual(3)
      expect(blueprint.shots.length).toBeLessThanOrEqual(6)

      // Keyframes extracted at 1fps and attached to shots
      for (const shot of blueprint.shots) {
        expect(shot.keyframePath).not.toBeNull()
        expect(existsSync(shot.keyframePath!)).toBe(true)
        expect(statSync(shot.keyframePath!).size).toBeGreaterThan(0)
      }

      // VisualLock populated
      expect(blueprint.visualLock.mustKeep.length).toBeGreaterThanOrEqual(3)
      expect(blueprint.visualLock.mustNot.length).toBeGreaterThanOrEqual(3)
      expect(blueprint.visualLock.postOnly.length).toBeGreaterThanOrEqual(3)

      // Persist benchmark & factory asset
      store.createBenchmark({
        id: benchmarkId,
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: competitorVideoPath,
        title: '竞品3秒测试视频',
        cloneMode: 'fast',
        blueprintJson: JSON.stringify(blueprint),
        visualLockJson: JSON.stringify(blueprint.visualLock)
      })

      const factorySha = await computeFileSha256(factoryVideoPath)
      const factoryAsset = store.createAsset({
        projectId: project.id,
        skuId: sku.id,
        kind: 'raw_footage',
        filePath: factoryVideoPath,
        sha256: factorySha,
        durationMs: 2000
      })

      // 2. Bind factory product footage to a factory_footage_slot shot, and an extracted keyframe image to the CTA shot
      const factoryShot = blueprint.shots.find((s) => s.slotType === 'factory_footage_slot')
      expect(factoryShot).toBeDefined()
      const ctaShot = blueprint.shots.find((s) => s.role === 'cta')
      expect(ctaShot).toBeDefined()

      const updatedBlueprint: StoryboardBlueprint = {
        ...blueprint,
        shots: blueprint.shots.map((s) => {
          if (s.shotId === factoryShot!.shotId) {
            return {
              ...s,
              boundAssetId: factoryAsset.id,
              boundAssetPath: factoryAsset.filePath
            }
          }
          if (s.shotId === ctaShot!.shotId && s.keyframePath) {
            return {
              ...s,
              slotType: 'image_to_video',
              boundAssetPath: s.keyframePath
            }
          }
          return s
        })
      }
      store.updateBenchmarkBlueprint(benchmarkId, updatedBlueprint)

      // 3. Run full replication with exportTarget: 'both'
      const firstRun = await runFastCloneReplication({
        store,
        guardrails,
        dataDir,
        input: {
          projectId: project.id,
          benchmarkId,
          skuId: sku.id,
          exportTarget: 'both'
        }
      })

      expect(firstRun.benchmarkId).toBe(benchmarkId)
      expect(firstRun.versionNo).toBe(1)
      expect(firstRun.shotsRendered).toBe(updatedBlueprint.shots.length)
      expect(firstRun.mp4Path).not.toBeNull()
      expect(existsSync(firstRun.mp4Path!)).toBe(true)
      expect(statSync(firstRun.mp4Path!).size).toBeGreaterThan(0)
      // 未绑定素材的钩子镜头被如实上报为占位镜头（warn 策略下仍导出，但绝不能被记成真实产出）
      expect(firstRun.placeholderShotIds).toEqual(['S01'])
      expect(firstRun.warnings.some((w) => w.includes('S01'))).toBe(true)
      const fourARootNow = process.env.FOUR_A_ROOT
      if (fourARootNow && existsSync(join(fourARootNow, 'scripts', 'generate_capcut_draft.py'))) {
        expect(firstRun.warnings.filter((w) => !w.includes('S01'))).toEqual([])
        expect(firstRun.engine).toBe('4a_capcut_script')
        expect(existsSync(join(firstRun.jianyingDraftDir!, 'draft_content.json'))).toBe(true)
      }

      // Verify rendered MP4 is a valid video
      const outMeta = await probeVideo(firstRun.mp4Path!)
      expect(outMeta.durationSec).toBeGreaterThanOrEqual(2.0)
      expect(outMeta.width).toBeGreaterThan(0)
      expect(outMeta.height).toBeGreaterThan(0)

      // Verify 4A-compatible storyboard.json
      expect(existsSync(firstRun.storyboardPath)).toBe(true)
      const sbJson = JSON.parse(readFileSync(firstRun.storyboardPath, 'utf-8')) as {
        shots: Array<{ shot_id: string; duration_s: number; slot_type: string }>
      }
      expect(sbJson.shots).toHaveLength(updatedBlueprint.shots.length)
      expect(sbJson.shots[0].shot_id).toBe('S01')

      // Verify capcut_draft/ exists
      expect(firstRun.jianyingDraftDir).not.toBeNull()
      expect(existsSync(firstRun.jianyingDraftDir!)).toBe(true)
      expect(
        existsSync(join(firstRun.jianyingDraftDir!, 'draft_content.json')) ||
          existsSync(join(firstRun.jianyingDraftDir!, 'draft_meta.json'))
      ).toBe(true)

      // Verify SQLite assets recorded
      expect(firstRun.assetIds).toHaveLength(2)
      const storedAssets = store.listAssets(project.id, sku.id)
      expect(storedAssets.some((a) => a.kind === 'generated_video')).toBe(true)
      expect(storedAssets.some((a) => a.kind === 'jianying_draft')).toBe(true)

      // 4. Single-shot local re-render optimization with immutable version directories
      const untouchedShot = updatedBlueprint.shots.find((s) => s.shotId !== factoryShot!.shotId)!
      const v1UntouchedClipPath = join(firstRun.outputDir, 'shots', `${untouchedShot.shotId}_trim.mp4`)
      const v1TargetClipPath = join(firstRun.outputDir, 'shots', `${factoryShot!.shotId}_trim.mp4`)

      const v1UntouchedSha = await computeFileSha256(v1UntouchedClipPath)
      const v1UntouchedMtime = statSync(v1UntouchedClipPath).mtimeMs
      const v1TargetMtime = statSync(v1TargetClipPath).mtimeMs
      const v1Mp4Sha = await computeFileSha256(firstRun.mp4Path!)

      // Brief pause to ensure filesystem mtime ticks if modified
      await new Promise((r) => setTimeout(r, 50))

      const singleShotRun = await runFastCloneReplication({
        store,
        guardrails,
        dataDir,
        input: {
          projectId: project.id,
          benchmarkId,
          skuId: sku.id,
          targetShotId: factoryShot!.shotId,
          exportTarget: 'both'
        }
      })

      expect(singleShotRun.shotsRendered).toBe(1)
      expect(singleShotRun.versionNo).toBe(2)
      expect(singleShotRun.outputDir).not.toBe(firstRun.outputDir)
      // 复用的旧片段若来自占位镜头，同样必须如实上报
      expect(singleShotRun.placeholderShotIds).toEqual(['S01'])

      // Prior v1 version files must remain completely immutable
      expect(statSync(v1UntouchedClipPath).mtimeMs).toBe(v1UntouchedMtime)
      expect(statSync(v1TargetClipPath).mtimeMs).toBe(v1TargetMtime)
      expect(await computeFileSha256(firstRun.mp4Path!)).toBe(v1Mp4Sha)

      // New v2 version reuses untouched clip bytes verbatim and renders the target shot freshly
      const v2UntouchedClipPath = join(
        singleShotRun.outputDir,
        'shots',
        `${untouchedShot.shotId}_trim.mp4`
      )
      const v2TargetClipPath = join(
        singleShotRun.outputDir,
        'shots',
        `${factoryShot!.shotId}_trim.mp4`
      )
      expect(await computeFileSha256(v2UntouchedClipPath)).toBe(v1UntouchedSha)
      expect(existsSync(v2TargetClipPath)).toBe(true)
      expect(statSync(v2TargetClipPath).size).toBeGreaterThan(0)
      expect(singleShotRun.mp4Path).not.toBeNull()
      expect(singleShotRun.mp4Path).not.toBe(firstRun.mp4Path)
      expect(existsSync(singleShotRun.mp4Path!)).toBe(true)
      expect(statSync(singleShotRun.mp4Path!).size).toBeGreaterThan(0)
    },
    90_000
  )

  it(
    'wires async RPC channels in utility runtime and falls back cleanly when 4A script is unavailable',
    async () => {
      const rpcDataDir = join(tempRoot, 'rpc-data')
      const runtime = createUtilityRuntime({
        dataDir: rpcDataDir,
        dbPath: join(rpcDataDir, 'rpc.sqlite'),
        skillsDir: join(tempRoot, 'no-skills')
      })

      const prevFourARoot = process.env.FOUR_A_ROOT
      process.env.FOUR_A_ROOT = join(tempRoot, 'missing-4a-root')

      try {
        const projectsRes = await runtime.handleRequest({
          id: 'req-1',
          method: IPC_CHANNELS.PROJECTS_LIST
        })
        expect(projectsRes.ok).toBe(true)
        const projects = projectsRes.result as Array<{ id: string }>
        expect(projects.length).toBeGreaterThan(0)
        const projectId = projects[0].id

        const importRes = await runtime.handleRequest({
          id: 'req-2',
          method: IPC_CHANNELS.ASSETS_IMPORT,
          params: {
            projectId,
            kind: 'raw_footage',
            filePath: factoryVideoPath
          }
        })
        expect(importRes.ok).toBe(true)

        const listAssetsRes = await runtime.handleRequest({
          id: 'req-3',
          method: IPC_CHANNELS.ASSETS_LIST,
          params: { projectId }
        })
        expect(listAssetsRes.ok).toBe(true)
        expect((listAssetsRes.result as unknown[]).length).toBe(1)

        const analyzeRes = await runtime.handleRequest({
          id: 'req-4',
          method: IPC_CHANNELS.BENCHMARKS_ANALYZE,
          params: {
            projectId,
            platform: 'tiktok',
            sourceVideoPath: competitorVideoPath,
            title: 'RPC 拆解测试'
          }
        })
        expect(analyzeRes.ok).toBe(true)
        const analyzed = analyzeRes.result as {
          benchmark: { id: string }
          blueprint: StoryboardBlueprint
        }

        const listBenchRes = await runtime.handleRequest({
          id: 'req-5',
          method: IPC_CHANNELS.BENCHMARKS_LIST,
          params: { projectId }
        })
        expect(listBenchRes.ok).toBe(true)
        expect((listBenchRes.result as unknown[]).length).toBe(1)

        const runRes = await runtime.handleRequest({
          id: 'req-6',
          method: IPC_CHANNELS.REPLICATION_RUN,
          params: {
            projectId,
            benchmarkId: analyzed.benchmark.id,
            exportTarget: 'both'
          }
        })
        expect(runRes.ok).toBe(true)
        const runResult = runRes.result as CloneRunResult
        expect(runResult.engine).toBe('builtin_ffmpeg')
        expect(runResult.versionNo).toBe(1)
        expect(runResult.jianyingVerified).toBe(false)
        expect(runResult.outputLabel).toBe('降级素材包（仅 FFmpeg 成片）')
        // warn 策略（素材工坊手动路径）：占位镜头照常导出但必须逐镜上报
        expect(runResult.placeholderShotIds).toEqual(['S01', 'S02', 'S03'])
        expect(runResult.warnings.length).toBeGreaterThan(0)
        expect(runResult.mp4Path).not.toBeNull()
        expect(existsSync(runResult.mp4Path!)).toBe(true)
        expect(runResult.jianyingDraftDir).not.toBeNull()
        expect(existsSync(join(runResult.jianyingDraftDir!, 'draft_meta.json'))).toBe(true)
        expect(existsSync(join(runResult.jianyingDraftDir!, 'Resources', 'S01_trim.mp4'))).toBe(true)

        // Fallback draft asset MUST be persisted as pending_verification with degraded: true (never hardcoded 'verified')
        const draftAssets = runtime.store
          .listAssets(projectId)
          .filter((a) => a.kind === 'jianying_draft')
        expect(draftAssets).toHaveLength(1)
        expect(draftAssets[0].verificationStatus).toBe('pending_verification')
        const draftMeta = JSON.parse(draftAssets[0].metadataJson) as {
          jianyingVerified?: boolean
          degraded?: boolean
        }
        expect(draftMeta.jianyingVerified).toBe(false)
        expect(draftMeta.degraded).toBe(true)
      } finally {
        if (prevFourARoot === undefined) {
          delete process.env.FOUR_A_ROOT
        } else {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
        runtime.store.close()
      }
    },
    90_000
  )

  it(
    'refuses to mark 4A script as verified when it only writes draft_meta.json without valid draft_content.json, persisting pending_verification + degraded=true',
    async () => {
      const mockFourARoot = join(tempRoot, 'mock-partial-4a')
      const mockScriptsDir = join(mockFourARoot, 'scripts')
      mkdirSync(mockScriptsDir, { recursive: true })
      const mockScriptPath = join(mockScriptsDir, 'generate_capcut_draft.py')
      // Simulate a partial/degraded 4A script that only writes draft_meta.json without draft_content.json
      writeFileSync(
        mockScriptPath,
        [
          'import argparse, json, pathlib',
          'p = argparse.ArgumentParser()',
          'p.add_argument("--storyboard")',
          'p.add_argument("--shots-dir")',
          'p.add_argument("--out", required=True)',
          'p.add_argument("--target")',
          'p.add_argument("--draft-name")',
          'args = p.parse_args()',
          'draft = pathlib.Path(args.out) / "capcut_draft"',
          'draft.mkdir(parents=True, exist_ok=True)',
          '(draft / "draft_meta.json").write_text(json.dumps({"partial": True}), encoding="utf-8")'
        ].join('\n'),
        'utf-8'
      )

      const project = store.createProject({
        name: 'Honest Draft Verification Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const bmId = 'bm_partial_draft_check'
      const bp = await analyzeCompetitorVideo({
        benchmarkId: bmId,
        videoPath: competitorVideoPath,
        cloneMode: 'fast',
        workDir: join(dataDir, 'benchmarks', bmId)
      })
      store.createBenchmark({
        id: bmId,
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: competitorVideoPath,
        title: '半成品草稿拦截测试',
        cloneMode: 'fast',
        blueprintJson: JSON.stringify(bp),
        visualLockJson: JSON.stringify(bp.visualLock)
      })

      const prevFourARoot = process.env.FOUR_A_ROOT
      process.env.FOUR_A_ROOT = mockFourARoot
      try {
        const res = await runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input: {
            projectId: project.id,
            benchmarkId: bmId,
            exportTarget: 'both'
          }
        })

        expect(res.engine).toBe('builtin_ffmpeg')
        expect(res.jianyingVerified).toBe(false)
        expect(res.outputLabel).toBe('降级素材包（仅 FFmpeg 成片）')
        expect(res.warnings.length).toBeGreaterThan(0)

        const projectAssets = store.listAssets(project.id)
        const draftAsset = projectAssets.find((a) => a.kind === 'jianying_draft')
        const mp4Asset = projectAssets.find((a) => a.kind === 'generated_video')
        expect(mp4Asset?.verificationStatus).toBe('pending_verification')
        expect(mp4Asset?.durationMs ?? 0).toBeGreaterThan(0)
        expect(draftAsset).toBeDefined()
        expect(draftAsset!.verificationStatus).toBe('pending_verification')
        const meta = JSON.parse(draftAsset!.metadataJson) as {
          jianyingVerified?: boolean
          degraded?: boolean
        }
        expect(meta.jianyingVerified).toBe(false)
        expect(meta.degraded).toBe(true)

        // 素材工坊直接导出同样不把估价记成花费：本机 FFmpeg / 4A 脚本没有付费调用
        expect(store.getDailySpend({ projectId: project.id })).toBe(0)
        expect(store.getMonthlySpend({ projectId: project.id })).toBe(0)
      } finally {
        if (prevFourARoot === undefined) {
          delete process.env.FOUR_A_ROOT
        } else {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
      }
    },
    90_000
  )

  it(
    'says so explicitly when FOUR_A_ROOT is unset: no JianYing draft, only FFmpeg concat output, and placeholder shots are reported under warn',
    async () => {
      const project = store.createProject({
        name: 'No 4A Root Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const bmId = 'bm_no_four_a_root'
      const bp = await analyzeCompetitorVideo({
        benchmarkId: bmId,
        videoPath: competitorVideoPath,
        cloneMode: 'fast',
        workDir: join(dataDir, 'benchmarks', bmId)
      })
      store.createBenchmark({
        id: bmId,
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: competitorVideoPath,
        title: '未配置 4A 根目录',
        cloneMode: 'fast',
        blueprintJson: JSON.stringify(bp),
        visualLockJson: JSON.stringify(bp.visualLock)
      })

      const prevFourARoot = process.env.FOUR_A_ROOT
      delete process.env.FOUR_A_ROOT
      try {
        const res = await runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input: {
            projectId: project.id,
            benchmarkId: bmId,
            exportTarget: 'both'
          }
        })

        expect(res.engine).toBe('builtin_ffmpeg')
        expect(res.jianyingVerified).toBe(false)
        expect(res.warnings).toContain(
          '未配置环境变量 FOUR_A_ROOT（4A-creative-team 目录），未生成剪映草稿，只导出 FFmpeg 成片与素材包。'
        )
        // 未绑定素材的镜头在 warn 策略下照常导出，但必须逐镜如实上报
        expect(res.placeholderShotIds).toEqual(['S01', 'S02', 'S03'])
        const mp4Asset = store.listAssets(project.id).find((a) => a.kind === 'generated_video')!
        expect(mp4Asset.outputLabel).toBe('FFmpeg 拼接成片')
      } finally {
        if (prevFourARoot !== undefined) {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
      }
    },
    90_000
  )

  it(
    'throws PlaceholderShotsError and registers no assets under placeholderPolicy: reject (detected before rendering)',
    async () => {
      const project = store.createProject({
        name: 'Reject Placeholder Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const bmId = 'bm_reject_placeholder'
      const bp = await analyzeCompetitorVideo({
        benchmarkId: bmId,
        videoPath: competitorVideoPath,
        cloneMode: 'fast',
        workDir: join(dataDir, 'benchmarks', bmId)
      })
      store.createBenchmark({
        id: bmId,
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: competitorVideoPath,
        title: '占位镜头拒绝导出',
        cloneMode: 'fast',
        blueprintJson: JSON.stringify(bp),
        visualLockJson: JSON.stringify(bp.visualLock)
      })

      const prevFourARoot = process.env.FOUR_A_ROOT
      delete process.env.FOUR_A_ROOT
      try {
        const runPromise = runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input: {
            projectId: project.id,
            benchmarkId: bmId,
            exportTarget: 'both'
          },
          placeholderPolicy: 'reject'
        })

        await expect(runPromise).rejects.toBeInstanceOf(PlaceholderShotsError)
        const caught = (await runPromise.catch((e) => e)) as PlaceholderShotsError
        expect(caught.placeholderShotIds).toEqual(['S01', 'S02', 'S03'])
        expect(caught.message).toContain(
          '未绑定实拍素材，也未由模型生成。请为这些镜头绑定素材，或为「创意」角色开启 MiniMax 生成后重试'
        )

        // 拒绝路径绝不登记任何产物资产，也根本不该开始写版本目录
        expect(store.listAssets(project.id)).toHaveLength(0)
        expect(existsSync(join(dataDir, 'replications', bmId))).toBe(false)
      } finally {
        if (prevFourARoot !== undefined) {
          process.env.FOUR_A_ROOT = prevFourARoot
        }
      }
    },
    90_000
  )
})
