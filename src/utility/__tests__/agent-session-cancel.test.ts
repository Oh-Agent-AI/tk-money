import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionEventRecord } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { CliResumeSession } from '../agent-session/cli-resume-session'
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
import { createAbortError } from '../runtime/run-controller'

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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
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
  prompt?: (context: FakePromptContext) => Promise<AgentPromptResult>
}

/** 与服务交互的假驱动：prompt 收到服务传入的 signal；不带真实进程 */
class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel: boolean
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  closeCalls = 0
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior,
    private readonly index: number
  ) {
    this.supportsTurnCancel = behavior.supportsTurnCancel !== false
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
  options: { createCliSession?: AgentSessionServiceOptions['createCliSession'] } = {}
): Fixture {
  const dir = makeTempDir('agent-session-cancel-')
  const store = new AdeStore(':memory:')
  // 取消用例不验证自动起名，关掉旁路读取标题
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const events: AgentSessionEventRecord[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior, drivers.length)
      drivers.push(driver)
      return driver
    },
    ...(options.createCliSession ? { createCliSession: options.createCliSession } : {})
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

  it('returns false for the zcode CliResume driver (no cancel support), does not abort its signal, and lets the turn finish normally', async () => {
    const dir = makeTempDir('agent-session-cancel-zcode-')
    const script = join(dir, 'zcode.mjs')
    writeFileSync(
      script,
      [
        'setTimeout(() => {',
        "  process.stdout.write(JSON.stringify({ status: 'completed', output: 'zcode 回复', sessionId: 'zcode-native-1' }) + '\\n')",
        '}, 250)'
      ].join('\n'),
      'utf-8'
    )
    const started = deferred()
    let capturedSignal: AbortSignal | undefined
    class ObservableCliResumeSession extends CliResumeSession {
      override async prompt(
        text: string,
        options: { timeoutMs?: number } = {}
      ): Promise<{ stopReason: string; text: string }> {
        capturedSignal = (options as AgentPromptOptions).signal
        started.resolve()
        return super.prompt(text, options)
      }
    }
    const fx = setup(
      {},
      {
        createCliSession: (options) =>
          new ObservableCliResumeSession({
            ...options,
            commandOverride: {
              executable: process.execPath,
              prefixArgs: [script],
              resolvedPath: script
            }
          })
      }
    )
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_zcode'
    })
    expect(session.runtimeId).toBe('cli_zcode')

    const sending = fx.service.send(session.id, 'zcode 长任务')
    await started.promise
    // 没有声明取消能力的驱动：诚实返回 false，不 abort signal，也不假报成功
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    expect(capturedSignal?.aborted).toBe(false)

    const result = await sending
    expect(result.stopReason).toBe('end_turn')
    expect(result.text).toBe('zcode 回复')
    expect(fx.store.getAgentSession(session.id)?.nativeSessionId).toBe('zcode-native-1')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    // 结束后仍是没有活动回合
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
