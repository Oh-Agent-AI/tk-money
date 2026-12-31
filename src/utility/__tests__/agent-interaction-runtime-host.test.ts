import { nativeCodexFixture } from './helpers/native-codex-fixture'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { PassThrough } from 'node:stream'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import type { AgentInteractionRuntimeHostProcessManager } from '../agent-interaction/runtime-host'
import { AgentInteractionClient } from '../agent-interaction/client'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import type { AgentInteractionEvent } from '../../shared/agent-interaction-contracts'

function makeClientPair() {
  const sidecarOut = new PassThrough()
  const hostOut = new PassThrough()
  const client = new AgentInteractionClient(sidecarOut, hostOut)
  const lines: Record<string, unknown>[] = []
  let buf = ''
  hostOut.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>)
      idx = buf.indexOf('\n')
    }
  })
  return {
    client,
    sidecarOut,
    hostOut,
    async nextFrame(predicate: (obj: Record<string, unknown>) => boolean, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = lines.find(predicate)
        if (found) return found
        await new Promise((r) => setTimeout(r, 5))
      }
      throw new Error('timed out waiting for host frame')
    }
  }
}

function createFakePmFactory(startDelayMs = 15) {
  const instances: Array<{
    pm: AgentInteractionRuntimeHostProcessManager
    pair: ReturnType<typeof makeClientPair>
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }> = []
  let totalStarts = 0
  const createProcessManager = (): AgentInteractionRuntimeHostProcessManager => {
    const pair = makeClientPair()
    const start = vi.fn(async () => {
      totalStarts += 1
      await new Promise((r) => setTimeout(r, startDelayMs))
      return {}
    })
    const stop = vi.fn(async () => {
      pair.client.close()
      pair.sidecarOut.destroy()
      pair.hostOut.destroy()
    })
    const pm: AgentInteractionRuntimeHostProcessManager = { client: pair.client, start, stop }
    instances.push({ pm, pair, start, stop })
    return pm
  }
  return {
    createProcessManager,
    instances,
    totalStarts: () => totalStarts
  }
}

afterEach(async () => {
  await AgentInteractionRuntimeHost.stopAllShared()
})

describe('AgentInteractionRuntimeHost', () => {
  it('replaces a closed transport once and drops its MCP bindings', async () => {
    const factory = createFakePmFactory(1)
    const host = new AgentInteractionRuntimeHost({ createProcessManager: factory.createProcessManager })
    try {
      const driver = await host.createDriver({
        hostSessionId: 'lost', generation: 'g1', workDir: tmpdir(), mcpSessionId: 'old'
      })
      const first = driver.client
      first.terminate(new Error('unexpected EOF'), false)
      expect(driver.isClosed).toBe(true)
      expect(host.getBoundMcpSessionId('lost')).toBeUndefined()
      const clients = await Promise.all(Array.from({ length: 8 }, () => host.getClient()))
      expect(factory.totalStarts()).toBe(2)
      expect(factory.instances[0]!.stop).toHaveBeenCalledTimes(1)
      expect(new Set(clients).size).toBe(1)
      expect(clients[0]).not.toBe(first)
      expect(clients[0]!.isClosed).toBe(false)
    } finally {
      await host.stop()
    }
  })

  it('unbinds MCP when session open fails without shutting down the shared sidecar', async () => {
    const factory = createFakePmFactory(1)
    const host = new AgentInteractionRuntimeHost({ createProcessManager: factory.createProcessManager })
    try {
      const driver = await host.createDriver({
        hostSessionId: 'bad', generation: 'g1', workDir: tmpdir(), mcpSessionId: 'secret'
      })
      vi.spyOn(driver.client, 'openSession').mockRejectedValueOnce(new Error('open failed'))
      await expect(driver.start()).rejects.toThrow('open failed')
      expect(host.getBoundMcpSessionId('bad')).toBeUndefined()
      expect(await host.getClient()).toBe(driver.client)
    } finally {
      await host.stop()
    }
  })

  it('starts the sidecar only once under concurrent getClient()/createDriver() calls', async () => {
    const factory = createFakePmFactory(20)
    const host = new AgentInteractionRuntimeHost({ createProcessManager: factory.createProcessManager })
    try {
      const clients = await Promise.all([
        host.getClient(),
        host.getClient(),
        host.start(),
        host.getClient(),
        host.getClient()
      ])
      for (const c of clients) expect(c).toBe(clients[0])
      expect(factory.instances).toHaveLength(1)
      expect(factory.instances[0]!.start).toHaveBeenCalledTimes(1)

      const d1 = await host.createDriver({
        hostSessionId: 'ps-a', generation: 'g1', workDir: '/tmp/a', runtimeId: 'cli_dsh'
      })
      const d2 = await host.createDriver({
        hostSessionId: 'ps-b', generation: 'g1', workDir: '/tmp/b', runtimeId: 'cli_codex'
      })
      expect(d1.client).toBe(clients[0])
      expect(d2.client).toBe(clients[0])
      expect(d1.capabilityPassport.runtimeId).toBe('cli_dsh')
      expect(d1.capabilityPassport.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
    } finally {
      await host.stop()
    }
  })

  it('routes host/mcp/handshake by protocolSessionId binding and keeps hub handlers un-clobbered across drivers', async () => {
    const factory = createFakePmFactory(0)
    const handshakeEvidence = {
      initializeSeen: true,
      initializedNotificationSeen: true,
      toolsListSeen: true,
      initializeAt: '2026-12-27T00:00:00.000Z',
      initializedNotificationAt: '2026-12-27T00:00:01.000Z',
      toolsListAt: '2026-12-27T00:00:02.000Z',
      toolNamesCount: 2,
      lastToolNames: ['a', 'b'],
      lastSeenAt: '2026-12-27T00:00:02.000Z',
      methods: ['initialize', 'tools/list']
    }
    const onMcpHandshake = vi.fn(async (mcpSessionId: string) =>
      mcpSessionId === 'mcp-alpha' ? handshakeEvidence : null
    )
    const host = new AgentInteractionRuntimeHost({
      createProcessManager: factory.createProcessManager,
      onMcpHandshake
    })
    try {
      const d1 = await host.createDriver({
        hostSessionId: 'ps-1',
        generation: 'g1',
        workDir: '/tmp/1',
        mcpSessionId: 'mcp-alpha',
        mcpServers: [{ name: 'ade', url: 'http://127.0.0.1:1/mcp', token: 't' }]
      })
      const d2 = await host.createDriver({
        hostSessionId: 'ps-2',
        generation: 'g1',
        workDir: '/tmp/2',
        mcpSessionId: 'mcp-beta'
      })
      expect(host.getBoundMcpSessionId('ps-1')).toBe('mcp-alpha')
      expect(host.getBoundMcpSessionId('ps-2')).toBe('mcp-beta')
      const pair = factory.instances[0]!.pair

      const start1 = d1.start()
      const start2 = d2.start()
      for (const sid of ['ps-1', 'ps-2']) {
        const openReq = await pair.nextFrame((f) =>
          f.method === 'session/open' && (f.params as { sessionId?: string }).sessionId === sid
        )
        pair.sidecarOut.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: openReq.id,
          result: {
            sessionId: sid,
            generation: 'g1',
            nativeSessionId: `native-${sid}`,
            backend: 'agent-interaction-ts',
            coreVersion: '0.6.0',
            adapterVersion: '0.6.0',
            engineVersion: null,
            hostMcp: { status: 'pending', toolCount: null }
          }
        })}\n`)
      }
      await Promise.all([start1, start2])

      pair.sidecarOut.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 'e_hs_a', method: 'host/mcp/handshake', params: { sessionId: 'ps-1' }
      })}\n`)
      const hitA = await pair.nextFrame((f) => f.id === 'e_hs_a')
      expect(hitA).toEqual({ jsonrpc: '2.0', id: 'e_hs_a', result: handshakeEvidence })
      expect(onMcpHandshake).toHaveBeenCalledWith('mcp-alpha', { sessionId: 'ps-1' })

      // ps-2 maps to mcp-beta -> callback returns null (verbatim result, not -32601)
      pair.sidecarOut.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 'e_hs_b', method: 'host/mcp/handshake', params: { sessionId: 'ps-2' }
      })}\n`)
      expect(await pair.nextFrame((f) => f.id === 'e_hs_b')).toEqual({ jsonrpc: '2.0', id: 'e_hs_b', result: null })

      // unmapped protocol session -> null without calling callback
      onMcpHandshake.mockClear()
      pair.sidecarOut.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 'e_hs_unknown', method: 'host/mcp/handshake', params: { sessionId: 'ps-unmapped' }
      })}\n`)
      expect(await pair.nextFrame((f) => f.id === 'e_hs_unknown')).toEqual({ jsonrpc: '2.0', id: 'e_hs_unknown', result: null })
      expect(onMcpHandshake).not.toHaveBeenCalled()

      // d1 handlers still attached after d2 creation: live mcp.status updates d1 state
      expect(d1.hostMcpStatus).toBe('pending')
      const liveEvent: AgentInteractionEvent = {
        protocolVersion: 'agent-interaction/v1',
        runtimeId: 'cli_dsh',
        backend: 'agent-interaction-ts',
        coreVersion: '0.6.0',
        adapterVersion: '0.6.0',
        sessionId: 'ps-1',
        nativeSessionId: 'n-1',
        generation: 'g1',
        turnId: null,
        attemptId: null,
        seq: 1,
        observedAt: new Date().toISOString(),
        attribution: 'known',
        kind: 'mcp.status',
        durable: false,
        payload: { status: 'ready', toolCount: 2 }
      }
      pair.sidecarOut.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 'e_ev1', method: 'host/event/append', params: { eventId: 'ev_live_1', event: liveEvent }
      })}\n`)
      await pair.nextFrame((f) => f.id === 'e_ev1')
      await vi.waitFor(() => expect(d1.hostMcpStatus).toBe('ready'))

      host.unbindMcpSession('ps-1')
      expect(host.getBoundMcpSessionId('ps-1')).toBeUndefined()
      pair.sidecarOut.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 'e_hs_after_unbind', method: 'host/mcp/handshake', params: { sessionId: 'ps-1' }
      })}\n`)
      expect(await pair.nextFrame((f) => f.id === 'e_hs_after_unbind')).toEqual({
        jsonrpc: '2.0', id: 'e_hs_after_unbind', result: null
      })
    } finally {
      await host.stop()
    }
  })

  it('makes stop() idempotent and release() stop the shared sidecar only when refcount reaches zero', async () => {
    const factory = createFakePmFactory(5)
    const host = new AgentInteractionRuntimeHost({ createProcessManager: factory.createProcessManager })
    await host.getClient()
    expect(host.referenceCount).toBe(1)

    host.retain().retain()
    expect(host.referenceCount).toBe(3)
    await host.release()
    expect(factory.instances[0]!.stop).not.toHaveBeenCalled()
    await host.release()
    expect(factory.instances[0]!.stop).not.toHaveBeenCalled()
    await host.release()
    expect(factory.instances[0]!.stop).toHaveBeenCalledTimes(1)
    expect(host.referenceCount).toBe(0)

    // explicit stop() on an already stopped host is a no-op
    await Promise.all([host.stop(), host.stop()])
    await host.stop()
    expect(factory.instances[0]!.stop).toHaveBeenCalledTimes(1)
    await host.release()
    expect(factory.instances[0]!.stop).toHaveBeenCalledTimes(1)

    // concurrent stop() on a running host calls underlying stop once
    const host2 = new AgentInteractionRuntimeHost({ createProcessManager: factory.createProcessManager })
    await host2.getClient()
    await Promise.all([host2.stop(), host2.stop(), host2.stop()])
    expect(factory.instances[1]!.stop).toHaveBeenCalledTimes(1)
  })

  it('shares instances via forKey and cleans them up through stopAllShared', async () => {
    const factory = createFakePmFactory(0)
    const a = AgentInteractionRuntimeHost.forKey('test-data-root-a', { createProcessManager: factory.createProcessManager })
    const b = AgentInteractionRuntimeHost.forKey('test-data-root-a')
    const c = AgentInteractionRuntimeHost.forKey('test-data-root-b', { createProcessManager: factory.createProcessManager })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    await a.getClient()
    await c.getClient()
    await AgentInteractionRuntimeHost.stopAllShared()
    expect(factory.instances[0]!.stop).toHaveBeenCalledTimes(1)
    expect(factory.instances[1]!.stop).toHaveBeenCalledTimes(1)
  })

  it('locked bundle smoke: host manages sidecar and Codex turn returns usage / sends effort & outputSchema', async (ctx) => {
    const entry = resolveLockedSidecarEntry()
    if (!entry) return ctx.skip()

    const dir = mkdtempSync(join(tmpdir(), 'aie-runtime-host-smoke-'))
    const workDir = join(dir, 'work')
    const codexHome = join(dir, 'codex-home')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(codexHome, { recursive: true })
    const logFile = join(dir, 'fake-turns.jsonl')
    const fakeCodexPath = join(dir, 'fake-codex.mjs')
    writeFileSync(fakeCodexPath, `#!/usr/bin/env node
import fs from 'node:fs'
let buf = ''
let turnSeq = 0
const threadId = 'thr_smoke_1'
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n') }
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  let i = buf.indexOf('\\n')
  while (i >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line) {
      const m = JSON.parse(line)
      if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'fake/0.178.0' } })
      else if (m.method === 'initialized') {}
      else if (m.method === 'thread/start') send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: threadId } } })
      else if (m.method === 'thread/resume') send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: threadId } } })
      else if (m.method === 'turn/start') {
        turnSeq += 1
        const tid = 'turn_smoke_' + turnSeq
        fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(m.params) + '\\n')
        send({ jsonrpc: '2.0', id: m.id, result: { turn: { id: tid, status: 'inProgress' } } })
        send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: tid, status: 'inProgress' } } })
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId, turnId: tid, tokenUsage: { last: { inputTokens: 80, cachedInputTokens: 20, outputTokens: 12, reasoningOutputTokens: 3, totalTokens: 92 }, modelContextWindow: 128000, costUsd: 0.5 } } })
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId: tid, delta: '{"smoke":true}' } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } })
        }, 30)
      } else if (m.method === 'turn/interrupt') send({ jsonrpc: '2.0', id: m.id, result: {} })
      else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} })
    }
    i = buf.indexOf('\\n')
  }
})
process.stdin.on('end', () => process.exit(0))
`, { mode: 0o755 })
    chmodSync(fakeCodexPath, 0o755)

    const host = new AgentInteractionRuntimeHost({
      processManagerOptions: {
        entryPath: entry,
        enforceHashForEntryPath: false,
        allowEnvOverride: false,
        codexExecutable: nativeCodexFixture(fakeCodexPath),
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
        env: { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: tmpdir() },
        extraEnv: { CODEX_HOME: codexHome }
      }
    })
    try {
      const [c1, c2] = await Promise.all([host.getClient(), host.getClient()])
      expect(c1).toBe(c2)

      const driver = await host.createDriver({
        hostSessionId: `sess_smoke_${randomUUID().slice(0, 8)}`,
        generation: 'g1',
        workDir,
        runtimeId: 'cli_codex',
        effort: 'medium',
        hostMcpServer: null
      })
      expect(driver.capabilityPassport?.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      const started = await driver.start()
      expect(started.sessionId).toBeTruthy()

      const outputSchema = { type: 'object', properties: { smoke: { type: 'boolean' } }, required: ['smoke'], additionalProperties: false }
      const result = await driver.prompt('smoke please', { outputSchema, timeoutMs: 20_000 })
      expect(result.stopReason).toBe('end_turn')
      expect(result.text).toContain('smoke')
      expect(result.usage).toEqual({
        inputTokens: 80,
        cachedInputTokens: 20,
        outputTokens: 12,
        reasoningOutputTokens: 3,
        totalTokens: 92,
        contextWindow: 128000
      })

      const nativeTurnStart = JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n')[0]!) as Record<string, unknown>
      expect(nativeTurnStart.effort).toBe('medium')
      expect(nativeTurnStart.outputSchema).toEqual(outputSchema)

      await driver.closeSession({ timeoutMs: 5_000 })
      await Promise.all([host.stop(), host.stop()])
    } finally {
      await host.stop()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }, 60_000)
})
