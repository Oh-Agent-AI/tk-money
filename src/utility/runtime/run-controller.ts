import { spawn } from 'node:child_process'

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
