/**
 * 调度前置检查：在入队 manager_events 之前执行 CEO / 受审配置写入的命令。
 * exit 0 放行；非 0 或超时终止子进程并视为失败。不唤醒 Manager，也不预占费用。
 */
import { spawnSync } from 'node:child_process'
import { DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS, type SchedulePrecheck } from '../../shared/scheduler-contracts'

export interface SchedulePrecheckResult {
  ok: boolean
  timedOut: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  reason: string
}

export type SchedulePrecheckRunner = (precheck: SchedulePrecheck) => SchedulePrecheckResult

export function resolvePrecheckTimeoutMs(precheck: SchedulePrecheck): number {
  const timeoutMs = precheck.timeoutMs ?? DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS
}

export function runSchedulePrecheck(precheck: SchedulePrecheck): SchedulePrecheckResult {
  const command = precheck.command.trim()
  const timeoutMs = resolvePrecheckTimeoutMs(precheck)
  if (!command) {
    return { ok: false, timedOut: false, exitCode: null, signal: null, reason: 'precheck.command 为空' }
  }
  const result = spawnSync(command, {
    shell: true,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const timedOut =
    (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ||
    result.signal === 'SIGKILL' ||
    result.signal === 'SIGTERM'
  if (timedOut) {
    return {
      ok: false,
      timedOut: true,
      exitCode: result.status,
      signal: result.signal,
      reason: `precheck 超时 ${timeoutMs}ms，已终止子进程`
    }
  }
  if (result.error) {
    return {
      ok: false,
      timedOut: false,
      exitCode: result.status,
      signal: result.signal,
      reason: `precheck 无法执行：${result.error.message}`
    }
  }
  if (result.status === 0) {
    return { ok: true, timedOut: false, exitCode: 0, signal: result.signal, reason: 'precheck 通过' }
  }
  const stderr = (result.stderr ?? '').trim().slice(0, 240)
  return {
    ok: false,
    timedOut: false,
    exitCode: result.status,
    signal: result.signal,
    reason: `precheck 退出码 ${String(result.status)}${stderr ? `：${stderr}` : ''}`
  }
}
