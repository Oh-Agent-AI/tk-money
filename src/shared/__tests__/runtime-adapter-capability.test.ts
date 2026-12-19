import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RUNTIME_ADAPTER_REGISTRY,
  VERIFIED_CODEX_WORKSPACE_ADAPTER,
  resolveRuntimeAdapterCapability,
  type RuntimeAdapterCapabilityRecord,
  type RuntimeAdapterObservation,
  type RuntimeAdapterRegistry
} from '../runtime-adapter-capability'
import {
  classifyExecution,
  executionRuntimeGapReason,
  genericDocumentExecution,
  workspaceRuntimeCapability,
  workspaceRuntimeGapReason
} from '../execution'

function codexObserved() {
  return {
    runtime: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
    adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
    os: VERIFIED_CODEX_WORKSPACE_ADAPTER.os,
    configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest
  }
}

function record(
  overrides: Partial<RuntimeAdapterCapabilityRecord> = {}
): RuntimeAdapterCapabilityRecord {
  return {
    runtime: 'cli_test',
    adapterVersion: 'adapter-1',
    os: 'win32',
    configDigest: 'config-a',
    capabilities: { supportsWorkspace: true, nativeToolIsolation: 'allowlist' },
    verifiedAt: '2026-12-16T00:00:00.000Z',
    result: 'verified',
    ...overrides
  }
}

describe('HC-16 structured Runtime adapter capability', () => {
  it('admits the same verified Codex adapter version/OS/config and exposes verification metadata', () => {
    const observed = codexObserved()
    expect(workspaceRuntimeCapability('cli_codex', { observed })).toMatchObject({
      supportsWorkspace: true,
      nativeToolIsolation: 'allowlist',
      status: 'verified',
      verification: {
        adapterVersion: observed.adapterVersion,
        os: observed.os,
        configDigest: observed.configDigest,
        result: 'verified'
      }
    })
    // Legacy one-argument lookup keeps the existing Codex admission path.
    expect(workspaceRuntimeCapability('cli_codex')).toMatchObject({
      supportsWorkspace: true,
      nativeToolIsolation: 'allowlist',
      status: 'verified'
    })
    expect(workspaceRuntimeGapReason('cli_codex')).toBeNull()
  })

  it('fails closed with a reason when adapter version, OS or isolation config changes', () => {
    const base = codexObserved()
    const upgraded = resolveRuntimeAdapterCapability('cli_codex', {
      observed: { ...base, adapterVersion: 'adapter-2' }
    })
    expect(upgraded).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'unverified',
      status: 'version_mismatch'
    })
    expect(upgraded.reason).toMatch(/版本不匹配|升级/)

    // 'sunos' has no verified record; covered OSes (win32/darwin/linux) admit below.
    const otherOs = resolveRuntimeAdapterCapability('cli_codex', {
      observed: { ...base, os: 'sunos' }
    })
    expect(otherOs).toMatchObject({ supportsWorkspace: false, status: 'os_mismatch' })
    expect(otherOs.reason).toContain('操作系统不匹配')

    const changedConfig = resolveRuntimeAdapterCapability('cli_codex', {
      observed: { ...base, configDigest: 'config-changed' }
    })
    expect(changedConfig).toMatchObject({ supportsWorkspace: false, status: 'config_mismatch' })
    expect(changedConfig.reason).toMatch(/隔离配置摘要不匹配|重新核验/)

    expect(workspaceRuntimeCapability('cli_codex', {
      observed: { ...base, adapterVersion: 'adapter-2' }
    })).toMatchObject({ supportsWorkspace: false, nativeToolIsolation: 'unverified' })
    expect(workspaceRuntimeGapReason('cli_codex', {
      observed: { ...base, configDigest: 'changed' }
    })).toMatch(/隔离配置摘要不匹配/)
  })

  it('uses an injectable registry for verified/unverified/failed/conflicting records', () => {
    const verified = record()
    const registry: RuntimeAdapterRegistry = [verified]
    expect(resolveRuntimeAdapterCapability('cli_test', {
      registry,
      observed: { runtime: 'cli_test', adapterVersion: 'adapter-1', os: 'win32', configDigest: 'config-a' }
    })).toMatchObject({ supportsWorkspace: true, status: 'verified', verified: true })

    expect(resolveRuntimeAdapterCapability('cli_test', {
      registry,
      observed: { runtime: 'cli_test', adapterVersion: 'adapter-2', os: 'win32', configDigest: 'config-a' }
    }).supportsWorkspace).toBe(false)

    const failed: RuntimeAdapterRegistry = [record({ result: 'failed', reason: '真实探测失败' })]
    const failedResult = resolveRuntimeAdapterCapability('cli_test', { registry: failed })
    expect(failedResult).toMatchObject({ supportsWorkspace: false, status: 'failed' })
    expect(failedResult.reason).toContain('真实探测失败')

    const unverified: RuntimeAdapterRegistry = [record({ result: 'unverified', reason: '尚未实测' })]
    expect(resolveRuntimeAdapterCapability('cli_test', { registry: unverified })).toMatchObject({
      supportsWorkspace: false,
      status: 'unverified'
    })

    const conflict: RuntimeAdapterRegistry = [
      record(),
      record({ capabilities: { supportsWorkspace: true, nativeToolIsolation: 'none' } })
    ]
    const conflictResult = resolveRuntimeAdapterCapability('cli_test', {
      registry: conflict,
      observed: { runtime: 'cli_test', adapterVersion: 'adapter-1', os: 'win32', configDigest: 'config-a' }
    })
    expect(conflictResult).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'unverified',
      status: 'conflict'
    })
    expect(conflictResult.reason).toMatch(/冲突/)

    const mixedConflict = resolveRuntimeAdapterCapability('cli_test', {
      registry: [record(), record({ result: 'failed', reason: '升级前探测失败' })],
      observed: { runtime: 'cli_test', adapterVersion: 'adapter-1', os: 'win32', configDigest: 'config-a' }
    })
    expect(mixedConflict).toMatchObject({ supportsWorkspace: false, status: 'conflict' })

    // Without an observed fingerprint, two verified records are ambiguous.
    const ambiguous = resolveRuntimeAdapterCapability('cli_test', { registry: conflict })
    expect(ambiguous.supportsWorkspace).toBe(false)
    expect(ambiguous.status).toBe('conflict')
  })

  it('keeps HC-09: cli_dsh remains unverified by default, and unknown/media runtimes fail closed', () => {
    expect([...new Set(DEFAULT_RUNTIME_ADAPTER_REGISTRY.map((entry) => entry.runtime))]).toEqual(['cli_codex'])
    // REL-06 平台覆盖：同一适配器契约在三个桌面 OS 各有一条 verified 记录
    expect(DEFAULT_RUNTIME_ADAPTER_REGISTRY.map((entry) => entry.os).sort()).toEqual(['darwin', 'linux', 'win32'])
    const dsh = workspaceRuntimeCapability('cli_dsh')
    expect(dsh).toMatchObject({ supportsWorkspace: false, nativeToolIsolation: 'unverified' })
    expect(dsh.reason).toMatch(/未验证|没有已验证/)
    expect(dsh.reason).toContain('HC-09')

    const unknown = workspaceRuntimeCapability('cli_unknown')
    expect(unknown).toMatchObject({ supportsWorkspace: false, nativeToolIsolation: 'unverified' })
    expect(unknown.reason).toContain('没有已验证的适配器能力记录')

    expect(workspaceRuntimeCapability('local_builtin')).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'none'
    })
    expect(workspaceRuntimeCapability('cli_mmx')).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'none'
    })

    const workspaceExecution = { ...genericDocumentExecution([]), runtimeMode: 'workspace' as const }
    const task = { execution: workspaceExecution, executionContractError: null, agentRole: 'research' as const }
    expect(classifyExecution(task).kind).toBe('run')
    const gap = executionRuntimeGapReason(task, 'cli_dsh')
    expect(gap).toContain('cli_dsh')
    expect(gap).toMatch(/未验证|没有已验证/)
  })
})

function codexObservation(overrides: Partial<RuntimeAdapterObservation> = {}): RuntimeAdapterObservation {
  return {
    ...codexObserved(),
    verifiedAt: VERIFIED_CODEX_WORKSPACE_ADAPTER.verifiedAt,
    result: 'verified',
    source: 'host:verification-harness',
    ...overrides
  }
}

describe('HC-16 host-recorded Runtime observation fingerprints', () => {
  it('requires an exact unique verified host observation when hostObservations is supplied', () => {
    expect(resolveRuntimeAdapterCapability('cli_codex', { hostObservations: [] })).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'unverified',
      status: 'observation_missing',
      verified: false
    })
    expect(resolveRuntimeAdapterCapability('cli_codex', { hostObservations: [codexObservation()] })).toMatchObject({
      supportsWorkspace: true,
      nativeToolIsolation: 'allowlist',
      status: 'verified',
      verified: true
    })
    // Identical repeated observations agree; they are not a conflict.
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation(), codexObservation()]
    }).supportsWorkspace).toBe(true)
    // REL-06 平台覆盖：darwin/linux 与 win32 共享同一条已验证契约，观测照常放行
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ os: 'darwin' })]
    })).toMatchObject({ supportsWorkspace: true, status: 'verified' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ os: 'linux' })]
    })).toMatchObject({ supportsWorkspace: true, status: 'verified' })
  })

  it('narrows immediately on observed adapter version, OS or config digest mismatch', () => {
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ adapterVersion: 'codex-host-tools-allowlist/v2' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'version_mismatch' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ os: 'sunos' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'os_mismatch' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ configDigest: 'changed-config' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'config_mismatch' })
    expect(workspaceRuntimeGapReason('cli_codex', {
      hostObservations: [codexObservation({ configDigest: 'changed-config' })]
    })).toMatch(/隔离配置摘要不匹配/)
  })

  it('fails closed on conflicted, failed, unverified, malformed or non-host observations', () => {
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation(), codexObservation({ adapterVersion: 'v2' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'conflict' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation(), codexObservation({ result: 'failed', reason: '验证失败' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'conflict' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ result: 'failed', reason: '隔离探测失败' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'failed' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ result: 'unverified' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'unverified' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation({ source: 'model-output' })]
    })).toMatchObject({ supportsWorkspace: false, status: 'unverified' })
    expect(resolveRuntimeAdapterCapability('cli_codex', {
      hostObservations: [codexObservation()],
      observed: { ...codexObserved(), adapterVersion: 'v2' }
    })).toMatchObject({ supportsWorkspace: false, status: 'conflict' })
  })

  it('keeps legacy no-observation lookups unchanged', () => {
    expect(workspaceRuntimeCapability('cli_codex')).toMatchObject({
      supportsWorkspace: true,
      nativeToolIsolation: 'allowlist',
      status: 'verified'
    })
    expect(workspaceRuntimeCapability('cli_codex', { hostObservations: [] }).supportsWorkspace).toBe(false)
  })
})
