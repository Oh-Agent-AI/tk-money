/**
 * 05D D4 复审修正 D4-03：工作流面板的自动刷新控制（不依赖 React，用例可以直接驱动）。
 *
 * - 会话状态推送（复用 window.ade.agentSession.onStatus）：本项目里有 Agent 会话状态变化
 *   （工作流派出的调用开始 / 结束）就重拉一次，连着来的推送合并成一次；
 * - 面板级轻量轮询：批次没到终态时按固定间隔重拉，到终态就停——管家转达决定、取消传导
 *   这类不经过 Agent 会话的变化靠它；
 * - 手动刷新：任何时候调 reload。
 * 「旧请求不覆盖新状态」由 store 里的请求序号保证（同一个任务只让最后一次请求落地），
 * 这里不缓存状态，只负责「什么时候该重拉」。
 */
import { WORKFLOW_STATUS_EVENT_DEBOUNCE_MS, WORKFLOW_STATUS_POLL_MS } from './workflow-run-view'

export interface WorkflowStatusTimers {
  readonly setInterval: (handler: () => void, ms: number) => number
  readonly clearInterval: (handle: number) => void
  readonly setTimeout: (handler: () => void, ms: number) => number
  readonly clearTimeout: (handle: number) => void
}

export interface WorkflowStatusRefreshOptions {
  /** 重新拉取状态视图（幂等；旧请求不覆盖新状态由 store 保证）。 */
  readonly reload: () => void
  /** 订阅会话状态推送，返回取消订阅；宿主没有这个接口时传 null（只剩轮询与手动刷新）。 */
  readonly subscribe: ((onStatus: (record: { readonly projectId: string }) => void) => () => void) | null
  readonly timers?: WorkflowStatusTimers
  readonly debounceMs?: number
  readonly pollMs?: number
}

export interface WorkflowStatusRefreshController {
  /** 面板当前所属的项目：null = 还没有视图，不订阅推送；换项目时重新订阅。 */
  readonly setProject: (projectId: string | null) => void
  /** 批次没到终态时轮询，到终态停。 */
  readonly setPolling: (polling: boolean) => void
  /** 停止一切：取消订阅、清掉定时器。之后不再响应 setProject / setPolling。 */
  readonly stop: () => void
}

function browserTimers(): WorkflowStatusTimers {
  return {
    setInterval: (handler, ms) => window.setInterval(handler, ms),
    clearInterval: (handle) => window.clearInterval(handle),
    setTimeout: (handler, ms) => window.setTimeout(handler, ms),
    clearTimeout: (handle) => window.clearTimeout(handle)
  }
}

export function startWorkflowStatusRefresh(options: WorkflowStatusRefreshOptions): WorkflowStatusRefreshController {
  const timers = options.timers ?? browserTimers()
  const debounceMs = options.debounceMs ?? WORKFLOW_STATUS_EVENT_DEBOUNCE_MS
  const pollMs = options.pollMs ?? WORKFLOW_STATUS_POLL_MS
  let unsubscribe: (() => void) | null = null
  let pending: number | null = null
  let poll: number | null = null
  let stopped = false

  const setProject = (projectId: string | null): void => {
    if (unsubscribe) {
      unsubscribe()
      unsubscribe = null
    }
    if (pending !== null) {
      timers.clearTimeout(pending)
      pending = null
    }
    if (stopped || !projectId || !options.subscribe) return
    // 这份订阅还作数吗：换项目或停止之后，旧订阅迟到的回调不再排队
    let active = true
    const current = options.subscribe((record) => {
      // 只认本项目的推送
      if (!active || stopped || record.projectId !== projectId) return
      // 已经排了一次重拉：连着来的推送合并成一次
      if (pending !== null) return
      pending = timers.setTimeout(() => {
        pending = null
        options.reload()
      }, debounceMs)
    })
    unsubscribe = () => {
      active = false
      current()
    }
  }

  const setPolling = (polling: boolean): void => {
    if (stopped) return
    if (polling && poll === null) {
      poll = timers.setInterval(() => options.reload(), pollMs)
    } else if (!polling && poll !== null) {
      timers.clearInterval(poll)
      poll = null
    }
  }

  const stop = (): void => {
    stopped = true
    setProject(null)
    if (poll !== null) {
      timers.clearInterval(poll)
      poll = null
    }
  }

  return { setProject, setPolling, stop }
}
