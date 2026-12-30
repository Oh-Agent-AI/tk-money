import { AgentInteractionRpcError } from '../agent-interaction/client'
import { readAttachedEngineFailure } from '../../shared/engine-failure'
import { describe, expect, it, vi } from 'vitest'
import { AgentInteractionSessionDriver, AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import type { AgentInteractionClient, AgentInteractionClientHandlers } from '../agent-interaction/client'
import type { AgentInteractionEvent, AgentInteractionSessionOpenResult } from '../../shared/agent-interaction-contracts'
import { resolveAgentCapability } from '../../shared/agent-capabilities'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'

function openResult(overrides: Partial<AgentInteractionSessionOpenResult> = {}): AgentInteractionSessionOpenResult {
  return {
    sessionId: 'ps1',
    generation: 'g1',
    nativeSessionId: 'native-1',
    backend: 'agent-interaction-ts',
    coreVersion: '0.6.0',
    adapterVersion: '0.6.0',
    engineVersion: null,
    hostMcp: { status: 'not_configured', toolCount: null },
    ...overrides
  }
}

function createFakeClient(options: {
  openResults?: AgentInteractionSessionOpenResult[]
  onSend?: (params: Record<string, unknown>, handlers: () => AgentInteractionClientHandlers) => void
} = {}) {
  let handlers: AgentInteractionClientHandlers = {}
  const openQueue = [...(options.openResults ?? [openResult()])]
  const openSession = vi.fn(async (_params: Record<string, unknown>) => openQueue.shift() ?? openResult())
  const recoverSession = vi.fn(async (_params: Record<string, unknown>) => ({
    outcome: 'resumed' as const,
    nativeSessionId: 'native-resumed',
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
    state: 'process_exited' as const, openToolCalls: [], lastConfirmedTurnId: 'turn-1', lastConfirmedTurnStatus: 'completed'
  }))
  const client = {
    setHandlers: (h: AgentInteractionClientHandlers) => { handlers = h },
    openSession,
    recoverSession,
    sendSession,
    cancelSession,
    closeSession
  } as unknown as AgentInteractionClient
  return { client, openSession, recoverSession, sendSession, cancelSession, handlers: () => handlers }
}

function makeAcpMcpServer(token: string): AcpMcpHttpServer {
  return {
    type: 'http',
    name: 'legacy-mcp',
    url: 'http://127.0.0.1:7777/mcp',
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
  }
}

function makeDriverOpts(fake: ReturnType<typeof createFakeClient>, extra: Record<string, unknown> = {}) {
  return {
    client: fake.client,
    hostSessionId: 'ps1',
    generation: 'g1',
    workDir: '/tmp/aie-driver-test',
    ...extra
  }
}

function event(params: {
  sessionId?: string
  attemptId?: string | null
  seq: number
  kind: string
  payload: unknown
  durable?: boolean
}): AgentInteractionEvent {
  return {
    protocolVersion: 'agent-interaction/v1',
    runtimeId: 'cli_codex',
    backend: 'agent-interaction-ts',
    coreVersion: '0.6.0',
    adapterVersion: '0.6.0',
    sessionId: params.sessionId ?? 'ps1',
    nativeSessionId: 'native-1',
    generation: 'g1',
    turnId: 'turn-1',
    attemptId: params.attemptId === undefined ? 'att-test' : params.attemptId,
    seq: params.seq,
    observedAt: new Date().toISOString(),
    attribution: 'known',
    kind: params.kind,
    durable: params.durable ?? true,
    payload: params.payload
  }
}

async function emitEvent(handlers: AgentInteractionClientHandlers, ev: AgentInteractionEvent): Promise<void> {
  const ack = await handlers.onEventAppend?.({ eventId: `ev_${ev.seq}`, event: ev })
  if (ev.durable && !(ack as { accepted?: boolean })?.accepted) throw new Error('event bridge rejected event')
}

describe('AgentInteractionSessionDriver (generic AIE driver)', () => {
  it('declares an honest capability passport with matching runtimeId and adapterVersion and zero verified claims', () => {
    const fake = createFakeClient()
    const codex = new AgentInteractionSessionDriver(makeDriverOpts(fake))
    expect(codex.capabilityPassport.runtimeId).toBe('cli_codex')
    expect(codex.capabilityPassport.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
    expect(codex.capabilityPassport.claims.length).toBeGreaterThan(0)
    expect(codex.capabilityPassport.claims.every((c) => c.state === 'unverified' || c.state === 'unsupported')).toBe(true)
    expect(resolveAgentCapability(codex.capabilityPassport, 'cancel.turn').state).toBe('unverified')
    expect(resolveAgentCapability(codex.capabilityPassport, 'cancel.descendants').state).toBe('unverified')
    expect(resolveAgentCapability(codex.capabilityPassport, 'usage.tree').state).toBe('unsupported')
    expect(resolveAgentCapability(codex.capabilityPassport, 'usage.cost').state).toBe('unsupported')
    expect(resolveAgentCapability(codex.capabilityPassport, 'tools.workspace').state).toBe('unverified')

    const acp = new AgentInteractionSessionDriver(makeDriverOpts(fake, {
      runtimeId: 'cli_dsh',
      adapterVersion: 'custom-adapter/1.2.3',
      structuredOutput: false
    }))
    expect(acp.capabilityPassport.runtimeId).toBe('cli_dsh')
    expect(acp.capabilityPassport.adapterVersion).toBe('custom-adapter/1.2.3')
    expect(acp.capabilityPassport.claims.every((c) => c.state !== 'verified')).toBe(true)
    expect(resolveAgentCapability(acp.capabilityPassport, 'cancel.descendants').state).toBe('unsupported')
    expect(resolveAgentCapability(acp.capabilityPassport, 'structured_output').state).toBe('unsupported')
  })

  it('computes structuredOutput per runtime and structuredOutput option', () => {
    const fake = createFakeClient()
    expect(new AgentInteractionSessionDriver(makeDriverOpts(fake)).capabilities.structuredOutput).toBe(true)
    expect(new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_codex' })).capabilities.structuredOutput).toBe(true)
    expect(new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_kimi' })).capabilities.structuredOutput).toBe(false)
    expect(new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_kimi', structuredOutput: true })).capabilities.structuredOutput).toBe(true)
    expect(new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_codex', structuredOutput: false })).capabilities.structuredOutput).toBe(false)
  })

  it('recoverSession passes real runtimeId, effort and mcpServers and prefers openInfo.modelUsed', async () => {
    const fake = createFakeClient({
      openResults: [openResult({ sessionId: 'ps1', modelUsed: 'model-from-open' })]
    })
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, {
      runtimeId: 'cli_dsh',
      effort: 'high',
      resumeSessionId: 'native-old',
      modelOverride: 'model-fallback',
      mcpServers: [{ name: 'explicit', url: 'http://127.0.0.1:9999/mcp', token: 'tok-explicit' }],
      hostMcpServer: makeAcpMcpServer('tok-legacy')
    }))
    expect(driver.hostMcpStatus).toBe('pending')
    await driver.start()

    expect(fake.recoverSession).toHaveBeenCalledTimes(1)
    expect(fake.recoverSession.mock.calls[0]![0]).toMatchObject({
      runtimeId: 'cli_dsh',
      effort: 'high',
      nativeSessionId: 'native-old',
      hostMcpServers: [{ name: 'explicit', url: 'http://127.0.0.1:9999/mcp', token: 'tok-explicit' }]
    })
    expect(fake.openSession.mock.calls[0]![0]).toMatchObject({
      runtimeId: 'cli_dsh',
      effort: 'high',
      model: 'model-fallback'
    })
    expect(driver.sessionId).toBe('native-resumed')
    expect(driver.resumedNativeSession).toBe(true)
    expect(driver.modelUsed).toBe('model-from-open')
    await driver.closeSession()
  })

  it('falls back to modelOverride when open modelUsed absent and converts hostMcpServer Bearer token', async () => {
    const fake = createFakeClient({
      openResults: [openResult({ modelUsed: undefined }), openResult({ modelUsed: undefined })]
    })
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, {
      resumeSessionId: 'native-old',
      modelOverride: 'model-fallback',
      hostMcpServer: makeAcpMcpServer('tok-abc')
    }))
    await driver.start()
    expect(fake.recoverSession.mock.calls[0]![0]).toMatchObject({
      runtimeId: 'cli_codex',
      hostMcpServers: [{ name: 'legacy-mcp', url: 'http://127.0.0.1:7777/mcp', token: 'tok-abc' }]
    })
    expect(fake.recoverSession.mock.calls[0]![0]).not.toHaveProperty('effort')
    expect(driver.modelUsed).toBe('model-fallback')
    await driver.closeSession()
  })

  it('sends outputSchema only when structuredOutput is true and passes effort and usage from turn.completed', async () => {
    const fakeCodex = createFakeClient({
      onSend: (params, getHandlers) => {
        const attemptId = String(params.attemptId)
        setTimeout(() => {
          void emitEvent(getHandlers(), event({
            attemptId,
            seq: 1,
            kind: 'turn.completed',
            payload: {
              status: 'completed',
              text: '{"ok":true}',
              usage: {
                inputTokens: 120,
                cachedInputTokens: 40,
                outputTokens: 30,
                reasoningOutputTokens: 10,
                totalTokens: 150,
                contextWindow: 200_000,
                costUsd: 99
              }
            }
          }))
        }, 5)
      }
    })
    const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    const codex = new AgentInteractionSessionDriver(makeDriverOpts(fakeCodex, { effort: 'low' }))
    await codex.start()
    const res = await codex.prompt('hi', { outputSchema, attemptId: 'att-test' })
    expect(res).toEqual({
      stopReason: 'end_turn',
      text: '{"ok":true}',
      usage: {
        inputTokens: 120,
        cachedInputTokens: 40,
        outputTokens: 30,
        reasoningOutputTokens: 10,
        totalTokens: 150,
        contextWindow: 200_000
      }
    })
    expect(fakeCodex.sendSession.mock.calls[0]![0]).toMatchObject({
      outputSchema,
      effort: 'low',
      requireHostMcpReady: false
    })
    await codex.closeSession()

    const fakeAcp = createFakeClient({
      onSend: (_params, getHandlers) => {
        setTimeout(() => {
          void emitEvent(getHandlers(), event({
            attemptId: 'att-acp',
            seq: 1,
            kind: 'usage',
            payload: { inputTokens: 10, outputTokens: 4 }
          })).then(() => emitEvent(getHandlers(), event({
            attemptId: 'att-acp',
            seq: 2,
            kind: 'turn.completed',
            payload: { status: 'completed', text: 'plain' }
          })))
        }, 5)
      }
    })
    const acp = new AgentInteractionSessionDriver(makeDriverOpts(fakeAcp, { runtimeId: 'cli_dsh' }))
    await acp.start()
    const acpRes = await acp.prompt('hi', { outputSchema, attemptId: 'att-acp' })
    expect(acpRes).toEqual({
      stopReason: 'end_turn',
      text: 'plain',
      usage: { inputTokens: 10, outputTokens: 4 }
    })
    expect(fakeAcp.sendSession.mock.calls[0]![0]).not.toHaveProperty('outputSchema')
    expect(fakeAcp.sendSession.mock.calls[0]![0]).not.toHaveProperty('effort')
    await acp.closeSession()
  })

  it('omits invalid usage and supports explicit structuredOutput on ACP runtime', async () => {
    const fake = createFakeClient({
      onSend: (_params, getHandlers) => {
        setTimeout(() => {
          void emitEvent(getHandlers(), event({
            attemptId: 'att-1',
            seq: 1,
            kind: 'turn.completed',
            payload: { status: 'completed', text: 'ok', usage: { inputTokens: -5 } }
          }))
        }, 5)
      }
    })
    const schema = { type: 'object' }
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_dsh', structuredOutput: true }))
    await driver.start()
    const res = await driver.prompt('hi', { outputSchema: schema, attemptId: 'att-1' })
    expect(res.usage).toBeUndefined()
    expect(fake.sendSession.mock.calls[0]![0].outputSchema).toEqual(schema)
    await driver.closeSession()
  })

  it('forwards live tool.call events as driver tool events and usage events to onEvent', async () => {
    const received: Array<{ type: string; [k: string]: unknown }> = []
    const fake = createFakeClient({
      onSend: (_params, getHandlers) => {
        setTimeout(() => {
          void emitEvent(getHandlers(), event({
            attemptId: 'att-tool',
            seq: 1,
            kind: 'tool.call',
            durable: false,
            payload: { toolCallId: 'it-1', title: 'ade_context_search', status: 'in_progress', toolKind: 'mcpToolCall' }
          }))
          void emitEvent(getHandlers(), event({
            attemptId: 'att-tool',
            seq: 2,
            kind: 'turn.completed',
            payload: {
              status: 'completed',
              text: 'done',
              usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 }
            }
          }))
        }, 5)
      }
    })
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, {
      onEvent: (ev: { type: string }) => { received.push(ev) }
    }))
    await driver.start()
    const res = await driver.prompt('hi', { attemptId: 'att-tool' })
    expect(res.text).toBe('done')
    expect(res.usage?.totalTokens).toBe(105)
    const toolEv = received.find((e) => e.type === 'tool')
    expect(toolEv).toMatchObject({ type: 'tool', id: 'it-1', title: 'ade_context_search', status: 'in_progress', kind: 'mcpToolCall' })
    expect(received.some((e) => e.type === 'usage')).toBe(true)
    await driver.closeSession()
  })

  it('maps host/approval toolName to structured DshPermissionRequest.binding and keeps requestId/digest binding', async () => {
    const seen: Array<{ toolAction?: string; requestId: unknown }> = []
    const onPermission = vi.fn(async (req: { title?: string; binding?: { action?: string }; requestId: unknown }) => {
      seen.push({ toolAction: req.binding?.action, requestId: req.requestId })
      return { decision: 'allow', optionId: 'allow_once' }
    })
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { onPermission }))
    await driver.start()
    const onApproval = fake.handlers().onApproval!
    for (const [toolName, expectedAction] of [
      ['shell', 'shell.command'],
      ['apply_patch', 'file.write'],
      ['permissions', 'permission.request'],
      ['mcp_elicitation', 'mcp.elicitation']
    ] as const) {
      const digest = 'a'.repeat(64)
      const ans = await onApproval({
        requestId: `r-${toolName}`,
        sessionId: 'ps1',
        generation: 'g1',
        attemptId: 'att-x',
        toolName,
        resourceRef: 'ref',
        paramsDigest: digest,
        grantVersion: 'g1',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString()
      })
      expect(ans).toMatchObject({ decision: 'allow_once', requestId: `r-${toolName}`, generation: 'g1', paramsDigest: digest })
    }
    expect(seen.map((s) => s.toolAction)).toEqual(['shell.command', 'file.write', 'permission.request', 'mcp.elicitation'])
    await driver.closeSession()
  })
})

it('fails an interrupted ACP turn as result_unknown on the actual runtime without resending', async () => {
  const fake = createFakeClient()
  const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_dsh' }))
  await driver.start()
  const result = driver.prompt('test', { attemptId: 'broken-turn' }).catch((err: unknown) => err)
  await Promise.resolve()
  fake.handlers().onTransportClosed?.(new Error('unexpected exit'))
  expect(readAttachedEngineFailure(await result)).toMatchObject({
    runtime: 'cli_dsh', kind: 'result_unknown', retryable: false
  })
  expect(driver.isClosed).toBe(true)
  expect(fake.sendSession).toHaveBeenCalledTimes(1)
})

it('rejects overlapping sends and settles a pending turn on close even without a send ACK', async () => {
  const fake = createFakeClient()
  fake.sendSession.mockImplementationOnce(() => new Promise(() => {}))
  const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake))
  await driver.start()
  const pending = driver.prompt('first').catch((err: unknown) => err)
  await expect(driver.prompt('second')).rejects.toThrow(/busy/)
  await driver.closeSession()
  expect(readAttachedEngineFailure(await pending)).toMatchObject({ kind: 'result_unknown', retryable: false })
  expect(fake.sendSession).toHaveBeenCalledOnce()
})

it('does not report exit to an existing waiter on a requested-only close receipt', async () => {
  const fake = createFakeClient()
  fake.client.closeSession = async () => ({
    state: 'requested', openToolCalls: [], lastConfirmedTurnId: null, lastConfirmedTurnStatus: null
  })
  const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake))
  await driver.start()
  const exit = driver.waitForExitConfirmed()
  expect((await driver.closeSession()).confirmed).toBe(false)
  expect(await exit).toBe(false)
})

describe('AIE driver H5 / SPEC 4.3 resource-hold and exit handling', () => {
  it('maps process_exited receipt to confirmed=false and keeps resources held (root exit only)', async () => {
    const { mustHoldResourcesForRunStop, classifyAgentRunStop } = await import('../agent-session/stop-result')
    const fake = createFakeClient()
    fake.client.processStop = async () => ({
      state: 'process_exited', openToolCalls: [], lastConfirmedTurnId: null, lastConfirmedTurnStatus: null
    }) as never
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_dsh' }))
    await driver.start()
    const res = await driver.stopOwnedProcess()
    expect(res.confirmed).toBe(false)
    expect(res.processExited).toBe(true)
    expect(res.descendants).toBe('not_verified')
    expect(classifyAgentRunStop(res)).toBe('unconfirmed')
    expect(mustHoldResourcesForRunStop(res)).toBe(true)
    expect(await driver.waitForExitConfirmed(500)).toBe(true)
  })

  it('handles non-durable engine.exited arriving through handleLiveEvent', async () => {
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_kimi' }))
    await driver.start()
    driver.handleLiveEvent({
      kind: 'engine.exited',
      payload: { failureKind: 'result_unknown' },
      sessionId: 'ps1',
      generation: 'g1'
    } as never)
    expect(driver.isClosed).toBe(true)
    expect(await driver.waitForExitConfirmed(500)).toBe(true)
  })

  it('explicit ephemeral sessionPersistence never calls session/recover for ACP even with resumeSessionId', async () => {
    const fake = createFakeClient()
    const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, {
      runtimeId: 'cli_dsh',
      resumeSessionId: 'native-ephemeral-stale',
      sessionPersistence: 'ephemeral'
    }))
    await driver.start()
    expect(fake.recoverSession).not.toHaveBeenCalled()
    expect(fake.openSession).toHaveBeenCalledTimes(1)
    driver.close()
  })
})

describe('AIE ACP usage passport follows locked engine version', () => {
  it('supportsAieAcpUsageReporting matches only >= 0.6.6 and valid semver', async () => {
    const { supportsAieAcpUsageReporting: check } = await import('../agent-interaction/session-driver')
    expect(check('0.6.5')).toBe(false)
    expect(check('0.6.6')).toBe(true)
    expect(check('0.6.10')).toBe(true)
    expect(check('0.7.0')).toBe(true)
    expect(check('1.0.0')).toBe(true)
    expect(check('not-a-version')).toBe(false)
    expect(check(undefined)).toBe(false)
  })

  it('marks ACP usage.turn unsupported by default and unverified when engine >= 0.6.6', async () => {
    const { aieSessionDriverCapabilitySnapshot: snap } = await import('../agent-interaction/session-driver')
    expect(resolveAgentCapability(snap({ runtimeId: 'cli_dsh', structuredOutput: false }), 'usage.turn').state).toBe('unsupported')
    expect(resolveAgentCapability(snap({ runtimeId: 'cli_dsh', structuredOutput: false, acpUsageReportingSupported: true }), 'usage.turn').state).toBe('unverified')
  })
})

it('preserves the sidecar rejection on open before any prompt is dispatched', async () => {
  const fake = createFakeClient()
  fake.openSession.mockRejectedValueOnce(new AgentInteractionRpcError({
    rpcCode: -32000, message: 'rejected', data: { failureKind: 'model_unavailable', retryable: false }
  }))
  const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_agy' }))
  const failure = await driver.start().catch(readAttachedEngineFailure)
  expect(failure).toMatchObject({ kind: 'model_unavailable', retryable: false })
  expect(fake.sendSession).not.toHaveBeenCalled()
})

it('reports a DeepSeek invalid API key turn failure as auth_required even from older sidecars', async () => {
  const fake = createFakeClient({
    onSend: (_params, getHandlers) => {
      setTimeout(() => {
        void emitEvent(getHandlers(), event({
          attemptId: 'att-key',
          seq: 1,
          kind: 'turn.completed',
          payload: {
            status: 'failed',
            failureKind: 'agent_execution_failed',
            failure: { failureKind: 'agent_execution_failed', retryable: false, message: 'Internal error: turn failed: Authentication Fails, Your api key: ****0000 is invalid' }
          }
        }))
      }, 5)
    }
  })
  const driver = new AgentInteractionSessionDriver(makeDriverOpts(fake, { runtimeId: 'cli_dsh' }))
  await driver.start()
  const failure = await driver.prompt('hi', { attemptId: 'att-key' }).catch(readAttachedEngineFailure)
  expect(failure).toMatchObject({ kind: 'auth_required', retryable: false })
  await driver.closeSession()
})
