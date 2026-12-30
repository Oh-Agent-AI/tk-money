import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { pathWithinWorkspaceRoot } from '../../shared/execution-authorization'
import type { WorkspaceTaskAuthorization } from '../../shared/workspace-task-authorization'
import {
  BROWSER_INTERACTION_CAPABILITIES,
  RESEARCH_BROWSER_CAPABILITIES,
  browserGrantTaskExecutionAllowed,
  normalizeResearchOrigins
} from '../../shared/browser-harness'
import type { AdeStore } from '../db/store'
import { markTaskWaitingExternal, recordMemberCompletion } from '../db/member-collab'
import { listOpenMemberWorkTurnsForTask } from '../db/member-work-turns'
import { listActiveBrowserSourceAuthorizations } from '../db/browser-source-authorizations'
import { listWorkOrderOverviews, getWorkOrderDetailView } from '../db/work-order-views'
import { submitWorkOrderEvidenceAction } from '../db/work-order-evidence'
import { getWorkerScopeStopBlockReason, listWorkerArtifactShares } from '../db/worker-collaboration'
import {
  callBrowserTool,
  createBrowserResearchGrant,
  revokeBrowserGrant
} from '../browser/browser-client'
import {
  AdeMcpLeaseRegistry,
  resolveConfinedWorkspacePath,
  resolveSessionWorkerScope
} from './ade-mcp-resources'
import {
  ADE_MCP_TOOL_DEFINITIONS,
  AdeMcpCredentialStore,
  adeMcpToolDefinition,
  buildAdeMcpHttpServerConfig,
  type AdeMcpToolDefinition
} from './ade-mcp-credentials'
import {
  ADE_BOT_TOOL_DEFINITIONS,
  ADE_BOT_WORKFLOW_TOOL_DEFINITIONS,
  callAdeBotTool,
  callAdeBotWorkflowTool,
  isAdeBotToolName,
  isAdeBotWorkflowToolName,
  validateAdeBotToolArgs,
  validateAdeBotWorkflowToolArgs,
  type AdeBotToolHandlers
} from './bot-tools'
import {
  adeMcpToolVisibility,
  decideAdeMcpToolAuthorization,
  type AdeMcpSessionRuntimeState
} from './ade-mcp-authorization'
import { TEAM_MCP_TOOL_DEFINITIONS, executeTeamMcpTool, isTeamMcpToolName } from './team-tools'

const DEFAULT_TOKEN_TTL_MS = 30 * 60_000
/** 凭据在被使用时按 TTL 滑动续期；从签发起最长存活这么久，之后必须由宿主重新签发。 */
const TOKEN_MAX_LIFETIME_MS = 7 * 24 * 60 * 60_000
/**
 * 管家对话每回合的工具调用上限（spec 管家动作化 §5.3）：超了拒绝这一次调用，
 * 原因写给模型。只对管家对话的会话（surface === 'bot'）生效，任务运行的会话不设限。
 */
export const BOT_TURN_TOOL_CALL_LIMIT = 8
/** 管家浏览器交互需要 open/navigate/snapshot/click 多步，允许更高但仍有限的单回合预算。 */
export const BOT_TURN_BROWSER_TOOL_CALL_LIMIT = 24
/** 同一个工具连续被拒多少次后，这一回合再调它直接拒绝（中间有一次成功就重新数） */
export const BOT_TURN_TOOL_CONSECUTIVE_REJECT_LIMIT = 2
const BOT_TURN_CALL_LIMIT_REASON = '本回合的工具调用次数已用完，请直接用文字回复 CEO。'
const BOT_TURN_CONSECUTIVE_REJECT_REASON = `这个工具已经连续 ${BOT_TURN_TOOL_CONSECUTIVE_REJECT_LIMIT} 次被拒绝，请换一种做法或直接用文字回复。`
const MAX_BODY_BYTES = 1024 * 1024
const MAX_ARTIFACT_CONTENT_BYTES = 64 * 1024
const MAX_DELIVERY_BYTES = 10 * 1024 * 1024
const DEFAULT_WORKSPACE_READ_BYTES = 64 * 1024
const MAX_WORKSPACE_READ_BYTES = 256 * 1024
const MAX_WORKSPACE_WRITE_BYTES = 1024 * 1024
const BROWSER_GRANT_TTL_MS = 30 * 60_000
const BROWSER_RESEARCH_OPERATIONS = new Set([
  'open',
  'list_tabs',
  'navigate',
  'snapshot',
  'screenshot',
  'attach',
  'release',
  'close'
])
const BROWSER_BOT_USE_OPERATIONS = new Set([
  ...BROWSER_RESEARCH_OPERATIONS,
  'click',
  'fill',
  'wait'
])
const ASSET_KINDS = new Set([
  'raw_footage',
  'product_image',
  'generated_video',
  'jianying_draft',
  'audio',
  'document',
  'text',
  'image',
  'structured_data',
  'content_package'
])
const TEXT_ASSET_KINDS = new Set(['document', 'text', 'structured_data', 'content_package'])

export interface AdeMcpHostOptions {
  store: AdeStore
  getSessionState: (sessionId: string) => AdeMcpSessionRuntimeState | null
  now?: () => number
  tokenTtlMs?: number
  /** 凭据滑动续期的总寿命上限（测试可注入）。 */
  tokenMaxLifetimeMs?: number
  /** REL-05: file_write lease renewal TTL and bounded total lifetime (tests may inject). */
  leaseTtlMs?: number
  leaseMaxLifetimeMs?: number
  /**
   * 管家动作化（spec §7.1）：管家级工具的执行器来源。返回 null 表示宿主尚未登记，
   * 此时管家级工具对任何会话都不可见、调用即拒绝；组装点在建好 Bot 运行时后经
   * `setBotToolHandlers` 晚一点登记（每次 tools/list 与 tools/call 都重新读）。
   */
  botTools?: () => AdeBotToolHandlers | null
  /**
   * 05D D4：Workflow 管家工具的开关来源（生产装配按 ADE_WORKFLOW_KIT_TOOLS 读，
   * 默认关闭）。返回 true 时四个工具才进管家对话的工具面；false 时不可见、调用即拒绝，
   * 已有运行的只读查询与任务级取消走原有路径。与 botTools 一样每次裁决都重读。
   */
  workflowBotTools?: () => boolean
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/**
 * 管家对话一个回合的工具调用记账（spec 管家动作化 §5.3）：按（会话，回合）记
 * calls（到达宿主的调用）与 rejected（返回了 isError 或被拒绝的调用）；
 * 回合变了就清零。rejected 还按工具名记连续被拒次数，连续超限后本回合直接拒绝。
 */
interface BotTurnToolLedger {
  turnId: string | null
  calls: number
  rejected: number
  consecutiveRejects: Map<string, number>
}

/** 宿主 MCP 服务观测到的客户端握手事实（只记方法与工具名，不记参数、token 或 URL） */
export interface AdeMcpClientHandshake {
  initializeSeen: boolean
  initializedNotificationSeen: boolean
  toolsListSeen: boolean
  initializeAt: string | null
  initializedNotificationAt: string | null
  toolsListAt: string | null
  toolNamesCount: number | null
  lastToolNames: string[] | null
  lastSeenAt: string | null
  methods: string[]
}

const MAX_CLIENT_HANDSHAKE_METHODS = 32
const MAX_TRACKED_CLIENT_HANDSHAKES = 1_000

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

function textResult(payload: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {})
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function workspaceRootOf(state: AdeMcpSessionRuntimeState, store: AdeStore): string | null {
  const candidates = [
    state.workspaceRoot,
    state.session.workDir,
    store.getProject(state.session.projectId)?.projectDir
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return null
}

function realPathInsideRoot(root: string, candidate: string): { realRoot: string; realPath: string } | null {
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return null
  }
  let realPath: string
  try {
    realPath = realpathSync(candidate)
  } catch {
    return null
  }
  if (!pathWithinWorkspaceRoot(realRoot, realPath)) return null
  return { realRoot, realPath }
}

/**
 * REL-04: authenticated loopback MCP endpoint owned by the host.
 *
 * - Binds 127.0.0.1 only and rejects foreign Host headers (no reliance on
 *   "localhost is safe");
 * - Requires a per-session bearer token with TTL; token is hashed in memory
 *   and revoked on close/stop/rotation;
 * - Every tools/call is re-authorized per request through the unified REL-03
 *   entry; tool arguments never choose project/session identity.
 */
export class AdeMcpHost {
  private readonly store: AdeStore
  private readonly now: () => number
  private readonly getSessionState: (sessionId: string) => AdeMcpSessionRuntimeState | null
  private readonly tokenTtlMs: number
  private readonly tokenMaxLifetimeMs: number
  private readonly credentials = new AdeMcpCredentialStore()
  private readonly leaseRegistry: AdeMcpLeaseRegistry
  /** REL-05: session -> host-issued BrowserHarness Grant ids (revoked on close/stop/turn end). */
  private readonly browserGrantsBySession = new Map<string, Set<string>>()
  /** 管家级工具执行器来源；未登记时管家级工具不可见也不可调用。 */
  private readonly getBotTools: () => AdeBotToolHandlers | null
  /** 05D D4：Workflow 管家工具开关来源；关闭（默认）时四个工具不进工具面。 */
  private readonly getWorkflowBotToolsRegistered: () => boolean
  /** sessionId → 当前回合的工具调用记账（spec 管家动作化 §5.3）；关闭/停止/吊销时清掉 */
  private readonly botTurnToolLedgers = new Map<string, BotTurnToolLedger>()
  /** sessionId（凭据绑定的宿主会话 id）→ 客户端真实发起的 MCP 握手事实 */
  private readonly clientHandshakes = new Map<string, AdeMcpClientHandshake>()
  private server: Server | null = null
  private port: number | null = null
  private starting: Promise<number> | null = null

  constructor(options: AdeMcpHostOptions) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.getSessionState = options.getSessionState
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
    this.tokenMaxLifetimeMs = options.tokenMaxLifetimeMs ?? TOKEN_MAX_LIFETIME_MS
    this.getBotTools = options.botTools ?? (() => null)
    this.getWorkflowBotToolsRegistered = options.workflowBotTools ?? (() => false)
    this.leaseRegistry = new AdeMcpLeaseRegistry({
      ...(options.leaseTtlMs !== undefined ? { ttlMs: options.leaseTtlMs } : {}),
      ...(options.leaseMaxLifetimeMs !== undefined ? { maxLifetimeMs: options.leaseMaxLifetimeMs } : {})
    })
  }

  /** 常驻会话令牌临近失效的判定阈值：剩余寿命不足 10 分钟即建议轮换（重建驱动重签）。 */
  private static readonly CREDENTIAL_ROTATION_THRESHOLD_MS = 10 * 60_000

  /**
   * 审查修正（真机实测：管家常驻会话隔日 @ 即 invalid_or_expired_credential）：
   * 活驱动不会重建，令牌只在驱动构建时签发——滑动 TTL（30 分钟）在空闲后耗尽、
   * 或临近硬寿命上限时，活驱动手里的令牌已死/将死，后续工具调用全部 401。
   * ensureSession 据此关闭活驱动重建（DSH/ACP 按原生会话续接，对话上下文不丢）。
   */
  credentialNeedsRotation(sessionId: string, nowMs: number = this.now()): boolean {
    const record = this.credentials.peek(sessionId)
    if (!record) return true
    // 阈值随 TTL 缩放（不超过 TTL 的三分之一）：短 TTL 的测试令牌不会每回合都被判轮换
    const thresholdMs = Math.min(
      AdeMcpHost.CREDENTIAL_ROTATION_THRESHOLD_MS,
      Math.floor(this.tokenTtlMs / 3)
    )
    const threshold = nowMs + thresholdMs
    return (
      nowMs >= record.expiresAt ||
      threshold >= record.expiresAt ||
      threshold >= record.issuedAt + this.tokenMaxLifetimeMs
    )
  }

  /** Issue (or rotate) the host MCP config for a session; used on new and resume. */
  async issueSessionConfig(sessionId: string): Promise<AcpMcpHttpServer> {
    const port = await this.ensureStarted()
    // 重签凭据对应一次新的驱动构建；上一进程的握手事实不能替新会话作证
    this.clientHandshakes.delete(sessionId)
    const issued = this.credentials.issue(sessionId, this.tokenTtlMs, this.now())
    return buildAdeMcpHttpServerConfig({ port, token: issued.token })
  }

  revokeSession(sessionId: string): boolean {
    this.leaseRegistry.clearSession(sessionId)
    this.revokeBrowserGrants(sessionId)
    this.botTurnToolLedgers.delete(sessionId)
    this.clientHandshakes.delete(sessionId)
    return this.credentials.revokeSession(sessionId)
  }

  /** 记录已通过 Bearer 鉴权的客户端 MCP 方法名；只存方法名与工具名计数，不存参数或凭据 */
  recordMcpClientProgress(sessionId: string, method: string, toolNames?: readonly string[]): void {
    if (!sessionId || !method) return
    const nowIso = new Date(this.now()).toISOString()
    let entry = this.clientHandshakes.get(sessionId)
    if (!entry) {
      if (this.clientHandshakes.size >= MAX_TRACKED_CLIENT_HANDSHAKES) {
        const oldest = this.clientHandshakes.keys().next().value
        if (typeof oldest === 'string') this.clientHandshakes.delete(oldest)
      }
      entry = {
        initializeSeen: false,
        initializedNotificationSeen: false,
        toolsListSeen: false,
        initializeAt: null,
        initializedNotificationAt: null,
        toolsListAt: null,
        toolNamesCount: null,
        lastToolNames: null,
        lastSeenAt: null,
        methods: []
      }
      this.clientHandshakes.set(sessionId, entry)
    }
    this.clientHandshakes.delete(sessionId)
    this.clientHandshakes.set(sessionId, entry)
    entry.lastSeenAt = nowIso
    entry.methods.push(method)
    if (entry.methods.length > MAX_CLIENT_HANDSHAKE_METHODS) entry.methods.shift()
    if (method === 'initialize') {
      entry.initializeSeen = true
      entry.initializeAt ??= nowIso
    } else if (method === 'notifications/initialized') {
      entry.initializedNotificationSeen = true
      entry.initializedNotificationAt ??= nowIso
    } else if (method === 'tools/list' && toolNames) {
      entry.toolsListSeen = true
      entry.toolsListAt = entry.toolsListAt ?? nowIso
      entry.toolNamesCount = toolNames.length
      entry.lastToolNames = [...toolNames]
    }
  }

  readClientHandshake(sessionId: string): AdeMcpClientHandshake | null {
    const entry = this.clientHandshakes.get(sessionId)
    if (!entry) return null
    return {
      ...entry,
      lastToolNames: entry.lastToolNames ? [...entry.lastToolNames] : null,
      methods: [...entry.methods]
    }
  }

  readMcpClientHandshake(sessionId: string): AdeMcpClientHandshake | null {
    return this.readClientHandshake(sessionId)
  }

  /**
   * 一个新回合开始（spec 管家动作化 §5.3）：把这条会话按（会话，回合）的工具调用
   * 记账清零。宿主在派发回合时调用；直接经 executeTool 到达的调用也会在回合 id
   * 变化时按上面的规则重置。
   */
  beginBotTurn(sessionId: string, turnId: string): void {
    this.botTurnToolLedgers.set(sessionId, {
      turnId,
      calls: 0,
      rejected: 0,
      consecutiveRejects: new Map()
    })
  }

  /** 当前回合的工具调用记账（spec 管家动作化 §5.3）；没有记账按 0 处理 */
  botTurnToolStats(sessionId: string): { calls: number; rejected: number } {
    const ledger = this.botTurnToolLedgers.get(sessionId)
    return ledger ? { calls: ledger.calls, rejected: ledger.rejected } : { calls: 0, rejected: 0 }
  }

  /** REL-05: revoke BrowserHarness Grants issued for this session (keeps credentials). */
  revokeBrowserGrants(sessionId: string): void {
    const grants = this.browserGrantsBySession.get(sessionId)
    if (!grants) return
    this.browserGrantsBySession.delete(sessionId)
    for (const grantId of grants) {
      void revokeBrowserGrant(grantId, 'session_turn_ended_or_closed').catch(() => undefined)
    }
  }

  close(): void {
    this.credentials.revokeAll()
    for (const sessionId of [...this.browserGrantsBySession.keys()]) {
      this.revokeBrowserGrants(sessionId)
    }
    this.leaseRegistry.clearAll()
    this.botTurnToolLedgers.clear()
    this.clientHandshakes.clear()
    const server = this.server
    this.server = null
    this.port = null
    this.starting = null
    if (server) {
      try {
        server.close()
      } catch {
        // ignore close errors during shutdown
      }
    }
  }

  private ensureStarted(): Promise<number> {
    if (this.port !== null) return Promise.resolve(this.port)
    if (this.starting) return this.starting
    this.starting = new Promise<number>((resolveListen, rejectListen) => {
      const server = createServer((request, response) => {
        void this.handleHttpRequest(request, response)
      })
      server.once('error', (error) => {
        this.starting = null
        rejectListen(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          this.starting = null
          server.close()
          rejectListen(new Error('ADE MCP 宿主服务未能绑定回环端口'))
          return
        }
        // Do not keep the utility process alive solely for the MCP listener.
        server.unref()
        this.server = server
        this.port = address.port
        resolveListen(address.port)
      })
    })
    return this.starting
  }

  private async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const respondJson = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void => {
      const body = JSON.stringify(payload)
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        ...extraHeaders
      })
      response.end(body)
    }
    try {
      if (request.method !== 'POST') {
        respondJson(405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        return
      }
      const pathname = (request.url ?? '').split('?')[0]
      if (pathname !== '/mcp') {
        respondJson(404, { error: 'not_found' })
        return
      }
      // Trusted loopback binding: reject DNS-rebinding style Host headers.
      const host = String(request.headers.host ?? '').toLowerCase()
      const port = this.port
      if (port === null) {
        respondJson(503, { error: 'mcp_host_not_ready' })
        return
      }
      const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
      if (!allowedHosts.has(host)) {
        respondJson(403, { error: 'host_not_allowed' })
        return
      }
      const authHeader = Array.isArray(request.headers.authorization)
        ? request.headers.authorization[0]
        : request.headers.authorization
      const match = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null
      // 每次通过认证的请求都把有效期滑动到 now + TTL（不超过总寿命上限）：超过 30 分钟的长回合
      // 不会中途失去 ADE 工具，而闲置或泄露的令牌仍会在最后一次使用后的一个 TTL 内失效。
      const credential = match
        ? this.credentials.resolve(match[1], this.now(), {
            ttlMs: this.tokenTtlMs,
            maxLifetimeMs: this.tokenMaxLifetimeMs
          })
        : null
      if (!credential) {
        respondJson(401, { error: 'invalid_or_expired_credential' }, { 'WWW-Authenticate': 'Bearer' })
        return
      }
      const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
      if (!contentType.includes('application/json')) {
        respondJson(415, { error: 'unsupported_media_type' })
        return
      }
      const raw = await new Promise<{ body: string; tooLarge: boolean }>((resolveBody, rejectBody) => {
        const chunks: Buffer[] = []
        let total = 0
        let tooLarge = false
        request.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > MAX_BODY_BYTES) {
            tooLarge = true
            return
          }
          chunks.push(chunk)
        })
        request.on('end', () => resolveBody({ body: Buffer.concat(chunks).toString('utf-8'), tooLarge }))
        request.on('error', rejectBody)
      })
      if (raw.tooLarge) {
        respondJson(413, { error: 'payload_too_large' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.body)
      } catch {
        respondJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      if (Array.isArray(parsed)) {
        const responses: unknown[] = []
        for (const item of parsed) {
          const result = await this.handleRpcMessage(item, credential.sessionId)
          if (result !== null) responses.push(result)
        }
        if (responses.length === 0) {
          response.writeHead(202)
          response.end()
          return
        }
        respondJson(200, responses)
        return
      }
      const result = await this.handleRpcMessage(parsed, credential.sessionId)
      if (result === null) {
        response.writeHead(202)
        response.end()
        return
      }
      respondJson(200, result)
    } catch (error) {
      respondJson(500, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
      })
    }
  }

  private async handleRpcMessage(raw: unknown, sessionId: string): Promise<unknown | null> {
    const message = asRecord(raw)
    if (!message) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const request = message as JsonRpcRequest
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const id = request.id ?? null
    const method = typeof request.method === 'string' ? request.method : ''
    if (!method) {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } : null
    }
    if (!hasId || method.startsWith('notifications/')) {
      // Notifications (including notifications/initialized) have no response.
      this.recordMcpClientProgress(sessionId, method)
      return null
    }
    try {
      switch (method) {
        case 'initialize': {
          this.recordMcpClientProgress(sessionId, method)
          const params = asRecord(request.params) ?? {}
          const protocolVersion =
            typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
              ? params.protocolVersion
              : '2024-11-05'
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'tk-money-ade', version: '0.1.0' }
            }
          }
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }
        case 'tools/list': {
          const tools = this.visibleToolDefinitions(sessionId)
          this.recordMcpClientProgress(sessionId, method, tools.map((tool) => tool.name))
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema
              }))
            }
          }
        }
        case 'tools/call': {
          const params = asRecord(request.params) ?? {}
          const name = optionalText(params.name)
          const args = asRecord(params.arguments) ?? {}
          if (!name) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires name' } }
          }
          const result = await this.executeTool(sessionId, name, args, id)
          return { jsonrpc: '2.0', id, result }
        }
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } }
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
      }
    }
  }

  private deniedResult(payload: unknown): McpToolResult {
    return textResult(payload, true)
  }

  /**
   * 本会话可见的工具清单（spec 管家动作化 §7.4）：和 tools/call 走同一条可见范围规则
   * （adeMcpToolVisibility）。管家对话的会话看到只读的三个任务级工具加五个管家级工具
   * （宿主登记了执行器才算真实可用，未登记不列出）；Workflow 管家工具（05D D4）只在
   * ADE_WORKFLOW_KIT_TOOLS 开关打开时并列出；面板会话与任务运行的会话保持
   * 原有六工具清单不变。
   */
  private visibleToolDefinitions(sessionId: string): readonly AdeMcpToolDefinition[] {
    const state = this.getSessionState(sessionId)
    const botToolsRegistered = Boolean(this.getBotTools())
    const workflowToolsRegistered = this.getWorkflowBotToolsRegistered()
    return [
      ...ADE_MCP_TOOL_DEFINITIONS,
      ...TEAM_MCP_TOOL_DEFINITIONS,
      ...ADE_BOT_TOOL_DEFINITIONS,
      // 开关关闭时过滤规则会按同一句话拒绝，这里不列出；开关打开时也只有管家对话的会话能看到
      ...ADE_BOT_WORKFLOW_TOOL_DEFINITIONS
    ].filter((tool) =>
      adeMcpToolVisibility({
        toolName: tool.name,
        state,
        botToolsRegistered,
        workflowToolsRegistered,
        store: this.store,
        sessionId
      }).allowed
    )
  }

  /**
   * 进入一次工具调用（spec 管家动作化 §5.3）：按（会话，回合）取记账，回合 id 变了就
   * 清零。所有会话都记账；每回合上限只对管家对话的会话（surface === 'bot'）生效，
   * 由 botTurnToolLimitReason 的调用方把关。
   */
  private enterBotTurnToolCall(
    sessionId: string,
    state: AdeMcpSessionRuntimeState | null
  ): BotTurnToolLedger | null {
    if (!state) return null
    const turnId = state.activeTurn?.turnId ?? null
    const existing = this.botTurnToolLedgers.get(sessionId)
    if (!existing || existing.turnId !== turnId) {
      const fresh: BotTurnToolLedger = {
        turnId,
        calls: 0,
        rejected: 0,
        consecutiveRejects: new Map()
      }
      this.botTurnToolLedgers.set(sessionId, fresh)
      return fresh
    }
    return existing
  }

  /** 每回合上限与同一工具连续被拒的上限（spec 管家动作化 §5.3）；没超返回 null */
  private botTurnToolLimitReason(ledger: BotTurnToolLedger, toolName: string): string | null {
    const callLimit =
      toolName === 'ade_browser_use' ? BOT_TURN_BROWSER_TOOL_CALL_LIMIT : BOT_TURN_TOOL_CALL_LIMIT
    if (ledger.calls >= callLimit) {
      return BOT_TURN_CALL_LIMIT_REASON
    }
    if ((ledger.consecutiveRejects.get(toolName) ?? 0) >= BOT_TURN_TOOL_CONSECUTIVE_REJECT_LIMIT) {
      return BOT_TURN_CONSECUTIVE_REJECT_REASON
    }
    return null
  }

  /** 一次调用结算：总数照记；被拒的记入 rejected 并累加该工具的连续被拒数，成功则重新数 */
  private settleBotTurnToolCall(ledger: BotTurnToolLedger, toolName: string, rejected: boolean): void {
    ledger.calls += 1
    if (rejected) {
      ledger.rejected += 1
      ledger.consecutiveRejects.set(toolName, (ledger.consecutiveRejects.get(toolName) ?? 0) + 1)
    } else {
      ledger.consecutiveRejects.set(toolName, 0)
    }
  }

  private async executeTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const state = this.getSessionState(sessionId)
    // 按（会话，回合）记账（spec 管家动作化 §5.3）；管家对话的会话另设每回合上限：
    // 超限直接拒绝这一次调用，原因写给模型，不再进入授权与执行。
    const ledger = this.enterBotTurnToolCall(sessionId, state)
    if (ledger && state?.session.surface === 'bot') {
      const limitReason = this.botTurnToolLimitReason(ledger, name)
      if (limitReason) {
        ledger.calls += 1
        ledger.rejected += 1
        return this.deniedResult({
          error: 'bot_turn_tool_limit',
          tool: name,
          reason: limitReason,
          requestId
        })
      }
    }
    const result = await this.executeAuthorizedTool(sessionId, name, args, requestId)
    if (ledger) {
      this.settleBotTurnToolCall(ledger, name, result.isError === true)
    }
    return result
  }

  private async executeAuthorizedTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const state = this.getSessionState(sessionId)
    const definition = adeMcpToolDefinition(name)
    const action = definition?.action ?? 'mcp.ade.unknown_tool'
    const resources = this.authorizationResources(name, state, args)
    const auth = decideAdeMcpToolAuthorization({
      store: this.store,
      sessionId,
      state,
      action,
      toolName: name,
      botToolsRegistered: Boolean(this.getBotTools()),
      workflowToolsRegistered: this.getWorkflowBotToolsRegistered(),
      ...(resources ? { resources } : {}),
      requestId,
      nowMs: this.now()
    })
    if (!definition) {
      return this.deniedResult({
        error: 'unknown_tool',
        decision: auth.decision.decision,
        code: auth.decision.code,
        reason: auth.decision.reason
      })
    }
    if (auth.decision.decision !== 'allow' || !auth.context || !state) {
      return this.deniedResult({
        error: 'authorization_denied',
        decision: auth.decision.decision,
        code: auth.decision.code,
        reason: auth.decision.reason,
        action
      })
    }
    try {
      if (isTeamMcpToolName(definition.name)) {
        return await executeTeamMcpTool({
          store: this.store,
          sessionId,
          state,
          toolName: definition.name,
          args,
          requestId
        })
      }
      if (isAdeBotToolName(definition.name)) {
        return await this.executeBotTool(definition, state, args, requestId)
      }
      // 05D D4：Workflow 管家工具与管家级工具同一口径（可见范围已在授权入口核对，
      // 这里只做参数逐个校验与分派；项目身份取会话绑定的项目，参数选不了项目）。
      if (isAdeBotWorkflowToolName(definition.name)) {
        return await this.executeBotWorkflowTool(definition, state, args, requestId)
      }
      switch (definition.name) {
        case 'ade_work_order_read':
          return textResult(this.readWorkOrder(state, args))
        case 'ade_artifact_read':
          return await this.readArtifact(
            sessionId,
            state,
            args,
            requestId,
            auth.grant?.workspaceAuthorization ?? null
          )
        case 'ade_delivery_submit':
          return this.submitDelivery(sessionId, state, args)
        case 'ade_workspace_read':
          return this.readWorkspace(state, args)
        case 'ade_workspace_write':
          return await this.writeWorkspace(sessionId, state, args, requestId)
        case 'ade_browser_research':
          return await this.browserResearch(sessionId, state, args, requestId)
        case 'ade_browser_use':
          return await this.browserUse(sessionId, state, args, requestId)
      }
    } catch (error) {
      return this.deniedResult({
        error: 'tool_error',
        action: definition.action,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /**
   * 管家级工具的宿主侧执行（spec 管家动作化 §6.2）：校验、授权、审计都已在上面
   * 完成，这里只做参数逐个校验与分派。参数不合格只拒绝这一次调用（invalid_argument
   * 写给模型看），不让回合失败；执行器返回的 blocked / unchanged 原样回给模型，
   * 不改写成成功。
   */
  private async executeBotTool(
    definition: AdeMcpToolDefinition,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const toolName = definition.name
    const handlers = this.getBotTools()
    if (!isAdeBotToolName(toolName) || !handlers) {
      // 授权入口在未登记时已拒绝；这里只兜真实不一致的情形，不假装可执行。
      return this.deniedResult({
        error: 'bot_tools_unavailable',
        action: definition.action,
        reason: '宿主没有登记管家级工具的执行器，不能执行这个动作。',
        requestId
      })
    }
    const parsed = validateAdeBotToolArgs(toolName, args)
    if (!parsed.ok) {
      return textResult(
        {
          error: 'invalid_argument',
          tool: toolName,
          problems: parsed.problems,
          hint: parsed.hint,
          requestId
        },
        true
      )
    }
    const outcome = await callAdeBotTool(handlers, state.session.projectId, toolName, parsed.args)
    return textResult({ tool: toolName, requestId, ...(outcome as Record<string, unknown>) })
  }

  /**
   * Workflow 管家工具的宿主侧执行（05D D4）：与 executeBotTool 同一口径——可见范围与
   * 授权已在上面完成，这里只做参数逐个校验与分派。参数不合格只拒绝这一次调用
   * （invalid_argument 写给模型看）；执行器返回的 rejected / error 原样回给模型，
   * 不改写成成功。项目身份取会话绑定的项目（state.session.projectId），
   * 参数里没有也不接受 projectId / taskId——模型填了也会被 .strict() schema 拒掉。
   */
  private async executeBotWorkflowTool(
    definition: AdeMcpToolDefinition,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const toolName = definition.name
    const handlers = this.getBotTools()
    if (!isAdeBotWorkflowToolName(toolName) || !handlers) {
      // 可见范围入口在未登记/开关关闭时已拒绝；这里只兜真实不一致的情形，不假装可执行。
      return this.deniedResult({
        error: 'bot_tools_unavailable',
        action: definition.action,
        reason: '宿主没有登记管家级工具的执行器，不能执行这个动作。',
        requestId
      })
    }
    const parsed = validateAdeBotWorkflowToolArgs(toolName, args)
    if (!parsed.ok) {
      return textResult(
        {
          error: 'invalid_argument',
          tool: toolName,
          problems: parsed.problems,
          hint: parsed.hint,
          requestId
        },
        true
      )
    }
    const outcome = await callAdeBotWorkflowTool(handlers, state.session.projectId, toolName, parsed.args)
    return textResult({ tool: toolName, requestId, ...(outcome as Record<string, unknown>) })
  }

  private authorizationResources(
    name: string,
    state: AdeMcpSessionRuntimeState | null,
    args: Record<string, unknown>
  ): { paths?: string[]; origins?: string[] } | undefined {
    if (name === 'ade_delivery_submit') {
      const filePath = optionalText(args.filePath)
      return { paths: filePath ? [filePath] : [] }
    }
    if (name === 'ade_workspace_read' || name === 'ade_workspace_write') {
      const rawPath = optionalText(args.path)
      if (!rawPath || !state) return { paths: [] }
      const root = workspaceRootOf(state, this.store)
      if (!root) return { paths: [] }
      return { paths: [isAbsolute(rawPath) ? rawPath : resolve(root, rawPath)] }
    }
    if (name === 'ade_browser_research' && optionalText(args.operation) === 'navigate') {
      const url = optionalText(args.url)
      if (!url) return { origins: [] }
      try {
        return { origins: [new URL(url).origin] }
      } catch {
        return { origins: [url] }
      }
    }
    if (name === 'ade_artifact_read' && args.includeContent === true && state) {
      const assetId = optionalText(args.assetId)
      if (assetId) {
        const asset = this.store.getAsset(assetId)
        if (asset && asset.projectId === state.session.projectId) {
          return { paths: [asset.filePath] }
        }
      }
    }
    return undefined
  }

  private readWorkspace(state: AdeMcpSessionRuntimeState, args: Record<string, unknown>): McpToolResult {
    const projectId = state.session.projectId
    const root = workspaceRootOf(state, this.store)
    const resolved = resolveConfinedWorkspacePath({
      root,
      requestedPath: optionalText(args.path),
      mustExist: true
    })
    if (!resolved.ok) {
      return this.deniedResult({
        error: 'workspace_path_denied',
        code: resolved.code,
        reason: resolved.reason
      })
    }
    const st = statSync(resolved.absolutePath)
    if (!st.isFile()) {
      return this.deniedResult({ error: 'workspace_path_denied', code: 'not_a_file', reason: '目标不是普通文件' })
    }
    const maxBytesRaw =
      typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
        ? Math.floor(args.maxBytes)
        : DEFAULT_WORKSPACE_READ_BYTES
    if (maxBytesRaw <= 0) {
      return this.deniedResult({ error: 'invalid_input', code: 'invalid_max_bytes', reason: 'maxBytes 必须为正数' })
    }
    const maxBytes = Math.min(maxBytesRaw, MAX_WORKSPACE_READ_BYTES)
    const bytes = readFileSync(resolved.absolutePath)
    const slice = bytes.subarray(0, maxBytes)
    if (slice.includes(0)) {
      return this.deniedResult({
        error: 'workspace_read_denied',
        code: 'binary_file',
        reason: '工作区文本读取不返回包含 NUL 的二进制文件'
      })
    }
    return textResult({
      projectId,
      relativePath: resolved.relativePath,
      content: slice.toString('utf-8'),
      contentTruncated: bytes.length > slice.length,
      bytes: bytes.length,
      sha256: sha256Of(bytes),
      source: 'host_workspace_read'
    })
  }

  private async writeWorkspace(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const projectId = state.session.projectId
    const content = typeof args.content === 'string' ? args.content : null
    if (content === null) {
      return this.deniedResult({ error: 'invalid_input', code: 'content_required', reason: 'content 必须是字符串' })
    }
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.length > MAX_WORKSPACE_WRITE_BYTES) {
      return this.deniedResult({
        error: 'workspace_write_denied',
        code: 'content_too_large',
        reason: '写入内容超过宿主上限 ' + MAX_WORKSPACE_WRITE_BYTES + ' 字节'
      })
    }
    const root = workspaceRootOf(state, this.store)
    const resolved = resolveConfinedWorkspacePath({
      root,
      requestedPath: optionalText(args.path),
      mustExist: false
    })
    if (!resolved.ok) {
      return this.deniedResult({
        error: 'workspace_path_denied',
        code: resolved.code,
        reason: resolved.reason
      })
    }
    let leaseView: { leaseId: string; fence: number; expiresAt: string; renewed: boolean } | null = null
    const runId = state.activeTurn?.runId ?? null
    if (runId) {
      // REL-05: native business writes must assert the collab file_write lease on every call.
      const scope = resolveSessionWorkerScope(this.store, state.session, runId)
      if (!scope) {
        return this.deniedResult({
          error: 'resource_lease_denied',
          code: 'worker_scope_unavailable',
          reason: '业务 Run 没有活动的 Worker scope，不能获取文件写入租约'
        })
      }
      const lease = this.leaseRegistry.ensureFileWriteLease({
        store: this.store,
        sessionId,
        scope,
        workspaceRoot: resolved.realRoot,
        targetPath: resolved.absolutePath,
        nowMs: this.now()
      })
      if (!lease.ok) {
        return this.deniedResult({
          error: 'resource_lease_denied',
          code: lease.code,
          reason: lease.reason,
          ...(lease.holder ? { holder: lease.holder } : {})
        })
      }
      leaseView = {
        leaseId: lease.lease.leaseId,
        fence: lease.lease.fence,
        expiresAt: lease.lease.expiresAt,
        renewed: lease.renewed
      }
    }
    try {
      mkdirSync(dirname(resolved.absolutePath), { recursive: true })
      const tempPath = resolve(dirname(resolved.absolutePath), '.ade-write-' + randomBytes(12).toString('hex') + '.tmp')
      let fd: number | undefined
      try {
        fd = openSync(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
        let written = 0
        while (written < bytes.length) {
          written += writeSync(fd, bytes, written, bytes.length - written)
        }
        fsyncSync(fd)
        closeSync(fd)
        fd = undefined
        renameSync(tempPath, resolved.absolutePath)
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd)
          } catch {
            // ignore cleanup error
          }
        }
        if (existsSync(tempPath)) {
          try {
            unlinkSync(tempPath)
          } catch {
            // ignore cleanup error
          }
        }
      }
      const writtenBytes = readFileSync(resolved.absolutePath)
      const digest = sha256Of(writtenBytes)
      if (writtenBytes.length !== bytes.length || digest !== sha256Of(bytes)) {
        return this.deniedResult({
          error: 'workspace_write_denied',
          code: 'host_verify_failed',
          reason: '宿主写入后读回校验失败'
        })
      }
      return textResult({
        projectId,
        taskId: state.activeTurn?.runId
          ? this.store.getAgentSessionRunLink(state.activeTurn.runId)?.taskId ?? null
          : null,
        relativePath: resolved.relativePath,
        sha256: digest,
        bytes: writtenBytes.length,
        previousFileExisted: resolved.existed,
        lease: leaseView,
        hostVerification: {
          pathInsideWorkspace: true,
          sha256ComputedByHost: true,
          atomicReplace: true
        },
        requestId
      })
    } catch (error) {
      return this.deniedResult({
        error: 'workspace_write_denied',
        code: 'write_failed',
        reason: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private async browserResearch(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const operation = optionalText(args.operation)
    if (!operation || !BROWSER_RESEARCH_OPERATIONS.has(operation)) {
      return this.deniedResult({
        error: 'browser_operation_denied',
        code: 'operation_not_allowed',
        reason: '仅支持受控只读浏览器操作：open/list_tabs/navigate/snapshot/screenshot/attach/release/close',
        requestId
      })
    }
    const runId = state.activeTurn?.runId ?? null
    if (!runId) {
      return this.deniedResult({
        error: 'authorization_denied',
        code: 'revoked',
        reason: '浏览器研究只允许绑定活动业务 Run 的原生会话调用',
        action: 'mcp.ade.browser.research'
      })
    }
    const link = this.store.getAgentSessionRunLink(runId)
    const run = this.store.getAgentRun(runId)
    const task = link ? this.store.getTask(link.taskId) : null
    if (
      !link ||
      link.sessionId !== state.session.id ||
      !run ||
      run.status !== 'running' ||
      !task ||
      task.projectId !== state.session.projectId
    ) {
      return this.deniedResult({
        error: 'browser_grant_denied',
        code: 'run_context_invalid',
        reason: '浏览器研究缺少与当前会话绑定的活动业务 Run / 任务'
      })
    }
    if (!browserGrantTaskExecutionAllowed(task.execution)) {
      return this.deniedResult({
        error: 'browser_grant_denied',
        code: 'contract_runtime_mode',
        reason: '任务执行契约不允许浏览器研究（需要 generic_agent + workspace/native_session）'
      })
    }
    const declaredOrigins = task.execution?.browserResearch?.allowedOrigins ?? []
    if (declaredOrigins.length === 0) {
      return this.deniedResult({
        error: 'browser_grant_denied',
        code: 'origins_not_declared',
        reason: '任务契约未声明 browserResearch.allowedOrigins'
      })
    }
    const normalized = normalizeResearchOrigins([...declaredOrigins])
    if (normalized.rejected.length > 0 || normalized.origins.length === 0) {
      return this.deniedResult({
        error: 'browser_grant_denied',
        code: 'origins_invalid',
        reason: '任务契约的浏览器来源不合法（不允许私网/非法 origin）'
      })
    }
    const scope = resolveSessionWorkerScope(this.store, state.session, runId)
    if (!scope) {
      return this.deniedResult({
        error: 'resource_lease_denied',
        code: 'worker_scope_unavailable',
        reason: '业务 Run 没有活动的 Worker scope，不能建立浏览器单写租约'
      })
    }
    const scopeStopBlockReason =
      getWorkerScopeStopBlockReason(this.store, scope.id) ?? run.stopBlockedReason ?? null
    if (scopeStopBlockReason) {
      return this.deniedResult({
        error: 'resource_lease_denied',
        code: 'worker_scope_stop_blocked',
        reason: 'Worker scope 处于停止结果未核实/在途未结算阻断状态，禁止继续浏览器操作：' + scopeStopBlockReason
      })
    }
    const grantId = await this.ensureBrowserGrant(sessionId, state, task.id, runId, scope.orderId, scope.id, scope.workerId, normalized.origins)
    if (!grantId.ok) return this.deniedResult(grantId.payload)
    const workerScopeId = scope.id
    const leaseId = optionalText(args.leaseId)
    let toolName: string
    let toolArgs: Record<string, unknown>
    switch (operation) {
      case 'open':
        toolName = 'browser_open'
        toolArgs = { grantId: grantId.grantId, workerScopeId }
        break
      case 'list_tabs':
        toolName = 'browser_list_tabs'
        toolArgs = { grantId: grantId.grantId, workerScopeId }
        break
      case 'attach': {
        const tabId = optionalText(args.tabId)
        if (!tabId) {
          return this.deniedResult({ error: 'invalid_input', code: 'tab_id_required', reason: 'attach 需要 tabId' })
        }
        toolName = 'browser_attach'
        toolArgs = { grantId: grantId.grantId, tabId, workerScopeId }
        break
      }
      case 'navigate':
      case 'snapshot':
      case 'screenshot':
      case 'release':
      case 'close': {
        if (!leaseId) {
          return this.deniedResult({ error: 'invalid_input', code: 'lease_id_required', reason: operation + ' 需要 leaseId' })
        }
        toolName = 'browser_' + operation
        toolArgs = {
          leaseId,
          workerScopeId,
          ...(operation === 'navigate' ? { url: optionalText(args.url) } : {}),
          ...(operation === 'snapshot' && typeof args.offset === 'number' ? { offset: args.offset } : {}),
          ...(operation === 'snapshot' && typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
          ...((operation === 'snapshot' || operation === 'screenshot') && optionalText(args.expectedRevision)
            ? { expectedRevision: optionalText(args.expectedRevision) }
            : {}),
          ...((operation === 'release' || operation === 'close') && optionalText(args.reason)
            ? { reason: optionalText(args.reason) }
            : {})
        }
        break
      }
      default:
        return this.deniedResult({ error: 'browser_operation_denied', code: 'operation_not_allowed', reason: '不支持的浏览器操作' })
    }
    const envelope = await callBrowserTool(toolName as Parameters<typeof callBrowserTool>[0], toolArgs)
    if (!envelope.ok) {
      // A revoked grant is not reusable; drop it so the next authorised call re-issues.
      if (envelope.code === 'BROWSER_GRANT_REVOKED') this.dropBrowserGrant(sessionId, grantId.grantId)
      return this.deniedResult({
        error: 'browser_tool_denied',
        code: envelope.code,
        reason: envelope.message,
        ...(envelope.remediation ? { remediation: envelope.remediation } : {}),
        operation,
        requestId
      })
    }
    return textResult({ operation, grantId: grantId.grantId, ...(envelope.result as Record<string, unknown>) })
  }

  /**
   * 管家浏览器交互（ZCode Browser Use 风格）：
   * - 只对 surface=bot 的管家对话开放；
   * - 允许来源只能来自 CEO 在项目设置里批准的项目级浏览器来源授权；
   * - 模型只传宿主快照签发的一次性 ref 与 expectedRevision，不传 selector/CDP/JS；
   * - Grant 在本回合内复用，回合结束由 AgentSessionService 统一撤销。
   */
  private async browserUse(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const operation = optionalText(args.operation)
    if (!operation || !BROWSER_BOT_USE_OPERATIONS.has(operation)) {
      return this.deniedResult({
        error: 'browser_operation_denied',
        code: 'operation_not_allowed',
        reason:
          '仅支持受控浏览器操作：open/list_tabs/navigate/snapshot/screenshot/attach/release/close/click/fill/wait',
        requestId
      })
    }
    if (state.session.surface !== 'bot') {
      return this.deniedResult({
        error: 'authorization_denied',
        code: 'revoked',
        reason: 'ade_browser_use 只在管家对话的会话里可用',
        requestId
      })
    }
    if (!state.activeTurn || state.activeTurn.aborted) {
      return this.deniedResult({
        error: 'authorization_denied',
        code: 'revoked',
        reason: '浏览器交互只允许在活动的管家回合内调用',
        requestId
      })
    }
    const authorizedOrigins = listActiveBrowserSourceAuthorizations(
      this.store,
      state.session.projectId,
      new Date(this.now())
    )
      .filter((authorization) => authorization.taskId === null)
      .flatMap((authorization) => authorization.origins)
    const normalized = normalizeResearchOrigins(authorizedOrigins)
    if (normalized.rejected.length > 0 || normalized.origins.length === 0) {
      this.revokeBrowserGrants(sessionId)
      return this.deniedResult({
        error: 'browser_grant_denied',
        code: 'origins_not_authorized',
        reason: '项目没有有效的项目级浏览器来源授权；请先在 项目设置 → 浏览器来源授权 中由 CEO 批准来源',
        requestId
      })
    }
    if (operation === 'navigate') {
      const rawUrl = optionalText(args.url)
      if (!rawUrl) {
        return this.deniedResult({ error: 'invalid_input', code: 'url_required', reason: 'navigate 需要 url', requestId })
      }
      let origin: string
      try {
        origin = new URL(rawUrl).origin
      } catch {
        return this.deniedResult({ error: 'invalid_input', code: 'url_invalid', reason: 'navigate 的 URL 不合法', requestId })
      }
      if (!normalized.origins.includes(origin)) {
        return this.deniedResult({
          error: 'browser_grant_denied',
          code: 'origin_not_authorized',
          reason: '目标来源不在项目级浏览器来源授权内：' + origin,
          requestId
        })
      }
    }

    const grantId = await this.ensureBotBrowserGrant(sessionId, state, normalized.origins)
    if (!grantId.ok) return this.deniedResult(grantId.payload)

    const leaseId = optionalText(args.leaseId)
    let toolName: string
    let toolArgs: Record<string, unknown>
    switch (operation) {
      case 'open':
        toolName = 'browser_open'
        toolArgs = { grantId: grantId.grantId }
        break
      case 'list_tabs':
        toolName = 'browser_list_tabs'
        toolArgs = { grantId: grantId.grantId }
        break
      case 'attach': {
        const tabId = optionalText(args.tabId)
        if (!tabId) {
          return this.deniedResult({ error: 'invalid_input', code: 'tab_id_required', reason: 'attach 需要 tabId', requestId })
        }
        toolName = 'browser_attach'
        toolArgs = { grantId: grantId.grantId, tabId }
        break
      }
      case 'navigate':
      case 'snapshot':
      case 'screenshot':
      case 'release':
      case 'close': {
        if (!leaseId) {
          return this.deniedResult({ error: 'invalid_input', code: 'lease_id_required', reason: operation + ' 需要 leaseId', requestId })
        }
        toolName = 'browser_' + operation
        toolArgs = {
          leaseId,
          ...(operation === 'navigate' ? { url: optionalText(args.url) } : {}),
          ...(operation === 'snapshot' && typeof args.offset === 'number' ? { offset: args.offset } : {}),
          ...(operation === 'snapshot' && typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
          ...((operation === 'snapshot' || operation === 'screenshot') && optionalText(args.expectedRevision)
            ? { expectedRevision: optionalText(args.expectedRevision) }
            : {}),
          ...((operation === 'release' || operation === 'close') && optionalText(args.reason)
            ? { reason: optionalText(args.reason) }
            : {})
        }
        break
      }
      case 'click': {
        const ref = optionalText(args.ref)
        const expectedRevision = optionalText(args.expectedRevision)
        if (!leaseId || !ref || !expectedRevision) {
          return this.deniedResult({
            error: 'invalid_input',
            code: 'click_input_required',
            reason: 'click 需要 leaseId、ref 和 expectedRevision',
            requestId
          })
        }
        toolName = 'browser_click'
        toolArgs = { leaseId, ref, expectedRevision }
        break
      }
      case 'fill': {
        const ref = optionalText(args.ref)
        const expectedRevision = optionalText(args.expectedRevision)
        if (!leaseId || !ref || !expectedRevision || typeof args.value !== 'string') {
          return this.deniedResult({
            error: 'invalid_input',
            code: 'fill_input_required',
            reason: 'fill 需要 leaseId、ref、value 和 expectedRevision',
            requestId
          })
        }
        toolName = 'browser_fill'
        toolArgs = { leaseId, ref, value: args.value, expectedRevision }
        break
      }
      case 'wait': {
        const ref = optionalText(args.ref)
        const condition = optionalText(args.condition)
        if (!leaseId || !ref || (condition !== 'visible' && condition !== 'hidden')) {
          return this.deniedResult({
            error: 'invalid_input',
            code: 'wait_input_required',
            reason: 'wait 需要 leaseId、ref 和 condition（visible/hidden）',
            requestId
          })
        }
        toolName = 'browser_wait'
        toolArgs = {
          leaseId,
          ref,
          condition,
          ...(typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? { timeoutMs: args.timeoutMs }
            : {}),
          ...(optionalText(args.expectedRevision) ? { expectedRevision: optionalText(args.expectedRevision) } : {})
        }
        break
      }
      default:
        return this.deniedResult({ error: 'browser_operation_denied', code: 'operation_not_allowed', reason: '不支持的浏览器操作', requestId })
    }

    const envelope = await callBrowserTool(toolName as Parameters<typeof callBrowserTool>[0], toolArgs)
    if (!envelope.ok) {
      if (envelope.code === 'BROWSER_GRANT_REVOKED') this.dropBrowserGrant(sessionId, grantId.grantId)
      return this.deniedResult({
        error: 'browser_tool_denied',
        code: envelope.code,
        reason: envelope.message,
        ...(envelope.remediation ? { remediation: envelope.remediation } : {}),
        operation,
        requestId
      })
    }
    return textResult({ operation, grantId: grantId.grantId, ...(envelope.result as Record<string, unknown>) })
  }

  private async ensureBotBrowserGrant(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    allowedOrigins: readonly string[]
  ): Promise<{ ok: true; grantId: string } | { ok: false; payload: Record<string, unknown> }> {
    const existing = this.browserGrantsBySession.get(sessionId)
    if (existing && existing.size > 0) {
      const last = [...existing][existing.size - 1]
      if (last) return { ok: true, grantId: last }
    }
    try {
      const turnId = state.activeTurn?.turnId ?? state.session.id
      const grant = await createBrowserResearchGrant({
        projectId: state.session.projectId,
        taskId: `bot-session:${state.session.id}`,
        runId: `bot-turn:${turnId}`,
        allowedOrigins: [...allowedOrigins],
        allowedCapabilities: [
          ...RESEARCH_BROWSER_CAPABILITIES,
          ...BROWSER_INTERACTION_CAPABILITIES
        ],
        interactionMode: 'project_approved',
        ttlMs: BROWSER_GRANT_TTL_MS
      })
      const set = this.browserGrantsBySession.get(sessionId) ?? new Set<string>()
      set.add(grant.id)
      this.browserGrantsBySession.set(sessionId, set)
      return { ok: true, grantId: grant.id }
    } catch (error) {
      return {
        ok: false,
        payload: {
          error: 'browser_grant_denied',
          code: 'browser_grant_failed',
          reason: error instanceof Error ? error.message : String(error)
        }
      }
    }
  }

  private async ensureBrowserGrant(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    taskId: string,
    runId: string,
    orderId: string,
    scopeId: string,
    workerId: string,
    allowedOrigins: readonly string[]
  ): Promise<{ ok: true; grantId: string } | { ok: false; payload: Record<string, unknown> }> {
    const existing = this.browserGrantsBySession.get(sessionId)
    if (existing && existing.size > 0) {
      const last = [...existing][existing.size - 1]
      if (last) return { ok: true, grantId: last }
    }
    try {
      const grant = await createBrowserResearchGrant({
        projectId: state.session.projectId,
        taskId,
        runId,
        allowedOrigins: [...allowedOrigins],
        allowedCapabilities: [...RESEARCH_BROWSER_CAPABILITIES],
        ttlMs: BROWSER_GRANT_TTL_MS,
        contextScopeId: 'work_order:' + orderId,
        workerId,
        scopeId
      })
      const set = this.browserGrantsBySession.get(sessionId) ?? new Set<string>()
      set.add(grant.id)
      this.browserGrantsBySession.set(sessionId, set)
      return { ok: true, grantId: grant.id }
    } catch (error) {
      return {
        ok: false,
        payload: {
          error: 'browser_grant_denied',
          code: 'browser_grant_failed',
          reason: error instanceof Error ? error.message : String(error)
        }
      }
    }
  }

  private dropBrowserGrant(sessionId: string, grantId: string): void {
    const set = this.browserGrantsBySession.get(sessionId)
    if (!set) return
    set.delete(grantId)
    if (set.size === 0) this.browserGrantsBySession.delete(sessionId)
  }

  private readWorkOrder(state: AdeMcpSessionRuntimeState, args: Record<string, unknown>): unknown {
    const projectId = state.session.projectId
    const orderId = optionalText(args.orderId)
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('项目不存在: ' + projectId)
    if (orderId) {
      const detail = getWorkOrderDetailView(this.store, projectId, orderId)
      return {
        projectId,
        orderId: detail.orderId,
        readAt: detail.readAt,
        summary: detail.summary
      }
    }
    return {
      project: {
        id: project.id,
        name: project.name,
        category: project.category,
        businessProfile: project.businessProfile
      },
      workOrders: listWorkOrderOverviews(this.store, projectId)
    }
  }

  private async readArtifact(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>,
    requestId: string | number | null,
    workspaceAuthorization?: WorkspaceTaskAuthorization | null
  ): Promise<McpToolResult> {
    const projectId = state.session.projectId
    const assetId = optionalText(args.assetId)
    const taskId = optionalText(args.taskId)
    const includeContent = args.includeContent === true
    const runId = state.activeTurn?.runId ?? null
    const workerScope = runId ? resolveSessionWorkerScope(this.store, state.session, runId) : null
    const inputArtifactIds = new Set(workspaceAuthorization?.inputArtifactIds ?? [])
    type AssetAccess = { shareId?: string; sharedFromTaskId?: string }
    const checkAssetAccess = (
      asset: { id: string; taskId: string | null }
    ): { ok: true; access: AssetAccess } | { ok: false; code: string; reason: string } => {
      if (!workerScope) return { ok: true, access: {} }
      if (asset.taskId === workerScope.taskId || asset.taskId === null || inputArtifactIds.has(asset.id)) {
        return { ok: true, access: {} }
      }
      const shares = listWorkerArtifactShares(this.store, {
        projectId,
        targetTaskId: workerScope.taskId,
        artifactId: asset.id
      })
      const active = shares.find((share) => share.state === 'active' && share.orderId === workerScope.orderId)
      if (active) {
        return { ok: true, access: { shareId: active.id, sharedFromTaskId: active.sourceTaskId } }
      }
      const revoked = shares.find((share) => share.state === 'revoked')
      return {
        ok: false,
        code: revoked ? 'share_revoked' : 'share_required',
        reason: revoked
          ? '产物共享已撤销，不能继续读取该下游产物'
          : '跨任务产物需要同一工单内有效的产物共享授权'
      }
    }
    let assets: Array<NonNullable<ReturnType<AdeStore['getAsset']>>>
    const assetAccess = new Map<string, AssetAccess>()
    if (assetId) {
      const asset = this.store.getAsset(assetId)
      if (!asset || asset.projectId !== projectId) throw new Error('Artifact 不存在或不属于当前项目: ' + assetId)
      const access = checkAssetAccess(asset)
      if (!access.ok) {
        return this.deniedResult({
          error: 'artifact_not_authorized',
          code: access.code,
          reason: access.reason,
          artifactId: assetId
        })
      }
      assetAccess.set(asset.id, access.access)
      assets = [asset]
    } else if (taskId) {
      const task = this.store.getTask(taskId)
      if (!task || task.projectId !== projectId) throw new Error('任务不存在或不属于当前项目: ' + taskId)
      const filtered = this.store.listTaskArtifacts(taskId).filter((asset) => asset.projectId === projectId)
      assets = []
      for (const asset of filtered) {
        const access = checkAssetAccess(asset)
        if (!access.ok) continue
        assetAccess.set(asset.id, access.access)
        assets.push(asset)
      }
    } else {
      const filtered = this.store.listAssets(projectId).slice(0, 50)
      assets = []
      for (const asset of filtered) {
        const access = checkAssetAccess(asset)
        if (!access.ok) continue
        assetAccess.set(asset.id, access.access)
        assets.push(asset)
      }
    }
    const describe = (asset: (typeof assets)[number]) => {
      const access = assetAccess.get(asset.id) ?? {}
      return {
        id: asset.id,
        projectId: asset.projectId,
        taskId: asset.taskId,
        runId: asset.runId,
        versionNo: asset.versionNo,
        kind: asset.kind,
        outputLabel: asset.outputLabel,
        verificationStatus: asset.verificationStatus,
        sha256: asset.sha256,
        sizeHint: null,
        createdAt: asset.createdAt,
        metadataJson: asset.metadataJson,
        provenance: {
          sourceTaskId: asset.taskId,
          sourceRunId: asset.runId,
          sessionId: state.session.id,
          sharedFromTaskId: access.sharedFromTaskId ?? null,
          shareId: access.shareId ?? null
        }
      }
    }
    if (!includeContent) {
      return textResult({ projectId, artifacts: assets.map(describe) })
    }
    if (!assetId || assets.length !== 1) {
      throw new Error('includeContent=true 需要指定单个 assetId')
    }
    // Second unified-entry decision for the content path: workspace-scoped rule
    // verifies the host-recorded artifact path stays inside the grant root.
    const asset = assets[0]
    const contentAuth = decideAdeMcpToolAuthorization({
      store: this.store,
      sessionId,
      state,
      action: 'mcp.ade.artifact.read_content',
      resources: { paths: [asset.filePath] },
      requestId,
      nowMs: this.now()
    })
    if (contentAuth.decision.decision !== 'allow') {
      return this.deniedResult({
        error: 'authorization_denied',
        action: 'mcp.ade.artifact.read_content',
        decision: contentAuth.decision.decision,
        code: contentAuth.decision.code,
        reason: contentAuth.decision.reason
      })
    }
    const root = workspaceRootOf(state, this.store)
    if (!root) throw new Error('缺少宿主绑定的工作目录，不能读取 Artifact 内容')
    if (!TEXT_ASSET_KINDS.has(asset.kind)) {
      throw new Error('Artifact 类型 ' + asset.kind + ' 不支持文本内容读取')
    }
    const inside = realPathInsideRoot(root, asset.filePath)
    if (!inside) throw new Error('Artifact 真实路径不在宿主授权工作目录内')
    const stat = statSync(inside.realPath)
    if (!stat.isFile()) throw new Error('Artifact 不是普通文件')
    const bytes = readFileSync(inside.realPath)
    const slice = bytes.subarray(0, MAX_ARTIFACT_CONTENT_BYTES)
    if (slice.includes(0)) throw new Error('Artifact 内容不是文本')
    return textResult({
      projectId,
      artifacts: assets.map(describe),
      content: slice.toString('utf-8'),
      contentTruncated: bytes.length > slice.length,
      contentBytes: bytes.length,
      hostComputedSha256: sha256Of(bytes),
      recordedSha256: asset.sha256
    })
  }

  private submitDelivery(
    sessionId: string,
    state: AdeMcpSessionRuntimeState,
    args: Record<string, unknown>
  ): McpToolResult {
    const projectId = state.session.projectId
    const taskId = optionalText(args.taskId)
    if (!taskId) throw new Error('taskId 必须是非空字符串')
    const task = this.store.getTask(taskId)
    if (!task || task.projectId !== projectId) throw new Error('任务不存在或不属于当前项目: ' + taskId)
    const runId = state.activeTurn?.runId ?? null
    const workerScope = runId ? resolveSessionWorkerScope(this.store, state.session, runId) : null
    const run = runId ? this.store.getAgentRun(runId) : null
    const stopBlockedReason =
      (workerScope ? getWorkerScopeStopBlockReason(this.store, workerScope.id) : null) ??
      run?.stopBlockedReason ??
      null
    if (stopBlockedReason) {
      return this.deniedResult({
        error: 'resource_lease_denied',
        code: 'worker_scope_stop_blocked',
        reason: 'Worker scope 处于停止结果未核实/在途未结算阻断状态，禁止提交新的交付产物：' + stopBlockedReason
      })
    }
    if (workerScope) {
      const leaseHealth = this.leaseRegistry.assertTrackedLeasesHealthy(this.store, sessionId, this.now())
      if (!leaseHealth.ok) {
        return this.deniedResult({
          error: 'resource_lease_denied',
          code: leaseHealth.code,
          reason: leaseHealth.reason
        })
      }
    }
    const outcome = optionalText(args.outcome)
    const pendingRaw = asRecord(args.pending)
    const waitingOn = pendingRaw ? optionalText(pendingRaw.waitingOn) : null
    if (outcome === 'waiting_external') {
      if (!waitingOn) throw new Error('waiting_external 必须提供 pending.waitingOn')
      const openTurn = listOpenMemberWorkTurnsForTask(this.store, taskId)[0]
      markTaskWaitingExternal(this.store, {
        projectId,
        taskId,
        turnId: openTurn?.id ?? null,
        pending: {
          waitingOn,
          ...(optionalText(pendingRaw?.checkAfter) ? { checkAfter: optionalText(pendingRaw?.checkAfter)! } : {}),
          ...(optionalText(pendingRaw?.resumeTrigger) ? { resumeTrigger: optionalText(pendingRaw?.resumeTrigger)! } : {})
        }
      })
      if (!optionalText(args.filePath)) {
        return textResult({
          projectId,
          taskId,
          outcome: 'waiting_external',
          pending: { waitingOn },
          hostVerification: { waitingExternal: true }
        })
      }
    }
    const filePath = optionalText(args.filePath)
    if (!filePath) throw new Error('filePath 必须是非空字符串')
    const root = workspaceRootOf(state, this.store)
    if (!root) throw new Error('缺少宿主绑定的工作目录，不能提交交付物')
    const absolute = isAbsolute(filePath) ? filePath : resolve(root, filePath)
    if (!existsSync(absolute)) throw new Error('交付物文件不存在: ' + filePath)
    const inside = realPathInsideRoot(root, absolute)
    if (!inside) throw new Error('交付物真实路径不在宿主授权工作目录内: ' + filePath)
    const stat = statSync(inside.realPath)
    if (!stat.isFile()) throw new Error('交付物不是普通文件: ' + filePath)
    if (stat.size > MAX_DELIVERY_BYTES) throw new Error('交付物超过宿主上限 ' + MAX_DELIVERY_BYTES + ' 字节')
    const bytes = readFileSync(inside.realPath)
    const digest = sha256Of(bytes)
    const declaredRaw = optionalText(args.declaredSha256)
    if (declaredRaw && declaredRaw.toLowerCase() !== digest) {
      throw new Error('declaredSha256 与宿主计算结果不一致：声明 ' + declaredRaw + '，宿主 ' + digest)
    }
    const kindInput = optionalText(args.kind)
    const kind = kindInput && ASSET_KINDS.has(kindInput) ? kindInput : 'document'
    const outputLabel = optionalText(args.outputLabel)
    const versionNo = this.store.getNextAssetVersion(taskId, null)
    // Self-reported verification flags (verificationStatus / verified / status)
    // are deliberately ignored: the host records pending_verification until its
    // own acceptance path verifies the deliverable.
    const asset = this.store.createAsset({
      projectId,
      taskId,
      runId: state.activeTurn?.runId ?? null,
      versionNo,
      kind: kind as Parameters<AdeStore['createAsset']>[0]['kind'],
      filePath: inside.realPath,
      sha256: digest,
      outputLabel,
      verificationStatus: 'pending_verification',
      metadataJson: JSON.stringify({
        submittedVia: 'ade_mcp',
        sessionId: state.session.id,
        callerId: workerScope ? 'worker:' + workerScope.workerId : 'session:' + state.session.id,
        runId,
        taskId,
        workerScopeId: workerScope?.id ?? null,
        sizeBytes: bytes.length,
        declaredSha256Matched: declaredRaw ? true : null,
        selfReportedStatusIgnored: ['verificationStatus', 'verified', 'status'].some(
          (key) => key in args
        )
      })
    })
    let evidence: unknown = null
    const evidenceArgs = asRecord(args.evidence)
    if (evidenceArgs) {
      const receipt = submitWorkOrderEvidenceAction(this.store, {
        projectId,
        orderId: evidenceArgs.orderId,
        baselineVersion: evidenceArgs.baselineVersion,
        expectedRevision: evidenceArgs.expectedRevision,
        criterionId: evidenceArgs.criterionId,
        sourceEventKey: evidenceArgs.sourceEventKey,
        submittedBy: 'session:' + state.session.id,
        observedAt: evidenceArgs.observedAt,
        ...(evidenceArgs.actualValue !== undefined ? { actualValue: evidenceArgs.actualValue } : {}),
        ...(evidenceArgs.scope !== undefined ? { scope: evidenceArgs.scope } : {}),
        ...(evidenceArgs.source !== undefined ? { source: evidenceArgs.source } : {}),
        ...(evidenceArgs.unit !== undefined ? { unit: evidenceArgs.unit } : {}),
        ...(evidenceArgs.window !== undefined ? { window: evidenceArgs.window } : {}),
        ...(evidenceArgs.query !== undefined ? { query: evidenceArgs.query } : {}),
        ...(evidenceArgs.note !== undefined ? { note: evidenceArgs.note } : {}),
        ...(evidenceArgs.version !== undefined ? { version: evidenceArgs.version } : {}),
        artifactId: asset.id,
        evidenceHash: digest
      })
      evidence = {
        evidenceId: receipt.evidence.id,
        inserted: receipt.inserted,
        supersededEvidenceId: receipt.supersededEvidenceId,
        outcome: receipt.detail.summary.progress?.outcome ?? null
      }
    }
    const completionOutcome =
      outcome === 'succeeded' || outcome === 'failed' || outcome === 'waiting_external' ? outcome : null
    const openTurn = listOpenMemberWorkTurnsForTask(this.store, taskId)[0]
    if (openTurn && completionOutcome) {
      const filesModified = Array.isArray(args.filesModified)
        ? args.filesModified.filter((item): item is string => typeof item === 'string')
        : []
      recordMemberCompletion(this.store, {
        turnId: openTurn.id,
        outcome: completionOutcome,
        pending: waitingOn ? { waitingOn } : null,
        filesModified
      })
    }
    return textResult({
      projectId,
      asset: {
        id: asset.id,
        projectId: asset.projectId,
        taskId: asset.taskId,
        runId: asset.runId,
        versionNo: asset.versionNo,
        kind: asset.kind,
        outputLabel: asset.outputLabel,
        filePath: asset.filePath,
        sha256: asset.sha256,
        verificationStatus: asset.verificationStatus,
        createdAt: asset.createdAt
      },
      hostVerification: {
        pathInsideWorkspace: true,
        sha256ComputedByHost: true,
        contentVerified: false,
        selfReportedStatusIgnored: ['verificationStatus', 'verified', 'status'].some((key) => key in args)
      },
      ...(evidence ? { evidence } : {}),
      ...(outcome ? { outcome } : {})
    })
  }
}
