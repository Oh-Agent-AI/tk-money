import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { verifyAndRecordSessionAdapter } from '../agent-session/session-adapter-verification'
import { setTeamWorkMemoryEnabled, setAgentSessionMemberBinding } from '../db/team-contexts'
import { AdeStore } from '../db/store'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { DshAcpSession } from '../runtime/dsh-acp-client'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function mcpTokens(options: SessionDriverOptions): string[] {
  const servers = (options as { mcpServers?: Array<{ headers?: Array<{ name: string; value: string }> }> }).mcpServers ?? []
  return servers
    .flatMap((server) => server.headers ?? [])
    .filter((header) => header.name.toLowerCase() === 'authorization')
    .map((header) => header.value)
}

class StubDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  closed = false
  private id = ''

  constructor(private readonly options: SessionDriverOptions) {}

  get sessionId(): string {
    return this.id
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    this.id = this.options.resumeSessionId || `native-${Math.random().toString(36).slice(2, 10)}`
    return { sessionId: this.id, modelUsed: this.options.modelOverride ?? null }
  }

  async prompt(_text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
    return { stopReason: 'end_turn', text: 'ok' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface ServiceHarness {
  store: AdeStore
  service: AgentSessionService
  options: SessionDriverOptions[]
}

function makeService(store: AdeStore, dataDir: string): ServiceHarness {
  const options: SessionDriverOptions[] = []
  const service = new AgentSessionService(store, {
    dataDir,
    createSession: (driverOptions) => {
      options.push(driverOptions)
      return new StubDriver(driverOptions)
    }
  })
  return { store, service, options }
}

function botOpenInput(projectId: string) {
  return { projectId, agentRole: 'coordinator' as const, runtimeId: 'cli_dsh' as const, surface: 'bot' as const }
}

describe('默认管家（surface=bot）closed 会话跨重启复用', () => {
  it('跨重启启动把 active 置 closed 后，bot open 复用同一行、回 active、按 nativeSessionId resume 并签发新 MCP token', async () => {
    const dir = makeTempDir('bot-reopen-db-')
    const dbPath = join(dir, 'ade.db')
    const dataDir = join(dir, 'runtime')

    const store1 = new AdeStore(dbPath)
    const projectId = store1.createProject({ name: '管家重启项目', category: 'SaaS' }).id
    const h1 = makeService(store1, dataDir)
    const first = await h1.service.open(botOpenInput(projectId))
    expect(first.status).toBe('active')
    expect(first.nativeSessionId).toBeTruthy()
    expect(h1.options).toHaveLength(1)
    expect(h1.options[0]!.resumeSessionId).toBeNull()
    const token1 = mcpTokens(h1.options[0]!)[0]
    expect(token1).toMatch(/^Bearer /)

    await h1.service.closeAllAndWait()
    // 模拟进程退出前仍留了一条 active 行：下次启动构造服务时会被统一置 closed
    store1.updateAgentSession(first.id, { status: 'active' })
    store1.close()

    const store2 = new AdeStore(dbPath)
    const h2 = makeService(store2, dataDir)
    cleanups.push(async () => {
      await h2.service.closeAllAndWait()
      store2.close()
    })
    const afterBoot = store2.getAgentSession(first.id)!
    expect(afterBoot.status).toBe('closed')
    expect(afterBoot.nativeSessionId).toBe(first.nativeSessionId)

    const reopened = await h2.service.open(botOpenInput(projectId))
    expect(reopened.id).toBe(first.id)
    expect(reopened.status).toBe('active')
    expect(reopened.nativeSessionId).toBe(first.nativeSessionId)
    expect(h2.options).toHaveLength(1)
    expect(h2.options[0]!.resumeSessionId).toBe(first.nativeSessionId)
    const token2 = mcpTokens(h2.options[0]!)[0]
    expect(token2).toMatch(/^Bearer /)
    expect(token2).not.toBe(token1)
    expect(h2.service.hostToolsAttached(reopened.id)).toBe(true)
    expect(h2.service.listSessions(projectId).filter((s) => s.surface === 'bot' && s.status === 'active')).toHaveLength(1)

    const again = await h2.service.open(botOpenInput(projectId))
    expect(again.id).toBe(first.id)
    expect(h2.options).toHaveLength(1)
  })

  it('真实 DshAcpSession 跨重启重开 closed bot：走 session/resume，携带旧 sessionId 与全新 MCP token', async () => {
    const dir = makeTempDir('bot-reopen-acp-')
    const dbPath = join(dir, 'ade.db')
    const dataDir = join(dir, 'runtime')
    const script = join(dir, 'fake-acp.mjs')
    const callsFile = join(dir, 'calls.jsonl')
    writeFileSync(
      script,
      `import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
async function performMcpHandshake(servers) {
  const server = Array.isArray(servers) ? servers[0] : null
  if (!server || server.type !== 'http') return
  const headers = { 'Content-Type': 'application/json', ...Object.fromEntries((server.headers || []).map((h) => [h.name, h.value])) }
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) })
}
let chain = Promise.resolve()
rl.on('line', (line) => {
  chain = chain.then(async () => {
  const msg = JSON.parse(line)
  if (msg.method) appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    await performMcpHandshake(msg.params?.mcpServers)
    send({ id: msg.id, result: { sessionId: 'native-acp-bot-1', configOptions: [] } })
  } else if (msg.method === 'session/resume') {
    await performMcpHandshake(msg.params?.mcpServers)
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
  }).catch((err) => { process.stderr.write(String(err) + '\\n') })
})
`,
      'utf-8'
    )

    const makeAcpService = (store: AdeStore) =>
      new AgentSessionService(store, {
        dataDir,
        // This fixture injects the legacy DSH driver, so its verification fingerprint must match.
        agentInteraction: { runtimeBackends: { cli_dsh: 'legacy' } },
        createSession: (driverOptions) =>
          new DshAcpSession({
            ...driverOptions,
            commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
          })
      })

    const store1 = new AdeStore(dbPath)
    const projectId = store1.createProject({ name: 'ACP 重启', category: 'SaaS' }).id
    const s1 = makeAcpService(store1)
    expect(s1.resolveSessionPersistence({ projectId, runtimeId: 'cli_dsh', purpose: 'interactive' })).toBe('ephemeral')
    setTeamWorkMemoryEnabled(store1, projectId, true)
    expect(s1.resolveSessionPersistence({ projectId, runtimeId: 'cli_dsh', purpose: 'interactive' })).toBe('ephemeral')
    const verified = await verifyAndRecordSessionAdapter(s1, store1, 'cli_dsh')
    expect(verified.status, verified.reason ?? '').toBe('verified')
    writeFileSync(callsFile, '') // separate the probe from the two business sessions
    const first = await s1.open(botOpenInput(projectId))
    expect(first.nativeSessionId).toBe('native-acp-bot-1')
    await s1.closeAllAndWait()
    store1.close()

    const store2 = new AdeStore(dbPath)
    const s2 = makeAcpService(store2)
    cleanups.push(async () => {
      await s2.closeAllAndWait()
      store2.close()
    })
    const reopened = await s2.open(botOpenInput(projectId))
    expect(reopened.id).toBe(first.id)
    expect(reopened.nativeSessionId).toBe('native-acp-bot-1')
    expect(reopened.status).toBe('active')
    expect(s2.hostToolsAttached(reopened.id)).toBe(true)

    const calls = readFileSync(callsFile, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    const news = calls.filter((call) => call.method === 'session/new')
    const resumes = calls.filter((call) => call.method === 'session/resume')
    expect(news).toHaveLength(1)
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.params.sessionId).toBe('native-acp-bot-1')
    const tokenFrom = (call: { params: Record<string, unknown> } | undefined): string | undefined => {
      const servers = (call?.params.mcpServers as Array<{ headers?: Array<{ name: string; value: string }> }> | undefined) ?? []
      return servers[0]?.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
    }
    expect(tokenFrom(news[0])).toMatch(/^Bearer /)
    expect(tokenFrom(resumes[0])).toMatch(/^Bearer /)
    expect(tokenFrom(resumes[0])).not.toBe(tokenFrom(news[0]))
  }, 30_000)

  it('active 仍优先于 closed；存在多条 closed 时取最近一条可恢复记录', async () => {
    const dir = makeTempDir('bot-reopen-order-')
    const store = new AdeStore(':memory:')
    const projectId = store.createProject({ name: '排序与优先级', category: 'SaaS' }).id
    const h = makeService(store, dir)
    cleanups.push(async () => {
      await h.service.closeAllAndWait()
      store.close()
    })

    const older = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-older'
    })
    store.updateAgentSession(older.id, { status: 'closed', lastActiveAt: '2026-12-20T10:00:00.000Z' })
    const newer = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-newer'
    })
    store.updateAgentSession(newer.id, { status: 'closed', lastActiveAt: '2026-12-21T10:00:00.000Z' })

    const resumed = await h.service.open(botOpenInput(projectId))
    expect(resumed.id).toBe(newer.id)
    expect(resumed.nativeSessionId).toBe('native-newer')
    expect(h.options[0]!.resumeSessionId).toBe('native-newer')
    expect(store.getAgentSession(older.id)!.status).toBe('closed')

    await h.service.closeAndWait(resumed.id)
    store.updateAgentSession(resumed.id, { status: 'closed', lastActiveAt: '2026-12-21T10:00:00.000Z' })
    store.updateAgentSession(older.id, { status: 'closed', lastActiveAt: '2026-12-22T10:00:00.000Z' })
    const reopenedOlder = await h.service.open(botOpenInput(projectId))
    expect(reopenedOlder.id).toBe(older.id)

    const activeRow = await h.service.open({ ...botOpenInput(projectId), fresh: true })
    expect(activeRow.id).not.toBe(older.id)
    store.updateAgentSession(newer.id, { status: 'closed', lastActiveAt: '2026-12-23T10:00:00.000Z' })
    const preferActive = await h.service.open(botOpenInput(projectId))
    expect(preferActive.id).toBe(activeRow.id)
  })

  it('没有 nativeSessionId、或 failed/disposed 的 closed 记录不复用，改为新建行', async () => {
    const dir = makeTempDir('bot-reopen-skip-')
    const store = new AdeStore(':memory:')
    const projectId = store.createProject({ name: '跳过不可恢复记录', category: 'SaaS' }).id
    const h = makeService(store, dir)
    cleanups.push(async () => {
      await h.service.closeAllAndWait()
      store.close()
    })

    const noNative = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: null
    })
    store.updateAgentSession(noNative.id, { status: 'closed', lastActiveAt: '2026-12-22T10:00:00.000Z' })
    const failedRow = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-failed'
    })
    store.updateAgentSession(failedRow.id, { status: 'failed', lastActiveAt: '2026-12-23T10:00:00.000Z' })
    const disposedRow = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-disposed'
    })
    store.db.prepare("UPDATE agent_sessions SET status = 'disposed', last_active_at = ? WHERE id = ?").run('2026-12-23T11:00:00.000Z', disposedRow.id)

    const created = await h.service.open(botOpenInput(projectId))
    expect(created.id).not.toBe(noNative.id)
    expect(created.id).not.toBe(failedRow.id)
    expect(created.id).not.toBe(disposedRow.id)
    expect(created.nativeSessionId).toBeTruthy()
    expect(h.options[0]!.resumeSessionId).toBeNull()
    expect(store.getAgentSession(noNative.id)!.status).toBe('closed')
    expect(store.getAgentSession(failedRow.id)!.status).toBe('failed')

    await h.service.closeAndWait(created.id)
    store.db.prepare("UPDATE agent_sessions SET status = 'closed', native_session_id = NULL WHERE id = ?").run(created.id)
    const withNewestNull = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-older-ok'
    })
    store.updateAgentSession(withNewestNull.id, { status: 'closed', lastActiveAt: '2026-12-20T10:00:00.000Z' })
    store.db.prepare('UPDATE agent_sessions SET last_active_at = ? WHERE id = ?').run('2026-12-24T10:00:00.000Z', created.id)
    const fallbackToOlderValid = await h.service.open(botOpenInput(projectId))
    expect(fallbackToOlderValid.id).toBe(withNewestNull.id)
    expect(fallbackToOlderValid.nativeSessionId).toBe('native-older-ok')
  })

  it('fresh=true 不回落到刚关闭的 bot 会话', async () => {
    const dir = makeTempDir('bot-reopen-fresh-')
    const store = new AdeStore(':memory:')
    const projectId = store.createProject({ name: 'fresh 语义', category: 'SaaS' }).id
    const h = makeService(store, dir)
    cleanups.push(async () => {
      await h.service.closeAllAndWait()
      store.close()
    })

    const first = await h.service.open(botOpenInput(projectId))
    const fresh = await h.service.open({ ...botOpenInput(projectId), fresh: true })
    expect(fresh.id).not.toBe(first.id)
    expect(store.getAgentSession(first.id)!.status).toBe('closed')

    await h.service.closeAndWait(fresh.id)
    const afterFreshClosed = await h.service.open({ ...botOpenInput(projectId), fresh: true })
    expect(afterFreshClosed.id).not.toBe(first.id)
    expect(afterFreshClosed.id).not.toBe(fresh.id)
  })

  it('隔离边界：不复用跨项目、成员绑定、panel/task_run、不同 runtime 的 closed 记录，也不改变成员 direct 语义', async () => {
    const dir = makeTempDir('bot-reopen-isolation-')
    const store = new AdeStore(':memory:')
    const projectA = store.createProject({ name: '项目 A', category: 'SaaS' }).id
    const projectB = store.createProject({ name: '项目 B', category: 'SaaS' }).id
    const h = makeService(store, dir)
    cleanups.push(async () => {
      await h.service.closeAllAndWait()
      store.close()
    })

    const otherProject = store.createAgentSession({
      projectId: projectB,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-project-b'
    })
    store.updateAgentSession(otherProject.id, { status: 'closed' })

    const panelClosed = store.createAgentSession({
      projectId: projectA,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      nativeSessionId: 'native-panel'
    })
    store.updateAgentSession(panelClosed.id, { status: 'closed' })

    const taskRunClosed = store.createAgentSession({
      projectId: projectA,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      purpose: 'task_run',
      nativeSessionId: 'native-task-run'
    })
    store.updateAgentSession(taskRunClosed.id, { status: 'closed' })

    const codexClosed = store.createAgentSession({
      projectId: projectA,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot',
      nativeSessionId: 'native-codex'
    })
    store.updateAgentSession(codexClosed.id, { status: 'closed' })

    const { memberId } = inviteTeamMember(store, {
      projectId: projectA,
      displayName: '成员小研',
      role: 'research',
      runtimeId: 'cli_dsh'
    })
    const memberBound = store.createAgentSession({
      projectId: projectA,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot',
      nativeSessionId: 'native-member-bound'
    })
    setAgentSessionMemberBinding(store, memberBound.id, memberId, 'default')
    store.updateAgentSession(memberBound.id, { status: 'closed' })

    // 非成员默认管家只新建自己的行，不碰上面任何一条 closed 记录
    const botSession = await h.service.open(botOpenInput(projectA))
    expect(botSession.id).not.toBe(otherProject.id)
    expect(botSession.id).not.toBe(panelClosed.id)
    expect(botSession.id).not.toBe(taskRunClosed.id)
    expect(botSession.id).not.toBe(codexClosed.id)
    expect(botSession.id).not.toBe(memberBound.id)
    for (const id of [otherProject.id, panelClosed.id, taskRunClosed.id, codexClosed.id, memberBound.id]) {
      expect(store.getAgentSession(id)!.status).toBe('closed')
    }

    // panel 不会复用 bot 的 closed 会话；panel 自己的 active 会话关闭后 panel open 也不走 bot 新逻辑（新建而非 resume）
    const panelOpen = await h.service.open({ projectId: projectA, agentRole: 'coordinator', runtimeId: 'cli_dsh', surface: 'panel' })
    expect(panelOpen.id).not.toBe(botSession.id)
    expect(panelOpen.id).not.toBe(panelClosed.id)
    expect(h.options.at(-1)!.resumeSessionId).toBeNull()
    await h.service.closeAndWait(panelOpen.id)
    const panelAgain = await h.service.open({ projectId: projectA, agentRole: 'coordinator', runtimeId: 'cli_dsh', surface: 'panel' })
    expect(panelAgain.id).not.toBe(panelOpen.id)
    expect(h.options.at(-1)!.resumeSessionId).toBeNull()

    // 成员 direct：既有分支只按 ctx.adeSessionId 或 active 匹配；不复用非成员 closed bot，也不跨 contextKey 复用
    const memberDirect = await h.service.open({
      projectId: projectA,
      memberId,
      contextKey: 'direct',
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    })
    expect(memberDirect.id).not.toBe(botSession.id)
    await h.service.closeAndWait(memberDirect.id)
    const memberOtherContext = await h.service.open({
      projectId: projectA,
      memberId,
      contextKey: 'task:other',
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    })
    expect(memberOtherContext.id).not.toBe(memberDirect.id)
    expect(h.options.at(-1)!.resumeSessionId).toBeNull()
    // 同一 context 下 ctx.adeSessionId 指向 closed 会话：成员分支原有续接行为保持不变
    const memberSameContext = await h.service.open({
      projectId: projectA,
      memberId,
      contextKey: 'direct',
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    })
    expect(memberSameContext.id).toBe(memberDirect.id)
  })
})
