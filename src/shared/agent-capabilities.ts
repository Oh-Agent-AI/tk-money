/**
 * SPEC V0.1 EQ-03 / §4.1: Agent capability passport (shared contract).
 *
 * Keep this file free of Node built-ins: planner/renderer bundles import it too.
 *
 * Three layers must not be conflated:
 * 1. `AgentSessionHandle.capabilities` ({ streams, structuredOutput }) is the
 *    legacy driver self-report kept for existing callers. It is not admission
 *    evidence.
 * 2. A driver's `capabilityPassport` is a declaration: its claims may only say
 *    `unverified` or `unsupported`. Having a code path never makes a claim
 *    `verified`.
 * 3. `verified` claims come only from host-owned verification records, such as
 *    an HC-16 `RuntimeAdapterCapabilityRecord` matched by the host against the
 *    observed runtime/adapterVersion/os/configDigest. See
 *    `agentCapabilityClaimsFromAdapterRecord`.
 *
 * Missing claims, conflicting claims and `verified` claims without a
 * host-checkable `evidenceRef` all resolve to `unverified` (fail closed).
 */

import type { RuntimeAdapterCapabilityRecord } from './runtime-adapter-capability'

/** Capability keys from the SPEC (EQ-03 / §4.1). Order is the canonical display order. */
export const AGENT_CAPABILITY_KEYS = [
  'structured_output',
  'native_session',
  'session.resume',
  'events.stream',
  'cancel.turn',
  'cancel.descendants',
  'usage.turn',
  'usage.tree',
  'usage.cost',
  'mcp.stdio',
  'mcp.http',
  'tools.workspace',
  'attachments.image'
] as const

export type AgentCapabilityKey = (typeof AGENT_CAPABILITY_KEYS)[number]

export type AgentCapabilityState = 'verified' | 'unverified' | 'unsupported'

/** What a driver may declare by itself: it can never promote a capability to verified. */
export type AgentDriverCapabilityState = Exclude<AgentCapabilityState, 'verified'>

export interface AgentCapabilityClaim {
  key: AgentCapabilityKey
  state: AgentCapabilityState
  /** Narrows what was verified, e.g. `allowlist` for tools.workspace, or a usage/isolation scope. */
  scope?: string
  /** Host-checkable verification/test evidence reference (required for `verified`). */
  evidenceRef?: string
}

/** Self-declared claim exposed by a driver. `verified` is intentionally not assignable. */
export interface AgentDriverCapabilityClaim extends Omit<AgentCapabilityClaim, 'state'> {
  state: AgentDriverCapabilityState
}

/**
 * A versioned capability snapshot for one Runtime/driver adapter.
 *
 * `adapterVersion` is the host adapter contract version, not the Agent CLI
 * semver. `os` / `configDigest` are filled when the snapshot comes from a
 * host verification record for a concrete fingerprint.
 */
export interface AgentCapabilitySnapshot {
  runtimeId: string
  adapterVersion: string
  os?: string
  configDigest?: string
  claims: readonly AgentCapabilityClaim[]
}

/** Alias matching SPEC §4.1 wording. */
export type AgentCapabilityPassport = AgentCapabilitySnapshot

export interface AgentCapabilitySnapshotInput {
  runtimeId: string
  adapterVersion: string
  os?: string
  configDigest?: string
  claims: readonly AgentCapabilityClaim[]
}

export interface AgentDriverCapabilitySnapshotInput {
  runtimeId: string
  adapterVersion: string
  os?: string
  configDigest?: string
  claims: readonly AgentDriverCapabilityClaim[]
}

export interface AgentCapabilityResolution {
  key: AgentCapabilityKey
  state: AgentCapabilityState
  /** True only for a `verified` claim backed by a host-checkable evidenceRef. */
  verified: boolean
  claim: AgentCapabilityClaim | null
  /** Human-readable explanation; null only for a usable verified claim. */
  reason: string | null
}

export function isAgentCapabilityKey(value: unknown): value is AgentCapabilityKey {
  return typeof value === 'string' && (AGENT_CAPABILITY_KEYS as readonly string[]).includes(value)
}

function hasEvidenceRef(claim: AgentCapabilityClaim): boolean {
  return typeof claim.evidenceRef === 'string' && claim.evidenceRef.trim().length > 0
}

function copyClaim(claim: AgentCapabilityClaim): AgentCapabilityClaim {
  return {
    key: claim.key,
    state: claim.state,
    ...(claim.scope ? { scope: claim.scope } : {}),
    ...(claim.evidenceRef ? { evidenceRef: claim.evidenceRef } : {})
  }
}

/**
 * Pure normalization: one claim for every SPEC key in canonical order. Missing
 * keys become `unverified`; duplicate/conflicting claims become `unverified`;
 * an unbacked `verified` claim also becomes `unverified`.
 */
export function normalizeAgentCapabilityClaims(
  claims: readonly AgentCapabilityClaim[]
): AgentCapabilityClaim[] {
  const grouped = new Map<AgentCapabilityKey, AgentCapabilityClaim[]>()
  for (const raw of claims ?? []) {
    if (!raw || typeof raw !== 'object' || !isAgentCapabilityKey(raw.key)) continue
    const list = grouped.get(raw.key) ?? []
    list.push(raw)
    grouped.set(raw.key, list)
  }
  return AGENT_CAPABILITY_KEYS.map((key): AgentCapabilityClaim => {
    const matches = grouped.get(key) ?? []
    if (matches.length !== 1) return { key, state: 'unverified' }
    const claim = matches[0]!
    if (
      claim.state !== 'verified' &&
      claim.state !== 'unverified' &&
      claim.state !== 'unsupported'
    ) {
      return { key, state: 'unverified' }
    }
    if (claim.state === 'verified' && !hasEvidenceRef(claim)) {
      return { key, state: 'unverified' }
    }
    return copyClaim(claim)
  })
}

/** Builds a normalized snapshot from claims (driver declarations or host records). */
export function createAgentCapabilitySnapshot(
  input: AgentCapabilitySnapshotInput
): AgentCapabilitySnapshot {
  return {
    runtimeId: input.runtimeId,
    adapterVersion: input.adapterVersion,
    ...(input.os ? { os: input.os } : {}),
    ...(input.configDigest ? { configDigest: input.configDigest } : {}),
    claims: normalizeAgentCapabilityClaims(input.claims)
  }
}

/**
 * Builds the snapshot a driver exposes as its own declaration. Claims claiming
 * `verified` at runtime are downgraded to `unverified`: only host records may
 * verify capabilities.
 */
export function createAgentDriverCapabilitySnapshot(
  input: AgentDriverCapabilitySnapshotInput
): AgentCapabilitySnapshot {
  return createAgentCapabilitySnapshot({
    runtimeId: input.runtimeId,
    adapterVersion: input.adapterVersion,
    ...(input.os ? { os: input.os } : {}),
    ...(input.configDigest ? { configDigest: input.configDigest } : {}),
    claims: input.claims.map((claim) =>
      claim.state === 'unverified' || claim.state === 'unsupported'
        ? claim
        : { key: claim.key, state: 'unverified' as const }
    )
  })
}

/**
 * Pure, fail-closed query. A missing snapshot/claim, duplicate claims, an
 * unknown key or a `verified` claim without evidenceRef resolves to
 * `unverified` with `verified: false`; callers must not fall back to
 * `RuntimeInfo` flags or the legacy booleans for admission.
 */
export function resolveAgentCapability(
  snapshot: AgentCapabilitySnapshot | null | undefined,
  key: AgentCapabilityKey
): AgentCapabilityResolution {
  if (!isAgentCapabilityKey(key)) {
    return {
      key,
      state: 'unverified',
      verified: false,
      claim: null,
      reason: `未知能力键 ${String(key)}，按未验证处理`
    }
  }
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.claims)) {
    return {
      key,
      state: 'unverified',
      verified: false,
      claim: null,
      reason: `没有 ${key} 的能力快照，按未验证处理`
    }
  }
  const matches = snapshot.claims.filter((claim) => claim && claim.key === key)
  if (matches.length === 0) {
    return {
      key,
      state: 'unverified',
      verified: false,
      claim: null,
      reason: `能力快照没有声明 ${key}，按未验证处理`
    }
  }
  if (matches.length > 1) {
    return {
      key,
      state: 'unverified',
      verified: false,
      claim: null,
      reason: `能力快照对 ${key} 有多条声明，无法确认，按未验证处理`
    }
  }
  const claim = matches[0]!
  if (claim.state === 'verified') {
    if (!hasEvidenceRef(claim)) {
      return {
        key,
        state: 'unverified',
        verified: false,
        claim,
        reason: `能力 ${key} 标记为 verified 但没有宿主可核对的 evidenceRef，按未验证处理`
      }
    }
    return { key, state: 'verified', verified: true, claim, reason: null }
  }
  if (claim.state === 'unsupported') {
    return {
      key,
      state: 'unsupported',
      verified: false,
      claim,
      reason: `能力 ${key} 不受支持`
    }
  }
  return {
    key,
    state: 'unverified',
    verified: false,
    claim,
    reason: `能力 ${key} 尚未经过宿主验证`
  }
}

export function isAgentCapabilityVerified(
  snapshot: AgentCapabilitySnapshot | null | undefined,
  key: AgentCapabilityKey
): boolean {
  return resolveAgentCapability(snapshot, key).verified
}

export function agentCapabilityClaimOf(
  snapshot: AgentCapabilitySnapshot | null | undefined,
  key: AgentCapabilityKey
): AgentCapabilityClaim | null {
  return resolveAgentCapability(snapshot, key).claim
}

/** Only verified keys, in canonical order. */
export function verifiedAgentCapabilityKeys(
  snapshot: AgentCapabilitySnapshot | null | undefined
): AgentCapabilityKey[] {
  return AGENT_CAPABILITY_KEYS.filter((key) => isAgentCapabilityVerified(snapshot, key))
}

/** Stable host-owned reference for one HC-16 verification record fingerprint. */
export function adapterRecordEvidenceRef(record: RuntimeAdapterCapabilityRecord): string {
  return `host:hc16:${record.runtime}:${record.adapterVersion}:${record.os}:${record.configDigest}:${record.verifiedAt}`
}

/**
 * Maps an existing HC-16 record to capability claims. This is the only
 * `verified` source shipped by this P0 change: the host must have matched the
 * record's fingerprint first (see resolveRuntimeAdapterCapability). A record
 * that is failed/unverified, or whose verification result does not admit the
 * allowlist workspace adapter, never produces a verified claim.
 */
export function agentCapabilityClaimsFromAdapterRecord(
  record: RuntimeAdapterCapabilityRecord
): AgentCapabilityClaim[] {
  const scope = record.capabilities.nativeToolIsolation
  const nativeSession = record.capabilities.nativeSession
  const claims: AgentCapabilityClaim[] = []
  if (record.result !== 'verified') {
    claims.push({ key: 'tools.workspace', state: 'unverified', scope })
    if (nativeSession !== undefined) {
      claims.push({
        key: 'native_session',
        state: nativeSession === true ? 'unverified' : 'unsupported'
      })
    }
    return claims
  }
  if (record.capabilities.supportsWorkspace === true && scope === 'allowlist') {
    claims.push({
      key: 'tools.workspace',
      state: 'verified',
      scope: 'allowlist',
      evidenceRef: adapterRecordEvidenceRef(record)
    })
  } else if (record.capabilities.supportsWorkspace === false && scope === 'none') {
    claims.push({ key: 'tools.workspace', state: 'unsupported', scope })
  } else {
    claims.push({ key: 'tools.workspace', state: 'unverified', scope })
  }
  // REL-06: only an explicit host verification record field may produce a
  // verified native_session claim. Records predating REL-06 (field undefined)
  // keep every other capability unverified via normalization.
  if (nativeSession !== undefined) {
    if (nativeSession === true) {
      claims.push({
        key: 'native_session',
        state: 'verified',
        evidenceRef: adapterRecordEvidenceRef(record)
      })
    } else {
      claims.push({ key: 'native_session', state: 'unsupported' })
    }
  }
  return claims
}

/** Snapshot view of one HC-16 record, with every other capability explicitly unverified. */
export function agentCapabilitySnapshotFromAdapterRecord(
  record: RuntimeAdapterCapabilityRecord
): AgentCapabilitySnapshot {
  return createAgentCapabilitySnapshot({
    runtimeId: record.runtime,
    adapterVersion: record.adapterVersion,
    os: record.os,
    configDigest: record.configDigest,
    claims: agentCapabilityClaimsFromAdapterRecord(record)
  })
}
