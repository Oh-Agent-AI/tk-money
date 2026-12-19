/**
 * HC-16 follow-up: host-side Codex workspace adapter probe -> RuntimeAdapterObservation.
 *
 * The previous HC-16 round wired host-recorded observations into the planning and
 * execution gates but nothing in production wrote them. This module is that host-only
 * producer. It runs (or accepts an injected) REAL prompt-input tool allowlist probe,
 * derives the adapter fingerprint from host facts that actually exist, and records the
 * outcome through the host repository API.
 *
 * Trust boundary: this module is imported only by host code (planner/tests). It is not
 * an IPC handler, model tool or renderer API, and its probe result is never read from
 * task text, model output, web pages or user input. `hostFacts`/`probeOutcome` exist
 * only as in-process test seams.
 *
 * What each fingerprint field is derived from:
 * - runtime: the host adapter contract's own runtime id (cli_codex).
 * - adapterVersion: host adapter contract constant CODEX_WORKSPACE_ADAPTER_VERSION
 *   (the same constant the static verified record uses). It is NOT the Codex CLI semver;
 *   the CLI version/path are collected separately as host provenance evidence only.
 * - os: process.platform (e.g. win32); os.release() is recorded as audit evidence only.
 * - configDigest: sha256 over the actual host-tools-only isolation argv (disabled
 *   features + config args + probe args + exec args) read from cli-runner.ts.
 *
 * If the probe did not succeed, exposed tools, or the host facts are incomplete, the
 * recorded result is failed/unverified with a reason and the decision path stays closed.
 */
import { createHash } from 'node:crypto'
import { release as osRelease } from 'node:os'
import {
  CODEX_WORKSPACE_ADAPTER_RUNTIME,
  CODEX_WORKSPACE_ADAPTER_VERSION,
  type RuntimeAdapterObservation,
  type RuntimeAdapterVerificationResult
} from '../../shared/runtime-adapter-capability'
import type { AdeStore } from '../db/store'
import { replaceRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import {
  CODEX_HOST_TOOL_CONFIG_ARGS,
  CODEX_HOST_TOOL_EXEC_ARGS,
  CODEX_HOST_TOOL_PROBE_ARGS,
  CODEX_HOST_TOOLS_DISABLED_FEATURES,
  checkCodexWorkspaceIsolation
} from './cli-runner'
import {
  probeCliVersion,
  resolveCliCommand,
  toSpawnableCommand,
  type ResolvedCommand
} from './cli-detector'

/** Fixed host source label; never taken from a caller, model, page or renderer. */
export const CODEX_WORKSPACE_ADAPTER_SOURCE = 'host:codex-workspace-adapter-probe'

export interface CodexWorkspaceAdapterHostFacts {
  runtime: string
  adapterVersion: string
  os: string
  configDigest: string
  /** Host provenance only (never part of the exact-match fingerprint). */
  osRelease: string
  cliVersion: string | null
  cliPath: string | null
}

export interface CodexWorkspaceAdapterProbeOutcome {
  ok: boolean
  tools: string[]
  reason: string | null
  /** Optional CLI provenance gathered by the host probe itself. */
  cliVersion?: string | null
  cliPath?: string | null
}

export type CodexWorkspaceAdapterProbe = () => Promise<CodexWorkspaceAdapterProbeOutcome>

export interface VerifyCodexWorkspaceAdapterOptions {
  /** Injectable host probe for deterministic tests; default is the real prompt-input probe. */
  probe?: CodexWorkspaceAdapterProbe
  /** Already-computed probe outcome (planner runs the probe before plan validation). */
  probeOutcome?: CodexWorkspaceAdapterProbeOutcome
  /** Test seam for simulating a host contract/config change. Defaults derive from this host. */
  hostFacts?: Partial<Omit<CodexWorkspaceAdapterHostFacts, 'runtime'>>
  now?: () => Date | string
  workDir?: string
  timeoutMs?: number
  commandOverride?: ResolvedCommand
}

export interface CodexWorkspaceAdapterVerification {
  /** True only when the probe passed and the recorded observation is verified. */
  ok: boolean
  result: RuntimeAdapterVerificationResult
  observation: RuntimeAdapterObservation
  reason: string | null
  hostFacts: CodexWorkspaceAdapterHostFacts
  probe: CodexWorkspaceAdapterProbeOutcome
}

/** Canonical content whose sha256 is the adapter configDigest (no secrets, no paths). */
export function codexWorkspaceAdapterConfigContent(): string {
  return JSON.stringify({
    hostToolsOnly: true,
    disabledFeatures: [...CODEX_HOST_TOOLS_DISABLED_FEATURES],
    configArgs: [...CODEX_HOST_TOOL_CONFIG_ARGS],
    probeArgs: [...CODEX_HOST_TOOL_PROBE_ARGS],
    execArgs: [...CODEX_HOST_TOOL_EXEC_ARGS],
    probeCodexHome: 'fresh-empty-directory',
    probeArgsMode: 'debug prompt-input'
  })
}

export function computeCodexWorkspaceConfigDigest(): string {
  return 'sha256:' + createHash('sha256')
    .update(codexWorkspaceAdapterConfigContent(), 'utf8')
    .digest('hex')
}

export function deriveCodexWorkspaceAdapterHostFacts(
  evidence: { cliVersion?: string | null; cliPath?: string | null } = {}
): CodexWorkspaceAdapterHostFacts {
  return {
    runtime: CODEX_WORKSPACE_ADAPTER_RUNTIME,
    adapterVersion: CODEX_WORKSPACE_ADAPTER_VERSION,
    os: process.platform,
    configDigest: computeCodexWorkspaceConfigDigest(),
    osRelease: osRelease(),
    cliVersion: evidence.cliVersion ?? null,
    cliPath: evidence.cliPath ?? null
  }
}

/**
 * Real host probe: resolve the installed Codex CLI, run the existing prompt-input tool
 * allowlist probe (same argv as the planner preflight), then collect CLI provenance.
 * CLI version/path are evidence only: they do not replace adapterVersion or any other
 * fingerprint field and never upgrade a failed probe.
 */
export async function probeCodexWorkspaceAdapter(options: {
  commandOverride?: ResolvedCommand
  workDir?: string
  timeoutMs?: number
} = {}): Promise<CodexWorkspaceAdapterProbeOutcome> {
  const outcome = await checkCodexWorkspaceIsolation({
    commandOverride: options.commandOverride,
    workDir: options.workDir,
    timeoutMs: options.timeoutMs
  })
  if (!outcome.ok) return outcome

  let cliVersion: string | null = null
  let cliPath: string | null = null
  try {
    const resolved = options.commandOverride ??
      (await toSpawnableCommand(resolveCliCommand('cli_codex')))
    if (resolved) {
      cliPath = resolved.resolvedPath
      cliVersion = await probeCliVersion(resolved)
    }
  } catch {
    // Provenance collection is best effort and cannot change the probe outcome.
  }
  return { ...outcome, cliVersion, cliPath }
}

function resolveVerifiedAt(now?: () => Date | string): string {
  const value = now ? now() : new Date()
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('verifyAndRecordCodexWorkspaceAdapter 的 now() 不是有效时间')
  }
  return date.toISOString()
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Verify the Codex workspace adapter from host facts and atomically replace the Runtime's
 * previous observations with this attempt's outcome. A verified row can only be produced
 * by a successful host probe whose derived host facts are complete; every other path
 * records failed/unverified plus a reason so the decision gates stay closed.
 */
export async function verifyAndRecordCodexWorkspaceAdapter(
  store: AdeStore,
  options: VerifyCodexWorkspaceAdapterOptions = {}
): Promise<CodexWorkspaceAdapterVerification> {
  let outcome: CodexWorkspaceAdapterProbeOutcome
  try {
    if (options.probeOutcome) {
      outcome = options.probeOutcome
    } else if (options.probe) {
      outcome = await options.probe()
    } else {
      outcome = await probeCodexWorkspaceAdapter({
        commandOverride: options.commandOverride,
        workDir: options.workDir,
        timeoutMs: options.timeoutMs
      })
    }
  } catch (error) {
    outcome = { ok: false, tools: [], reason: `Codex 工作区适配器探测异常：${errorText(error)}` }
  }

  const tools = Array.isArray(outcome.tools) ? outcome.tools.map((tool) => String(tool)) : []
  const baseFacts = deriveCodexWorkspaceAdapterHostFacts({
    cliVersion: outcome.cliVersion ?? null,
    cliPath: outcome.cliPath ?? null
  })
  const merged = { ...baseFacts, ...(options.hostFacts ?? {}) }
  const hostFacts: CodexWorkspaceAdapterHostFacts = {
    runtime: CODEX_WORKSPACE_ADAPTER_RUNTIME,
    adapterVersion: typeof merged.adapterVersion === 'string' ? merged.adapterVersion.trim() : '',
    os: typeof merged.os === 'string' ? merged.os.trim() : '',
    configDigest: typeof merged.configDigest === 'string' ? merged.configDigest.trim() : '',
    osRelease: typeof merged.osRelease === 'string' ? merged.osRelease : baseFacts.osRelease,
    cliVersion: merged.cliVersion ?? null,
    cliPath: merged.cliPath ?? null
  }
  const missing = (['adapterVersion', 'os', 'configDigest'] as const)
    .filter((field) => hostFacts[field].length === 0)
  const probeReason = typeof outcome.reason === 'string' && outcome.reason.trim().length > 0
    ? outcome.reason.trim()
    : null

  let result: RuntimeAdapterVerificationResult
  let reason: string | null
  if (outcome.ok !== true) {
    result = 'failed'
    reason = probeReason ?? (tools.length > 0
      ? `Codex 仍暴露未授权的原生工具：${tools.join('、')}`
      : 'Codex 工作区适配器探测未通过')
  } else if (tools.length > 0) {
    result = 'failed'
    reason = probeReason ?? `Codex 仍暴露未授权的原生工具：${tools.join('、')}`
  } else if (missing.length > 0) {
    result = 'unverified'
    reason = `宿主 Runtime 适配器事实不完整（缺少 ${missing.join('、')}），不能把本次探测升级为 verified；受控工作区保持关闭`
  } else {
    result = 'verified'
    reason = null
  }

  const verifiedAt = resolveVerifiedAt(options.now)
  // 默认替换会保留同一 Runtime 上会话适配器的验证行；返回的是全部观测，按来源取回本次写入的那一条
  const observations = replaceRuntimeAdapterObservations(store, CODEX_WORKSPACE_ADAPTER_RUNTIME, [{
    runtime: CODEX_WORKSPACE_ADAPTER_RUNTIME,
    adapterVersion: hostFacts.adapterVersion || 'unverified',
    os: hostFacts.os || process.platform || 'unknown',
    configDigest: hostFacts.configDigest || 'unverified',
    verifiedAt,
    result,
    reason,
    source: CODEX_WORKSPACE_ADAPTER_SOURCE
  }])
  const observation = observations.find((entry) => entry.source === CODEX_WORKSPACE_ADAPTER_SOURCE) ?? observations[0]!

  store.recordActivity({
    actor: 'host',
    action: 'runtime.adapter_observation_recorded',
    eventType: 'runtime_adapter_observation',
    decision: result === 'verified' ? 'allowed' : 'blocked',
    reason,
    metadata: {
      observationId: observation.id ?? null,
      result,
      source: CODEX_WORKSPACE_ADAPTER_SOURCE,
      adapterVersion: hostFacts.adapterVersion,
      os: hostFacts.os,
      osRelease: hostFacts.osRelease,
      configDigest: hostFacts.configDigest,
      cliVersion: hostFacts.cliVersion,
      cliPath: hostFacts.cliPath,
      probeOk: outcome.ok === true,
      probeTools: tools.slice(0, 50).map((tool) => tool.slice(0, 200)),
      verifiedAt
    }
  })

  return {
    ok: result === 'verified',
    result,
    observation,
    reason,
    hostFacts,
    probe: outcome
  }
}
