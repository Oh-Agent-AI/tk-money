import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { resolveCliCommand, type ResolvedCommand } from './cli-detector'
import { createAbortError, killProcessTree } from './run-controller'

/**
 * DSH 的 ACP（Agent Client Protocol）会话。
 *
 * 为什么要常驻：DSH 没有「一次 prompt 出结构化结果」的 headless 入口，
 * 而聊天的语义是多轮。Orca 的做法是 `dsh --profile acp` + JSON-RPC over stdio，
 * 一个 session 反复 `session/prompt`，事件通过 `session/update` 流式返回。
 *
 * 本文件同时提供：
 * - `DshAcpSession`：长连接、多轮、事件回调、权限回调；
 * - `runDshAcp`：一次性包装，保留给现有执行器（planner / task-executor）。
 *
 * 客户端能力按 Orca 的聊天主路径设置：fs=false、terminal=false，
 * 只桥接权限请求，不代理文件系统/终端。未知请求回 -32601。
 */

const ACP_PROTOCOL_VERSION = 1
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const DEFAULT_START_TIMEOUT_MS = 30_000

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface AcpOptionNode {
  value?: unknown
  name?: unknown
  group?: unknown
  options?: unknown
}

interface AcpConfigOption {
  id?: unknown
  category?: unknown
  currentValue?: unknown
  options?: unknown
}

interface FlatAcpOption {
  value: string
  label: string
  group: string | null
}

export interface DshPermissionOption {
  optionId: string
  name: string
  kind?: string
}

export interface DshPermissionRequest {
  requestId: number | string
  sessionId: string
  title: string
  toolCallId?: string
  options: DshPermissionOption[]
}

export type DshPermissionDecision =
  | { decision: 'allow'; optionId: string }
  | { decision: 'deny' }
  | null

export type DshSessionEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool'
      id: string
      title?: string
      status?: string
      kind?: string
      input?: unknown
      output?: unknown
    }
  | { type: 'plan'; text: string }
  | { type: 'usage'; usage: Record<string, unknown> }
  | { type: 'permission'; request: DshPermissionRequest }
  | { type: 'turn-end'; stopReason: string }
  | { type: 'closed'; error?: string }

export interface DshAcpSessionOptions {
  workDir: string
  modelOverride?: string | null
  effort?: string | null
  /** 已落库的 DSH sessionId；有则先 session/resume，失败再新开 */
  resumeSessionId?: string | null
  logPath: string
  onEvent?: (event: DshSessionEvent) => void
  /** 权限请求的决策；不传 = 一律 cancelled（保持现有执行器的行为） */
  onPermission?: (
    request: DshPermissionRequest
  ) => Promise<DshPermissionDecision> | DshPermissionDecision
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
}

export interface DshAcpSessionStart {
  sessionId: string
  modelUsed: string | null
}

export interface DshAcpPromptOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface DshAcpPromptResult {
  stopReason: string
  text: string
}

export interface DshAcpRunOptions {
  prompt: string
  workDir: string
  modelOverride?: string | null
  effort?: string | null
  timeoutMs?: number
  logPath: string
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
}

export interface DshAcpRunResult {
  text: string
  modelUsed: string | null
  durationMs: number
  rawOutput: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function flattenOptions(nodes: unknown, group: string | null = null): FlatAcpOption[] {
  if (!Array.isArray(nodes)) return []
  const out: FlatAcpOption[] = []
  for (const raw of nodes) {
    const node = asRecord(raw) as AcpOptionNode | null
    if (!node) continue
    const nextGroup =
      typeof node.group === 'string'
        ? node.group
        : typeof node.name === 'string' && Array.isArray(node.options)
          ? node.name
          : group
    if (Array.isArray(node.options)) {
      out.push(...flattenOptions(node.options, nextGroup))
      continue
    }
    if (typeof node.value === 'string') {
      out.push({
        value: node.value,
        label: typeof node.name === 'string' ? node.name : node.value,
        group: nextGroup
      })
    }
  }
  return out
}

function tupleSecond(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string') {
      return parsed[1]
    }
  } catch {
    // not a tuple
  }
  return null
}

/**
 * 把用户输入的模型解析成 DSH 的 wire 值：
 * - 已是 `["provider","model"]`：原样使用；
 * - `provider/model`：转成 tuple；
 * - 裸 model 名：在会话列出的模型里按 name / tuple[1] 唯一匹配。
 */
export function resolveDshModelValue(
  input: string,
  modelOption: AcpConfigOption | null
): { value: string; label: string } {
  const trimmed = input.trim()
  if (!trimmed) throw new Error('DSH 模型不能为空')
  if (trimmed.startsWith('[')) {
    return { value: trimmed, label: trimmed }
  }

  const listed = modelOption ? flattenOptions(modelOption.options) : []

  if (trimmed.includes('/')) {
    const slash = trimmed.indexOf('/')
    const provider = trimmed.slice(0, slash).trim()
    const model = trimmed.slice(slash + 1).trim()
    if (!provider || !model) throw new Error(`DSH 模型格式应为 provider/model：${trimmed}`)
    const tuple = JSON.stringify([provider, model])
    if (listed.length > 0 && !listed.some((option) => option.value === tuple)) {
      throw new Error(
        `DSH 没有列出模型 ${trimmed}。已列出 ${listed.length} 个，例如：${listed
          .slice(0, 3)
          .map((option) => `${option.group ?? '?'}/${option.label}`)
          .join('、')}`
      )
    }
    return { value: tuple, label: `${provider}/${model}` }
  }

  const matches = listed.filter(
    (option) => option.label === trimmed || tupleSecond(option.value) === trimmed
  )
  if (matches.length === 1) {
    return { value: matches[0].value, label: matches[0].label }
  }
  if (matches.length > 1) {
    throw new Error(
      `DSH 有多个同名模型 ${trimmed}，请写成 provider/model：${matches
        .map((option) => `${option.group ?? '?'}/${option.label}`)
        .join('、')}`
    )
  }
  if (listed.length > 0) {
    throw new Error(
      `DSH 没有列出模型 ${trimmed}。可用：${listed
        .slice(0, 5)
        .map((option) => option.label)
        .join('、')}`
    )
  }
  return { value: trimmed, label: trimmed }
}

function modelOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return configOptions.find((option) => option.category === 'model' || option.id === 'model') ?? null
}

function effortOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return (
    configOptions.find(
      (option) => option.id === 'reasoning_effort' || option.category === 'thought_level'
    ) ?? null
  )
}

function readPermissionRequest(
  params: unknown,
  requestId: number | string
): DshPermissionRequest | null {
  const rec = asRecord(params)
  if (!rec) return null
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
  if (!sessionId) return null
  const toolCall = asRecord(rec.toolCall)
  const title =
    (toolCall && typeof toolCall.title === 'string' && toolCall.title.trim()) ||
    (toolCall && typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '') ||
    '工具调用'
  const options: DshPermissionOption[] = []
  if (Array.isArray(rec.options)) {
    for (const raw of rec.options) {
      const option = asRecord(raw)
      if (!option || typeof option.optionId !== 'string') continue
      options.push({
        optionId: option.optionId,
        name: typeof option.name === 'string' ? option.name : option.optionId,
        ...(typeof option.kind === 'string' ? { kind: option.kind } : {})
      })
    }
  }
  const toolCallId =
    toolCall && typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined
  return {
    requestId,
    sessionId,
    title,
    ...(toolCallId ? { toolCallId } : {}),
    options
  }
}

export class DshAcpSession {
  private readonly log: (line: string) => void
  private child: ChildProcessWithoutNullStreams | null = null
  private rl: ReturnType<typeof createInterface> | null = null
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private nextId = 1
  private started = false
  private closed = false
  private failure: Error | null = null
  private stderrTail = ''
  private sessionIdValue = ''
  private modelUsedValue: string | null = null
  private runningPrompt: Promise<DshAcpPromptResult> | null = null
  private cancelPrompt: (() => void) | null = null

  constructor(private readonly opts: DshAcpSessionOptions) {
    mkdirSync(dirname(opts.logPath), { recursive: true })
    this.log = (line: string): void => {
      try {
        appendFileSync(opts.logPath, line, 'utf-8')
      } catch {
        // 日志失败不影响主流程
      }
    }
  }

  get sessionId(): string {
    return this.sessionIdValue
  }

  get modelUsed(): string | null {
    return this.modelUsedValue
  }

  get isClosed(): boolean {
    return this.closed
  }

  private emit(event: DshSessionEvent): void {
    try {
      this.opts.onEvent?.(event)
    } catch {
      // 事件消费者失败不能打断会话
    }
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    this.closed = true
    for (const entry of this.pending.values()) {
      entry.reject(error)
    }
    this.pending.clear()
    this.emit({ type: 'closed', error: error.message })
  }

  private write(message: JsonRpcMessage): void {
    if (this.closed || !this.child) return
    if (message.method) {
      const params = asRecord(message.params)
      const detail =
        message.method === 'session/set_config_option'
          ? ` configId=${String(params?.configId ?? '')} value=${JSON.stringify(params?.value ?? '')}`
          : ''
      this.log(`[${new Date().toISOString()}] [sent] ${message.method}${detail}\n`)
    }
    try {
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, 'utf-8')
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error('DSH ACP session closed'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  private reply(id: number | string, result: unknown): void {
    this.write({ id, result })
  }

  private replyError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } })
  }

  private async handlePermission(message: JsonRpcMessage): Promise<void> {
    const request = readPermissionRequest(message.params, message.id as number | string)
    if (!request) {
      this.reply(message.id as number | string, { outcome: { outcome: 'cancelled' } })
      return
    }
    this.emit({ type: 'permission', request })
    let decision: DshPermissionDecision = null
    if (this.opts.onPermission) {
      try {
        decision = await this.opts.onPermission(request)
      } catch {
        decision = null
      }
    }
    // 只接受 Agent 真的提供过的 optionId
    if (
      decision?.decision === 'allow' &&
      request.options.some((option) => option.optionId === decision.optionId)
    ) {
      this.log(
        `[${new Date().toISOString()}] [permission] allow ${decision.optionId} for ${request.title}\n`
      )
      this.reply(request.requestId, {
        outcome: { outcome: 'selected', optionId: decision.optionId }
      })
      return
    }
    this.log(`[${new Date().toISOString()}] [permission] cancelled for ${request.title}\n`)
    this.reply(request.requestId, { outcome: { outcome: 'cancelled' } })
  }

  private handleNotification(message: JsonRpcMessage): void {
    if (message.method !== 'session/update') return
    const params = asRecord(message.params)
    const update = asRecord(params?.update)
    if (!update) return
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = asRecord(update.content)
      if (content?.type === 'text' && typeof content.text === 'string') {
        this.emit({
          type: kind === 'agent_thought_chunk' ? 'thought' : 'text',
          text: content.text
        })
      }
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      if (!id) return
      this.emit({
        type: 'tool',
        id,
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.status === 'string' ? { status: update.status } : {}),
        ...(typeof update.kind === 'string' ? { kind: update.kind } : {}),
        ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { output: update.rawOutput } : {})
      })
      return
    }
    if (kind === 'plan' && Array.isArray(update.entries)) {
      const text = update.entries
        .map((entry) => {
          const item = asRecord(entry)
          if (!item) return ''
          const mark =
            item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[~]' : '[ ]'
          return `${mark} ${String(item.content ?? '')}`
        })
        .filter(Boolean)
        .join('\n')
      if (text) this.emit({ type: 'plan', text })
      return
    }
    if (kind === 'usage_update') {
      this.emit({ type: 'usage', usage: update })
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    this.log(`${line}\n`)
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }

    // Agent 发来的反向请求
    if (message.method && message.id !== undefined && message.id !== null) {
      if (message.method === 'session/request_permission') {
        void this.handlePermission(message)
        return
      }
      this.replyError(
        message.id,
        -32601,
        `Method not supported by tk-money client: ${message.method}`
      )
      return
    }

    if (message.id !== undefined && message.id !== null) {
      const entry = this.pending.get(Number(message.id))
      if (!entry) return
      this.pending.delete(Number(message.id))
      if (message.error) {
        const detail =
          typeof message.error.message === 'string' ? message.error.message : 'DSH ACP error'
        const data =
          message.error.data === undefined ? '' : ` (${JSON.stringify(message.error.data)})`
        entry.reject(new Error(`${detail}${data}`))
      } else {
        entry.resolve(message.result)
      }
      return
    }

    this.handleNotification(message)
  }

  async start(): Promise<DshAcpSessionStart> {
    if (this.started) {
      return { sessionId: this.sessionIdValue, modelUsed: this.modelUsedValue }
    }
    const resolved = this.opts.commandOverride ?? resolveCliCommand('cli_dsh')
    if (!resolved) {
      throw new Error('DeepSeek Harness CLI (dsh) is not installed or could not be resolved')
    }

    this.log(
      `[${new Date().toISOString()}] [start] runtime=cli_dsh transport=acp exec=${resolved.executable} model=${this.opts.modelOverride ?? 'default'} effort=${this.opts.effort ?? 'default'}\n`
    )

    this.child = spawn(resolved.executable, [...resolved.prefixArgs, '--profile', 'acp'], {
      cwd: this.opts.workDir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(resolved.env ?? {}) }
    })

    this.child.on('error', (err) => {
      this.log(`\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
      this.fail(err)
    })

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      this.stderrTail = (this.stderrTail + text).slice(-4000)
      this.log(text)
    })

    this.rl = createInterface({ input: this.child.stdout })
    this.rl.on('line', (line) => this.handleLine(line))

    this.child.on('close', (code, signal) => {
      if (this.closed) return
      const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' / ')
      this.fail(
        new Error(
          `DSH ACP closed early (code=${code ?? 'null'} signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`
        )
      )
    })

    const timer = setTimeout(() => {
      this.fail(new Error(`DSH ACP start timed out after ${DEFAULT_START_TIMEOUT_MS}ms`))
      this.killChild()
    }, DEFAULT_START_TIMEOUT_MS)
    timer.unref()

    try {
      await this.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false
        },
        clientInfo: { name: 'tk-money', version: '1' }
      })

      const session = asRecord(
        await (this.opts.resumeSessionId
          ? this.request('session/resume', {
              sessionId: this.opts.resumeSessionId,
              cwd: this.opts.workDir,
              mcpServers: []
            }).catch((error: unknown) => {
              // 会话已失效/cwd 变了：退回新会话，不阻塞聊天
              this.log(
                `[${new Date().toISOString()}] [resume] failed: ${
                  error instanceof Error ? error.message : String(error)
                }; opening a new session\n`
              )
              return this.request('session/new', { cwd: this.opts.workDir, mcpServers: [] })
            })
          : this.request('session/new', { cwd: this.opts.workDir, mcpServers: [] }))
      )
      const sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
      if (!sessionId) {
        throw new Error('DSH ACP session/new did not return a sessionId')
      }
      this.sessionIdValue = sessionId

      const configOptions = Array.isArray(session?.configOptions)
        ? (session.configOptions as AcpConfigOption[])
        : []

      const requestedModel = this.opts.modelOverride?.trim()
      const modelOption = modelOptionOf(configOptions)
      if (requestedModel) {
        const resolvedModel = resolveDshModelValue(requestedModel, modelOption)
        if (modelOption) {
          await this.request('session/set_config_option', {
            sessionId,
            configId: typeof modelOption.id === 'string' ? modelOption.id : 'model',
            value: resolvedModel.value
          })
        } else {
          const models = asRecord(session?.models)
          if (Array.isArray(models?.availableModels)) {
            await this.request('session/set_model', { sessionId, modelId: resolvedModel.value })
          } else {
            this.log(
              `[${new Date().toISOString()}] [model] session did not advertise models; keeping CLI default (requested ${requestedModel})\n`
            )
          }
        }
        this.modelUsedValue = resolvedModel.label
      }

      const requestedEffort = this.opts.effort?.trim()
      if (requestedEffort) {
        const effortOption = effortOptionOf(configOptions)
        const offered = effortOption ? flattenOptions(effortOption.options) : []
        if (effortOption && offered.some((option) => option.value === requestedEffort)) {
          await this.request('session/set_config_option', {
            sessionId,
            configId: typeof effortOption.id === 'string' ? effortOption.id : 'reasoning_effort',
            value: requestedEffort
          })
        } else {
          this.log(
            `[${new Date().toISOString()}] [effort] ${requestedEffort} not offered${offered.length > 0 ? ` (offered: ${offered.map((option) => option.value).join(', ')})` : ''}; using default\n`
          )
        }
      }

      this.started = true
      return { sessionId, modelUsed: this.modelUsedValue }
    } finally {
      clearTimeout(timer)
    }
  }

  async prompt(text: string, options: DshAcpPromptOptions = {}): Promise<DshAcpPromptResult> {
    if (!this.started) {
      throw new Error('DSH ACP session has not started')
    }
    if (this.runningPrompt) {
      throw new Error('DSH ACP session is busy with another prompt')
    }
    const run = this.runPrompt(text, options)
    this.runningPrompt = run
    try {
      return await run
    } finally {
      this.runningPrompt = null
      this.cancelPrompt = null
    }
  }

  private async runPrompt(
    text: string,
    options: DshAcpPromptOptions
  ): Promise<DshAcpPromptResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    const chunks: string[] = []
    const previousOnEvent = this.opts.onEvent
    // prompt 的返回文本：复用事件回调，同时供一次性包装使用
    const capture = (event: DshSessionEvent): void => {
      if (event.type === 'text') chunks.push(event.text)
      previousOnEvent?.(event)
    }
    this.opts.onEvent = capture

    const controller = new AbortController()
    this.cancelPrompt = () => controller.abort(createAbortError('DSH ACP prompt cancelled'))
    const onAbort = (): void => this.cancelPrompt?.()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      void this.cancel()
      controller.abort(new Error(`DSH ACP prompt timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    try {
      const promptResult = asRecord(
        await Promise.race([
          this.request('session/prompt', {
            sessionId: this.sessionIdValue,
            prompt: [{ type: 'text', text }]
          }),
          new Promise<never>((_, reject) => {
            controller.signal.addEventListener(
              'abort',
              () => reject(controller.signal.reason),
              { once: true }
            )
          })
        ])
      )
      const stopReason =
        typeof promptResult?.stopReason === 'string' ? promptResult.stopReason : ''
      if (stopReason === 'cancelled') {
        throw createAbortError('DSH ACP turn cancelled')
      }
      const result: DshAcpPromptResult = { stopReason, text: chunks.join('') }
      this.log(
        `\n[${new Date().toISOString()}] [turn-end] stop=${stopReason || 'unknown'} chars=${result.text.length}\n`
      )
      this.emit({ type: 'turn-end', stopReason })
      return result
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      this.opts.onEvent = previousOnEvent
    }
  }

  async cancel(): Promise<void> {
    if (!this.started || this.closed) return
    this.log(`[${new Date().toISOString()}] [cancel] session/cancel\n`)
    try {
      this.write({ method: 'session/cancel', params: { sessionId: this.sessionIdValue } })
    } catch {
      // ignore
    }
    this.cancelPrompt?.()
  }

  private killChild(): void {
    if (this.child?.pid) killProcessTree(this.child.pid)
  }

  /** 等待子进程真正退出（Windows 上 close() 的 taskkill 是异步的） */
  async waitForExit(timeoutMs = 3_000): Promise<void> {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      timer.unref()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  close(): void {
    if (this.closed) return
    try {
      this.write({ method: 'session/cancel', params: { sessionId: this.sessionIdValue } })
    } catch {
      // ignore
    }
    this.closed = true
    try {
      this.child?.stdin?.end()
    } catch {
      // ignore
    }
    this.rl?.close()
    try {
      // 先直接结束直属子进程，taskkill 作为兜底；Windows 上能让 cwd 更快释放
      this.child?.kill()
    } catch {
      // ignore
    }
    this.killChild()
    for (const entry of this.pending.values()) {
      entry.reject(new Error('DSH ACP session closed'))
    }
    this.pending.clear()
    this.log(`\n[${new Date().toISOString()}] [closed] runtime=cli_dsh\n`)
  }
}

/**
 * 一次性包装：保持执行器现有语义（一个 prompt 一个结果），
 * 内部仍走 `DshAcpSession`，避免两套协议实现。
 */
export async function runDshAcp(opts: DshAcpRunOptions): Promise<DshAcpRunResult> {
  const startedAt = Date.now()
  if (opts.signal?.aborted) {
    throw createAbortError('DSH ACP run aborted before start')
  }

  const session = new DshAcpSession({
    workDir: opts.workDir,
    modelOverride: opts.modelOverride,
    effort: opts.effort,
    logPath: opts.logPath,
    commandOverride: opts.commandOverride
  })

  try {
    await session.start()
    const result = await session.prompt(opts.prompt, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    })
    if (!result.text.trim()) {
      throw new Error('DSH ACP returned no agent_message_chunk text')
    }
    const durationMs = Date.now() - startedAt
    return {
      text: result.text,
      modelUsed: session.modelUsed,
      durationMs,
      rawOutput: result.text
    }
  } finally {
    session.close()
  }
}
