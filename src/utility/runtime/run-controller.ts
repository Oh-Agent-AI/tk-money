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

function readProcessTable(): Array<{ pid: number; ppid: number }> | null {
  try {
    if (process.platform === 'win32') {
      const script =
        'Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId.ToString() + "," + $_.ParentProcessId.ToString() }'
      const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024
      })
      if (out.error || out.status !== 0) return null
      const table: Array<{ pid: number; ppid: number }> = []
      for (const raw of String(out.stdout ?? '').split(/\r?\n/)) {
        const line = raw.trim()
        if (!line) continue
        const match = /^(\d+),(\d+)$/.exec(line)
        if (!match) continue
        table.push({ pid: Number(match[1]), ppid: Number(match[2]) })
      }
      return table.length > 0 ? table : null
    }
    const out = spawnSync('ps', ['-eo', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    })
    if (out.error || out.status !== 0) return null
    const table: Array<{ pid: number; ppid: number }> = []
    for (const raw of String(out.stdout ?? '').split(/\r?\n/)) {
      const parts = raw.trim().split(/\s+/)
      if (parts.length < 2) continue
      const pid = Number(parts[0])
      const ppid = Number(parts[1])
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
      table.push({ pid, ppid })
    }
    return table.length > 0 ? table : null
  } catch {
    return null
  }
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

export function captureProcessTree(rootPid: number): ProcessTreeSnapshot {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { rootPid, pids: [], complete: true }
  }
  const table = readProcessTable()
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
