/**
 * HC-16: structured Runtime adapter capability records + host observations.
 *
 * Workspace access used to be granted by the literal Runtime id string
 * (`cli_codex`). This module replaces that name check with a small, testable
 * record lookup: the host must have a verified adapter record matching the
 * Runtime, adapter version, OS and isolation configuration digest. Missing,
 * failed, mismatched or conflicting records fail closed (no workspace tools)
 * and carry a human-readable reason.
 *
 * Two layers exist:
 * - RuntimeAdapterCapabilityRecord is the verified capability registry (what a
 *   given adapter fingerprint has been shown able to do).
 * - RuntimeAdapterObservation is a host-recorded observation of the adapter
 *   actually running on this machine (runtime, adapterVersion, os,
 *   configDigest, verifiedAt, result/reason, source). It lives in the host
 *   SQLite database (utility/db/runtime-adapter-observations.ts); only host
 *   code may write it. Planning/execution call sites pass `hostObservations`,
 *   which requires an unambiguous verified observation matching the verified
 *   registry record exactly. Without that option the legacy one-argument
 *   lookup behaviour is preserved for callers/tests that predate HC-16.
 *
 * Keep this file free of Node built-ins: planner/renderer bundles import it.
 */

export type RuntimeIsolationMode = 'allowlist' | 'none' | 'unverified'

export type RuntimeAdapterVerificationResult = 'verified' | 'failed' | 'unverified'

export interface RuntimeAdapterCapabilities {
  supportsWorkspace: boolean
  nativeToolIsolation: RuntimeIsolationMode
  /**
   * REL-06: whether this exact adapter fingerprint was host-verified to run a
   * resident/resumable native Agent session (native_session capability).
   * Optional: older records only cover workspace isolation and say nothing
   * about native sessions (undefined stays unverified, never promoted).
   */
  nativeSession?: boolean
}

/**
 * Host-owned observation source marking a session-adapter verification for the
 * observed fingerprint. Only rows written through the host repository API can
 * carry it; the host derives a native_session-adapter registry record from the
 * same fingerprint at admission time (no schema migration).
 */
export const HOST_SESSION_ADAPTER_VERIFICATION_SOURCE = 'host:session-adapter-verification'

/** The observed adapter identity that must match a verified record. */
export interface RuntimeAdapterEnvironment {
  runtime: string
  adapterVersion: string
  os: string
  configDigest: string
}

/** A host-owned verification record. Never derived from task text or model output. */
export interface RuntimeAdapterCapabilityRecord extends RuntimeAdapterEnvironment {
  capabilities: RuntimeAdapterCapabilities
  verifiedAt: string
  result: RuntimeAdapterVerificationResult
  /** Why verification failed/was narrowed; also useful as audit detail. */
  reason?: string
  /** Where the verification came from (test run, probe, command, document). */
  evidence?: string
}

export type RuntimeAdapterRegistry = readonly RuntimeAdapterCapabilityRecord[]

/**
 * A host-recorded observation of the adapter actually running on this host.
 * Written only by the host repository API (recordRuntimeAdapterObservation);
 * never sourced from task text, model output, web pages or user input.
 */
export interface RuntimeAdapterObservation extends RuntimeAdapterEnvironment {
  verifiedAt: string
  result: RuntimeAdapterVerificationResult
  reason?: string
  /** Host-owned source label, always prefixed `host:` (no model/user input). */
  source: string
  id?: string
  recordedAt?: string
}

/** Input accepted by the host record API (id/recordedAt are assigned by the store). */
export interface RuntimeAdapterObservationInput extends RuntimeAdapterEnvironment {
  verifiedAt: string
  result: RuntimeAdapterVerificationResult
  reason?: string | null
  source: string
}

export type RuntimeAdapterCapabilityStatus =
  | 'verified'
  | 'not_supported'
  | 'unverified'
  | 'failed'
  | 'version_mismatch'
  | 'os_mismatch'
  | 'config_mismatch'
  | 'conflict'
  | 'observation_missing'

export interface RuntimeAdapterCapabilityResolution {
  runtime: string
  supportsWorkspace: boolean
  nativeToolIsolation: RuntimeIsolationMode
  status: RuntimeAdapterCapabilityStatus
  /** True only when a matching (or unambiguous default) verification record was found. */
  verified: boolean
  reason: string | null
  record: RuntimeAdapterCapabilityRecord | null
}

export interface RuntimeAdapterCapabilityOptions {
  /** Actual adapter environment observed by the caller. Omit only for legacy planning lookup. */
  observed?: RuntimeAdapterEnvironment
  /** Injection seam for tests and host-owned registries. */
  registry?: RuntimeAdapterRegistry
  /**
   * Host-recorded observations loaded from the host SQLite store.
   * Supplying this key (even `[]`) opts into the strict observed path used by
   * planning/execution: an unambiguous verified observation whose fingerprint
   * exactly matches a verified registry record is required. Omitting the key
   * keeps the legacy no-observation lookup for existing callers.
   */
  hostObservations?: readonly RuntimeAdapterObservation[]
  /**
   * Which adapter kind on this Runtime the caller is admitting (default
   * `workspace`). One Runtime can carry two verified adapters with different
   * fingerprints (cli_codex: the host-tools workspace adapter and the
   * app-server session adapter), while the observation evaluation requires a
   * single fingerprint per lookup; each lane therefore only sees its own rows:
   * `session` reads host:session-adapter-verification rows, `workspace` reads
   * every other host source.
   */
  adapterLane?: 'workspace' | 'session'
}

/**
 * Runtime id and host adapter contract version. These are the host implementation's
 * own version labels (NOT the Codex CLI semver): the capability record and the
 * host-side probe observation must derive adapterVersion from this same constant.
 */
export const CODEX_WORKSPACE_ADAPTER_RUNTIME = 'cli_codex'
export const CODEX_WORKSPACE_ADAPTER_VERSION = 'codex-host-tools-allowlist/v1'

// sha256 over the actual host-tools-only isolation argv (disabled feature list +
// config args + exec args); see computeCodexWorkspaceConfigDigest() in
// utility/runtime/codex-workspace-adapter-probe.ts. A config change changes this
// digest and therefore fails closed until the capability record is re-verified.
const CODEX_WORKSPACE_ADAPTER_CONFIG_DIGEST = 'sha256:e032f3c485208fd10cbcccafed9540997717f36562603a3a1c8525e92b94da01'

const CODEX_WORKSPACE_ADAPTER_CAPABILITIES = Object.freeze({
  supportsWorkspace: true,
  nativeToolIsolation: 'allowlist' as const
})

function verifiedCodexWorkspaceAdapterRecord(
  os: 'win32' | 'darwin' | 'linux',
  verifiedAt: string,
  evidence: string
): RuntimeAdapterCapabilityRecord {
  return Object.freeze({
    runtime: CODEX_WORKSPACE_ADAPTER_RUNTIME,
    adapterVersion: CODEX_WORKSPACE_ADAPTER_VERSION,
    os,
    configDigest: CODEX_WORKSPACE_ADAPTER_CONFIG_DIGEST,
    capabilities: CODEX_WORKSPACE_ADAPTER_CAPABILITIES,
    verifiedAt,
    result: 'verified' as const,
    evidence
  })
}

/**
 * Baseline records for the existing host-tools-only Codex path. They preserve
 * the already-documented allowlist capability, but now record the adapter
 * contract version, OS and isolation config summary so a future version or
 * config change is a visible mismatch instead of silently inheriting trust.
 *
 * The per-run Codex isolation probe in cli-runner.ts still runs before every
 * workspace execution; these records are the planning/admission gate.
 *
 * REL-06 platform coverage: the isolation comes from the same platform-neutral
 * argv plus that live probe (cli-runner.ts has no OS branches), so one record
 * per supported desktop OS carries the identical fingerprint. Any other OS —
 * and any observation whose OS has no record — still fails closed with
 * os_mismatch; a version or config change fails closed on every OS.
 */
export const VERIFIED_CODEX_WORKSPACE_ADAPTERS: RuntimeAdapterRegistry = Object.freeze([
  verifiedCodexWorkspaceAdapterRecord(
    'win32',
    '2026-12-16T00:00:00.000Z',
    'cli-runner.ts CODEX_HOST_TOOL_EXEC_ARGS + probeCodexWorkspaceToolIsolation (existing verified Codex allowlist path); configDigest is the host-computed sha256 of those isolation args'
  ),
  verifiedCodexWorkspaceAdapterRecord(
    'darwin',
    '2026-12-19T07:07:45.000Z',
    'measured on darwin 2026-12-19: real probeCodexWorkspaceAdapter run with codex-cli 0.178.0 returned ok=true tools=[]; same platform-neutral isolation argv and live per-run probe as win32; configDigest is the host-computed sha256 of those isolation args'
  ),
  verifiedCodexWorkspaceAdapterRecord(
    'linux',
    '2026-12-19T07:07:45.000Z',
    'same platform-neutral isolation argv and live per-run probe as win32/darwin; not yet measured on a Linux host in this repo — the live probe still gates every workspace execution and fails closed; configDigest is the host-computed sha256 of those isolation args'
  )
])

/**
 * The original win32 record (primary acceptance platform). Other modules use it
 * as the fingerprint template for fixtures and evidence strings; it stays the
 * first entry of the registry above.
 */
export const VERIFIED_CODEX_WORKSPACE_ADAPTER: RuntimeAdapterCapabilityRecord = VERIFIED_CODEX_WORKSPACE_ADAPTERS[0]!

export const DEFAULT_RUNTIME_ADAPTER_REGISTRY: RuntimeAdapterRegistry = VERIFIED_CODEX_WORKSPACE_ADAPTERS

/** Media/builtin runtimes do not claim Agent workspace support at all. */
const NON_WORKSPACE_RUNTIMES: ReadonlySet<string> = new Set(['local_builtin', 'cli_mmx'])

function failedResolution(
  runtime: string,
  status: RuntimeAdapterCapabilityStatus,
  reason: string,
  record: RuntimeAdapterCapabilityRecord | null = null,
  verified = false
): RuntimeAdapterCapabilityResolution {
  return {
    runtime,
    supportsWorkspace: false,
    nativeToolIsolation: 'unverified',
    status,
    verified,
    reason,
    record
  }
}

function capabilitySignature(record: RuntimeAdapterCapabilityRecord): string {
  return JSON.stringify([
    record.capabilities.supportsWorkspace,
    record.capabilities.nativeToolIsolation,
    record.capabilities.nativeSession === true
  ])
}

function resolutionFromVerifiedRecord(
  runtime: string,
  record: RuntimeAdapterCapabilityRecord
): RuntimeAdapterCapabilityResolution {
  const allowlisted =
    record.capabilities.supportsWorkspace === true &&
    record.capabilities.nativeToolIsolation === 'allowlist'
  return {
    runtime,
    supportsWorkspace: allowlisted,
    nativeToolIsolation: record.capabilities.nativeToolIsolation,
    status: 'verified',
    verified: true,
    reason: allowlisted
      ? null
      : record.reason ?? '适配器验证记录已匹配，但该记录未声明白名单工具隔离能力，受控工作区保持关闭',
    record
  }
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Host-owned observation source labels are namespaced so model/user text cannot pose as one. */
export function isHostRuntimeObservationSource(value: unknown): value is string {
  return typeof value === 'string' && /^host:[A-Za-z0-9._:-]+$/.test(value.trim())
}

function observationShapeIssue(observation: RuntimeAdapterObservation): string | null {
  if (!observation || typeof observation !== 'object') return '记录不是对象'
  if (!hasText(observation.runtime)) return '缺少 runtime'
  if (!hasText(observation.adapterVersion)) return '缺少 adapterVersion'
  if (!hasText(observation.os)) return '缺少 os'
  if (!hasText(observation.configDigest)) return '缺少 configDigest'
  if (!hasText(observation.verifiedAt) || Number.isNaN(Date.parse(observation.verifiedAt))) {
    return 'verifiedAt 不是有效时间'
  }
  if (observation.result !== 'verified' && observation.result !== 'failed' && observation.result !== 'unverified') {
    return 'result 不是 verified/failed/unverified'
  }
  if (!isHostRuntimeObservationSource(observation.source)) return 'source 不是宿主来源标识（需为 host:...）'
  if (observation.result !== 'verified' && !hasText(observation.reason)) return '失败/未验证观测缺少 reason'
  return null
}

type HostObservationEvaluation =
  | { ok: true; observation: RuntimeAdapterObservation }
  | { ok: false; status: RuntimeAdapterCapabilityStatus; reason: string }

function sameEnvironment(a: RuntimeAdapterEnvironment, b: RuntimeAdapterEnvironment): boolean {
  return a.runtime === b.runtime && a.adapterVersion === b.adapterVersion &&
    a.os === b.os && a.configDigest === b.configDigest
}

/** Rows of the asked lane: session verifications, or every other host source. */
function hostObservationsForLane(
  observations: readonly RuntimeAdapterObservation[],
  lane: 'workspace' | 'session' | undefined
): readonly RuntimeAdapterObservation[] {
  const sessionLane = lane === 'session'
  return observations.filter((entry) => {
    if (!entry || typeof entry !== 'object') return true
    const isSession = entry.source === HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
    return sessionLane ? isSession : !isSession
  })
}

/**
 * Evaluates the host-recorded observations for one Runtime. Exactly one
 * unambiguous verified fingerprint is required; missing, invalid, conflicting,
 * failed and unverified observations all return a fail-closed status.
 */
function evaluateHostRuntimeObservations(
  runtime: string,
  observations: readonly RuntimeAdapterObservation[]
): HostObservationEvaluation {
  const relevant = observations.filter((entry) => entry && entry.runtime === runtime)
  if (relevant.length === 0) {
    return {
      ok: false,
      status: 'observation_missing',
      reason: `Runtime ${runtime} 没有宿主 Runtime 适配器观测记录（runtime/adapterVersion/os/configDigest）；实际适配器版本与隔离配置未验证，保持受控工作区关闭。需宿主重新探测并登记观测后再试。`
    }
  }
  for (const observation of relevant) {
    const issue = observationShapeIssue(observation)
    if (issue) {
      return {
        ok: false,
        status: 'unverified',
        reason: `Runtime ${runtime} 的宿主适配器观测记录无效（${issue}），按未验证处理并关闭受控工作区`
      }
    }
  }
  const shapes = new Set(relevant.map((observation) =>
    JSON.stringify([observation.adapterVersion, observation.os, observation.configDigest])))
  if (shapes.size > 1) {
    return {
      ok: false,
      status: 'conflict',
      reason: `Runtime ${runtime} 存在多条相互冲突的宿主适配器观测指纹（${shapes.size} 组），无法确认实际版本/OS/配置；按最窄范围关闭受控工作区`
    }
  }
  const results = new Set(relevant.map((observation) => observation.result))
  if (results.size > 1) {
    return {
      ok: false,
      status: 'conflict',
      reason: `Runtime ${runtime} 的同一适配器指纹同时存在 verified 与 failed/unverified 观测记录，按最窄范围关闭受控工作区`
    }
  }
  const observation = relevant[0]!
  if (observation.result === 'failed') {
    return {
      ok: false,
      status: 'failed',
      reason: observation.reason ?? `Runtime ${runtime} 的宿主适配器观测结果为 failed，不能进入受控工作区`
    }
  }
  if (observation.result === 'unverified') {
    return {
      ok: false,
      status: 'unverified',
      reason: observation.reason ?? `Runtime ${runtime} 的宿主适配器观测结果为 unverified，不能进入受控工作区`
    }
  }
  return { ok: true, observation }
}

/**
 * Pure, injectable workspace-capability decision.
 *
 * Without an observed environment we accept only a single unambiguous
 * verified record for that Runtime (legacy lookup for callers/tests that
 * predate HC-16). With an observed environment, every recorded dimension must
 * match exactly. With `hostObservations` (the wired planning/execution path),
 * an unambiguous verified host observation is required as well: missing,
 * changed, conflicting, failed or unverified observations fail closed.
 */
export function resolveRuntimeAdapterCapability(
  runtimeId: string,
  options: RuntimeAdapterCapabilityOptions = {}
): RuntimeAdapterCapabilityResolution {
  const runtime = String(runtimeId ?? '').trim()
  if (!runtime) return failedResolution(runtime, 'unverified', 'Runtime 标识为空，不能授予受控工作区能力')
  if (NON_WORKSPACE_RUNTIMES.has(runtime)) {
    return {
      runtime,
      supportsWorkspace: false,
      nativeToolIsolation: 'none',
      status: 'not_supported',
      verified: false,
      reason: `${runtime} 不是 Agent 工作区 Runtime，不能进入受控工作区模式`,
      record: null
    }
  }
  const laneObservations = options.hostObservations !== undefined
    ? hostObservationsForLane(options.hostObservations, options.adapterLane)
    : undefined
  // The session lane's registry records are derived from its own observations, so a
  // missing / failed / unverified session verification must report its real reason
  // here, before the generic "no verified adapter record" taken when the registry
  // for the Runtime is empty (e.g. dsh/mcode have no workspace record).
  if (laneObservations && options.adapterLane === 'session') {
    const early = evaluateHostRuntimeObservations(runtime, laneObservations)
    if (!early.ok) return failedResolution(runtime, early.status, early.reason)
  }

  const registry = options.registry ?? DEFAULT_RUNTIME_ADAPTER_REGISTRY
  const records = registry.filter((record) => record.runtime === runtime)
  if (records.length === 0) {
    const dshHint = runtime === 'cli_dsh'
      ? '；HC-09 门槛保留：cli_dsh 的工作区隔离能力尚未验证'
      : ''
    return failedResolution(
      runtime,
      'unverified',
      `Runtime ${runtime} 没有已验证的适配器能力记录，按未验证处理并拒绝受控工作区${dshHint}`
    )
  }

  let observed = options.observed
  if (laneObservations) {
    const evaluation = evaluateHostRuntimeObservations(runtime, laneObservations)
    if (!evaluation.ok) return failedResolution(runtime, evaluation.status, evaluation.reason)
    if (observed && !sameEnvironment(observed, evaluation.observation)) {
      return failedResolution(
        runtime,
        'conflict',
        '调用方声明的适配器环境与宿主 Runtime 观测指纹不一致，按最窄范围关闭受控工作区'
      )
    }
    observed = {
      runtime: evaluation.observation.runtime,
      adapterVersion: evaluation.observation.adapterVersion,
      os: evaluation.observation.os,
      configDigest: evaluation.observation.configDigest
    }
  }
  if (observed) {
    if (observed.runtime !== runtime) {
      return failedResolution(
        runtime,
        'conflict',
        `实际适配器指纹的 Runtime（${observed.runtime}）与授权 Runtime（${runtime}）不一致，拒绝受控工作区`
      )
    }
    const exact = records.filter((record) =>
      record.adapterVersion === observed.adapterVersion &&
      record.os === observed.os &&
      record.configDigest === observed.configDigest
    )
    if (exact.length > 0) {
      const verified = exact.filter((record) => record.result === 'verified')
      if (verified.length === 0) {
        const record = exact[0]!
        return failedResolution(
          runtime,
          record.result === 'failed' ? 'failed' : 'unverified',
          record.reason ?? `适配器验证结果为 ${record.result}，不能进入受控工作区`,
          record
        )
      }
      if (verified.length !== exact.length) {
        return failedResolution(
          runtime,
          'conflict',
          `Runtime ${runtime} 的同一适配器指纹同时存在已验证与失败/未验证记录，按最窄范围关闭受控工作区`
        )
      }
      const signatures = new Set(verified.map(capabilitySignature))
      if (signatures.size > 1) {
        return failedResolution(
          runtime,
          'conflict',
          `Runtime ${runtime} 的同一适配器指纹存在相互冲突的已验证能力记录（${verified.length} 条），按最窄范围关闭受控工作区`
        )
      }
      return resolutionFromVerifiedRecord(runtime, verified[0]!)
    }
    const sameVersion = records.filter((record) => record.adapterVersion === observed.adapterVersion)
    if (sameVersion.length === 0) {
      const verifiedVersions = [...new Set(records.map((record) => record.adapterVersion))]
      return failedResolution(
        runtime,
        'version_mismatch',
        `Runtime ${runtime} 的适配器版本不匹配：已验证版本 ${verifiedVersions.join('、')}，实际 ${observed.adapterVersion}；升级后需重新核验`
      )
    }
    const sameOs = sameVersion.filter((record) => record.os === observed.os)
    if (sameOs.length === 0) {
      return failedResolution(
        runtime,
        'os_mismatch',
        `Runtime ${runtime} 的适配器操作系统不匹配：已验证 ${sameVersion.map((record) => record.os).join('、')}，实际 ${observed.os}`
      )
    }
    const sameConfig = sameOs.filter((record) => record.configDigest === observed.configDigest)
    if (sameConfig.length === 0) {
      return failedResolution(
        runtime,
        'config_mismatch',
        `Runtime ${runtime} 的隔离配置摘要不匹配（配置或安全开关已变化），需重新核验后才能开放受控工作区`
      )
    }
    return failedResolution(
      runtime,
      'conflict',
      `Runtime ${runtime} 的适配器记录无法确定唯一匹配项，按最窄范围关闭受控工作区`
    )
  }

  const verifiedRecords = records.filter((record) => record.result === 'verified')
  if (verifiedRecords.length === 0) {
    const record = records.find((item) => item.result === 'failed') ?? records[0]!
    return failedResolution(
      runtime,
      record.result === 'failed' ? 'failed' : 'unverified',
      record.reason ?? `Runtime ${runtime} 的适配器记录结果为 ${record.result}，不能进入受控工作区`,
      record
    )
  }
  if (records.length > 1) {
    // REL-06 platform coverage: one verified record per supported OS means the
    // legacy no-fingerprint lookup is ambiguous only in the os dimension. Keep
    // the existing admission exactly when every record shares the same version,
    // config digest, result and capability signature (os being the only
    // difference); any other shape stays a conflict. The wired path with an
    // observed fingerprint is unaffected: it still requires one exact record.
    const identicalButOs = new Set(records.map((record) => JSON.stringify([
      record.adapterVersion,
      record.configDigest,
      record.result,
      capabilitySignature(record)
    ])))
    if (verifiedRecords.length === records.length && identicalButOs.size === 1) {
      return resolutionFromVerifiedRecord(runtime, verifiedRecords[0]!)
    }
    return failedResolution(
      runtime,
      'conflict',
      `Runtime ${runtime} 存在多条适配器验证记录，未提供实际版本/配置指纹时无法确认匹配；拒绝扩大受控工作区`
    )
  }
  return resolutionFromVerifiedRecord(runtime, verifiedRecords[0]!)
}

/** Alias used by call sites that think in workspace terms. */
export const resolveRuntimeWorkspaceCapability = resolveRuntimeAdapterCapability
