import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  approvalDecisionSchema,
  approvalRequestSchema,
  type AgentInteractionApprovalRequest,
  type AgentInteractionEvent,
  type AgentInteractionSessionOpenResult
} from '../../shared/agent-interaction-contracts'
import { AgentInteractionApprovalBridge, type HostApprovalVerdict } from '../agent-interaction/approval-bridge'
import { AgentInteractionSessionDriver } from '../agent-interaction/session-driver'
import type { AgentInteractionClient, AgentInteractionClientHandlers } from '../agent-interaction/client'
import type { DshPermissionRequest } from '../agent-session/driver-events'
import { driverPermissionBindingFromAcpToolCall } from '../agent-session/permission-binding'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'

function makeApprovalRequest(overrides: Record<string, unknown> = {}): AgentInteractionApprovalRequest {
  return {
    requestId: 'req-1',
    sessionId: 'ps1',
    generation: 'g1',
    attemptId: 'att-1',
    toolName: 'shell',
    resourceRef: 'ls -la',
    paramsDigest: 'a'.repeat(64),
    grantVersion: 7,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    ...overrides
  } as AgentInteractionApprovalRequest
}

function setupBridge(decide: (req: AgentInteractionApprovalRequest) => Promise<HostApprovalVerdict> | HostApprovalVerdict, timeoutMs = 1000) {
  const bridge = new AgentInteractionApprovalBridge({ decide, timeoutMs })
  bridge.setSessionContext({ sessionId: 'ps1', generation: 'g1', sandboxMode: 'read-only' })
  return bridge
}

function openResult(overrides: Partial<AgentInteractionSessionOpenResult> = {}): AgentInteractionSessionOpenResult {
  return {
    sessionId: 'ps1',
    generation: 'g1',
    nativeSessionId: 'native-1',
    backend: 'agent-interaction-ts',
    coreVersion: '0.6.5',
    adapterVersion: '0.6.5',
    engineVersion: null,
    hostMcp: { status: 'not_configured', toolCount: null },
    ...overrides
  }
}

function createFakeClient(options: {
  onSend?: (params: Record<string, unknown>, getHandlers: () => AgentInteractionClientHandlers) => void
} = {}) {
  let handlers: AgentInteractionClientHandlers = {}
  const openSession = vi.fn(async (_params: Record<string, unknown>) => openResult())
  const recoverSession = vi.fn(async (_params: Record<string, unknown>) => ({
    outcome: 'resumed' as const,
    nativeSessionId: 'native-1',
    resumeProof: { verifiedAt: new Date().toISOString(), method: 'session_load_rpc' as const },
    lastConfirmedTurnId: null,
    lastConfirmedTurnStatus: null,
    replayFromSeq: 0,
    openToolCalls: []
  }))
  const sendSession = vi.fn(async (params: Record<string, unknown>) => {
    options.onSend?.(params, () => handlers)
    return {
      sessionId: String(params.sessionId),
      generation: String(params.generation),
      attemptId: String(params.attemptId),
      accepted: true,
      nativeTurnId: 'turn-1'
    }
  })
  const cancelSession = vi.fn(async () => ({
    state: 'turn_ended' as const, openToolCalls: [], lastConfirmedTurnId: 'turn-1', lastConfirmedTurnStatus: 'interrupted'
  }))
  const closeSession = vi.fn(async () => ({
    state: 'tree_cleared' as const, openToolCalls: [], lastConfirmedTurnId: 'turn-1', lastConfirmedTurnStatus: 'completed'
  }))
  const client = {
    setHandlers: (h: AgentInteractionClientHandlers) => { handlers = h },
    openSession,
    recoverSession,
    sendSession,
    cancelSession,
    closeSession
  } as unknown as AgentInteractionClient
  return { client, openSession, recoverSession, sendSession, closeSession, handlers: () => handlers }
}

function completedEvent(attemptId: string, seq: number): AgentInteractionEvent {
  return {
    protocolVersion: 'agent-interaction/v1',
    runtimeId: 'cli_codex',
    backend: 'agent-interaction-ts',
    coreVersion: '0.6.5',
    adapterVersion: '0.6.5',
    sessionId: 'ps1',
    nativeSessionId: 'native-1',
    generation: 'g1',
    turnId: 'turn-1',
    attemptId,
    seq,
    observedAt: new Date().toISOString(),
    attribution: 'known',
    kind: 'turn.completed',
    durable: true,
    payload: { status: 'completed', text: 'ok' }
  }
}

describe('approval contracts optionId / ACP facts cross-version compatibility', () => {
  const legacyRequest = {
    requestId: 'req-065',
    sessionId: 's-065',
    generation: 'g-065',
    attemptId: 'a-065',
    toolName: 'shell',
    resourceRef: 'ls',
    paramsDigest: 'b'.repeat(64),
    grantVersion: 'g-065',
    issuedAt: '2026-12-28T08:00:00.000Z',
    expiresAt: '2026-12-28T08:00:30.000Z',
    reasonSummary: 'ACP permission request requires host decision (shell)'
  }

  it('parses 0.6.5 legacy request and decision shapes unchanged', () => {
    const req = approvalRequestSchema.parse(legacyRequest)
    expect(req).toEqual(legacyRequest)
    expect(req).not.toHaveProperty('toolKind')
    expect(req).not.toHaveProperty('options')
    expect(req).not.toHaveProperty('toolCall')

    const dec = approvalDecisionSchema.parse({
      decision: 'allow_once',
      requestId: 'req-065',
      generation: 'g-065',
      paramsDigest: 'b'.repeat(64),
      grantVersion: 'g-065'
    })
    expect(dec).not.toHaveProperty('optionId')
    expect(JSON.parse(JSON.stringify(dec))).toEqual({
      decision: 'allow_once',
      requestId: 'req-065',
      generation: 'g-065',
      paramsDigest: 'b'.repeat(64),
      grantVersion: 'g-065'
    })
  })

  it('parses additive toolKind/options/toolCall and decision optionId', () => {
    const req = approvalRequestSchema.parse({
      ...legacyRequest,
      toolKind: 'execute',
      options: [
        { optionId: 'opt-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt-2', name: 'Allow always', kind: null },
        { optionId: 'opt-r', name: 'Reject', kind: 'reject' }
      ],
      toolCall: {
        kind: 'execute',
        title: 'Run ls',
        rawInput: { command: 'ls', cwd: '/tmp' }
      }
    })
    expect(req.toolKind).toBe('execute')
    expect(req.options).toHaveLength(3)
    expect(req.toolCall?.rawInput).toEqual({ command: 'ls', cwd: '/tmp' })

    const dec = approvalDecisionSchema.parse({
      decision: 'allow_session',
      requestId: 'req-065',
      generation: 'g-065',
      paramsDigest: 'b'.repeat(64),
      optionId: 'opt-2'
    })
    expect(dec.optionId).toBe('opt-2')
    expect(JSON.parse(JSON.stringify(dec))).toEqual({
      decision: 'allow_session',
      requestId: 'req-065',
      generation: 'g-065',
      paramsDigest: 'b'.repeat(64),
      optionId: 'opt-2'
    })
  })

  it('rejects empty or non-string optionId and malformed options', () => {
    const base = {
      decision: 'allow_once',
      requestId: 'r1',
      generation: 'g1',
      paramsDigest: 'b'.repeat(64)
    }
    expect(approvalDecisionSchema.safeParse({ ...base, optionId: '' }).success).toBe(false)
    expect(approvalDecisionSchema.safeParse({ ...base, optionId: 123 }).success).toBe(false)
    expect(approvalDecisionSchema.safeParse({ ...base, optionId: null }).success).toBe(false)
    expect(approvalRequestSchema.safeParse({
      ...legacyRequest,
      options: [{ optionId: '', name: 'Empty id' }]
    }).success).toBe(false)
  })
})

describe('AgentInteractionApprovalBridge optionId fidelity', () => {
  it('forwards optionId on object verdicts while keeping original requestId/generation/paramsDigest', async () => {
    const bridge = setupBridge(async () => ({
      decision: 'allow_once',
      optionId: 'opt-2',
      requestId: 'forged-req',
      generation: 'forged-gen',
      paramsDigest: 'f'.repeat(64)
    }))
    const req = makeApprovalRequest()
    const res = await bridge.handleApproval(req)
    expect(res).toEqual({
      decision: 'allow_once',
      requestId: req.requestId,
      generation: req.generation,
      paramsDigest: req.paramsDigest,
      grantVersion: req.grantVersion,
      optionId: 'opt-2'
    })
    expect(approvalDecisionSchema.safeParse(res).success).toBe(true)
  })

  it('supports allow_session object verdict and omits blank optionId', async () => {
    const sessionBridge = setupBridge(() => ({ decision: 'allow_session', optionId: 'opt-always' }))
    const sessionRes = await sessionBridge.handleApproval(makeApprovalRequest())
    expect(sessionRes.decision).toBe('allow_session')
    expect(sessionRes.optionId).toBe('opt-always')

    for (const blank of ['', '   ', '\t\n']) {
      const blankBridge = setupBridge(() => ({ decision: 'allow_once', optionId: blank }))
      const res = await blankBridge.handleApproval(makeApprovalRequest())
      expect(res.decision).toBe('allow_once')
      expect(res).not.toHaveProperty('optionId')
      expect(approvalDecisionSchema.safeParse(res).success).toBe(true)
    }
  })

  it('fails closed on non-allow object decisions, invalid verdicts, and non-string optionIds', async () => {
    const invalidVerdicts: unknown[] = [
      { decision: 'reject', optionId: 'opt-r' },
      { decision: 'cancel', optionId: 'opt-c' },
      { decision: 'allow', optionId: 'opt-1' },
      { decision: 'bogus' },
      null,
      42,
      ['allow_once']
    ]
    for (const verdict of invalidVerdicts) {
      const bridge = setupBridge(async () => verdict as HostApprovalVerdict)
      const res = await bridge.handleApproval(makeApprovalRequest())
      expect(res.decision).toBe('reject')
      expect(res).not.toHaveProperty('optionId')
    }

    const nonStringOption = setupBridge(async () => ({ decision: 'allow_once', optionId: 123 } as never))
    const nonStringRes = await nonStringOption.handleApproval(makeApprovalRequest())
    expect(nonStringRes.decision).toBe('allow_once')
    expect(nonStringRes).not.toHaveProperty('optionId')
  })

  it('keeps legacy 4 string verdicts exact behavior', async () => {
    for (const verdict of ['allow_once', 'allow_session', 'reject', 'cancel'] as const) {
      const bridge = setupBridge(() => verdict)
      const req = makeApprovalRequest()
      expect(await bridge.handleApproval(req)).toEqual({
        decision: verdict,
        requestId: req.requestId,
        generation: req.generation,
        paramsDigest: req.paramsDigest,
        grantVersion: req.grantVersion
      })
    }
  })

  it('rejects timeout, expiry, expiresAt elapsing and generation drift without optionId', async () => {
    const timeoutBridge = setupBridge(() => new Promise<HostApprovalVerdict>((resolve) => {
      setTimeout(() => resolve({ decision: 'allow_once', optionId: 'opt-late' }), 120)
    }), 30)
    const timedOut = await timeoutBridge.handleApproval(makeApprovalRequest())
    expect(timedOut.decision).toBe('reject')
    expect(timedOut).not.toHaveProperty('optionId')

    const expired = await timeoutBridge.handleApproval(makeApprovalRequest({
      expiresAt: new Date(Date.now() - 1000).toISOString()
    }))
    expect(expired.decision).toBe('reject')
    expect(expired).not.toHaveProperty('optionId')

    const expiringBridge = setupBridge(() => new Promise<HostApprovalVerdict>((resolve) => {
      setTimeout(() => resolve({ decision: 'allow_once', optionId: 'opt-1' }), 60)
    }))
    const shortLived = await expiringBridge.handleApproval(makeApprovalRequest({
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 15).toISOString()
    }))
    expect(shortLived.decision).toBe('reject')
    expect(shortLived).not.toHaveProperty('optionId')

    const driftBridge = setupBridge(async () => {
      driftBridge.setSessionContext({ sessionId: 'ps1', generation: 'g2', sandboxMode: 'read-only' })
      return { decision: 'allow_once', optionId: 'opt-1' }
    })
    const drifted = await driftBridge.handleApproval(makeApprovalRequest())
    expect(drifted.decision).toBe('reject')
    expect(drifted).not.toHaveProperty('optionId')
  })
})

describe('AgentInteractionSessionDriver approval options, binding and optionId', () => {
  it('maps real ACP options and toolCall binding and forwards allow optionId via hub onApproval', async () => {
    const seen: DshPermissionRequest[] = []
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp',
      onPermission: (req) => {
        seen.push(req)
        return { decision: 'allow', optionId: 'allow_always' }
      }
    })
    await driver.start()
    const toolCall = { kind: 'execute', title: 'Run shell', rawInput: { command: 'ls -la', cwd: '/tmp' } }
    const options = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
    ]
    const params = {
      ...makeApprovalRequest({ toolName: 'Run shell', toolKind: 'execute', options, toolCall })
    }
    const res = await fake.handlers().onApproval!(params)
    expect(res).toMatchObject({
      decision: 'allow_session',
      // AIE >=0.6.7 原生只执行 allow_once，宿主回传原生 allow_once 选项 ID（会话授权由宿主记住）
      optionId: 'allow_once',
      requestId: 'req-1',
      generation: 'g1',
      paramsDigest: 'a'.repeat(64)
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.options).toEqual(options)
    expect(seen[0]!.options).toHaveLength(3)
    expect(seen[0]!.binding).toEqual(driverPermissionBindingFromAcpToolCall(toolCall))
    expect(seen[0]!.binding).toMatchObject({ action: 'shell.command', cwd: '/tmp' })
    await driver.closeSession()
  })

  it('maps native allow_session kind option to native allow_once optionId with decision allow_session', async () => {
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp',
      runtimeId: 'cli_kimi',
      onPermission: (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual(['allow_once', 'opt-sess'])
        return { decision: 'allow', optionId: 'opt-sess' }
      }
    })
    await driver.start()
    const options = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'opt-sess', name: 'Allow session', kind: 'allow_session' }
    ]
    const res = await fake.handlers().onApproval!(makeApprovalRequest({ options }))
    expect(res).toMatchObject({ decision: 'allow_session', optionId: 'allow_once' })
    await driver.closeSession()
  })

  it('returns allow_once for non-allow_always optionId and passes unlisted optionId through for sidecar check', async () => {
    for (const optionId of ['allow_once', 'opt-custom', 'opt-not-in-request']) {
      const fake = createFakeClient()
      const driver = new AgentInteractionSessionDriver({
        client: fake.client,
        hostSessionId: 'ps1',
        generation: 'g1',
        workDir: '/tmp',
        onPermission: () => ({ decision: 'allow', optionId })
      })
      await driver.start()
      const res = await driver.handleApprovalRequest(makeApprovalRequest({
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-custom', name: 'Custom allow', kind: 'allow_once' }
        ]
      }))
      expect(res.decision).toBe('allow_once')
      expect(res.optionId).toBe(optionId)
      expect(res.paramsDigest).toBe('a'.repeat(64))
      await driver.closeSession()
    }
  })

  it('uses legacy fallback options and binding when options/toolCall are absent', async () => {
    const seen: DshPermissionRequest[] = []
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp',
      onPermission: (req) => {
        seen.push(req)
        return { decision: 'allow', optionId: 'allow_once' }
      }
    })
    await driver.start()
    for (const [toolName, action] of [
      ['shell', 'shell.command'],
      ['apply_patch', 'file.write'],
      ['permissions', 'permission.request'],
      ['mcp_elicitation', 'mcp.elicitation']
    ] as const) {
      const res = await driver.handleApprovalRequest(makeApprovalRequest({ toolName }))
      expect(res.decision).toBe('allow_once')
      expect(res.optionId).toBe('allow_once')
      expect(seen.at(-1)!.options).toEqual([
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject' }
      ])
      expect(seen.at(-1)!.binding).toEqual({ action })
    }
    await driver.closeSession()
  })

  it('matches legacy binding behavior for missing toolCall facts and uses toolKind fallback', async () => {
    const seen: DshPermissionRequest[] = []
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp',
      onPermission: (req) => {
        seen.push(req)
        return { decision: 'deny' }
      }
    })
    await driver.start()

    const bareToolCall = { title: 'Unstructured title only' }
    await driver.handleApprovalRequest(makeApprovalRequest({ toolName: 'Run ls', toolCall: bareToolCall }))
    expect(driverPermissionBindingFromAcpToolCall(bareToolCall)).toBeUndefined()
    expect(seen.at(-1)).not.toHaveProperty('binding')

    const commandOnly = { kind: 'execute', rawInput: { command: 'ls', cwd: '/tmp' } }
    await driver.handleApprovalRequest(makeApprovalRequest({ toolName: 'Run ls', toolCall: commandOnly }))
    expect(seen.at(-1)!.binding).toEqual(driverPermissionBindingFromAcpToolCall(commandOnly))

    await driver.handleApprovalRequest(makeApprovalRequest({ toolName: 'fallback-name', toolKind: 'edit', options: [] }))
    expect(seen.at(-1)!.binding).toEqual(driverPermissionBindingFromAcpToolCall({ kind: 'edit' }))
    await driver.closeSession()
  })

  it('returns reject without optionId on deny, null or missing onPermission', async () => {
    for (const onPermission of [() => ({ decision: 'deny' as const }), () => null, undefined]) {
      const fake = createFakeClient()
      const driver = new AgentInteractionSessionDriver({
        client: fake.client,
        hostSessionId: 'ps1',
        generation: 'g1',
        workDir: '/tmp',
        ...(onPermission ? { onPermission } : {})
      })
      await driver.start()
      const res = await driver.handleApprovalRequest(makeApprovalRequest({
        toolCall: { kind: 'execute', rawInput: { command: 'ls', cwd: '/tmp' } }
      }))
      expect(res.decision).toBe('reject')
      expect(res).not.toHaveProperty('optionId')
      expect(res.paramsDigest).toBe('a'.repeat(64))
      await driver.closeSession()
    }
  })
})

describe('AgentInteractionSessionDriver expectedTools and requireHostMcpReady', () => {
  it('sends expectedTools on openSession and requireHostMcpReady=true on sendSession when configured', async () => {
    const fake = createFakeClient({
      onSend: (params, getHandlers) => {
        setTimeout(() => {
          void getHandlers().onEventAppend?.({
            eventId: 'ev-ready',
            event: completedEvent(String(params.attemptId), 1)
          })
        }, 5)
      }
    })
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp',
      expectedTools: ['ade_task_read'],
      requireHostMcpReady: true
    })
    await driver.start()
    expect(fake.openSession.mock.calls[0]![0]).toMatchObject({ expectedTools: ['ade_task_read'] })
    const res = await driver.prompt('do task', { attemptId: 'att-ready' })
    expect(res.stopReason).toBe('end_turn')
    expect(fake.sendSession.mock.calls[0]![0]).toMatchObject({ requireHostMcpReady: true })
    await driver.closeSession()
  })

  it('defaults requireHostMcpReady to false and omits expectedTools when unset', async () => {
    const fake = createFakeClient({
      onSend: (params, getHandlers) => {
        setTimeout(() => {
          void getHandlers().onEventAppend?.({
            eventId: 'ev-default',
            event: completedEvent(String(params.attemptId), 1)
          })
        }, 5)
      }
    })
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 'ps1',
      generation: 'g1',
      workDir: '/tmp'
    })
    await driver.start()
    expect(fake.openSession.mock.calls[0]![0]).not.toHaveProperty('expectedTools')
    const res = await driver.prompt('hi', { attemptId: 'att-default' })
    expect(res.stopReason).toBe('end_turn')
    expect(fake.sendSession.mock.calls[0]![0]).toMatchObject({ requireHostMcpReady: false })
    await driver.closeSession()
  })
})

describe('AgentSessionService buildAgentInteractionHandle forwards MCP readiness options', () => {
  const tempDirs: string[] = []
  const stores: AdeStore[] = []

  afterEach(() => {
    for (const s of stores.splice(0)) {
      try { s.db.close() } catch { /* ignore */ }
    }
    for (const d of tempDirs.splice(0)) {
      try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  async function runBuild(driverOptionsExtra: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), 'aie-svc-mcp-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    stores.push(store)
    const service = new AgentSessionService(store, { dataDir: dir })
    const createDriver = vi.fn(async (opts: Record<string, unknown>) => ({
      sessionId: String(opts.hostSessionId),
      close: () => undefined
    }))
    const internal = service as unknown as {
      agentInteractionRuntimeHost: { createDriver: typeof createDriver } | null
      buildAgentInteractionHandle: (
        input: { runtimeId: string; mcpSessionId: string; workDir: string; logPath: string },
        driverOptions: Record<string, unknown>
      ) => unknown
    }
    internal.agentInteractionRuntimeHost = { createDriver }
    internal.buildAgentInteractionHandle(
      { runtimeId: 'cli_codex', mcpSessionId: 'mcp-s1', workDir: dir, logPath: join(dir, 's.log') },
      driverOptionsExtra
    )
    for (let i = 0; i < 10 && createDriver.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(createDriver).toHaveBeenCalledTimes(1)
    return createDriver.mock.calls[0]![0]
  }

  it('forwards string-array expectedTools and requireHostMcpReady=true to createDriver', async () => {
    const created = await runBuild({ expectedTools: ['ade_task_read'], requireHostMcpReady: true })
    expect(created.expectedTools).toEqual(['ade_task_read'])
    expect(created.requireHostMcpReady).toBe(true)
  })

  it('defaults requireHostMcpReady=false and rejects non-string expectedTools entries', async () => {
    const created = await runBuild({ expectedTools: ['ade_task_read', 123], requireHostMcpReady: 'yes' })
    expect(created.expectedTools).toBeUndefined()
    expect(created.requireHostMcpReady).toBe(false)
  })
})
