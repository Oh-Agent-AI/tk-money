import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeAieAcpModels } from '../agent-interaction/acp-model-discovery'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

describe.skipIf(!SIDECAR_ENTRY)('AIE ACP model discovery', () => {
  it('reads native models and effort options through runtime/models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-models-'))
    tempDirs.push(dir)
    const script = join(dir, 'fake-acp-models.mjs')
    writeFileSync(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: {
      sessionId: 'native-models-1',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'claude-sonnet-4', options: [
          { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
          { value: 'claude-opus-4', name: 'Claude Opus 4' }
        ] },
        { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ] }
      ]
    } })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
})
`, 'utf-8')
    const result = await probeAieAcpModels('cli_agy', {
      workDir: dir,
      timeoutMs: 20_000,
      commandOverride: {
        executable: process.execPath,
        prefixArgs: [script],
        resolvedPath: process.execPath
      }
    })
    expect(result?.models.map((model) => model.id)).toEqual(['claude-sonnet-4', 'claude-opus-4'])
    expect(result?.effortOptions).toEqual(expect.arrayContaining(['low', 'high']))
  }, 30_000)
})
