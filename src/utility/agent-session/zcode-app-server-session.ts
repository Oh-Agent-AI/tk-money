import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveCliCommand, toSpawnableCommand } from '../runtime/cli-detector'
import { createAbortError } from '../runtime/run-controller'
import {
  buildZcodeProviderSpawnEnv,
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  type ZcodeModelSelection
} from '../runtime/zcode-provider-runtime'
import type { DshSessionEvent } from '../runtime/dsh-acp-client'
import type { AgentPromptOptions, AgentPromptResult, SessionPersistenceMode } from './session-handle'
import type { CliResumeSessionOptions } from './cli-resume-session'
import { cliResumeSessionCapabilitySnapshot } from './cli-resume-session'

const DEFAULT_START_TIMEOUT_MS = 30_000
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const DEFAULT_TRANSCRIPT_TIMEOUT_MS = 10_000

export const ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION = 'zcode-app-server-session/v1'

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function safeAppendLog(logPath: string, chunk: string): void {
  try {
    appendFileSync(logPath, chunk, 'utf-8')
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

function latestAssistantText(result: unknown): string {
  const record = asRecord(result)
  const messages = record?.messages ?? record?.items ?? result
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = asRecord(messages[i])
    if (!message) continue
    const info = asRecord(message.info)
    const role = typeof message.role === 'string'
      ? message.role
      : typeof info?.role === 'string'
        ? info.role
        : ''
    if (role && role !== 'assistant' && role !== 'agent') continue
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
  id: string | null
  chunks: string[]
  errorMessage: string | null
  settled: boolean
  resolve: (stopReason: string) => void
  reject: (error: Error) => void
  promise: Promise<string>
  timer: NodeJS.Timeout | null
  options: AgentPromptOptions
}

/**
 * ZCode Protocol（`zcode app-server`）会话驱动。
 *
 * 与一次性 `zcode -p` 不同，这里显式建立原生会话、用 `session/send(content)` 发送，
 * 并等 turn 事件结算。`session/requestRuntimePreferences` 是协议要求的宿主回包，
 * 不回答会导致会话创建一直等待。模型可用性以 session.settings.model.available 为准。
 */
export class ZCodeAppServerSession {
  readonly modelSelection: ZcodeModelSelection
  readonly capabilities = { streams: true, structuredOutput: false } as const
  readonly capabilityPassport

  private currentSessionId: string | null
  private closed = false
  private started = false
  private child: ChildProcessWithoutNullStreams | null = null
  private reader: Interface | null = null
  private nextRequestId = 1
  private readonly pending = new Map<string, PendingRequest>()
  private activeTurn: ActiveTurn | null = null
  private exitPromise: Promise<void> | null = null

  constructor(private readonly opts: CliResumeSessionOptions) {
    this.currentSessionId = opts.resumeSessionId ?? null
    this.modelSelection = opts.modelSelection ?? DEFAULT_CLI_ZCODE_MODEL_SELECTION
    this.capabilityPassport = {
      ...cliResumeSessionCapabilitySnapshot(opts.runtimeId),
      adapterVersion: ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION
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
    this.exitPromise = new Promise((resolve) => child.once('close', () => resolve()))
    child.on('error', (error) => this.fail(error))
    child.on('close', () => {
      this.closed = true
      this.fail(new Error('ZCode app-server 已退出'))
    })
    child.stderr.on('data', (chunk) => {
      safeAppendLog(this.opts.logPath, String(chunk))
    })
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
      const result = this.currentSessionId
        ? await this.request('session/resume', {
            sessionId: this.currentSessionId,
            workspace
          }, DEFAULT_START_TIMEOUT_MS)
        : await this.request('session/create', {
            workspace,
            model: {
              providerId: this.modelSelection.providerId,
              modelId: this.modelSelection.modelId,
              ...(this.modelSelection.reasoningLevel
                ? { options: { reasoningLevel: this.modelSelection.reasoningLevel } }
                : {})
            }
          }, DEFAULT_START_TIMEOUT_MS)
      const sessionId = sessionIdFromResult(result)
      if (!sessionId) throw new Error('ZCode app-server 未返回有效 sessionId')
      const available = asRecord(asRecord(result)?.settings)?.model
      const availableModels = asRecord(available)?.available
      if (Array.isArray(availableModels) && availableModels.length === 0) {
        throw new Error(
          'ZCode 当前没有可用模型。请先在终端运行 zcode login bigmodel 完成独立 CLI 登录，或改用其他已配置引擎。'
        )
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

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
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
    const turn: ActiveTurn = {
      id: null,
      chunks: [],
      errorMessage: null,
      settled: false,
      resolve: resolveTurn,
      reject: rejectTurn,
      promise,
      timer: null,
      options
    }
    this.activeTurn = turn

    const onAbort = (): void => {
      if (this.currentSessionId) {
        void this.request('session/stop', { sessionId: this.currentSessionId }, 3_000).catch(() => undefined)
      }
      this.settleTurnError(createAbortError('ZCode app-server prompt cancelled'))
    }
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    turn.timer = setTimeout(() => {
      this.settleTurnError(new Error(`ZCode app-server prompt timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    turn.timer.unref()

    try {
      await this.request('session/send', {
        sessionId: this.currentSessionId,
        content: trimmed
      }, Math.min(timeoutMs, 15_000))
    } catch (error) {
      this.settleTurnError(error instanceof Error ? error : new Error(String(error)))
    }

    let stopReason: string
    try {
      stopReason = await turn.promise
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }

    let transcriptText = ''
    try {
      const transcript = await this.request('session/messages', {
        sessionId: this.currentSessionId
      }, DEFAULT_TRANSCRIPT_TIMEOUT_MS)
      transcriptText = latestAssistantText(transcript)
    } catch {
      // 回合已结束，读取历史失败时保留流式正文，不伪造成功内容
    }
    const responseText = transcriptText || turn.chunks.join('').trim()
    const eventOptions = options.onEvent ?? this.opts.onEvent
    eventOptions?.({ type: 'turn-end', stopReason, ...(options.attemptId ? { attemptId: options.attemptId } : {}) })
    safeAppendLog(
      this.opts.logPath,
      `[${new Date().toISOString()}] [turn-end] stop=${stopReason} chars=${responseText.length}\n`
    )
    this.activeTurn = null
    return { stopReason, text: responseText }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const child = this.child
    if (child && this.currentSessionId) {
      try {
        child.stdin.write(`${JSON.stringify({ id: `close-${this.nextRequestId++}`, method: 'session/close', params: { sessionId: this.currentSessionId } })}\n`)
      } catch {
        // 进程可能已退出，进程回收在下面继续
      }
    }
    try {
      this.reader?.close()
    } catch {
      // ignore
    }
    this.fail(new Error('ZCode app-server session closed'))
    child?.kill()
  }

  async waitForExit(timeoutMs = 3_000): Promise<void> {
    if (!this.child || !this.exitPromise) return
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
    ])
  }

  async waitForExitConfirmed(timeoutMs = 3_000): Promise<boolean> {
    if (!this.child) return true
    let exited = false
    await Promise.race([
      this.exitPromise?.then(() => {
        exited = true
      }),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
    ])
    return exited
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.child) {
      return Promise.reject(new Error('ZCode app-server session closed'))
    }
    const id = `req-${this.nextRequestId++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ZCode app-server ${method} timed out after ${timeoutMs}ms`))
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
    if (!turn) return
    const params = asRecord(message.params) ?? {}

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
      if (kind === 'turn-started') {
        turn.id = typeof params.turnId === 'string' ? params.turnId : turn.id
      } else if (kind === 'turn-completed') {
        this.settleTurn('completed')
      } else if (kind === 'turn-failed') {
        turn.errorMessage = typeof params.errorMessage === 'string' ? params.errorMessage : turn.errorMessage
      }
      return
    }

    if (message.method === 'v4/telemetry/event' && params.kind === 'turn.terminal') {
      const status = typeof params.status === 'string' ? params.status : ''
      if (status === 'failed') {
        turn.errorMessage = typeof params.errorMessage === 'string' ? params.errorMessage : turn.errorMessage
        this.settleTurnError(new Error(turn.errorMessage ?? 'ZCode 回合失败'))
      } else if (status === 'completed' || status === 'success') {
        this.settleTurn('completed')
      }
      return
    }

    if (message.method === 'state.updated' && params.reason === 'prompt_failed') {
      this.settleTurnError(new Error(turn.errorMessage ?? 'ZCode 回合失败'))
    }
  }

  private settleTurn(stopReason: string): void {
    const turn = this.activeTurn
    if (!turn || turn.settled) return
    turn.settled = true
    if (turn.timer) clearTimeout(turn.timer)
    turn.resolve(stopReason)
  }

  private settleTurnError(error: Error): void {
    const turn = this.activeTurn
    if (!turn || turn.settled) return
    turn.settled = true
    if (turn.timer) clearTimeout(turn.timer)
    turn.reject(error)
    this.activeTurn = null
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.settleTurnError(error)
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
