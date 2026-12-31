import { nativeCodexFixture } from './helpers/native-codex-fixture'
import { probeAieAcpModels } from '../agent-interaction/acp-model-discovery'
import { AGENT_INTERACTION_PROTOCOL_SOURCE } from '../../shared/agent-interaction-contracts'
import { runAieAcpOnce } from '../agent-interaction/acp-one-shot'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { captureProcessTree } from '../runtime/run-controller'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import {
  ensureSessionAdapterVerified,
  freshSessionAdapterVerification,
  sessionAdapterConfigDigest
} from '../agent-session/session-adapter-verification'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import { agentInteractionPolicyFromEnv } from '../agent-interaction/lazy-handle'
import { createSharedFakeCodex, readFakeLog } from './helpers/shared-fake-codex-app-server'

const SIDECAR_ENTRY = resolveLockedSidecarEntry()

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

/** Fake ACP agent that really calls host ADE MCP HTTP initialize + tools/list on session/new, and tools/call on prompt. */
function writeMcpConnectedFakeAcp(dir: string): string {
  const script = join(dir, 'fake-acp-mcp-connected.mjs')
  writeFileSync(script, `
import readline from 'node:readline'
import fs from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
const logFile = process.env.TEST_MCP_WIRE_LOG || ''
let counter = 0
async function mcpRequest(server, method, params, id) {
  const headers = { 'Content-Type': 'application/json', ...Object.fromEntries((server.headers || []).map((h) => [h.name, h.value])) }
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }) })
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = { raw: text } }
  return { status: res.status, body }
}
async function mcpConnect(servers) {
  const server = Array.isArray(servers) ? servers.find((s) => s.type === 'http') : null
  if (!server) return null
  const init = await mcpRequest(server, 'initialize', { protocolVersion: '2024-11-05' }, 11)
  await mcpRequest(server, 'notifications/initialized', undefined)
  const list = await mcpRequest(server, 'tools/list', {}, 12)
  const toolNames = list.body?.result?.tools?.map((t) => t.name) || []
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ kind: 'mcp', status: list.status, toolsCount: toolNames.length }) + '\\n')
  return server
}
let chain = Promise.resolve()
rl.on('line', (line) => {
  chain = chain.then(async () => {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } })
    } else if (msg.method === 'session/new') {
      const server = await mcpConnect(msg.params?.mcpServers)
      counter += 1
      globalThis.__mcpServer = server
      send({ id: msg.id, result: { sessionId: 'native-acp-' + counter, configOptions: [] } })
    } else if (msg.method === 'session/resume') {
      send({ id: msg.id, result: { configOptions: [] } })
    } else if (msg.method === 'session/prompt') {
      const server = globalThis.__mcpServer
      let marker = 'NO_MCP_SERVER'
      if (server) {
        const call = await mcpRequest(server, 'tools/call', { name: 'ade_work_order_read', arguments: {} }, 13)
        marker = call.status === 200 && !call.body?.error ? 'MCP_TOOL_CALL_OK' : 'MCP_TOOL_CALL_FAILED_' + call.status
        if (logFile) fs.appendFileSync(logFile, JSON.stringify({ kind: 'tool_call', status: call.status, hasResult: Boolean(call.body?.result) }) + '\\n')
      }
      send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: marker } } } })
      send({ id: msg.id, result: { stopReason: 'end_turn' } })
    } else if (msg.method === 'session/close') {
      send({ id: msg.id, result: {} })
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} })
    }
  }).catch(() => {})
})
`, 'utf-8')
  return script
}

/** Fake ZCode app-server that speaks raw envelopes (no jsonrpc) and logs method calls. */
function writeFakeZcodeAppServer(dir: string): { script: string; logFile: string } {
  const script = join(dir, 'fake-zcode-app-server.cjs')
  const logFile = join(dir, 'zcode-wire-log.jsonl')
  writeFileSync(script, `
const readline = require('node:readline');
const { appendFileSync } = require('node:fs');
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const logFile = ${JSON.stringify(logFile)};
const sessionId = 'sess_fake_zcode_1';
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if ('jsonrpc' in msg) {
    send({ id: 'invalid-message', error: { code: -32600, message: 'Invalid ZCode Protocol message' } });
    return;
  }
  if (msg.method) appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params || {} }) + '\\n');
  if (msg.method === 'session/requestRuntimePreferences' || msg.method === 'interaction/requestPermission') return;
  if (msg.method === 'session/create') {
    send({ id: msg.id, result: {
      protocol: { name: 'ZCode Protocol', version: 1 },
      session: { sessionId },
      settings: { model: { available: [
        { ref: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' }, label: 'GLM-5.4', default: true }
      ] } }
    } });
    return;
  }
  if (msg.method === 'session/setModel' || msg.method === 'session/setThoughtLevel' || msg.method === 'session/subscribe') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/send') {
    send({ id: msg.id, result: { accepted: true, sessionId, stateRevision: 1 } });
    send({ method: 'session/event', params: { sessionId, turnId: 'z_turn_1', type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ZCODE_AIE_OK' } } });
    send({ method: 'v4/telemetry/event', params: { sessionId, turnId: 'z_turn_1', kind: 'turn.terminal', status: 'success' } });
    return;
  }
  if (msg.method === 'session/stop') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/close') {
    send({ id: msg.id, result: { closed: true } });
    return;
  }
  if (msg.method === 'session/resume') {
    send({ id: msg.id, error: { code: -32004, message: 'Session not found' } });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`, 'utf-8')
  return { script, logFile }
}

describe('AgentSessionService × AIE sidecar integration (cli_codex default AIE with zero legacy fallback, ACP default routing verified)', () => {
  it('agentInteractionPolicyFromEnv only enables explicitly listed runtimes and leaves unset env to the default policy', () => {
    expect(agentInteractionPolicyFromEnv({})).toBeUndefined()
    expect(agentInteractionPolicyFromEnv({ TK_MONEY_AGENT_INTERACTION_RUNTIMES: '  ' })).toBeUndefined()
    expect(
      agentInteractionPolicyFromEnv({ TK_MONEY_AGENT_INTERACTION_RUNTIMES: 'cli_codex, cli_kimi,cli_codex' })
    ).toEqual({
      defaultBackend: 'legacy',
      runtimeBackends: { cli_codex: 'agent-interaction-ts', cli_kimi: 'agent-interaction-ts' }
    })
  })

  it('cli_codex defaults to AIE fingerprint (even if policy asks for legacy), and options.createSession mock still wins', async () => {
    const dir = makeTempDir('t2a-default-')
    const store = new AdeStore(':memory:')
    let mockCalls = 0
    const fakeHandle = {
      capabilities: { streams: true, structuredOutput: false },
      sessionId: 'mock-native',
      isClosed: false,
      start: async () => ({ sessionId: 'mock-native' }),
      prompt: async () => ({ stopReason: 'end_turn', text: 'mocked' }),
      close: () => undefined,
      waitForExit: async () => undefined
    }
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (_opts: SessionDriverOptions) => {
        mockCalls += 1
        return fakeHandle as never
      },
      // 显式策略也无法把已切默认的 cli_codex 退回 legacy；createSession mock 注入仍必须优先（SPEC §7）
      agentInteraction: { runtimeBackends: { cli_codex: 'legacy' } }
    })
    try {
      const defaultService = new AgentSessionService(store, { dataDir: dir, createSession: () => fakeHandle as never })
      const forcedLegacyPolicy = new AgentSessionService(store, {
        dataDir: dir,
        createSession: () => fakeHandle as never,
        agentInteraction: { defaultBackend: 'legacy', runtimeBackends: { cli_codex: 'legacy' } }
      })
      const defaultFp = defaultService.sessionAdapterFingerprint('cli_codex')!
      expect(defaultFp.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      expect(defaultFp.adapterVersion).toBe(sessionAdapterVersion('cli_codex'))
      // cli_codex 已切唯一生产驱动，指纹不受 legacy 策略字段影响（零运行时回退开关）
      expect(forcedLegacyPolicy.sessionAdapterFingerprint('cli_codex')).toEqual(defaultFp)
      for (const runtimeId of ['cli_dsh', 'cli_kimi', 'cli_agy', 'cli_mcode'] as const) {
        expect(defaultService.sessionAdapterFingerprint(runtimeId)!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
        expect(forcedLegacyPolicy.sessionAdapterFingerprint(runtimeId)!.adapterVersion).toBe(sessionAdapterVersion(runtimeId, 'legacy'))
      }
      expect(defaultService.sessionAdapterFingerprint('cli_zcode')!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      expect(forcedLegacyPolicy.sessionAdapterFingerprint('cli_zcode')!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      expect(service.sessionAdapterFingerprint('cli_codex')!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      defaultService.closeAll()
      forcedLegacyPolicy.closeAll()
      expect(mockCalls).toBe(0)

      // 实际构建一次驱动验证 mock 被调用且不会走 sidecar
      const project = store.createProject({ name: 'mock 优先项目', category: 'SaaS', projectDir: dir } as Parameters<AdeStore['createProject']>[0])
      const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex' })
      expect(mockCalls).toBe(1)
      service.close(session.id)
    } finally {
      service.closeAll()
      store.close()
    }
  }, 20_000)

  it.runIf(Boolean(SIDECAR_ENTRY) && AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion !== '0.6.9')(
    'reads ACP model options through the pinned sidecar without dispatching a prompt',
    async () => {
      const dir = makeTempDir('aie-acp-model-discovery-')
      const script = join(dir, 'models.mjs')
      writeFileSync(script, `
import readline from 'node:readline'
const io = readline.createInterface({ input: process.stdin })
io.on('line', (line) => {
  const request = JSON.parse(line)
  const responses = {
    initialize: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
    'session/new': { sessionId: 'models', models: {
      currentModelId: 'actual-kimi', availableModels: [{ modelId: 'actual-kimi', name: 'Actual Kimi' }]
    } },
    'session/close': {}
  }
  if (request.method === 'session/prompt' || request.method === 'session/set_model') process.exit(1)
  if (request.id !== undefined) process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: request.id, result: responses[request.method] ?? {}
  }) + '\\n')
})
`)
      const result = await probeAieAcpModels('cli_kimi', {
        workDir: dir,
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
      })
      expect(result).toMatchObject({
        runtimeId: 'cli_kimi', models: [{ id: 'actual-kimi', label: 'Actual Kimi', isDefault: true }], effortOptions: []
      })
    }
  )

  it.runIf(Boolean(SIDECAR_ENTRY))('runs one-shot ACP through the pinned sidecar', async () => {
    const dir = makeTempDir('aie-acp-once-')
    const script = writeMcpConnectedFakeAcp(dir)
    const result = await runAieAcpOnce({
      runtimeId: 'cli_kimi',
      workDir: dir,
      logPath: join(dir, 'once.log'),
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script },
      prompt: 'one-shot structured route',
      timeoutMs: 5_000
    })
    expect(result.text).toContain('NO_MCP_SERVER')
  }, 20_000)

  it.runIf(Boolean(SIDECAR_ENTRY))(
    'cli_codex sidecar business sessions pass verifyAdapter, persist verified record under isolated fingerprint, and never borrow legacy fingerprint',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const dir = makeTempDir('t2a-codex-')
      const workDir = join(dir, 'work')
      mkdirSync(workDir, { recursive: true })
      const fakeCodex = createSharedFakeCodex(join(dir, 'fake-codex'), {})

      const store = new AdeStore(':memory:')
      store.updateAppSettings({ agentAutoName: false })
      const sidecarService = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: true,
        // 不传 runtimeBackends：直接验证 cli_codex 业务默认即 AIE sidecar
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            codexExecutable: nativeCodexFixture(fakeCodex),
            allowEnvOverride: false
          }
        }
      })

      try {
        const sidecarFp = sidecarService.sessionAdapterFingerprint('cli_codex')!
        expect(sidecarFp.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
        // 模拟历史 legacy verified 记录键（旧 adapterVersion + 旧 configDigest）：绝不能命中 sidecar 的验证结果
        const historicalLegacyFp = {
          ...sidecarFp,
          adapterVersion: 'codex-app-server-session/v3',
          configDigest: sessionAdapterConfigDigest({ mcpToolNames: null })
        }

        // 真 verifyAdapter：驱动构造与业务完全一致（真实签发宿主 MCP token），走真实 0.6.0 sidecar
        const probe = await sidecarService.verifyAdapter('cli_codex', { timeoutMs: 20_000 })
        expect(probe).toMatchObject({
          ok: true,
          outcome: 'verified',
          adapterVersion: AIE_SESSION_DRIVER_ADAPTER_VERSION,
          mcpAttached: true,
          hostMcpStatus: 'ready',
          started: true,
          closed: true,
          processExited: true
        })

        // 写宿主验证记录并核对跨 backend 隔离
        const verification = await ensureSessionAdapterVerified({
          service: sidecarService,
          store,
          runtimeId: 'cli_codex',
          force: true
        })
        expect(verification.result).toBe('verified')
        const foundSidecar = freshSessionAdapterVerification(store, sidecarFp, Date.now())
        expect(foundSidecar?.result).toBe('verified')
        expect(freshSessionAdapterVerification(store, historicalLegacyFp, Date.now())).toBeNull()

        // 真实业务会话 open + send + closeSession 走 AIE sidecar（假引擎日志核对 turn/start 确实到达）
        const project = store.createProject({ name: 'AIE Codex 业务会话', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0])
        const session = await sidecarService.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })
        expect(session.status).toBe('active')
        expect(sidecarService.hostToolsAttached(session.id)).toBe(true)

        const sent = await sidecarService.send(session.id, 'hello-sidecar-business')
        expect(sent.text).toContain('REPLY:')
        expect(sent.text).toContain('hello-sidecar-business')
        expect(countTurnStarts(fakeCodex)).toBe(1)

        const journal = readFileSync(join(dir, 'agent-interaction', 'journal', 'agent-interaction.sqlite'))
        expect(journal.subarray(0, 16).toString()).toBe('SQLite format 3\0')
        expect(journal.includes(Buffer.from('hello-sidecar-business'))).toBe(false)

        await sidecarService.closeSession(session.id, { timeoutMs: 6_000 })
      } finally {
        await sidecarService.closeAllAndWait(6_000)
                store.close()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY)).each(['cli_dsh', 'cli_kimi', 'cli_agy', 'cli_mcode'] as const)(
    '%s default sidecar route completes MCP handshake and calls a host MCP tool',
    async (runtimeId) => {
      if (!SIDECAR_ENTRY) throw new Error('missing sidecar')
      const dir = makeTempDir('t2a-ag-c-')
      const workDir = join(dir, 'work')
      mkdirSync(workDir, { recursive: true })
      const fakeAcpScript = writeMcpConnectedFakeAcp(dir)
      const mcpLog = join(dir, 'mcp-wire-log.jsonl')

      const store = new AdeStore(':memory:')
      store.updateAppSettings({ agentAutoName: false })
      const service = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: true,
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            allowEnvOverride: false,
            extraEnv: {
              AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({
                [runtimeId]: {
                  executable: process.execPath,
                  args: [fakeAcpScript, 'acp'],
                  env: { TEST_MCP_WIRE_LOG: mcpLog },
                  envPolicy: 'isolated'
                }
              })
            }
          }
        }
      })

      try {
        const probe = await service.verifyAdapter(runtimeId, { timeoutMs: 25_000 })
        expect(probe).toMatchObject({
          ok: true,
          outcome: 'verified',
          runtimeId,
          mcpAttached: true,
          hostMcpStatus: 'ready',
          closed: true,
          processExited: true
        })

        const project = store.createProject({ name: 'AIE ACP 真 MCP 会话', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0])
        const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId, surface: 'panel' })
        expect(session.status).toBe('active')
        expect(service.hostToolsAttached(session.id)).toBe(true)

        // 发一轮提示词：假 Agent 在 prompt 内用宿主签发的 token 真实调用宿主 MCP tools/call（ade_work_order_read）
        const sent = await service.send(session.id, '触发真实 MCP 工具调用')
        expect(sent.text).toContain('MCP_TOOL_CALL_OK')

        const toolLogText = readFileSync(mcpLog, 'utf8')
        const toolCalls = toolLogText.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; hasResult?: boolean })
        expect(toolCalls.some((e) => e.kind === 'tool_call' && e.hasResult === true)).toBe(true)

        await service.closeSession(session.id, { timeoutMs: 8_000 })
      } finally {
        await service.closeAllAndWait(8_000)
        store.close()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY))(
    'cli_zcode default sidecar route opens, streams, closes, and persists durable turn receipt',
    async () => {
      if (!SIDECAR_ENTRY) throw new Error('missing sidecar')
      const dir = makeTempDir('t2a-zcode-')
      const workDir = join(dir, 'work')
      mkdirSync(workDir, { recursive: true })
      const { script, logFile } = writeFakeZcodeAppServer(dir)
      const store = new AdeStore(':memory:')
      store.updateAppSettings({ agentAutoName: false })
      const service = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: true,
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            allowEnvOverride: false,
            extraEnv: {
              AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({
                cli_zcode: {
                  executable: process.execPath,
                  args: [script, 'app-server'],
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
        }
      })
      try {
        const project = store.createProject({ name: 'AIE ZCode 会话', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0])
        const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_zcode', surface: 'panel' })
        expect(session.status).toBe('active')
        expect(service.hostToolsAttached(session.id)).toBe(false)
        const sent = await service.send(session.id, 'hello zcode')
        expect(sent.text).toContain('ZCODE_AIE_OK')
        const methods = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { method: string }).method)
        expect(methods).toContain('session/subscribe')
        expect(methods).toContain('session/send')
        const setModel = readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; params?: { persistAsWorkspaceLastUsed?: boolean } })
          .find((entry) => entry.method === 'session/setModel')
        expect(setModel?.params?.persistAsWorkspaceLastUsed).toBe(false)
        const terminalReceipts = store.db.prepare("SELECT COUNT(*) AS n FROM agent_interaction_receipts WHERE kind = 'turn.completed' AND runtime_id = 'cli_zcode'").get() as { n: number }
        expect(terminalReceipts.n).toBeGreaterThan(0)
        await service.closeSession(session.id, { timeoutMs: 8_000 })
      } finally {
        await service.closeAllAndWait(8_000)
        store.close()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY))(
    'sidecar SIGKILL transport loss: old handle closes, next business send restarts sidecar and recovers same native session, receipts persisted',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const dir = makeTempDir('t2c-reconnect-')
      const workDir = join(dir, 'work')
      mkdirSync(workDir, { recursive: true })
      const fakeCodex = createSharedFakeCodex(join(dir, 'fake-codex'), {})

      const store = new AdeStore(join(dir, 'business.sqlite'), dir)
      store.updateAppSettings({ agentAutoName: false })
      const service = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: true,
        // cli_codex 默认即 AIE，只固定锁定 bundle entry 与 fake codex 路径
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            codexExecutable: nativeCodexFixture(fakeCodex),
            allowEnvOverride: false
          }
        }
      })

      const killTestSidecarTree = (required = true): number => {
        // Match only a direct child of the Vitest worker and the exact locked entry.
        let candidates: Array<{ pid: number; args: string }>
        if (process.platform === 'win32') {
          const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            'Get-CimInstance Win32_Process -Filter "ParentProcessId = '+process.pid+'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'
          ], { encoding: 'utf8', windowsHide: true })
          const rows = JSON.parse(json || '[]')
          candidates = (Array.isArray(rows) ? rows : [rows]).map(row => ({pid: Number(row.ProcessId), args: String(row.CommandLine)}))
        } else {
          const out = execFileSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8' })
          candidates = out.split('\n').flatMap(line => {
            const row = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
            return row && Number(row[2]) === process.pid ? [{ pid: Number(row[1]), args: row[3]! }] : []
          })
        }
        const matched = candidates.filter(row => row.args.replaceAll('\\', '/').includes(SIDECAR_ENTRY!.replaceAll('\\', '/')))
        if (!required && matched.length === 0) return 0
        expect(matched).toHaveLength(1)
        const pid = matched[0]!.pid
        const snapshot = captureProcessTree(pid)
        expect(snapshot.complete).toBe(true)
        for (const childPid of snapshot.pids.filter((childPid) => childPid !== pid)) {
          try { process.kill(childPid, 'SIGKILL') } catch { /* exited */ }
        }
        process.kill(pid, 'SIGKILL')
        return pid
      }

      try {
        const project = store.createProject({ name: 'AIE 重连业务会话', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0])
        const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })
        const first = await service.send(session.id, 'turn-before-sidecar-kill')
        expect(first.text).toContain('turn-before-sidecar-kill')
        const nativeIdBefore = store.getAgentSession(session.id)?.nativeSessionId
        expect(nativeIdBefore).toBeTruthy()

        const receiptsBefore = Number((store.db.prepare('SELECT COUNT(*) AS n FROM agent_interaction_receipts').get() as { n: number }).n)
        expect(receiptsBefore).toBeGreaterThan(0)
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM agent_interaction_receipts WHERE kind = 'turn.completed'").get()).toMatchObject({ n: 1 })

        // 直接 SIGKILL sidecar（不经宿主优雅关闭），验证传输断开检测与后续重连
        const killedPid = killTestSidecarTree()
        expect(killedPid).toBeGreaterThan(0)

        const manager = (service as unknown as { manager: { get(id: string): unknown } }).manager
        const deadline = Date.now() + 10_000
        while (manager.get(session.id) !== null && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100))
        }
        expect(manager.get(session.id)).toBeNull()

        const second = await service.send(session.id, 'turn-after-sidecar-restart')
        expect(second.text).toContain('turn-after-sidecar-restart')
        expect(store.getAgentSession(session.id)?.nativeSessionId).toBe(nativeIdBefore)

        const reqs = readFakeLog(dirname(fakeCodex).endsWith('fake-codex') ? dirname(fakeCodex) : fakeCodex)
          .filter((e) => e.kind === 'req')
        expect(reqs.filter((e) => e.method === 'turn/start')).toHaveLength(2)
        expect(reqs.filter((e) => e.method === 'thread/resume').length).toBeGreaterThanOrEqual(1)

        const receiptsAfter = Number((store.db.prepare('SELECT COUNT(*) AS n FROM agent_interaction_receipts').get() as { n: number }).n)
        expect(receiptsAfter).toBeGreaterThan(receiptsBefore)

        await service.closeSession(session.id, { timeoutMs: 8_000 })
      } finally {
        await service.closeAllAndWait(8_000)
        killTestSidecarTree(false)
        store.close()
      }
    },
    90_000
  )
})

function countTurnStarts(_dir: string): number {
  // createSharedFakeCodex 的目录为 join(fakeRoot, 'fake-codex') 时日志位于该目录 requests.jsonl；_dir 传 fake script 路径时取 dirname
  const dir = _dir.endsWith('.cjs') ? dirname(_dir) : _dir
  return readFakeLog(dir).filter((e) => e.kind === 'req' && e.method === 'turn/start').length
}
