/**
 * 05D D4 复审修正 D4-03 · 工作流面板自动刷新控制器的用例。
 *
 * 面板后台状态变化后要能自己刷新：会话状态推送（复用现有事件，只认本项目、连发合并）、
 * 面板级轻量轮询（批次没到终态才轮询）、手动刷新、停止时清理干净。
 * 定时器由用例注入（手工队列），不依赖真实时间。
 */
import { describe, expect, it } from 'vitest'
import { startWorkflowStatusRefresh, type WorkflowStatusTimers } from './workflow-run-refresh'

/** 手工定时器队列：只有用例推进时才触发，能看清「排了什么、什么时候清掉」。 */
function manualTimers() {
  let seq = 0
  const timeouts = new Map<number, { handler: () => void; ms: number }>()
  const intervals = new Map<number, { handler: () => void; ms: number }>()
  const cleared: number[] = []
  const timers: WorkflowStatusTimers = {
    setTimeout: (handler, ms) => {
      const handle = ++seq
      timeouts.set(handle, { handler, ms })
      return handle
    },
    clearTimeout: (handle) => {
      cleared.push(handle)
      timeouts.delete(handle)
    },
    setInterval: (handler, ms) => {
      const handle = ++seq
      intervals.set(handle, { handler, ms })
      return handle
    },
    clearInterval: (handle) => {
      cleared.push(handle)
      intervals.delete(handle)
    }
  }
  return {
    timers,
    cleared,
    timeouts,
    intervals,
    /** 触发全部排队的超时（一次）。 */
    fireTimeouts: () => {
      const pending = [...timeouts.values()]
      timeouts.clear()
      for (const entry of pending) entry.handler()
    },
    /** 触发全部区间一次。 */
    tickIntervals: () => {
      for (const entry of intervals.values()) entry.handler()
    }
  }
}

describe('workflow-run-refresh：会话状态推送与轮询', () => {
  it('会话状态推送：本项目的推送触发重拉（连发合并成一次），别的项目的推送不触发；换项目重新订阅', () => {
    const clock = manualTimers()
    let reloads = 0
    let listener: ((record: { readonly projectId: string }) => void) | null = null
    let subscriptions = 0
    let unsubscribed = 0
    const refresh = startWorkflowStatusRefresh({
      reload: () => {
        reloads += 1
      },
      subscribe: (onStatus) => {
        subscriptions += 1
        listener = onStatus
        return () => {
          unsubscribed += 1
        }
      },
      timers: clock.timers,
      debounceMs: 300
    })

    // 还没有视图（没有项目）：不订阅
    refresh.setProject(null)
    expect(subscriptions).toBe(0)

    refresh.setProject('proj-1')
    expect(subscriptions).toBe(1)
    const firstListener = listener!
    // 别的项目的会话状态：不重拉
    firstListener({ projectId: 'proj-other' })
    expect(clock.timeouts.size).toBe(0)
    // 本项目的推送：排一次重拉（合并窗口 300ms）
    firstListener({ projectId: 'proj-1' })
    firstListener({ projectId: 'proj-1' })
    firstListener({ projectId: 'proj-1' })
    expect(clock.timeouts.size).toBe(1)
    expect([...clock.timeouts.values()][0]!.ms).toBe(300)
    expect(reloads).toBe(0)
    clock.fireTimeouts()
    expect(reloads).toBe(1)
    // 窗口过了之后的下一次推送再排一次
    firstListener({ projectId: 'proj-1' })
    clock.fireTimeouts()
    expect(reloads).toBe(2)

    // 换项目：取消旧订阅、清掉排队的那次，按新项目重新订阅
    firstListener({ projectId: 'proj-1' })
    refresh.setProject('proj-2')
    expect(unsubscribed).toBe(1)
    expect(subscriptions).toBe(2)
    expect(clock.timeouts.size).toBe(0)
    const secondListener = listener!
    secondListener({ projectId: 'proj-1' })
    expect(clock.timeouts.size).toBe(0)
    secondListener({ projectId: 'proj-2' })
    clock.fireTimeouts()
    expect(reloads).toBe(3)
    refresh.stop()
    expect(unsubscribed).toBe(2)
  })

  it('轮询：批次没到终态才按间隔重拉，到终态就停；重复设置不重复排；停止后不再响应', () => {
    const clock = manualTimers()
    let reloads = 0
    const refresh = startWorkflowStatusRefresh({
      reload: () => {
        reloads += 1
      },
      subscribe: null,
      timers: clock.timers,
      pollMs: 3000
    })
    // 宿主没有会话状态接口：只剩轮询与手动刷新，订阅为 null 也不出错
    refresh.setProject('proj-1')

    refresh.setPolling(false)
    expect(clock.intervals.size).toBe(0)
    refresh.setPolling(true)
    refresh.setPolling(true)
    expect(clock.intervals.size).toBe(1)
    expect([...clock.intervals.values()][0]!.ms).toBe(3000)
    clock.tickIntervals()
    clock.tickIntervals()
    expect(reloads).toBe(2)

    // 到终态：停轮询
    refresh.setPolling(false)
    expect(clock.intervals.size).toBe(0)
    expect(clock.cleared).toHaveLength(1)
    clock.tickIntervals()
    expect(reloads).toBe(2)

    // 停止之后：不再排轮询、不再订阅
    refresh.stop()
    refresh.setPolling(true)
    expect(clock.intervals.size).toBe(0)
  })

  it('停止时清干净：取消订阅、清掉排队的那次重拉与轮询', () => {
    const clock = manualTimers()
    let listener: ((record: { readonly projectId: string }) => void) | null = null
    let unsubscribed = 0
    const refresh = startWorkflowStatusRefresh({
      reload: () => undefined,
      subscribe: (onStatus) => {
        listener = onStatus
        return () => {
          unsubscribed += 1
        }
      },
      timers: clock.timers
    })
    refresh.setProject('proj-1')
    refresh.setPolling(true)
    listener!({ projectId: 'proj-1' })
    expect(clock.timeouts.size).toBe(1)
    expect(clock.intervals.size).toBe(1)

    refresh.stop()
    expect(unsubscribed).toBe(1)
    expect(clock.timeouts.size).toBe(0)
    expect(clock.intervals.size).toBe(0)
    expect(clock.cleared).toHaveLength(2)
    // 停止之后来的推送不再排队
    listener!({ projectId: 'proj-1' })
    expect(clock.timeouts.size).toBe(0)
  })
})
