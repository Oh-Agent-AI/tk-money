import type { AgentSessionHandle } from './session-handle'

export interface ManagedDshSession {
  key: string
  session: AgentSessionHandle
  lastUsedAt: number
}

interface Entry extends ManagedDshSession {
  timer: NodeJS.Timeout
}

/**
 * 驻留会话的默认空闲时限（2026-12-19 从 10 分钟放宽到 30 分钟；macOS x64 / codex-cli 0.178.0 实测）：
 * 会话空闲 4 分钟后仍然全热（首字约 1 秒、提示词缓存几乎全中），而被回收后重建是冷回合
 * （Codex 首字 4.3–5.6 秒；内置 DSH 仅握手就要 2.0–3.7 秒），临时线程回收即丢上下文；
 * 常驻成本很低（空闲的 Codex app-server 约 83MB，内置 DSH ACP 约 130–220MB）。
 * 与 Orca 的默认空闲停止、T3 Code 对不可续接运行时的档位一致。
 */
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000

/**
 * 按 key 复用会话（DSH 常驻 ACP 进程，或 zcode/mcode 的 resume 型适配器）。
 *
 * key 由调用方决定（建议 `projectId:agentRole:runtimeId`）。
 * 空闲超过 idleTimeoutMs 就关闭并移出表；下次 acquire 重新建会话。
 * 这里不做持久化：native session id 的落库由上层负责。
 */
export class DshSessionManager {
  private readonly entries = new Map<string, Entry>()
  /** 正在创建中的会话：同一个 key 并发 acquire 共用这一次创建，不会建出两个进程 */
  private readonly creating = new Map<string, Promise<AgentSessionHandle>>()

  constructor(
    private readonly idleTimeoutMs = DEFAULT_SESSION_IDLE_TIMEOUT_MS,
    private readonly now: () => number = Date.now,
    /** 返回 true 的 key 不闲收（2026-12-14 审查 P1）：回合进行中、等审批、起名旁路中的会话不能被收走 */
    private readonly isBusy: (key: string) => boolean = () => false
  ) {}

  /**
   * 取已有会话；没有则用 create 建一个（create 负责 start）。
   * 返回值一定是已启动的会话。
   */
  async acquire(key: string, create: () => Promise<AgentSessionHandle>): Promise<AgentSessionHandle> {
    const existing = this.entries.get(key)
    if (existing && !existing.session.isClosed) {
      this.touch(existing)
      return existing.session
    }
    if (existing) {
      this.drop(key)
    }
    const inFlight = this.creating.get(key)
    if (inFlight) return inFlight
    const pending = this.createEntry(key, create).finally(() => {
      this.creating.delete(key)
    })
    this.creating.set(key, pending)
    return pending
  }

  private async createEntry(
    key: string,
    create: () => Promise<AgentSessionHandle>
  ): Promise<AgentSessionHandle> {
    const session = await create()
    const entry: Entry = {
      key,
      session,
      lastUsedAt: this.now(),
      timer: this.idleTimer(key)
    }
    this.entries.set(key, entry)
    return session
  }

  get(key: string): AgentSessionHandle | null {
    const entry = this.entries.get(key)
    if (!entry || entry.session.isClosed) return null
    this.touch(entry)
    return entry.session
  }

  list(): ManagedDshSession[] {
    return [...this.entries.values()].map(({ key, session, lastUsedAt }) => ({
      key,
      session,
      lastUsedAt
    }))
  }

  close(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.drop(key)
    // 原生 closeSession 已回收过的句柄不重复 close，避免重复 kill/计数
    if (!entry.session.isClosed) entry.session.close()
  }

  closeAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.close(key)
    }
  }

  /** 关闭并等待子进程退出（Windows 上进程退出滞后于 kill） */
  async closeAllAndWait(timeoutMs = 3_000): Promise<void> {
    const sessions = [...this.entries.values()].map((entry) => entry.session)
    this.closeAll()
    await Promise.all(sessions.map((session) => session.waitForExit(timeoutMs)))
  }

  private touch(entry: Entry): void {
    entry.lastUsedAt = this.now()
    entry.timer.refresh()
  }

  private idleTimer(key: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const entry = this.entries.get(key)
      if (!entry) return
      // 忙的会话（回合进行中、等审批、旁路中）不收：刷新计时器，等下一个周期再看
      if (this.isBusy(key)) {
        entry.timer.refresh()
        return
      }
      this.entries.delete(key)
      entry.session.close()
    }, this.idleTimeoutMs)
    timer.unref()
    return timer
  }

  private drop(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    this.entries.delete(key)
  }
}
