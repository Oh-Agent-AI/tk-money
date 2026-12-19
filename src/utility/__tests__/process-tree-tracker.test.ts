import { describe, expect, it } from 'vitest'
import {
  captureProcessTreeAsync,
  mergeProcessTreeSnapshots,
  startProcessTreeTracker,
  type ProcessTableRow
} from '../runtime/run-controller'

function tick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('startProcessTreeTracker', () => {
  it('captures in the background right after start and keeps the latest complete snapshot', async () => {
    let table: ProcessTableRow[] | null = [
      { pid: 1, ppid: 1 },
      { pid: 100, ppid: 1 },
      { pid: 101, ppid: 100 }
    ]
    let reads = 0
    const tracker = startProcessTreeTracker(100, {
      intervalMs: 5,
      readTable: async () => {
        reads += 1
        return table
      }
    })
    try {
      await tick(30)
      expect(reads).toBeGreaterThan(0)
      expect(tracker.snapshot()).toEqual({ rootPid: 100, pids: [100, 101], complete: true })

      // 表变化后，下一轮覆盖保存为「最近快照」
      table = [
        { pid: 1, ppid: 1 },
        { pid: 100, ppid: 1 },
        { pid: 101, ppid: 100 },
        { pid: 102, ppid: 100 }
      ]
      await tick(30)
      expect(tracker.snapshot()).toEqual({ rootPid: 100, pids: [100, 101, 102], complete: true })
    } finally {
      tracker.stop()
    }
  })

  it('stop() clears the polling timer: later table changes are not picked up', async () => {
    let table: ProcessTableRow[] | null = [{ pid: 100, ppid: 1 }]
    let reads = 0
    const tracker = startProcessTreeTracker(100, {
      intervalMs: 5,
      readTable: async () => {
        reads += 1
        return table
      }
    })
    try {
      await tick(30)
      const before = tracker.snapshot()
      expect(before).toEqual({ rootPid: 100, pids: [100], complete: true })
      tracker.stop()
      const readsAtStop = reads

      table = [
        { pid: 100, ppid: 1 },
        { pid: 101, ppid: 100 }
      ]
      await tick(40)
      expect(reads).toBe(readsAtStop)
      expect(tracker.snapshot()).toEqual(before)
    } finally {
      tracker.stop()
    }
  })

  it('ignores a late in-flight result after stop() and does not keep polling', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let reads = 0
    const tracker = startProcessTreeTracker(100, {
      intervalMs: 5,
      readTable: async () => {
        reads += 1
        if (reads === 1) {
          await gate
          return [
            { pid: 100, ppid: 1 },
            { pid: 101, ppid: 100 }
          ]
        }
        return [{ pid: 100, ppid: 1 }]
      }
    })
    try {
      await tick(10) // 第一轮仍在途中
      expect(reads).toBe(1)
      tracker.stop()
      release()
      await tick(20)
      // 迟到的完整结果被丢弃，也不会再排下一轮
      expect(tracker.snapshot()).toBeNull()
      expect(reads).toBe(1)
    } finally {
      tracker.stop()
    }
  })

  it('keeps snapshot() empty while the table cannot be read: callers fall back to the fail-closed placeholder', async () => {
    let reads = 0
    const tracker = startProcessTreeTracker(100, {
      intervalMs: 5,
      readTable: async () => {
        reads += 1
        return null
      }
    })
    try {
      await tick(30)
      expect(reads).toBeGreaterThan(0)
      // 读不到进程表不保存任何快照；终止路径据此用只留根 PID 的 complete:false 占位（绝不伪造完整）
      expect(tracker.snapshot()).toBeNull()
      expect(mergeProcessTreeSnapshots(tracker.snapshot())).toBeNull()
    } finally {
      tracker.stop()
    }
  })

  it('does not start polling for a non-positive root pid', async () => {
    let reads = 0
    const tracker = startProcessTreeTracker(0, {
      intervalMs: 5,
      readTable: async () => {
        reads += 1
        return [{ pid: 100, ppid: 1 }]
      }
    })
    try {
      await tick(30)
      expect(reads).toBe(0)
      expect(tracker.snapshot()).toBeNull()
    } finally {
      tracker.stop()
    }
  })

  it('resolves an already-aborted capture immediately without spawning the enumerator', async () => {
    const controller = new AbortController()
    controller.abort()
    const startedAt = Date.now()
    const snapshot = await captureProcessTreeAsync(process.pid, { signal: controller.signal })
    // 中止后按 fail-closed 处理：只留根 PID，绝不伪造完整
    expect(snapshot).toEqual({ rootPid: process.pid, pids: [process.pid], complete: false })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})

describe('mergeProcessTreeSnapshots', () => {
  it('unions pids with dedup and treats any complete snapshot as complete', () => {
    expect(
      mergeProcessTreeSnapshots(
        { rootPid: 100, pids: [100, 101], complete: true },
        { rootPid: 100, pids: [100, 102], complete: false }
      )
    ).toEqual({ rootPid: 100, pids: [100, 101, 102], complete: true })
    // 终止时还没有最近快照：占位 + 补拍合并出完整集合
    expect(
      mergeProcessTreeSnapshots(
        { rootPid: 100, pids: [100], complete: false },
        { rootPid: 100, pids: [100, 101, 102], complete: true }
      )
    ).toEqual({ rootPid: 100, pids: [100, 101, 102], complete: true })
    // 两份都不完整（例如补拍也失败）：保持 fail-closed
    expect(
      mergeProcessTreeSnapshots(
        { rootPid: 100, pids: [100], complete: false },
        { rootPid: 100, pids: [100], complete: false }
      )
    ).toEqual({ rootPid: 100, pids: [100], complete: false })
    expect(mergeProcessTreeSnapshots(null, null)).toBeNull()
    expect(mergeProcessTreeSnapshots()).toBeNull()
  })
})

describe('按进程组把 reparent 后的孤儿归回进程树', () => {
  it('根已经退出时，仍在原组的后代被并回进程树', async () => {
    // 根 100 已死（表里没有它），孙进程 102 被 reparent 到 1，但进程组还是 100；200 是无关进程
    const table: ProcessTableRow[] = [
      { pid: 1, ppid: 1, pgid: 1 },
      { pid: 102, ppid: 1, pgid: 100 },
      { pid: 200, ppid: 1, pgid: 200 }
    ]
    expect(await captureProcessTreeAsync(100, { readTable: async () => table })).toEqual({
      rootPid: 100,
      pids: [100, 102],
      complete: true
    })
  })

  it('根还活着但不是组长时不并入：它的 PID 可能恰好是无关进程组的 PGID', async () => {
    // 根 100 属于组 50（旧启动路径没有 detached）；无关进程组 100 恰好与根 PID 同号
    const table: ProcessTableRow[] = [
      { pid: 1, ppid: 1, pgid: 1 },
      { pid: 50, ppid: 1, pgid: 50 },
      { pid: 100, ppid: 50, pgid: 50 },
      { pid: 200, ppid: 1, pgid: 100 }
    ]
    expect(await captureProcessTreeAsync(100, { readTable: async () => table })).toEqual({
      rootPid: 100,
      pids: [100],
      complete: true
    })
  })

  it('根是组长时，仍在原组的后代按父子关系本来就能找到，并入不会重复', async () => {
    const table: ProcessTableRow[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 101, ppid: 1, pgid: 100 }
    ]
    expect(await captureProcessTreeAsync(100, { readTable: async () => table })).toEqual({
      rootPid: 100,
      pids: [100, 101],
      complete: true
    })
  })
})
