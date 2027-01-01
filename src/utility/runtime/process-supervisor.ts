import { spawnSync, type ChildProcess } from 'node:child_process'
import {
  captureProcessTreeAsync,
  isProcessAlive,
  isProcessTreeExited,
  killProcessTree,
  mergeProcessTreeSnapshots,
  type ProcessTreeSnapshot
} from './run-controller'
import type { AgentStopResult } from '../agent-session/stop-result'

/**
 * 常驻会话子进程统一 supervisor（V0.2 P5，§5 原则 7：进程治理克制，只用于常驻驱动，不碰一次性车道）。
 *
 * 主 Agent 后续在 3 个会话驱动中的最小接入（P4 合并后）：
 *   // start() 里 this.child = spawn(...) 之后：
 *   this.supervisor = createSessionProcessSupervisor(this.child, { label: 'CodexAppServer' })
 *   this.supervisor.attachExitCleanup()
 *   // 异步 stopOwnedProcess()/stop() 里（替代手工 killProcessTree + 裸 setTimeout 强杀）：
 *   const verdict = await this.supervisor!.stop('stopOwnedProcess')
 *   const stopResult = supervisorVerdictToAgentStopResult(verdict)
 *
 * 注意：detached（POSIX 独立进程组）或带 pid 的 child 均可包装；非 detached 子进程退化为按组尝试 + 逐个补发信号。
 */

export type ProcessSupervisorOutcome = 'cancelled' | 'timeout' | 'unknown'

/**
 * 停止确认里的进程表枚举预算（毫秒）。
 * Windows 上枚举靠 powershell + CIM：本机空闲实测约 1.3s，机器繁忙时 2.6~3.4s 起；
 * 预算给不够就会把「其实已清空」判成 unknown（treeCleared=null），宿主只能阻断释放与重派。
 * 单次最多 5s，但必须同时受绝对停止/确认截止时间约束。
 */
const TREE_CAPTURE_TIMEOUT_MS = 5_000
const DEFAULT_CONFIRM_TIMEOUT_MS = process.platform === 'win32' ? TREE_CAPTURE_TIMEOUT_MS : 2_000

function remainingMs(deadline: number): number {
  return Math.max(0, Math.floor(deadline - performance.now()))
}

function boundedDuration(ms: number): number {
  return Number.isFinite(ms) ? Math.max(0, ms) : 0
}

export interface ProcessSupervisorVerdict {
  rootExited: boolean
  /** true = 已核实进程树清空；false = 确认仍有成员存活；null = 无法可靠核对（绝不谎报 true） */
  treeCleared: boolean | null
  outcome: ProcessSupervisorOutcome
  detail: string
  exitCode: number | null
  signalCode: NodeJS.Signals | null
}

export interface ProcessSupervisorOptions {
  label?: string
  /** SIGTERM 宽限期（毫秒），默认 2000 */
  gracefulMs?: number
  /** SIGKILL 后等待/确认的默认上限（毫秒），默认 Windows 5000 / POSIX 2000 */
  sigkillWaitMs?: number
  /** SIGKILL 后整棵进程树与根进程退出确认上限（含枚举，毫秒）；提供时覆盖 sigkillWaitMs */
  exitWaitMs?: number
  /** 自定义硬杀（SIGKILL 阶段）进程树函数；不传时用默认进程组/进程树强杀 */
  killTree?: (pid: number) => void | Promise<void>
  /** 测试/特殊驱动注入的分信号杀树函数；优先于默认 SIGTERM 实现 */
  signalTree?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void | Promise<void>
  /** stop 开始时先结束子进程 stdin（EOF）：true 调 child.stdin.end()，函数自定义，false 跳过；默认 true */
  endStdin?: boolean | (() => void)
}

export interface ProcessSupervisorStopOptions {
  /** 整个停止过程绝对期限（含快照/宽限/确认）。省略时为快照预算 + gracefulMs + exitWaitMs。 */
  timeoutMs?: number
  /** 若调用方已经尝试关闭，传递此前快照；显式 null 表明无可信的前置快照。 */
  priorSnapshot?: ProcessTreeSnapshot | null
}

export interface SessionProcessSupervisor {
  readonly pid: number | undefined
  /** 幂等：多次调用返回同一个 Promise 引用；首次调用确定预算。 */
  stop(reason?: string, options?: ProcessSupervisorStopOptions): Promise<ProcessSupervisorVerdict>
  /** 宿主 stdin EOF / 失去宿主输入兜底：结束子进程输入并执行有界停止 */
  handleOwnerStdinEnd(): Promise<ProcessSupervisorVerdict>
  /**
   * 挂接宿主退出清理：宿主 'exit' 时只做同步 SIGKILL（绝不发异步 kill 当保证）；
   * SIGTERM/SIGINT 时先同步杀子进程树，再移除自身监听并重发原信号保留宿主默认退出语义。
   * 子进程退出或 dispose() 时自动摘除全部宿主监听；返回手动摘除函数。
   */
  attachExitCleanup(): () => void
  /** 轮询宿主 PID 存活与 POSIX 孤儿化（ppid 变 1），宿主死亡时自动触发 stop；定时器 unref 且随退出/dispose 清理 */
  watchParentLiveness(options?: { intervalMs?: number; parentPid?: number }): () => void
  verdict(): ProcessSupervisorVerdict
  /** 只释放 supervisor 的定时器与监听器，不代替 stop() 杀进程；可重复调用 */
  dispose(): void
}

/** 同步强杀进程组（供宿主 'exit' 事件等只能同步执行的上下文使用） */
export function killProcessGroupSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2_000
      })
    } catch {
      // best effort during host exit
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // 非组长时下面按 PID 补发
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already exited
  }
}

function isPosixGroupAlive(pgid: number): boolean | null {
  if (process.platform === 'win32') return null
  if (!Number.isInteger(pgid) || pgid <= 0) return null
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

class DefaultProcessSupervisor implements SessionProcessSupervisor {
  readonly pid: number | undefined
  private readonly child: ChildProcess
  private readonly label: string
  private readonly gracefulMs: number
  private readonly exitWaitMs: number
  private readonly options: ProcessSupervisorOptions
  private readonly timers = new Set<NodeJS.Timeout>()
  private readonly livenessCleanups = new Set<() => void>()
  private exitCleanupDetach: (() => void) | null = null
  private stopPromise: Promise<ProcessSupervisorVerdict> | null = null
  private lastVerdict: ProcessSupervisorVerdict | null = null
  private rootExited: boolean
  private exitCode: number | null
  private signalCode: NodeJS.Signals | null
  private disposed = false
  private preSnapshot: ProcessTreeSnapshot | null = null
  private readonly extraPids = new Set<number>()

  constructor(child: ChildProcess, options: ProcessSupervisorOptions = {}) {
    this.child = child
    this.options = options
    this.pid = child.pid
    this.label = options.label ?? 'session-process'
    this.gracefulMs = boundedDuration(options.gracefulMs ?? 2_000)
    this.exitWaitMs = boundedDuration(
      options.exitWaitMs ?? options.sigkillWaitMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    )
    this.rootExited = child.exitCode !== null || child.signalCode !== null
    this.exitCode = child.exitCode
    this.signalCode = child.signalCode

    child.on('exit', this.onChildExit)
    child.once('error', this.onChildError)
  }

  private readonly onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.rootExited = true
    this.exitCode = code
    this.signalCode = signal
    // 进程已退出：宿主退出钩子和 owner-death 轮询不再需要常驻
    this.clearLivenessWatchers()
    this.detachExitCleanupHooks()
  }

  private readonly onChildError = (): void => {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      this.rootExited = true
      this.exitCode = this.child.exitCode
      this.signalCode = this.child.signalCode
    }
  }

  private refreshExitState(): boolean {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      this.rootExited = true
      this.exitCode = this.child.exitCode
      this.signalCode = this.child.signalCode
    }
    return this.rootExited
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        resolve()
      }, ms)
      this.timers.add(timer)
    })
  }

  private clearAllTimers(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  private clearLivenessWatchers(): void {
    for (const stop of [...this.livenessCleanups]) stop()
    this.livenessCleanups.clear()
  }

  private detachExitCleanupHooks(): void {
    if (this.exitCleanupDetach) {
      const detach = this.exitCleanupDetach
      this.exitCleanupDetach = null
      detach()
    }
  }

  private endChildStdin(): void {
    const mode = this.options.endStdin
    if (mode === false) return
    try {
      if (typeof mode === 'function') {
        mode()
      } else if (this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable) {
        this.child.stdin.end()
      }
    } catch {
      // 子进程可能已退出或 stdin 已关闭
    }
  }

  private async signalTermStage(): Promise<void> {
    if (!this.pid) {
      try {
        this.child.kill('SIGTERM')
      } catch {
        // ignore
      }
      return
    }
    if (this.options.signalTree) {
      await this.options.signalTree(this.pid, 'SIGTERM')
      return
    }
    if (this.options.killTree) {
      try {
        this.child.kill('SIGTERM')
      } catch {
        // ignore
      }
      return
    }
    if (process.platform === 'win32') {
      const roster = killProcessTree(this.pid)
      for (const memberPid of roster) this.extraPids.add(memberPid)
      return
    }
    // 前置快照已经有界枚举过；不要再通过同步 killProcessTree 枚举一次，突破停止期限。
    try {
      process.kill(-this.pid, 'SIGTERM')
    } catch {
      // 根不是独立组长时，逐个回收已知成员。
    }
    for (const memberPid of new Set([this.pid, ...(this.preSnapshot?.pids ?? [])])) {
      this.extraPids.add(memberPid)
      try {
        process.kill(memberPid, 'SIGTERM')
      } catch {
        // 已退出
      }
    }
  }

  private async signalKillStage(): Promise<void> {
    if (this.pid && this.options.signalTree) {
      await this.options.signalTree(this.pid, 'SIGKILL')
      return
    }
    if (this.pid && this.options.killTree) {
      await this.options.killTree(this.pid)
      return
    }
    if (this.pid) {
      this.killDefaultHard(this.pid)
      return
    }
    try {
      this.child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }

  private killDefaultHard(pid: number): void {
    if (process.platform === 'win32') {
      killProcessTree(pid)
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // 根不是组长时按已知 PID 逐个补发
      }
      for (const p of new Set([pid, ...this.extraPids, ...(this.preSnapshot?.pids ?? [])])) {
        try {
          process.kill(p, 'SIGKILL')
        } catch {
          // 已退出
        }
      }
    }
    try {
      this.child.kill('SIGKILL')
    } catch {
      // 已退出
    }
  }

  /** 同步快速看是否还有已知成员/同组进程活着（决定是否值得进入 SIGKILL 阶段） */
  private anyKnownTreeMemberAlive(): boolean {
    if (isPosixGroupAlive(this.pid ?? 0) === true) return true
    const candidates = new Set([...(this.preSnapshot?.pids ?? []), ...this.extraPids])
    for (const p of candidates) {
      if (isProcessAlive(p)) return true
    }
    return false
  }

  /** 期限到即丢弃迟到证据，并中止枚举；异步测试/特殊驱动即使挂起也不能拖长停止。 */
  private async awaitWithin<T>(
    deadline: number,
    work: (signal: AbortSignal) => Promise<T>
  ): Promise<T | null> {
    const budget = remainingMs(deadline)
    if (budget === 0) return null
    const abort = new AbortController()
    let timer: NodeJS.Timeout | undefined
    try {
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          abort.abort()
          resolve(null)
        }, budget)
      })
      // work 可能返回迟到的成功；即便事件循环拥塞令 timer 还未被执行，也不接受超期结果。
      const result = await Promise.race([work(abort.signal), timedOut])
      if (remainingMs(deadline) === 0) {
        abort.abort()
        return null
      }
      return result
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async captureWithin(deadline: number): Promise<ProcessTreeSnapshot | null> {
    if (!this.pid) return null
    const captureDeadline = Math.min(deadline, performance.now() + TREE_CAPTURE_TIMEOUT_MS)
    const timeoutMs = remainingMs(captureDeadline)
    if (timeoutMs === 0) return null
    try {
      return await this.awaitWithin(captureDeadline, (signal) =>
        captureProcessTreeAsync(this.pid!, { timeoutMs, signal })
      )
    } catch {
      return null
    }
  }

  private async verifyTreeCleared(deadline: number, requirePreSnapshot: boolean): Promise<boolean | null> {
    const pid = this.pid
    if (!pid) return null
    // 枚举和后续轮询共享同一个绝对截止点，不能在枚举之后重新开始剩余等待。
    const fresh = await this.captureWithin(deadline)
    if (!fresh || !fresh.complete) return this.anyKnownTreeMemberAlive() ? false : null
    for (const p of this.extraPids) {
      if (!fresh.pids.includes(p)) fresh.pids.push(p)
    }
    const merged = mergeProcessTreeSnapshots(this.preSnapshot, fresh) ?? fresh
    const anyAlive = (): boolean =>
      isPosixGroupAlive(pid) === true || merged.pids.some((p) => isProcessAlive(p))

    while (remainingMs(deadline) > 0 && anyAlive()) {
      await this.sleep(Math.min(25, remainingMs(deadline)))
    }
    if (anyAlive()) return false
    // 前置快照缺失时可能漏掉已换组的后代；后置快照不能弥补该证据缺口。
    if (remainingMs(deadline) === 0 || (requirePreSnapshot && !this.preSnapshot?.complete)) return null
    return isProcessTreeExited(merged) ? true : null
  }

  stop(reason = 'unspecified', options: ProcessSupervisorStopOptions = {}): Promise<ProcessSupervisorVerdict> {
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = this.runStop(reason, options).then(
      (verdict) => {
        this.lastVerdict = verdict
        return verdict
      },
      (error) => {
        // 兜底绝不 reject 主停止路径为未处理异常：超时也以判决返回
        const fallback = this.buildFallbackVerdict(error, reason)
        this.lastVerdict = fallback
        return fallback
      }
    )
    return this.stopPromise
  }

  private buildFallbackVerdict(error: unknown, reason: string): ProcessSupervisorVerdict {
    const rootExited = this.refreshExitState()
    const msg = error instanceof Error ? error.message : String(error)
    return {
      rootExited,
      treeCleared: null,
      outcome: rootExited ? 'unknown' : 'timeout',
      detail: `${this.label} 停止确认过程异常（reason=${reason}）：${msg}`,
      exitCode: this.exitCode,
      signalCode: this.signalCode
    }
  }

  private async runStop(reason: string, options: ProcessSupervisorStopOptions): Promise<ProcessSupervisorVerdict> {
    const startedAt = performance.now()
    const totalMs = boundedDuration(options.timeoutMs ?? (TREE_CAPTURE_TIMEOUT_MS + this.gracefulMs + this.exitWaitMs))
    const deadline = startedAt + totalMs
    const alreadyExited = this.refreshExitState()
    const requirePreSnapshot = !alreadyExited || options.priorSnapshot !== undefined
    this.preSnapshot = options.priorSnapshot && options.priorSnapshot.rootPid === this.pid ? options.priorSnapshot : null

    if (!alreadyExited) {
      // 显式短预算时预留至少一半给发信号和确认，不允许前置枚举耗光全部预算。
      const captured = await this.captureWithin(Math.min(deadline, startedAt + totalMs / 2))
      this.preSnapshot = mergeProcessTreeSnapshots(this.preSnapshot, captured)
      if (this.preSnapshot && !captured?.complete) this.preSnapshot.complete = false
      this.endChildStdin()
      await this.awaitWithin(deadline, () => this.signalTermStage())
    }

    // SIGTERM 宽限从发完信号开始计，不被前置快照吞掉。但任何阶段不得突破总截止点。
    const graceDeadline = Math.min(deadline, performance.now() + this.gracefulMs)
    while (remainingMs(graceDeadline) > 0) {
      if (this.refreshExitState() && !this.anyKnownTreeMemberAlive()) break
      await this.sleep(Math.min(20, remainingMs(graceDeadline)))
    }

    let escalated = false
    const needKill = !this.refreshExitState() || this.anyKnownTreeMemberAlive()
    if (needKill && remainingMs(deadline) > 0) {
      escalated = true
      await this.awaitWithin(deadline, () => this.signalKillStage())
    }

    // 先枚举，再轮询本次快照和已知成员；确认预算包含两者。
    const confirmDeadline = Math.min(deadline, performance.now() + this.exitWaitMs)
    let treeCleared = await this.verifyTreeCleared(confirmDeadline, requirePreSnapshot)
    const rootExited = this.refreshExitState()
    if (treeCleared === true && remainingMs(confirmDeadline) === 0) treeCleared = null
    this.clearAllTimers()

    const suffix = `reason=${reason}，耗时 ${Math.round(performance.now() - startedAt)}ms，总预算 ${totalMs}ms${escalated ? '，已升级 SIGKILL' : '，未需 SIGKILL'}`
    let outcome: ProcessSupervisorOutcome
    let detail: string
    if (!rootExited) {
      outcome = 'timeout'
      detail = `${this.label} 在 SIGTERM/SIGKILL 后仍未确认根进程退出（exitWaitMs=${this.exitWaitMs}，${suffix}）`
    } else if (treeCleared === true) {
      outcome = 'cancelled'
      detail = `${this.label} 根进程已退出且进程树已确认清空（code=${this.exitCode ?? 'null'} signal=${this.signalCode ?? 'null'}，${suffix}）`
    } else if (treeCleared === false) {
      outcome = 'timeout'
      detail = `${this.label} 根进程已退出，但仍有后代/同组进程在强杀后存活（${suffix}）`
    } else {
      outcome = 'unknown'
      detail = `${this.label} 根进程已退出，但无法可靠核对进程树是否清空（${suffix}）`
    }

    const verdict: ProcessSupervisorVerdict = {
      rootExited,
      treeCleared,
      outcome,
      detail,
      exitCode: this.exitCode,
      signalCode: this.signalCode
    }
    this.lastVerdict = verdict
    return verdict
  }

  handleOwnerStdinEnd(): Promise<ProcessSupervisorVerdict> {
    return this.stop('owner stdin EOF')
  }

  attachExitCleanup(): () => void {
    if (this.exitCleanupDetach) return this.exitCleanupDetach
    const onHostExit = (): void => {
      if (this.refreshExitState()) return
      if (this.pid) killProcessGroupSync(this.pid)
      else {
        try {
          this.child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }
    const signalHandlers: Array<[NodeJS.Signals, () => void]> = []
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      const handler = (): void => {
        onHostExit()
        for (const [s, h] of signalHandlers) process.off(s, h)
        process.off('exit', onHostExit)
        this.exitCleanupDetach = null
        try {
          process.kill(process.pid, sig)
        } catch {
          // ignore
        }
      }
      signalHandlers.push([sig, handler])
    }
    process.on('exit', onHostExit)
    for (const [sig, handler] of signalHandlers) process.on(sig, handler)

    let active = true
    const detach = (): void => {
      if (!active) return
      active = false
      process.off('exit', onHostExit)
      for (const [sig, handler] of signalHandlers) process.off(sig, handler)
      if (this.exitCleanupDetach === detach) this.exitCleanupDetach = null
    }
    this.exitCleanupDetach = detach
    return detach
  }

  watchParentLiveness(options: { intervalMs?: number; parentPid?: number } = {}): () => void {
    const parentPid = options.parentPid ?? process.ppid
    const initialPpid = process.ppid
    const intervalMs = Math.max(20, options.intervalMs ?? 2_000)
    const timer = setInterval(() => {
      if (this.disposed || this.refreshExitState()) {
        stopWatch()
        return
      }
      const parentGone = !isProcessAlive(parentPid)
      const reparentedToInit =
        process.platform !== 'win32' && parentPid === initialPpid && process.ppid === 1 && initialPpid !== 1
      if (parentGone || reparentedToInit) {
        stopWatch()
        void this.stop('owner process exited (owner-death)')
      }
    }, intervalMs)
    timer.unref()

    let active = true
    const stopWatch = (): void => {
      if (!active) return
      active = false
      clearInterval(timer)
      this.livenessCleanups.delete(stopWatch)
    }
    this.livenessCleanups.add(stopWatch)
    return stopWatch
  }

  verdict(): ProcessSupervisorVerdict {
    if (this.lastVerdict) return this.lastVerdict
    const rootExited = this.refreshExitState()
    return {
      rootExited,
      treeCleared: null,
      outcome: 'unknown',
      detail: rootExited
        ? `${this.label} 根进程已退出，尚未执行停止确认或进程树核对`
        : `${this.label} 子进程仍在运行，尚未停止`,
      exitCode: this.exitCode,
      signalCode: this.signalCode
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAllTimers()
    this.clearLivenessWatchers()
    this.detachExitCleanupHooks()
    this.child.off('exit', this.onChildExit)
    this.child.off('error', this.onChildError)
  }
}

export function createSessionProcessSupervisor(
  child: ChildProcess,
  options?: ProcessSupervisorOptions
): SessionProcessSupervisor {
  return new DefaultProcessSupervisor(child, options)
}

/**
 * 把 supervisor 判决映射为既有 `AgentStopResult`（对齐 buildLocalProcessStopResult 口径）：
 * - cancelled（根退出 + 进程树确认清空）→ outcome:'stopped', confirmed:true, mechanism:'process_tree',
 *   descendants:'isolated', processExited:true（如调用方表达「用户取消回合」语义可自行把 outcome 改为 'cancelled'，confirmed 不变）；
 * - timeout / unknown → confirmed:false, descendants:'unknown'，调用方必须阻断资源释放与重派。
 */
export function supervisorVerdictToAgentStopResult(
  verdict: ProcessSupervisorVerdict
): AgentStopResult {
  if (verdict.outcome === 'cancelled' && verdict.rootExited && verdict.treeCleared === true) {
    return {
      outcome: 'stopped',
      scope: 'process',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: true,
      detail: verdict.detail
    }
  }
  return {
    outcome: verdict.outcome === 'timeout' ? 'timeout' : 'unknown',
    scope: 'process',
    confirmed: false,
    mechanism: 'process_tree',
    descendants: 'unknown',
    processExited: verdict.rootExited,
    detail: verdict.detail
  }
}
