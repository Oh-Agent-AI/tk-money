import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentInteractionProcessManager,
  loadAgentInteractionLock,
  productionSidecarOptions,
  verifyLockFileIntegrity,
  type AgentInteractionLock
} from '../agent-interaction/process-manager'
import { AgentInteractionRpcError } from '../agent-interaction/client'
import { AgentInteractionEventBridge } from '../agent-interaction/event-bridge'
import { createRequire } from 'node:module'
// Load the actual executable ESM script through Node, not Vite's shebang transform.
const { REPO_ROOT, stageAgentInteraction, verifyStagedAgentInteraction } = createRequire(import.meta.url)('../../../scripts/stage-agent-interaction.mjs') as typeof import('../../../scripts/stage-agent-interaction.mjs')

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'tk-ai-pm-test-'))
  tempDirs.push(d)
  return d
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function fakeSidecarSource(coreVersion = '0.2.0'): string {
  return `#!/usr/bin/env node
const readline = require('node:readline')
const hang = process.env.FAKE_SIDECAR_HANG === '1'
if (hang) process.stdin.resume()
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg.method || msg.id === undefined) return
  if (msg.method === 'shutdown') {
    if (hang) return
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    setTimeout(() => process.exit(0), 20)
    return
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: 'agent-interaction/v1',
        backend: 'agent-interaction-ts',
        coreVersion: '${coreVersion}',
        adapterVersion: '0.2.0',
        capabilities: {
          runtimes: [{ runtimeId: 'cli_codex', supported: true, adapterVersion: '0.2.0', engineVersion: null, capabilities: {}, coreVersion: '${coreVersion}' }],
          protocolFeatures: { liveDelta: true },
          frameLimits: { defaultControlBytes: 1048576, maxControlBytes: 8388608 }
        }
      }
    }) + '\\n')
    return
  }
  if (msg.method === 'runtime/capabilities') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'not supported', data: { protocolError: 'capability_unsupported' } } }) + '\\n')
    return
  }
  if (msg.method === 'fake/crash') {
    process.exit(17)
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.params } }) + '\\n')
})
process.stdin.on('end', () => { if (!hang) setTimeout(() => process.exit(0), 20) })
process.on('SIGTERM', () => { if (hang) return; process.exit(0) })
`
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 25))
  }
}

interface TestLock extends Omit<AgentInteractionLock, 'artifacts'> {
  artifacts: Record<string, { sha256: string; sizeBytes: number; mode: string }>
}

function makeTestLock(fileName: string, content: Buffer): TestLock {
  return {
    lockVersion: 1,
    protocolVersion: 'agent-interaction/v1',
    implementation: 'agent-interaction-ts',
    version: '0.2.0',
    coreVersion: '0.2.0',
    adapterVersion: '0.2.0',
    repository: 'https://github.com/Oh-Agent-AI/agent-interaction-engine',
    sourceCommit: '0'.repeat(40),
    entryFile: fileName,
    schemaFile: 'protocol-v1.schema.json',
    artifacts: {
      [fileName]: { sha256: sha256Hex(content), sizeBytes: content.byteLength, mode: '0755' }
    }
  }
}

describe('AgentInteractionProcessManager + staging', () => {
  it('loads the real committed packaging/agent-interaction-lock.json with matching entry hash', () => {
    const lock = loadAgentInteractionLock(join(REPO_ROOT, 'packaging', 'agent-interaction-lock.json'))
    expect(lock.protocolVersion).toBe('agent-interaction/v1')
    expect(lock.implementation).toBe('agent-interaction-ts')
    expect(lock.entryFile).toBe('agent-interaction-ts-' + lock.version + '.cjs')
    expect(lock.artifacts[lock.entryFile]!.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('starts a sidecar over real stdio, initializes, and stops cleanly with temp technical cwd cleanup', async () => {
    const dir = tempDir()
    const scriptPath = join(dir, 'fake-sidecar.cjs')
    writeFileSync(scriptPath, fakeSidecarSource())
    chmodSync(scriptPath, 0o755)

    const pm = new AgentInteractionProcessManager({
      entryPath: scriptPath,
      allowEnvOverride: false,
      env: { PATH: process.env.PATH ?? '' },
      shutdownTimeoutMs: 4_000
    })
    const init = await pm.start()
    expect(init.protocolVersion).toBe('agent-interaction/v1')
    expect(pm.currentState).toBe('running')
    expect(pm.pid).not.toBeNull()

    await expect(pm.client.runtimeCapabilities('cli_kimi')).rejects.toMatchObject({
      protocolError: 'capability_unsupported'
    })

    const pid = pm.pid!
    await pm.stop()
    expect(pm.currentState).toBe('stopped')
    expect(isAlive(pid)).toBe(false)
    await pm.stop()
  })

  it('enforces staged artifact size and SHA-256 before spawning', async () => {
    const dir = tempDir()
    const content = Buffer.from(fakeSidecarSource())
    const lock = makeTestLock('agent-interaction-ts-0.2.0.cjs', content)
    const stagedRoot = join(dir, 'resources')
    const stagedDir = join(stagedRoot, 'agent-interaction')
    mkdirSync(stagedDir, { recursive: true })
    const stagedFile = join(stagedDir, lock.entryFile)
    writeFileSync(stagedFile, content)

    verifyLockFileIntegrity(stagedFile, lock.artifacts[lock.entryFile]!)

    // Tamper by appending bytes -> size mismatch
    writeFileSync(stagedFile, Buffer.concat([content, Buffer.from('tampered')]))
    const pm = new AgentInteractionProcessManager({ resourcesRoot: stagedRoot, lock, allowEnvOverride: false })
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_SIZE_MISMATCH' })

    // Same size but different content -> sha mismatch
    const flipped = Buffer.from(content)
    flipped[0] = flipped[0]! ^ 0xff
    writeFileSync(stagedFile, flipped)
    expect(flipped.byteLength).toBe(content.byteLength)
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_HASH_MISMATCH' })

    expect(pm.pid).toBeNull()
  })

  it('refuses a non-regular staged artifact before spawning', async () => {
    const dir = tempDir()
    const content = Buffer.from(fakeSidecarSource())
    const lock = makeTestLock('agent-interaction-ts-0.2.0.cjs', content)
    const stagedRoot = join(dir, 'resources')
    const stagedFile = join(stagedRoot, 'agent-interaction', lock.entryFile)
    mkdirSync(stagedFile, { recursive: true })
    const pm = new AgentInteractionProcessManager({ resourcesRoot: stagedRoot, lock, allowEnvOverride: false })
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_NOT_REGULAR_FILE' })
    expect(pm.pid).toBeNull()
  })

  it('refuses a symlink or Windows junction staged artifact before spawning', async ({ skip }) => {
    const dir = tempDir()
    const content = Buffer.from(fakeSidecarSource())
    const lock = makeTestLock('agent-interaction-ts-0.2.0.cjs', content)
    const stagedRoot = join(dir, 'resources')
    const stagedDir = join(stagedRoot, 'agent-interaction')
    mkdirSync(stagedDir, { recursive: true })
    const stagedFile = join(stagedDir, lock.entryFile)
    const pm = new AgentInteractionProcessManager({ resourcesRoot: stagedRoot, lock, allowEnvOverride: false })
    const realTarget = join(dir, 'target.cjs')
    writeFileSync(realTarget, content)
    try {
      symlinkSync(realTarget, stagedFile)
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      const junctionTarget = `${realTarget}.dir`
      mkdirSync(junctionTarget)
      try {
        symlinkSync(junctionTarget, stagedFile, 'junction')
      } catch (junctionErr) {
        if ((junctionErr as NodeJS.ErrnoException).code === 'EPERM') skip('Windows environment forbids symlinks and junctions')
        throw junctionErr
      }
    }
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_NOT_REGULAR_FILE' })
    expect(pm.pid).toBeNull()
  })

  it.each(['staged', 'explicit'] as const)('rejects missing or tampered pinned Windows supervisor before %s launch', async (entrySource) => {
    const dir = tempDir()
    const content = Buffer.from(fakeSidecarSource())
    const lock = makeTestLock('agent-interaction-ts-0.2.0.cjs', content)
    const helper = Buffer.from('test-supervisor-bytes-not-executable')
    lock.artifacts['windows-job.exe'] = { sha256: sha256Hex(helper), sizeBytes: helper.length, mode: '0755' }
    const resourcesRoot = join(dir, 'resources')
    const stagedDir = join(resourcesRoot, 'agent-interaction')
    mkdirSync(stagedDir, { recursive: true })
    const stagedFile = join(stagedDir, lock.entryFile)
    const helperFile = join(stagedDir, 'windows-job.exe')
    writeFileSync(stagedFile, content)
    const pm = new AgentInteractionProcessManager({
      lock, allowEnvOverride: false,
      ...(entrySource === 'staged' ? { resourcesRoot } : { entryPath: stagedFile, enforceHashForEntryPath: true })
    })
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_MISSING' })
    expect(pm.pid).toBeNull()
    writeFileSync(helperFile, Buffer.concat([helper, Buffer.from('wrong size')]))
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_SIZE_MISMATCH' })
    expect(pm.pid).toBeNull()
    const changed = Buffer.from(helper)
    changed[0] = changed[0]! ^ 0xff
    writeFileSync(helperFile, changed)
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_ARTIFACT_HASH_MISMATCH' })
    expect(pm.pid).toBeNull()
    writeFileSync(helperFile, helper)
    try {
      await expect(pm.start()).resolves.toMatchObject({ protocolVersion: 'agent-interaction/v1' })
      expect(pm.pid).not.toBeNull()
    } finally {
      await pm.stop()
    }
  })

  it('rejects core/adapter version mismatch after hash-verified start and leaves no child running', async () => {
    const dir = tempDir()
    const content = Buffer.from(fakeSidecarSource('9.9.9'))
    const lock = makeTestLock('agent-interaction-ts-0.2.0.cjs', content)
    const stagedDir = join(dir, 'resources', 'agent-interaction')
    mkdirSync(stagedDir, { recursive: true })
    const stagedFile = join(stagedDir, lock.entryFile)
    writeFileSync(stagedFile, content)
    chmodSync(stagedFile, 0o755)

    const pm = new AgentInteractionProcessManager({ resourcesRoot: join(dir, 'resources'), lock, allowEnvOverride: false })
    await expect(pm.start()).rejects.toMatchObject({ code: 'SIDECAR_VERSION_MISMATCH' })
    expect(pm.currentState).toBe('stopped')
    expect(pm.pid).toBeNull()
  })

  it('detects crash, marks in-flight work outcomeUnknown, never auto-restarts or auto-resends, allows explicit restart', async () => {
    const dir = tempDir()
    const scriptPath = join(dir, 'fake-sidecar.cjs')
    writeFileSync(scriptPath, fakeSidecarSource())
    chmodSync(scriptPath, 0o755)

    const onCrash = vi.fn()
    const pm = new AgentInteractionProcessManager({ entryPath: scriptPath, onCrash, allowEnvOverride: false })
    await pm.start()

    const inflight = pm.client.request('fake/crash', { a: 1 })
    await expect(inflight).rejects.toSatisfy((e: unknown) => e instanceof Error && (e as { mayHaveReachedEngine?: boolean }).mayHaveReachedEngine === true)
    await waitFor(() => pm.currentState === 'crashed')
    expect(onCrash).toHaveBeenCalledTimes(1)
    expect(onCrash.mock.calls[0]![0].code).toBe(17)
    expect(pm.pid).toBeNull()

    // Subsequent requests fail fast without reaching a process
    expect(() => pm.client.request('echo')).toThrowError(/not running/)

    // Explicit caller-initiated restart works
    const init2 = await pm.start()
    expect(init2.coreVersion).toBe('0.2.0')
    await pm.stop()
  })

  it('escalates hung sidecar (ignores shutdown and stdin EOF) to SIGKILL on stop()', async () => {
    const dir = tempDir()
    const scriptPath = join(dir, 'hung-sidecar.cjs')
    writeFileSync(scriptPath, fakeSidecarSource())
    chmodSync(scriptPath, 0o755)

    const pm = new AgentInteractionProcessManager({
      entryPath: scriptPath,
      allowEnvOverride: false,
      env: { PATH: process.env.PATH ?? '', FAKE_SIDECAR_HANG: '1' },
      shutdownTimeoutMs: 400
    })
    await pm.start()
    const pid = pm.pid!
    await pm.stop()
    expect(pm.currentState).toBe('stopped')
    expect(isAlive(pid)).toBe(false)
  })

  it('stage-agent-interaction stages into fresh dir, is deterministic and rejects unverified source', async () => {
    const dir = tempDir()
    const from = join(dir, 'src-dist')
    mkdirSync(from)
    const cjsContent = Buffer.from('console.log("sidecar bundle")\n')
    const schemaContent = Buffer.from('{"type":"object"}\n')
    writeFileSync(join(from, 'agent-interaction-ts-0.2.0.cjs'), cjsContent, { mode: 0o755 })
    writeFileSync(join(from, 'protocol-v1.schema.json'), schemaContent)

    const lock: TestLock = {
      ...makeTestLock('agent-interaction-ts-0.2.0.cjs', cjsContent),
      artifacts: {
        'agent-interaction-ts-0.2.0.cjs': { sha256: sha256Hex(cjsContent), sizeBytes: cjsContent.byteLength, mode: '0755' },
        'protocol-v1.schema.json': { sha256: sha256Hex(schemaContent), sizeBytes: schemaContent.byteLength, mode: '0644' }
      }
    }

    const out = join(dir, 'out')
    const res = stageAgentInteraction({ fromDir: from, outDir: out, lock })
    expect(res.ok).toBe(true)
    if (process.platform !== 'win32') expect(statSync(res.entryFile).mode & 0o111).not.toBe(0)
    const manifest1 = readFileSync(join(out, 'manifest.json'), 'utf8')
    stageAgentInteraction({ fromDir: from, outDir: out, lock })
    expect(readFileSync(join(out, 'manifest.json'), 'utf8')).toBe(manifest1)

    // Tampered staged file fails verify
    writeFileSync(join(out, 'protocol-v1.schema.json'), '{"tampered":1}\n')
    expect(() => verifyStagedAgentInteraction(out, lock)).toThrow()

    // Bad source hash refuses staging
    writeFileSync(join(from, 'protocol-v1.schema.json'), '{"type":"array"}\n')
    expect(() => stageAgentInteraction({ fromDir: from, outDir: join(dir, 'out2'), lock })).toThrow(/mismatch/)
    expect(existsSync(join(dir, 'out2'))).toBe(false)
  })

  it.runIf(Boolean(resolveLockedSidecarEntry()))('locked sidecar interop', async () => {
    const entry = resolveLockedSidecarEntry()!
    const codexBin = process.env.TK_MONEY_TEST_CODEX_BINARY || '/usr/local/bin/codex'
    const hasCodex = spawnSync(codexBin, ['--version'], { encoding: 'utf8' }).status === 0

    const bridge = new AgentInteractionEventBridge()
    const pm = new AgentInteractionProcessManager({
      entryPath: entry,
      enforceHashForEntryPath: true,
      codexExecutable: hasCodex ? codexBin : undefined,
      handlers: {
        onEventAppend: (params) => bridge.handleAppendParams(params)
      }
    })
    try {
      const init = await pm.start()
      expect(init.backend).toBe('agent-interaction-ts')
      expect(init.capabilities.runtimes[0]!.runtimeId).toBe('cli_codex')

      // Unsupported runtime explicitly rejected
      await expect(pm.client.openSession({
        sessionId: 'unsupported-1',
        runtimeId: 'cli_unknown',
        generation: 'g1',
        cwd: tmpdir()
      })).rejects.toSatisfy((e: unknown) => e instanceof AgentInteractionRpcError && e.protocolError === 'capability_unsupported')

      if (hasCodex) {
        const cwd = tempDir()
        const open = await pm.client.openSession({
          sessionId: 'real-1',
          runtimeId: 'cli_codex',
          generation: 'g1',
          cwd
        })
        expect(open.nativeSessionId).toBeTruthy()
        const close = await pm.client.closeSession({ sessionId: 'real-1', generation: 'g1' })
        expect(close.state).toBe('tree_cleared')
        bridge.setSessionBinding({ sessionId: 'real-1', generation: 'g1' })
      }
    } finally {
      await pm.stop()
    }
    expect(pm.currentState).toBe('stopped')
  }, 90_000)
})

it('passes proxy and certificate configuration without forwarding secrets or proxy credentials', () => {
  const opts = productionSidecarOptions({
    HTTPS_PROXY: 'http://proxy.example:8080', HTTP_PROXY: 'http://user:pass@proxy.example',
    http_proxy: 'http://proxy.example/?token=secret', NO_PROXY: 'localhost',
    SSL_CERT_FILE: '/test/root.pem', OPENAI_API_KEY: 'secret', ADE_PACKAGED_RESOURCES: '/app'
  })
  expect(opts.extraEnv).toEqual({ HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: 'localhost', SSL_CERT_FILE: '/test/root.pem' })
  expect(opts.allowEnvOverride).toBe(false)
})
