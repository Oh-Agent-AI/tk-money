/**
 * 任务级「停止并等待收尾」共享件（V1.5 管家任务级运行控制规格 §2.1）。
 *
 * 宿主早有「停止运行 → 执行器收尾」的完整机制（task-executor.ts：写前阻断、停止确认、
 * 未确认进 needs_you、租约与预占不动）。本模块只请求停止并等它的结果，不另造一套：
 * - 停止只经 stopTaskRun / cancelTaskRun（写前阻断由它们完成，这里不自己写 stop_blocked_reason）；
 * - 收尾只由执行器做：已确认 → 运行 cancelled、任务退回 todo；未确认 → 运行 failed、任务 needs_you；
 * - 本模块不改任务状态、不改运行状态、不碰租约与预占。
 * 停止函数的导入与调用照 member-execution-control.ts 的写法；后续「成员停用交接」复用本模块。
 */
import { cancelTaskRun, stopTaskRun } from '../executor/task-executor'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import type { AdeStore } from './store'

/** 停止收尾结果；任务状态与运行状态的最终事实以重新读库为准 */
export type TaskStopSettlement = 'no_active_run' | 'stopped' | 'unconfirmed' | 'timeout' | 'task_changed'

export interface TaskStopControlPorts {
  /** 提供时走 stopTaskRun（AgentSessionService 停止会话与进程）；没有时用 cancelTaskRun（仅进程内 abort） */
  agentSessions?: NativeAgentSessionPort
  /** 停止确认等待上限（毫秒）；同时传给 stopTaskRun 与本模块的轮询，默认 8 秒 */
  stopTimeoutMs?: number
}

export interface TaskStopWorkResult {
  settlement: TaskStopSettlement
  /** 被停止的运行 id；no_active_run 时为 null */
  runId: string | null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 任务当前 queued / running 的 agent run；没有则为 null */
export function activeRunOfTask(store: AdeStore, taskId: string): { id: string } | null {
  return (
    store
      .listAgentRuns(taskId)
      .find((run) => run.status === 'running' || run.status === 'queued') ?? null
  )
}

/**
 * 停掉单个任务上正在进行中的 run，并按 40ms 轮询等执行器收尾（最长 stopTimeoutMs，默认 8 秒）。
 * stopTaskRun 自己抛错时不吞，照常向上，由框架记成失败回执。
 */
export async function stopTaskWorkAndWait(
  store: AdeStore,
  taskId: string,
  ports: TaskStopControlPorts = {}
): Promise<TaskStopWorkResult> {
  const run = activeRunOfTask(store, taskId)
  if (!run) {
    return { settlement: 'no_active_run', runId: null }
  }
  if (ports.agentSessions) {
    await stopTaskRun(store, run.id, { agentSessions: ports.agentSessions, timeoutMs: ports.stopTimeoutMs })
  } else {
    cancelTaskRun(store, run.id)
  }

  const timeoutMs = ports.stopTimeoutMs ?? 8_000
  const started = Date.now()
  for (;;) {
    const task = store.getTask(taskId)
    const latestRun = store.getAgentRun(run.id)
    // 已确认停止的收尾：执行器把运行置 cancelled、任务退回 todo
    if (task?.status === 'todo' && latestRun?.status === 'cancelled') {
      return { settlement: 'stopped', runId: run.id }
    }
    // 未确认：任务进 needs_you 等对账（运行 failed、租约保持）
    if (task?.status === 'needs_you') {
      return { settlement: 'unconfirmed', runId: run.id }
    }
    // 其它状态（被别人取消、完成……）：世界变了，只报告事实
    if (!task || task.status !== 'running') {
      return { settlement: 'task_changed', runId: run.id }
    }
    if (Date.now() - started > timeoutMs) {
      return { settlement: 'timeout', runId: run.id }
    }
    await sleep(40)
  }
}
