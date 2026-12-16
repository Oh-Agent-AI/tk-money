/**
 * HC-16: structured Runtime adapter capability records.
 *
 * Workspace access used to be granted by the literal Runtime id string
 * (`cli_codex`). This module replaces that name check with a small, testable
 * record lookup: the host must have a verified adapter record matching the
 * Runtime, adapter version, OS and isolation configuration digest. Missing,
 * failed, mismatched or conflicting records fail closed (no workspace tools)
 * and carry a human-readable reason.
 *
 * Wiring scope: workspaceRuntimeCapability/workspaceRuntimeGapReason accept
 * `options.observed` (and an injected `registry`). Current planner/admission
 * call sites pass runtimeId only because no persisted live adapter fingerprint
 * is available there yet; they therefore admit the single unambiguous default
 * verified Codex record. Passing an observed fingerprint narrows immediately
 * on version/OS/config mismatch. Persisting detected CLI versions and wiring
 * them into `observed` remains follow-up work; cli-runner's per-Run isolation
 * probe still runs before every workspace execution.
 *
 * Keep this file free of Node built-ins: planner/renderer bundles import it.
 */

export type RuntimeIsolationMode = 'allowlist' | 'none' | 'unverified'

export type RuntimeAdapterVerificationResult = 'verified' | 'failed' | 'unverified'

export interface RuntimeAdapterCapabilities {
  supportsWorkspace: boolean
  nativeToolIsolation: RuntimeIsolationMode
}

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

export type RuntimeAdapterCapabilityStatus =
  | 'verified'
  | 'not_supported'
  | 'unverified'
  | 'failed'
  | 'version_mismatch'
  | 'os_mismatch'
  | 'config_mismatch'
  | 'conflict'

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
}

/**
 * Baseline record for the existing host-tools-only Codex path. It preserves
 * the already-documented allowlist capability, but now records the adapter
 * contract version, OS and isolation config summary so a future version or
 * config change is a visible mismatch instead of silently inheriting trust.
 *
 * The per-run Codex isolation probe in cli-runner.ts still runs before every
 * workspace execution; this record is the planning/admission gate.
 */
export const VERIFIED_CODEX_WORKSPACE_ADAPTER: RuntimeAdapterCapabilityRecord = Object.freeze({
  runtime: 'cli_codex',
  adapterVersion: 'codex-host-tools-allowlist/v1',
  os: 'win32',
  configDigest: 'host-tools-only;ignore-user-config;ignore-rules;ephemeral;web_search=disabled;mcp_servers={};native-features-disabled/v1',
  capabilities: Object.freeze({
    supportsWorkspace: true,
    nativeToolIsolation: 'allowlist' as const
  }),
  verifiedAt: '2026-12-16T00:00:00.000Z',
  result: 'verified' as const,
  evidence: 'cli-runner.ts CODEX_HOST_TOOL_EXEC_ARGS + probeCodexWorkspaceToolIsolation (existing verified Codex allowlist path)'
})

export const DEFAULT_RUNTIME_ADAPTER_REGISTRY: RuntimeAdapterRegistry = Object.freeze([
  VERIFIED_CODEX_WORKSPACE_ADAPTER
])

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
    record.capabilities.nativeToolIsolation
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

/**
 * Pure, injectable workspace-capability decision.
 *
 * Without an observed environment we accept only a single unambiguous
 * verified record for that Runtime (the existing planner/confirmation path has
 * no adapter fingerprint yet). With an observed environment, every recorded
 * dimension must match exactly; a changed version/OS/config is rejected with
 * an explanatory status instead of being treated like the verified version.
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

  const observed = options.observed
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
      return failedResolution(
        runtime,
        'version_mismatch',
        `Runtime ${runtime} 的适配器版本不匹配：已验证版本 ${records.map((record) => record.adapterVersion).join('、')}，实际 ${observed.adapterVersion}；升级后需重新核验`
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
