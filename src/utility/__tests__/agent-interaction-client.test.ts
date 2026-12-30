import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentInteractionClient,
  AgentInteractionRpcError,
  AgentInteractionTimeoutError,
  AgentInteractionTransportError
} from '../agent-interaction/client'
import {
  MAX_CONTROL_FRAME_BYTES,
  sessionOpenResultSchema,
  type AgentInteractionEvent
} from '../../shared/agent-interaction-contracts'

function makeEvent(overrides: Partial<AgentInteractionEvent> = {}): AgentInteractionEvent {
  return {
    protocolVersion: 'agent-interaction/v1',
    runtimeId: 'cli_codex',
    backend: 'agent-interaction-ts',
    coreVersion: '0.2.0',
    adapterVersion: '0.2.0',
    sessionId: 's1',
    nativeSessionId: 'native-1',
    generation: 'g1',
    turnId: null,
    attemptId: 'a1',
    seq: 1,
    observedAt: new Date().toISOString(),
    attribution: 'known',
    kind: 'turn_started',
    durable: true,
    payload: { ok: true },
    ...overrides
  }
}

function harness(options: ConstructorParameters<typeof AgentInteractionClient>[2] = {}) {
  const sidecarOut = new PassThrough()
  const hostOut = new PassThrough()
  const client = new AgentInteractionClient(sidecarOut, hostOut, options)
  const hostReceived: string[] = []
  hostOut.on('data', (c: Buffer) => hostReceived.push(c.toString('utf8')))
  afterEach(() => {
    client.close()
    sidecarOut.destroy()
    hostOut.destroy()
  })
  return { client, sidecarOut, hostOut, hostReceived }
}

async function nextHostLine(hostReceived: string[], predicate: (obj: Record<string, unknown>) => boolean, timeoutMs = 2000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const lines = hostReceived.join('').split('\n')
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        if (predicate(obj)) return obj
      } catch { /* partial trailing line */ }
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('timed out waiting for host frame')
}

describe('AgentInteractionClient', () => {
  it('uses h_ prefixed request ids, handles split JSONL chunks and validates typed responses', async () => {
    const h = harness()
    const p = h.client.initialize('test-host', 2000)
    const req = await nextHostLine(h.hostReceived, (o) => o.method === 'initialize')
    expect(String(req.id)).toMatch(/^h_\d+$/)
    expect((req.params as Record<string, unknown>).protocolVersion).toBe('agent-interaction/v1')

    const reply = JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 'agent-interaction/v1',
        backend: 'agent-interaction-ts',
        coreVersion: '0.2.0',
        adapterVersion: '0.2.0',
        capabilities: {
          runtimes: [],
          protocolFeatures: { liveDelta: true },
          frameLimits: { defaultControlBytes: 1_048_576, maxControlBytes: 8_388_608 }
        }
      }
    })
    // deliver split across arbitrary byte boundaries
    const half = Math.floor(reply.length / 2)
    h.sidecarOut.write(reply.slice(0, half))
    h.sidecarOut.write(`${reply.slice(half)}\n`)

    const res = await p
    expect(res.coreVersion).toBe('0.2.0')
    expect(res.backend).toBe('agent-interaction-ts')
  })

  it('surfaces protocolError and failureKind from sidecar error responses', async () => {
    const h = harness()
    const p = h.client.sendSession({
      sessionId: 's1',
      generation: 'old',
      attemptId: 'a1',
      idempotencyKey: 'k1',
      text: 'hi'
    })
    const req = await nextHostLine(h.hostReceived, (o) => o.method === 'session/send')
    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: 'expected generation g2, got old', data: { protocolError: 'stale_generation', failureKind: 'agent_execution_failed', retryable: false } }
    })}\n`)
    await expect(p).rejects.toBeInstanceOf(AgentInteractionRpcError)
    await p.catch((err: AgentInteractionRpcError) => {
      expect(err.protocolError).toBe('stale_generation')
      expect(err.failureKind).toBe('agent_execution_failed')
      expect(err.retryable).toBe(false)
    })
  })

  it('handles bidirectional host/event/append requests and fail-closed host/approval errors', async () => {
    const onEventAppend = vi.fn(async () => ({ accepted: true, deduplicated: false, hostSeq: 7 }))
    const h = harness({ handlers: { onEventAppend, onApproval: async () => { throw new Error('boom') } } })

    const evt = makeEvent()
    h.sidecarOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'e_1', method: 'host/event/append', params: { eventId: 'ev_1', event: evt } })}\n`)
    const ackResp = await nextHostLine(h.hostReceived, (o) => o.id === 'e_1')
    expect(ackResp.result).toEqual({ accepted: true, deduplicated: false, hostSeq: 7 })
    expect(onEventAppend).toHaveBeenCalledTimes(1)

    const digest = 'a'.repeat(64)
    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 'e_2',
      method: 'host/approval',
      params: {
        requestId: 'r1', sessionId: 's1', generation: 'g1', attemptId: 'a1', toolName: 'shell',
        resourceRef: 'ls', paramsDigest: digest, grantVersion: 'g1',
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10_000).toISOString()
      }
    })}\n`)
    const approvalResp = await nextHostLine(h.hostReceived, (o) => o.id === 'e_2')
    expect((approvalResp.result as Record<string, unknown>).decision).toBe('reject')
    expect((approvalResp.result as Record<string, unknown>).paramsDigest).toBe(digest)
  })

  it('rejects host/event/append durable ack when no host handler is registered (fail closed)', async () => {
    const h = harness()
    const evt = makeEvent()
    h.sidecarOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'e_9', method: 'host/event/append', params: { eventId: 'ev_9', event: evt } })}\n`)
    const resp = await nextHostLine(h.hostReceived, (o) => o.id === 'e_9')
    expect((resp.result as Record<string, unknown>).accepted).toBe(false)
  })

  it('terminates on oversized incoming frame beyond hard cap and rejects in-flight requests', async () => {
    const onTransportClosed = vi.fn()
    const h2 = harness({ maxFrameBytes: 4096, handlers: { onTransportClosed } })
    const p = h2.client.request('session/send', { text: 'x' })
    const overflow = 'x'.repeat(5000)
    h2.sidecarOut.write(overflow)
    await expect(p).rejects.toMatchObject({ code: 'FRAME_LIMIT_EXCEEDED' })
    expect(h2.client.isClosed).toBe(true)
    expect(onTransportClosed).toHaveBeenCalledTimes(1)
  })

  it('marks post-write crash / EOF as outcomeUnknown and never resends or accepts new work', async () => {
    const h = harness()
    let requestsSent = 0
    h.hostOut.on('data', (buf) => {
      requestsSent += buf.toString('utf8').split('\n').filter((l: string) => l.includes('"method":"session/send"')).length
    })
    const p = h.client.sendSession({ sessionId: 's1', generation: 'g1', attemptId: 'a1', idempotencyKey: 'k1', text: 'hello' })
    await new Promise((r) => setTimeout(r, 20))
    h.sidecarOut.end()
    await expect(p).rejects.toSatisfy((err: unknown) => err instanceof AgentInteractionTransportError && err.outcomeUnknown === true)

    let rejectedBeforeWrite = false
    try {
      await h.client.sendSession({ sessionId: 's1', generation: 'g1', attemptId: 'a2', idempotencyKey: 'k2', text: 'hello2' })
    } catch (err) {
      rejectedBeforeWrite = err instanceof AgentInteractionTransportError && err.mayHaveReachedEngine === false
    }
    expect(rejectedBeforeWrite).toBe(true)
    expect(requestsSent).toBe(1)
  })

  it('times out session/send with outcomeUnknown and ignores late responses', async () => {
    const h = harness()
    const p = h.client.request('session/send', { sessionId: 's1' }, { timeoutMs: 40 })
    const req = await nextHostLine(h.hostReceived, (o) => o.method === 'session/send')
    await expect(p).rejects.toBeInstanceOf(AgentInteractionTimeoutError)
    await p.catch((err: AgentInteractionTimeoutError) => expect(err.outcomeUnknown).toBe(true))
    // Late response must not throw or resurrect anything
    h.sidecarOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } })}\n`)
    expect(h.client.isClosed).toBe(false)
  })

  it('rejects oversized outgoing frame before writing anything', async () => {
    const h = harness({ maxFrameBytes: 1024 })
    let written = 0
    h.hostOut.on('data', () => { written += 1 })
    await expect(h.client.request('session/send', { text: 'a'.repeat(2000) })).rejects.toMatchObject({
      code: 'FRAME_LIMIT_EXCEEDED',
      mayHaveReachedEngine: false
    })
    expect(written).toBe(0)
    expect(h.client.isClosed).toBe(false)
    expect(MAX_CONTROL_FRAME_BYTES).toBe(8_388_608)
  })

  it('answers inbound host/mcp/handshake with the callback result verbatim (including null)', async () => {
    const handshake = {
      initializeSeen: true,
      initializedNotificationSeen: true,
      toolsListSeen: true,
      initializeAt: '2026-12-27T00:00:00.000Z',
      initializedNotificationAt: null,
      toolsListAt: null,
      toolNamesCount: 3,
      lastToolNames: ['a'],
      lastSeenAt: null,
      methods: ['initialize']
    }
    const onMcpHandshake = vi.fn(async (params: { sessionId: string }) =>
      params.sessionId === 's-handshake' ? handshake : null
    )
    const h = harness({ handlers: { onMcpHandshake } })

    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 'e_hs1',
      method: 'host/mcp/handshake',
      params: { sessionId: 's-handshake', nativeSessionId: 'n-1' }
    })}\n`)
    const hit = await nextHostLine(h.hostReceived, (o) => o.id === 'e_hs1')
    expect(hit).toEqual({ jsonrpc: '2.0', id: 'e_hs1', result: handshake })
    expect(onMcpHandshake).toHaveBeenCalledWith({ sessionId: 's-handshake', nativeSessionId: 'n-1' })

    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 'e_hs2',
      method: 'host/mcp/handshake',
      params: { sessionId: 's-unknown' }
    })}\n`)
    const miss = await nextHostLine(h.hostReceived, (o) => o.id === 'e_hs2')
    expect(miss).toEqual({ jsonrpc: '2.0', id: 'e_hs2', result: null })
  })

  it('answers inbound host/mcp/handshake with result:null instead of -32601 when no handler is registered', async () => {
    const h = harness()
    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 'e_hs_none',
      method: 'host/mcp/handshake',
      params: { sessionId: 's1' }
    })}\n`)
    const resp = await nextHostLine(h.hostReceived, (o) => o.id === 'e_hs_none')
    expect(resp).toEqual({ jsonrpc: '2.0', id: 'e_hs_none', result: null })
    expect(resp.error).toBeUndefined()
  })

  it('accepts modelUsed in sessionOpenResultSchema and passes effort / outputSchema on the wire', async () => {
    const baseOpen = {
      sessionId: 's1',
      generation: 'g1',
      nativeSessionId: 'n1',
      backend: 'agent-interaction-ts' as const,
      coreVersion: '0.6.0',
      adapterVersion: '0.6.0',
      engineVersion: null,
      hostMcp: { status: 'not_configured' as const, toolCount: null }
    }
    expect(sessionOpenResultSchema.safeParse(baseOpen).success).toBe(true)
    expect(sessionOpenResultSchema.safeParse({ ...baseOpen, modelUsed: null }).success).toBe(true)
    expect(sessionOpenResultSchema.safeParse({ ...baseOpen, modelUsed: 'gpt-x' }).success).toBe(true)
    expect(sessionOpenResultSchema.safeParse({ ...baseOpen, modelUsed: 123 }).success).toBe(false)
    expect(sessionOpenResultSchema.safeParse({
      ...baseOpen,
      launch: {
        requested: { model: 'gpt-x', effort: 'high', argNames: ['app-server'] },
        effective: { model: 'gpt-x', effort: null, argNames: ['app-server'] }
      }
    }).success).toBe(true)

    const h = harness()
    const openP = h.client.openSession({ sessionId: 's1', runtimeId: 'cli_dsh', generation: 'g1', cwd: '/tmp', effort: 'high' })
    const openReq = await nextHostLine(h.hostReceived, (o) => o.method === 'session/open')
    expect((openReq.params as Record<string, unknown>).effort).toBe('high')
    h.sidecarOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: openReq.id, result: { ...baseOpen, modelUsed: 'model-open' } })}\n`)
    expect((await openP).modelUsed).toBe('model-open')

    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    const sendP = h.client.sendSession({
      sessionId: 's1', generation: 'g1', attemptId: 'a1', idempotencyKey: 'k1', text: 'go',
      effort: 'medium', outputSchema: schema
    })
    const sendReq = await nextHostLine(h.hostReceived, (o) => o.method === 'session/send')
    expect(sendReq.params).toMatchObject({ effort: 'medium', outputSchema: schema })
    h.sidecarOut.write(`${JSON.stringify({
      jsonrpc: '2.0', id: sendReq.id,
      result: { sessionId: 's1', generation: 'g1', attemptId: 'a1', accepted: true, nativeTurnId: 't1' }
    })}\n`)
    await sendP
  })
})
