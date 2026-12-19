import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS, DshSessionManager } from '../agent-session/session-manager'
import type { DshAcpSession } from '../runtime/dsh-acp-client'

interface StubSession {
  closed: boolean
  isClosed: boolean
  close: () => void
}

function stubSession(): StubSession {
  const stub: StubSession = {
    closed: false,
    isClosed: false,
    close() {
      stub.closed = true
      stub.isClosed = true
    }
  }
  return stub
}

const asSession = (stub: StubSession): DshAcpSession => stub as unknown as DshAcpSession

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('DshSessionManager', () => {
  it('reuses one session per key', async () => {
    const manager = new DshSessionManager(10_000)
    const session = stubSession()
    const create = vi.fn(async () => asSession(session))

    const first = await manager.acquire('project:coordinator', create)
    const second = await manager.acquire('project:coordinator', create)

    expect(first).toBe(second)
    expect(create).toHaveBeenCalledTimes(1)
    expect(manager.list()).toHaveLength(1)
  })

  it('closes an idle session and creates a fresh one next time', async () => {
    const manager = new DshSessionManager(60)
    const firstSession = stubSession()
    const secondSession = stubSession()
    const create = vi
      .fn<() => Promise<DshAcpSession>>()
      .mockResolvedValueOnce(asSession(firstSession))
      .mockResolvedValueOnce(asSession(secondSession))

    await manager.acquire('key', create)
    await sleep(150)
    expect(firstSession.closed).toBe(true)
    expect(manager.list()).toHaveLength(0)

    const next = await manager.acquire('key', create)
    expect(next).toBe(secondSession)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('closes all sessions on demand', async () => {
    const manager = new DshSessionManager(10_000)
    const a = stubSession()
    const b = stubSession()
    await manager.acquire('a', async () => asSession(a))
    await manager.acquire('b', async () => asSession(b))

    manager.close('a')
    expect(a.closed).toBe(true)
    expect(manager.list().map((entry) => entry.key)).toEqual(['b'])

    manager.closeAll()
    expect(b.closed).toBe(true)
    expect(manager.list()).toHaveLength(0)
  })

  it('creates once when the same key is acquired while creation is still running', async () => {
    const manager = new DshSessionManager(10_000)
    const session = stubSession()
    let finishCreate: (() => void) | null = null
    const create = vi.fn<() => Promise<DshAcpSession>>().mockImplementation(
      () =>
        new Promise<DshAcpSession>((resolve) => {
          finishCreate = () => resolve(asSession(session))
        })
    )

    const first = manager.acquire('key', create)
    const second = manager.acquire('key', create)
    await sleep(20)
    // 第二次 acquire 落在第一次的创建期间：共用同一次创建，不会再起一个进程
    expect(create).toHaveBeenCalledTimes(1)
    finishCreate!()
    expect(await first).toBe(session)
    expect(await second).toBe(session)
    expect(manager.list()).toHaveLength(1)
  })

  it('retries creation on the next acquire after a failed start', async () => {
    const manager = new DshSessionManager(10_000)
    const session = stubSession()
    const create = vi
      .fn<() => Promise<DshAcpSession>>()
      .mockRejectedValueOnce(new Error('start failed'))
      .mockResolvedValueOnce(asSession(session))

    await expect(manager.acquire('key', create)).rejects.toThrow('start failed')
    expect(manager.list()).toHaveLength(0)
    expect(await manager.acquire('key', create)).toBe(session)
  })

  it('does not reclaim a busy session and reclaims it once it goes idle (2026-12-14 review P1)', async () => {
    // isBusy 由外部控制：true 模拟回合进行中 / 等审批 / 起名旁路中
    let busy = true
    const manager = new DshSessionManager(60, Date.now, (key) => busy && key === 'busy')
    const busySession = stubSession()
    const idleSession = stubSession()
    await manager.acquire('busy', async () => asSession(busySession))
    await manager.acquire('idle', async () => asSession(idleSession))

    await sleep(150)
    // 忙的会话不收，空闲的照收
    expect(busySession.closed).toBe(false)
    expect(idleSession.closed).toBe(true)

    // 忙完之后，下一个空闲周期正常回收
    busy = false
    await sleep(200)
    expect(busySession.closed).toBe(true)
    expect(manager.list()).toHaveLength(0)
  })

  it('keeps a resident session for 30 minutes by default (2026-12-19)', () => {
    // 时限本身在测试里等不到，只钉住默认值；放宽依据见 DEFAULT_SESSION_IDLE_TIMEOUT_MS 的注释
    expect(DEFAULT_SESSION_IDLE_TIMEOUT_MS).toBe(30 * 60_000)
  })
})
