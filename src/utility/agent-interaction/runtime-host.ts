import type { AgentInteractionEvent, AgentInteractionMcpHandshakeParams } from '../../shared/agent-interaction-contracts'
import { AgentInteractionClient } from './client'
import {
  AgentInteractionProcessManager,
  type AgentInteractionProcessManagerOptions
} from './process-manager'
import {
  AgentInteractionSessionDriver,
  AgentInteractionSessionHub,
  type AgentInteractionSessionHubHooks,
  type AgentInteractionSessionDriverOptions
} from './session-driver'

export interface AgentInteractionRuntimeHostProcessManager {
  readonly client: AgentInteractionClient
  start(): Promise<unknown>
  stop(): Promise<void>
}

export type AgentInteractionRuntimeHostDriverOptions = Omit<AgentInteractionSessionDriverOptions, 'client'> & {
  client?: AgentInteractionClient
}

export interface AgentInteractionRuntimeHostOptions {
  persistDurableEvent?: AgentInteractionSessionHubHooks['persistDurableEvent']
  processManagerOptions?: AgentInteractionProcessManagerOptions
  createProcessManager?: (options: AgentInteractionProcessManagerOptions) => AgentInteractionRuntimeHostProcessManager
  onMcpHandshake?: (mcpSessionId: string, params: AgentInteractionMcpHandshakeParams) => Promise<unknown> | unknown
  onLiveEvent?: (event: AgentInteractionEvent) => void
  onDurableEvent?: (event: AgentInteractionEvent) => void
}

/**
 * 宿主侧共享 sidecar 生命周期管理器：每个 Electron 数据根（或测试 key）一个实例。
 *
 * - `start()` / `getClient()` 懒启动且并发幂等（内部缓存同一个 `startPromise`，只 spawn 一次）。
 * - 一个共享 `AgentInteractionSessionHub` 统一安装 `onEventAppend` / `onApproval` / `onMcpHandshake`，
 *   多个驱动通过本 host 创建时共用该 hub，互不覆盖 client handler。
 * - MCP 映射：`protocolSessionId -> mcpSessionId`；sidecar 发来 `host/mcp/handshake` 时按协议会话 id
 *   查出宿主 MCP 会话 id 后交给 `onMcpHandshake` 回调；未绑定或没有回调时返回 `null`。
 * - 生命周期与引用计数：新建实例初始引用计数为 1；`retain()` +1，`release()` -1 并在归零时调用 `stop()`。
 *   `stop()` 无条件停止底层 `ProcessManager` 且幂等（可重复/并发调用）。`stop()` 不删除 key 注册表项，
 *   停止后再次 `getClient()` 会重新拉起 sidecar。
 * - 退出责任：utility 进程退出或所属服务 dispose 时由拥有者调用 `stop()`（共享 key 的最后一个使用者通过
 *   `release()` 触发，或统一在 shutdown 阶段对所有实例调用 `stopAllShared()`）。
 */
export class AgentInteractionRuntimeHost {
  private static readonly sharedByKey = new Map<string, AgentInteractionRuntimeHost>()

  static forKey(key: string, options: AgentInteractionRuntimeHostOptions = {}): AgentInteractionRuntimeHost {
    const existing = this.sharedByKey.get(key)
    if (existing) return existing
    const created = new AgentInteractionRuntimeHost(options)
    this.sharedByKey.set(key, created)
    return created
  }

  static peekShared(key: string): AgentInteractionRuntimeHost | undefined {
    return this.sharedByKey.get(key)
  }

  static async stopAllShared(): Promise<void> {
    const hosts = Array.from(this.sharedByKey.values())
    await Promise.all(hosts.map((host) => host.stop()))
  }

  private readonly persistDurableEvent: AgentInteractionRuntimeHostOptions['persistDurableEvent']
  private readonly processManagerOptions: AgentInteractionProcessManagerOptions
  private readonly createProcessManagerFn?: (options: AgentInteractionProcessManagerOptions) => AgentInteractionRuntimeHostProcessManager
  private readonly onLiveEventHook?: (event: AgentInteractionEvent) => void
  private readonly onDurableEventHook?: (event: AgentInteractionEvent) => void
  private mcpHandshakeHandler?: (mcpSessionId: string, params: AgentInteractionMcpHandshakeParams) => Promise<unknown> | unknown

  private processManager: AgentInteractionRuntimeHostProcessManager | null = null
  private clientInstance: AgentInteractionClient | null = null
  private hub: AgentInteractionSessionHub | null = null
  private startPromise: Promise<AgentInteractionClient> | null = null
  private stopPromise: Promise<void> | null = null
  private refCount = 1
  private readonly mcpSessionIdByProtocolSessionId = new Map<string, string>()

  constructor(options: AgentInteractionRuntimeHostOptions = {}) {
    this.persistDurableEvent = options.persistDurableEvent
    this.processManagerOptions = options.processManagerOptions ?? {}
    this.createProcessManagerFn = options.createProcessManager
    this.mcpHandshakeHandler = options.onMcpHandshake
    this.onLiveEventHook = options.onLiveEvent
    this.onDurableEventHook = options.onDurableEvent
  }

  setMcpHandshakeHandler(handler: ((mcpSessionId: string, params: AgentInteractionMcpHandshakeParams) => Promise<unknown> | unknown) | undefined): void {
    this.mcpHandshakeHandler = handler
  }

  retain(): this {
    this.refCount += 1
    return this
  }

  get referenceCount(): number {
    return this.refCount
  }

  async release(): Promise<void> {
    if (this.refCount <= 0) return
    this.refCount -= 1
    if (this.refCount === 0) await this.stop()
  }

  start(): Promise<AgentInteractionClient> {
    if (this.stopPromise) return this.stopPromise.then(() => this.start())
    if (this.clientInstance && !this.clientInstance.isClosed && this.hub) {
      return Promise.resolve(this.clientInstance)
    }
    if (this.startPromise) return this.startPromise

    const promise = (async (): Promise<AgentInteractionClient> => {
      if (this.processManager) {
        const stale = this.processManager
        this.clientInstance = null
        this.hub = null
        this.mcpSessionIdByProtocolSessionId.clear()
        await stale.stop()
      }
      const pm = this.createProcessManager()
      this.processManager = pm
      await pm.start()
      const client = pm.client
      if (client.isClosed) throw new Error('sidecar closed during startup')
      const hub = new AgentInteractionSessionHub(client, {
        persistDurableEvent: this.persistDurableEvent,
        onRelease: (id) => {
          if (this.clientInstance === client) this.unbindMcpSession(id)
        },
        onDisconnect: () => {
          if (this.clientInstance === client) this.mcpSessionIdByProtocolSessionId.clear()
        },
        ...(this.onLiveEventHook ? { onLiveEvent: this.onLiveEventHook } : {}),
        ...(this.onDurableEventHook ? { onDurableEvent: this.onDurableEventHook } : {}),
        onMcpHandshake: (params) => this.clientInstance === client && !client.isClosed ? this.handleMcpHandshake(params) : Promise.resolve(null)
      })
      this.clientInstance = client
      this.hub = hub
      return client
    })()

    const tracked = promise.finally(() => {
      if (this.startPromise === tracked) this.startPromise = null
    })
    this.startPromise = tracked
    return tracked
  }

  getClient(): Promise<AgentInteractionClient> {
    return this.start()
  }

  async createDriver(opts: AgentInteractionRuntimeHostDriverOptions): Promise<AgentInteractionSessionDriver> {
    const client = await this.start()
    const hub = this.hub
    if (!hub || client !== this.clientInstance || client.isClosed || this.stopPromise) throw new Error('agent-interaction runtime host hub not initialized')
    const { client: _ignored, ...rest } = opts
    const driver = new AgentInteractionSessionDriver({ ...rest, client }, hub)
    if (opts.mcpSessionId) this.bindMcpSession(opts.hostSessionId, opts.mcpSessionId)
    return driver
  }

  bindMcpSession(protocolSessionId: string, mcpSessionId: string): void {
    if (!protocolSessionId || !mcpSessionId) return
    this.mcpSessionIdByProtocolSessionId.set(protocolSessionId, mcpSessionId)
  }

  unbindMcpSession(protocolSessionId: string): void {
    this.mcpSessionIdByProtocolSessionId.delete(protocolSessionId)
  }

  getBoundMcpSessionId(protocolSessionId: string): string | undefined {
    return this.mcpSessionIdByProtocolSessionId.get(protocolSessionId)
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const promise = (async (): Promise<void> => {
      const inFlightStart = this.startPromise
      if (inFlightStart) await inFlightStart.catch(() => undefined)
      const pm = this.processManager
      this.clientInstance = null
      this.hub = null
      this.startPromise = null
      this.processManager = null
      this.refCount = 0
      this.mcpSessionIdByProtocolSessionId.clear()
      if (pm) await pm.stop()
    })()
    this.stopPromise = promise.finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  private createProcessManager(): AgentInteractionRuntimeHostProcessManager {
    if (this.createProcessManagerFn) return this.createProcessManagerFn(this.processManagerOptions)
    return new AgentInteractionProcessManager(this.processManagerOptions)
  }

  private async handleMcpHandshake(params: AgentInteractionMcpHandshakeParams): Promise<unknown> {
    const handler = this.mcpHandshakeHandler
    if (!handler) return null
    const mcpSessionId = this.mcpSessionIdByProtocolSessionId.get(params.sessionId)
    if (!mcpSessionId) return null
    return handler(mcpSessionId, params)
  }
}
