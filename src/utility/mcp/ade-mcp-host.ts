import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { pathWithinWorkspaceRoot } from '../../shared/execution-authorization'
import type { AdeStore } from '../db/store'
import { listWorkOrderOverviews, getWorkOrderDetailView } from '../db/work-order-views'
import { submitWorkOrderEvidenceAction } from '../db/work-order-evidence'
import {
  ADE_MCP_TOOL_DEFINITIONS,
  AdeMcpCredentialStore,
  adeMcpToolDefinition,
  buildAdeMcpHttpServerConfig
} from './ade-mcp-credentials'
import {
  decideAdeMcpToolAuthorization,
  type AdeMcpSessionRuntimeState
} from './ade-mcp-authorization'

const DEFAULT_TOKEN_TTL_MS = 30 * 60_000
const MAX_BODY_BYTES = 1024 * 1024
const MAX_ARTIFACT_CONTENT_BYTES = 64 * 1024
const MAX_DELIVERY_BYTES = 10 * 1024 * 1024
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
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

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
  private readonly credentials = new AdeMcpCredentialStore()
  private server: Server | null = null
  private port: number | null = null
  private starting: Promise<number> | null = null

  constructor(options: AdeMcpHostOptions) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.getSessionState = options.getSessionState
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
  }

  /** Issue (or rotate) the host MCP config for a session; used on new and resume. */
  async issueSessionConfig(sessionId: string): Promise<AcpMcpHttpServer> {
    const port = await this.ensureStarted()
    const issued = this.credentials.issue(sessionId, this.tokenTtlMs, this.now())
    return buildAdeMcpHttpServerConfig({ port, token: issued.token })
  }

  revokeSession(sessionId: string): boolean {
    return this.credentials.revokeSession(sessionId)
  }

  close(): void {
    this.credentials.revokeAll()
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
      const credential = match ? this.credentials.resolve(match[1], this.now()) : null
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
      return null
    }
    try {
      switch (method) {
        case 'initialize': {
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
        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: ADE_MCP_TOOL_DEFINITIONS.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema
              }))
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

  private async executeTool(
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
      switch (definition.name) {
        case 'ade_work_order_read':
          return textResult(this.readWorkOrder(state, args))
        case 'ade_artifact_read':
          return await this.readArtifact(sessionId, state, args, requestId)
        case 'ade_delivery_submit':
          return this.submitDelivery(state, args)
      }
    } catch (error) {
      return this.deniedResult({
        error: 'tool_error',
        action: definition.action,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private authorizationResources(
    name: string,
    state: AdeMcpSessionRuntimeState | null,
    args: Record<string, unknown>
  ): { paths?: string[] } | undefined {
    if (name === 'ade_delivery_submit') {
      const filePath = optionalText(args.filePath)
      return { paths: filePath ? [filePath] : [] }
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
    requestId: string | number | null
  ): Promise<McpToolResult> {
    const projectId = state.session.projectId
    const assetId = optionalText(args.assetId)
    const taskId = optionalText(args.taskId)
    const includeContent = args.includeContent === true
    let assets
    if (assetId) {
      const asset = this.store.getAsset(assetId)
      if (!asset || asset.projectId !== projectId) throw new Error('Artifact 不存在或不属于当前项目: ' + assetId)
      assets = [asset]
    } else if (taskId) {
      const task = this.store.getTask(taskId)
      if (!task || task.projectId !== projectId) throw new Error('任务不存在或不属于当前项目: ' + taskId)
      assets = this.store.listTaskArtifacts(taskId).filter((asset) => asset.projectId === projectId)
    } else {
      assets = this.store.listAssets(projectId).slice(0, 50)
    }
    const describe = (asset: (typeof assets)[number]) => ({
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
      metadataJson: asset.metadataJson
    })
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

  private submitDelivery(state: AdeMcpSessionRuntimeState, args: Record<string, unknown>): McpToolResult {
    const projectId = state.session.projectId
    const taskId = optionalText(args.taskId)
    if (!taskId) throw new Error('taskId 必须是非空字符串')
    const task = this.store.getTask(taskId)
    if (!task || task.projectId !== projectId) throw new Error('任务不存在或不属于当前项目: ' + taskId)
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
        callerId: 'session:' + state.session.id,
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
      ...(evidence ? { evidence } : {})
    })
  }
}
