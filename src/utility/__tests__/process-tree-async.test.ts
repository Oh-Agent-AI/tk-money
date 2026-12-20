import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  captureProcessTree,
  captureProcessTreeAsync,
  isProcessTreeExited,
  type ProcessTableRow
} from '../runtime/run-controller'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) }
})

// 一张缩略进程表：100 → 101 → 102 是目标树，200 → 201 与之无关，另含自指行和重复行
const table: ProcessTableRow[] = [
  { pid: 1, ppid: 1 },
  { pid: 100, ppid: 1 },
  { pid: 101, ppid: 100 },
  { pid: 102, ppid: 101 },
  { pid: 200, ppid: 1 },
  { pid: 201, ppid: 200 },
  { pid: 101, ppid: 100 }
]

describe('captureProcessTreeAsync', () => {
  it('builds the same tree as the sync snapshot from the same process table', async () => {
    const snapshot = await captureProcessTreeAsync(100, { readTable: async () => table })
    expect(snapshot).toEqual({ rootPid: 100, pids: [100, 101, 102], complete: true })
    expect(isProcessTreeExited(snapshot, (pid) => pid === 102)).toBe(false)
    expect(isProcessTreeExited(snapshot, () => false)).toBe(true)
  })

  it('fails closed when the table cannot be read or the enumerator throws: root only, never "exited"', async () => {
    const missing = await captureProcessTreeAsync(100, { readTable: async () => null })
    expect(missing).toEqual({ rootPid: 100, pids: [100], complete: false })
    const rejected = await captureProcessTreeAsync(100, {
      readTable: async () => {
        throw new Error('powershell.exe failed to start')
      }
    })
    expect(rejected).toEqual({ rootPid: 100, pids: [100], complete: false })
    // 即使根进程已经不在，快照不完整时也不能判定「已退出」
    expect(isProcessTreeExited(missing, () => false)).toBe(false)
  })

  it('treats a non-positive root pid as an empty, complete tree like the sync version', async () => {
    expect(await captureProcessTreeAsync(0)).toEqual(captureProcessTree(0))
  })

  it('resolves incomplete instead of hanging when the real enumerator exceeds its deadline', async () => {
    const snapshot = await captureProcessTreeAsync(100, { timeoutMs: 0 })
    expect(snapshot).toEqual({ rootPid: 100, pids: [100], complete: false })
  }, 30_000)

  it('reads the real process table without blocking when given a normal deadline', async () => {
    // vitest 工作进程自己可能有子进程，这里只断言枚举成功、根 PID 排在首位
    const snapshot = await captureProcessTreeAsync(process.pid, { timeoutMs: 30_000 })
    expect(snapshot.complete).toBe(true)
    expect(snapshot.pids[0]).toBe(process.pid)
    expect(snapshot.pids).toContain(process.pid)
  }, 60_000)
})

describe.skipIf(process.platform !== 'linux')('Linux process exit confirmation', () => {
  it('accepts a zombie descendant only with readable exit evidence and a complete snapshot', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === 102) return true
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' })
    })
    const readStat = vi.mocked(readFileSync)
    try {
      const snapshot = await captureProcessTreeAsync(100, { readTable: async () => table })
      readStat.mockReturnValue('102 (child) name) Z 101 100 100 0')
      expect(isProcessTreeExited(snapshot)).toBe(true)
      expect(isProcessTreeExited({ ...snapshot, complete: false })).toBe(false)

      readStat.mockReturnValue('102 (child) name) S 101 100 100 0')
      expect(isProcessTreeExited(snapshot)).toBe(false)

      readStat.mockImplementation(() => { throw new Error('Cannot read process state') })
      expect(isProcessTreeExited(snapshot)).toBe(false)
    } finally {
      readStat.mockReset()
      kill.mockRestore()
    }
  })
})
