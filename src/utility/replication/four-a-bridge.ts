import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import type {
  CloneRunResult,
  RunReplicationInput,
  StoryboardBlueprint,
  StoryboardShot
} from '../../shared/contracts'
import { recordActualCost, releaseReservation } from '../db/actual-costs'
import type { AdeStore } from '../db/store'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { classifyGeneratedVideo } from '../acceptance/content-acceptance'
import {
  computeFileSha256,
  concatNormalizedClips,
  probeVideo,
  renderSlotClip
} from '../media/ffprobe-ffmpeg'
import { generateVideoWithMmx } from '../runtime/mmx-media-adapter'
import { createAbortError } from '../runtime/run-controller'
import { getLocalProcessStopEvidence } from '../agent-session/stop-result'

import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp'])

/**
 * 有镜头没有真实画面（未绑定实拍素材、也未由模型生成，只渲染了深色占位片）时，
 * 执行链路（placeholderPolicy: 'reject'）用它中断本次导出，绝不把占位成片登记成真实产出。
 */
export class PaidMediaBlockedError extends Error {
  constructor(reason: string) {
    super(`MiniMax 付费生成已暂停：${reason}`)
    this.name = 'PaidMediaBlockedError'
  }
}

export class PlaceholderShotsError extends Error {
  readonly placeholderShotIds: string[]

  constructor(shotIds: string[]) {
    super(
      `有 ${shotIds.length} 个镜头没有真实画面（${shotIds.join('、')}）：未绑定实拍素材，也未由模型生成。请为这些镜头绑定素材，或为「创意」角色开启 MiniMax 生成后重试`
    )
    this.name = 'PlaceholderShotsError'
    this.placeholderShotIds = shotIds
  }
}

function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase())
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

function errorCodeOf(err: unknown): string {
  if (!err || typeof err !== 'object' || !('code' in err)) return ''
  const code = (err as { code?: unknown }).code
  return code == null ? '' : String(code).toUpperCase()
}

/**
 * 只有明确表明供应商拒单/请求无效/未扣费的错误才释放预占；
 * 超时、网络中断、未知异常都按“结果未知”保留预占（TTL 到期后进入待对账），不得静默释放。
 */
function isExplicitProviderRejection(err: unknown): boolean {
  const code = errorCodeOf(err)
  if ([
    'PROVIDER_REJECTED', 'PAID_MEDIA_REJECTED', 'INVALID_REQUEST', 'CONTENT_REJECTED',
    'QUOTA_EXCEEDED', 'INSUFFICIENT_BALANCE', 'AUTH_FAILED', 'UNAUTHORIZED', 'RISK_REJECTED'
  ].includes(code)) return true
  const message = err instanceof Error ? err.message : String(err)
  return /(provider rejected|rejected by provider|invalid (request|prompt|parameter)|content rejected|quota exceeded|明确拒绝|供应商拒单|请求被拒)/i.test(message)
}

function isTimeoutLikeError(err: unknown): boolean {
  const code = errorCodeOf(err)
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT') return true
  if (err instanceof Error && err.name === 'TimeoutError') return true
  const message = err instanceof Error ? err.message : String(err)
  return /(timed?\s*out|timeout|超时)/i.test(message)
}

function numericUsd(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

/** 从生成结果回执里读取可核验的实际 USD 金额；读不到就返回 null（保持待对账）。 */
function extractMmxActualUsd(result: { metadata?: Record<string, unknown> | null }): number | null {
  const meta = result.metadata
  if (!meta || typeof meta !== 'object') return null
  const containers: unknown[] = [meta, meta.usage, meta.billing, meta.cost]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    const record = container as Record<string, unknown>
    for (const key of ['actualCostUsd', 'costUsd', 'amountUsd', 'cost_usd', 'amount_usd']) {
      const value = numericUsd(record[key])
      if (value != null) return value
    }
  }
  return null
}

/**
 * 稳定业务键：包含 projectId、taskId、provider、镜头与输入内容哈希（蓝图/提示词/绑定素材），
 * 不包含 runId/runTag/时间戳，因此同一任务的同镜头重试会命中同一预占。
 */
function buildMmxOperationKey(
  input: RunReplicationInput,
  blueprint: StoryboardBlueprint,
  shot: StoryboardShot
): string {
  const boundPath = shot.boundAssetPath ?? ''
  let assetHash = ''
  try {
    if (boundPath && existsSync(boundPath) && statSync(boundPath).isFile() && statSync(boundPath).size <= 20 * 1024 * 1024) {
      assetHash = createHash('sha256').update(readFileSync(boundPath)).digest('hex')
    }
  } catch {
    assetHash = ''
  }
  const shotHash = createHash('sha256').update(JSON.stringify({
    shotId: shot.shotId,
    role: shot.role,
    slotType: shot.slotType,
    durationSec: shot.durationSec,
    prompt: buildMmxShotPrompt(shot, blueprint),
    visualLock: blueprint.visualLock,
    boundPath,
    assetHash
  })).digest('hex')
  return `minimax:v1:${input.projectId}:${input.taskId ?? 'no-task'}:MiniMax:${shot.shotId}:${shotHash}`
}

function buildMmxShotPrompt(shot: StoryboardShot, blueprint: StoryboardBlueprint): string {
  const mustNotText =
    blueprint.visualLock.mustNot.length > 0
      ? `Avoid: ${blueprint.visualLock.mustNot.slice(0, 3).join('; ')}.`
      : ''
  return [
    `9:16 vertical e-commerce short video shot (${shot.role}).`,
    shot.visualDesc,
    shot.camera ? `Camera: ${shot.camera}.` : '',
    mustNotText
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200)
}

export interface RunFastCloneReplicationOptions {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  input: RunReplicationInput
  /** 仅用于护栏预检的估价，不写入成本台账 */
  estimatedCostUsd?: number
  skipGuardrailCheck?: boolean
  signal?: AbortSignal
  logPath?: string
  mmxGeneratorOverride?: typeof generateVideoWithMmx
  /**
   * 仅用于可审计的 mock/演练：显式给出可信 maxUsd 与 capEvidenceRef 时，
   * 即使注入了 generator 也走预占→结算/释放/待对账生命周期。
   * 真实 adapter 路径（未注入 generator）始终以 maxUsd:null 调用并保持阻断，不受此字段影响。
   * ttlMs 仅用于测试/演练配置预占有效期（默认 24h）。
   */
  mmxCharge?: {
    maxUsd: number | null
    capEvidenceRef?: string
    ttlMs?: number
  }
  /**
   * 占位镜头（没有真实画面、只渲染了深色占位片）的处理策略：
   * - 'warn'（默认）：照常导出，但把占位镜头 id 放进 placeholderShotIds 并写告警（素材工坊人工调用走这条）；
   * - 'reject'：只要出现占位镜头就抛 PlaceholderShotsError，且不登记任何产物资产。
   */
  placeholderPolicy?: 'warn' | 'reject'
}

function sanitizeDraftName(raw: string): string {
  const ascii = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return ascii || 'tk_money_draft'
}

function findProducedMp4(outDir: string): string | null {
  const candidates = [
    join(outDir, 'ffmpeg_output', 'final_v1_with_bgm.mp4'),
    join(outDir, 'ffmpeg_output', 'final_v1.mp4'),
    join(outDir, 'final_v1_with_bgm.mp4'),
    join(outDir, 'final_v1.mp4')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).size > 0) {
      return candidate
    }
  }
  return null
}

function verifyJianyingDraft(draftDir: string | null): boolean {
  if (!draftDir || !existsSync(draftDir)) return false
  const contentPath = join(draftDir, 'draft_content.json')
  if (!existsSync(contentPath)) return false

  try {
    const parsed = JSON.parse(readFileSync(contentPath, 'utf-8')) as unknown
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { tracks?: unknown }).tracks)
    ) {
      return false
    }
  } catch {
    return false
  }

  const resourcesDir = join(draftDir, 'Resources')
  if (!existsSync(resourcesDir)) return false

  try {
    const clipFiles = readdirSync(resourcesDir).filter((name) => {
      const fullPath = join(resourcesDir, name)
      return statSync(fullPath).isFile() && statSync(fullPath).size > 0
    })
    return clipFiles.length > 0
  } catch {
    return false
  }
}

function findLatestPriorShotsDir(benchmarkReplRoot: string): string | null {
  if (!existsSync(benchmarkReplRoot)) return null

  try {
    const entries = readdirSync(benchmarkReplRoot, { withFileTypes: true })
    const candidates: Array<{ shotsDir: string; version: number; mtimeMs: number }> = []

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^v(\d+)_/.exec(entry.name)
      if (!match) continue
      const candidateShotsDir = join(benchmarkReplRoot, entry.name, 'shots')
      if (existsSync(candidateShotsDir)) {
        candidates.push({
          shotsDir: candidateShotsDir,
          version: Number(match[1]),
          mtimeMs: statSync(candidateShotsDir).mtimeMs
        })
      }
    }

    candidates.sort((a, b) => b.version - a.version || b.mtimeMs - a.mtimeMs)
    if (candidates.length > 0) {
      return candidates[0].shotsDir
    }

    // Legacy unversioned layout fallback
    const legacyShotsDir = join(benchmarkReplRoot, 'shots')
    if (existsSync(legacyShotsDir)) {
      return legacyShotsDir
    }
  } catch {
    return null
  }

  return null
}

async function runPythonCapcutScript(
  scriptPath: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  const binaries = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  let lastErr: unknown

  for (const bin of binaries) {
    try {
      const res = await execFileAsync(bin, [scriptPath, ...args], {
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      })
      return { stdout: res.stdout, stderr: res.stderr }
    } catch (err) {
      lastErr = err
      const code =
        err && typeof err === 'object' && 'code' in err ? String(err.code) : ''
      if (code === 'ENOENT') {
        continue
      }
      throw err
    }
  }

  throw lastErr ?? new Error('Python executable not found')
}

function extractExecErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const stderr = 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : ''
    const stdout = 'stdout' in err && typeof err.stdout === 'string' ? err.stdout.trim() : ''
    if (stderr) return stderr.slice(-400)
    if (stdout) return stdout.slice(-400)
  }
  return err instanceof Error ? err.message : String(err)
}

export async function runFastCloneReplication(
  options: RunFastCloneReplicationOptions
): Promise<CloneRunResult> {
  const { store, guardrails, dataDir, input } = options

  const exportTool = getToolSpec('export_jianying_and_ffmpeg')
  const exportCostUsd = options.estimatedCostUsd ?? exportTool?.estimatedCostUsd ?? 0

  // 1. Guardrail enforcement (role + budget + audit)
  if (!options.skipGuardrailCheck) {
    const decision = guardrails.check({
      projectId: input.projectId,
      accountTrackId: input.accountTrackId ?? null,
      skuId: input.skuId ?? null,
      taskId: input.taskId ?? null,
      agentRole: 'creative',
      toolName: 'export_jianying_and_ffmpeg',
      estimatedCostUsd: exportCostUsd
    })
    if (!decision.allowed) {
      throw new Error(`护栏拦截复刻导出：${decision.reason}`)
    }
  }

  // 2. Load Benchmark & StoryboardBlueprint
  const benchmark = store.getBenchmark(input.benchmarkId)
  if (!benchmark) {
    throw new Error(`Benchmark not found: ${input.benchmarkId}`)
  }
  if (benchmark.projectId !== input.projectId) {
    throw new Error(`蓝图 ${benchmark.id} 不属于项目 ${input.projectId}`)
  }
  const blueprintSource = input.blueprintJson?.trim() || benchmark.blueprintJson
  if (!blueprintSource) {
    throw new Error(`Benchmark ${benchmark.id} has no StoryboardBlueprint yet`)
  }

  let blueprint: StoryboardBlueprint
  try {
    blueprint = JSON.parse(blueprintSource) as StoryboardBlueprint
  } catch {
    throw new Error(`Benchmark ${benchmark.id} contains invalid blueprint JSON`)
  }

  if (!Array.isArray(blueprint.shots) || blueprint.shots.length === 0) {
    throw new Error(`Benchmark ${benchmark.id} blueprint contains no shots`)
  }

  const targetShotId = input.targetShotId?.trim() || null
  if (targetShotId && !blueprint.shots.some((s) => s.shotId === targetShotId)) {
    throw new Error(`Target shot not found in blueprint: ${targetShotId}`)
  }

  const inputHash = createHash('sha256').update(blueprintSource).digest('hex')

  const useMmxMediaGen = Boolean(input.enableAiMediaGen && input.mediaRuntimeId === 'cli_mmx')
  const placeholderPolicy = options.placeholderPolicy ?? 'warn'

  /**
   * 渲染前就能判定的“必然没有真实画面”：没绑定可用素材，也不会走 MiniMax 生成
   * （模型生成只服务于 ai_generated / image_to_video 槽位）。这种镜头只会被渲染成
   * 深色占位片，必须在登记任何产物前如实暴露。
   */
  const shotLacksRealFootage = (shot: StoryboardShot): boolean => {
    const boundPathUsable = Boolean(shot.boundAssetPath && existsSync(shot.boundAssetPath))
    return !boundPathUsable && !(useMmxMediaGen && shot.slotType !== 'factory_footage_slot')
  }

  // 3. Allocate immutable versioned output directory (never overwrites prior versions)
  const versionNo = store.getNextAssetVersion(input.taskId ?? null, benchmark.id)
  const runTag = `${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 6)}`
  const benchmarkReplRoot = join(dataDir, 'replications', benchmark.id)
  const priorShotsDir = targetShotId ? findLatestPriorShotsDir(benchmarkReplRoot) : null

  const outDir = join(benchmarkReplRoot, `v${versionNo}_${runTag}`)
  const shotsDir = join(outDir, 'shots')
  const draftDir = join(outDir, 'capcut_draft')
  const draftResourcesDir = join(draftDir, 'Resources')

  // 尽早拒绝： reject 策略下凡是注定只能渲染占位片的镜头，开渲染前就中断，
  // 不浪费时间也不产生任何产物文件。
  if (placeholderPolicy === 'reject') {
    const earlyPlaceholders = blueprint.shots
      .filter((shot) => shotLacksRealFootage(shot))
      .map((shot) => shot.shotId)
    if (earlyPlaceholders.length > 0) {
      throw new PlaceholderShotsError(earlyPlaceholders)
    }
  }

  mkdirSync(shotsDir, { recursive: true })

  let shotsRendered = 0
  const allClipPaths: string[] = []
  const warnings: string[] = []
  const placeholderShotIds: string[] = []
  const mmxGenerator = options.mmxGeneratorOverride ?? generateVideoWithMmx
  const mmxDir = join(outDir, 'mmx_raw')
  const mmxLogPath = options.logPath ?? join(outDir, 'mmx.log')

  for (const shot of blueprint.shots) {
    if (options.signal?.aborted) {
      throw createAbortError('Replication run cancelled by user')
    }

    const clipFileName = `${shot.shotId}_trim.mp4`
    const clipPath = join(shotsDir, clipFileName)
    allClipPaths.push(clipPath)

    // Single-shot optimization while preserving version immutability:
    // copy untouched clips verbatim from the latest prior version without re-running ffmpeg
    let reusedPriorClip = false
    if (targetShotId && shot.shotId !== targetShotId && priorShotsDir) {
      const priorClipPath = join(priorShotsDir, clipFileName)
      if (existsSync(priorClipPath) && statSync(priorClipPath).size > 0) {
        copyFileSync(priorClipPath, clipPath)
        reusedPriorClip = true
        // 复用的旧片段与本次输入（同一蓝图、同一生成开关）行为一致：
        // 上一版若没有真实画面，这里同样按占位镜头上报。
        if (shotLacksRealFootage(shot)) {
          placeholderShotIds.push(shot.shotId)
        }
      }
    }

    if (!reusedPriorClip) {
      let sourcePath: string | null = null
      let sourceIsImage: boolean | undefined
      if (shot.boundAssetPath) {
        if (existsSync(shot.boundAssetPath)) {
          sourcePath = shot.boundAssetPath
        } else {
          warnings.push(
            `${shot.shotId} 绑定素材文件不存在（${shot.boundAssetPath}），已降级为占位槽位画面。`
          )
        }
      }

      const shouldGenerateWithMmx =
        useMmxMediaGen &&
        ((shot.slotType === 'ai_generated' && !sourcePath) ||
          (shot.slotType === 'image_to_video' && (!sourcePath || isImageFilePath(sourcePath))))

      if (shouldGenerateWithMmx) {
        const mmxRawOutPath = join(mmxDir, `${shot.shotId}_mmx.mp4`)
        const boundImagePath = sourcePath && isImageFilePath(sourcePath) ? sourcePath : null
        const useSubjectMode = Boolean(
          boundImagePath && /subject|s2v/i.test(shot.annotationNote ?? '')
        )
        const operationKey = buildMmxOperationKey(input, blueprint, shot)
        // 真实 adapter 路径始终传 maxUsd:null（保持阻断）；注入的 mock 仅在显式提供 mmxCharge 时模拟付费预占。
        const reserveCharge = options.mmxGeneratorOverride
          ? options.mmxCharge
          : { maxUsd: null as number | null, capEvidenceRef: undefined, ttlMs: undefined }
        let reservationId: string | null = null
        let reservationOpen = false

        if (reserveCharge) {
          const task = input.taskId ? store.getTask(input.taskId) : null
          const decision = guardrails.reserveProduction({
            projectId: input.projectId,
            accountTrackId: input.accountTrackId,
            skuId: input.skuId,
            taskId: input.taskId,
            agentRole: task?.agentRole ?? 'creative',
            toolName: 'i2v_slot_generate',
            productionCharge: { maxUsd: reserveCharge.maxUsd }
          }, {
            provider: 'MiniMax',
            operationKey,
            runId: input.runId,
            capEvidenceRef: reserveCharge.capEvidenceRef,
            ttlMs: reserveCharge.ttlMs
          })
          if (!decision.allowed || !decision.reservationId) throw new PaidMediaBlockedError(decision.reason)
          reservationId = decision.reservationId
          if (decision.reservationReused) {
            const existing = store.getProductionReservation(reservationId)
            throw new PaidMediaBlockedError(existing?.receiptId
              ? '该镜头已有绑定凭证的预占，正在待对账或已结算，禁止重复调用供应商'
              : '该镜头已有未结算的活跃预占，结果未知；请先对账释放或结算，禁止重复调用供应商')
          }
          reservationOpen = true
          store.recordActivity({
            projectId: input.projectId, taskId: input.taskId ?? null,
            accountTrackId: input.accountTrackId ?? null, actor: 'creative',
            action: 'cost.reservation_idempotency_risk',
            eventType: 'production_cost_idempotency_risk',
            decision: 'allowed',
            reason: '当前 MiniMax 适配器不支持透传供应商幂等键；重试依赖本地业务键预占与对账',
            metadata: {
              reservationId, provider: 'MiniMax', operationKey,
              idempotencyPassthrough: false, risk: 'provider_does_not_accept_idempotency_key',
              shotId: shot.shotId, reservationReused: Boolean(decision.reservationReused)
            }
          })
        }

        try {
          const mmxResult = await mmxGenerator({
            prompt: buildMmxShotPrompt(shot, blueprint),
            outPath: mmxRawOutPath,
            firstFramePath: boundImagePath && !useSubjectMode ? boundImagePath : null,
            subjectImagePath: boundImagePath && useSubjectMode ? boundImagePath : null,
            workDir: mmxDir,
            logPath: mmxLogPath,
            signal: options.signal
          })

          if (reservationId) {
            // 只要供应商调用成功，就登记真实回执；金额已知 → 结算，金额未知 → 保留预占待对账。
            const actualUsd = extractMmxActualUsd(mmxResult)
            const modelValue = mmxResult.metadata?.model
            const baseReceipt = {
              projectId: input.projectId,
              taskId: input.taskId ?? undefined,
              runId: input.runId ?? undefined,
              accountTrackId: input.accountTrackId ?? undefined,
              skuId: input.skuId ?? undefined,
              provider: 'MiniMax',
              model: typeof modelValue === 'string' && modelValue.trim() ? modelValue.trim().slice(0, 120) : undefined,
              category: 'production' as const,
              occurredAt: new Date().toISOString(),
              source: 'manual' as const,
              evidenceRef: `mmx:${reservationId}`,
              reservationId,
              ...(actualUsd != null
                ? { amount: actualUsd, currency: 'USD', reason: '供应商成功回执的实际金额' }
                : { amount: null, currency: undefined, reason: '生成成功但回执未提供可核验的实际金额，待对账' })
            }
            recordActualCost(store, baseReceipt)
            reservationOpen = false
          }

          if (existsSync(mmxResult.outPath) && statSync(mmxResult.outPath).size > 0) {
            sourcePath = mmxResult.outPath
            sourceIsImage = false
          } else {
            warnings.push(
              `${shot.shotId} MiniMax Hailuo (cli_mmx) 未产出有效视频文件，已降级为本地渲染。`
            )
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          const cancelled = Boolean(options.signal?.aborted) || isAbortError(err)
          // 停止未确认、进程树未确认退出或付费媒体请求可能仍在途时，取消不等于未产生费用，不能释放预占。
          const stopEvidence = getLocalProcessStopEvidence(options.signal)
          const stopUnconfirmed =
            stopEvidence?.paidRequestInFlight === true || stopEvidence?.timedOut === true
          if (reservationId && reservationOpen) {
            if (cancelled && !stopUnconfirmed) {
              releaseReservation(store, reservationId, `MiniMax 生成被取消，未产生费用：${errMsg}`, 'creative')
            } else if (!cancelled && isExplicitProviderRejection(err)) {
              releaseReservation(store, reservationId, `供应商明确拒绝且未产生费用：${errMsg}`, 'creative')
            } else {
              // 超时/网络中断/未知错误：不得静默释放，保持预占（或关联待对账凭证）并写审计。
              store.recordActivity({
                projectId: input.projectId, taskId: input.taskId ?? null,
                accountTrackId: input.accountTrackId ?? null, actor: 'creative',
                action: 'cost.reservation_outcome_unknown',
                eventType: 'production_cost_reservation_outcome_unknown',
                decision: 'needs_you',
                reason: `MiniMax 生成结果未知，预占保留待对账：${errMsg}`,
                metadata: {
                  reservationId, provider: 'MiniMax', operationKey, shotId: shot.shotId,
                  timedOut: isTimeoutLikeError(err),
                  stopUnconfirmed,
                  error: errMsg
                }
              })
              warnings.push(
                `${shot.shotId} MiniMax 生成结果未知（${errMsg}），费用预占 ${reservationId} 保持待对账，未释放。`
              )
            }
            reservationOpen = false
          }
          if (cancelled || stopUnconfirmed) {
            throw err
          }
          warnings.push(
            `${shot.shotId} MiniMax Hailuo (cli_mmx) 视频生成失败，已降级为本地占位/静态渲染：${errMsg}`
          )
        }
      }

      if (options.signal?.aborted) {
        throw createAbortError('Replication run cancelled by user')
      }

      // MMX 尝试之后仍没有画面来源：这一镜只会渲染成深色占位片，必须如实记账并告警
      if (!sourcePath) {
        placeholderShotIds.push(shot.shotId)
        warnings.push(
          `${shot.shotId} 没有真实画面（未绑定实拍素材，模型也未生成），已渲染为深色占位片。`
        )
      }

      await renderSlotClip({
        sourcePath,
        durationSec: shot.durationSec,
        outPath: clipPath,
        label: `${shot.shotId}:${shot.role}`,
        isImage: sourceIsImage
      })
      shotsRendered += 1
    }
  }

  // reject 策略下，MiniMax 尝试失败导致的占位镜头也必须在登记产物前中断：
  // 版本目录里已写出的文件允许保留，但绝不产生 asset 记录。
  if (placeholderPolicy === 'reject' && placeholderShotIds.length > 0) {
    throw new PlaceholderShotsError(placeholderShotIds)
  }

  // 4. Write 4A-creative-team compatible storyboard.json
  const storyboardPath = join(outDir, 'storyboard.json')
  const storyboardPayload = {
    benchmark_id: benchmark.id,
    project_id: benchmark.projectId,
    version_no: versionNo,
    input_hash: inputHash,
    title: benchmark.title,
    clone_mode: blueprint.mode,
    visual_lock: blueprint.visualLock,
    edit_strategy: {
      canvas: {
        width: 1080,
        height: 1920,
        fps: 30
      }
    },
    shots: blueprint.shots.map((shot) => ({
      shot_id: shot.shotId,
      start_s: shot.startSec,
      end_s: shot.endSec,
      duration_s: shot.durationSec,
      transition_out: shot.transition || 'hard_cut',
      visual_desc: shot.visualDesc,
      slot_type: shot.slotType,
      annotation_note: shot.annotationNote ?? ''
    }))
  }
  writeFileSync(storyboardPath, JSON.stringify(storyboardPayload, null, 2), 'utf-8')

  // 5. Invoke 4A-creative-team/scripts/generate_capcut_draft.py or fallback cleanly
  const exportTarget = input.exportTarget ?? 'both'
  const wantMp4 = exportTarget === 'both' || exportTarget === 'ffmpeg'
  const wantDraft = exportTarget === 'both' || exportTarget === 'jianying'

  // 4A-creative-team 目录只从环境变量读取：不再写死任何本机路径，
  // 未配置时明确告知后果（没有剪映草稿），而不是静默降级。
  const fourARoot = process.env.FOUR_A_ROOT
  const scriptPath = fourARoot ? join(fourARoot, 'scripts', 'generate_capcut_draft.py') : null
  const safeName = sanitizeDraftName(`${benchmark.id}_v${versionNo}_${benchmark.title}`)

  let engine: CloneRunResult['engine'] = 'builtin_ffmpeg'
  let mp4Path: string | null = null
  let jianyingDraftDir: string | null = null

  if (!fourARoot || !scriptPath) {
    warnings.push(
      '未配置环境变量 FOUR_A_ROOT（4A-creative-team 目录），未生成剪映草稿，只导出 FFmpeg 成片与素材包。'
    )
  } else if (existsSync(scriptPath)) {
    try {
      await runPythonCapcutScript(scriptPath, [
        '--storyboard',
        storyboardPath,
        '--shots-dir',
        shotsDir,
        '--out',
        outDir,
        '--target',
        exportTarget,
        '--draft-name',
        safeName
      ])

      if (wantMp4) {
        mp4Path = findProducedMp4(outDir)
      }
      if (wantDraft && verifyJianyingDraft(draftDir)) {
        jianyingDraftDir = draftDir
      }

      const satisfiedMp4 = !wantMp4 || Boolean(mp4Path)
      const satisfiedDraft = !wantDraft || Boolean(jianyingDraftDir)
      if (satisfiedMp4 && satisfiedDraft) {
        engine = '4a_capcut_script'
      } else {
        warnings.push(
          `4A-creative-team 脚本仅完成部分产物（mp4=${Boolean(mp4Path)}, draft=${Boolean(jianyingDraftDir)}），缺失部分已由内置引擎补齐。`
        )
      }
    } catch (err) {
      warnings.push(
        `调用 4A-creative-team generate_capcut_draft.py 失败，已自动降级为内置 FFmpeg 与结构化素材包导出：${extractExecErrorMessage(err)}`
      )
    }
  } else {
    warnings.push(
      `未检测到 4A-creative-team 脚本（${scriptPath}），已使用内置 FFmpeg 引擎导出成片与降级素材包。`
    )
  }


  // Fallback MP4 concat when needed
  if (wantMp4 && !mp4Path) {
    const fallbackMp4Path = join(outDir, 'ffmpeg_output', 'final_v1.mp4')
    await concatNormalizedClips(allClipPaths, fallbackMp4Path)
    mp4Path = fallbackMp4Path
  }

  // Fallback JianYing package when needed
  const totalDurationSec =
    Math.round(blueprint.shots.reduce((sum, s) => sum + s.durationSec, 0) * 1000) / 1000

  if (wantDraft && !jianyingDraftDir) {
    mkdirSync(draftResourcesDir, { recursive: true })
    const copiedResources: Record<string, string> = {}
    for (const clipPath of allClipPaths) {
      const destPath = join(draftResourcesDir, basename(clipPath))
      copyFileSync(clipPath, destPath)
      copiedResources[basename(clipPath)] = destPath
    }

    const fallbackMeta = {
      draft_name: safeName,
      target: 'jianying_fallback',
      engine: 'builtin_ffmpeg',
      benchmark_id: benchmark.id,
      version_no: versionNo,
      input_hash: inputHash,
      shot_order: blueprint.shots.map((s) => s.shotId),
      total_duration_s: totalDurationSec,
      resolution: '1080x1920',
      fps: 30,
      resources: copiedResources,
      visual_lock: blueprint.visualLock,
      warnings
    }
    writeFileSync(
      join(draftDir, 'draft_meta.json'),
      JSON.stringify(fallbackMeta, null, 2),
      'utf-8'
    )
    jianyingDraftDir = draftDir
  }

  // Honest JianYing draft verification & output labeling
  const jianyingVerified = verifyJianyingDraft(jianyingDraftDir)
  const outputLabel = jianyingVerified
    ? '可编辑剪映草稿'
    : engine === 'builtin_ffmpeg'
      ? '降级素材包（仅 FFmpeg 成片）'
      : '未验证草稿包'

  // 6. Persist generated outputs into SQLite assets table with version & provenance
  const assetIds: string[] = []

  if (mp4Path && existsSync(mp4Path)) {
    const sha256 = await computeFileSha256(mp4Path)
    const fileBytes = statSync(mp4Path).size
    let durationMs: number | null = null
    let probeOk = false
    let hasVideoStream = false
    let probeError: string | null = null
    try {
      const probed = await probeVideo(mp4Path)
      probeOk = true
      hasVideoStream = probed.width > 0 && probed.height > 0
      if (probed.durationSec > 0) {
        durationMs = Math.round(probed.durationSec * 1000)
      }
    } catch (err) {
      probeError = err instanceof Error ? err.message : String(err)
    }
    const verificationStatus = classifyGeneratedVideo({
      fileBytes,
      probeOk,
      durationMs,
      hasVideoStream,
      placeholderShotIds
    })

    const mp4Asset = store.createAsset({
      projectId: input.projectId,
      skuId: input.skuId ?? null,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      versionNo,
      inputHash,
      // 如实标注拼接引擎：builtin_ffmpeg 只是片段拼接，不是 4A 脚本的完整成片产出
      outputLabel: engine === 'builtin_ffmpeg' ? 'FFmpeg 拼接成片' : 'FFmpeg 成片',
      verificationStatus,
      kind: 'generated_video',
      filePath: mp4Path,
      sha256,
      durationMs,
      metadataJson: JSON.stringify({
        benchmarkId: benchmark.id,
        versionNo,
        inputHash,
        outputDir: outDir,
        engine,
        exportTarget,
        targetShotId,
        shotsRendered,
        placeholderShotIds,
        technicalProbe: {
          ok: verificationStatus !== 'unplayable',
          hasVideoStream,
          durationMs,
          error: probeError
        }
      })
    })
    assetIds.push(mp4Asset.id)
  }

  if (jianyingDraftDir && existsSync(jianyingDraftDir)) {
    const hashTarget = existsSync(join(jianyingDraftDir, 'draft_content.json'))
      ? join(jianyingDraftDir, 'draft_content.json')
      : existsSync(join(jianyingDraftDir, 'draft_meta.json'))
        ? join(jianyingDraftDir, 'draft_meta.json')
        : storyboardPath
    const draftSha256 = await computeFileSha256(hashTarget)

    const draftAsset = store.createAsset({
      projectId: input.projectId,
      skuId: input.skuId ?? null,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      versionNo,
      inputHash,
      outputLabel,
      verificationStatus: jianyingVerified ? 'verified' : 'pending_verification',
      kind: 'jianying_draft',
      filePath: jianyingDraftDir,
      sha256: draftSha256,
      durationMs: Math.round(totalDurationSec * 1000),
      metadataJson: JSON.stringify({
        benchmarkId: benchmark.id,
        versionNo,
        inputHash,
        outputDir: outDir,
        engine,
        exportTarget,
        draftName: safeName,
        jianyingVerified,
        degraded: !jianyingVerified,
        outputLabel,
        targetShotId,
        shotsCount: blueprint.shots.length
      })
    })
    assetIds.push(draftAsset.id)
  }

  // 这里不写成本台账：导出是本机 FFmpeg / 4A 脚本，没有付费调用，exportCostUsd 只是工具表里的估价。
  // MiniMax 生成的真实费用目前也没有计量（adapter 未读取用量），同样不入账。

  store.recordAudit({
    projectId: input.projectId,
    accountTrackId: input.accountTrackId ?? null,
    taskId: input.taskId ?? null,
    actor: 'creative',
    action: 'replication.run',
    decision: 'allowed',
    reason: `完成 v${versionNo} 复刻导出（${outputLabel}，engine=${engine}, shotsRendered=${shotsRendered}${targetShotId ? `, targetShotId=${targetShotId}` : ''}）`,
    metadataJson: JSON.stringify({
      benchmarkId: benchmark.id,
      versionNo,
      inputHash,
      outputDir: outDir,
      jianyingVerified,
      outputLabel,
      engine,
      exportTarget,
      targetShotId,
      shotsRendered,
      assetIds
    })
  })

  return {
    benchmarkId: benchmark.id,
    versionNo,
    outputDir: outDir,
    mp4Path,
    jianyingDraftDir,
    jianyingVerified,
    outputLabel,
    storyboardPath,
    shotsRendered,
    engine,
    warnings,
    assetIds,
    placeholderShotIds
  }
}
