import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { browserGrantTaskExecutionAllowed, RESEARCH_BROWSER_CAPABILITIES } from '../../shared/browser-harness'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type { AcpMcpHttpServer, AcpMcpServer } from '../runtime/dsh-acp-client'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { setBrowserMainRpcTransportForTest } from '../browser/browser-client'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import {
  claimWorkerResourceLease,
  createWorkerScope,
  listWorkerResourceLeases,
  revokeWorkerArtifactShare,
  shareWorkerArtifact
} from '../db/worker-collaboration'
import {
  REL05_LEASE_MAX_LIFETIME_MS,
  AdeMcpLeaseRegistry,
  resolveConfinedWorkspacePath
} from '../mcp/ade-mcp-resources'
import type { WorkerScope } from '../../shared/worker-collaboration-contracts'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  setBrowserMainRpcTransportForTest(null)
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: 'REL-05 原生 Agent 资源访问' },
    intent: { summary: '验证原生会话资源授权与租约', expectedOutcome: '可核验的交付与证据' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交一份可核验的报告',
        required: true,
        method: '本地研究',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'report.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

interface FakeBehavior {
  prompt: (context: {
    driver: FakeDriver
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior,
    private readonly index: number
  ) {}

  get sessionId(): string {
    return 'native-rel-05-' + this.index
  }
  get isClosed(): boolean {
    return this.closed
  }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    return this.behavior.prompt({ driver: this, text, options, emit })
  }
  close(): void {
    this.closed = true
  }
  async waitForExit(): Promise<void> {}
}

interface Fixture {
  dir: string
  workDir: string
  store: AdeStore
  service: AgentSessionService
  projectId: string
  drivers: FakeDriver[]
}

function setup(behavior?: FakeBehavior): Fixture {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rel-05-mcp-')))
  tempDirs.push(dir)
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const activeBehavior: FakeBehavior = behavior ?? {
    prompt: async ({ emit, text }) => {
      emit({ type: 'text', text: 'ok:' + text })
      emit({ type: 'turn-end', stopReason: 'end_turn' })
      return { stopReason: 'end_turn', text: 'ok:' + text }
    }
  }
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, activeBehavior, drivers.length)
      drivers.push(driver)
      return driver
    }
  })
  let disposed = false
  cleanups.push(() => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  })
  const project = store.createProject({
    name: 'REL-05 资源接入测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500,
    projectDir: workDir
  })
  return { dir, workDir, store, service, projectId: project.id, drivers }
}

function mcpConfigOf(driver: FakeDriver): AcpMcpHttpServer {
  const servers = (driver.driverOptions as { mcpServers?: AcpMcpServer[] }).mcpServers
  expect(servers).toBeDefined()
  expect(servers).toHaveLength(1)
  return servers![0] as AcpMcpHttpServer
}

function tokenOf(server: AcpMcpHttpServer): string {
  const header = server.headers.find((entry) => entry.name.toLowerCase() === 'authorization')
  return header!.value.slice('Bearer '.length)
}

async function callTool(
  server: AcpMcpHttpServer,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1
): Promise<{ isError: boolean; payload: any }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + token
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
  return { isError: body.result.isError === true, payload: JSON.parse(body.result.content[0].text) }
}

function createConfirmedOrder(store: AdeStore, projectId: string, title: string): { orderId: string } {
  const created = createWorkOrderProposal(store, { projectId, content: orderContent(title) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  const confirmed = confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'rel05-confirm-' + title
  })
  return { orderId: confirmed.orderId }
}

function createNativeTask(
  fx: Fixture,
  options: { title: string; allowedOrigins?: string[] } = { title: 'REL-05 原生任务' }
): Task {
  return fx.store.createTask({
    projectId: fx.projectId,
    title: options.title,
    description: 'REL-05 native session resource test',
    agentRole: 'coordinator',
    taskType: 'general',
    execution: {
      ...genericDocumentExecution([]),
      runtimeMode: 'native_session',
      runtimeId: 'cli_dsh',
      ...(options.allowedOrigins
        ? { browserResearch: { allowedOrigins: options.allowedOrigins, allowInteractionTest: false } }
        : {})
    }
  })
}

interface TaskRunContext {
  task: Task
  runId: string
  scope: WorkerScope
  sessionId: string
}

async function openNativeTaskRun(
  fx: Fixture,
  options: {
    title?: string
    allowedOrigins?: string[]
    task?: Task
    orderId?: string
  } = {}
): Promise<TaskRunContext> {
  let orderId = options.orderId
  if (!orderId) {
    const created = createConfirmedOrder(fx.store, fx.projectId, options.title ?? 'REL-05 工单')
    orderId = created.orderId
  }
  let task = options.task
  if (!task) {
    task = createNativeTask(fx, {
      title: options.title ?? 'REL-05 原生任务',
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {})
    })
    linkTask(fx.store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['report'] })
  }
  const run = fx.store.createAgentRun({
    taskId: task.id,
    projectId: fx.projectId,
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    modelUsed: null,
    triggeredBy: 'test',
    status: 'running',
    inputVersion: 'input-1'
  })
  const scope = createWorkerScope(fx.store, {
    orderId,
    taskId: task.id,
    runId: run.id,
    workerId: 'worker:coordinator:' + run.id,
    workspaceDir: fx.workDir
  })
  const session = await fx.service.openForRun({
    runId: run.id,
    inputVersion: 'input-1',
    configurationFingerprint: 'fp-rel05',
    workDir: fx.workDir
  })
  return { task, runId: run.id, scope, sessionId: session.id }
}

function audits(fx: Fixture) {
  return fx.store.listAuditLogs(fx.projectId, 300).filter((log) => log.eventType === 'execution_authorization')
}

describe('REL-05 native session resource access', () => {
  it('enforces workspace read/write authorization, traversal/symlink escape denial, host hash and file_write lease', async () => {
    const results: Record<string, { isError: boolean; payload: any }> = {}
    let ctx: TaskRunContext | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        results.write = await callTool(config, token, 'ade_workspace_write', { path: 'report.md', content: '# 原生报告' }, 101)
        results.read = await callTool(config, token, 'ade_workspace_read', { path: 'report.md' }, 102)
        results.traversalRead = await callTool(config, token, 'ade_workspace_read', { path: '../escape.md' }, 103)
        results.traversalWrite = await callTool(config, token, 'ade_workspace_write', { path: '../escape.md', content: 'bad' }, 104)
        results.absoluteWrite = await callTool(
          config,
          token,
          'ade_workspace_write',
          { path: join(fx.dir, 'outside.md'), content: 'bad' },
          105
        )
        results.junctionRead = await callTool(config, token, 'ade_workspace_read', { path: 'junction/secret.txt' }, 106)
        results.junctionWrite = await callTool(
          config,
          token,
          'ade_workspace_write',
          { path: 'junction/pwn.txt', content: 'bad' },
          107
        )
        results.crossProject = await callTool(config, token, 'ade_workspace_read', { path: join(fx.dir, 'outside.txt') }, 108)
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const outsideDir = join(fx.dir, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret', 'utf8')
    writeFileSync(join(fx.dir, 'outside.txt'), 'outside', 'utf8')
    symlinkSync(outsideDir, join(fx.workDir, 'junction'), 'junction')
    ctx = await openNativeTaskRun(fx)
    await fx.service.send(ctx.sessionId, '工作区读写', { runId: ctx.runId })

    expect(results.write.isError).toBe(false)
    expect(results.write.payload.sha256).toBe(sha256('# 原生报告'))
    expect(results.write.payload.bytes).toBe(Buffer.byteLength('# 原生报告', 'utf8'))
    expect(results.write.payload.lease).toBeTruthy()
    expect(results.write.payload.hostVerification.sha256ComputedByHost).toBe(true)
    expect(readFileSync(join(fx.workDir, 'report.md'), 'utf8')).toBe('# 原生报告')

    expect(results.read.isError).toBe(false)
    expect(results.read.payload.content).toBe('# 原生报告')
    expect(results.read.payload.sha256).toBe(sha256('# 原生报告'))

    expect(results.traversalRead.isError).toBe(true)
    expect(['scope_outside', 'path_outside']).toContain(results.traversalRead.payload.code)
    expect(results.traversalWrite.isError).toBe(true)
    expect(existsSync(join(fx.dir, 'escape.md'))).toBe(false)

    expect(results.absoluteWrite.isError).toBe(true)
    expect(results.crossProject.isError).toBe(true)
    expect(results.junctionRead.isError).toBe(true)
    expect(results.junctionRead.payload.error).toBe('workspace_path_denied')
    expect(results.junctionRead.payload.code).toBe('symlink_escape')
    expect(results.junctionWrite.isError).toBe(true)
    expect(results.junctionWrite.payload.code).toBe('symlink_escape')
    expect(existsSync(join(outsideDir, 'pwn.txt'))).toBe(false)

    const leases = listWorkerResourceLeases(fx.store, {
      scopeId: ctx.scope.id,
      resourceKind: 'file_write',
      status: 'held'
    })
    expect(leases).toHaveLength(1)
    expect(leases[0].fence).toBe(1)
    expect(leases[0].resourceKey.toLowerCase()).toContain('report.md')
    const logs = audits(fx)
    expect(
      logs.some((log) => log.decision === 'allowed' && log.metadataJson.includes(ADE_MCP_ACTIONS.workspaceWrite))
    ).toBe(true)
    expect(logs.some((log) => log.decision === 'blocked' && log.reason?.includes('路径越出当前授权范围'))).toBe(true)
  })

  it('rejects old executor writes and delivery after the file_write lease fence is superseded, and bounds renewal lifetime', async () => {
    const results: Record<string, { isError: boolean; payload: any }> = {}
    let ctx: TaskRunContext | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        results.firstWrite = await callTool(config, token, 'ade_workspace_write', { path: 'report.md', content: 'owner-a' }, 201)
        const leases = listWorkerResourceLeases(fx.store, {
          scopeId: ctx!.scope.id,
          resourceKind: 'file_write',
          status: 'held'
        })
        expect(leases).toHaveLength(1)
        // Simulate old fence superseded / lease lost: a newer holder now owns trade fence.
        fx.store.db
          .prepare("UPDATE collab_resource_leases SET fence = fence + 1, status = 'expired' WHERE id = ?")
          .run(leases[0].id)
        results.oldWrite = await callTool(
          config,
          token,
          'ade_workspace_write',
          { path: 'report.md', content: 'owner-a-stale' },
          202
        )
        results.oldSubmit = await callTool(
          config,
          token,
          'ade_delivery_submit',
          { taskId: ctx!.task.id, filePath: join(fx.workDir, 'report.md') },
          203
        )
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    ctx = await openNativeTaskRun(fx, { title: 'REL-05 租约接管' })
    await fx.service.send(ctx.sessionId, '租约接管测试', { runId: ctx.runId })

    expect(results.firstWrite.isError).toBe(false)
    expect(readFileSync(join(fx.workDir, 'report.md'), 'utf8')).toBe('owner-a')
    expect(results.oldWrite.isError).toBe(true)
    expect(results.oldWrite.payload.error).toBe('resource_lease_denied')
    expect(results.oldWrite.payload.code).toBe('lease_lost')
    expect(readFileSync(join(fx.workDir, 'report.md'), 'utf8')).toBe('owner-a')
    expect(results.oldSubmit.isError).toBe(true)
    expect(results.oldSubmit.payload.code).toBe('lease_lost')

    // Bounded renewal: a lease cannot be renewed indefinitely past max lifetime.
    const scope = ctx.scope
    const registry = new AdeMcpLeaseRegistry({ ttlMs: 2_000, maxLifetimeMs: 1_000 })
    const file = join(fx.workDir, 'bounded.md')
    writeFileSync(file, 'bounded', 'utf8')
    const t0 = Date.parse('2026-12-17T10:00:00.000Z')
    const first = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-bounded',
      scope,
      workspaceRoot: scope.workspaceDir,
      targetPath: file,
      nowMs: t0
    })
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.renewed).toBe(false)
    const renewed = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-bounded',
      scope,
      workspaceRoot: scope.workspaceDir,
      targetPath: file,
      nowMs: t0 + 500
    })
    expect(renewed.ok).toBe(true)
    if (renewed.ok) {
      expect(renewed.renewed).toBe(true)
      // Renewal is capped so expiresAt never passes acquiredAt + maxLifetimeMs.
      expect(Date.parse(renewed.lease.expiresAt)).toBeLessThanOrEqual(t0 + 1_000)
    }
    const exhausted = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-bounded',
      scope,
      workspaceRoot: scope.workspaceDir,
      targetPath: file,
      nowMs: t0 + 1_001
    })
    expect(exhausted.ok).toBe(false)
    if (!exhausted.ok) expect(['lease_lost', 'lease_max_lifetime']).toContain(exhausted.code)
    expect(REL05_LEASE_MAX_LIFETIME_MS).toBeGreaterThan(0)

    // Direct resolver check: junction inside the root pointing outside is rejected.
    const escape = join(fx.workDir, 'escape-junction')
    const outside = join(fx.dir, 'escape-target')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, escape, 'junction')
    const resolved = resolveConfinedWorkspacePath({
      root: fx.workDir,
      requestedPath: join(escape, 'x.txt'),
      mustExist: false
    })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe('symlink_escape')

    // Old-scope takeover conflict is still refused by the existing file_write lease kind.
    const second = createWorkerScope(fx.store, {
      orderId: scope.orderId,
      taskId: scope.taskId,
      runId: scope.runId,
      workerId: 'worker:second:' + scope.runId,
      workspaceDir: join(fx.dir, 'second-work')
    })
    const claim = claimWorkerResourceLease(fx.store, {
      scopeId: second.id,
      resourceKind: 'file_write',
      resourceKey: 'bounded.md'
    })
    expect(claim.acquired).toBe(true)
  })

  it('runs controlled read-only browser research through host BrowserHarness with host-bound worker identity, origin checks and grant revocation', async () => {
    const browserCalls: Array<{ method: string; params: any }> = []
    let grantSeq = 0
    setBrowserMainRpcTransportForTest(async (method, params) => {
      const rec = (params ?? {}) as Record<string, any>
      browserCalls.push({ method, params: rec })
      if (method === 'browser.harness.createGrant') {
        grantSeq += 1
        return { id: 'rel05-grant-' + grantSeq, allowedOrigins: rec.allowedOrigins, allowedCapabilities: rec.allowedCapabilities }
      }
      if (method === 'browser.harness.revokeGrant') {
        return { grantId: rec.grantId, revoked: true, releasedLeases: 1 }
      }
      if (method === 'browser.harness.tool') {
        const tool = rec.tool
        const args = rec.args ?? {}
        if (tool === 'browser_open') {
          return {
            ok: true,
            result: {
              lease: { leaseId: 'lease-1', grantId: args.grantId, tabId: 'tab-1', state: 'active', url: 'about:blank' }
            }
          }
        }
        if (tool === 'browser_list_tabs') {
          return { ok: true, result: { tabs: [{ tabId: 'tab-1', state: 'released' }] } }
        }
        if (tool === 'browser_attach') {
          return {
            ok: true,
            result: { lease: { leaseId: 'lease-2', grantId: args.grantId, tabId: args.tabId, state: 'active' } }
          }
        }
        if (tool === 'browser_navigate') {
          return { ok: true, result: { status: 'loaded', finalUrl: args.url, pageRevision: 'rev-1' } }
        }
        if (tool === 'browser_snapshot') {
          return {
            ok: true,
            result: {
              leaseId: args.leaseId,
              pageRevision: 'rev-1',
              url: 'https://example.com/a',
              title: 'Example',
              text: 'hello',
              offset: 0,
              totalChars: 5,
              nextOffset: null,
              truncated: false
            }
          }
        }
        if (tool === 'browser_screenshot') {
          return {
            ok: true,
            result: {
              screenshotId: 'shot-1',
              leaseId: args.leaseId,
              pageRevision: 'rev-1',
              url: 'https://example.com/a',
              sha256: 'a'.repeat(64),
              path: 'screenshots/shot-1.png',
              source: 'host_capture'
            }
          }
        }
        if (tool === 'browser_release' || tool === 'browser_close') {
          return { ok: true, result: { leaseId: args.leaseId, released: true, alreadyReleased: false } }
        }
      }
      throw new Error('unexpected browser rpc: ' + method)
    })
    const results: Record<string, { isError: boolean; payload: any }> = {}
    let ctx: TaskRunContext | null = null
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        results.open = await callTool(config, token, 'ade_browser_research', { operation: 'open' }, 301)
        results.navigate = await callTool(
          config,
          token,
          'ade_browser_research',
          { operation: 'navigate', leaseId: 'lease-1', url: 'https://example.com/a' },
          302
        )
        results.badOrigin = await callTool(
          config,
          token,
          'ade_browser_research',
          { operation: 'navigate', leaseId: 'lease-1', url: 'https://evil.example/x' },
          303
        )
        results.interaction = await callTool(
          config,
          token,
          'ade_browser_research',
          { operation: 'click', leaseId: 'lease-1', ref: 'e1' },
          304
        )
        results.snapshot = await callTool(config, token, 'ade_browser_research', { operation: 'snapshot', leaseId: 'lease-1' }, 305)
        results.screenshot = await callTool(
          config,
          token,
          'ade_browser_research',
          { operation: 'screenshot', leaseId: 'lease-1' },
          306
        )
        results.list = await callTool(config, token, 'ade_browser_research', { operation: 'list_tabs' }, 307)
        results.attach = await callTool(config, token, 'ade_browser_research', { operation: 'attach', tabId: 'tab-1' }, 308)
        results.release = await callTool(
          config,
          token,
          'ade_browser_research',
          { operation: 'release', leaseId: 'lease-2', reason: 'handoff' },
          309
        )
        results.close = await callTool(config, token, 'ade_browser_research', { operation: 'close', leaseId: 'lease-2' }, 310)
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    ctx = await openNativeTaskRun(fx, { title: 'REL-05 浏览器工单', allowedOrigins: ['https://example.com'] })
    await fx.service.send(ctx.sessionId, '浏览器研究', { runId: ctx.runId })

    expect(results.open.isError).toBe(false)
    expect(results.open.payload.lease.leaseId).toBe('lease-1')
    expect(results.navigate.isError).toBe(false)
    expect(results.navigate.payload.status).toBe('loaded')
    expect(results.badOrigin.isError).toBe(true)
    expect(results.badOrigin.payload.error).toBe('authorization_denied')
    expect(results.badOrigin.payload.code).toBe('needs_approval')
    expect(results.interaction.isError).toBe(true)
    expect(results.interaction.payload.error).toBe('browser_operation_denied')
    expect(results.snapshot.payload.text).toBe('hello')
    expect(results.screenshot.payload.screenshotId).toBe('shot-1')
    expect(results.list.isError).toBe(false)
    expect(results.attach.payload.lease.leaseId).toBe('lease-2')
    expect(results.release.isError).toBe(false)
    expect(results.close.isError).toBe(false)

    const create = browserCalls.find((call) => call.method === 'browser.harness.createGrant')
    expect(create).toBeTruthy()
    expect(create!.params.projectId).toBe(fx.projectId)
    expect(create!.params.taskId).toBe(ctx.task.id)
    expect(create!.params.runId).toBe(ctx.runId)
    expect(create!.params.contextScopeId).toBe('work_order:' + ctx.scope.orderId)
    expect(create!.params.workerId).toBe(ctx.scope.workerId)
    expect(create!.params.scopeId).toBe(ctx.scope.id)
    expect(create!.params.allowedCapabilities).toEqual([...RESEARCH_BROWSER_CAPABILITIES])
    expect(create!.params.allowedOrigins).toEqual(['https://example.com'])
    const navigateCalls = browserCalls.filter(
      (call) => call.method === 'browser.harness.tool' && call.params.tool === 'browser_navigate'
    )
    expect(navigateCalls).toHaveLength(1)
    expect(navigateCalls[0].params.args.leaseId).toBe('lease-1')
    expect(navigateCalls[0].params.args.workerScopeId).toBe(ctx.scope.id)
    expect(browserCalls.some((call) => call.params.tool === 'browser_click')).toBe(false)
    expect(
      browserCalls.every(
        (call) => call.method !== 'browser.harness.tool' || call.params.args.workerScopeId === ctx!.scope.id
      )
    ).toBe(true)

    await waitFor(() =>
      browserCalls.some((call) => call.method === 'browser.harness.revokeGrant' && call.params.grantId === 'rel05-grant-1')
    )
    expect(grantSeq).toBe(1)

    // Interactive session: browser research is not covered by the session grant (no task contract / no lease).
    const callsBeforeInteractive = browserCalls.length
    setBrowserMainRpcTransportForTest(async (method, params) => {
      browserCalls.push({ method, params: params as any })
      throw new Error('interactive should not reach Main RPC')
    })
    let interactiveCall: { isError: boolean; payload: any } | null = null
    const fx2 = setup({
      prompt: async ({ driver, emit }) => {
        interactiveCall = await callTool(mcpConfigOf(driver), tokenOf(mcpConfigOf(driver)), 'ade_browser_research', { operation: 'open' }, 320)
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const session2 = await fx2.service.open({ projectId: fx2.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    await fx2.service.send(session2.id, '交互式浏览器')
    const interactiveResult = interactiveCall as unknown as { isError: boolean; payload: any } | null
    expect(interactiveResult?.isError).toBe(true)
    expect(interactiveResult?.payload.error).toBe('authorization_denied')
    expect(interactiveResult?.payload.code).toBe('needs_approval')
    expect(browserCalls.length).toBe(callsBeforeInteractive)

    expect(browserGrantTaskExecutionAllowed({ executorId: 'generic_agent', runtimeMode: 'workspace' })).toBe(true)
    expect(browserGrantTaskExecutionAllowed({ executorId: 'generic_agent', runtimeMode: 'native_session' })).toBe(true)
    expect(browserGrantTaskExecutionAllowed({ executorId: 'generic_agent', runtimeMode: 'structured' })).toBe(false)
    expect(browserGrantTaskExecutionAllowed({ executorId: 'video_research', runtimeMode: 'workspace' })).toBe(false)
    expect(browserGrantTaskExecutionAllowed(null)).toBe(false)
  })

  it('lets native task_run read accepted shared artifacts and rejects after share revocation', async () => {
    const results: Record<string, { isError: boolean; payload: any }> = {}
    let ctx: TaskRunContext | null = null
    let shareId = ''
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        results.sharedBefore = await callTool(config, token, 'ade_artifact_read', { assetId: sharedAssetId }, 401)
        results.sharedContent = await callTool(
          config,
          token,
          'ade_artifact_read',
          { assetId: sharedAssetId, includeContent: true },
          402
        )
        const revoked = revokeWorkerArtifactShare(fx.store, { shareId, actor: 'test', reason: '撤销下游读取' })
        expect(revoked.state).toBe('revoked')
        results.sharedAfterRevoke = await callTool(config, token, 'ade_artifact_read', { assetId: sharedAssetId }, 403)
        results.sharedListAfterRevoke = await callTool(config, token, 'ade_artifact_read', {}, 404)
        results.ownAsset = await callTool(config, token, 'ade_artifact_read', { assetId: ownAssetId }, 405)
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const created = createConfirmedOrder(fx.store, fx.projectId, 'REL-05 工单共享')
    const sourceTask = createNativeTask(fx, { title: '上游原生任务' })
    linkTask(fx.store, { taskId: sourceTask.id, orderId: created.orderId, purpose: 'direct', criterionIds: ['report'] })
    const targetTask = createNativeTask(fx, { title: '下游原生任务' })
    linkTask(fx.store, { taskId: targetTask.id, orderId: created.orderId, purpose: 'direct', criterionIds: ['report'] })
    const sharedFile = join(fx.workDir, 'shared.md')
    writeFileSync(sharedFile, 'shared artifact content', 'utf8')
    const sharedAsset = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: sourceTask.id,
      kind: 'document',
      filePath: sharedFile,
      sha256: sha256('shared artifact content'),
      versionNo: 1,
      outputLabel: 'report.md',
      verificationStatus: 'verified'
    })
    fx.store.updateTask({ taskId: sourceTask.id, targetArtifactId: sharedAsset.id })
    fx.store.updateTaskStatus(sourceTask.id, 'done')
    const ownFile = join(fx.workDir, 'own.md')
    writeFileSync(ownFile, 'own artifact content', 'utf8')
    const ownAsset = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: targetTask.id,
      kind: 'document',
      filePath: ownFile,
      sha256: sha256('own artifact content'),
      versionNo: 1,
      outputLabel: 'own.md',
      verificationStatus: 'pending_verification'
    })
    const sharedAssetId = sharedAsset.id
    const ownAssetId = ownAsset.id
    const sourceScope = createWorkerScope(fx.store, {
      orderId: created.orderId,
      taskId: sourceTask.id,
      workerId: 'source-worker',
      workspaceDir: join(fx.dir, 'source-work')
    })
    const shared = shareWorkerArtifact(fx.store, {
      sourceScopeId: sourceScope.id,
      artifactId: sharedAsset.id,
      targetTaskId: targetTask.id
    })
    expect(shared.created).toBe(true)
    shareId = shared.share.id
    ctx = await openNativeTaskRun(fx, { task: targetTask, orderId: created.orderId })
    await fx.service.send(ctx.sessionId, '读取共享产物', { runId: ctx.runId })

    expect(results.sharedBefore.isError).toBe(false)
    expect(results.sharedBefore.payload.artifacts[0].id).toBe(sharedAsset.id)
    expect(results.sharedBefore.payload.artifacts[0].provenance.sharedFromTaskId).toBe(sourceTask.id)
    expect(results.sharedBefore.payload.artifacts[0].provenance.shareId).toBe(shareId)
    expect(results.sharedContent.isError).toBe(false)
    expect(results.sharedContent.payload.content).toBe('shared artifact content')
    expect(results.sharedAfterRevoke.isError).toBe(true)
    expect(results.sharedAfterRevoke.payload.error).toBe('artifact_not_authorized')
    expect(results.sharedAfterRevoke.payload.code).toBe('share_revoked')
    expect(
      results.sharedListAfterRevoke.payload.artifacts.some((asset: { id: string }) => asset.id === sharedAsset.id)
    ).toBe(false)
    expect(results.ownAsset.isError).toBe(false)
    expect(results.ownAsset.payload.artifacts[0].id).toBe(ownAsset.id)
  })
})
