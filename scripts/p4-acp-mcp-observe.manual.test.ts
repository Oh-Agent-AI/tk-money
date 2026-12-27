import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AdeStore } from '../src/utility/db/store'
import { setAgentSessionMemberBinding } from '../src/utility/db/team-contexts'
import { ensureDefaultTeam } from '../src/utility/db/team-collaboration'
import { AdeMcpHost } from '../src/utility/mcp/ade-mcp-host'
import { DshAcpSession, type DshAcpRuntimeId, type AcpMcpHttpServer } from '../src/utility/runtime/dsh-acp-client'
import { AgentSessionService } from '../src/utility/agent-session/service'

interface WireEvent {
  relMs: number
  dir: 'client->mcp' | 'mcp->client'
  method: string | null
  id?: string | number | null
  toolNames?: string[]
  status?: number
}

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterAll(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore cleanup */ }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function startRecordingProxy(targetUrl: string, events: WireEvent[], startedAt: () => number): Promise<{ url: string; close: () => Promise<void> }> {
  const target = new URL(targetUrl)
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      let parsed: unknown
      try { parsed = JSON.parse(body.toString('utf8')) } catch { parsed = null }
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        const m = item && typeof item === 'object' ? (item as Record<string, unknown>).method : null
        events.push({ relMs: Date.now() - startedAt(), dir: 'client->mcp', method: typeof m === 'string' ? m : null, id: (item as { id?: string | number })?.id ?? null })
      }
      const proxyReq = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: req.method,
          headers: { ...req.headers, host: target.host }
        },
        (proxyRes) => {
          const resChunks: Buffer[] = []
          proxyRes.on('data', (c: Buffer) => resChunks.push(c))
          proxyRes.on('end', () => {
            const resBody = Buffer.concat(resChunks).toString('utf8')
            try {
              const decoded = JSON.parse(resBody)
              for (const msg of Array.isArray(decoded) ? decoded : [decoded]) {
                if (msg && typeof msg === 'object' && msg.result && Array.isArray(msg.result.tools)) {
                  const toolNames = msg.result.tools.map((t: { name?: string }) => String(t?.name ?? ''))
                  events.push({ relMs: Date.now() - startedAt(), dir: 'mcp->client', method: 'tools/list#result', toolNames, status: proxyRes.statusCode })
                }
              }
            } catch { /* non-json response */ }
            res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers)
            res.end(resBody)
          })
        }
      )
      proxyReq.on('error', (err) => {
        res.writeHead(502)
        res.end(JSON.stringify({ error: String(err) }))
      })
      proxyReq.end(body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('proxy listen failed')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function observeRuntime(runtimeId: DshAcpRuntimeId, sendPrompt: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `p4-mcp-${runtimeId}-`))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const projectId = store.createProject({ name: `P4 ${runtimeId} MCP probe`, category: 'SaaS' }).id
  const team = ensureDefaultTeam(store, projectId)
  const sessionRow = store.createAgentSession({ projectId, agentRole: 'research', runtimeId, surface: 'panel', purpose: 'interactive' })
  setAgentSessionMemberBinding(store, sessionRow.id, team.manager.id, 'default')

  const mcp = new AdeMcpHost({
    store,
    getSessionState: (sid) => {
      const s = store.getAgentSession(sid)
      if (!s) return null
      return { session: s, activeTurn: { runId: null, aborted: false, turnId: 'observe-turn' }, capabilityPassport: null, workspaceRoot: dir, stopBlocked: false }
    }
  })
  cleanups.push(() => mcp.close())
  const hostConfig = await mcp.issueSessionConfig(sessionRow.id)
  const events: WireEvent[] = []
  let t0 = Date.now()
  const proxy = await startRecordingProxy(hostConfig.url, events, () => t0)
  cleanups.push(() => proxy.close())
  const mcpServer: AcpMcpHttpServer = { ...hostConfig, url: proxy.url }

  const session = new DshAcpSession({
    runtimeId,
    workDir: dir,
    logPath: join(dir, 'session.log'),
    sessionPersistence: 'ephemeral',
    mcpServers: [mcpServer],
    readHostMcpHandshake: () => mcp.readClientHandshake(sessionRow.id),
    onPermission: () => null
  })
  cleanups.push(async () => {
    session.close()
    await session.waitForExit(3_000).catch(() => undefined)
  })

  t0 = Date.now()
  let startError: string | null = null
  let startedId: string | null = null
  try {
    const started = await session.start()
    startedId = started.sessionId
  } catch (error) {
    startError = error instanceof Error ? error.message : String(error)
  }
  const atStartReturn = Date.now() - t0
  const eventsAtStartReturn = events.map((e) => ({ ...e }))
  await new Promise((r) => setTimeout(r, 5_000))
  const atAfter5s = Date.now() - t0
  const eventsAfter5s = events.map((e) => ({ ...e }))
  const statusAtStartReturn = session.hostMcpStatus
  const statusAfter5s = session.hostMcpStatus
  const hostHandshakeSnapshot = mcp.readClientHandshake(sessionRow.id)

  let promptOutcome: unknown = null
  if (sendPrompt && !session.isClosed && startedId) {
    try {
      const r = await session.prompt('请只回复 OK 两个字母，不要调用任何工具。', { timeoutMs: 60_000 })
      promptOutcome = { stopReason: r.stopReason, text: r.text.slice(0, 200) }
    } catch (error) {
      promptOutcome = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  const finalEvents = events.map((e) => ({ ...e }))
  const summary = {
    runtimeId,
    startError,
    startedId,
    atStartReturnMs: atStartReturn,
    atAfter5sMs: atAfter5s,
    hostMcpStatusAtStartReturn: statusAtStartReturn,
    hostMcpStatusAfter5s: statusAfter5s,
    hostHandshakeSnapshot,
    wireAtStartReturn: eventsAtStartReturn,
    wireAfter5s: eventsAfter5s,
    promptOutcome,
    wireFinal: finalEvents,
    toolsListToolNames: finalEvents.filter((e) => e.method === 'tools/list#result').map((e) => e.toolNames)
  }
  console.log(`[P4-OBSERVE ${runtimeId}] ${JSON.stringify(summary, null, 2)}`)
  store.close()
  expect(startError).toBeNull()
  expect(statusAtStartReturn).toBe('ready')
  expect(hostHandshakeSnapshot?.toolsListSeen).toBe(true)
}

describe('P4 ACP host MCP handshake real-machine verification with production DshAcpSession', () => {
  it('cli_agy acp: session/new + 5s grace, then minimal prompt', async () => {
    await observeRuntime('cli_agy', true)
  }, 180_000)

  it('cli_dsh bundled acp: session/new + 5s grace, then minimal prompt if start succeeded', async () => {
    process.env.ADE_DSH_NODE_EXECUTABLE ??= process.execPath
    await observeRuntime('cli_dsh', true)
  }, 180_000)
})


describe('P4 real-machine service.verifyAdapter (zero-prompt handshake + real MCP + close/exit)', () => {
  it('service.verifyAdapter(cli_agy) real machine verified with hostMcpStatus=ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p4-verify-agy-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, { dataDir: dir, mcpEnabled: true })
    try {
      const probe = await service.verifyAdapter('cli_agy', { timeoutMs: 90_000 })
      console.log('[P4-VERIFY cli_agy]', JSON.stringify({
        ok: probe.ok, outcome: probe.outcome, mcpAttached: probe.mcpAttached, hostMcpStatus: probe.hostMcpStatus,
        adapterVersion: probe.adapterVersion, closed: probe.closed, processExited: probe.processExited,
        steps: probe.steps, reason: probe.reason
      }, null, 2))
      expect(probe.outcome).toBe('verified')
    } finally {
      await service.closeAllAndWait(3_000)
      store.close()
    }
  }, 150_000)

  it('service.verifyAdapter(cli_dsh) bundled real machine verified without model prompt / API key', async () => {
    process.env.ADE_DSH_NODE_EXECUTABLE ??= process.execPath
    const dir = mkdtempSync(join(tmpdir(), 'p4-verify-dsh-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, { dataDir: dir, mcpEnabled: true })
    try {
      const probe = await service.verifyAdapter('cli_dsh', { timeoutMs: 90_000 })
      console.log('[P4-VERIFY cli_dsh]', JSON.stringify({
        ok: probe.ok, outcome: probe.outcome, mcpAttached: probe.mcpAttached, hostMcpStatus: probe.hostMcpStatus,
        adapterVersion: probe.adapterVersion, closed: probe.closed, processExited: probe.processExited,
        steps: probe.steps, reason: probe.reason
      }, null, 2))
      expect(probe.outcome).toBe('verified')
    } finally {
      await service.closeAllAndWait(3_000)
      store.close()
    }
  }, 150_000)
})
