import { redactRuntimeLog } from '../runtime/engine-failure-observer'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveCliCommand, toSpawnableCommand } from '../runtime/cli-detector'
import { createSessionProcessSupervisor, supervisorVerdictToAgentStopResult, type SessionProcessSupervisor } from '../runtime/process-supervisor'
import {
  captureProcessTree,
  captureProcessTreeAsync,
  createAbortError,
  killProcessTree,
  waitForProcessTreeExit,
  type ProcessTreeSnapshot
} from '../runtime/run-controller'
import {
  buildZcodeProviderSpawnEnv,
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  resolveZcodeModelSelection,
  type ZcodeProviderSpawnEnv,
  type ZcodeModelSelection
} from '../runtime/zcode-provider-runtime'
import type { DshSessionEvent } from '../runtime/dsh-acp-client'
import {
  createAgentDriverCapabilitySnapshot,
  resolveAgentCapability,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionCapabilities,
  SessionPersistenceMode
} from './session-handle'
import type { DshPermissionDecision, DshPermissionRequest } from './driver-events'
import {
  createStopTimeoutError,
  isTimeoutStopError,
  type AgentStopResult
} from './stop-result'

const DEFAULT_START_TIMEOUT_MS = 30_000
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const DEFAULT_TRANSCRIPT_TIMEOUT_MS = 10_000
const DEFAULT_TURN_STOP_TIMEOUT_MS = 3_000

export const ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION = 'zcode-app-server-session/v3'

type JsonRecord = Record<string, unknown>

export interface ZCodeAppServerSessionOptions {
  runtimeId: 'cli_zcode'
  workDir: string
  /** 已落库的原生会话 id（zcode sess_...）；持久会话启动时可续接 */
  resumeSessionId?: string | null
  /** 通用宿主持久化策略（由 AgentSessionService.resolveSessionPersistence 统一裁决）；默认 ephemeral */
  sessionPersistence?: SessionPersistenceMode
  logPath: string
  onEvent?: (event: DshSessionEvent) => void
  /**
   * 宿主可配置的模型选择（ZCode Personal Provider Config 的 defaultModelSelection）。
   * 不传时用 DEFAULT_CLI_ZCODE_MODEL_SELECTION（桌面版当前在用的账号模型）。
   * 用于选择会话的 Provider 和模型。
   */
  modelSelection?: ZcodeModelSelection
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
  /** 测试注入：跳过真实的 Provider 环境解析/写文件（null = 显式不注入环境；undefined = 真实解析） */
  providerEnvOverride?: ZcodeProviderSpawnEnv | null
  modelOverride?: string | null
  effort?: string | null
  onPermission?: (
    request: DshPermissionRequest
  ) => Promise<DshPermissionDecision> | DshPermissionDecision
}

/**
 * 唯一能力事实来源：旧布尔值 capabilities 与 capabilityPassport 都从这里派生。
 * cancel.turn 声明 unverified（驱动不自报 verified，由宿主验证记录晋升），
 * 机械取消标记 supportsTurnCancel=true；sessionSupportsTurnCancel 对 unverified
 * 与机械 true 返回 true（仅 unsupported 或机械 false 拒绝）。
 */
const ZCODE_CAPABILITY_FACTS = {
  streams: true,
  structuredOutput: false,
  turnCancel: true
} as const

export function zcodeAppServerSessionCapabilitySnapshot(): AgentCapabilitySnapshot {
  return createAgentDriverCapabilitySnapshot({
    runtimeId: 'cli_zcode',
    adapterVersion: ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
    claims: [
      {
        key: 'structured_output',
        state: ZCODE_CAPABILITY_FACTS.structuredOutput ? 'unverified' : 'unsupported'
      },
      { key: 'native_session', state: 'unverified' },
      { key: 'session.resume', state: 'unverified' },
      {
        key: 'events.stream',
        state: ZCODE_CAPABILITY_FACTS.streams ? 'unverified' : 'unsupported'
      },
      {
        key: 'cancel.turn',
        state: ZCODE_CAPABILITY_FACTS.turnCancel ? 'unverified' : 'unsupported',
        scope: 'root_turn'
      },
      { key: 'cancel.descendants', state: 'unsupported' },
      { key: 'usage.turn', state: 'unsupported' },
      { key: 'usage.tree', state: 'unsupported' },
      { key: 'usage.cost', state: 'unsupported' },
      { key: 'mcp.stdio', state: 'unsupported' },
      { key: 'mcp.http', state: 'unsupported' },
      { key: 'tools.workspace', state: 'unverified' },
      { key: 'attachments.image', state: 'unsupported' }
    ]
  })
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function safeAppendLog(logPath: string, chunk: string): void {
  try {
    appendFileSync(logPath, redactRuntimeLog(chunk), 'utf-8')
  } catch {
    // 日志失败不能影响会话
  }
}

function protocolError(value: unknown): Error {
  const message = asRecord(value)
  const data = asRecord(message?.data)
  const detail = [message?.message, data?.message]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('：')
  return new Error(detail || 'ZCode app-server 请求失败')
}

function sessionIdFromResult(result: unknown): string | null {
  const record = asRecord(result)
  const session = asRecord(record?.session)
  const direct = record?.sessionId ?? record?.id
  const nested = session?.sessionId ?? session?.id
  return typeof direct === 'string' && direct
    ? direct
    : typeof nested === 'string' && nested
      ? nested
      : null
}

function textFromBlocks(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textFromBlocks).filter(Boolean).join('')
  const record = asRecord(value)
  if (!record) return ''
  if (record.type === 'text' && typeof record.text === 'string') return record.text
  const parts: unknown[] = []
  for (const key of ['content', 'parts', 'messages', 'items', 'text', 'delta']) {
    if (key in record) parts.push(record[key])
  }
  return parts.map(textFromBlocks).filter(Boolean).join('')
}

function transcriptMessages(result: unknown): unknown[] | null {
  const record = asRecord(result)
  const messages = record?.messages ?? record?.items ?? result
  return Array.isArray(messages) ? messages : null
}

function latestAssistantText(messages: unknown[], turnId: string | null): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = asRecord(messages[i])
    if (!message) continue
    const info = asRecord(message.info)
    const id = message.turnId ?? info?.turnId
    if (id && id !== turnId) continue
    const role = typeof message.role === 'string'
      ? message.role
      : typeof info?.role === 'string'
        ? info.role
        : ''
    if (role !== 'assistant' && role !== 'agent') continue
    const text = textFromBlocks(message.content ?? message.parts ?? message)
    if (text.trim()) return text.trim()
  }
  return ''
}

function modelSelectionLabel(selection: ZcodeModelSelection): string {
  return `${selection.providerId}/${selection.modelId}`
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface ActiveTurn {
  sent: boolean
  id: string | null
  chunks: string[]
  errorMessage: string | null
  settled: boolean
  stopCause: 'cancel' | 'timeout' | null
  stopPromise: Promise<void> | null
  timeoutMs: number
  resolve: (stopReason: string) => void
  reject: (error: Error) => void
  promise: Promise<string>
  timer: NodeJS.Timeout | null
  options: AgentPromptOptions
}

/**
 * ZCode Protocol（`zcode app-server`）会话驱动。
 *
 * 显式建立原生会话、用 `session/send(content)` 发送并等 turn 事件结算。
 * `session/requestRuntimePreferences` 与 `interaction/requestOfficialMcpAuthHeaders`
 * 是协议要求的宿主回包；后者宿主不持有用户的官方 MCP OAuth 凭据，固定回
 * `{ ok: false, reason: 'official_auth_unavailable' }` 让服务端走无凭据回退而非悬挂。
 * 停止根回合用实测的 `session/stop { sessionId }`（zcode 0.18.4 同步 abort activeAbortController）。
 * 注意：协议 `session/close` 后该会话无法再 `session/resume`（实测报 project.session-lineage-invalid），
 * 因此 persistent 会话的本地传输回收 close() 不发 session/close；ephemeral 会话关闭时会发出
 * 原生 session/close 请求，未收到确认时不伪报删除完成。显式 closeSession() 会等待原生确认。
 */
export class ZCodeAppServerSession {
  readonly modelSelection: ZcodeModelSelection
  readonly capabilities: AgentSessionCapabilities
  readonly capabilityPassport: AgentCapabilitySnapshot
  readonly supportsTurnCancel = ZCODE_CAPABILITY_FACTS.turnCancel

  private currentSessionId: string | null
  private closed = false
  resumedNativeSession = false
  private started = false
  private child: ChildProcessWithoutNullStreams | null = null
  private supervisor: SessionProcessSupervisor | null = null
  private reader: Interface | null = null
  private nextRequestId = 1
  private readonly pending = new Map<string, PendingRequest>()
  private freshTranscript = false
  private readonly finishedTurns = new Set<string>()
  private activeTurn: ActiveTurn | null = null
  private exitPromise: Promise<void> | null = null
  private lastStopDiagnostic: AgentStopResult | null = null
  private stopTreeSnapshot: ProcessTreeSnapshot | null = null
  private nativeCloseConfirmed = false

  constructor(private readonly opts: ZCodeAppServerSessionOptions) {
    mkdirSync(dirname(opts.logPath), { recursive: true })
    this.currentSessionId = opts.resumeSessionId ?? null
    this.modelSelection = opts.modelSelection
      ? opts.modelSelection
      : resolveZcodeModelSelection(
          DEFAULT_CLI_ZCODE_MODEL_SELECTION,
          opts.modelOverride,
          opts.effort
        )
    this.capabilityPassport = zcodeAppServerSessionCapabilitySnapshot()
    this.capabilities = {
      streams: resolveAgentCapability(this.capabilityPassport, 'events.stream').state !== 'unsupported',
      structuredOutput:
        resolveAgentCapability(this.capabilityPassport, 'structured_output').state !== 'unsupported'
    }
  }

  get sessionId(): string {
    return this.currentSessionId ?? ''
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    if (this.closed) throw new Error('ZCode app-server session already closed')
    if (this.started) return { sessionId: this.sessionId, modelUsed: this.modelSelection.modelId }

    const resolved =
      this.opts.commandOverride ??
      (await toSpawnableCommand(resolveCliCommand(this.opts.runtimeId)))
    if (!resolved) {
      throw new Error(`CLI runtime "${this.opts.runtimeId}" 未安装或无法解析，无法启动 app-server`)
    }
    const providerEnv = this.opts.providerEnvOverride !== undefined
      ? this.opts.providerEnvOverride
      : buildZcodeProviderSpawnEnv(dirname(this.opts.logPath), this.modelSelection)

    const child = spawn(resolved.executable, [...resolved.prefixArgs, 'app-server'], {
      cwd: this.opts.workDir,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(resolved.env ?? {}), ...(providerEnv?.env ?? {}) }
    })
    this.child = child
    this.supervisor = createSessionProcessSupervisor(child, { label: 'zcode-app-server', gracefulMs: 1500 })
    this.exitPromise = new Promise((resolve) => child.once('close', () => resolve()))
    child.on('error', (error) => this.fail(error))
    child.on('close', () => {
      this.closed = true
      this.fail(new Error('ZCode app-server 已退出'))
    })
    child.stdin.on('error', () => {
      // 进程退出期间的管道 EPIPE 由 close 事件统一收尾
    })
    child.stderr.resume() // drain untrusted diagnostics without persisting raw chunks
    this.reader = createInterface({ input: child.stdout })
    this.reader.on('line', (line) => this.handleLine(line))
    safeAppendLog(
      this.opts.logPath,
      `[${new Date().toISOString()}] [start] runtime=${this.opts.runtimeId} transport=app-server exec=${resolved.executable} model=${modelSelectionLabel(this.modelSelection)}\n`
    )

    try {
      const workspace = {
        workspacePath: this.opts.workDir,
        workspaceKey: this.opts.workDir
      }
      const persistence = this.opts.sessionPersistence ?? 'ephemeral'
      const storedResumeId = this.currentSessionId?.trim() ?? ''
      const requestedResumeId = persistence === 'persistent' ? storedResumeId : ''
      if (storedResumeId && !requestedResumeId) {
        safeAppendLog(this.opts.logPath, `[${new Date().toISOString()}] [session] ephemeral mode ignores stored native resume id\n`)
      }
      let result: unknown
      let usedCreate = true
      if (requestedResumeId) {
        try {
          result = await this.request('session/resume', {
            sessionId: requestedResumeId,
            workspace
          }, DEFAULT_START_TIMEOUT_MS)
          if (!sessionIdFromResult(result)) {
            throw new Error('ZCode app-server session/resume 未返回有效 sessionId')
          }
          usedCreate = false
        } catch (resumeError) {
          const detail = resumeError instanceof Error ? resumeError.message : String(resumeError)
          safeAppendLog(
            this.opts.logPath,
            `[${new Date().toISOString()}] [resume] failed for previous native session: ${detail}; falling back to session/create\n`
          )
          this.currentSessionId = null
          result = await this.request(
            'session/create',
            this.createSessionParams(workspace),
            DEFAULT_START_TIMEOUT_MS
          )
          usedCreate = true
        }
      } else {
        result = await this.request(
          'session/create',
          this.createSessionParams(workspace),
          DEFAULT_START_TIMEOUT_MS
        )
      }
      this.resumedNativeSession = !usedCreate
      this.freshTranscript = usedCreate
      const sessionId = sessionIdFromResult(result)
      if (!sessionId) throw new Error('ZCode app-server 未返回有效 sessionId')
      const available = asRecord(asRecord(result)?.settings)?.model
      const availableModels = asRecord(available)?.available
      if (Array.isArray(availableModels) && availableModels.length === 0) {
        throw new Error(
          'ZCode 当前没有可用模型。请先在终端运行 zcode login bigmodel 完成独立 CLI 登录，或改用其他已配置引擎。'
        )
      }
      // zcode 0.18.4 的 session/create 内部用 setModel(字符串) 会丢 options.reasoningLevel，
      // 而 session/setModel RPC 接收完整 model 对象；create 后显式补齐一次确保档位生效。
      if (usedCreate) {
        await this.request('session/setModel', {
          sessionId,
          model: this.modelSelectionPayload()
        }, DEFAULT_START_TIMEOUT_MS)
      }
      if (this.modelSelection.reasoningLevel) {
        await this.request('session/setThoughtLevel', {
          sessionId,
          thoughtLevel: this.modelSelection.reasoningLevel
        }, DEFAULT_START_TIMEOUT_MS)
      }
      this.currentSessionId = sessionId
      this.started = true
      safeAppendLog(this.opts.logPath, `[${new Date().toISOString()}] [ready] session=${sessionId}\n`)
      return { sessionId, modelUsed: this.modelSelection.modelId }
    } catch (error) {
      this.close()
      throw error
    }
  }

  private modelSelectionPayload(): JsonRecord {
    return {
      providerId: this.modelSelection.providerId,
      modelId: this.modelSelection.modelId,
      ...(this.modelSelection.reasoningLevel
        ? { options: { reasoningLevel: this.modelSelection.reasoningLevel } }
        : {})
    }
  }

  private createSessionParams(workspace: { workspacePath: string; workspaceKey: string }): JsonRecord {
    return {
      workspace,
      model: this.modelSelectionPayload()
    }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    if (options.signal?.aborted) throw createAbortError('ZCode prompt cancelled before send')
    if (this.closed) throw new Error('ZCode app-server session already closed')
    if (!this.started || !this.currentSessionId) {
      throw new Error('ZCode app-server session has not started')
    }
    const trimmed = text.trim()
    if (!trimmed) throw new Error('消息内容不能为空')
    if (this.activeTurn) throw new Error('ZCode app-server session is busy with another prompt')

    let resolveTurn!: (stopReason: string) => void
    let rejectTurn!: (error: Error) => void
    const promise = new Promise<string>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    // 若 signal 在 session/send 应答前 abort，turn.promise 可能先于下方 await 拒绝
    void promise.catch(() => undefined)
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    const turn: ActiveTurn = {
      sent: false,
      id: null,
      chunks: [],
      errorMessage: null,
      settled: false,
      stopCause: null,
      stopPromise: null,
      timeoutMs,
      resolve: resolveTurn,
      reject: rejectTurn,
      promise,
      timer: null,
      options
    }
    this.activeTurn = turn
    this.lastStopDiagnostic = null

    const onAbort = (): void => {
      if (!turn.sent) {
        this.settleTurnError(turn, createAbortError('ZCode prompt cancelled before send'))
        return
      }
      void this.stopActiveTurn(turn, 'cancel')
    }
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    turn.timer = setTimeout(() => {
      if (!turn.sent) {
        this.settleTurnError(turn, createStopTimeoutError('ZCode timed out before send'))
        return
      }
      void this.stopActiveTurn(turn, 'timeout')
    }, timeoutMs)
    turn.timer.unref()

    try {
      // History can lag a completed turn. Only use an appended suffix as a fallback.
      const before = this.freshTranscript ? [] : await this.request('session/messages', { sessionId: this.currentSessionId },
        Math.min(timeoutMs, DEFAULT_TRANSCRIPT_TIMEOUT_MS)).then(transcriptMessages, () => null)
      if (options.signal?.aborted) onAbort()
      if (!turn.settled && !turn.stopPromise) {
        this.freshTranscript = false
        turn.sent = true
        await this.request('session/send', {
          sessionId: this.currentSessionId,
          content: trimmed
        }, Math.min(timeoutMs, 15_000)).catch((error) => {
          this.settleTurnError(turn, error instanceof Error ? error : new Error(String(error)))
        })
      }

      const stopReason = await turn.promise
      if (stopReason === 'cancelled') {
        const confirmed = this.getStopDiagnostic()?.confirmed ?? false
        this.lastStopDiagnostic = {
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: confirmed
            ? 'ZCode turn settled cancelled after session/stop'
            : 'ZCode turn settled cancelled; stop confirmation not observed'
        }
        throw createAbortError('ZCode app-server prompt cancelled')
      }

      let responseText = turn.chunks.join('').trim()
      if (!responseText && before) {
        const transcript = await this.request('session/messages', {
          sessionId: this.currentSessionId
        }, DEFAULT_TRANSCRIPT_TIMEOUT_MS)
        const after = transcriptMessages(transcript)
        if (after && after.length > before.length &&
            before.every((msg, i) => JSON.stringify(msg) === JSON.stringify(after[i]))) {
          responseText = latestAssistantText(after.slice(before.length), turn.id)
        }
      }
      if (!responseText) throw new Error('ZCode 未取得可归属本轮的回复')
      if (options.signal?.aborted) throw createAbortError('ZCode prompt cancelled')
      const eventOptions = options.onEvent ?? this.opts.onEvent
      eventOptions?.({ type: 'turn-end', stopReason, ...(options.attemptId ? { attemptId: options.attemptId } : {}) })
      safeAppendLog(
        this.opts.logPath,
        `[${new Date().toISOString()}] [turn-end] stop=${stopReason} chars=${responseText.length}\n`
      )
      return { stopReason, text: responseText }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (turn.timer) clearTimeout(turn.timer)
      if (turn.id) {
        this.finishedTurns.add(turn.id)
        if (this.finishedTurns.size > 128) this.finishedTurns.delete(this.finishedTurns.values().next().value!)
      }
      if (this.activeTurn === turn) this.activeTurn = null
    }
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.lastStopDiagnostic
  }

  /**
   * 发送真实 `session/stop`（协议在返回 {} 前同步 abort activeAbortController）。
   * 用户取消：收到 RPC 确认后才记 confirmed=true 并以 AbortError 结算；
   * RPC 失败/超时未确认：记 unknown/failed（confirmed=false），不冒充已取消。
   * 回合超时：同样发 `session/stop`，但始终保持 TimeoutError + outcome='timeout'，绝不报成 cancelled。
   */
  private stopActiveTurn(turn: ActiveTurn, cause: 'cancel' | 'timeout'): Promise<void> {
    if (turn.stopPromise) return turn.stopPromise
    turn.stopCause = cause
    turn.stopPromise = (async () => {
      const sessionId = this.currentSessionId
      if (cause === 'timeout') {
        this.lastStopDiagnostic = {
          outcome: 'timeout',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: `session/stop sent after prompt timeout ${turn.timeoutMs}ms; timeout is not reported as cancelled`
        }
      } else {
        this.lastStopDiagnostic = {
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: 'session/stop requested; waiting for acknowledgement'
        }
      }

      const finishWithStopError = (detail: string, stopConfirmed: boolean, stopOutcome: 'cancelled' | 'unknown' | 'failed'): void => {
        if (cause === 'timeout') {
          this.lastStopDiagnostic = {
            outcome: 'timeout',
            scope: 'root_turn',
            confirmed: false,
            mechanism: 'turn_cancel',
            descendants: 'not_verified',
            detail
          }
          this.settleTurnError(turn, createStopTimeoutError(`ZCode app-server prompt timed out after ${turn.timeoutMs}ms`))
          return
        }
        this.lastStopDiagnostic = {
          outcome: stopOutcome,
          scope: 'root_turn',
          confirmed: stopConfirmed,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail
        }
        this.settleTurnError(turn, createAbortError('ZCode app-server prompt cancelled'))
      }

      if (!sessionId || this.closed) {
        finishWithStopError('session/stop not sent: session closed or missing', false, 'unknown')
        return
      }
      try {
        await this.request('session/stop', { sessionId }, DEFAULT_TURN_STOP_TIMEOUT_MS)
        safeAppendLog(
          this.opts.logPath,
          `[${new Date().toISOString()}] [stop] session/stop acknowledged cause=${cause}\n`
        )
        if (cause === 'cancel') {
          finishWithStopError(
            'session/stop acknowledged by ZCode app-server (active abort controller aborted); descendants not covered',
            true,
            'cancelled'
          )
        } else {
          finishWithStopError(
            `prompt timed out after ${turn.timeoutMs}ms; session/stop acknowledged, timeout not reported as cancelled`,
            false,
            'unknown'
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        safeAppendLog(
          this.opts.logPath,
          `[${new Date().toISOString()}] [stop] session/stop failed cause=${cause}: ${message}\n`
        )
        if (cause === 'timeout') {
          finishWithStopError(
            `session/stop after prompt timeout failed/unconfirmed: ${message}; timeout kept unconfirmed`,
            false,
            'unknown'
          )
        } else {
          finishWithStopError(
            `session/stop did not confirm root turn stop: ${message}`,
            false,
            isTimeoutStopError(error) ? 'unknown' : 'failed'
          )
        }
      }
    })()
    return turn.stopPromise
  }

  /** 本地传输回收：persistent 不发 session/close，保留后续原生续接；ephemeral 发出原生关闭请求 */
  close(): void {
    if (this.closed) return
    this.closed = true
    const child = this.child
    if (
      (this.opts.sessionPersistence ?? 'ephemeral') === 'ephemeral' &&
      this.started &&
      this.currentSessionId &&
      !this.nativeCloseConfirmed &&
      child &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        const id = `req-${this.nextRequestId++}`
        child.stdin.write(`${JSON.stringify({ id, method: 'session/close', params: { sessionId: this.currentSessionId } })}\n`)
        safeAppendLog(this.opts.logPath, `[${new Date().toISOString()}] [close] ephemeral session/close requested\n`)
      } catch {
        // 原生删除未确认；仍继续回收本地进程
      }
    }
    if (child?.pid && child.exitCode === null && child.signalCode === null && !this.stopTreeSnapshot) {
      this.stopTreeSnapshot = captureProcessTree(child.pid)
    }
    try {
      child?.stdin.end()
    } catch {
      // ignore
    }
    try {
      this.reader?.close()
    } catch {
      // ignore
    }
    this.fail(new Error('ZCode app-server session closed'))
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        if (child.pid) killProcessTree(child.pid)
        else child.kill()
      } catch {
        try { child.kill() } catch { /* ignore */ }
      }
    }
  }

  /** 显式原生关闭：发 session/close 并核对 closed 结果，随后回收宿主自有进程并确认退出 */
  async closeSession(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? 5_000
    const child = this.child
    const sessionId = this.currentSessionId
    let nativeClosed = false
    let failureOutcome: 'timeout' | 'failed' = 'timeout'
    let failureDetail = ''

    if (!this.closed && this.started && sessionId && child) {
      try {
        const result = await this.request('session/close', { sessionId }, timeoutMs)
        const closedFlag = asRecord(result)?.closed
        nativeClosed = closedFlag !== false
        if (nativeClosed) this.nativeCloseConfirmed = true
        if (!nativeClosed) failureDetail = 'session/close returned closed:false'
      } catch (error) {
        failureOutcome = isTimeoutStopError(error) ? 'timeout' : 'failed'
        failureDetail = `session/close failed: ${error instanceof Error ? error.message : String(error)}`
      }
    } else {
      failureDetail = 'no open native session to close'
    }

    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try {
        this.stopTreeSnapshot ??= await captureProcessTreeAsync(child.pid, { timeoutMs: 2_000 })
      } catch {
        // close() 内部还有同步快照兜底
      }
    }
    this.close()
    const processExited = await this.waitForExitConfirmed(timeoutMs)
    const result: AgentStopResult = nativeClosed && processExited
      ? {
          outcome: 'stopped',
          scope: 'session',
          confirmed: true,
          mechanism: 'session_close',
          descendants: 'released',
          processExited: true,
          detail: 'session/close confirmed and host-owned process exited'
        }
      : !nativeClosed && processExited
        ? {
            outcome: 'stopped',
            scope: 'process',
            confirmed: true,
            mechanism: 'process_tree',
            descendants: 'isolated',
            processExited: true,
            detail: `${failureDetail}；宿主自有进程已退出并隔离`
          }
        : {
            outcome: failureOutcome === 'failed' ? 'failed' : 'timeout',
            scope: 'session',
            confirmed: false,
            mechanism: 'session_close',
            descendants: 'unknown',
            processExited,
            detail: failureDetail || 'session/close confirmed but host-owned process exit is unconfirmed'
          }
    this.lastStopDiagnostic = result
    return result
  }

  async stopOwnedProcess(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? 5_000
    const child = this.child
    if (!child) {
      this.close()
      return {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'not_verified',
        processExited: true,
        detail: 'no host-owned ZCode process to stop'
      }
    }
    if (!this.closed && child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        this.stopTreeSnapshot = await captureProcessTreeAsync(child.pid, { timeoutMs: 2_000 })
      } catch {
        // 继续本地回收
      }
    }
    this.close()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      killProcessTree(child.pid)
    }
    if (this.supervisor) {
      const result = supervisorVerdictToAgentStopResult(await this.supervisor.stop('stopOwnedProcess'))
      this.lastStopDiagnostic = result
      return result
    }
    const processExited = await this.waitForExitConfirmed(timeoutMs)
    const result: AgentStopResult = processExited
      ? {
          outcome: 'stopped',
          scope: 'process',
          confirmed: true,
          mechanism: 'process_tree',
          descendants: 'isolated',
          processExited: true
        }
      : {
          outcome: 'timeout',
          scope: 'process',
          confirmed: false,
          mechanism: 'process_tree',
          descendants: 'unknown',
          processExited: false,
          detail: `host-owned ZCode process did not exit within ${timeoutMs}ms`
        }
    this.lastStopDiagnostic = result
    return result
  }

  async waitForExit(timeoutMs = 3_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  async waitForExitConfirmed(timeoutMs = 3_000): Promise<boolean> {
    const child = this.child
    if (!child) return true
    const startedAt = Date.now()
    if (child.exitCode === null && child.signalCode === null) {
      const rootExited = await new Promise<boolean>((resolve) => {
        let done = false
        const finish = (value: boolean): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        }
        const timer = setTimeout(() => {
          finish(child.exitCode !== null || child.signalCode !== null)
        }, timeoutMs)
        timer.unref()
        child.once('exit', () => finish(true))
      })
      if (!rootExited) return false
    }
    if (!this.stopTreeSnapshot) return true
    return await waitForProcessTreeExit(
      this.stopTreeSnapshot,
      Math.max(0, timeoutMs - (Date.now() - startedAt))
    )
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.child) {
      return Promise.reject(new Error('ZCode app-server session closed'))
    }
    const id = `req-${this.nextRequestId++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(createStopTimeoutError(`ZCode app-server ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
        timer
      })
      try {
        this.child!.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: JsonRecord
    try {
      const parsed = JSON.parse(trimmed)
      const record = asRecord(parsed)
      if (!record) return
      message = record
    } catch {
      return
    }

    if (message.method === 'session/requestRuntimePreferences' && typeof message.id === 'string') {
      try {
        this.child?.stdin.write(`${JSON.stringify({ id: message.id, result: { nativeSearchEnhancementsEnabled: false } })}\n`)
      } catch {
        // ignore preference response write failure; process close will settle requests
      }
      return
    }

    if (message.method === 'interaction/requestOfficialMcpAuthHeaders' && typeof message.id === 'string') {
      try {
        this.child?.stdin.write(`${JSON.stringify({ id: message.id, result: { ok: false, reason: 'official_auth_unavailable' } })}\n`)
      } catch {
        // ignore write failure
      }
      return
    }

    if (typeof message.id === 'string' && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error !== undefined) pending.reject(protocolError(message.error))
      else pending.resolve(message.result)
      return
    }

    this.handleNotification(message)
  }

  private handleNotification(message: JsonRecord): void {
    const turn = this.activeTurn
    if (!turn?.sent || turn.settled || turn.stopPromise) return
    const params = asRecord(message.params) ?? {}
    if (params.sessionId && params.sessionId !== this.currentSessionId) return
    if (typeof params.turnId === 'string') {
      if (this.finishedTurns.has(params.turnId) || (turn.id && turn.id !== params.turnId)) return
      turn.id = params.turnId
    }

    if (message.method === 'model.streaming') {
      const kind = typeof params.kind === 'string' ? params.kind : ''
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (delta && (kind === 'text_delta' || kind === 'text_start' || kind === 'text_end')) {
        turn.chunks.push(delta)
        const onEvent = turn.options.onEvent ?? this.opts.onEvent
        onEvent?.({ type: 'text', text: delta, ...(turn.options.attemptId ? { attemptId: turn.options.attemptId } : {}) })
      } else if (delta && kind === 'reasoning_delta') {
        const onEvent = turn.options.onEvent ?? this.opts.onEvent
        onEvent?.({ type: 'thought', text: delta, ...(turn.options.attemptId ? { attemptId: turn.options.attemptId } : {}) })
      }
      return
    }

    if (message.method === 'computer-use/operation-event') {
      const kind = typeof params.kind === 'string' ? params.kind : ''
      if (kind === 'turn-completed') {
        this.settleTurn(turn, 'completed')
      } else if (kind === 'turn-failed') {
        turn.errorMessage = typeof params.errorMessage === 'string' ? params.errorMessage : turn.errorMessage
      }
      return
    }

    if (message.method === 'v4/telemetry/event' && params.kind === 'turn.terminal') {
      const status = typeof params.status === 'string' ? params.status : ''
      if (status === 'failed') {
        turn.errorMessage = typeof params.errorMessage === 'string' ? params.errorMessage : turn.errorMessage
        this.settleTurnError(turn, new Error(turn.errorMessage ?? 'ZCode 回合失败'))
      } else if (status === 'completed' || status === 'success') {
        this.settleTurn(turn, 'completed')
      } else if (status === 'cancelled' || status === 'canceled' || status === 'aborted') {
        if (turn.stopCause === 'timeout') {
          this.settleTurnError(turn, createStopTimeoutError(`ZCode app-server prompt timed out after ${turn.timeoutMs}ms`))
        } else if (!turn.stopPromise) {
          // 非宿主发起的取消（引擎侧自行取消）如实收敛 cancelled
          this.settleTurn(turn, 'cancelled')
        }
        // 宿主取消（turn.stopPromise 已存在）由 stopActiveTurn 按 session/stop 应答统一结算，
        // 避免未确认时抢跑成已确认 cancelled
      }
      return
    }

    if (message.method === 'state.updated' && params.reason === 'prompt_failed') {
      this.settleTurnError(turn, new Error(turn.errorMessage ?? 'ZCode 回合失败'))
    }
  }

  private settleTurn(turn: ActiveTurn, stopReason: string): void {
    if (turn.settled) return
    turn.settled = true
    if (turn.timer) clearTimeout(turn.timer)
    turn.resolve(stopReason)
  }

  private settleTurnError(turn: ActiveTurn, error: Error): void {
    if (turn.settled) return
    turn.settled = true
    if (turn.timer) clearTimeout(turn.timer)
    turn.reject(error)
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    if (this.activeTurn) this.settleTurnError(this.activeTurn, error)
  }
}

export interface RunZcodeAppServerOptions {
  prompt: string
  workDir: string
  logPath: string
  timeoutMs?: number
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
  modelSelection?: ZcodeModelSelection
  sessionPersistence?: SessionPersistenceMode
}

export async function runZcodeAppServer(
  options: RunZcodeAppServerOptions
): Promise<{ text: string; rawOutput: string; modelUsed: string | null; durationMs: number }> {
  const startedAt = Date.now()
  const session = new ZCodeAppServerSession({
    runtimeId: 'cli_zcode',
    workDir: options.workDir,
    logPath: options.logPath,
    commandOverride: options.commandOverride,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.sessionPersistence ? { sessionPersistence: options.sessionPersistence } : {})
  })
  await session.start()
  try {
    const result = await session.prompt(options.prompt, {
      timeoutMs: options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {})
    })
    return {
      text: result.text,
      rawOutput: result.text,
      modelUsed: session.modelSelection.modelId,
      durationMs: Date.now() - startedAt
    }
  } finally {
    session.close()
    await session.waitForExit(3_000)
  }
}

export type { DshSessionEvent }
