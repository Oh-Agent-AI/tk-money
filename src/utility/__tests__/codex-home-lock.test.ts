import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CODEX_HOME_LOCK_TIMEOUT_CODE,
  CODEX_HOME_LOCK_FILE_NAME,
  resolveCodexHomeExecLockPath,
  withCodexHomeExecLock
} from '../runtime/codex-home-lock'
import { isProcessAlive } from '../runtime/run-controller'

let homeDir: string
let otherHomeDir: string

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'tk-p5-home-a-'))
  otherHomeDir = mkdtempSync(join(tmpdir(), 'tk-p5-home-b-'))
})

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true })
  rmSync(otherHomeDir, { recursive: true, force: true })
})

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function findDeadPid(): number {
  for (let candidate = 999999; candidate > 990000; candidate -= 7) {
    if (!isProcessAlive(candidate)) return candidate
  }
  throw new Error('no dead pid found for test')
}

describe('codex-home-lock', () => {
  it('同一 CODEX_HOME 互斥：并发临界区不重叠，锁文件权限 0600 且结束后清理', async () => {
    let active = 0
    let maxActive = 0
    const order: number[] = []
    const lockPath = join(homeDir, CODEX_HOME_LOCK_FILE_NAME)

    const tasks = Array.from({ length: 4 }, (_, i) =>
      withCodexHomeExecLock(homeDir, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        if (i === 0) {
          const mode = statSync(lockPath).mode & 0o777
          // Windows does not expose POSIX group/other permission bits.
          if (process.platform !== 'win32') expect(mode).toBe(0o600)
          const record = JSON.parse(readFileSync(lockPath, 'utf-8'))
          expect(record.pid).toBe(process.pid)
          expect(typeof record.token).toBe('string')
        }
        await sleep(40)
        order.push(i)
        active -= 1
        return `ok-${i}`
      })
    )

    const results = await Promise.all(tasks)
    expect(maxActive).toBe(1)
    expect(order.sort()).toEqual([0, 1, 2, 3])
    expect(results.sort()).toEqual(['ok-0', 'ok-1', 'ok-2', 'ok-3'])
    expect(statSync(lockPath, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('不同 CODEX_HOME 不串行化：两个不同目录并发进入临界区', async () => {
    let active = 0
    let maxActive = 0
    const task = async (): Promise<void> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await sleep(80)
      active -= 1
    }
    await Promise.all([
      withCodexHomeExecLock(homeDir, task),
      withCodexHomeExecLock(otherHomeDir, task)
    ])
    expect(maxActive).toBe(2)
    expect(resolveCodexHomeExecLockPath(homeDir)).not.toBe(
      resolveCodexHomeExecLockPath(otherHomeDir)
    )
  })

  it('异常安全：task 抛错释放锁；task 自带 EEXIST/EACCES code 也不会被当成锁竞争重跑', async () => {
    let runs = 0
    await expect(
      withCodexHomeExecLock(homeDir, async () => {
        runs += 1
        throw new Error('task failed')
      })
    ).rejects.toThrow('task failed')
    expect(runs).toBe(1)

    await expect(
      withCodexHomeExecLock(homeDir, async () => {
        runs += 1
        const err = new Error('task eexist') as Error & { code?: string }
        err.code = 'EEXIST'
        throw err
      }),
      'next call should acquire immediately'
    ).rejects.toThrow('task eexist')
    expect(runs).toBe(2)

    const value = await withCodexHomeExecLock(homeDir, async () => 'next-ok', { timeoutMs: 300 })
    expect(value).toBe('next-ok')
  })

  it('stale 死进程锁接管：预写不存在 PID 的旧锁被安全接管执行', async () => {
    const lockPath = join(homeDir, CODEX_HOME_LOCK_FILE_NAME)
    const deadPid = findDeadPid()
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, token: 'dead-owner-token', createdAt: Date.now() - 5_000 }),
      { mode: 0o600 }
    )
    const result = await withCodexHomeExecLock(
      homeDir,
      async () => {
        // 接管后锁文件已换成我们自己的 token
        const current = JSON.parse(readFileSync(lockPath, 'utf-8'))
        expect(current.token).not.toBe('dead-owner-token')
        expect(current.pid).toBe(process.pid)
        return 'took-over'
      },
      { timeoutMs: 1_000, pollMs: 20 }
    )
    expect(result).toBe('took-over')
    expect(statSync(lockPath, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('存活进程锁不误删与有界超时：即使锁龄远超 staleMs 也不按时间强删活跃锁', async () => {
    const lockPath = join(homeDir, CODEX_HOME_LOCK_FILE_NAME)
    const original = JSON.stringify({
      pid: process.pid,
      token: 'live-holder-token',
      createdAt: Date.now() - 60_000
    })
    writeFileSync(lockPath, original, { mode: 0o600 })
    let taskRan = false

    await expect(
      withCodexHomeExecLock(
        homeDir,
        async () => {
          taskRan = true
          return 'should-not-run'
        },
        { timeoutMs: 180, pollMs: 20, staleMs: 100 }
      )
    ).rejects.toMatchObject({
      code: CODEX_HOME_LOCK_TIMEOUT_CODE,
      message: expect.stringMatching(/CODEX_HOME.*稍后重试|稍后重试.*CODEX_HOME/)
    })

    expect(taskRan).toBe(false)
    expect(readFileSync(lockPath, 'utf-8')).toBe(original)
    rmSync(lockPath, { force: true })
  })

  it('token 保护：持锁期间锁文件被外部替换为新 token 时，释放不删除新锁', async () => {
    const lockPath = join(homeDir, CODEX_HOME_LOCK_FILE_NAME)
    const replacement = JSON.stringify({
      pid: process.pid,
      token: 'replacement-new-owner-token',
      createdAt: Date.now()
    })
    await withCodexHomeExecLock(homeDir, async () => {
      writeFileSync(lockPath, replacement, 'utf-8')
    })
    expect(readFileSync(lockPath, 'utf-8')).toBe(replacement)
    rmSync(lockPath, { force: true })
  })

  it('半写/损坏的新锁文件不按空内容立即强删，避免抢走刚 open(wx) 尚未写完的锁', async () => {
    const lockPath = join(homeDir, CODEX_HOME_LOCK_FILE_NAME)
    writeFileSync(lockPath, '{"pid":', { mode: 0o600 })
    await expect(
      withCodexHomeExecLock(homeDir, async () => 'no', { timeoutMs: 120, pollMs: 20 })
    ).rejects.toMatchObject({ code: CODEX_HOME_LOCK_TIMEOUT_CODE })
    expect(readFileSync(lockPath, 'utf-8')).toBe('{"pid":')
    rmSync(lockPath, { force: true })
  })

  it('高并发下所有任务串行通过临界区且无死锁（抖动避免惊群死循环）', async () => {
    let active = 0
    let maxActive = 0
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withCodexHomeExecLock(
          homeDir,
          async () => {
            active += 1
            maxActive = Math.max(maxActive, active)
            await sleep(10)
            active -= 1
          },
          { timeoutMs: 5_000, pollMs: 15 }
        )
      )
    )
    expect(maxActive).toBe(1)
  })
})
