import { spawn, spawnSync } from 'node:child_process'

const activeRuns = new Map<string, AbortController>()

export function createAbortError(message = 'Run cancelled by user'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export function registerActiveRun(runId: string): AbortController {
  const controller = new AbortController()
  activeRuns.set(runId, controller)
  return controller
}

export function cancelActiveRun(runId: string): boolean {
  const controller = activeRuns.get(runId)
  if (!controller) {
    return false
  }
  activeRuns.delete(runId)
  controller.abort()
  return true
}

export function unregisterActiveRun(runId: string): void {
  activeRuns.delete(runId)
}

export function isRunActive(runId: string): boolean {
  return activeRuns.has(runId)
}

/**
 * 进程树退出确认：close 事件只代表直属子进程关闭，不必然代表后代进程已退出。
 * 先在终止前快照 root 及其全部后代 PID，再逐个确认已不存在；无法枚举时 fail-closed。
 */
export interface ProcessTreeSnapshot {
  rootPid: number
  pids: number[]
  complete: boolean
}

export type ProcessTableRow = { pid: number; ppid: number }

const WINDOWS_PROCESS_TABLE_SCRIPT =
  'Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId.ToString() + "," + $_.ParentProcessId.ToString() }'

/**
 * 进程表枚举的超时。Windows 上 powershell.exe 冷启动加 CIM 查询实测要 2.6~3.4s，机器繁忙时更久；
 * 超时一律按「无法枚举」处理（fail-closed），所以同步兜底保持 5s，异步路径放宽到 20s。
 */
const PROCESS_TABLE_SYNC_TIMEOUT_MS = 5_000
const PROCESS_TABLE_ASYNC_TIMEOUT_MS = 20_000

function parseWindowsProcessTable(stdout: string): ProcessTableRow[] | null {
  const table: ProcessTableRow[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = /^(\d+),(\d+)$/.exec(line)
    if (!match) continue
    table.push({ pid: Number(match[1]), ppid: Number(match[2]) })
  }
  return table.length > 0 ? table : null
}

function parsePosixProcessTable(stdout: string): ProcessTableRow[] | null {
  const table: ProcessTableRow[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length < 2) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
    table.push({ pid, ppid })
  }
  return table.length > 0 ? table : null
}

/** 同步枚举：只给同步的 close()/killChild() 兜底；会卡住事件循环，繁忙时超时即无法枚举。 */
function readProcessTable(): ProcessTableRow[] | null {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TABLE_SCRIPT],
        {
          encoding: 'utf8',
          timeout: PROCESS_TABLE_SYNC_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024
        }
      )
      if (out.error || out.status !== 0) return null
      return parseWindowsProcessTable(String(out.stdout ?? ''))
    }
    const out = spawnSync('ps', ['-eo', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: PROCESS_TABLE_SYNC_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    })
    if (out.error || out.status !== 0) return null
    return parsePosixProcessTable(String(out.stdout ?? ''))
  } catch {
    return null
  }
}

/** 进程表的非阻塞枚举：异步的停止/关闭路径在回收进程前拍快照用；任何失败都返回 null。 */
function readProcessTableAsync(
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ProcessTableRow[] | null> {
  const isWindows = process.platform === 'win32'
  const command = isWindows ? 'powershell.exe' : 'ps'
  const args = isWindows
    ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TABLE_SCRIPT]
    : ['-eo', 'pid=,ppid=']
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let child: ReturnType<typeof spawn> | null = null
    const onAbort = (): void => {
      child?.kill()
      finish(null)
    }
    const finish = (table: ProcessTableRow[] | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(table)
    }
    const timer = setTimeout(() => {
      child?.kill()
      finish(null)
    }, Math.max(0, timeoutMs))
    timer.unref()
    if (signal?.aborted) {
      finish(null)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      finish(null)
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 16 * 1024 * 1024) {
        child?.kill()
        finish(null)
      }
    })
    // stderr 只排空：失败原因不参与判定，一律按「无法枚举」处理
    child.stderr?.resume()
    child.on('error', () => finish(null))
    child.on('close', (code) =>
      finish(code === 0 ? (isWindows ? parseWindowsProcessTable(stdout) : parsePosixProcessTable(stdout)) : null)
    )
  })
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 以 rootPid 为根整理进程表；表读不到时只留根 PID 并标记 incomplete（fail-closed）。 */
function buildProcessTreeSnapshot(rootPid: number, table: ProcessTableRow[] | null): ProcessTreeSnapshot {
  if (!table) {
    return { rootPid, pids: [rootPid], complete: false }
  }
  const children = new Map<number, number[]>()
  for (const row of table) {
    if (row.pid === row.ppid) continue
    const list = children.get(row.ppid)
    if (list) list.push(row.pid)
    else children.set(row.ppid, [row.pid])
  }
  const pids: number[] = []
  const seen = new Set<number>()
  const queue: number[] = [rootPid]
  while (queue.length > 0) {
    const pid = queue.shift()!
    if (seen.has(pid)) continue
    seen.add(pid)
    pids.push(pid)
    for (const child of children.get(pid) ?? []) {
      if (!seen.has(child)) queue.push(child)
    }
  }
  return { rootPid, pids, complete: true }
}

export function captureProcessTree(rootPid: number): ProcessTreeSnapshot {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { rootPid, pids: [], complete: true }
  }
  return buildProcessTreeSnapshot(rootPid, readProcessTable())
}

export interface CaptureProcessTreeAsyncOptions {
  timeoutMs?: number
  /** 测试注入：替身进程表读取；返回 null 表示无法枚举。 */
  readTable?: () => Promise<ProcessTableRow[] | null>
  /** 中止进行中的枚举（已 resolve 的结果不受影响）；不传行为不变。 */
  signal?: AbortSignal
}

/**
 * captureProcessTree 的非阻塞版本，判定语义相同（读不到进程表即 fail-closed）。
 * 停止/关闭的异步路径在回收进程前用它拍快照：既不卡事件循环，也不因机器繁忙把 5s 超时误判成「未确认退出」。
 */
export async function captureProcessTreeAsync(
  rootPid: number,
  options: CaptureProcessTreeAsyncOptions = {}
): Promise<ProcessTreeSnapshot> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { rootPid, pids: [], complete: true }
  }
  const readTable =
    options.readTable ??
    (() => readProcessTableAsync(options.timeoutMs ?? PROCESS_TABLE_ASYNC_TIMEOUT_MS, options.signal))
  let table: ProcessTableRow[] | null = null
  try {
    table = await readTable()
  } catch {
    table = null
  }
  return buildProcessTreeSnapshot(rootPid, table)
}

/**
 * 把多份快照合并成一份确认用快照：PID 取并集（去重），任一份来自完整枚举即视为完整。
 * 不完整快照按构造只含根 PID（读不到进程表时 fail-closed），所以并集不会虚增覆盖范围。
 */
export function mergeProcessTreeSnapshots(
  ...snapshots: (ProcessTreeSnapshot | null)[]
): ProcessTreeSnapshot | null {
  const present = snapshots.filter((snapshot): snapshot is ProcessTreeSnapshot => snapshot !== null)
  if (present.length === 0) return null
  const pids: number[] = []
  const seen = new Set<number>()
  for (const snapshot of present) {
    for (const pid of snapshot.pids) {
      if (!seen.has(pid)) {
        seen.add(pid)
        pids.push(pid)
      }
    }
  }
  return { rootPid: present[0].rootPid, pids, complete: present.some((snapshot) => snapshot.complete) }
}

export interface ProcessTreeTracker {
  /** 最近一次完整枚举的快照；还没有拿到时返回 null（调用方按 fail-closed 占位处理） */
  snapshot(): ProcessTreeSnapshot | null
  /** 停止后台轮询：清理定时器，忽略迟到的枚举结果 */
  stop(): void
}

export interface StartProcessTreeTrackerOptions extends CaptureProcessTreeAsyncOptions {
  /**
   * 两轮枚举之间的停顿；默认 5s。枚举本身要几秒（Windows 上是 PowerShell + WMI），
   * 停顿太短就等于每个在跑的 CLI 进程常驻一个枚举，和机器上其它事情抢 WMI。
   */
  intervalMs?: number
}

/**
 * spawn 之后就在后台持续拍进程树快照：终止必须立刻发生、不能等快照，
 * 所以由它在进程存活期间维护一份「最近完整快照」，同步触发终止的路径直接复用。
 * 每轮枚举完成后再排下一轮（间隔 unref 的定时器）；stop() 后迟到的结果一律丢弃，
 * 定时器和枚举子进程都不会让事件循环多活。
 */
export function startProcessTreeTracker(
  rootPid: number,
  options: StartProcessTreeTrackerOptions = {}
): ProcessTreeTracker {
  const intervalMs = options.intervalMs ?? 5_000
  let latest: ProcessTreeSnapshot | null = null
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  // stop() 时一并中止进行中的枚举：结果反正会被丢弃，不该继续占着进程表枚举
  const abort = new AbortController()

  const scheduleNext = (): void => {
    if (stopped) return
    timer = setTimeout(() => {
      timer = null
      void captureOnce()
    }, Math.max(0, intervalMs))
    timer.unref()
  }

  const captureOnce = async (): Promise<void> => {
    if (stopped) return
    try {
      const snapshot = await captureProcessTreeAsync(rootPid, { ...options, signal: abort.signal })
      if (stopped) return // 迟到的结果：忽略
      if (snapshot.complete) latest = snapshot
    } catch {
      // 无法枚举：保留已有快照，下一轮再试
    }
    scheduleNext()
  }

  if (Number.isInteger(rootPid) && rootPid > 0) {
    void captureOnce()
  }

  return {
    snapshot: () => latest,
    stop: () => {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      abort.abort()
    }
  }
}

export function isProcessTreeExited(
  snapshot: ProcessTreeSnapshot,
  alive: (pid: number) => boolean = isProcessAlive
): boolean {
  if (!snapshot.complete) return false
  return snapshot.pids.every((pid) => !alive(pid))
}

export async function waitForProcessTreeExit(
  snapshot: ProcessTreeSnapshot,
  timeoutMs: number,
  pollMs = 50
): Promise<boolean> {
  if (snapshot.pids.length === 0) return snapshot.complete
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    if (isProcessTreeExited(snapshot)) return true
    if (Date.now() >= deadline) return false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now())))
      timer.unref()
    })
  }
}

export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false
      })
      killer.on('error', () => {
        try {
          process.kill(pid)
        } catch {
          // Process already exited
        }
      })
      killer.unref()
    } catch {
      try {
        process.kill(pid)
      } catch {
        // Process already exited
      }
    }
    return
  }

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Process already exited
    }
  }
}
