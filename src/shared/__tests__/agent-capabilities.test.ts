import { describe, expect, it } from 'vitest'
import {
  AGENT_CAPABILITY_KEYS,
  agentCapabilityClaimsFromAdapterRecord,
  agentCapabilitySnapshotFromAdapterRecord,
  createAgentCapabilitySnapshot,
  createAgentDriverCapabilitySnapshot,
  isAgentCapabilityKey,
  isAgentCapabilityVerified,
  normalizeAgentCapabilityClaims,
  resolveAgentCapability,
  verifiedAgentCapabilityKeys,
  type AgentCapabilityClaim,
  type AgentCapabilitySnapshot
} from '../agent-capabilities'
import {
  VERIFIED_CODEX_WORKSPACE_ADAPTER,
  type RuntimeAdapterCapabilityRecord
} from '../runtime-adapter-capability'

const IDENTITY = { runtimeId: 'cli_test', adapterVersion: 'adapter/v1' }

function snapshotOf(claims: AgentCapabilityClaim[]): AgentCapabilitySnapshot {
  return createAgentCapabilitySnapshot({ ...IDENTITY, claims })
}

function stateOf(snapshot: AgentCapabilitySnapshot | undefined, key: string): string {
  return resolveAgentCapability(snapshot, key as never).state
}

describe('SPEC V0.1 shared agent capability passport', () => {
  it('defines every EQ-03 capability key exactly once, in canonical order', () => {
    expect([...AGENT_CAPABILITY_KEYS]).toEqual([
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
    ])
    expect(new Set(AGENT_CAPABILITY_KEYS).size).toBe(AGENT_CAPABILITY_KEYS.length)
    expect(isAgentCapabilityKey('tools.workspace')).toBe(true)
    expect(isAgentCapabilityKey('made.up')).toBe(false)
  })

  it('fills missing capabilities as explicit unverified claims (fail closed)', () => {
    const empty = snapshotOf([])
    expect(empty.claims).toHaveLength(AGENT_CAPABILITY_KEYS.length)
    expect(empty.claims.map((claim) => claim.key)).toEqual([...AGENT_CAPABILITY_KEYS])
    expect(empty.claims.every((claim) => claim.state === 'unverified')).toBe(true)
    expect(verifiedAgentCapabilityKeys(empty)).toEqual([])

    const missing = resolveAgentCapability(snapshotOf([]), 'native_session')
    expect(missing).toMatchObject({
      key: 'native_session',
      state: 'unverified',
      verified: false
    })
    expect(missing.claim).toEqual({ key: 'native_session', state: 'unverified' })
    expect(missing.reason).toContain('尚未经过宿主验证')

    const rawMissing = resolveAgentCapability({ ...IDENTITY, claims: [] }, 'native_session')
    expect(rawMissing).toMatchObject({
      key: 'native_session',
      state: 'unverified',
      verified: false,
      claim: null
    })
    expect(rawMissing.reason).toContain('没有声明')

    const noSnapshot = resolveAgentCapability(undefined, 'native_session')
    expect(noSnapshot).toMatchObject({ state: 'unverified', verified: false, claim: null })
    expect(isAgentCapabilityVerified(undefined, 'native_session')).toBe(false)

    // An unnormalized snapshot missing the key also fails closed.
    expect(
      resolveAgentCapability({ ...IDENTITY, claims: [] }, 'native_session')
    ).toMatchObject({ state: 'unverified', verified: false, claim: null })

    const unknown = resolveAgentCapability(empty, 'not.a.key' as never)
    expect(unknown).toMatchObject({ state: 'unverified', verified: false })
  })

  it('only treats verified claims with a host-checkable evidenceRef as usable', () => {
    const verified = snapshotOf([
      { key: 'events.stream', state: 'verified', evidenceRef: 'host:test/events-1' },
      { key: 'cancel.descendants', state: 'unsupported' }
    ])
    const ok = resolveAgentCapability(verified, 'events.stream')
    expect(ok).toMatchObject({ state: 'verified', verified: true, reason: null })
    expect(ok.claim?.evidenceRef).toBe('host:test/events-1')
    expect(isAgentCapabilityVerified(verified, 'events.stream')).toBe(true)

    const unsupported = resolveAgentCapability(verified, 'cancel.descendants')
    expect(unsupported).toMatchObject({ state: 'unsupported', verified: false })
    expect(unsupported.reason).toContain('不受支持')
    expect(verifiedAgentCapabilityKeys(verified)).toEqual(['events.stream'])

    const rawBlankEvidence: AgentCapabilitySnapshot = {
      ...IDENTITY,
      claims: [{ key: 'events.stream', state: 'verified', evidenceRef: '   ' }]
    }
    expect(resolveAgentCapability(rawBlankEvidence, 'events.stream')).toMatchObject({
      state: 'unverified',
      verified: false
    })
    expect(resolveAgentCapability(rawBlankEvidence, 'events.stream').reason).toContain(
      'evidenceRef'
    )

    const normalized = normalizeAgentCapabilityClaims([
      { key: 'events.stream', state: 'verified' }
    ])
    expect(normalized.find((claim) => claim.key === 'events.stream')).toEqual({
      key: 'events.stream',
      state: 'unverified'
    })
  })

  it('fails closed when the same capability has conflicting or duplicate claims', () => {
    const conflicting: AgentCapabilityClaim[] = [
      { key: 'events.stream', state: 'verified', evidenceRef: 'host:test/a' },
      { key: 'events.stream', state: 'unsupported' }
    ]
    const snapshot: AgentCapabilitySnapshot = { ...IDENTITY, claims: conflicting }
    expect(resolveAgentCapability(snapshot, 'events.stream')).toMatchObject({
      state: 'unverified',
      verified: false,
      claim: null
    })
    expect(resolveAgentCapability(snapshot, 'events.stream').reason).toContain('多条声明')
    expect(stateOf(snapshotOf(conflicting), 'events.stream')).toBe('unverified')

    // Even two verified claims for one key are ambiguous until a host narrows them.
    const duplicated = snapshotOf([
      { key: 'events.stream', state: 'verified', evidenceRef: 'host:test/a' },
      { key: 'events.stream', state: 'verified', evidenceRef: 'host:test/a' }
    ])
    expect(isAgentCapabilityVerified(duplicated, 'events.stream')).toBe(false)
  })

  it('never lets a driver self-declaration promote anything to verified', () => {
    const declared = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_test',
      adapterVersion: 'driver/v1',
      claims: [
        { key: 'events.stream', state: 'unverified' },
        { key: 'usage.tree', state: 'unsupported' }
      ]
    })
    expect(stateOf(declared, 'events.stream')).toBe('unverified')
    expect(stateOf(declared, 'usage.tree')).toBe('unsupported')
    expect(stateOf(declared, 'native_session')).toBe('unverified')
    expect(verifiedAgentCapabilityKeys(declared)).toEqual([])

    // Runtime defense in depth: even a cast/forged declaration is downgraded.
    const forged = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_test',
      adapterVersion: 'driver/v1',
      claims: [
        {
          key: 'events.stream',
          state: 'verified' as never,
          evidenceRef: 'host:test/forged'
        }
      ]
    })
    expect(resolveAgentCapability(forged, 'events.stream')).toMatchObject({
      state: 'unverified',
      verified: false
    })
  })

  it('maps the existing HC-16 record to one verified tools.workspace claim and nothing more', () => {
    const claims = agentCapabilityClaimsFromAdapterRecord(VERIFIED_CODEX_WORKSPACE_ADAPTER)
    expect(claims).toEqual([
      expect.objectContaining({
        key: 'tools.workspace',
        state: 'verified',
        scope: 'allowlist'
      })
    ])
    const evidenceRef = claims[0]!.evidenceRef ?? ''
    expect(evidenceRef).toMatch(/^host:hc16:/)
    expect(evidenceRef).toContain(VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime)
    expect(evidenceRef).toContain(VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion)
    expect(evidenceRef).toContain(VERIFIED_CODEX_WORKSPACE_ADAPTER.os)
    expect(evidenceRef).toContain(VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest)
    expect(evidenceRef).toContain(VERIFIED_CODEX_WORKSPACE_ADAPTER.verifiedAt)

    const snapshot = agentCapabilitySnapshotFromAdapterRecord(VERIFIED_CODEX_WORKSPACE_ADAPTER)
    expect(snapshot).toMatchObject({
      runtimeId: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
      adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
      os: VERIFIED_CODEX_WORKSPACE_ADAPTER.os,
      configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest
    })
    expect(resolveAgentCapability(snapshot, 'tools.workspace')).toMatchObject({
      state: 'verified',
      verified: true,
      claim: { scope: 'allowlist' }
    })
    // HC-16 verifies workspace isolation only; it says nothing about other capabilities
    // and must not be reused across different runtime ids.
    expect(verifiedAgentCapabilityKeys(snapshot)).toEqual(['tools.workspace'])
    expect(isAgentCapabilityVerified(snapshot, 'native_session')).toBe(false)
    expect(isAgentCapabilityVerified(snapshot, 'events.stream')).toBe(false)
  })

  it('does not verify failed, unverified or non-allowlist HC-16 records', () => {
    const base: RuntimeAdapterCapabilityRecord = {
      runtime: 'cli_test',
      adapterVersion: 'adapter/v1',
      os: 'win32',
      configDigest: 'config-a',
      capabilities: { supportsWorkspace: true, nativeToolIsolation: 'allowlist' },
      verifiedAt: '2026-12-16T00:00:00.000Z',
      result: 'verified'
    }
    expect(agentCapabilityClaimsFromAdapterRecord(base)[0]).toMatchObject({
      state: 'verified'
    })

    for (const result of ['failed', 'unverified'] as const) {
      const claims = agentCapabilityClaimsFromAdapterRecord({ ...base, result })
      expect(claims[0]).toMatchObject({ key: 'tools.workspace', state: 'unverified' })
      expect(claims[0]!.evidenceRef).toBeUndefined()
    }

    const noIsolation = agentCapabilityClaimsFromAdapterRecord({
      ...base,
      capabilities: { supportsWorkspace: false, nativeToolIsolation: 'none' }
    })
    expect(noIsolation[0]).toMatchObject({ key: 'tools.workspace', state: 'unsupported' })

    const unverifiedIsolation = agentCapabilityClaimsFromAdapterRecord({
      ...base,
      capabilities: { supportsWorkspace: false, nativeToolIsolation: 'unverified' }
    })
    expect(unverifiedIsolation[0]).toMatchObject({
      key: 'tools.workspace',
      state: 'unverified'
    })

    const allowlistClaimWithoutSupport = agentCapabilityClaimsFromAdapterRecord({
      ...base,
      capabilities: { supportsWorkspace: false, nativeToolIsolation: 'allowlist' }
    })
    expect(allowlistClaimWithoutSupport[0]).toMatchObject({
      key: 'tools.workspace',
      state: 'unverified'
    })
  })
})
