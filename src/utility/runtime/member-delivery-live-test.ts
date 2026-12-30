/**
 * 成员交付实测（V1.5 管家自主运营 §5.3）：用指定引擎跑一次最小成员式交付，
 * 过与真实任务相同的交付解析与契约（summary + body），证明「能交付」而不只是「连得上」。
 *
 * 结果写进 runtime_live_test_observations_v1，带引擎身份与 MEMBER_DELIVERY_CONTRACT_VERSION。
 * 真实调用会花钱；调用方（runRealProbe / 管家发起邀请）负责用户确认与费用授权。
 */
import { beginModelScope, modelFailureHint, observeModel } from './model-readiness'
import { classifyEngineFailure, readAttachedEngineFailure } from '../../shared/engine-failure'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { RuntimeProviderId, RuntimeSource, RuntimeTestResult } from '../../shared/contracts'
import { RUNTIME_CLI_IDS, type RuntimeCliId } from '../../shared/runtime-cli-descriptors'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import type { AdeStore } from '../db/store'
import {
  saveRuntimeLiveTestObservation,
  type RuntimeLiveTestObservation
} from '../db/runtime-setup'
import {
  GENERIC_DELIVERY_JSON_SCHEMA,
  genericSingleDeliveryPromptInstruction,
  parseMemberDeliveryLiveTestPayload
} from '../executor/generic-agent'
import { detectInstalledRuntimes, resolveCliCommand, type ResolvedCommand } from './cli-detector'
import { type BrainCliRuntimeId, runStructuredCli } from './cli-runner'
import {
  currentEngineIdentityForRuntime,
  resolveEngineIdentity,
  type EngineIdentity
} from './runtime-engine-identity'

const LIVE_TEST_TIMEOUT_MS = 75_000
const ACP_LIVE_TEST_TIMEOUT_MS = 150_000
const ACP_LIVE_TEST_RUNTIMES: ReadonlySet<string> = new Set(['cli_dsh', 'cli_agy', 'cli_kimi', 'cli_mcode'])
const LIVE_TEST_OUTPUTS = [{ key: 'delivery', kind: 'text', required: true, acceptanceCriteria: [] as string[] }]

/** 交付实测单次超时：ACP 引擎冷启动/慢首轮放宽；允许环境变量显式覆盖（最小 5 秒）。 */
export function liveTestTimeoutMsFor(runtimeId: RuntimeProviderId): number {
  const override = Number(process.env.TK_MONEY_LIVE_TEST_TIMEOUT_MS)
  if (Number.isFinite(override) && override >= 5_000) return Math.floor(override)
  return ACP_LIVE_TEST_RUNTIMES.has(runtimeId) ? ACP_LIVE_TEST_TIMEOUT_MS : LIVE_TEST_TIMEOUT_MS
}

function isLiveTestTimeoutError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return true
  const message = error instanceof Error ? error.message : String(error)
  return /timed?\s*out|\btimeout\b|ETIMEDOUT|超时/i.test(message)
}

export const MEMBER_DELIVERY_LIVE_TEST_PROMPT =
  `你是项目成员，请完成一次最小成员式交付。${genericSingleDeliveryPromptInstruction(LIVE_TEST_OUTPUTS)}`

export interface MemberDeliveryLiveTestIdentityInput {
  source?: RuntimeSource | null
  resolvedPath?: string | null
  version?: string | null
  contentHash?: string | null
}

export interface MemberDeliveryLiveTestOptions {
  modelOverride?: string
  /** 测试注入：替身结构化调用（与 executor 的 cliRunnerOverride 同型），不会写真实调用登记 */
  cliRunnerOverride?: typeof runStructuredCli
  /** 测试注入：替身命令解析 */
  resolveOverride?: (id: RuntimeProviderId) => ResolvedCommand | null
  /** 测试注入 / 调用方已解析的当前身份；缺省从只读探测缓存取 */
  identity?: MemberDeliveryLiveTestIdentityInput
  now?: () => Date
}

function truncateDetail(text: string, max = 300): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function runtimeCliId(runtimeId: RuntimeProviderId): RuntimeCliId | null {
  return (RUNTIME_CLI_IDS as readonly string[]).includes(runtimeId)
    ? (runtimeId as RuntimeCliId)
    : null
}

/** 当前身份（显式传入优先，否则只读探测缓存）。 */
export function memberDeliveryIdentityFor(
  runtimeId: RuntimeProviderId,
  options: Pick<MemberDeliveryLiveTestOptions, 'identity'> = {}
): EngineIdentity {
  if (options.identity) {
    return resolveEngineIdentity({
      runtimeId,
      source: options.identity.source ?? null,
      resolvedPath: options.identity.resolvedPath ?? null,
      version: options.identity.version ?? null,
      contentHash: options.identity.contentHash ?? null
    })
  }
  return currentEngineIdentityForRuntime(runtimeId)
}

/** 写一条成员交付实测记录（带当前引擎身份与契约版本）；不是 CLI 运行时返回 null。 */
export function recordMemberDeliveryLiveTestResult(
  store: AdeStore,
  runtimeId: RuntimeProviderId,
  input: {
    status: 'passed' | 'failed'
    detail?: string | null
    identity?: EngineIdentity
    now?: Date
  }
): RuntimeLiveTestObservation | null {
  const id = runtimeCliId(runtimeId)
  if (!id) return null
  const identity = input.identity ?? currentEngineIdentityForRuntime(runtimeId)
  const observation: RuntimeLiveTestObservation = {
    status: input.status,
    at: (input.now ?? new Date()).toISOString(),
    detail: input.status === 'passed' ? null : truncateDetail(input.detail ?? ''),
    binaryPath: identity.resolvedPath,
    version: identity.version,
    engineIdentityKey: identity.identityKey,
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  }
  saveRuntimeLiveTestObservation(store, id, observation)
  return observation
}

export async function runMemberDeliveryLiveTest(
  store: AdeStore,
  runtimeId: RuntimeProviderId,
  options: MemberDeliveryLiveTestOptions = {}
): Promise<RuntimeTestResult> {
  const startedAt = Date.now()
  let identity: EngineIdentity
  if (options.identity) {
    identity = memberDeliveryIdentityFor(runtimeId, options)
  } else if (options.cliRunnerOverride) {
    identity = currentEngineIdentityForRuntime(runtimeId)
  } else {
    // 生产默认路径：先用探测缓存确认当前身份（缓存为空时会补一次探测；已有则只读）
    try {
      await detectInstalledRuntimes()
    } catch {
      // 探测失败按 unresolved 身份处理（不伪造身份）
    }
    identity = currentEngineIdentityForRuntime(runtimeId)
  }
  const target = { runtimeId, modelOverride: options.modelOverride }
  const scope = await beginModelScope(target)
  const writeResult = (ok: boolean, detail: string | null, output: string): RuntimeTestResult => {
    if (ok) observeModel(store, target, null, true, scope)
    // A named-model probe must not grant or revoke the runtime-wide default delivery gate.
    if (!options.modelOverride) recordMemberDeliveryLiveTestResult(store, runtimeId, {
      status: ok ? 'passed' : 'failed',
      detail,
      identity,
      ...(options.now ? { now: options.now() } : {})
    })
    return {
      runtimeId,
      ok,
      durationMs: Date.now() - startedAt,
      version: identity.version,
      output,
      error: ok ? null : detail
    }
  }

  if (runtimeId === 'local_builtin' || runtimeId === 'cli_mmx') {
    const reason = '该 Runtime 不是可执行成员交付的推理引擎，无法做成员交付实测。'
    return { runtimeId, ok: false, durationMs: Date.now() - startedAt, version: identity.version, output: `实测失败：${reason}`, error: reason }
  }

  const brainId = runtimeId as BrainCliRuntimeId
  let resolved: ResolvedCommand | null = null
  if (options.resolveOverride) {
    resolved = options.resolveOverride(runtimeId)
  } else if (!options.cliRunnerOverride) {
    resolved = resolveCliCommand(runtimeId)
  }
  if (!options.cliRunnerOverride && !resolved) {
    const reason = `本机没有找到 ${runtimeId} 可执行文件（未安装或路径不可用），无法实测。`
    return writeResult(false, reason, `实测失败：${reason}`)
  }

  const runner = options.cliRunnerOverride ?? runStructuredCli
  const workDir = mkdtempSync(join(tmpdir(), 'tk-money-member-live-test-'))
  const timeoutMs = liveTestTimeoutMsFor(runtimeId)
  const runOnce = () => runner({
    runtimeId: brainId,
    ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
    prompt: MEMBER_DELIVERY_LIVE_TEST_PROMPT,
    jsonSchema: GENERIC_DELIVERY_JSON_SCHEMA,
    // 解析交给与真实成员交付同一套 GenericDeliverySchema / 路径安全规则，失败原因可按字段定位
    zodSchema: z.unknown(),
    workDir,
    logPath: join(workDir, 'run.log'),
    timeoutMs
  })
  try {
    let result: Awaited<ReturnType<typeof runner>>
    try {
      result = await runOnce()
    } catch (error) {
      if (options.modelOverride || !isLiveTestTimeoutError(error)) throw error
      result = await runOnce()
    }
    const parsed = parseMemberDeliveryLiveTestPayload(result.data, workDir)
    if (options.modelOverride && !result.modelUsed) {
      throw new Error('引擎未返回实际响应模型，未确认指定模型可用')
    }
    if (options.modelOverride && options.modelOverride !== result.modelUsed) {
      throw new Error('实测响应模型与请求不一致，未确认可用')
    }
    const modelPart = result.modelUsed ? `，模型 ${result.modelUsed}` : ''
    return writeResult(
      true,
      null,
      `实测通过：成员式交付解析通过（summary ${parsed.summary.length} 字，body ${parsed.body.length} 字，${result.durationMs} ms${modelPart}）`
    )
  } catch (error) {
    const failure = readAttachedEngineFailure(error) ?? classifyEngineFailure({ runtime: runtimeId, error, source: 'model_probe' })
    observeModel(store, target, failure.kind, false, scope, Date.now(), modelFailureHint(failure.kind, failure.message))
    const reason = error instanceof Error ? error.message : String(error)
    return writeResult(false, reason, `实测失败：${reason}`)
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      console.warn('[member-delivery-probe] temporary directory cleanup failed:', code)
    }
  }
}
