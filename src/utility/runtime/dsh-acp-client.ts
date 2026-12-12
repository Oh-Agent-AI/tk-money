import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { resolveCliCommand, type ResolvedCommand } from './cli-detector'
import { createAbortError, killProcessTree } from './run-controller'

/**
 * DSH 的 ACP（Agent Client Protocol）一次性调用。
 *
 * 为什么不用 CLI 参数：DSH 没有「一次 prompt 出结构化结果」的 headless 入口，
 * 官方集成方式（Orca）是 `dsh --profile acp`，用 JSON-RPC over stdio 开会话：
 *   initialize → session/new → （set_config_option model/effort）→ session/prompt
 * 回复通过 `session/update` 的 agent_message_chunk 流式返回，这里拼成完整文本。
 *
 * 本文件只依赖 Node 内置模块，协议按 ACP v1 实现；未知通知忽略，未知请求回 -32601。
 */

const ACP_PROTOCOL_VERSION = 1

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

export interface DshAcpRunOptions {
  prompt: string
  workDir: string
  modelOverride?: string | null
  effort?: string | null
  timeoutMs?: number
  logPath: string
  signal?: AbortSignal
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
}

export interface DshAcpRunResult {
  text: string
  modelUsed: string | null
  durationMs: number
  rawOutput: string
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
  return (
    configOptions.find(
      (option) => option.category === 'model' || option.id === 'model'
    ) ?? null
  )
}

function effortOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return (
    configOptions.find(
      (option) => option.id === 'reasoning_effort' || option.category === 'thought_level'
    ) ?? null
  )
}

export async function runDshAcp(opts: DshAcpRunOptions): Promise<DshAcpRunResult> {
  const startedAt = Date.now()
  if (opts.signal?.aborted) {
    throw createAbortError('DSH ACP run aborted before start')
  }

  const resolved = opts.commandOverride ?? resolveCliCommand('cli_dsh')
  if (!resolved) {
    throw new Error('DeepSeek Harness CLI (dsh) is not installed or could not be resolved')
  }

  mkdirSync(dirname(opts.logPath), { recursive: true })
  const log = (line: string): void => {
    try {
      appendFileSync(opts.logPath, line, 'utf-8')
    } catch {
      // 日志失败不影响主流程
    }
  }
  log(
    `[${new Date().toISOString()}] [start] runtime=cli_dsh transport=acp exec=${resolved.executable} model=${opts.modelOverride ?? 'default'} effort=${opts.effort ?? 'default'}\n`
  )

  const timeoutMs = opts.timeoutMs ?? 180_000
  const child = spawn(resolved.executable, [...resolved.prefixArgs, '--profile', 'acp'], {
    cwd: opts.workDir,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...(resolved.env ?? {}) }
  })

  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  const chunks: string[] = []
  let stderrTail = ''
  let nextId = 1
  let settled = false
  let failure: Error | null = null
  let modelUsed: string | null = opts.modelOverride?.trim() || null

  const finish = (): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    for (const entry of pending.values()) {
      entry.reject(failure ?? new Error('DSH ACP session closed'))
    }
    pending.clear()
    try {
      child.stdin.end()
    } catch {
      // ignore
    }
    if (child.pid) killProcessTree(child.pid)
  }

  const fail = (error: Error): void => {
    failure ??= error
    finish()
  }

  const write = (message: JsonRpcMessage): void => {
    if (settled) return
    if (message.method) {
      const params = asRecord(message.params)
      const detail =
        message.method === 'session/set_config_option'
          ? ` configId=${String(params?.configId ?? '')} value=${JSON.stringify(params?.value ?? '')}`
          : ''
      log(`[${new Date().toISOString()}] [sent] ${message.method}${detail}\n`)
    }
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, 'utf-8')
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  const request = (method: string, params: unknown): Promise<unknown> => {
    if (settled) {
      return Promise.reject(failure ?? new Error('DSH ACP session closed'))
    }
    const id = nextId++
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      write({ id, method, params })
    })
  }

  const notify = (method: string, params: unknown): void => {
    write({ method, params })
  }

  const reply = (id: number | string, result: unknown): void => {
    write({ id, result })
  }

  const replyError = (id: number | string, code: number, message: string): void => {
    write({ id, error: { code, message } })
  }

  const onAbort = (): void => {
    if (settled) return
    log(`\n[${new Date().toISOString()}] [cancelled] abort signal; sending session/cancel\n`)
    if (child.pid) killProcessTree(child.pid)
    fail(createAbortError('DSH ACP run cancelled'))
  }

  const timer = setTimeout(() => {
    if (settled) return
    log(`\n[${new Date().toISOString()}] [timeout] exceeded ${timeoutMs}ms\n`)
    if (child.pid) killProcessTree(child.pid)
    fail(new Error(`DSH ACP run timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref()
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  child.on('error', (err) => {
    log(`\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
    fail(err)
  })

  child.stderr.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
    stderrTail = (stderrTail + text).slice(-4000)
    log(text)
  })

  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    if (!line.trim()) return
    log(`${line}\n`)
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }

    // 服务端发来的请求：权限一律拒绝（本应用只借 DSH 做推理，不允许它改文件）
    if (message.method && message.id !== undefined && message.id !== null) {
      if (message.method === 'session/request_permission') {
        log(`[${new Date().toISOString()}] [permission] denied by tk-money\n`)
        reply(message.id, { outcome: { outcome: 'cancelled' } })
        return
      }
      replyError(message.id, -32601, `Method not supported by tk-money client: ${message.method}`)
      return
    }

    if (message.id !== undefined && message.id !== null) {
      const entry = pending.get(Number(message.id))
      if (!entry) return
      pending.delete(Number(message.id))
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

    if (message.method === 'session/update') {
      const params = asRecord(message.params)
      const update = asRecord(params?.update)
      if (!update) return
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = asRecord(update.content)
        if (content?.type === 'text' && typeof content.text === 'string') {
          chunks.push(content.text)
        }
      }
    }
  })

  child.on('close', (code, signal) => {
    if (settled) return
    const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' / ')
    fail(
      new Error(
        `DSH ACP closed early (code=${code ?? 'null'} signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`
      )
    )
  })

  try {
    await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      },
      clientInfo: { name: 'tk-money', version: '1' }
    })

    const session = asRecord(
      await request('session/new', { cwd: opts.workDir, mcpServers: [] })
    )
    const sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
    if (!sessionId) {
      throw new Error('DSH ACP session/new did not return a sessionId')
    }

    const configOptions = Array.isArray(session?.configOptions)
      ? (session.configOptions as AcpConfigOption[])
      : []

    const requestedModel = opts.modelOverride?.trim()
    const modelOption = modelOptionOf(configOptions)
    if (requestedModel) {
      const resolvedModel = resolveDshModelValue(requestedModel, modelOption)
      if (modelOption) {
        await request('session/set_config_option', {
          sessionId,
          configId: typeof modelOption.id === 'string' ? modelOption.id : 'model',
          value: resolvedModel.value
        })
      } else {
        const models = asRecord(session?.models)
        if (Array.isArray(models?.availableModels)) {
          await request('session/set_model', { sessionId, modelId: resolvedModel.value })
        } else {
          log(
            `[${new Date().toISOString()}] [model] session did not advertise models; keeping CLI default (requested ${requestedModel})\n`
          )
        }
      }
      modelUsed = resolvedModel.label
    }

    const requestedEffort = opts.effort?.trim()
    if (requestedEffort) {
      const effortOption = effortOptionOf(configOptions)
      const offered = effortOption ? flattenOptions(effortOption.options) : []
      if (effortOption && offered.some((option) => option.value === requestedEffort)) {
        await request('session/set_config_option', {
          sessionId,
          configId: typeof effortOption.id === 'string' ? effortOption.id : 'reasoning_effort',
          value: requestedEffort
        })
      } else {
        // 不同模型支持的档位不同；不支持时退回默认，而不是让整次任务失败
        log(
          `[${new Date().toISOString()}] [effort] ${requestedEffort} not offered${offered.length > 0 ? ` (offered: ${offered.map((option) => option.value).join(', ')})` : ''}; using default\n`
        )
      }
    }

    const promptResult = asRecord(
      await request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: opts.prompt }]
      })
    )
    const stopReason = typeof promptResult?.stopReason === 'string' ? promptResult.stopReason : ''
    if (stopReason === 'cancelled') {
      throw createAbortError('DSH ACP turn cancelled')
    }

    const text = chunks.join('')
    if (!text.trim()) {
      const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' / ')
      throw new Error(
        `DSH ACP returned no agent_message_chunk text${detail ? `: ${detail}` : ''}`
      )
    }

    const durationMs = Date.now() - startedAt
    log(
      `\n[${new Date().toISOString()}] [done] runtime=cli_dsh durationMs=${durationMs} chars=${text.length} stop=${stopReason || 'unknown'}\n`
    )
    return { text, modelUsed, durationMs, rawOutput: text }
  } finally {
    finish()
  }
}
