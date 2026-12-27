import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { buildCliSpawnEnv, type ResolvedCommand } from '../cli-detector'

export interface ProbeExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

export interface ProbeChildHandle {
  child: ChildProcessWithoutNullStreams
  pid: number | null
  exited(): boolean
  exitResult: ProbeExitInfo | null
  exitPromise: Promise<ProbeExitInfo>
  stderrTail(): string
  onLine(cb: (line: string) => void): void
  writeJson(value: unknown): void
  endStdin(): void
  stop(options?: { eofGraceMs?: number; termGraceMs?: number }): Promise<void>
}

export interface SpawnProbeOptions {
  command: ResolvedCommand
  args: string[]
  cwd: string
  extraEnv?: NodeJS.ProcessEnv
}

function signalTree(child: ChildProcessWithoutNullStreams, signal: 'SIGTERM' | 'SIGKILL'): void {
  const pid = child.pid
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid ?? ''), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          shell: false
        })
        killer.on('error', () => undefined)
        killer.unref()
      } catch {
        // fall through to child.kill
      }
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // already exited
    }
    return
  }
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal)
    } catch {
      // group already gone or not leader
    }
  }
  try {
    child.kill(signal)
  } catch {
    // already exited
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

/** 独立短命探测进程的轻量封装：detached 进程组、stderr 尾部保留、幂等优雅回收 */
export function spawnProbeProcess(opts: SpawnProbeOptions): ProbeChildHandle {
  const child = spawn(opts.command.executable, [...opts.command.prefixArgs, ...opts.args], {
    cwd: opts.cwd,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildCliSpawnEnv(opts.command, { ...process.env, ...(opts.extraEnv ?? {}) })
  }) as ChildProcessWithoutNullStreams

  let exited = false
  let exitResult: ProbeExitInfo | null = null
  let stderrTail = ''
  let stopping: Promise<void> | null = null

  const exitPromise = new Promise<ProbeExitInfo>((resolve) => {
    const finish = (info: ProbeExitInfo): void => {
      if (exited) return
      exited = true
      exitResult = info
      resolve(info)
      try {
        rl.close()
      } catch {
        // ignore
      }
    }
    // 用 close 而非 exit：确保 stdout/stderr 缓冲已全部读完再结算 stdout 型探测
    child.once('close', (code, signal) => finish({ code, signal }))
    child.once('error', (error) => finish({ code: null, signal: null, error }))
  })
  // 调用方可能只关心探测结果；exitPromise 自身不 reject
  exitPromise.catch(() => undefined)

  child.on('error', () => undefined)
  child.stdin?.on('error', () => undefined)
  child.stdout.setEncoding('utf-8')
  child.stderr.setEncoding('utf-8')
  child.stderr.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-8000)
  })
  child.stderr.resume()

  const rl: Interface = createInterface({ input: child.stdout })
  const lineListeners = new Set<(line: string) => void>()
  rl.on('line', (line) => {
    for (const cb of lineListeners) {
      try {
        cb(line)
      } catch {
        // listener errors handled by caller's parser/probe logic
      }
    }
  })

  const handle: ProbeChildHandle = {
    child,
    pid: child.pid ?? null,
    exited: () => exited,
    get exitResult() {
      return exitResult
    },
    exitPromise,
    stderrTail: () => stderrTail,
    onLine: (cb) => {
      lineListeners.add(cb)
    },
    writeJson: (value) => {
      if (exited || !child.stdin || child.stdin.writableEnded || child.stdin.destroyed) {
        throw new Error('探测子进程 stdin 已关闭')
      }
      child.stdin.write(`${JSON.stringify(value)}\n`, 'utf-8')
    },
    endStdin: () => {
      try {
        if (child.stdin && !child.stdin.writableEnded && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // ignore
      }
    },
    stop: (stopOpts) => {
      if (stopping) return stopping
      stopping = (async () => {
        handle.endStdin()
        if (!exited && (stopOpts?.eofGraceMs ?? 0) > 0) {
          await Promise.race([exitPromise, delay(stopOpts?.eofGraceMs ?? 0)])
        }
        if (!exited) {
          signalTree(child, 'SIGTERM')
          await Promise.race([exitPromise, delay(stopOpts?.termGraceMs ?? 800)])
        }
        if (!exited) {
          signalTree(child, 'SIGKILL')
          await Promise.race([exitPromise, delay(1500)])
        }
        lineListeners.clear()
        try {
          rl.close()
        } catch {
          // ignore
        }
      })()
      return stopping
    }
  }

  // 父进程退出时兜底清理，避免孤儿 app-server 残留
  return handle
}

export function clampProbeTimeout(
  timeoutMs: number | undefined,
  fallbackMs: number,
  maxMs = 22_000
): number {
  const raw = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : fallbackMs
  return Math.min(Math.max(50, raw), maxMs)
}

export function abortReasonError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' && reason ? reason : '模型探测已取消')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/** 轻量换行分隔 JSON-RPC 客户端：只支持请求/通知与有界服务端请求拒绝，随子进程退出统一拒绝挂起请求 */
export class ProbeJsonRpcClient {
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private failure: Error | null = null

  constructor(
    private handle: ProbeChildHandle,
    options?: {
      onNotification?: (message: Record<string, unknown>) => void
      onServerRequest?: (method: string, params: unknown) => unknown
    }
  ) {
    handle.onLine((line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let msg: unknown
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      if (!isRecord(msg)) return
      if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
        // Agent 主动发起的请求（权限/文件等）：探测不执行任何工具，默认回 JSON-RPC 方法不支持
        const id = msg.id as number | string
        try {
          if (options?.onServerRequest) {
            const result = options.onServerRequest(msg.method, msg.params)
            handle.writeJson({ jsonrpc: '2.0', id, result: result ?? {} })
          } else {
            handle.writeJson({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Method not supported in model probe: ${msg.method}` }
            })
          }
        } catch {
          // stdin closed
        }
        return
      }
      if (typeof msg.method === 'string') {
        options?.onNotification?.(msg)
        return
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        if (isRecord(msg.error)) {
          const code = typeof msg.error.code === 'number' ? ` (${msg.error.code})` : ''
          const detail = nonEmptyText(msg.error.message) ?? JSON.stringify(msg.error)
          entry.reject(new Error(`${entry.method} 失败${code}: ${detail}`))
        } else {
          entry.resolve(msg.result)
        }
      }
    })

    handle.exitPromise.then((info) => {
      const tail = handle.stderrTail().trim().split(/\r?\n/).slice(-2).join(' / ').slice(0, 400)
      const reason =
        this.failure ??
        info.error ??
        new Error(
          `探测子进程提前退出（code=${info.code ?? 'null'} signal=${info.signal ?? 'null'}）${tail ? `: ${tail}` : ''}`
        )
      this.failAll(reason)
    })
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.handle.exited()) return Promise.reject(new Error('探测子进程已退出'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject })
      try {
        this.handle.writeJson({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {})
        })
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.handle.exited()) return
    try {
      this.handle.writeJson({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {})
      })
    } catch {
      // stdin already closed
    }
  }

  failAll(error: Error): void {
    if (this.failure) return
    this.failure = error
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) entry.reject(error)
  }
}

export async function withProbeTimeout<T>(
  run: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  let onAbort: (() => void) | null = null
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
    timer.unref()
    if (signal) {
      if (signal.aborted) {
        reject(abortReasonError(signal.reason))
        return
      }
      onAbort = () => reject(abortReasonError(signal.reason))
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  try {
    if (signal?.aborted) throw abortReasonError(signal.reason)
    return await Promise.race([run(), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}
