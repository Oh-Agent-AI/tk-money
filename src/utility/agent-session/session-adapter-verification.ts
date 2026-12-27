/**
 * REL-06: host-side session adapter verification.
 *
 * Before this module nothing in production wrote `host:session-adapter-verification`
 * observations, so the native_session lane could only be admitted through rows
 * inserted by hand. This is the host-only producer, modelled on
 * runtime/codex-workspace-adapter-probe.ts: it starts the SAME driver the session
 * service builds for a task run (runtime resolution, credentials, host MCP config),
 * sends no prompt (no model call, no cost), closes the native session explicitly,
 * confirms the owned process tree exited, and records the outcome against the
 * adapter fingerprint the host expects.
 *
 * What each fingerprint field comes from:
 * - runtime: the bound session-driver runtime (cli_dsh / cli_mcode / cli_agy / cli_codex /
 *   cli_kimi / cli_zcode).
 * - adapterVersion: the driver contract constant (driver-factory.ts), never a CLI
 *   semver; the probe requires the driver's own passport to declare the same value.
 * - os: process.platform.
 * - configDigest: sha256 over the host-side session config that changes what a
 *   native session can do (whether the ADE MCP tool surface is attached, its tool
 *   names including Team tools and workflow-gated bot tools, and ZCode modelSelection).
 *
 * A verified row only says `native_session`: the adapter starts and ends a native
 * session under the production configuration. When that configuration declares the
 * ADE MCP surface (mcpToolNames in configDigest), verified also requires the MCP
 * server to actually be attached and ready after start (no silent fallback to a
 * session without MCP). It never verifies MCP inheritance, tree stop, usage or
 * isolation beyond the probe's own process exit; those stay unverified in the passport.
 *
 * Trust boundary: host code only (planner preflight, task executor, tests). Not an
 * IPC handler, model tool or renderer API; nothing here is read from task text,
 * model output, web pages or user input.
 */
import { createHash } from 'node:crypto'
import type { AdeStore } from '../db/store'
import {
  latestRuntimeAdapterObservation,
  replaceRuntimeAdapterObservations
} from '../db/runtime-adapter-observations'
import {
  HOST_SESSION_ADAPTER_VERIFICATION_SOURCE,
  type RuntimeAdapterObservation,
  type RuntimeAdapterVerificationResult
} from '../../shared/runtime-adapter-capability'
import { hostNativeSessionPolicy } from '../coordinator/host-native-session-policy'
import type { AgentSessionService } from './service'

/** The part of the session service the verification needs; TaskExecutor's port satisfies it. */
export type SessionAdapterVerifiable = Pick<
  AgentSessionService,
  'sessionAdapterFingerprint' | 'verifyAdapter'
>

/** Fixed host source label; never taken from a caller, model, page or renderer. */
export const SESSION_ADAPTER_VERIFICATION_SOURCE = HOST_SESSION_ADAPTER_VERIFICATION_SOURCE

/** A verified handshake is re-run at the next trigger once it is older than this. */
export const SESSION_ADAPTER_VERIFICATION_TTL_MS = 24 * 60 * 60_000
/** A failed/unverified probe is not retried within this window (no probe storm per task). */
export const SESSION_ADAPTER_FAILURE_RETRY_MS = 5 * 60_000

/** The adapter identity a session-adapter verification is recorded against. */
export interface SessionAdapterFingerprint {
  runtime: string
  adapterVersion: string
  os: string
  configDigest: string
}

export interface SessionAdapterProbeStep {
  step: 'passport' | 'start' | 'mcp_attach' | 'respond' | 'plan_mode_readonly' | 'close' | 'process_exit'
  outcome: 'passed' | 'failed'
  detail: string
}

/** Outcome of one real handshake probe (see AgentSessionService.verifyAdapter). */
export interface SessionAdapterProbe {
  runtimeId: string
  /** Adapter version read from the driver's own passport; null when it declared none. */
  adapterVersion: string | null
  /**
   * Whether host ADE MCP is actually attached after start. When the fingerprint/config
   * enables ADE MCP, verified requires this to be true together with hostMcpStatus='ready'
   * (a new/resume retry that fell back to no MCP is failed, never verified).
   */
  mcpAttached: boolean
  /**
   * Driver-reported host MCP attach state after start (Codex verifies via the
   * startup notification / mcpServerStatus/list poll, no prompt); omitted when the
   * driver does not implement the read-only field. Required to be 'ready' for verified
   * whenever the fingerprint/config enables ADE MCP.
   */
  hostMcpStatus?: 'pending' | 'ready' | 'failed' | null
  sessionId: string | null
  started: boolean
  closed: boolean
  processExited: boolean
  ok: boolean
  /** `verified` only when every step passed; `unverified` when host facts and driver disagree. */
  outcome: 'verified' | 'failed' | 'unverified'
  reason: string | null
  steps: SessionAdapterProbeStep[]
}

export type SessionAdapterVerificationStatus =
  | 'verified'
  | 'failed'
  /** A verified row for the current fingerprint is still fresh: nothing to do. */
  | 'current'
  /** A failed/unverified row for the current fingerprint is still fresh: not retried yet. */
  | 'blocked'
  | 'skipped_policy_off'
  | 'not_applicable'

export interface SessionAdapterVerification {
  status: SessionAdapterVerificationStatus
  result: RuntimeAdapterVerificationResult
  reason: string | null
  observation: RuntimeAdapterObservation | null
  probe: SessionAdapterProbe | null
}

/**
 * Canonical content whose sha256 is the session adapter configDigest (no secrets, no paths).
 * `cliResume` only participates when the fingerprint includes ZCode's model selection
 * (model selection changes what a ZCode app-server session can do; field name kept for
 * digest compatibility); omitting it keeps the digest byte-identical for resident ACP /
 * Codex fingerprints. `mcpToolNames` is sorted internally, so caller order never changes
 * the digest.
 */
export function sessionAdapterConfigDigest(input: {
  mcpToolNames: readonly string[] | null
  /** 可选 backend 隔离键：仅候选 sidecar 传入，legacy 缺省保持既有哈希不变 */
  backend?: string
  cliResume?: {
    kind: string
    modelSelection: { providerId: string; modelId: string; reasoningLevel?: string }
  } | null
}): string {
  const payload: Record<string, unknown> = {
    adapter: 'session-handshake/v1',
    adeMcp: input.mcpToolNames === null ? 'none' : [...input.mcpToolNames].sort()
  }
  if (input.backend) payload.backend = input.backend
  if (input.cliResume) payload.cliResume = input.cliResume
  return 'sha256:' + createHash('sha256')
    .update(JSON.stringify(payload), 'utf-8')
    .digest('hex')
}

function sameFingerprint(
  observation: Pick<RuntimeAdapterObservation, 'runtime' | 'adapterVersion' | 'os' | 'configDigest'>,
  expected: SessionAdapterFingerprint
): boolean {
  return (
    observation.runtime === expected.runtime &&
    observation.adapterVersion === expected.adapterVersion &&
    observation.os === expected.os &&
    observation.configDigest === expected.configDigest
  )
}

function ageMs(observation: RuntimeAdapterObservation, now: number): number {
  const verifiedAt = Date.parse(observation.verifiedAt)
  return Number.isFinite(verifiedAt) ? Math.max(0, now - verifiedAt) : Number.POSITIVE_INFINITY
}

/**
 * The newest session-verification row for the expected fingerprint while it still
 * counts: a verified row for SESSION_ADAPTER_VERIFICATION_TTL_MS, a failed/unverified
 * one for SESSION_ADAPTER_FAILURE_RETRY_MS. Null when missing, stale or expired.
 */
export function freshSessionAdapterVerification(
  store: AdeStore,
  expected: SessionAdapterFingerprint,
  now: number = Date.now()
): RuntimeAdapterObservation | null {
  const latest = latestRuntimeAdapterObservation(store, expected.runtime, SESSION_ADAPTER_VERIFICATION_SOURCE)
  if (!latest || !sameFingerprint(latest, expected)) return null
  const ttl = latest.result === 'verified'
    ? SESSION_ADAPTER_VERIFICATION_TTL_MS
    : SESSION_ADAPTER_FAILURE_RETRY_MS
  return ageMs(latest, now) <= ttl ? latest : null
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function probeError(runtimeId: string, error: unknown): SessionAdapterProbe {
  const detail = errorText(error)
  return {
    runtimeId,
    adapterVersion: null,
    mcpAttached: false,
    sessionId: null,
    started: false,
    closed: false,
    processExited: false,
    ok: false,
    outcome: 'failed',
    reason: `会话适配器握手探测异常：${detail}`,
    steps: [{ step: 'start', outcome: 'failed', detail }]
  }
}

/**
 * Run one real handshake probe for the Runtime's session adapter and atomically
 * replace that lane's previous session-verification rows with the outcome. A
 * verified row can only come from a probe that passed every step; every other
 * path records failed/unverified plus a reason so admission stays closed and the
 * reason is visible instead of a bare observation_missing.
 */
export async function verifyAndRecordSessionAdapter(
  service: SessionAdapterVerifiable,
  store: AdeStore,
  runtimeId: string,
  options: { now?: () => number } = {}
): Promise<SessionAdapterVerification> {
  const now = options.now ?? Date.now
  const expected = service.sessionAdapterFingerprint(runtimeId)
  if (!expected) {
    return {
      status: 'not_applicable',
      result: 'unverified',
      reason: `Runtime ${runtimeId} 不是可验证的会话适配器（会话驱动 dsh/mcode/agy/kimi/codex/zcode），没有可握手/可探测的适配器`,
      observation: null,
      probe: null
    }
  }

  const startedAt = now()
  let probe: SessionAdapterProbe
  try {
    probe = await service.verifyAdapter(runtimeId)
  } catch (error) {
    probe = probeError(runtimeId, error)
  }
  const elapsedMs = Math.max(0, now() - startedAt)

  const result: RuntimeAdapterVerificationResult = probe.outcome
  const reason = probe.ok ? null : (probe.reason ?? '会话适配器握手探测未通过')
  // 替换只动本来源的行；返回的是该 Runtime 的全部观测，按来源取回刚写入的那一条
  const observation = replaceRuntimeAdapterObservations(
    store,
    runtimeId,
    [{
      runtime: runtimeId,
      adapterVersion: expected.adapterVersion,
      os: expected.os,
      configDigest: expected.configDigest,
      verifiedAt: new Date(now()).toISOString(),
      result,
      reason,
      source: SESSION_ADAPTER_VERIFICATION_SOURCE
    }],
    { onlySource: SESSION_ADAPTER_VERIFICATION_SOURCE }
  ).find((row) => row.source === SESSION_ADAPTER_VERIFICATION_SOURCE) ?? null

  store.recordActivity({
    actor: 'host',
    action: probe.ok ? 'agent.session_adapter_verified' : 'agent.session_adapter_verification_failed',
    eventType: 'session_adapter_verification',
    decision: probe.ok ? 'allowed' : 'blocked',
    reason,
    metadata: {
      observationId: observation?.id ?? null,
      runtimeId,
      result,
      source: SESSION_ADAPTER_VERIFICATION_SOURCE,
      adapterVersion: expected.adapterVersion,
      driverAdapterVersion: probe.adapterVersion,
      os: expected.os,
      configDigest: expected.configDigest,
      mcpAttached: probe.mcpAttached,
      steps: probe.steps.map((step) => `${step.step}:${step.outcome}:${step.detail.slice(0, 200)}`),
      elapsedMs
    }
  })

  return {
    status: probe.ok ? 'verified' : 'failed',
    result,
    reason,
    observation,
    probe
  }
}

const inFlight = new Map<string, Promise<SessionAdapterVerification>>()

/**
 * Trigger used by the planner preflight and the task executor: make sure a current
 * host verification exists for the Runtime's session adapter before admission reads
 * it. No-op unless the host policy is `when_verified` (or `force`), when the Runtime
 * has no session driver, or while a fresh row for the current fingerprint exists;
 * concurrent callers share one probe per Runtime + config.
 */
export function ensureSessionAdapterVerified(input: {
  /** Any session-service port; one without the verification members is simply not applicable. */
  service: Partial<SessionAdapterVerifiable> | null | undefined
  store: AdeStore
  runtimeId: string
  /** Re-run even when the policy is off or a fresh row exists (explicit re-verify). */
  force?: boolean
  now?: () => number
}): Promise<SessionAdapterVerification> {
  const { store, runtimeId } = input
  const service = input.service ?? null
  const now = input.now ?? Date.now
  const expected = service?.sessionAdapterFingerprint?.(runtimeId) ?? null
  const verifyAdapter = service?.verifyAdapter
  const skip = (status: SessionAdapterVerificationStatus, reason: string): Promise<SessionAdapterVerification> =>
    Promise.resolve({ status, result: 'unverified', reason, observation: null, probe: null })
  if (!service?.sessionAdapterFingerprint || !verifyAdapter || !expected) {
    return skip(
      'not_applicable',
      `Runtime ${runtimeId} 没有可验证的会话适配器（或宿主没有会话服务），无需验证`
    )
  }
  // 方法必须带着服务实例调用（内部读取 mcpEnabled / adeMcp）
  const verifier: SessionAdapterVerifiable = {
    sessionAdapterFingerprint: (id) => service.sessionAdapterFingerprint!(id),
    verifyAdapter: (id, probeOptions) => verifyAdapter.call(service, id, probeOptions)
  }
  if (!input.force && hostNativeSessionPolicy().selection !== 'when_verified') {
    return skip('skipped_policy_off', '宿主原生会话选择开关未启用，不做会话适配器验证')
  }
  if (!input.force) {
    const fresh = freshSessionAdapterVerification(store, expected, now())
    if (fresh) {
      return Promise.resolve({
        status: fresh.result === 'verified' ? 'current' : 'blocked',
        result: fresh.result,
        reason: fresh.reason ?? null,
        observation: fresh,
        probe: null
      })
    }
  }
  const key = `${expected.runtime}@${expected.adapterVersion}@${expected.configDigest}`
  const running = inFlight.get(key)
  if (running) return running
  const task = verifyAndRecordSessionAdapter(verifier, store, runtimeId, { now }).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key)
  })
  inFlight.set(key, task)
  return task
}
