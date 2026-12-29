import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAieAcpOnce } from '../agent-interaction/acp-one-shot'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

describe.skipIf(!SIDECAR_ENTRY)('AIE ACP one-shot', () => {
  it('runs a one-shot ACP prompt through the AIE sidecar and returns the text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-one-shot-'))
    tempDirs.push(dir)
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
    send({ id: msg.id, result: { sessionId: 'native-once-1', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ONCE_OK' } } } })
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
})
`, 'utf-8')
    const result = await runAieAcpOnce({
      runtimeId: 'cli_kimi',
      prompt: 'hello from one-shot',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      timeoutMs: 15_000,
      commandOverride: {
        executable: process.execPath,
        prefixArgs: [script],
        resolvedPath: process.execPath
      }
    })
    expect(result.text).toContain('ONCE_OK')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  }, 20_000)
})
