import { z } from 'zod'
import type { Readable, Writable } from 'node:stream'
import type { ZodType } from 'zod'
import {
  AGENT_INTERACTION_PROTOCOL_VERSION,
  DEFAULT_CONTROL_FRAME_BYTES,
  MAX_CONTROL_FRAME_BYTES,
  agentInteractionEventSchema,
  approvalDecisionSchema,
  initializeResultSchema,
  journalAckSchema,
  runtimeModelsResultSchema,
  sessionOpenResultSchema,
  sessionRecoverResultSchema,
  sessionSendResultSchema,
  stopReceiptSchema,
  type AgentInteractionApprovalDecision,
  type AgentInteractionInitializeResult,
  type AgentInteractionJournalAck,
  type AgentInteractionMcpHandshakeParams,
  type AgentInteractionProtocolErrorCode,
  type AgentInteractionFailureKind,
  type AgentInteractionRecoverResult,
  type AgentInteractionRuntimeModelsResult,
  type AgentInteractionSessionOpenResult,
  type AgentInteractionSessionSendResult,
  type AgentInteractionStopReceipt,
  agentInteractionEventSchema as eventSchema,
  type AgentInteractionEvent
} from '../../shared/agent-interaction-contracts'

export class AgentInteractionRpcError extends Error {
  readonly rpcCode: number
  readonly protocolError: AgentInteractionProtocolErrorCode | null
  readonly failureKind: AgentInteractionFailureKind | null
  readonly retryable: boolean | null
  readonly data: unknown
  readonly mayHaveReachedEngine: boolean

  constructor(init: {
    rpcCode: number
    message: string
    data?: unknown
    mayHaveReachedEngine?: boolean
  }) {
    super(init.message)
    this.name = 'AgentInteractionRpcError'
    this.rpcCode = init.rpcCode
    this.data = init.data
    const dataObj = init.data && typeof init.data === 'object' ? (init.data as Record<string, unknown>) : null
    this.protocolError = dataObj && typeof dataObj.protocolError === 'string'
      ? dataObj.protocolError as AgentInteractionProtocolErrorCode
      : null
    this.failureKind = dataObj && typeof dataObj.failureKind === 'string'
      ? dataObj.failureKind as AgentInteractionFailureKind
      : null
    this.retryable = dataObj && typeof dataObj.retryable === 'boolean' ? dataObj.retryable : null
    this.mayHaveReachedEngine = init.mayHaveReachedEngine ?? false
  }

  get outcomeUnknown(): boolean {
    return this.mayHaveReachedEngine || this.protocolError === 'result_unknown'
  }
}

export class AgentInteractionTransportError extends Error {
  readonly code: string
  readonly mayHaveReachedEngine: boolean

  constructor(code: string, message: string, mayHaveReachedEngine: boolean) {
    super(message)
    this.name = 'AgentInteractionTransportError'
    this.code = code
    this.mayHaveReachedEngine = mayHaveReachedEngine
  }

  get outcomeUnknown(): boolean {
    return this.mayHaveReachedEngine
  }
}

export class AgentInteractionTimeoutError extends Error {
  readonly code = 'AGENT_INTERACTION_TIMEOUT'
  readonly method: string
  readonly mayHaveReachedEngine: boolean

  constructor(method: string, timeoutMs: number, mayHaveReachedEngine: boolean) {
    super(`agent-interaction request ${method} timed out after ${timeoutMs}ms`)
    this.name = 'AgentInteractionTimeoutError'
    this.method = method
    this.mayHaveReachedEngine = mayHaveReachedEngine
  }

  get outcomeUnknown(): boolean {
    return this.mayHaveReachedEngine
  }
}

export interface AgentInteractionClientHandlers {
  onEventAppend?: (params: unknown) => Promise<AgentInteractionJournalAck> | AgentInteractionJournalAck
  onApproval?: (params: unknown) => Promise<AgentInteractionApprovalDecision> | AgentInteractionApprovalDecision
  onMcpHandshake?: (params: AgentInteractionMcpHandshakeParams) => Promise<unknown> | unknown
  onLog?: (params: Record<string, unknown>) => void
  onAudit?: (params: Record<string, unknown>) => void
  onNotification?: (method: string, params: Record<string, unknown>) => void
  onTransportClosed?: (error: Error) => void
}

interface PendingEntry {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const ZERO_DIGEST = '0'.repeat(64)

function redactFrameErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .slice(0, 240)
}

function rejectResponseFor(params: Record<string, unknown>): AgentInteractionApprovalDecision {
  const requestId = typeof params.requestId === 'string' && params.requestId ? params.requestId : 'unknown'
  const generation = typeof params.generation === 'string' && params.generation ? params.generation : 'unknown'
  const paramsDigest = typeof params.paramsDigest === 'string' && /^[0-9a-f]{64}$/.test(params.paramsDigest)
    ? params.paramsDigest
    : ZERO_DIGEST
  return { decision: 'reject', requestId, generation, paramsDigest }
}

export interface AgentInteractionClientOptions {
  defaultTimeoutMs?: number
  maxFrameBytes?: number
  handlers?: AgentInteractionClientHandlers
}

export class AgentInteractionClient {
  lastInitialize: AgentInteractionInitializeResult | null = null
  private readonly pending = new Map<string, PendingEntry>()
  private readonly maxFrameBytes: number
  private readonly defaultTimeoutMs: number
  private handlers: AgentInteractionClientHandlers
  private nextRequestId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false
  private closeError: Error | null = null

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    options: AgentInteractionClientOptions = {}
  ) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_CONTROL_FRAME_BYTES
    if (this.maxFrameBytes > MAX_CONTROL_FRAME_BYTES) {
      throw new Error(`maxFrameBytes cannot exceed hard cap ${MAX_CONTROL_FRAME_BYTES}`)
    }
    this.handlers = options.handlers ?? {}

    input.on('data', this.handleData)
    input.on('end', this.handleEnd)
    input.on('close', this.handleEnd)
    input.on('error', this.handleStreamError)
    output.on('error', this.handleStreamError)
  }

  get isClosed(): boolean {
    return this.closed
  }

  setHandlers(handlers: AgentInteractionClientHandlers): void {
    if (this.closed) throw new Error('cannot set handlers on closed client')
    this.handlers = handlers
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.closed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf])
    let newlineIdx = this.buffer.indexOf(0x0a)
    while (newlineIdx >= 0) {
      const lineBuf = this.buffer.subarray(0, newlineIdx)
      this.buffer = this.buffer.subarray(newlineIdx + 1)
      if (lineBuf.length > this.maxFrameBytes) {
        this.terminate(new AgentInteractionTransportError('FRAME_LIMIT_EXCEEDED', `incoming frame exceeds ${this.maxFrameBytes} bytes`, true), true)
        return
      }
      this.handleLine(lineBuf.toString('utf8').replace(/\r$/, ''))
      if (this.closed) return
      newlineIdx = this.buffer.indexOf(0x0a)
    }
    if (this.buffer.length > this.maxFrameBytes) {
      this.terminate(new AgentInteractionTransportError('FRAME_LIMIT_EXCEEDED', `incoming frame exceeds ${this.maxFrameBytes} bytes`, true), true)
    }
  }

  private readonly handleEnd = (): void => {
    if (!this.closed) {
      this.terminate(new AgentInteractionTransportError('SIDECAR_EOF', 'sidecar transport closed (EOF)', true), false)
    }
  }

  private readonly handleStreamError = (err: Error): void => {
    this.terminate(new AgentInteractionTransportError('SIDECAR_STREAM_ERROR', redactFrameErrorText(err.message), true), false)
  }

  private handleLine(text: string): void {
    if (!text.trim()) return
    let frame: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
      frame = parsed as Record<string, unknown>
    } catch {
      this.writeRaw({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }

    const method = typeof frame.method === 'string' ? frame.method : null
    const hasId = frame.id !== undefined && frame.id !== null && (typeof frame.id === 'string' || typeof frame.id === 'number')

    if (method) {
      if (hasId) {
        void this.handleIncomingRequest(String(frame.id), method, this.asRecord(frame.params))
      } else {
        this.handleIncomingNotification(method, this.asRecord(frame.params))
      }
      return
    }

    if (hasId) {
      const key = String(frame.id)
      const entry = this.pending.get(key)
      if (!entry) return
      this.pending.delete(key)
      clearTimeout(entry.timer)
      const errObj = frame.error
      if (errObj && typeof errObj === 'object') {
        const e = errObj as Record<string, unknown>
        entry.reject(new AgentInteractionRpcError({
          rpcCode: typeof e.code === 'number' ? e.code : -32000,
          message: typeof e.message === 'string' ? redactFrameErrorText(e.message) : 'Remote RPC error',
          data: e.data,
          mayHaveReachedEngine: true
        }))
      } else {
        entry.resolve(frame.result)
      }
    }
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  }

  private async handleIncomingRequest(id: string, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      let result: unknown
      if (method === 'host/event/append') {
        if (this.handlers.onEventAppend) {
          result = await this.handlers.onEventAppend(params)
          result = journalAckSchema.parse(result)
        } else {
          result = { accepted: false, deduplicated: false, hostSeq: 0 }
        }
      } else if (method === 'host/approval') {
        if (this.handlers.onApproval) {
          try {
            result = approvalDecisionSchema.parse(await this.handlers.onApproval(params))
          } catch {
            result = rejectResponseFor(params)
          }
        } else {
          result = rejectResponseFor(params)
        }
      } else if (method === 'host/mcp/handshake') {
        if (this.handlers.onMcpHandshake) {
          result = await this.handlers.onMcpHandshake({
            sessionId: typeof params.sessionId === 'string' ? params.sessionId : '',
            ...(typeof params.nativeSessionId === 'string' ? { nativeSessionId: params.nativeSessionId } : {})
          })
        } else {
          result = null
        }
      } else if (method === 'host/log' || method === 'host/audit') {
        const cb = method === 'host/log' ? this.handlers.onLog : this.handlers.onAudit
        cb?.(this.redactRecord(params))
        result = { ok: true }
      } else {
        this.writeRaw({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not handled: ${method}` } })
        return
      }
      this.writeRaw({ jsonrpc: '2.0', id, result })
    } catch (err) {
      const message = redactFrameErrorText(err instanceof Error ? err.message : String(err))
      this.writeRaw({ jsonrpc: '2.0', id, error: { code: -32000, message, data: { protocolError: 'internal_error' } } })
    }
  }

  private handleIncomingNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'host/event/append') {
      if (this.handlers.onEventAppend) {
        void Promise.resolve(this.handlers.onEventAppend(params)).catch(() => undefined)
      }
      return
    }
    if (method === 'host/log' || method === 'host/audit') {
      const cb = method === 'host/log' ? this.handlers.onLog : this.handlers.onAudit
      cb?.(this.redactRecord(params))
      return
    }
    this.handlers.onNotification?.(method, params)
  }

  private redactRecord(record: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) {
      out[k] = typeof v === 'string'
        ? v.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
        : v
    }
    return out
  }

  private writeRaw(frame: Record<string, unknown>): boolean {
    if (this.closed) return false
    const line = `${JSON.stringify(frame)}\n`
    if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) return false
    try {
      this.output.write(line, 'utf8')
      return true
    } catch (err) {
      this.terminate(new AgentInteractionTransportError('WRITE_FAILED', redactFrameErrorText(err instanceof Error ? err.message : String(err)), true), false)
      return false
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: { timeoutMs?: number; schema?: ZodType<T>; signal?: AbortSignal } = {}
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AgentInteractionTransportError('SIDECAR_CLOSED', this.closeError?.message ?? 'sidecar client is closed', false))
    }
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const id = `h_${this.nextRequestId++}`
    const frame: Record<string, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {}
    }

    const line = `${JSON.stringify(frame)}\n`
    if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) {
      return Promise.reject(new AgentInteractionTransportError('FRAME_LIMIT_EXCEEDED', `outgoing frame exceeds ${this.maxFrameBytes} bytes`, false))
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        options.signal?.removeEventListener('abort', onAbort)
        reject(new AgentInteractionTimeoutError(method, timeoutMs, method === 'session/send' || method === 'session/open'))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      const onAbort = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new AgentInteractionTransportError('REQUEST_ABORTED', `request ${method} aborted by host`, false))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          if (options.schema) {
            const parsed = options.schema.safeParse(value)
            if (!parsed.success) {
              reject(new AgentInteractionTransportError('INVALID_RESPONSE_SCHEMA', `invalid response schema for ${method}`, true))
              return
            }
            resolve(parsed.data)
            return
          }
          resolve(value as T)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
      })

      try {
        this.output.write(line, 'utf8', (err) => {
          if (err && this.pending.has(id)) {
            const entry = this.pending.get(id)!
            this.pending.delete(id)
            clearTimeout(entry.timer)
            entry.reject(new AgentInteractionTransportError('WRITE_FAILED', redactFrameErrorText(err.message), true))
          }
        })
      } catch (err) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.reject(new AgentInteractionTransportError('WRITE_FAILED', redactFrameErrorText(err instanceof Error ? err.message : String(err)), true))
        }
      }
    })
  }

  terminate(error: Error, destroyStreams: boolean): void {
    if (this.closed) return
    this.closed = true
    this.closeError = error
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    if (destroyStreams) {
      try { (this.input as unknown as { destroy?: () => void }).destroy?.() } catch { /* ignore */ }
      try { (this.output as unknown as { destroy?: () => void }).destroy?.() } catch { /* ignore */ }
    }
    this.handlers.onTransportClosed?.(error)
  }

  close(): void {
    this.terminate(new AgentInteractionTransportError('CLIENT_CLOSED', 'client closed by host', false), false)
  }

  async initialize(clientName = 'tk-money-host', timeoutMs = 15_000): Promise<AgentInteractionInitializeResult> {
    const result = await this.request('initialize', {
      protocolVersion: AGENT_INTERACTION_PROTOCOL_VERSION,
      clientName,
      deadlineMs: timeoutMs
    }, { timeoutMs, schema: initializeResultSchema })
    this.lastInitialize = result
    return result
  }

  openSession(params: {
    sessionId: string
    runtimeId: string
    generation: string
    cwd: string
    sandbox?: { mode: 'read-only' | 'workspace-write'; approvalPolicy: string }
    hostMcpServers?: Array<{ name: string; url: string; token?: string }>
    model?: string | null
    resumeToken?: string | null
    codexHome?: string
    homeLockTimeoutMs?: number
    ephemeral?: boolean
    hostMcpSettleTimeoutMs?: number
    expectedTools?: string[]
    effort?: string
    dshCredentials?: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string }
    deadlineMs?: number
  }, timeoutMs = 60_000): Promise<AgentInteractionSessionOpenResult> {
    return this.request('session/open', {
      sandbox: { mode: 'read-only', approvalPolicy: 'never' },
      ...params,
      deadlineMs: params.deadlineMs ?? timeoutMs
    }, { timeoutMs: timeoutMs + 1_000, schema: sessionOpenResultSchema })
  }

  sendSession(params: {
    sessionId: string
    generation: string
    attemptId: string
    idempotencyKey: string
    text: string
    effort?: string
    outputSchema?: Record<string, unknown>
    requireHostMcpReady?: boolean
    deadlineMs?: number
  }, timeoutMs = 120_000): Promise<AgentInteractionSessionSendResult> {
    return this.request('session/send', params, { timeoutMs, schema: sessionSendResultSchema })
  }

  cancelSession(params: { sessionId: string; generation: string; turnId?: string | null; deadlineMs?: number }, timeoutMs = 12_000): Promise<AgentInteractionStopReceipt> {
    return this.request('session/cancel', params, { timeoutMs, schema: stopReceiptSchema })
  }

  closeSession(params: { sessionId: string; generation?: string; deadlineMs?: number }, timeoutMs = 15_000): Promise<AgentInteractionStopReceipt> {
    return this.request('session/close', params, { timeoutMs, schema: stopReceiptSchema })
  }

  processStop(params: { sessionId: string; deadlineMs?: number }, timeoutMs = 15_000): Promise<AgentInteractionStopReceipt> {
    return this.request('process/stop', params, { timeoutMs, schema: stopReceiptSchema })
  }

  recoverSession(params: {
    sessionId: string
    generation: string
    attemptId: string
    resumeToken?: string | null
    nativeSessionId?: string | null
    replayFromSeq?: number
    hostMcpServers?: Array<{ name: string; url: string; token?: string }>
    cwd?: string
    model?: string | null
    allowRecreate?: boolean
    hostMcpSettleTimeoutMs?: number
    expectedTools?: string[]
    runtimeId?: string
    effort?: string
    dshCredentials?: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string }
    deadlineMs?: number
  }, timeoutMs = 60_000): Promise<AgentInteractionRecoverResult> {
    return this.request('session/recover', params, { timeoutMs, schema: sessionRecoverResultSchema })
  }

  readCodexAccount(cwd: string) {
    // Protocol 0.7.8 may report quotaStatus=available plus optional timedOut/rateLimit.
    // Setup UI still maps anything other than exhausted to unknown.
    const schema = z.object({
      runtimeId: z.string().optional(),
      accountPresent: z.boolean().nullable(),
      authStatus: z.enum(['missing', 'unknown']),
      quotaStatus: z.enum(['exhausted', 'available', 'unknown']),
      checkedAt: z.string(),
      timedOut: z.boolean().optional(),
      rateLimit: z.unknown().nullable().optional()
    })
    return this.request<z.infer<typeof schema>>('account/read', { runtimeId: 'cli_codex', cwd }, { timeoutMs: 20_000, schema })
      .then((parsed) => ({
        accountPresent: parsed.accountPresent,
        authStatus: parsed.authStatus,
        quotaStatus: parsed.quotaStatus === 'exhausted' ? 'exhausted' as const : 'unknown' as const,
        checkedAt: parsed.checkedAt
      }))
  }

  runtimeModels(params: {
    runtimeId: string
    cwd: string
    dshCredentials?: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string }
  }, timeoutMs: number): Promise<AgentInteractionRuntimeModelsResult> {
    return this.request('runtime/models', params, { timeoutMs, schema: runtimeModelsResultSchema })
  }

  runtimeCapabilities(runtimeId?: string): Promise<unknown> {
    return this.request('runtime/capabilities', runtimeId ? { runtimeId } : {})
  }

  steerSession(params: {
    sessionId: string
    generation: string
    text: string
    turnId?: string | null
    attemptId?: string
    deadlineMs?: number
  }, timeoutMs = 15_000): Promise<unknown> {
    return this.request('session/steer', params, { timeoutMs })
  }

  readRuntimeQuota(params: { runtimeId: string; cwd?: string }, timeoutMs = 5_000): Promise<unknown> {
    return this.request('runtime/quota', params, { timeoutMs })
  }

  shutdown(timeoutMs = 5_000): Promise<{ ok: boolean }> {
    return this.request('shutdown', {}, { timeoutMs })
  }
}

export { agentInteractionEventSchema, DEFAULT_CONTROL_FRAME_BYTES, type AgentInteractionEvent }
