import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import { createAgentDriverCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentSessionEventRecord, AgentSessionStatusRecord } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { AgentStopResult } from '../agent-session/stop-result'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import {
  AgentSessionService,
  type AgentSessionServiceOptions
} from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import { DshAcpSession } from '../runtime/dsh-acp-client'
import {
  captureProcessTreeAsync,
  createAbortError,
  isProcessTreeExited,
  killProcessTree,
  waitForProcessTreeExit,
  type ProcessTreeSnapshot
} from '../runtime/run-controller'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setupProject(store: AdeStore): string {
  return store.createProject({
    name: '会话取消测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor：条件在超时前未满足')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakePromptContext {
  text: string
  options: AgentPromptOptions
  emit: (event: AgentDriverEvent) => void
  /** 这条驱动第几次 prompt（从 1 开始） */
  callIndex: number
  /** 服务创建的第几条驱动（从 0 开始） */
  driverIndex: number
  driverOptions: SessionDriverOptions
}

interface FakeBehavior {
  nativeSessionId?: string
  modelUsed?: string | null
  /** 缺省 true；传 false 模拟没有取消能力的驱动 */
  supportsTurnCancel?: boolean
  capabilityPassport?: AgentCapabilitySnapshot
  closeSession?: (
    options: { timeoutMs?: number } | undefined,
    driver: FakeDriver
  ) => Promise<AgentStopResult>
  stopOwnedProcess?: (
    options: { timeoutMs?: number } | undefined,
    driver: FakeDriver
  ) => Promise<AgentStopResult>
  getStopDiagnostic?: (driver: FakeDriver) => AgentStopResult | null
  prompt?: (context: FakePromptContext) => Promise<AgentPromptResult>
}

/** 与服务交互的假驱动：prompt 收到服务传入的 signal；不带真实进程 */
class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel: boolean
  readonly capabilityPassport?: AgentCapabilitySnapshot
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  stopOwnedProcess?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  getStopDiagnostic?: () => AgentStopResult | null
  closeCalls = 0
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior,
    private readonly index: number
  ) {
    this.supportsTurnCancel = behavior.supportsTurnCancel !== false
    if (behavior.capabilityPassport) this.capabilityPassport = behavior.capabilityPassport
    if (behavior.closeSession) {
      this.closeSession = (options) => behavior.closeSession!(options, this)
    }
    if (behavior.stopOwnedProcess) {
      this.stopOwnedProcess = (options) => behavior.stopOwnedProcess!(options, this)
    }
    if (behavior.getStopDiagnostic) {
      this.getStopDiagnostic = () => behavior.getStopDiagnostic!(this)
    }
  }

  get sessionId(): string {
    return this.behavior.nativeSessionId ?? ''
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: this.behavior.modelUsed ?? null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) {
      return this.behavior.prompt({
        text,
        options,
        emit,
        callIndex: this.promptCalls.length,
        driverIndex: this.index,
        driverOptions: this.driverOptions
      })
    }
    emit({ type: 'text', text: `echo:${text}` })
    emit({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: `echo:${text}` }
  }

  close(): void {
    this.closeCalls += 1
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Fixture {
  store: AdeStore
  service: AgentSessionService
  projectId: string
  dataDir: string
  drivers: FakeDriver[]
  events: AgentSessionEventRecord[]
}

function setup(
  behavior: FakeBehavior = {},
  options: {
    createSession?: AgentSessionServiceOptions['createSession']
    /** 空闲回收用例注入更短的空闲时限（默认 30 分钟，测试里等不到） */
    idleTimeoutMs?: number
  } = {}
): Fixture {
  const dir = makeTempDir('agent-session-cancel-')
  const store = new AdeStore(':memory:')
  // 取消用例不验证自动起名，关掉旁路读取标题
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const events: AgentSessionEventRecord[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: options.createSession ?? ((driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior, drivers.length)
      drivers.push(driver)
      return driver
    }),
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {})
  })
  service.onEvent((record) => events.push(record))
  let disposed = false
  cleanups.push(() => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  })
  return { store, service, projectId: setupProject(store), dataDir: dir, drivers, events }
}

/** 像真实 DSH/Codex 驱动一样：signal abort 时以 AbortError 结束 prompt */
function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) {
      reject(new Error('服务必须把 AbortSignal 传给 prompt'))
      return
    }
    if (signal.aborted) {
      reject(createAbortError('fake prompt cancelled'))
      return
    }
    signal.addEventListener('abort', () => reject(createAbortError('fake prompt cancelled')), {
      once: true
    })
  })
}

describe('AgentSessionService lifecycle: close is not cancel, resume restores the same session', () => {
  it('close during an active turn ends it as an error (not cancelled), denies pending permissions, keeps the transcript and is resumable', async () => {
    const pending = deferred<AgentPromptResult>()
    let permissionDecision: Promise<unknown> | undefined
    const fx = setup({
      nativeSessionId: 'native-close',
      prompt: async ({ driverOptions, driverIndex, emit, text }) => {
        if (driverIndex > 0) {
          emit({ type: 'text', text: `恢复后:${text}` })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: `恢复后:${text}` }
        }
        permissionDecision = Promise.resolve(
          driverOptions.onPermission?.({
            requestId: 21,
            sessionId: 'native-close',
            title: '写文件',
            options: [{ optionId: 'allow', name: '允许' }]
          })
        )
        return pending.promise
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    const sending = fx.service.send(session.id, '正在跑的任务')
    await waitFor(() => fx.events.some((record) => record.event.type === 'permission'))

    // 结束会话不是取消当前回合：close 收掉进程，在途 prompt 由驱动以普通错误收尾
    fx.service.close(session.id)
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    pending.reject(new Error('fake driver session closed'))
    await expect(sending).rejects.toThrow('fake driver session closed')

    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.drivers[0].isClosed).toBe(true)
    expect(fx.drivers[0].closeCalls).toBe(1)
    // 关闭让挂起审批按拒绝失效（不是 5 分钟后才悬空 resolver）
    await expect(permissionDecision).resolves.toBeNull()
    const rows = fx.service.listEvents(session.id)
    expect(rows.map((event) => event.type)).toContain('permission-answer')
    expect(rows.map((event) => event.type)).toContain('user')
    // 没有伪造 turn-end{cancelled}：close 的失败仍是失败
    expect(
      rows.some(
        (event) =>
          event.type === 'turn-end' &&
          (event.payload as { stopReason?: string }).stopReason === 'cancelled'
      )
    ).toBe(false)
    expect(fx.service.listSessionSummaries(fx.projectId)[0]).toMatchObject({
      id: session.id,
      status: 'closed',
      resident: false
    })
    // 重复 close 幂等：不会多关一次驱动
    fx.service.close(session.id)
    expect(fx.drivers[0].closeCalls).toBe(1)

    // 关闭后会话记录和对话都还在，resume 用同一个 nativeSessionId 重新拉起
    const resumed = await fx.service.resume(session.id)
    expect(resumed.id).toBe(session.id)
    expect(resumed.status).toBe('active')
    expect(fx.drivers).toHaveLength(2)
    expect(fx.drivers[1].driverOptions.resumeSessionId).toBe('native-close')
    expect(fx.service.listEvents(session.id).filter((event) => event.type === 'user')).toHaveLength(1)

    const next = await fx.service.send(session.id, '继续聊')
    expect(next.stopReason).toBe('end_turn')
    expect(next.text).toBe('恢复后:继续聊')
    expect(fx.service.listEvents(session.id).filter((event) => event.type === 'user')).toHaveLength(2)
  })

  it('send on a closed session re-acquires a driver with the stored native session id and marks the record active again', async () => {
    const fx = setup({
      nativeSessionId: 'native-reopen',
      prompt: async ({ emit, text }) => {
        emit({ type: 'text', text: `回复:${text}` })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: `回复:${text}` }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    await fx.service.send(session.id, '第一轮')
    fx.service.close(session.id)
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.service.listSessionSummaries(fx.projectId)[0]).toMatchObject({
      status: 'closed',
      resident: false
    })

    // 不显式 resume，直接 send 也会按记录里的原生会话 id 续接，并把状态恢复为 active
    const result = await fx.service.send(session.id, '关掉后直接发')
    expect(result.stopReason).toBe('end_turn')
    expect(result.text).toBe('回复:关掉后直接发')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    expect(fx.drivers).toHaveLength(2)
    expect(fx.drivers[1].driverOptions.resumeSessionId).toBe('native-reopen')
    expect(fx.service.listSessionSummaries(fx.projectId)[0]).toMatchObject({
      status: 'active',
      resident: true
    })

    // 已经 active 且 resident 时再 resume：不新建驱动、不丢历史
    const resumed = await fx.service.resume(session.id)
    expect(resumed.status).toBe('active')
    expect(fx.drivers).toHaveLength(2)
    expect(fx.service.listEvents(session.id).filter((event) => event.type === 'user')).toHaveLength(2)
  })
})

describe('AgentSessionService.cancelTurn', () => {
  it('aborts the active turn signal, normalizes cancellation, keeps the session and driver alive, then allows another send', async () => {
    let seenSignal: AbortSignal | undefined
    const fx = setup({
      nativeSessionId: 'native-cancel',
      prompt: async ({ options, emit, callIndex, text }) => {
        if (callIndex === 1) {
          seenSignal = options.signal
          emit({ type: 'text', text: '已输出的半段' })
          return await waitForAbort(options.signal)
        }
        emit({ type: 'text', text: `继续:${text}` })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: `继续:${text}` }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })

    // 还没有进入驱动的回合：明确 false
    expect(fx.service.cancelTurn(session.id)).toBe(false)

    const sending = fx.service.send(session.id, '长任务')
    await waitFor(() => seenSignal !== undefined)
    expect(seenSignal!.aborted).toBe(false)

    expect(fx.service.cancelTurn(session.id)).toBe(true)
    expect(seenSignal!.aborted).toBe(true)
    // 结算前重复请求：幂等 true，不改变“正在取消”的语义
    expect(fx.service.cancelTurn(session.id)).toBe(true)

    const result = await sending
    // DSH/Codex reject 的 AbortError 在服务层归一为可区分的 stopReason，而不是抛出普通错误
    expect(result.stopReason).toBe('cancelled')
    expect(result.text).toBe('已输出的半段')

    // 不关闭会话、不关驱动进程：记录还是 active，常驻句柄原样可复用
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    expect(fx.drivers).toHaveLength(1)
    expect(fx.drivers[0].isClosed).toBe(false)
    expect(fx.drivers[0].closeCalls).toBe(0)
    expect(fx.service.listSessionSummaries(fx.projectId)[0]?.resident).toBe(true)

    // 回合结束后不再有活动回合
    expect(fx.service.cancelTurn(session.id)).toBe(false)

    // 事件流里取消可辨认：有一条 turn-end{cancelled}，没有被当成普通 error
    const rows = fx.service.listEvents(session.id)
    expect(rows.map((event) => event.type)).not.toContain('error')
    const cancelledEnds = rows.filter(
      (event) =>
        event.type === 'turn-end' &&
        (event.payload as { stopReason?: string }).stopReason === 'cancelled'
    )
    expect(cancelledEnds).toHaveLength(1)

    // 取消后同一条会话、同一条驱动仍能正常发下一条
    const next = await fx.service.send(session.id, '下一句')
    expect(next.stopReason).toBe('end_turn')
    expect(next.text).toBe('继续:下一句')
    expect(fx.drivers).toHaveLength(1)
    expect(fx.drivers[0].promptCalls).toHaveLength(2)
    expect(fx.drivers[0].promptCalls[1].options.signal?.aborted).toBe(false)
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
  })

  it('returns false when there is no active turn (before send, unknown session, after a normal turn)', async () => {
    const fx = setup()
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })

    expect(fx.service.cancelTurn(session.id)).toBe(false)
    expect(fx.service.cancelTurn('sess_missing')).toBe(false)

    const result = await fx.service.send(session.id, '普通回合')
    expect(result.stopReason).toBe('end_turn')
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    // 正常结束只有驱动自己的 turn-end{end_turn}，没有伪造的 cancelled
    const turnEnds = fx.service
      .listEvents(session.id)
      .filter((event) => event.type === 'turn-end')
    expect(turnEnds.map((event) => event.payload)).toEqual([
      { type: 'turn-end', stopReason: 'end_turn' }
    ])
    expect(fx.drivers[0].promptCalls[0].options.signal?.aborted).toBe(false)
  })

  it('cancels only the target session: another session keeps running and completes normally', async () => {
    const seenSignals: Array<AbortSignal | undefined> = []
    const releaseB = deferred()
    const fx = setup({
      prompt: async ({ options, emit, driverIndex }) => {
        seenSignals[driverIndex] = options.signal
        if (driverIndex === 1) {
          await releaseB.promise
          emit({ type: 'text', text: 'B 完成' })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: 'B 完成' }
        }
        return await waitForAbort(options.signal)
      }
    })
    const a = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const b = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })

    const sendingA = fx.service.send(a.id, 'A 长任务')
    const sendingB = fx.service.send(b.id, 'B 长任务')
    await waitFor(() => seenSignals[0] !== undefined && seenSignals[1] !== undefined)

    expect(fx.service.cancelTurn(a.id)).toBe(true)
    expect(seenSignals[0]!.aborted).toBe(true)
    // B 的 signal 没有被 abort，也没被别人的取消牵连
    expect(seenSignals[1]!.aborted).toBe(false)
    let bSettled = false
    void sendingB.then(() => {
      bSettled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(bSettled).toBe(false)

    const resultA = await sendingA
    expect(resultA.stopReason).toBe('cancelled')
    expect(fx.store.getAgentSession(a.id)?.status).toBe('active')
    expect(fx.store.getAgentSession(b.id)?.status).toBe('active')

    releaseB.resolve()
    const resultB = await sendingB
    expect(resultB.stopReason).toBe('end_turn')
    expect(resultB.text).toBe('B 完成')
    expect(fx.drivers[1].isClosed).toBe(false)
    expect(fx.store.getAgentSession(b.id)?.status).toBe('active')
  })

  it('does not cancel a queued next turn: only the active turn is aborted, the queued turn runs afterwards with a fresh signal', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const order: string[] = []
    const fx = setup({
      prompt: async ({ options, emit, callIndex }) => {
        signals[callIndex - 1] = options.signal
        order.push(`start:${callIndex}`)
        if (callIndex === 1) {
          try {
            return await waitForAbort(options.signal)
          } finally {
            order.push('end:1')
          }
        }
        // 排队中的第二回合：拿到的是新的、未 aborted 的 signal，正常完成
        expect(options.signal?.aborted).toBe(false)
        emit({ type: 'text', text: '第二回合完成' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        order.push('end:2')
        return { stopReason: 'end_turn', text: '第二回合完成' }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })

    const first = fx.service.send(session.id, '第一回合')
    await waitFor(() => fx.drivers[0].promptCalls.length === 1)
    // 第二次 send 已在同一会话的发送队列里等待，还没进入驱动
    const second = fx.service.send(session.id, '第二回合')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fx.drivers[0].promptCalls).toHaveLength(1)

    // 取消只 abort 当前活动的第一回合；排队中的第二回合不被误称取消
    expect(fx.service.cancelTurn(session.id)).toBe(true)
    const firstResult = await first
    expect(firstResult.stopReason).toBe('cancelled')

    const secondResult = await second
    expect(secondResult.stopReason).toBe('end_turn')
    expect(secondResult.text).toBe('第二回合完成')
    expect(signals).toHaveLength(2)
    expect(signals[0]!.aborted).toBe(true)
    expect(signals[1]!.aborted).toBe(false)
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2'])
    expect(fx.drivers[0].promptCalls[1].text).toContain('第二回合')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
  })

  it('rejects pending permission requests of the cancelled turn so the resolver does not hang around', async () => {
    let permissionDecision: Promise<unknown> | undefined
    const fx = setup({
      prompt: async ({ options, driverOptions }) => {
        permissionDecision = Promise.resolve(
          driverOptions.onPermission?.({
            requestId: 7,
            sessionId: 'native',
            title: '危险操作',
            options: [{ optionId: 'allow', name: '允许' }]
          })
        )
        return await waitForAbort(options.signal)
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    const sending = fx.service.send(session.id, '等审批的回合')
    await waitFor(() =>
      fx.events.some((record) => record.event.type === 'permission')
    )

    expect(fx.service.cancelTurn(session.id)).toBe(true)
    const result = await sending
    expect(result.stopReason).toBe('cancelled')
    // 挂起的审批按拒绝收尾（optionId=null），不会把会话的空闲回收拖上 5 分钟
    await expect(permissionDecision).resolves.toBeNull()
    const answer = fx.service
      .listEvents(session.id)
      .find((event) => event.type === 'permission-answer')
    expect(answer?.payload).toMatchObject({ optionId: null })
  })

  it('returns false for a cli_zcode handle without root-turn cancel support, does not abort its signal, and lets the turn finish normally', async () => {
    const started = deferred()
    let capturedSignal: AbortSignal | undefined
    const unsupportedCancelPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_zcode',
      adapterVersion: 'test-no-cancel-v1',
      claims: [
        { key: 'cancel.turn', state: 'unsupported' },
        { key: 'cancel.descendants', state: 'unsupported' }
      ]
    })
    class NonCancellableZcodeHandle implements AgentSessionHandle {
      readonly capabilities = { streams: false, structuredOutput: false } as const
      readonly supportsTurnCancel = false
      readonly capabilityPassport = unsupportedCancelPassport
      private currentId = 'zcode-native-pending'
      private closed = false
      constructor() {}
      get sessionId(): string { return this.currentId }
      get isClosed(): boolean { return this.closed }
      async start(): Promise<{ sessionId: string }> { return { sessionId: this.currentId } }
      async prompt(_text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
        capturedSignal = options.signal
        started.resolve()
        await new Promise((resolve) => setTimeout(resolve, 250))
        this.currentId = 'zcode-native-1'
        return { stopReason: 'end_turn', text: 'zcode 回复' }
      }
      close(): void { this.closed = true }
      async waitForExit(): Promise<void> {}
    }
    const fx = setup({}, {
      createSession: (options) => {
        return new NonCancellableZcodeHandle()
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_zcode'
    })
    expect(session.runtimeId).toBe('cli_zcode')
    expect(fx.service.getStopCapabilities(session.id)).toMatchObject({
      legacyTurnCancel: false,
      cancelTurn: { state: 'unsupported', verified: false },
      cancelDescendants: { state: 'unsupported', verified: false },
      rootTurnCancelScope: 'none',
      descendantsStopAvailable: false
    })

    const sending = fx.service.send(session.id, 'zcode 长任务')
    await started.promise
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    expect(capturedSignal?.aborted).toBe(false)

    const result = await sending
    expect(result.stopReason).toBe('end_turn')
    expect(result.text).toBe('zcode 回复')
    expect(fx.store.getAgentSession(session.id)?.nativeSessionId).toBe('zcode-native-1')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    expect(fx.service.cancelTurn(session.id)).toBe(false)
  }, 20_000)

  it('routes AGENT_SESSION_CANCEL_TURN through the utility IPC handler (no active turn -> false)', async () => {
    const dir = makeTempDir('agent-session-cancel-ipc-')
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    try {
      const response = await runtime.handleRequest({
        id: 'cancel-1',
        method: IPC_CHANNELS.AGENT_SESSION_CANCEL_TURN,
        params: { sessionId: 'sess_missing' }
      })
      expect(response).toMatchObject({ ok: true, result: false })
    } finally {
      runtime.store.close()
    }
  })

  it('drives a real DshAcpSession end to end: the service signal makes ACP send session/cancel and the next turn still runs', async () => {
    const dir = makeTempDir('agent-session-cancel-acp-')
    const script = join(dir, 'acp-agent.mjs')
    writeFileSync(
      script,
      [
        "import readline from 'node:readline'",
        "const rl = readline.createInterface({ input: process.stdin })",
        "const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')",
        "const update = (text) => send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })",
        'let promptId = null',
        'let promptCount = 0',
        'let cancelSeen = false',
        "rl.on('line', (line) => {",
        '  const msg = JSON.parse(line)',
        "  if (msg.method === 'initialize') {",
        '    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })',
        "  } else if (msg.method === 'session/new') {",
        "    send({ id: msg.id, result: { sessionId: 'sess-1', configOptions: [] } })",
        "  } else if (msg.method === 'session/prompt') {",
        '    promptCount++',
        '    if (promptCount === 1) {',
        '      promptId = msg.id',
        "      update('partial')",
        '    } else {',
        "      update('after-cancel:cancelled=' + cancelSeen)",
        "      send({ id: msg.id, result: { stopReason: 'end_turn' } })",
        '    }',
        "  } else if (msg.method === 'session/cancel') {",
        '    cancelSeen = true',
        "    send({ id: promptId, result: { stopReason: 'cancelled' } })",
        '  }',
        '})'
      ].join('\n'),
      'utf-8'
    )

    const store = new AdeStore(':memory:')
    store.updateAppSettings({ agentAutoName: false })
    const streamed: AgentSessionEventRecord[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (options) =>
        new DshAcpSession({
          ...options,
          commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
        })
    })
    service.onEvent((record) => streamed.push(record))
    try {
      const projectId = setupProject(store)
      const session = await service.open({ projectId, agentRole: 'coordinator' })
      const sending = service.send(session.id, '长任务')
      await waitFor(() =>
        streamed.some(
          (record) =>
            record.event.type === 'text' &&
            (record.event.payload as { text?: string }).text === 'partial'
        )
      )

      expect(service.cancelTurn(session.id)).toBe(true)
      const result = await sending
      expect(result.stopReason).toBe('cancelled')
      expect(result.text).toBe('partial')
      // Cancel Turn 只证明根回合结算：事件写明后代未验证、收到请求不等于实际结束
      const cancelledTurnEnd = streamed.find(
        (record) =>
          record.event.type === 'turn-end' &&
          (record.event.payload as { stopReason?: string }).stopReason === 'cancelled'
      )
      expect(cancelledTurnEnd?.event.payload).toMatchObject({
        stopOutcome: 'cancelled',
        stopScope: 'root_turn',
        stopMechanism: 'turn_cancel',
        stopDescendants: 'not_verified',
        stopConfirmed: false,
        requestAcceptedOnly: true
      })

      // 同一条 ACP 会话紧接着再发：脚本确认收到过 session/cancel，第二回合正常完成
      const next = await service.send(session.id, '取消后再来')
      expect(next.stopReason).toBe('end_turn')
      expect(next.text).toBe('after-cancel:cancelled=true')
      expect(service.cancelTurn(session.id)).toBe(false)
    } finally {
      await service.closeAllAndWait()
      store.close()
    }
  }, 30_000)
})

describe('AgentSessionService active turn records, queued cancellation and late-event attribution', () => {
  it('records sessionId/turnId/attemptId on queued and active turns (runId null for interactive), and clears after settlement', async () => {
    const fx = setup({
      prompt: async ({ options, emit, callIndex }) => {
        if (callIndex === 1) {
          emit({ type: 'status', stage: 'thinking', attemptId: options.attemptId })
          emit({ type: 'text', text: '半段', attemptId: options.attemptId })
          return await waitForAbort(options.signal)
        }
        emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
        return { stopReason: 'end_turn', text: '排队回合完成' }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)

    const sending = fx.service.send(session.id, '长任务')
    await waitFor(() => fx.events.some((record) => record.event.type === 'text'))
    const active = fx.service.getActiveTurn(session.id)!
    expect(active).toMatchObject({
      sessionId: session.id,
      runId: null,
      state: 'running',
      cancellable: true
    })
    expect(active.turnId).toMatch(/^turn_/)
    expect(active.attemptId).toMatch(/^attempt_/)
    expect(active.attribution).toBe('known')

    // 排队中的下一回合也有完整回合身份，且与活动回合不同
    const queuedSending = fx.service.send(session.id, '排队回合')
    await waitFor(() => fx.service.listQueuedTurns(session.id).length === 1)
    const queued = fx.service.listQueuedTurns(session.id)[0]
    expect(queued).toMatchObject({
      sessionId: session.id,
      runId: null,
      state: 'queued',
      attribution: 'unknown'
    })
    expect(queued.turnId).not.toBe(active.turnId)
    expect(queued.attemptId).not.toBe(active.attemptId)
    expect(fx.service.getTurnRecord(queued.turnId)?.state).toBe('queued')

    // 宿主落库的 user 事件带可信 turnId/attemptId；匹配当前 attempt 的驱动事件归属 known
    const userRecord = fx.events.find(
      (record) => record.event.type === 'user' && record.turnId === active.turnId
    )
    expect(userRecord).toMatchObject({
      turnId: active.turnId,
      attemptId: active.attemptId,
      runId: null,
      attribution: 'known'
    })
    const textRecord = fx.events.find(
      (record) => record.event.type === 'text' && record.turnId === active.turnId
    )
    expect(textRecord).toMatchObject({
      turnId: active.turnId,
      attemptId: active.attemptId,
      attribution: 'known'
    })

    expect(fx.service.cancelTurn(session.id)).toBe(true)
    const firstResult = await sending
    expect(firstResult.stopReason).toBe('cancelled')
    expect(firstResult.text).toBe('半段')
    const queuedResult = await queuedSending
    expect(queuedResult.stopReason).toBe('end_turn')
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)
    expect(fx.service.getTurnRecord(active.turnId)).toBeNull()
    expect(fx.service.getTurnRecord(queued.turnId)).toBeNull()
  })

  it('checks the cancellation signal of a queued turn before dispatch: the driver is not called for it', async () => {
    const releaseFirst = deferred()
    const fx = setup({
      prompt: async ({ options, emit, text }) => {
        if (text === '第一回合') {
          await releaseFirst.promise
          emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
          return { stopReason: 'end_turn', text: '第一回合完成' }
        }
        emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
        return { stopReason: 'end_turn', text: '不应执行的排队回合' }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    const first = fx.service.send(session.id, '第一回合')
    await waitFor(() => fx.drivers[0].promptCalls.length === 1)
    const queuedSignal = new AbortController()
    const second = fx.service.send(session.id, '被取消的排队回合', {
      signal: queuedSignal.signal
    })
    await waitFor(() => fx.service.listQueuedTurns(session.id).length === 1)
    expect(fx.drivers[0].promptCalls).toHaveLength(1)

    // 排队期间收到取消信号：真正 dispatch 前检查到 aborted，不调用驱动
    queuedSignal.abort()
    releaseFirst.resolve()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.stopReason).toBe('end_turn')
    expect(secondResult.stopReason).toBe('cancelled')
    expect(secondResult.text).toBe('')
    expect(fx.drivers[0].promptCalls).toHaveLength(1)
    expect(fx.drivers[0].promptCalls[0].text).toBe('第一回合')
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    // 被取消的排队回合仍留下可辨认的 user / turn-end{cancelled} 事件
    const rows = fx.service.listEvents(session.id)
    expect(rows.filter((event) => event.type === 'user')).toHaveLength(2)
    expect(
      rows.some(
        (event) =>
          event.type === 'turn-end' &&
          (event.payload as { stopReason?: string }).stopReason === 'cancelled'
      )
    ).toBe(true)
  })

  it('drops events from an old attempt after a new turn starts, and marks unverifiable protocol events unknown', async () => {
    let firstAttemptId: string | undefined
    const statuses: AgentSessionStatusRecord[] = []
    const fx = setup({
      prompt: async ({ options, emit, text, callIndex }) => {
        if (callIndex === 1) {
          firstAttemptId = options.attemptId
          emit({ type: 'text', text: '第一回合正文', attemptId: options.attemptId })
          emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
          return { stopReason: 'end_turn', text: '第一回合正文' }
        }
        // 新回合已开始：旧 attemptId 的迟到 status/text 必须被丢弃
        emit({ type: 'status', stage: 'thinking', attemptId: firstAttemptId })
        emit({ type: 'text', text: '旧回合迟到碎片', attemptId: firstAttemptId })
        // 协议无法区分（不带 attemptId/turnId）的事件标 unknown，不给当前回合记 known
        emit({ type: 'text', text: '无标识碎片' })
        // 当前 attempt 的事件正常归属
        emit({ type: 'status', stage: 'writing', attemptId: options.attemptId })
        emit({ type: 'text', text: '新回合正文', attemptId: options.attemptId })
        emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
        return { stopReason: 'end_turn', text: '新回合正文' }
      }
    })
    fx.service.onStatus((record) => statuses.push(record))
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })
    const firstResult = await fx.service.send(session.id, '第一回合')
    expect(firstResult.text).toBe('第一回合正文')
    const expectedFirstAttempt = firstAttemptId!
    expect(expectedFirstAttempt).toBeTruthy()

    const secondResult = await fx.service.send(session.id, '第二回合')
    expect(secondResult.stopReason).toBe('end_turn')
    expect(secondResult.text).toBe('新回合正文')

    // 旧回合迟到碎片没有进入事件流或返回文本
    const rows = fx.service.listEvents(session.id)
    expect(
      rows.some(
        (event) =>
          event.type === 'text' &&
          String((event.payload as { text?: string }).text ?? '').includes('旧回合迟到碎片')
      )
    ).toBe(false)
    // 旧 attempt 的迟到 status 被丢弃；当前 attempt 的 status 带当前回合归属
    expect(statuses.some((record) => record.attemptId === expectedFirstAttempt)).toBe(false)
    const currentStatus = statuses.find((record) => record.stage === 'writing')
    expect(currentStatus).toBeDefined()
    expect(currentStatus!.turnId).toMatch(/^turn_/)
    expect(currentStatus!.attemptId).toMatch(/^attempt_/)
    expect(currentStatus!.attemptId).not.toBe(expectedFirstAttempt)
    expect(currentStatus!.attribution).toBe('known')

    // 无标识事件仍被记录，但明确标 unknown，而不是冒充 known
    const unknownRecord = fx.events.find(
      (record) =>
        record.event.type === 'text' &&
        (record.event.payload as { text?: string }).text === '无标识碎片'
    )
    expect(unknownRecord).toBeDefined()
    expect(unknownRecord!.attribution).toBe('unknown')
    expect(unknownRecord!.turnId).toBeTruthy()
  })

  it('cancelQueuedInput drops the queued input entirely: no user event, no driver call, no turn-end', async () => {
    const releaseFirst = deferred()
    const fx = setup({
      prompt: async ({ options, emit, text }) => {
        if (text.includes('第一回合')) {
          await releaseFirst.promise
          emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
          return { stopReason: 'end_turn', text: '第一回合完成' }
        }
        emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
        return { stopReason: 'end_turn', text: `ok:${text}` }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator'
    })

    const first = fx.service.send(session.id, '第一回合')
    await waitFor(() => fx.drivers[0].promptCalls.length === 1)
    const dropped = fx.service.send(session.id, '被取消的排队输入')
    const kept = fx.service.send(session.id, '保留的排队输入')
    await waitFor(() => fx.service.listQueuedTurns(session.id).length === 2)

    const queued = fx.service.listQueuedTurns(session.id)
    const droppedTurnId = queued[0].turnId
    expect(fx.service.cancelQueuedInput(session.id, droppedTurnId)).toBe(true)
    // 取消后立刻移出队列；已经不在排队的 id 再取消返回 false
    expect(fx.service.listQueuedTurns(session.id).map((turn) => turn.turnId)).toEqual([queued[1].turnId])
    expect(fx.service.cancelQueuedInput(session.id, droppedTurnId)).toBe(false)

    releaseFirst.resolve()
    const [firstResult, droppedResult, keptResult] = await Promise.all([first, dropped, kept])
    expect(firstResult.stopReason).toBe('end_turn')
    expect(droppedResult.stopReason).toBe('cancelled')
    expect(droppedResult.text).toBe('')
    expect(keptResult.stopReason).toBe('end_turn')
    expect(keptResult.text).toContain('保留的排队输入')

    // 驱动只被调用两次：被取消的排队输入从未派发
    expect(fx.drivers[0].promptCalls).toHaveLength(2)
    expect(
      fx.drivers[0].promptCalls.some((call) => call.text.includes('被取消的排队输入'))
    ).toBe(false)

    // 事件流里没有这条输入：既没有它的 user 事件，也没有为它补的 turn-end
    const rows = fx.service.listEvents(session.id)
    expect(rows.filter((event) => event.type === 'user')).toHaveLength(2)
    expect(
      rows.some(
        (event) =>
          event.type === 'user' &&
          String((event.payload as { text?: string }).text ?? '').includes('被取消的排队输入')
      )
    ).toBe(false)
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)
    expect(fx.service.getTurnRecord(droppedTurnId)).toBeNull()
  })
})

describe('AgentSessionService Cancel Turn / Close Session / Stop Run stop semantics', () => {
  function createLinkedRun(
    fx: Fixture,
    runtimeId: 'cli_dsh' | 'cli_zcode' = 'cli_dsh',
    workDir = makeTempDir('agent-session-stop-work-')
  ): { taskId: string; runId: string; workDir: string } {
    const task = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      title: '停止语义测试任务',
      description: '验证业务 Run 停止与资源回收。',
      agentRole: 'coordinator',
      execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
    })
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId,
      modelUsed: null,
      triggeredBy: 'user',
      status: 'running'
    })
    return { taskId: task.id, runId: run.id, workDir }
  }

  it('Stop Run stops the bound run turn, cancels queued turns, closes the session but keeps history', async () => {
    const fx = setup({
      nativeSessionId: 'native-stop-run',
      // task_run 会话不挂人工审批（驱动收到权限请求按取消处理），这里只验证停止与资源回收
      prompt: async ({ options }) => await waitForAbort(options.signal)
    })
    const { runId, workDir } = createLinkedRun(fx)
    const session = await fx.service.openForRun({
      runId,
      inputVersion: 'input-v1',
      configurationFingerprint: 'config-v1',
      workDir
    })
    const sending = fx.service.send(session.id, '业务长任务', { runId })
    await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
    const queuedSending = fx.service.send(session.id, '排队的后续任务', { runId })
    await waitFor(() => fx.service.listQueuedTurns(session.id).length === 1)

    const stop = await fx.service.stopRun(runId, { timeoutMs: 500, settleTimeoutMs: 1_500 })
    expect(stop).toMatchObject({
      runId,
      outcome: 'stopped',
      confirmed: true,
      scope: 'session',
      mechanism: 'local_close',
      descendants: 'not_verified',
      stage: 'stopped',
      inFlight: 'settled'
    })
    expect(stop.capabilities).toMatchObject({
      rootTurnCancelScope: 'root_turn',
      descendantsStopAvailable: false
    })
    expect(fx.service.getRunStopResult(runId)?.outcome).toBe('stopped')
    expect(fx.service.getRunStopState(runId)).toMatchObject({
      stage: 'stopped',
      result: { outcome: 'stopped' }
    })

    // 请求后立即生效：活动与排队回合都不再调用驱动
    const first = await sending
    expect(first.stopReason).toBe('cancelled')
    const queued = await queuedSending
    expect(queued.stopReason).toBe('cancelled')
    expect(fx.drivers[0].promptCalls).toHaveLength(1)

    // 确认停止后会话关闭、进程句柄关闭，但历史事件保留
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.drivers[0].isClosed).toBe(true)
    expect(fx.drivers[0].closeCalls).toBe(1)
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)
    const rows = fx.service.listEvents(session.id)
    expect(rows.some((event) => event.type === 'user')).toBe(true)
    expect(
      rows.some(
        (event) =>
          event.type === 'turn-end' &&
          (event.payload as { stopReason?: string }).stopReason === 'cancelled'
      )
    ).toBe(true)
  })

  it('Close Session rejects pending permission requests immediately and keeps the transcript', async () => {
    const pending = deferred<AgentPromptResult>()
    let permissionDecision: Promise<unknown> | undefined
    const fx = setup({
      nativeSessionId: 'native-close-permission',
      prompt: async ({ driverOptions }) => {
        permissionDecision = Promise.resolve(
          driverOptions.onPermission?.({
            requestId: 32,
            sessionId: 'native-close-permission',
            title: '写入外部副作用',
            options: [{ optionId: 'allow', name: '允许' }]
          })
        )
        return pending.promise
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const sending = fx.service.send(session.id, '等待审批的回合')
    await waitFor(() => fx.events.some((record) => record.event.type === 'permission'))

    const stop = await fx.service.closeSession(session.id, { timeoutMs: 500 })
    expect(stop).toMatchObject({
      outcome: 'stopped',
      confirmed: true,
      mechanism: 'local_close',
      scope: 'session'
    })
    await expect(permissionDecision).resolves.toBeNull()
    pending.reject(new Error('fake driver session closed'))
    await expect(sending).rejects.toThrow('fake driver session closed')

    const rows = fx.service.listEvents(session.id)
    expect(rows.some((event) => event.type === 'user')).toBe(true)
    expect(rows.some((event) => event.type === 'permission-answer')).toBe(true)
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.drivers[0].isClosed).toBe(true)
  })

  it('Stop Run reports timeout/failed/unknown without pretending stopped and blocks further dispatch until reconciled', async () => {
    for (const scenario of [
      { outcome: 'timeout' as const, detail: 'session/close timed out after 100ms' },
      { outcome: 'failed' as const, detail: 'session/close failed: permission denied' },
      { outcome: 'unknown' as const, detail: 'session/close was not confirmed' }
    ]) {
      const fx = setup({
        closeSession: async () => ({
          outcome: scenario.outcome,
          scope: 'session',
          confirmed: false,
          mechanism: 'session_close',
          descendants: 'unknown',
          processExited: false,
          detail: scenario.detail
        }),
        prompt: async ({ options }) => await waitForAbort(options.signal)
      })
      const { runId, workDir } = createLinkedRun(fx)
      const session = await fx.service.openForRun({
        runId,
        inputVersion: 'input-v1',
        configurationFingerprint: 'config-v1',
        workDir
      })
      const sending = fx.service.send(session.id, '无法确认停止的任务', { runId })
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)

      const stop = await fx.service.stopRun(runId, { timeoutMs: 100, settleTimeoutMs: 500 })
      expect(stop).toMatchObject({
        runId,
        outcome: scenario.outcome,
        confirmed: false,
        scope: 'session',
        mechanism: 'session_close',
        stage: 'unknown'
      })
      expect(stop.detail).toContain(scenario.detail)
      expect(stop.inFlight).not.toBe('none')
      const result = await sending
      expect(result.stopReason).toBe('cancelled')

      // 未确认停止：保留会话记录与历史，但阻断继续派工/转交，不冒充已停止
      expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
      expect(fx.service.listEvents(session.id).some((event) => event.type === 'user')).toBe(true)
      await expect(fx.service.send(session.id, '不应继续派工')).rejects.toThrow(/停止未确认/)
      expect(fx.service.getRunStopResult(runId)?.outcome).toBe(scenario.outcome)
    }
  }, 30_000)

  it.each(['none', 'unconfirmed', 'confirmed'] as const)(
    'process_exited receipt requires independent descendant isolation: %s',
    async (fallback) => {
      let calls = 0
      const primary: AgentStopResult = {
        outcome: 'stopped',
        scope: 'session',
        confirmed: false,
        mechanism: 'process_tree',
        descendants: 'not_verified',
        processExited: true
      }
      const fx = setup({
        closeSession: async () => primary,
        ...(fallback === 'none'
          ? {}
          : {
              stopOwnedProcess: async (_options, driver) => {
                calls++
                if (fallback === 'confirmed') driver.close()
                return {
                  outcome: fallback === 'confirmed' ? 'stopped' : 'unknown',
                  scope: 'process',
                  confirmed: fallback === 'confirmed',
                  mechanism: 'process_tree',
                  descendants: fallback === 'confirmed' ? 'isolated' : 'unknown',
                  processExited: true
                }
              }
            })
      })
      const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
      const result = await fx.service.closeSession(session.id, { timeoutMs: 500 })
      expect(calls).toBe(fallback === 'none' ? 0 : 1)
      expect(result.confirmed).toBe(fallback === 'confirmed')
      if (fallback !== 'confirmed') {
        expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
        await expect(fx.service.send(session.id, 'not-safe-to-dispatch')).rejects.toThrow(/停止未确认/)
      } else {
        expect(result.descendants).toBe('isolated')
        expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
      }
    }
  )

  it('Close Session uses the native close result, releases descendants only when confirmed, and keeps history', async () => {
    const fx = setup({
      nativeSessionId: 'native-close-session',
      prompt: async ({ emit, text }) => {
        emit({ type: 'text', text: `ok:${text}` })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: `ok:${text}` }
      },
      closeSession: async (_options, driver) => {
        driver.close()
        return {
          outcome: 'stopped',
          scope: 'session',
          confirmed: true,
          mechanism: 'session_close',
          descendants: 'released',
          processExited: true
        }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    await fx.service.send(session.id, '第一轮')

    const stop = await fx.service.closeSession(session.id, { timeoutMs: 500 })
    expect(stop).toMatchObject({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released'
    })
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.drivers[0].isClosed).toBe(true)
    // 原生关闭已回收句柄：manager 不再重复 close
    expect(fx.drivers[0].closeCalls).toBe(1)
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    expect(fx.service.listEvents(session.id).some((event) => event.type === 'user')).toBe(true)
  })

  it('Close Session surfaces timeout and blocks dispatch until a later confirmed close', async () => {
    let mode: 'timeout' | 'stopped' = 'timeout'
    const fx = setup({
      closeSession: async (_options, driver) => {
        if (mode === 'timeout') {
          return {
            outcome: 'timeout',
            scope: 'session',
            confirmed: false,
            mechanism: 'session_close',
            descendants: 'unknown',
            processExited: false,
            detail: 'session/close timed out after 50ms'
          }
        }
        driver.close()
        return {
          outcome: 'stopped',
          scope: 'session',
          confirmed: true,
          mechanism: 'session_close',
          descendants: 'released',
          processExited: true
        }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })

    const first = await fx.service.closeSession(session.id, { timeoutMs: 50 })
    expect(first).toMatchObject({ outcome: 'timeout', confirmed: false, mechanism: 'session_close' })
    // 未确认停止不把会话标成 closed，保留待核实状态与历史并阻断派工
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    await expect(fx.service.send(session.id, '停止未确认不应发送')).rejects.toThrow(/停止未确认/)

    // 后续确认关闭成功后解除阻断；会话历史仍在，允许正常续接
    mode = 'stopped'
    const second = await fx.service.closeSession(session.id, { timeoutMs: 50 })
    expect(second).toMatchObject({
      outcome: 'stopped',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released'
    })
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    const resumed = await fx.service.send(session.id, '确认后继续')
    expect(resumed.stopReason).toBe('end_turn')
    expect(fx.service.listEvents(session.id).some((event) => event.type === 'user')).toBe(true)
  })

  it('idle reclaim never drops a session whose stop is unconfirmed, so a later close can still re-verify it', async () => {
    let mode: 'timeout' | 'stopped' = 'timeout'
    const fx = setup(
      {
        closeSession: async (_options, driver) => {
          if (mode === 'timeout') {
            return {
              outcome: 'timeout',
              scope: 'session',
              confirmed: false,
              mechanism: 'session_close',
              descendants: 'unknown',
              processExited: false,
              detail: 'session/close timed out after 50ms'
            }
          }
          driver.close()
          return {
            outcome: 'stopped',
            scope: 'session',
            confirmed: true,
            mechanism: 'session_close',
            descendants: 'released',
            processExited: true
          }
        }
      },
      { idleTimeoutMs: 40 }
    )
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const first = await fx.service.closeSession(session.id, { timeoutMs: 50 })
    expect(first).toMatchObject({ outcome: 'timeout', confirmed: false })

    // 等过好几个空闲周期：停止未确认而保留的句柄不能被空闲回收硬杀
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(fx.drivers).toHaveLength(1)
    expect(fx.drivers[0]!.closeCalls).toBe(0)

    // 后续确认关闭用的是保留下来的句柄（原生关闭），而不是「已无驻留句柄可复核」
    mode = 'stopped'
    const second = await fx.service.closeSession(session.id, { timeoutMs: 50 })
    expect(second).toMatchObject({ outcome: 'stopped', confirmed: true, mechanism: 'session_close' })
    expect(fx.drivers[0]!.closeCalls).toBe(1)
  })

  it('consumes capabilityPassport for cancel.turn / cancel.descendants instead of trusting driver self-report', async () => {
    const dshLike = setup({
      capabilityPassport: createAgentDriverCapabilitySnapshot({
        runtimeId: 'cli_dsh',
        adapterVersion: 'test-v1',
        claims: [
          { key: 'cancel.turn', state: 'unverified', scope: 'root_turn' },
          { key: 'cancel.descendants', state: 'unsupported' }
        ]
      })
    })
    const dshSession = await dshLike.service.open({
      projectId: dshLike.projectId,
      agentRole: 'coordinator'
    })
    expect(dshLike.service.getStopCapabilities(dshSession.id)).toMatchObject({
      legacyTurnCancel: true,
      cancelTurn: { state: 'unverified', verified: false },
      cancelDescendants: { state: 'unsupported', verified: false },
      rootTurnCancelScope: 'root_turn',
      descendantsStopAvailable: false
    })

    const zcodeLike = setup({
      supportsTurnCancel: false,
      capabilityPassport: createAgentDriverCapabilitySnapshot({
        runtimeId: 'cli_zcode',
        adapterVersion: 'test-v1',
        claims: [
          { key: 'cancel.turn', state: 'unsupported' },
          { key: 'cancel.descendants', state: 'unsupported' }
        ]
      })
    })
    const zcodeSession = await zcodeLike.service.open({
      projectId: zcodeLike.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_zcode'
    })
    const capabilities = zcodeLike.service.getStopCapabilities(zcodeSession.id)
    expect(capabilities).toMatchObject({
      legacyTurnCancel: false,
      rootTurnCancelScope: 'none',
      descendantsStopAvailable: false
    })
    expect(capabilities?.cancelTurn.state).toBe('unsupported')
    expect(capabilities?.cancelDescendants.verified).toBe(false)
  })

  it('idle reclaim keeps the root session of a queued or running run between turns, and reclaims it once the run ends', async () => {
    const fx = setup({}, { idleTimeoutMs: 40 })
    const { runId, workDir } = createLinkedRun(fx)
    const session = await fx.service.openForRun({
      runId,
      inputVersion: 'input-v1',
      configurationFingerprint: 'config-v1',
      workDir
    })
    await fx.service.send(session.id, '第一回合', { runId })

    // Run 仍在运行：两回合之间即使没有进行中的回合，根会话也不是空闲会话
    // （临时线程被回收即丢上下文，task_run 会话没有摘录兜底）
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(fx.drivers).toHaveLength(1)
    expect(fx.drivers[0]!.closeCalls).toBe(0)

    // Run 结束后恢复普通的空闲回收
    fx.store.updateAgentRun(runId, { status: 'succeeded' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(fx.drivers[0]!.closeCalls).toBe(1)
  })

  it('Stop Run on a zcode handle without root cancel kills and confirms its real child and grandchild process tree', async () => {
    const dir = makeTempDir('agent-session-stop-zcode-')
    const pidFile = join(dir, 'pids.json')
    const script = join(dir, 'zcode-tree.cjs')
    writeFileSync(
      script,
      [
        "const { spawn } = require('node:child_process')",
        "const { writeFileSync, renameSync } = require('node:fs')",
        "const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })",
        "writeFileSync(process.env.PID_FILE + '.tmp', JSON.stringify({ rootPid: process.pid, grandchildPid: grand.pid }))",
        "renameSync(process.env.PID_FILE + '.tmp', process.env.PID_FILE)",
        "setTimeout(() => {}, 30_000)"
      ].join('\n'),
      'utf-8'
    )
    let treeSnapshot: ProcessTreeSnapshot | null = null
    const handles: AgentSessionHandle[] = []
    const fx = setup({}, {
      createSession: (options) => {
        const child = spawn(process.execPath, [script], {
          cwd: dir,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: 'ignore',
          env: { ...process.env, PID_FILE: pidFile }
        })
        let closed = false
        let settled = false
        let stopRequested = false
        let resolvePrompt!: (value: AgentPromptResult) => void
        const promptDone = new Promise<AgentPromptResult>((resolve) => { resolvePrompt = resolve })
        const finish = (value: AgentPromptResult) => {
          if (!settled) {
            settled = true
            resolvePrompt(value)
          }
        }
        child.once('exit', () => finish({ stopReason: stopRequested ? 'cancelled' : 'end_turn', text: '' }))
        const handle: AgentSessionHandle = {
          capabilities: { streams: false, structuredOutput: false },
          supportsTurnCancel: false,
          capabilityPassport: createAgentDriverCapabilitySnapshot({
            runtimeId: 'cli_zcode',
            adapterVersion: 'test-no-cancel-tree-v1',
            claims: [
              { key: 'cancel.turn', state: 'unsupported' },
              { key: 'cancel.descendants', state: 'unsupported' }
            ]
          }),
          get sessionId() { return 'zcode-tree-native' },
          get isClosed() { return closed },
          async start() { return { sessionId: 'zcode-tree-native' } },
          async prompt(_text: string, promptOptions: AgentPromptOptions = {}) {
            promptOptions.signal?.addEventListener('abort', () => {
              // 驱动不支持根回合取消语义：signal abort 不单独结束进程，由 Stop Run 回收进程树
            }, { once: true })
            return promptDone
          },
          close() {
            closed = true
            try { child.kill('SIGKILL') } catch { /* already exited */ }
          },
          async waitForExit() {
            if (child.exitCode === null && child.signalCode === null) {
              await new Promise<void>((resolve) => child.once('exit', () => resolve()))
            }
          },
          async stopOwnedProcess(stopOptions: { timeoutMs?: number } = {}) {
            const timeoutMs = stopOptions.timeoutMs ?? 3_000
            stopRequested = true
            if (child.pid && child.exitCode === null && child.signalCode === null) {
              treeSnapshot = await captureProcessTreeAsync(child.pid, { timeoutMs: 10_000 })
              killProcessTree(child.pid)
            }
            closed = true
            const exited = treeSnapshot ? await waitForProcessTreeExit(treeSnapshot, timeoutMs) : true
            finish({ stopReason: 'cancelled', text: '' })
            return {
              outcome: exited ? 'stopped' : 'timeout',
              scope: 'process',
              confirmed: exited,
              mechanism: 'process_tree',
              descendants: exited ? 'isolated' : 'unknown',
              processExited: exited
            } as AgentStopResult
          }
        }
        handles.push(handle)
        return handle
      }
    })
    const { runId } = createLinkedRun(fx, 'cli_zcode', dir)
    const session = await fx.service.openForRun({
      runId,
      inputVersion: 'input-v1',
      configurationFingerprint: 'config-v1',
      workDir: dir
    })
    expect(session.runtimeId).toBe('cli_zcode')
    expect(fx.service.getStopCapabilities(session.id)).toMatchObject({
      legacyTurnCancel: false,
      cancelTurn: { state: 'unsupported', verified: false },
      rootTurnCancelScope: 'none',
      descendantsStopAvailable: false
    })

    const sending = fx.service.send(session.id, 'zcode 长任务', { runId })
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf-8').trim().length > 0)
    const pids = JSON.parse(readFileSync(pidFile, 'utf-8')) as { rootPid: number; grandchildPid: number }
    expect(pids.rootPid).toBeGreaterThan(0)
    expect(pids.grandchildPid).toBeGreaterThan(0)
    expect(pids.grandchildPid).not.toBe(pids.rootPid)
    expect(() => process.kill(pids.grandchildPid, 0)).not.toThrow()
    expect(fx.service.cancelTurn(session.id)).toBe(false)

    // 预算给足：Windows 上拍进程树快照 + taskkill 强杀在机器繁忙时会超过 5s，
    // 预算太小会把「已确认停止」判成 timeout/unknown（本用例断言的是停止语义，不是时限）。
    const stop = await fx.service.stopRun(runId, { timeoutMs: 30_000, settleTimeoutMs: 15_000 })
    expect(stop).toMatchObject({
      runId,
      outcome: 'stopped',
      confirmed: true,
      scope: 'process',
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: true,
      stage: 'stopped'
    })
    expect(stop.capabilities?.rootTurnCancelScope).toBe('none')
    expect(treeSnapshot).not.toBeNull()
    expect(treeSnapshot!.pids).toEqual(expect.arrayContaining([pids.rootPid, pids.grandchildPid]))
    expect(isProcessTreeExited(treeSnapshot!)).toBe(true)
    const result = await sending
    expect(result.stopReason).toBe('cancelled')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('closed')
    expect(fx.service.listEvents(session.id).some((event) => event.type === 'user')).toBe(true)
    expect(handles).toHaveLength(1)
  }, 60_000)
})
