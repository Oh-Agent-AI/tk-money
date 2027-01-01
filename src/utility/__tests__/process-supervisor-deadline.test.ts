import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionProcessSupervisor, supervisorVerdictToAgentStopResult } from '../runtime/process-supervisor'
import { mustHoldResourcesForRunStop } from '../agent-session/stop-result'
import type { ProcessTreeSnapshot } from '../runtime/run-controller'

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  alive: vi.fn(),
  killTree: vi.fn()
}))
vi.mock('../runtime/run-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/run-controller')>()
  return {
    ...actual,
    captureProcessTreeAsync: mocks.capture,
    isProcessAlive: mocks.alive,
    killProcessTree: mocks.killTree,
    isProcessTreeExited: (snapshot: ProcessTreeSnapshot) =>
      snapshot.complete && snapshot.pids.every((pid) => !mocks.alive(pid))
  }
})

const fakePid = 900_000_000
const descendantPid = fakePid + 1
const livePids = new Set<number>()
function fakeChild(exited = false) {
  const child = Object.assign(new EventEmitter(), {
    pid: fakePid,
    exitCode: exited ? 0 as number | null : null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn()
  })
  if (!exited) livePids.add(fakePid)
  const exit = () => {
    livePids.delete(fakePid)
    child.exitCode = 0
    child.emit('exit', 0, null)
  }
  return { child: child as unknown as ChildProcess, exit }
}
function snapshot(pids = [fakePid], complete = true): ProcessTreeSnapshot {
  return { rootPid: fakePid, pids, complete }
}
function afterMs<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  mocks.capture.mockReset()
  mocks.alive.mockReset()
  mocks.killTree.mockReset()
  livePids.clear()
  mocks.alive.mockImplementation((pid: number) => livePids.has(pid))
  // Never signal a real process in deterministic tests (including POSIX group liveness probes).
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (Math.abs(pid) !== fakePid && Math.abs(pid) !== descendantPid) {
      throw new Error('unexpected process probe')
    }
    if (signal !== 0) throw new Error('unexpected real signal')
    if (livePids.has(Math.abs(pid))) return true
    throw Object.assign(new Error('fake process absent'), { code: 'ESRCH' })
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('absolute process supervisor deadlines', () => {
  it('charges final capture and subsequent polling to the same confirmation deadline', async () => {
    const { child } = fakeChild(true)
    livePids.add(descendantPid)
    mocks.capture.mockImplementation(() => afterMs(70, snapshot([fakePid, descendantPid])))
    const supervisor = createSessionProcessSupervisor(child, { exitWaitMs: 100 })
    const started = performance.now()
    const promise = supervisor.stop('bounded-confirmation', { timeoutMs: 100 })
    let done = false
    void promise.then(() => { done = true })
    await vi.advanceTimersByTimeAsync(100)
    expect(done).toBe(true)
    const verdict = await promise
    expect(performance.now() - started).toBe(100)
    expect(verdict).toMatchObject({ rootExited: true, treeCleared: false, outcome: 'timeout' })
    expect(mocks.capture).toHaveBeenCalledWith(fakePid, expect.objectContaining({ timeoutMs: 100 }))
    expect(mustHoldResourcesForRunStop(supervisorVerdictToAgentStopResult(verdict))).toBe(true)
    supervisor.dispose()
  })

  it('aborts an over-budget enumeration and discards even a complete late snapshot', async () => {
    const { child } = fakeChild(true)
    let signal: AbortSignal | undefined
    mocks.capture.mockImplementation((_pid, opts) => {
      signal = opts.signal
      return afterMs(150, snapshot())
    })
    const supervisor = createSessionProcessSupervisor(child, { exitWaitMs: 100 })
    const promise = supervisor.stop('late-capture', { timeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(100)
    const verdict = await promise
    expect(verdict).toMatchObject({ rootExited: true, treeCleared: null, outcome: 'unknown' })
    expect(signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(60)
    expect(supervisor.verdict()).toEqual(verdict)
    expect(mustHoldResourcesForRunStop(supervisorVerdictToAgentStopResult(verdict))).toBe(true)
    supervisor.dispose()
  })

  it('starts grace after the pre-snapshot and TERM, without restarting the total deadline', async () => {
    const fixture = fakeChild()
    mocks.capture.mockImplementationOnce(() => afterMs(70, snapshot()))
      .mockImplementationOnce(() => afterMs(15, snapshot()))
    const started = performance.now()
    const signals: Array<[string, number]> = []
    const supervisor = createSessionProcessSupervisor(fixture.child, {
      gracefulMs: 60,
      exitWaitMs: 100,
      signalTree: (_pid, signal) => {
        signals.push([signal, performance.now() - started])
        if (signal === 'SIGKILL') fixture.exit()
      }
    })
    const promise = supervisor.stop('bounded-stop', { timeoutMs: 300 })
    await vi.advanceTimersByTimeAsync(150)
    const verdict = await promise
    expect(signals).toEqual([['SIGTERM', 70], ['SIGKILL', 130]])
    expect(verdict).toMatchObject({ rootExited: true, treeCleared: true, outcome: 'cancelled' })
    expect(mocks.capture).toHaveBeenNthCalledWith(1, fakePid, expect.objectContaining({ timeoutMs: 150 }))
    expect(mocks.capture).toHaveBeenNthCalledWith(2, fakePid, expect.objectContaining({ timeoutMs: 100 }))
    supervisor.dispose()
  })

  it('bounds a hung asynchronous signal handler and never confirms a live root', async () => {
    const { child } = fakeChild()
    mocks.capture.mockResolvedValue(snapshot())
    const signals = vi.fn().mockImplementation(() => new Promise<void>(() => {}))
    const supervisor = createSessionProcessSupervisor(child, {
      gracefulMs: 100,
      exitWaitMs: 100,
      signalTree: signals
    })
    const promise = supervisor.stop('hung-signal', { timeoutMs: 80 })
    await vi.advanceTimersByTimeAsync(80)
    const verdict = await promise
    expect(verdict).toMatchObject({ rootExited: false, outcome: 'timeout' })
    expect(signals).toHaveBeenCalledTimes(1)
    expect(mustHoldResourcesForRunStop(supervisorVerdictToAgentStopResult(verdict))).toBe(true)
    supervisor.dispose()
  })

  it('keeps incomplete pre-snapshot evidence unknown after a complete post-exit capture', async () => {
    const fixture = fakeChild()
    mocks.capture.mockResolvedValueOnce(snapshot([fakePid], false)).mockResolvedValueOnce(snapshot())
    const supervisor = createSessionProcessSupervisor(fixture.child, {
      gracefulMs: 0,
      exitWaitMs: 100,
      signalTree: () => fixture.exit()
    })
    const promise = supervisor.stop('incomplete-pre', { timeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(10)
    const verdict = await promise
    expect(verdict).toMatchObject({ rootExited: true, treeCleared: null, outcome: 'unknown' })
    expect(mustHoldResourcesForRunStop(supervisorVerdictToAgentStopResult(verdict))).toBe(true)
    supervisor.dispose()
  })

  it('does not treat a missing previous-close snapshot as proof of descendant isolation', async () => {
    const { child } = fakeChild(true)
    mocks.capture.mockResolvedValue(snapshot())
    const supervisor = createSessionProcessSupervisor(child, { exitWaitMs: 100 })
    const promise = supervisor.stop('missing-prior', { timeoutMs: 100, priorSnapshot: null })
    await vi.advanceTimersByTimeAsync(1)
    expect(await promise).toMatchObject({ rootExited: true, treeCleared: null, outcome: 'unknown' })
    supervisor.dispose()
  })
})
