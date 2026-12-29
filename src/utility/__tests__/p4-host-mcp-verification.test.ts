import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { AdeMcpHost } from '../mcp/ade-mcp-host'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'
import { AgentSessionService } from '../agent-session/service'
import { DshAcpSession } from '../runtime/dsh-acp-client'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function postMcp(server: { url: string; headers: Array<{ name: string; value: string }> }, body: unknown): Promise<Response> {
  return fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...Object.fromEntries(server.headers.map((h) => [h.name, h.value]))
    },
    body: JSON.stringify(body)
  })
}

describe('AdeMcpHost 客户端 MCP 握手事实记录（G13）', () => {
  it('按会话凭据记录 initialize / initialized / tools/list 与下发工具名，不记录 token；重签与吊销清除', async () => {
    const dir = tempDir('ade-mcp-handshake-')
    const store = new AdeStore(':memory:')
    cleanups.push(() => store.close())
    const projectId = store.createProject({ name: '握手记录测试', category: 'SaaS' }).id
    const team = ensureDefaultTeam(store, projectId)
    const session = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_agy', surface: 'panel' })
    setAgentSessionMemberBinding(store, session.id, team.manager.id, 'default')

    const mcp = new AdeMcpHost({
      store,
      getSessionState: (sid) => {
        const s = store.getAgentSession(sid)
        return s
          ? { session: s, activeTurn: null, capabilityPassport: null, workspaceRoot: dir, stopBlocked: false }
          : null
      }
    })
    cleanups.push(() => mcp.close())

    const config = await mcp.issueSessionConfig(session.id)
    expect(mcp.readClientHandshake(session.id)).toBeNull()
    expect(mcp.readMcpClientHandshake(session.id)).toBeNull()

    const token = config.headers.find((h) => h.name.toLowerCase() === 'authorization')!.value.slice('Bearer '.length)

    const initRes = await postMcp(config, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    expect(initRes.status).toBe(200)
    let snap = mcp.readClientHandshake(session.id)
    expect(snap).toMatchObject({ initializeSeen: true, initializedNotificationSeen: false, toolsListSeen: false })
    expect(snap?.lastSeenAt).toBeTruthy()

    const noteRes = await postMcp(config, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(noteRes.status).toBe(202)
    expect(mcp.readClientHandshake(session.id)?.initializedNotificationSeen).toBe(true)

    const listRes = await postMcp(config, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    snap = mcp.readClientHandshake(session.id)
    expect(snap?.toolsListSeen).toBe(true)
    expect(snap?.toolNamesCount).toBe(listBody.result.tools.length)
    expect(snap?.lastToolNames).toEqual(listBody.result.tools.map((t) => t.name))
    for (const name of TEAM_MCP_TOOL_DEFINITIONS.map((t) => t.name)) {
      expect(snap?.lastToolNames).toContain(name)
    }
    expect(JSON.stringify(snap)).not.toContain(token)
    expect(snap?.methods).toContain('initialize')
    expect(snap?.methods).toContain('notifications/initialized')
    expect(snap?.methods).toContain('tools/list')

    // 重签凭据（新驱动构建）：旧握手不能替新驱动作证
    await mcp.issueSessionConfig(session.id)
    expect(mcp.readClientHandshake(session.id)).toBeNull()

    mcp.revokeSession(session.id)
    expect(mcp.readClientHandshake(session.id)).toBeNull()
  })
})

describe('AgentSessionService ACP hostMcpStatus 真核验与业务回退（G13）', () => {
  function writeFakeAcp(dir: string, performMcp: boolean): { script: string; dir: string } {
    const script = join(dir, 'fake-acp.mjs')
    writeFileSync(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
async function mcpConnect(servers) {
  const server = Array.isArray(servers) ? servers.find((s) => s.type === 'http') : null
  if (!server) return
  const headers = { 'Content-Type': 'application/json', ...Object.fromEntries((server.headers || []).map((h) => [h.name, h.value])) }
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} }) })
}
let chain = Promise.resolve()
rl.on('line', (line) => {
  chain = chain.then(async () => {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
    } else if (msg.method === 'session/new') {
      if (${performMcp}) await mcpConnect(msg.params?.mcpServers)
      send({ id: msg.id, result: { sessionId: 'native-' + Date.now(), configOptions: [] } })
    } else if (msg.method === 'session/close') {
      send({ id: msg.id, result: {} })
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} })
    }
  }).catch(() => {})
})
`, 'utf-8')
    return { script, dir }
  }

  function makeService(dir: string, performMcp: boolean): { store: AdeStore; service: AgentSessionService } {
    const { script } = writeFakeAcp(dir, performMcp)
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: true,
      agentInteraction: { runtimeBackends: { cli_agy: 'legacy' } },
      createSession: (options) =>
        new DshAcpSession({
          ...options,
          runtimeId: 'cli_agy',
          hostMcpHandshakeTimeoutMs: 250,
          hostMcpHandshakePollMs: 10,
          commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
        })
    })
    cleanups.push(async () => {
      await service.closeAllAndWait(3_000)
      store.close()
    })
    return { store, service }
  }

  it('Agent 接受带 mcpServers 的 session/new 但从不连宿主 MCP：start 正常完成但 hostToolsAttached=false（退信封），verifyAdapter 判 failed', async () => {
    const dir = tempDir('p4-acp-no-connect-')
    const { store, service } = makeService(dir, false)
    const projectId = store.createProject({ name: 'G13 无 MCP 连接', category: 'SaaS' }).id

    const session = await service.open({ projectId, agentRole: 'research', runtimeId: 'cli_agy' })
    expect(session.status).toBe('active')
    expect(service.hostToolsAttached(session.id)).toBe(false)

    const probe = await service.verifyAdapter('cli_agy')
    expect(probe.outcome).toBe('failed')
    expect(probe.mcpAttached).toBe(false)
    expect(probe.hostMcpStatus).toBe('pending')
    expect(probe.reason).toContain('hostMcpStatus=pending')
  })

  it('Agent 真实完成 MCP initialize + tools/list：业务会话挂上宿主工具，verifyAdapter verified', async () => {
    const dir = tempDir('p4-acp-real-connect-')
    const { store, service } = makeService(dir, true)
    const projectId = store.createProject({ name: 'G13 真 MCP 连接', category: 'SaaS' }).id

    const session = await service.open({ projectId, agentRole: 'research', runtimeId: 'cli_agy' })
    expect(session.status).toBe('active')
    expect(service.hostToolsAttached(session.id)).toBe(true)

    const probe = await service.verifyAdapter('cli_agy')
    expect(probe).toMatchObject({ ok: true, outcome: 'verified', mcpAttached: true, hostMcpStatus: 'ready' })
  })
})
