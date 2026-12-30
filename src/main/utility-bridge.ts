import { randomUUID } from 'node:crypto'
import { utilityProcess, type UtilityProcess } from 'electron'
import type { UtilityRpcRequest, UtilityRpcResponse, UtilityStatusEvent } from '@shared/ipc'
import { redactFailureDetail } from '@shared/chat/engine-failure-copy'

export interface UtilityBridgeOptions {
  utilityPath: string
  dataDir: string
  skillsDir: string
  /** TK-Money 内置 DSH 的暂存根目录（dev 为项目 resources/dsh-runtime，打包后为 resources/dsh-runtime） */
  dshRuntimeDir?: string
  /** ADE 统一提供的 Node 24；共享模式的 DSH runtime 不再携带私有 Node。 */
  dshNodeExecutable?: string
  packagedResources?: string
  requestTimeoutMs?: number
  maxRestarts?: number
  onStatusChange?: (status: UtilityStatusEvent) => void
  /** Utility 主动推送的 Agent 会话事件（不经过 request/response） */
  onAgentSessionEvent?: (record: unknown) => void
  /** Utility 主动推送的 Agent 会话阶段变化（不落库） */
  onAgentSessionStatus?: (record: unknown) => void
  /** D5-E：Utility 主动推送的团队变更提示（仅 projectId/changeSeq/提示，不含正文） */
  onTeamChanged?: (hint: unknown) => void
  /** Utility -> Main request/response (browser harness grant/tool calls). */
  onMainRpc?: (method: string, params: unknown) => Promise<unknown> | unknown
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_RESTARTS = 5
const HEALTHY_RESET_MS = 15_000

export class UtilityBridge {
  private readonly utilityPath: string
  private readonly dataDir: string
  private readonly skillsDir: string
  private readonly dshRuntimeDir?: string
  private readonly dshNodeExecutable?: string
  private readonly packagedResources?: string
  private readonly requestTimeoutMs: number
  private readonly maxRestarts: number
  private readonly onStatusChange?: (status: UtilityStatusEvent) => void
  private readonly onAgentSessionEvent?: (record: unknown) => void
  private readonly onAgentSessionStatus?: (record: unknown) => void
  private readonly onTeamChanged?: (hint: unknown) => void
  private readonly onMainRpc?: (method: string, params: unknown) => Promise<unknown> | unknown

  private child: UtilityProcess | null = null
  private pending = new Map<string, PendingRpc>()
  private disposed = false
  private restartCount = 0
  private restartTimer: NodeJS.Timeout | null = null
  private healthyResetTimer: NodeJS.Timeout | null = null

  constructor(options: UtilityBridgeOptions) {
    this.utilityPath = options.utilityPath
    this.dataDir = options.dataDir
    this.skillsDir = options.skillsDir
    this.dshRuntimeDir = options.dshRuntimeDir
    this.dshNodeExecutable = options.dshNodeExecutable
    this.packagedResources = options.packagedResources
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS
    this.onStatusChange = options.onStatusChange
    this.onAgentSessionEvent = options.onAgentSessionEvent
    this.onAgentSessionStatus = options.onAgentSessionStatus
    this.onTeamChanged = options.onTeamChanged
    this.onMainRpc = options.onMainRpc
  }

  start(): void {
    if (this.disposed || this.child) {
      return
    }

    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }

    this.emitStatus({
      state: 'starting',
      restartCount: this.restartCount,
      maxRestarts: this.maxRestarts
    })

    const proc = utilityProcess.fork(this.utilityPath, [], {
      env: {
        ...process.env,
        ADE_DATA_DIR: this.dataDir,
        ADE_SKILLS_DIR: this.skillsDir,
        ADE_PACKAGED_RESOURCES: this.packagedResources ?? '',
        ...(this.dshRuntimeDir ? { ADE_DSH_RUNTIME_DIR: this.dshRuntimeDir } : {}),
        ...(this.dshNodeExecutable ? { ADE_DSH_NODE_EXECUTABLE: this.dshNodeExecutable } : {})
      },
      serviceName: 'tk-money-utility',
      stdio: 'pipe'
    })

    this.child = proc
    let stderrTail = ''
    proc.stdout?.resume()
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192)
    })

    proc.on('spawn', () => {
      if (this.child !== proc) {
        return
      }
      this.emitStatus({
        state: 'running',
        pid: proc.pid,
        restartCount: this.restartCount,
        maxRestarts: this.maxRestarts
      })

      if (this.healthyResetTimer) {
        clearTimeout(this.healthyResetTimer)
      }
      this.healthyResetTimer = setTimeout(() => {
        if (this.child === proc && !this.disposed) {
          this.restartCount = 0
        }
      }, HEALTHY_RESET_MS)
    })

    proc.on('message', (raw: unknown) => {
      this.handleMessage(raw)
    })

    proc.on('exit', (code: number) => {
      if (this.child !== proc) return
      this.child = null
      if (this.healthyResetTimer) {
        clearTimeout(this.healthyResetTimer)
        this.healthyResetTimer = null
      }

      this.rejectAllPending(new Error(`Utility process exited unexpectedly (code ${code})`))

      if (this.disposed) {
        this.emitStatus({
          state: 'stopped',
          restartCount: this.restartCount,
          maxRestarts: this.maxRestarts,
          lastExitCode: code
        })
        return
      }

      console.warn('[utility] exited unexpectedly', {
        code, stderr: redactFailureDetail(stderrTail, 2000)
      })
      this.scheduleRestart(code)
    })
  }

  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error(`UtilityBridge is disposed (method: ${method})`))
    }

    if (!this.child) {
      if (this.restartCount > this.maxRestarts) {
        return Promise.reject(
          new Error(`Utility process failed after ${this.maxRestarts} restarts (method: ${method})`)
        )
      }
      this.start()
    }

    const proc = this.child
    if (!proc) {
      return Promise.reject(new Error(`Utility process unavailable (method: ${method})`))
    }

    const id = randomUUID()
    const request: UtilityRpcRequest = { id, method, params }
    const effectiveTimeoutMs = timeoutMs ?? this.requestTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Utility RPC timed out after ${effectiveTimeoutMs}ms: ${method}`))
      }, effectiveTimeoutMs)

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })

      try {
        proc.postMessage(request)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true

    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.healthyResetTimer) {
      clearTimeout(this.healthyResetTimer)
      this.healthyResetTimer = null
    }

    this.rejectAllPending(new Error('UtilityBridge disposed'))

    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // Ignore kill errors during shutdown
      }
      this.child = null
    }

    this.emitStatus({
      state: 'stopped',
      restartCount: this.restartCount,
      maxRestarts: this.maxRestarts
    })
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      return
    }
    // Utility 主动推送：会话事件
    if ('type' in raw && (raw as { type?: unknown }).type === 'agent-session-event') {
      this.onAgentSessionEvent?.((raw as { record?: unknown }).record)
      return
    }
    // Utility 主动推送：会话阶段变化
    if ('type' in raw && (raw as { type?: unknown }).type === 'agent-session-status') {
      this.onAgentSessionStatus?.((raw as { record?: unknown }).record)
      return
    }
    if ('type' in raw && (raw as { type?: unknown }).type === 'team-changed') {
      this.onTeamChanged?.((raw as { hint?: unknown }).hint)
      return
    }
    if ('type' in raw && (raw as { type?: unknown }).type === 'main-rpc-request') {
      const request = raw as { id?: unknown; method?: unknown; params?: unknown }
      if (typeof request.id === 'string' && typeof request.method === 'string') {
        void this.handleMainRpc(request.id, request.method, request.params)
      }
      return
    }
    const response = raw as Partial<UtilityRpcResponse>
    if (typeof response.id !== 'string') {
      return
    }

    const entry = this.pending.get(response.id)
    if (!entry) {
      return
    }

    clearTimeout(entry.timer)
    this.pending.delete(response.id)

    if (response.ok) {
      entry.resolve(response.result)
    } else {
      entry.reject(new Error(response.error ?? `Utility RPC error (${entry.method})`))
    }
  }

  private async handleMainRpc(id: string, method: string, params: unknown): Promise<void> {
    const reply = (payload: Record<string, unknown>): void => {
      try {
        this.child?.postMessage({ type: 'main-rpc-response', id, ...payload })
      } catch {
        // Utility restarted while answering: the utility-side timeout will settle the caller.
      }
    }
    if (!this.onMainRpc) {
      reply({ ok: false, error: `Main RPC handler unavailable: ${method}` })
      return
    }
    try {
      const result = await this.onMainRpc(method, params)
      reply({ ok: true, result })
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(error)
      this.pending.delete(id)
    }
  }

  private scheduleRestart(exitCode: number): void {
    this.restartCount += 1

    if (this.restartCount > this.maxRestarts) {
      this.emitStatus({
        state: 'failed',
        restartCount: this.restartCount,
        maxRestarts: this.maxRestarts,
        lastExitCode: exitCode,
        error: `Utility process crashed ${this.maxRestarts} times and will not be restarted automatically.`
      })
      return
    }

    const backoffMs = Math.min(1000 * 2 ** (this.restartCount - 1), 16_000)
    this.emitStatus({
      state: 'restarting',
      restartCount: this.restartCount,
      maxRestarts: this.maxRestarts,
      lastExitCode: exitCode
    })

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.disposed) {
        this.start()
      }
    }, backoffMs)
  }

  private emitStatus(status: UtilityStatusEvent): void {
    try {
      this.onStatusChange?.(status)
    } catch (err) {
      console.error('[utility-bridge] Status listener error:', err)
    }
  }
}
