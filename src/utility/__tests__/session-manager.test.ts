import { describe, expect, it, vi } from 'vitest'
import { DshSessionManager } from '../agent-session/session-manager'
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
})
