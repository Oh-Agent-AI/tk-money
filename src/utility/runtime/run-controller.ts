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
function readProcessTableAsync(timeoutMs: number): Promise<ProcessTableRow[] | null> {
  const isWindows = process.platform === 'win32'
  const command = isWindows ? 'powershell.exe' : 'ps'
  const args = isWindows
    ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TABLE_SCRIPT]
    : ['-eo', 'pid=,ppid=']
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let child: ReturnType<typeof spawn> | null = null
    const finish = (table: ProcessTableRow[] | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(table)
    }
    const timer = setTimeout(() => {
      child?.kill()
      finish(null)
    }, Math.max(0, timeoutMs))
    timer.unref()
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
  const readTable = options.readTable ?? (() => readProcessTableAsync(options.timeoutMs ?? PROCESS_TABLE_ASYNC_TIMEOUT_MS))
  let table: ProcessTableRow[] | null = null
  try {
    table = await readTable()
  } catch {
    table = null
  }
  return buildProcessTreeSnapshot(rootPid, table)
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
