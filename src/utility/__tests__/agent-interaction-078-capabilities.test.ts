import { nativeCodexFixture } from './helpers/native-codex-fixture'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseLaunchReceipt, parseRateLimitObservation, runtimeSteerSupportedFromInitialize } from '../../shared/aie-host-observation'
import { AgentInteractionRpcError } from '../agent-interaction/client'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import { loadAgentInteractionLock } from '../agent-interaction/process-manager'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const LOCK = loadAgentInteractionLock()
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakeAcp(dir: string): string {
  const script = join(dir, 'fake-acp.mjs')
  writeFileSync(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'native-acp-1', configOptions: [
      { id: 'model', category: 'model', currentValue: 'kimi-default', options: [{ value: 'kimi-default', name: 'Kimi Default' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }
    ] } })
  } else if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_OK' } } } })
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
})
`)
  return script
}

function writeFakeZcode(dir: string): string {
  const script = join(dir, 'fake-zcode.cjs')
  writeFileSync(script, `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
const sessionId = 'sess_fake_zcode_1'
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'session/requestRuntimePreferences' || msg.method === 'interaction/requestPermission') return
  if (msg.method === 'session/create') {
    send({ id: msg.id, result: {
      protocol: { name: 'ZCode Protocol', version: 1 },
      session: { sessionId },
      settings: { model: { available: [
        { ref: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' }, label: 'GLM-5.4', default: true }
      ] } }
    } })
    return
  }
  if (msg.method === 'session/setModel' || msg.method === 'session/setThoughtLevel' || msg.method === 'session/subscribe') {
    send({ id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/send') {
    send({ id: msg.id, result: { accepted: true, sessionId, stateRevision: 1 } })
    send({ method: 'session/event', params: { sessionId, turnId: 'z_turn_1', type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ZCODE_OK' } } })
    send({ method: 'v4/telemetry/event', params: { sessionId, turnId: 'z_turn_1', kind: 'turn.terminal', status: 'success' } })
    return
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} })
})
`)
  return script
}

function writeFakeCodex(dir: string): string {
  const script = join(dir, 'fake-codex.cjs')
  writeFileSync(script, `#!/usr/bin/env node
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, obj)) + '\\n')
let turn = 0
const active = new Set()
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'codex-cli/0.178.0 (fake)' } })
    return
  }
  if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_1' }, model: (msg.params && msg.params.model) || 'gpt-fake' } })
    return
  }
  if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    send({ id: msg.id, error: { code: -32601, message: 'no rate limits' } })
    return
  }
  if (msg.method === 'turn/start') {
    turn += 1
    const turnId = 'turn_' + turn
    const text = Array.isArray(msg.params?.input)
      ? msg.params.input.map((item) => (item && typeof item.text === 'string') ? item.text : '').join('\\n')
      : String(msg.params?.text || '')
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: turnId, status: 'inProgress' } } })
    active.add(turnId)
    if (text.includes('[hang]')) return
    if (text.includes('[rate-limit]')) {
      send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 120, windowDurationMins: 300 } } } })
      process.stderr.write('HTTP 429 Retry-After: 12\\n')
      active.delete(turnId)
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: turnId, status: 'failed', error: { message: 'rate limit exceeded, retry after 12 seconds', code: 'rate_limit' } } } })
      return
    }
    setTimeout(() => {
      active.delete(turnId)
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId, itemId: 'm1', delta: 'CODEX_OK' } })
      send({ method: 'item/completed', params: { threadId: 'thr_1', turnId, item: { id: 'm1', type: 'agentMessage', text: 'CODEX_OK' } } })
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: turnId, status: 'completed', error: null } } })
    }, 40)
    return
  }
  if (msg.method === 'turn/steer') {
    const expectedTurnId = String(msg.params?.expectedTurnId ?? '')
    if (!active.has(expectedTurnId)) {
      send({ id: msg.id, error: { code: -32603, message: 'no active turn to steer' } })
      return
    }
    send({ id: msg.id, result: { turn: { id: expectedTurnId } } })
    return
  }
  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} })
    const turnId = String(msg.params?.turnId || '')
    if (active.has(turnId)) {
      active.delete(turnId)
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: turnId, status: 'interrupted', error: null } } })
    }
    return
  }
  if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'unsupported ' + msg.method } })
})
`)
  chmodSync(script, 0o755)
  return script
}

describe.skipIf(!SIDECAR_ENTRY)('AIE 0.7.10 host capabilities against the pinned sidecar', () => {
  it('pins 0.7.10 and reports honest steer bits plus unknown quota when unreadable', async () => {
    expect(LOCK.version).toBe('0.7.10')
    expect(LOCK.coreVersion).toBe('0.7.10')
    const dir = tempDir('aie-078-caps-')
    const host = new AgentInteractionRuntimeHost({
      processManagerOptions: {
        entryPath: SIDECAR_ENTRY!,
        enforceHashForEntryPath: true,
        allowEnvOverride: false,
        codexExecutable: nativeCodexFixture(writeFakeCodex(dir)),
        extraEnv: { CODEX_HOME: join(dir, 'codex-home') }
      }
    })
    try {
      const client = await host.getClient()
      const init = client.lastInitialize
      expect(init?.coreVersion).toBe('0.7.10')
      expect(init?.adapterVersion).toBe('0.7.10')
      expect(runtimeSteerSupportedFromInitialize(init, 'cli_codex')).toBe(true)
      expect(runtimeSteerSupportedFromInitialize(init, 'cli_kimi')).toBe(false)
      expect(runtimeSteerSupportedFromInitialize(init, 'cli_dsh')).toBe(false)
      expect(runtimeSteerSupportedFromInitialize(init, 'cli_zcode')).toBe(false)

      const account = await client.readCodexAccount(dir)
      expect(account.quotaStatus).toBe('unknown')
      expect(account.authStatus === 'missing' || account.authStatus === 'unknown').toBe(true)

      for (const runtimeId of ['cli_codex', 'cli_dsh', 'cli_kimi', 'cli_zcode'] as const) {
        const quota = await client.readRuntimeQuota({ runtimeId, cwd: dir }) as { quotaStatus?: string }
        expect(quota.quotaStatus).toBe('unknown')
      }
    } finally {
      await host.stop()
    }
  }, 30_000)

  it('ACP and ZCode session/open return launch receipts and session/steer stays capability_unsupported', async () => {
    const dir = tempDir('aie-078-acp-')
    const fakeAcp = writeFakeAcp(dir)
    const fakeZcode = writeFakeZcode(dir)
    const host = new AgentInteractionRuntimeHost({
      processManagerOptions: {
        entryPath: SIDECAR_ENTRY!,
        enforceHashForEntryPath: true,
        allowEnvOverride: false,
        extraEnv: {
          AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({
            cli_kimi: { executable: process.execPath, args: [fakeAcp], envPolicy: 'isolated' },
            cli_zcode: {
              executable: process.execPath,
              args: [fakeZcode, 'app-server'],
              env: {
                AGENT_INTERACTION_ZCODE_STATE_DIR: join(dir, 'zcode-state'),
                AGENT_INTERACTION_ZCODE_DEFAULT_PROVIDER_ID: 'account:bigmodel-individual-coding-plan',
                AGENT_INTERACTION_ZCODE_DEFAULT_MODEL_ID: 'GLM-5.4',
                AGENT_INTERACTION_ZCODE_DEFAULT_REASONING_LEVEL: 'max'
              },
              envPolicy: 'isolated'
            }
          })
        }
      }
    })
    try {
      const acp = await host.createDriver({
        hostSessionId: 'acp-078',
        generation: 'g1',
        workDir: dir,
        runtimeId: 'cli_kimi',
        modelOverride: 'kimi-default',
        effort: 'high'
      })
      const acpStarted = await acp.start()
      const acpLaunch = parseLaunchReceipt(acpStarted.launch)
      expect(acpLaunch?.requested).toMatchObject({ model: 'kimi-default', effort: 'high' })
      expect(acpLaunch?.effective.model).toBe('kimi-default')
      expect(await acp.steer('stop')).toEqual({ delivered: false, reason: 'capability_unsupported' })
      await expect(acp.client.steerSession({
        sessionId: acp.protocolSessionId,
        generation: acp.generation,
        text: 'stop'
      })).rejects.toSatisfy((error: unknown) => error instanceof AgentInteractionRpcError && error.protocolError === 'capability_unsupported')
      const acpTurn = await acp.prompt('hello acp', { timeoutMs: 15_000, attemptId: 'att-acp' })
      expect(acpTurn.text).toContain('ACP_OK')
      expect(acpTurn.rateLimit ?? null).toBeNull()
      await acp.closeSession({ timeoutMs: 8_000 })

      const zcode = await host.createDriver({
        hostSessionId: 'zcode-078',
        generation: 'g1',
        workDir: dir,
        runtimeId: 'cli_zcode'
      })
      const zcodeStarted = await zcode.start()
      const zcodeLaunch = parseLaunchReceipt(zcodeStarted.launch)
      expect(zcodeLaunch?.requested.argNames).toEqual(expect.arrayContaining(['app-server']))
      expect(zcodeLaunch?.effective.model).toContain('GLM-5.4')
      expect(await zcode.steer('stop')).toEqual({ delivered: false, reason: 'capability_unsupported' })
      await zcode.closeSession({ timeoutMs: 8_000 })
    } finally {
      await host.stop()
    }
  }, 45_000)

  it('Codex session/open returns launch receipts, mid-turn steer succeeds, and rateLimit is observed only with evidence', async () => {
    const dir = tempDir('aie-078-codex-')
    const fakeCodex = writeFakeCodex(dir)
    const host = new AgentInteractionRuntimeHost({
      processManagerOptions: {
        entryPath: SIDECAR_ENTRY!,
        enforceHashForEntryPath: true,
        allowEnvOverride: false,
        codexExecutable: nativeCodexFixture(fakeCodex),
        extraEnv: { CODEX_HOME: join(dir, 'codex-home') }
      }
    })
    try {
      const driver = await host.createDriver({
        hostSessionId: 'codex-078',
        generation: 'g1',
        workDir: dir,
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-test',
        effort: 'medium'
      })
      const started = await driver.start()
      const launch = parseLaunchReceipt(started.launch)
      expect(launch?.requested).toMatchObject({ model: 'gpt-test', effort: 'medium' })
      expect(launch?.requested.argNames).toEqual(expect.arrayContaining(['app-server']))
      expect(JSON.stringify(launch)).not.toContain('mcp_servers={}')
      expect(launch?.effective.model).toBe('gpt-test')

      const ok = await driver.prompt('hello codex', { timeoutMs: 15_000, attemptId: 'att-ok' })
      expect(ok.text).toContain('CODEX_OK')
      expect(ok.rateLimit ?? null).toBeNull()

      const hang = driver.prompt('[hang] working', { timeoutMs: 15_000, attemptId: 'att-hang' })
      void hang.catch(() => undefined)
      let steered = await driver.steer('keep going')
      const steerDeadline = Date.now() + 5_000
      while (!steered.delivered && Date.now() < steerDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 30))
        steered = await driver.steer('keep going')
      }
      expect(steered).toEqual({ delivered: true })
      await driver.closeSession({ timeoutMs: 8_000 })
      await hang.catch(() => undefined)

      const limited = await host.createDriver({
        hostSessionId: 'codex-078-rate',
        generation: 'g2',
        workDir: dir,
        runtimeId: 'cli_codex'
      })
      await limited.start()
      await expect(limited.prompt('[rate-limit] please', { timeoutMs: 15_000, attemptId: 'att-rate' }))
        .rejects.toSatisfy((error: unknown) => error instanceof Error)
      const observed = parseRateLimitObservation(limited.lastRateLimit)
      expect(observed).toMatchObject({ usedPercent: 100, window: '300m', source: 'turn_response' })
      expect(observed?.retryAfterSec).toBe(12)
      await limited.closeSession({ timeoutMs: 8_000 })
    } finally {
      await host.stop()
    }
  }, 60_000)
})
