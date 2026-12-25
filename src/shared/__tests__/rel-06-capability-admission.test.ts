import { describe, expect, it } from 'vitest'
import {
  agentCapabilityClaimsFromAdapterRecord,
  agentCapabilitySnapshotFromAdapterRecord,
  createAgentDriverCapabilitySnapshot,
  isAgentCapabilityVerified,
  resolveAgentCapability
} from '../agent-capabilities'
import {
  classifyExecution,
  executionRequiredCapabilityKeys,
  genericDocumentExecution,
  nativeSessionRuntimeCapability,
  nativeSessionRuntimeGapReason,
  workspaceRuntimeCapability
} from '../execution'
import {
  executionRequiresNativeSession,
  selectHostExecutionRuntimeMode
} from '../execution-routing'
import {
  VERIFIED_CODEX_WORKSPACE_ADAPTER,
  type RuntimeAdapterCapabilityOptions,
  type RuntimeAdapterCapabilityRecord,
  type RuntimeAdapterObservation
} from '../runtime-adapter-capability'

const SESSION_RECORD: RuntimeAdapterCapabilityRecord = {
  runtime: 'cli_codex',
  adapterVersion: 'codex-app-server-session/v1',
  os: 'win32',
  configDigest: 'sha256:native-session-config-a',
  capabilities: { supportsWorkspace: false, nativeToolIsolation: 'none', nativeSession: true },
  verifiedAt: '2026-12-18T00:00:00.000Z',
  result: 'verified',
  evidence: 'host session adapter verification fixture'
}

function sessionObservation(overrides: Partial<RuntimeAdapterObservation> = {}): RuntimeAdapterObservation {
  return {
    runtime: SESSION_RECORD.runtime,
    adapterVersion: SESSION_RECORD.adapterVersion,
    os: SESSION_RECORD.os,
    configDigest: SESSION_RECORD.configDigest,
    verifiedAt: SESSION_RECORD.verifiedAt,
    result: 'verified',
    source: 'host:session-adapter-verification',
    ...overrides
  }
}

function verifiedSessionOptions(): RuntimeAdapterCapabilityOptions {
  return { hostObservations: [sessionObservation()], registry: [SESSION_RECORD] }
}

const BROWSER_EXECUTION = {
  ...genericDocumentExecution([]),
  browserResearch: { allowedOrigins: ['https://example.com'] }
}

describe('REL-06 capability passport consumption for native_session admission', () => {
  it('maps native_session only from an explicit host record field and never from failed records', () => {
    const verified = agentCapabilityClaimsFromAdapterRecord(SESSION_RECORD)
    expect(verified).toEqual([
      expect.objectContaining({ key: 'tools.workspace', state: 'unsupported' }),
      expect.objectContaining({ key: 'native_session', state: 'verified' })
    ])
    expect(verified[1]!.evidenceRef).toMatch(/^host:hc16:/)

    const legacy = agentCapabilityClaimsFromAdapterRecord(VERIFIED_CODEX_WORKSPACE_ADAPTER)
    expect(legacy.map((claim) => claim.key)).toEqual(['tools.workspace'])
    expect(
      isAgentCapabilityVerified(agentCapabilitySnapshotFromAdapterRecord(VERIFIED_CODEX_WORKSPACE_ADAPTER), 'native_session')
    ).toBe(false)

    for (const result of ['failed', 'unverified'] as const) {
      const claims = agentCapabilityClaimsFromAdapterRecord({ ...SESSION_RECORD, result })
      expect(claims.find((claim) => claim.key === 'native_session')).toMatchObject({
        state: 'unverified'
      })
      expect(claims.find((claim) => claim.key === 'native_session')?.evidenceRef).toBeUndefined()
    }

    const unsupported = agentCapabilityClaimsFromAdapterRecord({
      ...SESSION_RECORD,
      capabilities: { supportsWorkspace: false, nativeToolIsolation: 'none', nativeSession: false }
    })
    expect(unsupported.find((claim) => claim.key === 'native_session')).toMatchObject({
      state: 'unsupported'
    })
  })

  it('fails closed without a matching host-verified record and admits only exact fingerprints', () => {
    expect(nativeSessionRuntimeCapability('cli_codex').supportsNativeSession).toBe(false)
    expect(nativeSessionRuntimeGapReason('cli_codex')).toContain('native_session')

    const admitted = nativeSessionRuntimeCapability('cli_codex', verifiedSessionOptions())
    expect(admitted.supportsNativeSession).toBe(true)
    expect(admitted.status).toBe('verified')
    expect(admitted.verification).toMatchObject({ adapterVersion: SESSION_RECORD.adapterVersion })
    expect(resolveAgentCapability(admitted.capabilityPassport, 'native_session').verified).toBe(true)
    expect(resolveAgentCapability(admitted.capabilityPassport, 'tools.workspace').verified).toBe(false)
    expect(nativeSessionRuntimeGapReason('cli_codex', verifiedSessionOptions())).toBeNull()

    // A host record for a different adapter version / fingerprint is not borrowed.
    const versionMismatch = nativeSessionRuntimeGapReason('cli_codex', {
      hostObservations: [sessionObservation({ adapterVersion: 'codex-app-server-session/v2' })],
      registry: [SESSION_RECORD]
    })
    expect(versionMismatch).not.toBeNull()
    expect(versionMismatch).toContain('native_session')

    const failed = nativeSessionRuntimeGapReason('cli_codex', {
      hostObservations: [sessionObservation({ result: 'failed', reason: 'probe failed' })],
      registry: [SESSION_RECORD]
    })
    expect(failed).not.toBeNull()

    const missingObservation = nativeSessionRuntimeGapReason('cli_codex', {
      hostObservations: [],
      registry: [SESSION_RECORD]
    })
    expect(missingObservation).toContain('native_session')

    // The HC-16 workspace record says nothing about native sessions.
    const workspaceOnly = nativeSessionRuntimeCapability('cli_codex', {
      hostObservations: [{
        runtime: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
        adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
        os: VERIFIED_CODEX_WORKSPACE_ADAPTER.os,
        configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest,
        verifiedAt: VERIFIED_CODEX_WORKSPACE_ADAPTER.verifiedAt,
        result: 'verified',
        source: 'host:test-fixture'
      }],
      registry: [VERIFIED_CODEX_WORKSPACE_ADAPTER]
    })
    expect(workspaceOnly.supportsNativeSession).toBe(false)
  })

  it('keeps workspace and native session capabilities separated', () => {
    const workspace = workspaceRuntimeCapability('cli_codex', verifiedSessionOptions())
    expect(workspace.supportsWorkspace).toBe(false)
    expect(resolveAgentCapability(workspace.capabilityPassport, 'tools.workspace').verified).toBe(false)

    const nativeOnly = { ...SESSION_RECORD, capabilities: { ...SESSION_RECORD.capabilities, nativeSession: false } }
    expect(
      nativeSessionRuntimeCapability('cli_codex', {
        hostObservations: [sessionObservation()],
        registry: [nativeOnly]
      }).supportsNativeSession
    ).toBe(false)

    // A structurally session-less Runtime never admits, even with a forged verified record.
    const structurallyNone = nativeSessionRuntimeCapability('cli_claude', {
      hostObservations: [sessionObservation({ runtime: 'cli_claude' })],
      registry: [{ ...SESSION_RECORD, runtime: 'cli_claude' }]
    })
    expect(structurallyNone.supportsNativeSession).toBe(false)
    expect(structurallyNone.reason).toContain('不支持常驻 Agent Session')
  })

  it('derives required capability keys from the explicit contract only', () => {
    const base = genericDocumentExecution([])
    expect(executionRequiredCapabilityKeys({ ...base, runtimeMode: 'native_session' })).toEqual(['native_session'])
    expect(executionRequiredCapabilityKeys({ ...base, runtimeMode: 'workspace' })).toEqual(['tools.workspace'])
    expect(executionRequiredCapabilityKeys(base)).toEqual([])
    expect(executionRequiredCapabilityKeys({ mode: 'human', executorId: null })).toEqual([])
    expect(executionRequiredCapabilityKeys({ ...base, executorId: 'video_research' })).toEqual([])
    expect(executionRequiredCapabilityKeys(null)).toEqual([])
    // Unrelated capabilities are never required by the contract mapping.
    const keys = executionRequiredCapabilityKeys({ ...base, runtimeMode: 'native_session' })
    expect(keys).not.toContain('usage.tree')
    expect(keys).not.toContain('usage.cost')
    expect(keys).not.toContain('attachments.image')
  })

  it('host selection is policy-gated, conservative for paid tasks, and never trusts unverified capability', () => {
    const browser = { ...genericDocumentExecution([]), browserResearch: { allowedOrigins: ['https://example.com'] } }
    expect(executionRequiresNativeSession(browser)).toBe(true)
    expect(executionRequiresNativeSession({ ...genericDocumentExecution([]), maxToolTurns: 4 } as never)).toBe(true)
    expect(executionRequiresNativeSession(genericDocumentExecution([]))).toBe(false)

    const off = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions()
    })
    expect(off).toMatchObject({ required: true, selected: false })
    expect(off.execution?.runtimeMode).toBeUndefined()
    expect(off.reason).toContain('ADE_NATIVE_SESSION_HOST_SELECTION')

    const selected = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions(),
      policy: 'when_verified',
      estimatedCostUsd: 0
    })
    expect(selected).toMatchObject({ required: true, selected: true, reason: null })
    expect(selected.execution?.runtimeMode).toBe('native_session')
    expect(selected.execution?.browserResearch).toEqual({ allowedOrigins: ['https://example.com'] })

    const unverified = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: { hostObservations: [] },
      policy: 'when_verified',
      estimatedCostUsd: 0
    })
    expect(unverified).toMatchObject({ required: true, selected: false })
    expect(unverified.execution?.runtimeMode).toBeUndefined()
    expect(unverified.reason).toContain('native_session')

    // 纯函数保持「调用方必须明确说可以」：没有传 allowPaidAutomation 时付费任务照旧被拦。
    // 产品默认（放开）由 hostNativeSessionPolicy 读取后在 plan-validation 传入，不在这个函数里推断。
    const paidBlocked = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions(),
      policy: 'when_verified',
      estimatedCostUsd: 1.5
    })
    expect(paidBlocked).toMatchObject({ required: true, selected: false })
    expect(paidBlocked.reason).toContain('付费任务不自动选择 native_session')
    expect(paidBlocked.execution?.runtimeMode).toBeUndefined()

    const paidExplicitlyDisabled = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions(),
      policy: 'when_verified',
      estimatedCostUsd: 1.5,
      allowPaidAutomation: false
    })
    expect(paidExplicitlyDisabled).toMatchObject({ required: true, selected: false })
    expect(paidExplicitlyDisabled.reason).toBe(paidBlocked.reason)

    const paidAllowedByHostBit = selectHostExecutionRuntimeMode({
      execution: browser,
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions(),
      policy: 'when_verified',
      estimatedCostUsd: 1.5,
      allowPaidAutomation: true
    })
    expect(paidAllowedByHostBit.selected).toBe(true)

    const plain = selectHostExecutionRuntimeMode({
      execution: genericDocumentExecution([]),
      runtimeId: 'cli_codex',
      capabilityOptions: verifiedSessionOptions(),
      policy: 'when_verified'
    })
    expect(plain).toMatchObject({ required: false, selected: false })
    expect(plain.execution?.runtimeMode).toBeUndefined()
  })

  it('allows browser research on a verified native session while still blocking plain inference', () => {
    const native = classifyExecution({
      execution: { ...BROWSER_EXECUTION, runtimeMode: 'native_session' },
      executionContractError: null,
      agentRole: 'coordinator'
    })
    expect(native.kind).toBe('run')

    const inference = classifyExecution({
      execution: BROWSER_EXECUTION,
      executionContractError: null,
      agentRole: 'coordinator'
    })
    expect(inference.kind).toBe('blocked')
    if (inference.kind === 'blocked') expect(inference.reason).toContain('runtimeMode=workspace')
  })

  it('driver self-declarations can never verify native_session on their own', () => {
    const claimed = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: SESSION_RECORD.adapterVersion,
      claims: [
        { key: 'native_session', state: 'verified' as never, evidenceRef: 'host:self-forged' }
      ]
    })
    expect(isAgentCapabilityVerified(claimed, 'native_session')).toBe(false)
    const gap = nativeSessionRuntimeGapReason('cli_codex', {
      hostObservations: [],
      registry: []
    })
    expect(gap).not.toBeNull()
  })
})
