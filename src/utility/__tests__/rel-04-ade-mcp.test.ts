import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import type { RuntimeProviderId } from '../../shared/execution-contract'
import { genericDocumentExecution } from '../../shared/execution'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type { AcpMcpHttpServer, AcpMcpServer } from '../runtime/dsh-acp-client'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { CodexSessionDriverOptions as CodexAppServerSessionOptions } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, getWorkOrder, submitWorkOrderProposal } from '../db/work-orders'
import { AdeMcpCredentialStore } from '../mcp/ade-mcp-credentials'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []
// CODEX_HOME 全文件钉在空目录：不读用户真实 config.toml，同名冲突用例各自布置
const originalCodexHome = process.env.CODEX_HOME

beforeEach(() => {
  const codexHome = mkdtempSync(join(tmpdir(), 'rel-04-codex-home-'))
  tempDirs.push(codexHome)
  process.env.CODEX_HOME = codexHome
})

afterEach(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = originalCodexHome
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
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
    originalRef: { quote: 'REl-04 工单目标与验收条件' },
    intent: { summary: '验证 ADE MCP 工具读取目标', expectedOutcome: '可核验工单摘要与交付物' },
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
  /** 固定返回的原生会话 id（默认按驱动序号生成）；Codex 续接用例需要前后一致 */
  nativeSessionId?: string
  /** 模拟实现了 hostMcpStatus 的驱动（Codex）；不配置 = 没有这个字段（按构建时结果算挂载） */
  hostMcpStatus?: 'pending' | 'ready' | 'failed' | null
  prompt?: (context: {
    driver: FakeDriver
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior,
    private readonly index: number
  ) {}

  get sessionId(): string {
    return this.behavior.nativeSessionId ?? 'native-rel-04-' + this.index
  }

  get hostMcpStatus(): 'pending' | 'ready' | 'failed' | null | undefined {
    return this.behavior.hostMcpStatus
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ driver: this, text, options, emit })
    emit({ type: 'text', text: 'ok:' + text })
    emit({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: 'ok:' + text }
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

function setup(
  behavior: FakeBehavior = {},
  serviceOptions: {
    mcpEnabled?: boolean
    mcpTokenTtlMs?: number
    now?: () => number
    idleTimeoutMs?: number
  } = {}
): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'rel-04-mcp-'))
  tempDirs.push(dir)
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    ...serviceOptions,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior, drivers.length)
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
    name: 'REL-04 MCP 测试',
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
  const server = servers![0]
  expect((server as { type?: string }).type).toBe('http')
  return server as AcpMcpHttpServer
}

function tokenOf(server: AcpMcpHttpServer): string {
  const header = server.headers.find((entry) => entry.name.toLowerCase() === 'authorization')
  expect(header?.value.startsWith('Bearer ')).toBe(true)
  return header!.value.slice('Bearer '.length)
}

async function rpc(
  server: AcpMcpHttpServer,
  token: string,
  payload: unknown,
  options: { headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any }> {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + token,
      ...(options.headers ?? {})
    },
    body: JSON.stringify(payload)
  })
  const text = await response.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body }
}

async function callTool(
  server: AcpMcpHttpServer,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1
): Promise<{ isError: boolean; payload: any }> {
  const { status, body } = await rpc(server, token, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  expect(status).toBe(200)
  const result = body.result
  return {
    isError: result.isError === true,
    payload: JSON.parse(result.content[0].text)
  }
}

function createConfirmedOrder(store: AdeStore, projectId: string, title: string): string {
  const created = createWorkOrderProposal(store, { projectId, content: orderContent(title) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'rel04-confirm-' + title
  })
  return created.order.id
}

function createWorkspaceTask(fx: Fixture, runtimeId: RuntimeProviderId = 'cli_dsh'): Task {
  return fx.store.createTask({
    projectId: fx.projectId,
    title: 'REL-04 工作区任务',
    description: 'REL-04 MCP 集成验证',
    agentRole: 'coordinator',
    taskType: 'general',
    execution: {
      ...genericDocumentExecution([]),
      runtimeMode: 'workspace',
      runtimeId
    }
  })
}

function audits(fx: Fixture) {
  return fx.store.listAuditLogs(fx.projectId, 300).filter((log) => log.eventType === 'execution_authorization')
}

describe('REL-04 ADE MCP host credentials and transport', () => {
  it('issues per-session short-lived credentials, rotates on reissue and rejects expired/revoked tokens', () => {
    const credentials = new AdeMcpCredentialStore()
    const first = credentials.issue('session-a', 100, 1_000)
    expect(credentials.resolve(first.token, 1_050)?.sessionId).toBe('session-a')
    expect(credentials.resolve(first.token, 1_100)).toBeNull()

    const second = credentials.issue('session-a', 100, 2_000)
    expect(credentials.resolve(first.token, 2_050)).toBeNull()
    expect(credentials.resolve(second.token, 2_050)?.sessionId).toBe('session-a')
    expect(credentials.revokeSession('session-a')).toBe(true)
    expect(credentials.resolve(second.token, 2_050)).toBeNull()

    const other = credentials.issue('session-b', 100, 3_000)
    expect(credentials.resolve('not-a-real-token', 3_000)).toBeNull()
    expect(credentials.resolve(other.token, 3_001)?.sessionId).toBe('session-b')
  })

  it('renews a credential on use but never beyond its hard lifetime; without renewal the TTL is absolute', () => {
    const credentials = new AdeMcpCredentialStore()
    const renew = { ttlMs: 100, maxLifetimeMs: 250 }
    const issued = credentials.issue('session-a', 100, 1_000)
    // 使用一次：有效期滑到 now + TTL
    expect(credentials.resolve(issued.token, 1_080, renew)?.expiresAt).toBe(1_180)
    // 再用：本来该到 1_260，但被签发时间 + 总寿命（1_250）封顶
    expect(credentials.resolve(issued.token, 1_160, renew)?.expiresAt).toBe(1_250)
    expect(credentials.resolve(issued.token, 1_249, renew)?.expiresAt).toBe(1_250)
    expect(credentials.resolve(issued.token, 1_250, renew)).toBeNull()

    const plain = credentials.issue('session-b', 100, 2_000)
    expect(credentials.resolve(plain.token, 2_050)?.expiresAt).toBe(2_100)
    expect(credentials.resolve(plain.token, 2_100)).toBeNull()
  })

  it('keeps MCP access across a turn longer than the token TTL while calls keep coming, and expires once idle', async () => {
    let now = 1_000_000
    const fx = setup({}, { mcpTokenTtlMs: 100, now: () => now })
    await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const config = mcpConfigOf(fx.drivers[0]!)
    const token = tokenOf(config)
    const list = () => rpc(config, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })

    // 每次调用间隔 60ms，小于 100ms 的 TTL；累计 360ms，早已超过签发时的 100ms 有效期
    for (let call = 0; call < 6; call += 1) {
      now += 60
      expect((await list()).status).toBe(200)
    }
    // 之后闲置超过一个 TTL：令牌失效
    now += 101
    expect((await list()).status).toBe(401)
  })

  it('injects host config on new/resume, rotates token, keeps tokens out of events/audit, and leaves unsupported runtimes without MCP', async () => {
    const fx = setup()
    const dsh = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const firstConfig = mcpConfigOf(fx.drivers[0])
    const firstToken = tokenOf(firstConfig)
    expect(firstToken).toMatch(/^[a-f0-9]{64}$/)
    expect(firstConfig.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const serializedEvents = JSON.stringify(fx.service.listEvents(dsh.id))
    const serializedAudits = JSON.stringify(fx.store.listAuditLogs(fx.projectId, 100))
    expect(serializedEvents).not.toContain(firstToken)
    expect(serializedAudits).not.toContain(firstToken)

    const mcode = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_mcode'
    })
    expect(mcpConfigOf(fx.drivers[1]).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    // Codex 走 thread_config 通道（规格 §7.2）：宿主声明交给驱动写进线程配置，不再走 mcpServers
    const codex = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const codexOptions = fx.drivers[2].driverOptions as {
      mcpServers?: unknown
      hostMcpServer?: AcpMcpHttpServer
    }
    expect(codexOptions.mcpServers).toBeUndefined()
    expect(codexOptions.hostMcpServer?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(fx.service.hostToolsAttached(dsh.id)).toBe(true)
    expect(fx.service.hostToolsAttached(mcode.id)).toBe(true)
    expect(fx.service.hostToolsAttached(codex.id)).toBe(true)

    // Closing revokes the old token immediately.
    fx.service.close(dsh.id)
    expect(fx.service.hostToolsAttached(dsh.id)).toBe(false)
    const revoked = await rpc(firstConfig, firstToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(revoked.status).toBe(401)

    // Resume issues a fresh config/token; the previous token stays dead.
    await fx.service.resume(dsh.id)
    const resumedConfig = mcpConfigOf(fx.drivers[3])
    const resumedToken = tokenOf(resumedConfig)
    expect(resumedToken).not.toBe(firstToken)
    const oldAfterResume = await rpc(firstConfig, firstToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(oldAfterResume.status).toBe(401)
    const newAfterResume = await rpc(resumedConfig, resumedToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(newAfterResume.status).toBe(200)
    expect(mcode.id).toBeTruthy()
  })

  it('rejects missing/wrong credentials, foreign Host headers, notifications return 202, and tools/list exposes exactly the minimal tool set', async () => {
    const fx = setup()
    await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const config = mcpConfigOf(fx.drivers[0])
    const token = tokenOf(config)

    const noAuth = await fetch(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(noAuth.status).toBe(401)
    const wrong = await rpc(config, 'f'.repeat(64), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(wrong.status).toBe(401)

    // Foreign Host header is rejected even with a valid token.
    const port = new URL(config.url).port
    const hostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: {
            Host: 'evil.example',
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token
          }
        },
        (res) => {
          res.resume()
          resolveStatus(res.statusCode ?? 0)
        }
      )
      req.on('error', rejectStatus)
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    })
    expect(hostStatus).toBe(403)

    const init = await rpc(config, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    })
    expect(init.status).toBe(200)
    expect(init.body.result.protocolVersion).toBe('2025-03-26')
    expect(init.body.result.serverInfo.name).toBe('tk-money-ade')

    const notification = await rpc(config, token, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notification.status).toBe(202)

    const list = await rpc(config, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.status).toBe(200)
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      'ade_artifact_read',
      'ade_browser_research',
      'ade_delivery_submit',
      'ade_work_order_read',
      'ade_workspace_read',
      'ade_workspace_write'
    ])
  })

  it('can be explicitly disabled to fall back to legacy behavior', async () => {
    const fx = setup({}, { mcpEnabled: false })
    await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    expect((fx.drivers[0].driverOptions as { mcpServers?: unknown }).mcpServers).toBeUndefined()
  })
})

describe('REL-04 ADE MCP tools under unified authorization', () => {
  it('allows authorized reads/delivery inside the workspace, denies cross-project/path escape, and never trusts self-reported verification', async () => {
    const results: Record<string, { isError: boolean; payload: any }> = {}
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        const orderId = results.orderId as unknown as string
        const orderRead = await callTool(config, token, 'ade_work_order_read', { orderId }, 11)
        results.orderRead = orderRead
        const projectRead = await callTool(config, token, 'ade_work_order_read', {}, 12)
        results.projectRead = projectRead

        // The tool schema/context does not accept projectId: a foreign order id
        // cannot be read through the bound project session.
        const foreignOrder = await callTool(config, token, 'ade_work_order_read', { orderId: String(results.foreignOrderId) }, 13)
        results.foreignOrder = foreignOrder

        const artifactRead = await callTool(config, token, 'ade_artifact_read', { taskId: String(results.taskId) }, 14)
        results.artifactRead = artifactRead
        const artifactContent = await callTool(
          config,
          token,
          'ade_artifact_read',
          { assetId: String(results.assetId), includeContent: true },
          15
        )
        results.artifactContent = artifactContent
        const foreignArtifact = await callTool(
          config,
          token,
          'ade_artifact_read',
          { assetId: String(results.foreignAssetId) },
          16
        )
        results.foreignArtifact = foreignArtifact
        const outsideContent = await callTool(
          config,
          token,
          'ade_artifact_read',
          { assetId: String(results.outsideAssetId), includeContent: true },
          17
        )
        results.outsideContent = outsideContent

        const delivery = await callTool(
          config,
          token,
          'ade_delivery_submit',
          {
            taskId: String(results.taskId),
            filePath: String(results.deliverablePath),
            kind: 'document',
            outputLabel: 'MCP 交付',
            declaredSha256: String(results.deliverableSha),
            verificationStatus: 'verified',
            verified: true
          },
          18
        )
        results.delivery = delivery

        const hashMismatch = await callTool(
          config,
          token,
          'ade_delivery_submit',
          {
            taskId: String(results.taskId),
            filePath: String(results.deliverablePath),
            declaredSha256: '0'.repeat(64)
          },
          19
        )
        results.hashMismatch = hashMismatch

        const pathEscape = await callTool(
          config,
          token,
          'ade_delivery_submit',
          {
            taskId: String(results.taskId),
            filePath: String(results.outsidePath)
          },
          20
        )
        results.pathEscape = pathEscape

        const evidence = await callTool(
          config,
          token,
          'ade_delivery_submit',
          {
            taskId: String(results.taskId),
            filePath: String(results.deliverablePath),
            outputLabel: '带证据的交付',
            evidence: {
              orderId: String(results.orderId),
              baselineVersion: 1,
              expectedRevision: Number(results.orderRevision),
              criterionId: 'report',
              sourceEventKey: 'rel04-evidence-1',
              observedAt: new Date().toISOString(),
              note: 'MCP 登记证据'
            }
          },
          21
        )
        results.evidence = evidence
        emit({ type: 'text', text: 'done' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const orderId = createConfirmedOrder(fx.store, fx.projectId, 'REL-04 主工单')
    const order = getWorkOrder(fx.store, orderId)!
    const foreignProject = fx.store.createProject({
      name: '其他项目',
      category: '解压玩具',
      projectDir: join(fx.dir, 'foreign-work')
    })
    mkdirSync(foreignProject.projectDir, { recursive: true })
    const foreignOrderId = createConfirmedOrder(fx.store, foreignProject.id, '外包工单')
    const task = createWorkspaceTask(fx)
    const deliverablePath = join(fx.workDir, 'report.md')
    writeFileSync(deliverablePath, '# 交付报告\n', 'utf8')
    const existing = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: task.id,
      versionNo: 1,
      kind: 'document',
      filePath: deliverablePath,
      sha256: sha256('# 交付报告\n'),
      verificationStatus: 'pending_verification'
    })
    const foreignTask = fx.store.createTask({
      projectId: foreignProject.id,
      title: '外包任务',
      agentRole: 'coordinator',
      taskType: 'general'
    })
    const foreignFile = join(foreignProject.projectDir, 'foreign.md')
    writeFileSync(foreignFile, 'foreign', 'utf8')
    const foreignAsset = fx.store.createAsset({
      projectId: foreignProject.id,
      taskId: foreignTask.id,
      versionNo: 1,
      kind: 'document',
      filePath: foreignFile,
      sha256: sha256('foreign'),
      verificationStatus: 'pending_verification'
    })
    const outsidePath = join(fx.dir, 'outside.txt')
    writeFileSync(outsidePath, 'outside', 'utf8')
    const outsideAsset = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: task.id,
      versionNo: 2,
      kind: 'document',
      filePath: outsidePath,
      sha256: sha256('outside'),
      verificationStatus: 'pending_verification'
    })
    results.orderId = orderId as unknown as { isError: boolean; payload: any }
    results.foreignOrderId = foreignOrderId as unknown as { isError: boolean; payload: any }
    results.taskId = task.id as unknown as { isError: boolean; payload: any }
    results.assetId = existing.id as unknown as { isError: boolean; payload: any }
    results.foreignAssetId = foreignAsset.id as unknown as { isError: boolean; payload: any }
    results.outsideAssetId = outsideAsset.id as unknown as { isError: boolean; payload: any }
    results.deliverablePath = deliverablePath as unknown as { isError: boolean; payload: any }
    results.deliverableSha = sha256('# 交付报告\n') as unknown as { isError: boolean; payload: any }
    results.outsidePath = outsidePath as unknown as { isError: boolean; payload: any }
    results.orderRevision = order.revision as unknown as { isError: boolean; payload: any }

    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    await fx.service.send(session.id, '执行 ADE MCP 工具')

    expect(results.orderRead.isError).toBe(false)
    expect(results.orderRead.payload.summary.title).toBe('REL-04 主工单')
    expect(results.orderRead.payload.summary.criteria.some((c: any) => c.statement === '提交一份可核验的报告')).toBe(true)
    expect(results.projectRead.isError).toBe(false)
    expect(results.projectRead.payload.workOrders.some((wo: any) => wo.orderId === orderId)).toBe(true)

    expect(results.foreignOrder.isError).toBe(true)
    expect(results.foreignOrder.payload.error).toBe('tool_error')

    expect(results.artifactRead.isError).toBe(false)
    expect(results.artifactRead.payload.artifacts.map((a: any) => a.id)).toContain(existing.id)
    expect(results.artifactContent.isError).toBe(false)
    expect(results.artifactContent.payload.content).toBe('# 交付报告\n')
    expect(results.foreignArtifact.isError).toBe(true)

    // Host-recorded artifact path outside the bounded workspace root is denied at the unified entry.
    expect(results.outsideContent.isError).toBe(true)
    expect(results.outsideContent.payload.error).toBe('authorization_denied')
    expect(results.outsideContent.payload.code).toBe('scope_outside')

    expect(results.delivery.isError).toBe(false)
    expect(results.delivery.payload.asset.verificationStatus).toBe('pending_verification')
    expect(results.delivery.payload.hostVerification.contentVerified).toBe(false)
    expect(results.delivery.payload.hostVerification.sha256ComputedByHost).toBe(true)
    expect(results.delivery.payload.hostVerification.selfReportedStatusIgnored).toBe(true)
    expect(results.delivery.payload.asset.sha256).toBe(sha256('# 交付报告\n'))
    const persisted = fx.store.getAsset(results.delivery.payload.asset.id)!
    expect(persisted.verificationStatus).toBe('pending_verification')
    expect(persisted.projectId).toBe(fx.projectId)
    expect(persisted.sha256).toBe(sha256('# 交付报告\n'))

    expect(results.hashMismatch.isError).toBe(true)
    expect(results.hashMismatch.payload.message).toContain('declaredSha256')
    expect(results.pathEscape.isError).toBe(true)
    expect(results.pathEscape.payload.error).toBe('authorization_denied')
    expect(results.pathEscape.payload.code).toBe('scope_outside')

    expect(results.evidence.isError).toBe(false)
    expect(results.evidence.payload.evidence.evidenceId).toBeTruthy()
    expect(results.evidence.payload.evidence.inserted).toBe(true)

    const auditLogs = audits(fx)
    expect(
      auditLogs.some(
        (log) =>
          log.decision === 'blocked' &&
          log.metadataJson.includes('runtime_mode') === false &&
          log.reason?.includes('路径越出当前授权范围') &&
          log.metadataJson.includes(ADE_MCP_ACTIONS.deliverySubmit)
      )
    ).toBe(true)
    expect(auditLogs.some((log) => log.decision === 'allowed' && log.metadataJson.includes('mcp.ade.work_order.read'))).toBe(true)
  })

  it('denies MCP calls without an active turn, after cancelTurn, and after a task_run is cancelled, with unified-entry audit', async () => {
    let releasePrompt!: () => void
    let promptStarted!: () => void
    const started = new Promise<void>((resolve) => { promptStarted = resolve })
    const afterCancelBox: { current: { isError: boolean; payload: any } | null } = { current: null }
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        promptStarted()
        await new Promise<void>((resolve) => { releasePrompt = resolve })
        const config = mcpConfigOf(driver)
        afterCancelBox.current = await callTool(config, tokenOf(config), 'ade_work_order_read', {}, 31)
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'cancelled' }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const config = mcpConfigOf(fx.drivers[0])
    const token = tokenOf(config)

    // No active turn between turns: even a valid token cannot obtain tool authorization.
    const idle = await callTool(config, token, 'ade_work_order_read', {}, 30)
    expect(idle.isError).toBe(true)
    expect(idle.payload.code).toBe('revoked')
    expect(idle.payload.reason).toContain('没有活动回合')

    const sending = fx.service.send(session.id, '长任务')
    await started
    expect(fx.service.cancelTurn(session.id)).toBe(true)
    releasePrompt()
    await sending
    expect(afterCancelBox.current?.isError).toBe(true)
    expect(afterCancelBox.current?.payload.code).toBe('revoked')
    expect(afterCancelBox.current?.payload.reason).toContain('取消')

    // task_run: allowed while run is active, denied once the run is no longer active.
    let taskRunResults: { allowed: boolean; denied: boolean; code: string } | null = null
    const fx2 = setup({
      prompt: async ({ driver, emit }) => {
        const cfg = mcpConfigOf(driver)
        const tok = tokenOf(cfg)
        const before = await callTool(cfg, tok, 'ade_work_order_read', {}, 41)
        // Host marks the run cancelled while the turn is still resident.
        const link = driver.driverOptions.resumeSessionId
        expect(link === null || link === undefined || typeof link === 'string').toBe(true)
        fx2.store.updateAgentRun(runId, { status: 'cancelled' })
        const after = await callTool(cfg, tok, 'ade_work_order_read', {}, 42)
        taskRunResults = {
          allowed: !before.isError,
          denied: after.isError,
          code: after.payload.code
        }
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const task = createWorkspaceTask(fx2)
    const run = fx2.store.createAgentRun({
      taskId: task.id,
      projectId: fx2.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      modelUsed: null,
      triggeredBy: 'test',
      status: 'running',
      inputVersion: 'input-1'
    })
    const runId = run.id
    const taskSession = await fx2.service.openForRun({
      runId: run.id,
      inputVersion: 'input-1',
      configurationFingerprint: 'fp-rel04',
      workDir: fx2.workDir
    })
    expect(mcpConfigOf(fx2.drivers[0]).url).toMatch(/^http:\/\/127\.0\.0\.1:/)
    await fx2.service.send(taskSession.id, '任务回合', { runId: run.id })
    expect(taskRunResults).toEqual({ allowed: true, denied: true, code: 'revoked' })
    expect(audits(fx2).some((log) => log.decision === 'blocked' && log.reason?.includes('已结束'))).toBe(true)
  })

  it('gives the same allow/deny result for the same host grant on both ACP runtimes (DSH and MiniMax Code); Codex gets its declaration via the thread-config channel', async () => {
    const outcomes: Record<string, { readAllowed: boolean; escapeCode: string }> = {}
    let expectedRuntime = 'cli_dsh'
    const fx = setup({
      prompt: async ({ driver, emit }) => {
        const runtimeId = expectedRuntime
        const config = mcpConfigOf(driver)
        const token = tokenOf(config)
        const read = await callTool(config, token, 'ade_work_order_read', {}, 51)
        const escape = await callTool(
          config,
          token,
          'ade_delivery_submit',
          { taskId: taskIdForRuntime, filePath: join(fx.dir, 'escape.md') },
          52
        )
        outcomes[runtimeId] = { readAllowed: !read.isError, escapeCode: escape.payload.code }
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: runtimeId }
      }
    })
    const task = createWorkspaceTask(fx)
    const taskIdForRuntime = task.id
    // Shared task/workspace grant context: interactive sessions derive the same
    // project/session grant rules; no runtime-specific rule branch exists.
    for (const runtimeId of ['cli_dsh', 'cli_mcode'] as const) {
      expectedRuntime = runtimeId
      const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId })
      await fx.service.send(session.id, '对照调用')
    }
    expect(outcomes.cli_dsh).toEqual({ readAllowed: true, escapeCode: 'scope_outside' })
    expect(outcomes.cli_mcode).toEqual(outcomes.cli_dsh)

    await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const codexOptions = fx.drivers.at(-1)!.driverOptions as {
      mcpServers?: unknown
      hostMcpServer?: AcpMcpHttpServer
    }
    expect(codexOptions.mcpServers).toBeUndefined()
    // Codex 同样拿到宿主签发的声明，只是挂载通道不同（thread_config）
    expect(codexOptions.hostMcpServer?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })
})

describe('REL-04 Codex thread_config 通道（规格 §7.2/§7.3）', () => {
  function codexOptionsOf(driver: FakeDriver): CodexAppServerSessionOptions & { mcpServers?: unknown } {
    return driver.driverOptions as CodexAppServerSessionOptions & { mcpServers?: unknown }
  }

  function tokenOfHostServer(server: AcpMcpHttpServer | null | undefined): string | null {
    const header = server?.headers.find((entry) => entry.name.toLowerCase() === 'authorization')
    return header?.value.slice('Bearer '.length) ?? null
  }

  it('每次重建都重签一份新令牌，resumeSessionId 照传（2026-12-19 实测续接带 config 生效）', async () => {
    const fx = setup({ nativeSessionId: 'native-codex-thread' }, { idleTimeoutMs: 40 })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    const firstOptions = codexOptionsOf(fx.drivers[0])
    const firstToken = tokenOfHostServer(firstOptions.hostMcpServer)
    expect(firstToken).toMatch(/^[a-f0-9]{64}$/)
    expect(fx.service.hostToolsAttached(session.id)).toBe(true)

    // 驱动空闲被回收（记录还在）：下一条消息按同一条线程续接，服务重签新令牌
    await waitFor(() => fx.drivers[0].isClosed)
    await fx.service.send(session.id, '闲置后第一句')
    expect(fx.drivers.length).toBeGreaterThanOrEqual(2)
    const resumed = codexOptionsOf(fx.drivers.at(-1)!)
    expect(resumed.resumeSessionId).toBe('native-codex-thread')
    // 新声明、新令牌（旧的随重签立即失效），续接请求的 config 由驱动带上（驱动层用例覆盖）
    expect(resumed.hostMcpServer).not.toBe(firstOptions.hostMcpServer)
    expect(tokenOfHostServer(resumed.hostMcpServer)).not.toBe(firstToken)
    expect(fx.service.hostToolsAttached(session.id)).toBe(true)
  }, 20_000)

  it('挂载结果以驱动启动后核实的 hostMcpStatus 为准：ready 才算挂上，failed/pending 不算', async () => {
    for (const hostMcpStatus of ['ready', 'failed', 'pending'] as const) {
      const fx = setup({ hostMcpStatus })
      const session = await fx.service.open({
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex'
      })
      expect(fx.drivers[0].hostMcpStatus).toBe(hostMcpStatus)
      expect(fx.service.hostToolsAttached(session.id)).toBe(hostMcpStatus === 'ready')
      fx.service.closeAll()
    }
  })

  it('用户 Codex 配置里有同名 stdio 服务时退让不挂；url 同名、别的名字、无配置文件都照常挂', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'rel-04-codex-conflict-'))
    tempDirs.push(codexHome)
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    try {
      // 同名 stdio：不挂，原因写进会话日志，hostToolsAttached 为 false
      writeFileSync(
        join(codexHome, 'config.toml'),
        '[mcp_servers.tk-money-ade]\ncommand = "npx"\nargs = ["-y", "ade-clone"]\n',
        'utf-8'
      )
      const conflicted = setup()
      const session = await conflicted.service.open({
        projectId: conflicted.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex'
      })
      const options = codexOptionsOf(conflicted.drivers[0])
      expect(options.hostMcpServer).toBeUndefined()
      expect(options.mcpServers).toBeUndefined()
      expect(conflicted.service.hostToolsAttached(session.id)).toBe(false)
      const logPath = join(conflicted.dir, 'agent-sessions', session.id, 'session.log')
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain('tk-money-ade')
      expect(log).toContain('同名 stdio')
      expect(log).not.toMatch(/Bearer [a-f0-9]{64}/)
      conflicted.service.closeAll()

      // 同名但是 url 服务：合并无害，照常挂
      writeFileSync(
        join(codexHome, 'config.toml'),
        'mcp_servers.tk-money-ade.url = "http://127.0.0.1:9/mcp"\n',
        'utf-8'
      )
      const urlSameName = setup()
      const urlSession = await urlSameName.service.open({
        projectId: urlSameName.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex'
      })
      expect(codexOptionsOf(urlSameName.drivers[0]).hostMcpServer?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
      expect(urlSameName.service.hostToolsAttached(urlSession.id)).toBe(true)
      urlSameName.service.closeAll()

      // 别的名字：照常挂
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.other]\ncommand = "npx"\n', 'utf-8')
      const otherName = setup()
      const otherSession = await otherName.service.open({
        projectId: otherName.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex'
      })
      expect(codexOptionsOf(otherName.drivers[0]).hostMcpServer).toBeDefined()
      expect(otherName.service.hostToolsAttached(otherSession.id)).toBe(true)
      otherName.service.closeAll()

      // 没有 config.toml：按没有冲突处理，照常挂
      rmSync(join(codexHome, 'config.toml'))
      const noConfig = setup()
      const noConfigSession = await noConfig.service.open({
        projectId: noConfig.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex'
      })
      expect(codexOptionsOf(noConfig.drivers[0]).hostMcpServer).toBeDefined()
      expect(noConfig.service.hostToolsAttached(noConfigSession.id)).toBe(true)
      noConfig.service.closeAll()
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    }
  }, 30_000)

  it('mcpEnabled=false 时 Codex 与改动前一致：不挂、hostToolsAttached 恒为 false', async () => {
    const fx = setup({}, { mcpEnabled: false })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    const options = codexOptionsOf(fx.drivers[0])
    expect(options.hostMcpServer).toBeUndefined()
    expect(options.mcpServers).toBeUndefined()
    expect(fx.service.hostToolsAttached(session.id)).toBe(false)
  })

  it('Close Session 之后 hostToolsAttached 为 false，旧令牌立即失效', async () => {
    const fx = setup()
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    const config = codexOptionsOf(fx.drivers[0]).hostMcpServer!
    const token = tokenOfHostServer(config)!
    expect(fx.service.hostToolsAttached(session.id)).toBe(true)
    const stop = await fx.service.closeSession(session.id)
    expect(stop.outcome).toBe('stopped')
    expect(fx.service.hostToolsAttached(session.id)).toBe(false)
    const denied = await rpc(config, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(denied.status).toBe(401)
  })
})
