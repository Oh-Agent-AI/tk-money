/**
 * REL-03: host-side capability passport consumption for agent sessions.
 *
 * The driver's capabilityPassport is only a declaration. The effective passport
 * merges host-owned verification evidence (HC-16 runtime adapter observations
 * matched by runtime + adapterVersion + OS + configDigest) and never lets a
 * driver self-promote a claim to verified. A host record for a different
 * adapter version (e.g. Codex cli-runner vs app-server session) is not borrowed.
 */

import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import {
  agentCapabilityClaimsFromAdapterRecord,
  createAgentCapabilitySnapshot,
  createAgentDriverCapabilitySnapshot,
  resolveAgentCapability,
  type AgentCapabilityClaim,
  type AgentCapabilityKey,
  type AgentDriverCapabilityClaim
} from '../../shared/agent-capabilities'
import {
  HOST_SESSION_ADAPTER_VERIFICATION_SOURCE,
  resolveRuntimeAdapterCapability,
  type RuntimeAdapterCapabilityOptions
} from '../../shared/runtime-adapter-capability'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import type { AdeStore } from '../db/store'

export interface ResolvedSessionCapability {
  passport: AgentCapabilitySnapshot | null
  runtimeMismatch: string | null
  hostEvidenceApplied: boolean
}

/**
 * Resolve the effective passport for a session driver. Missing driver passport
 * fails closed (null: callers treat all capabilities as unverified). A passport
 * declaring a different runtimeId is a hard mismatch.
 */
export function resolveSessionCapabilityPassport(
  store: AdeStore | null,
  runtimeId: string,
  driverPassport: AgentCapabilitySnapshot | undefined | null,
  capabilityOptions?: RuntimeAdapterCapabilityOptions
): ResolvedSessionCapability {
  if (!driverPassport) {
    return { passport: null, runtimeMismatch: null, hostEvidenceApplied: false }
  }
  if (driverPassport.runtimeId !== runtimeId) {
    return {
      passport: null,
      runtimeMismatch: '驱动能力护照运行时 ' + driverPassport.runtimeId + ' 与会话运行时 ' + runtimeId + ' 不一致，拒绝启动',
      hostEvidenceApplied: false
    }
  }
  // Re-normalize and downgrade anything the driver claims as verified: only host
  // records may produce verified claims.
  const driverClaims: AgentDriverCapabilityClaim[] = driverPassport.claims.map((claim) => ({
    key: claim.key,
    state: claim.state === 'unsupported' ? 'unsupported' : 'unverified',
    ...(claim.scope ? { scope: claim.scope } : {}),
    ...(claim.evidenceRef ? { evidenceRef: claim.evidenceRef } : {})
  }))
  const base = createAgentDriverCapabilitySnapshot({
    runtimeId,
    adapterVersion: driverPassport.adapterVersion,
    ...(driverPassport.os ? { os: driverPassport.os } : {}),
    ...(driverPassport.configDigest ? { configDigest: driverPassport.configDigest } : {}),
    claims: driverClaims
  })

  let hostClaims: AgentCapabilityClaim[] = []
  let hostEvidenceApplied = false
  if (store) {
    const options =
      capabilityOptions ??
      hostRuntimeAdapterCapabilityOptions(store, runtimeId)
    // Only host rows for the adapter version this driver declares can apply. A verified
    // adapter with another version on the same Runtime (cli_codex: the host-tools
    // workspace adapter vs the app-server session adapter) is never borrowed, and it
    // must not turn this lookup into a fingerprint conflict either. What is left belongs
    // to one adapter, so it is read in that adapter's own lane: the session lane when
    // the rows are the host's session-adapter verification, the workspace lane otherwise.
    const sameVersion = (options.hostObservations ?? []).filter(
      (entry) => entry && typeof entry === 'object' && entry.adapterVersion === driverPassport.adapterVersion
    )
    const scopedOptions: RuntimeAdapterCapabilityOptions =
      sameVersion.some((entry) => entry.source === HOST_SESSION_ADAPTER_VERIFICATION_SOURCE)
        ? { ...options, hostObservations: sameVersion, adapterLane: 'session' }
        : options.hostObservations
          ? { ...options, hostObservations: sameVersion }
          : options
    const resolution = resolveRuntimeAdapterCapability(runtimeId, scopedOptions)
    if (
      resolution.verified &&
      resolution.record &&
      resolution.record.adapterVersion === driverPassport.adapterVersion
    ) {
      hostClaims = agentCapabilityClaimsFromAdapterRecord(resolution.record)
      hostEvidenceApplied = true
    }
  }

  if (!hostEvidenceApplied) {
    return { passport: base, runtimeMismatch: null, hostEvidenceApplied: false }
  }
  const merged = new Map<AgentCapabilityKey, AgentCapabilityClaim>()
  for (const claim of base.claims) merged.set(claim.key, claim)
  for (const claim of hostClaims) merged.set(claim.key, claim)
  const passport = createAgentCapabilitySnapshot({
    runtimeId,
    adapterVersion: driverPassport.adapterVersion,
    ...(driverPassport.os ? { os: driverPassport.os } : {}),
    ...(driverPassport.configDigest ? { configDigest: driverPassport.configDigest } : {}),
    claims: [...merged.values()]
  })
  return { passport, runtimeMismatch: null, hostEvidenceApplied: true }
}

/**
 * Mechanical turn-cancel switch stays compatible with existing working root
 * cancel, but a driver passport declaring cancel.turn unsupported is respected
 * (fail closed) instead of pretending cancellation succeeded.
 */
export function sessionSupportsTurnCancel(
  mechanicalFlag: boolean | undefined,
  passport: AgentCapabilitySnapshot | null | undefined
): boolean {
  if (mechanicalFlag !== true) return false
  if (!passport) return true
  const resolution = resolveAgentCapability(passport, 'cancel.turn')
  if (resolution.state === 'unsupported') return false
  return true
}
