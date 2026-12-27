import { randomUUID } from 'node:crypto'
import type { AgentSessionHandle, AgentPromptOptions, AgentPromptResult, AgentSessionCapabilities, HostMcpAttachState } from '../agent-session/session-handle'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionRequest } from '../agent-session/driver-events'
import { stopResult, createStopTimeoutError, type AgentStopResult } from '../agent-session/stop-result'
import { createAbortError } from '../runtime/run-controller'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { attachEngineFailure, classifyEngineFailure, type EngineFailureKind, ENGINE_FAILURE_KINDS } from '../../shared/engine-failure'
import {
  type AgentInteractionEvent,
  type AgentInteractionJournalAck,
  type AgentInteractionStopReceipt,
  type AgentInteractionStopState
} from '../../shared/agent-interaction-contracts'
import { AgentInteractionClient, AgentInteractionRpcError } from './client'
import { AgentInteractionEventBridge } from './event-bridge'
import { AgentInteractionApprovalBridge } from './approval-bridge'

export interface AgentInteractionSessionDriverOptions {
  client: AgentInteractionClient
  hostSessionId: string
  generation: string
  workDir: string
  runtimeId?: string
  modelOverride?: string | null
  resumeSessionId?: string | null
  sessionPersistence?: 'ephemeral' | 'persistent'
  hostMcpServer?: AcpMcpHttpServer | null
  hostMcpSettleTimeoutMs?: number
  expectedTools?: string[]
  requireHostMcpReady?: boolean
  sandboxMode?: 'read-only' | 'workspace-write'
  onPermission?: (request: DshPermissionRequest) => Promise<DshPermissionDecision> | DshPermissionDecision
  onEvent?: (event: AgentDriverEvent) => void
}

interface ActivePrompt {
  attemptId: string
  nativeTurnId: string | null
  chunks: string[]
  settled: boolean
  onEvent?: (event: AgentDriverEvent) => void
  resolve: (result: AgentPromptResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

function redact(text: string): string {
  return text
    .replace(/(authorization\s*:\s*)bearer\s+[A-Za-z0-9._~+/=-]+/gi, '$1Bearer [redacted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .slice(0, 600)
}

function toHostMcpServers(server: AcpMcpHttpServer | null | undefined): Array<{ name: string; url: string; token?: string }> | undefined {
  if (!server) return undefined
  const authHeader = server.headers?.find((h) => h.name.toLowerCase() === 'authorization')
  const rawValue = authHeader?.value ?? ''
  const token = rawValue.replace(/^Bearer\s+/i, '').trim()
  return [{ name: server.name, url: server.url, ...(token ? { token } : {}) }]
}

function mapReceiptToStopResult(receipt: AgentInteractionStopReceipt, scope: 'session' | 'process'): AgentStopResult {
  if (receipt.state === 'tree_cleared') {
    return stopResult({ outcome: 'stopped', scope, confirmed: true, mechanism: 'process_tree', descendants: 'released', processExited: true, detail: 'tree_cleared verified by sidecar' })
  }
  if (receipt.state === 'process_exited') {
    return stopResult({ outcome: 'stopped', scope, confirmed: true, mechanism: 'process_tree', descendants: 'not_verified', processExited: true, detail: 'process_exited reported; descendants not verified' })
  }
  if (receipt.state === 'turn_ended') {
    return stopResult({ outcome: 'cancelled', scope: 'root_turn', confirmed: false, mechanism: 'turn_cancel', descendants: 'not_verified', processExited: false, detail: 'turn_ended only; process tree not verified' })
  }
  if (receipt.state === 'requested') {
    return stopResult({ outcome: 'unknown', scope: 'root_turn', confirmed: false, mechanism: 'turn_cancel', descendants: 'unknown', detail: 'stop only requested' })
  }
  return stopResult({ outcome: 'unknown', scope, confirmed: false, mechanism: 'none', descendants: 'unknown', detail: 'stop state unknown' })
}

function failureError(message: string, kind: EngineFailureKind | null, retryable = false, code?: string | null): Error {
  const safeMessage = redact(message)
  const base = new Error(safeMessage)
  if (kind) {
    return attachEngineFailure(base, {
      runtime: 'cli_codex',
      kind,
      code: code ?? null,
      retryable,
      message: safeMessage,
      source: 'agent_interaction_sidecar'
    })
  }
  return attachEngineFailure(base, classifyEngineFailure({ runtime: 'cli_codex', error: base, source: 'agent_interaction_sidecar' }))
}

/**
 * 一个共享 sidecar 客户端上的会话路由中枢：将 host/event/append 与 host/approval 按 sessionId 分发给对应驱动，
 * 并用 EventBridge / ApprovalBridge 执行 generation 隔离、去重、journalAck 与审批 fail-closed。
 */
export class AgentInteractionSessionHub {
  private readonly drivers = new Map<string, AgentInteractionSessionDriver>()
  readonly eventBridge: AgentInteractionEventBridge
  private nextHostSeq = 0

  constructor(
    private readonly client: AgentInteractionClient,
    hooks?: {
      onLiveEvent?: (event: AgentInteractionEvent) => void
      onDurableEvent?: (event: AgentInteractionEvent) => void
    }
  ) {
    this.eventBridge = new AgentInteractionEventBridge({
      persistDurableEvent: () => {
        // 技术游标确认（内存单调序号），不映射业务签收；生产落库由宿主技术 Journal 适配器注入
        this.nextHostSeq += 1
        return this.nextHostSeq
      },
      onLiveEvent: (event) => {
        this.drivers.get(event.sessionId)?.handleLiveEvent(event)
        hooks?.onLiveEvent?.(event)
      },
      onDurableEvent: (record) => {
        this.drivers.get(record.sessionId)?.handleDurableEvent(record.event)
        hooks?.onDurableEvent?.(record.event)
      }
    })
    client.setHandlers({
      onEventAppend: (params) => this.eventBridge.handleAppendParams(params),
      onApproval: async (params) => {
        const raw = params && typeof params === 'object' ? params as Record<string, unknown> : {}
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
        const driver = this.drivers.get(sessionId)
        if (!driver) {
          return {
            decision: 'reject',
            requestId: typeof raw.requestId === 'string' ? raw.requestId : 'unknown',
            generation: typeof raw.generation === 'string' ? raw.generation : 'unknown',
            paramsDigest: typeof raw.paramsDigest === 'string' && /^[0-9a-f]{64}$/.test(raw.paramsDigest) ? raw.paramsDigest : '0'.repeat(64)
          }
        }
        return driver.handleApprovalRequest(params)
      }
    })
  }

  register(driver: AgentInteractionSessionDriver): void {
    this.drivers.set(driver.protocolSessionId, driver)
    this.eventBridge.setSessionBinding({ sessionId: driver.protocolSessionId, generation: driver.generation })
  }

  unregister(driver: AgentInteractionSessionDriver): void {
    if (this.drivers.get(driver.protocolSessionId) === driver) {
      this.drivers.delete(driver.protocolSessionId)
      this.eventBridge.clearSessionBinding(driver.protocolSessionId)
    }
  }
}

export class AgentInteractionSessionDriver implements AgentSessionHandle {
  readonly protocolSessionId: string
  readonly generation: string
  readonly capabilities: AgentSessionCapabilities = { streams: true, structuredOutput: false }
  readonly supportsTurnCancel = true
  resumedNativeSession = false

  private startedFlag = false
  private closedFlag = false
  private nativeSessionIdValue = ''
  private modelUsedValue: string | null = null
  private hostMcpStatusValue: HostMcpAttachState | null = null
  private lastStopDiagnosticValue: AgentStopResult | null = null
  lastStopReceiptState: AgentInteractionStopState | null = null
  private activePrompt: ActivePrompt | null = null
  private engineExited = false
  private closePromise: Promise<AgentStopResult> | null = null
  private readonly exitWaiters: Array<() => void> = []
  private readonly approvalBridge: AgentInteractionApprovalBridge
  private readonly hub: AgentInteractionSessionHub

  constructor(private readonly opts: AgentInteractionSessionDriverOptions, hub?: AgentInteractionSessionHub) {
    this.protocolSessionId = opts.hostSessionId
    this.generation = opts.generation
    this.hub = hub ?? new AgentInteractionSessionHub(opts.client)
    this.hostMcpStatusValue = opts.hostMcpServer ? 'pending' : null
    this.approvalBridge = new AgentInteractionApprovalBridge({
      decide: async (req) => {
        if (!this.opts.onPermission) return 'reject'
        const permissionRequest: DshPermissionRequest = {
          requestId: req.requestId,
          sessionId: req.sessionId,
          title: req.reasonSummary ? redact(req.reasonSummary) : req.toolName,
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject' }
          ]
        }
        const decision = await this.opts.onPermission(permissionRequest)
        if (decision?.decision === 'allow') {
          return decision.optionId === 'allow_once' || decision.optionId ? 'allow_once' : 'reject'
        }
        return 'reject'
      }
    })
  }

  get sessionId(): string {
    return this.nativeSessionIdValue
  }

  get modelUsed(): string | null {
    return this.modelUsedValue
  }

  get isClosed(): boolean {
    return this.closedFlag || this.closePromise !== null
  }

  get hostMcpStatus(): HostMcpAttachState | null {
    return this.hostMcpStatusValue
  }

  get client(): AgentInteractionClient {
    return this.opts.client
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    if (this.closedFlag) throw new Error('agent-interaction session driver closed')
    if (this.startedFlag) return { sessionId: this.nativeSessionIdValue, modelUsed: this.modelUsedValue }

    const mcpServers = toHostMcpServers(this.opts.hostMcpServer)
    this.approvalBridge.setSessionContext({
      sessionId: this.protocolSessionId,
      generation: this.generation,
      sandboxMode: this.opts.sandboxMode ?? 'read-only'
    })
    this.hub.register(this)

    try {
      if (this.opts.resumeSessionId) {
        const recover = await this.opts.client.recoverSession({
          sessionId: this.protocolSessionId,
          generation: this.generation,
          attemptId: `open_${randomUUID().slice(0, 8)}`,
          nativeSessionId: this.opts.resumeSessionId,
          resumeToken: this.opts.resumeSessionId,
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          cwd: this.opts.workDir,
          model: this.opts.modelOverride ?? null,
          allowRecreate: true,
          ...(this.opts.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: this.opts.hostMcpSettleTimeoutMs } : {}),
          ...(this.opts.expectedTools ? { expectedTools: this.opts.expectedTools } : {})
        })
        if (recover.outcome === 'unrecoverable' || !recover.nativeSessionId) {
          throw new Error(`session recover unrecoverable for ${this.protocolSessionId}`)
        }
        this.nativeSessionIdValue = recover.nativeSessionId
        this.resumedNativeSession = recover.outcome === 'resumed' && recover.resumeProof.method !== 'none'
        // recover 响应不含 hostMcp 详情；用同 generation 幂等 open 读取真实挂载状态
        const openInfo = await this.opts.client.openSession({
          sessionId: this.protocolSessionId,
          runtimeId: this.opts.runtimeId ?? 'cli_codex',
          generation: this.generation,
          cwd: this.opts.workDir,
          sandbox: { mode: this.opts.sandboxMode ?? 'read-only', approvalPolicy: 'never' },
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          model: this.opts.modelOverride ?? null,
          ephemeral: this.opts.sessionPersistence !== 'persistent'
        })
        this.modelUsedValue = this.opts.modelOverride ?? null
        this.hostMcpStatusValue = toHostMcpAttachState(openInfo.hostMcp.status)
      } else {
        const open = await this.opts.client.openSession({
          sessionId: this.protocolSessionId,
          runtimeId: this.opts.runtimeId ?? 'cli_codex',
          generation: this.generation,
          cwd: this.opts.workDir,
          sandbox: { mode: this.opts.sandboxMode ?? 'read-only', approvalPolicy: 'never' },
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          model: this.opts.modelOverride ?? null,
          ephemeral: this.opts.sessionPersistence !== 'persistent',
          ...(this.opts.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: this.opts.hostMcpSettleTimeoutMs } : {}),
          ...(this.opts.expectedTools ? { expectedTools: this.opts.expectedTools } : {})
        })
        this.nativeSessionIdValue = open.nativeSessionId ?? ''
        if (!this.nativeSessionIdValue) throw new Error('agent-interaction session/open returned no nativeSessionId')
        this.resumedNativeSession = false
        this.modelUsedValue = this.opts.modelOverride ?? null
        this.hostMcpStatusValue = toHostMcpAttachState(open.hostMcp.status)
      }
      this.startedFlag = true
      return { sessionId: this.nativeSessionIdValue, modelUsed: this.modelUsedValue }
    } catch (err) {
      this.approvalBridge.clearSessionContext(this.protocolSessionId)
      this.hub.unregister(this)
      throw err
    }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    if (options.signal?.aborted) {
      throw failureError('prompt cancelled before dispatch', 'cancelled')
    }
    if (!this.startedFlag) throw new Error('agent-interaction session has not started')
    if (this.isClosed) throw new Error('agent-interaction session closed')
    if (this.activePrompt) throw new Error('agent-interaction session is busy with another prompt')

    const attemptId = options.attemptId ?? `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const timeoutMs = options.timeoutMs ?? 120_000
    const self = this

    const done = new Promise<AgentPromptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = self.activePrompt
        if (!active || active.settled) return
        active.settled = true
        self.lastStopDiagnosticValue = stopResult({
          outcome: 'timeout',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: `timeout after ${timeoutMs}ms; interrupt requested, root turn not confirmed`
        })
        self.cancelActiveTurn()
        cleanup()
        self.activePrompt = null
        reject(failureError(`prompt timed out after ${timeoutMs}ms`, 'timeout', true))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      const onAbort = (): void => {
        const active = self.activePrompt
        if (!active || active.settled) return
        active.settled = true
        self.lastStopDiagnosticValue = stopResult({
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: 'cancel requested; turn_ended or process confirmation pending'
        })
        self.cancelActiveTurn()
        cleanup()
        self.activePrompt = null
        reject(failureError('prompt cancelled by signal', 'cancelled'))
      }

      const cleanup = (): void => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }

      self.activePrompt = {
        attemptId,
        nativeTurnId: null,
        chunks: [],
        settled: false,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        resolve: (result) => {
          cleanup()
          resolve(result)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        timer,
        ...(options.signal ? { signal: options.signal, onAbort } : {})
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })

    // 防止 sendSession RPC 响应前先到的 turn.error/turn.completed 导致内部 promise 提前 reject 形成 unhandledRejection
    void done.catch(() => undefined)

    const emit = (ev: AgentDriverEvent): void => {
      this.opts.onEvent?.(ev)
      this.activePrompt?.onEvent?.(ev)
    }
    emit({ type: 'status', stage: 'submitted', attemptId })

    try {
      const receipt = await this.opts.client.sendSession({
        sessionId: this.protocolSessionId,
        generation: this.generation,
        attemptId,
        idempotencyKey: attemptId,
        text,
        requireHostMcpReady: this.opts.requireHostMcpReady ?? false
      })
      const active = this.currentPrompt()
      if (active && !active.settled) {
        active.nativeTurnId = receipt.nativeTurnId
        if (!receipt.accepted || receipt.cancelledBeforeDispatch) {
          active.settled = true
          this.activePrompt = null
          active.reject(failureError('prompt cancelled before dispatch by sidecar', 'cancelled'))
        }
      }
    } catch (err) {
      const active = this.currentPrompt()
      if (active && !active.settled) {
        active.settled = true
        this.activePrompt = null
        active.reject(toPromptRpcError(err))
      }
    }

    return done
  }

  private currentPrompt(): ActivePrompt | null {
    return this.activePrompt
  }

  private cancelActiveTurn(): void {
    const active = this.activePrompt
    void this.opts.client.cancelSession({
      sessionId: this.protocolSessionId,
      generation: this.generation,
      turnId: active?.nativeTurnId ?? null
    }).then((receipt) => {
      this.lastStopReceiptState = receipt.state
      if (receipt.state === 'turn_ended' && this.lastStopDiagnosticValue) {
        this.lastStopDiagnosticValue = { ...this.lastStopDiagnosticValue, confirmed: true }
      }
    }).catch(() => undefined)
  }

  handleLiveEvent(event: AgentInteractionEvent): void {
    if (event.kind === 'mcp.status') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const st = payload.status
      if (st === 'ready' || st === 'pending' || st === 'failed') this.hostMcpStatusValue = st
      return
    }
    const active = this.activePrompt
    if (!active || active.settled) return
    if (event.attemptId !== active.attemptId) return
    if (active.nativeTurnId && event.turnId && event.turnId !== active.nativeTurnId) return

    if (event.kind === 'message.delta') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const delta = typeof payload.text === 'string' ? payload.text : ''
      if (!delta) return
      active.chunks.push(delta)
      const ev: AgentDriverEvent = { type: 'text', text: delta, attemptId: active.attemptId, ...(event.turnId ? { turnId: event.turnId } : {}) }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
    } else if (event.kind === 'thought.delta') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const delta = typeof payload.text === 'string' ? payload.text : ''
      if (!delta) return
      const ev: AgentDriverEvent = { type: 'thought', text: delta, attemptId: active.attemptId, ...(event.turnId ? { turnId: event.turnId } : {}) }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
    }
  }

  handleDurableEvent(event: AgentInteractionEvent): void {
    if (event.kind === 'engine.exited') {
      this.engineExited = true
      this.notifyExitWaiters()
      const active = this.currentPrompt()
      if (active && !active.settled) {
        active.settled = true
        this.activePrompt = null
        const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
        const kind = asFailureKind(payload.failureKind) ?? 'result_unknown'
        active.reject(failureError('codex engine exited with unconfirmed turn outcome', kind, false))
      }
      return
    }

    if (event.kind === 'turn.error') {
      const active = this.activePrompt
      if (!active || active.settled) return
      if (event.attemptId && event.attemptId !== active.attemptId) return
      const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
      const failure = (payload.failure && typeof payload.failure === 'object' ? payload.failure : {}) as Record<string, unknown>
      const kind = asFailureKind(failure.failureKind) ?? 'agent_execution_failed'
      active.settled = true
      this.activePrompt = null
      active.reject(failureError(String(failure.message ?? 'turn failed'), kind, Boolean(failure.retryable)))
      return
    }

    if (event.kind !== 'turn.completed') return
    const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
    const status = typeof payload.status === 'string' ? payload.status : ''
    const failureKind = asFailureKind(payload.failureKind)
    const turnId = event.turnId ?? null

    const active = this.activePrompt
    if (!active || active.settled) return
    if (event.attemptId && event.attemptId !== active.attemptId) return
    if (turnId && active.nativeTurnId && turnId !== active.nativeTurnId) return

    if (this.lastStopDiagnosticValue && this.lastStopDiagnosticValue.outcome === 'cancelled') {
      this.lastStopDiagnosticValue = { ...this.lastStopDiagnosticValue, confirmed: status === 'interrupted' || status === 'completed' }
    }

    active.settled = true
    this.activePrompt = null
    const text = typeof payload.text === 'string' && payload.text.length > 0 ? payload.text : active.chunks.join('')

    if (status === 'interrupted' || status === 'cancelled' || failureKind === 'cancelled') {
      const ev: AgentDriverEvent = { type: 'turn-end', stopReason: 'cancelled', attemptId: active.attemptId }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
      active.resolve({ stopReason: 'cancelled', text })
      return
    }

    if (status === 'completed' && !failureKind) {
      const ev: AgentDriverEvent = { type: 'turn-end', stopReason: 'end_turn', attemptId: active.attemptId }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
      active.resolve({ stopReason: 'end_turn', text })
      return
    }

    const failureObj = (payload.failure && typeof payload.failure === 'object' ? payload.failure : {}) as Record<string, unknown>
    const detailMsg = typeof failureObj.message === 'string' ? failureObj.message : `turn completed with status ${status} (${failureKind ?? 'error'})`
    active.reject(failureError(detailMsg, failureKind ?? 'agent_execution_failed', Boolean(failureObj.retryable), typeof failureObj.code === 'string' ? failureObj.code : null))
  }

  async handleApprovalRequest(params: unknown) {
    return this.approvalBridge.handleApproval(params)
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.lastStopDiagnosticValue
  }

  close(): void {
    void this.closeSession().catch(() => undefined)
  }

  closeSession(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    if (this.closePromise) return this.closePromise
    this.closePromise = this.doCloseSession(options?.timeoutMs ?? 15_000)
    return this.closePromise
  }

  private async doCloseSession(timeoutMs: number): Promise<AgentStopResult> {
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    try {
      const receipt = await this.opts.client.closeSession({ sessionId: this.protocolSessionId, generation: this.generation }, timeoutMs)
      this.lastStopReceiptState = receipt.state
      const result = mapReceiptToStopResult(receipt, 'session')
      if (receipt.state === 'tree_cleared' || receipt.state === 'process_exited') this.engineExited = true
      this.notifyExitWaiters()
      return result
    } catch (err) {
      if (err instanceof AgentInteractionRpcError && err.protocolError === 'session_not_found') {
        this.notifyExitWaiters()
        return stopResult({ outcome: 'unknown', scope: 'session', confirmed: false, mechanism: 'session_close', descendants: 'unknown', detail: 'session already absent on sidecar; exit not proven by receipt' })
      }
      return stopResult({ outcome: 'unknown', scope: 'session', confirmed: false, mechanism: 'session_close', descendants: 'unknown', detail: redact(err instanceof Error ? err.message : String(err)) })
    } finally {
      this.hub.unregister(this)
    }
  }

  async stopOwnedProcess(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    try {
      const receipt = await this.opts.client.processStop({ sessionId: this.protocolSessionId }, options?.timeoutMs ?? 15_000)
      const result = mapReceiptToStopResult(receipt, 'process')
      if (receipt.state === 'tree_cleared' || receipt.state === 'process_exited') this.engineExited = true
      this.notifyExitWaiters()
      return result
    } catch (err) {
      return stopResult({ outcome: 'unknown', scope: 'process', confirmed: false, mechanism: 'process_tree', descendants: 'unknown', detail: redact(err instanceof Error ? err.message : String(err)) })
    } finally {
      this.hub.unregister(this)
    }
  }

  async waitForExit(timeoutMs = 5_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  async waitForExitConfirmed(timeoutMs = 5_000): Promise<boolean> {
    if (this.engineExited) return true
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.exitWaiters.indexOf(wake)
        if (idx >= 0) this.exitWaiters.splice(idx, 1)
        resolve(this.engineExited)
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      const wake = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      this.exitWaiters.push(wake)
    })
  }

  private notifyExitWaiters(): void {
    const list = this.exitWaiters.splice(0)
    for (const wake of list) wake()
  }
}

function toHostMcpAttachState(status: 'not_configured' | 'ready' | 'pending' | 'failed'): HostMcpAttachState | null {
  if (status === 'not_configured') return null
  return status
}

function asFailureKind(value: unknown): EngineFailureKind | null {
  return typeof value === 'string' && (ENGINE_FAILURE_KINDS as readonly string[]).includes(value) ? value as EngineFailureKind : null
}

function toPromptRpcError(err: unknown): Error {
  if (err instanceof AgentInteractionRpcError) {
    const kind = err.failureKind ?? (err.protocolError === 'backpressure' ? 'engine_unavailable' : null)
    return failureError(err.message, kind, err.retryable ?? false, String(err.rpcCode))
  }
  const msg = redact(err instanceof Error ? err.message : String(err))
  if (err && typeof err === 'object' && (err as { outcomeUnknown?: boolean }).outcomeUnknown) {
    return failureError(msg, 'result_unknown')
  }
  return failureError(msg, null)
}
