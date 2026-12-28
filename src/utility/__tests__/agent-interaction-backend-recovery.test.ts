import { describe, expect, it } from 'vitest'
import { BackendSelector, verificationRecordsReusable } from '../agent-interaction/backend-selector'
import { AgentInteractionTimeoutError, type AgentInteractionClient } from '../agent-interaction/client'
import { AgentInteractionEventBridge } from '../agent-interaction/event-bridge'
import { recoverAgentInteractionSession } from '../agent-interaction/recovery'
import type { AgentInteractionRecoverResult } from '../../shared/agent-interaction-contracts'
import { CODEX_HOME_LOCK_FILE_NAME } from '../runtime/codex-home-lock'

const VERSIONS = {
  protocolVersion: 'agent-interaction/v1',
  coreVersion: '0.2.0',
  adapterVersion: '0.2.0'
}

describe('BackendSelector (spec §13)', () => {
  it('uses shared defaults (supported ACP runtimes and Codex AIE, unmigrated zcode legacy), honors explicit policy and never enables rs or unmigrated zcode', () => {
    const selector = new BackendSelector()
    // T2-c / SPEC 4.2.1: 已迁移常驻会话 runtime 默认 AIE
    expect(selector.selectBackend({ runtimeId: 'cli_codex' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_codex', projectId: 'p1' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_kimi' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_dsh' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_agy' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_mcode' })).toBe('agent-interaction-ts')
    expect(selector.selectBackend({ runtimeId: 'cli_zcode' })).toBe('legacy')

    // Explicit policy still supported on generic selector (e.g. H5 cross-backend comparisons)
    const legacyCodex = new BackendSelector({ runtimeBackends: { cli_codex: 'legacy' } })
    expect(legacyCodex.selectBackend({ runtimeId: 'cli_codex' })).toBe('legacy')

    const gated = new BackendSelector({
      projectBackends: { p_sidecar: 'agent-interaction-ts' },
      runtimeBackends: { cli_agy: 'legacy' }
    })
    expect(gated.selectBackend({ runtimeId: 'cli_codex', projectId: 'p_sidecar' })).toBe('agent-interaction-ts')
    expect(gated.selectBackend({ runtimeId: 'cli_dsh' })).toBe('agent-interaction-ts')
    expect(gated.selectBackend({ runtimeId: 'cli_kimi' })).toBe('agent-interaction-ts')
    expect(gated.selectBackend({ runtimeId: 'cli_agy' })).toBe('legacy')
    // Non-migrated runtime falls back to legacy on policy, or explicit error when explicitly requested
    expect(gated.selectBackend({ runtimeId: 'cli_zcode', projectId: 'p_sidecar' })).toBe('legacy')
    expect(() => gated.selectBackend({ runtimeId: 'cli_zcode', requestedBackend: 'agent-interaction-ts' })).toThrowError(/not migrated/)
    expect(() => gated.selectBackend({ runtimeId: 'cli_codex', requestedBackend: 'agent-interaction-rs' })).toThrowError(/not available/)
  })

  it('binds configDigest to backend + versions, forbids backend switch after first dispatch and never fails over on error', () => {
    const selector = new BackendSelector({ runtimeBackends: { cli_codex: 'agent-interaction-ts' } })
    const b1 = selector.selectBackendForDispatch({
      sessionKey: 'host-s1',
      runtimeId: 'cli_codex',
      versions: VERSIONS
    })
    expect(b1.backend).toBe('agent-interaction-ts')
    expect(b1.configDigest).toHaveLength(64)

    const legacyVersionsDigest = selector.bindSession('host-other', 'legacy', VERSIONS).configDigest
    expect(legacyVersionsDigest).not.toBe(b1.configDigest)
    const bumpedAdapter = selector.bindSession('host-v2', 'agent-interaction-ts', { ...VERSIONS, adapterVersion: '0.2.1' }).configDigest
    expect(bumpedAdapter).not.toBe(b1.configDigest)

    // Switch allowed before first dispatch
    const switched = selector.switchBackendBeforeDispatch('host-other', 'agent-interaction-ts', VERSIONS)
    expect(switched.backend).toBe('agent-interaction-ts')

    selector.recordDispatch('host-s1', '2026-12-27T09:00:00.000Z')
    expect(() => selector.switchBackendBeforeDispatch('host-s1', 'legacy', VERSIONS)).toThrowError(/after first dispatch/)
    expect(() => selector.bindSession('host-s1', 'legacy', VERSIONS)).toThrowError(/already dispatched/)

    // Error that may have reached engine -> result_unknown reconciliation, still no switch / auto resend
    const plan = selector.planAfterDispatchError('host-s1', new AgentInteractionTimeoutError('session/send', 100, true))
    expect(plan).toEqual({
      backend: 'agent-interaction-ts',
      outcome: 'result_unknown',
      allowBackendSwitch: false,
      allowAutomaticResend: false
    })
    expect(selector.getBinding('host-s1')!.backend).toBe('agent-interaction-ts')

    expect(verificationRecordsReusable('legacy', 'agent-interaction-ts')).toBe(false)
    expect(verificationRecordsReusable('legacy', 'legacy')).toBe(true)
  })
})

describe('recoverAgentInteractionSession (spec §8.1 / §9.3)', () => {
  function mockClient(result: AgentInteractionRecoverResult, capture: { params?: Record<string, unknown> }): AgentInteractionClient {
    return {
      recoverSession: async (params: Record<string, unknown>) => {
        capture.params = params
        return result
      }
    } as unknown as AgentInteractionClient
  }

  it('shares the exact legacy CODEX_HOME lock file name with sidecar (H3)', () => {
    expect(CODEX_HOME_LOCK_FILE_NAME).toBe('.tk-money-exec.lock')
  })

  it('accepts resumed only with verified resumeProof, marks unknown open tools result_unknown, binds new generation and never auto-resends', async () => {
    const bridge = new AgentInteractionEventBridge()
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g_old' })
    const capture: { params?: Record<string, unknown> } = {}
    const client = mockClient({
      outcome: 'resumed',
      nativeSessionId: 'thread-123',
      resumeProof: { verifiedAt: new Date().toISOString(), method: 'thread_resume_rpc' },
      lastConfirmedTurnId: 't9',
      lastConfirmedTurnStatus: 'completed',
      replayFromSeq: 12,
      openToolCalls: [
        { providerToolCallId: 'tool-1', toolName: 'mcp__ade__publish', status: 'unknown' },
        { providerToolCallId: 'tool-2', toolName: 'mcp__ade__search', status: 'running' }
      ]
    }, capture)

    const plan = await recoverAgentInteractionSession({
      client,
      eventBridge: bridge,
      sessionId: 's1',
      previousGeneration: 'g_old',
      nextGeneration: 'g_new',
      cwd: '/tmp',
      nativeSessionId: 'thread-123',
      hostMcpServers: [{ name: 'ade', url: 'http://127.0.0.1:1234/mcp', token: 'fresh-token' }]
    })

    expect(plan.status).toBe('resumed')
    expect(plan.continuityVerified).toBe(true)
    expect(plan.mustNotAutoResend).toBe(true)
    expect(plan.openToolReconciliation).toEqual([
      { providerToolCallId: 'tool-1', toolName: 'mcp__ade__publish', reconciliationState: 'result_unknown' },
      { providerToolCallId: 'tool-2', toolName: 'mcp__ade__search', reconciliationState: 'in_progress_requires_check' }
    ])
    expect(capture.params?.allowRecreate).toBe(false)
    expect(capture.params?.generation).toBe('g_new')

    // Old generation events rejected after rebinding to new generation
    const oldAck = await bridge.handleAppendParams({
      eventId: 'evt-old-gen',
      event: {
        protocolVersion: 'agent-interaction/v1',
        runtimeId: 'cli_codex',
        backend: 'agent-interaction-ts',
        coreVersion: '0.2.0',
        adapterVersion: '0.2.0',
        sessionId: 's1',
        nativeSessionId: 'thread-123',
        generation: 'g_old',
        turnId: null,
        attemptId: null,
        seq: 99,
        observedAt: new Date().toISOString(),
        attribution: 'unknown',
        kind: 'text_delta',
        durable: false,
        payload: {}
      }
    })
    expect(oldAck.accepted).toBe(false)
  })

  it('never treats method=none proof as continuity, labels recreated explicitly, and reports unrecoverable', async () => {
    const bridge = new AgentInteractionEventBridge()
    const bridgeFactory = () => bridge

    const resumedNoProof = await recoverAgentInteractionSession({
      client: mockClient({
        outcome: 'resumed',
        nativeSessionId: 't1',
        resumeProof: { verifiedAt: new Date().toISOString(), method: 'none' },
        lastConfirmedTurnId: null,
        lastConfirmedTurnStatus: null,
        replayFromSeq: 0,
        openToolCalls: []
      }, {}),
      eventBridge: bridgeFactory(),
      sessionId: 's1',
      previousGeneration: 'g1',
      cwd: '/tmp',
      nativeSessionId: 't1'
    })
    expect(resumedNoProof.continuityVerified).toBe(false)

    const recreated = await recoverAgentInteractionSession({
      client: mockClient({
        outcome: 'recreated',
        nativeSessionId: 't-new',
        resumeProof: { verifiedAt: new Date().toISOString(), method: 'none' },
        lastConfirmedTurnId: null,
        lastConfirmedTurnStatus: null,
        replayFromSeq: 0,
        openToolCalls: []
      }, {}),
      eventBridge: bridgeFactory(),
      sessionId: 's1',
      previousGeneration: 'g1',
      cwd: '/tmp',
      nativeSessionId: 't1',
      allowRecreate: true
    })
    expect(recreated.status).toBe('recreated')
    expect(recreated.continuityVerified).toBe(false)
    expect(recreated.requiresContextRebuild).toBe(true)

    const unrecoverable = await recoverAgentInteractionSession({
      client: mockClient({
        outcome: 'unrecoverable',
        nativeSessionId: null,
        resumeProof: { verifiedAt: new Date().toISOString(), method: 'none' },
        lastConfirmedTurnId: null,
        lastConfirmedTurnStatus: null,
        replayFromSeq: 0,
        openToolCalls: []
      }, {}),
      eventBridge: bridgeFactory(),
      sessionId: 's1',
      previousGeneration: 'g1',
      cwd: '/tmp',
      nativeSessionId: 't1'
    })
    expect(unrecoverable.status).toBe('unrecoverable')
    expect(unrecoverable.mustNotAutoResend).toBe(true)
  })
})
