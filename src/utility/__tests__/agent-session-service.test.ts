import { modelReadiness } from '../runtime/model-readiness'
import { inviteTeamMember, editProjectGroup, deactivateTeamMember, listTeamMemberDirectory, readProjectGroup } from '../db/team-member-lifecycle'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AgentSessionEventRecord,
  AgentSessionStatusRecord
} from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { deriveAgentSessionTitle } from '../db/agent-sessions'
import { AdeStore } from '../db/store'
import { DshAcpSession } from '../runtime/dsh-acp-client'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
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
    name: '会话服务测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
}

/** 轮询等待条件成立；不依赖时序的断言辅助 */
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor：条件在超时前未满足')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

interface FakeDriverBehavior {
  nativeSessionId?: string
  modelUsed?: string | null
  /** prompt 时执行；index 是驱动创建序号；emit 同时通知服务记录与调用方回调 */
  prompt?: (
    text: string,
    emit: (event: AgentDriverEvent) => void,
    index: number
  ) => Promise<AgentPromptResult>
}

/** 常驻驱动的假会话：不 spawn 任何进程，事件由用例在 prompt 里触发 */
class FakeDriverSession implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  startedCount = 0
  promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  readonly driverOptions: SessionDriverOptions
  private closed = false

  constructor(
    driverOptions: SessionDriverOptions,
    private readonly behavior: FakeDriverBehavior,
    private readonly index: number
  ) {
    this.driverOptions = driverOptions
  }

  get sessionId(): string {
    return this.behavior.nativeSessionId ?? ''
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    this.startedCount += 1
    return { sessionId: this.sessionId, modelUsed: this.behavior.modelUsed ?? null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    if (!this.behavior.prompt) {
      return { stopReason: 'end_turn', text }
    }
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event) // 服务记录/合并落库用
      options.onEvent?.(event) // 调用方回调透传
    }
    return this.behavior.prompt(text, emit, this.index)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Fixture {
  store: AdeStore
  service: AgentSessionService
  projectId: string
  dataDir: string
  drivers: FakeDriverSession[]
  /** 推给订阅者的完整事件记录（含 projectId / surface / phase） */
  events: AgentSessionEventRecord[]
  statuses: AgentSessionStatusRecord[]
}

function setup(behavior: FakeDriverBehavior = {}, options: { now?: () => number } = {}): Fixture {
  const dir = makeTempDir('agent-session-service-')
  const store = new AdeStore(':memory:')
  const drivers: FakeDriverSession[] = []
  const events: AgentSessionEventRecord[] = []
  const statuses: AgentSessionStatusRecord[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    ...(options.now ? { now: options.now } : {}),
    createSession: (driverOptions) => {
      const driver = new FakeDriverSession(driverOptions, behavior, drivers.length)
      drivers.push(driver)
      return driver
    }
  })
  service.onEvent((record) => events.push(record))
  service.onStatus((record) => statuses.push(record))
  let disposed = false
  cleanups.push(() => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  })
  return { store, service, projectId: setupProject(store), dataDir: dir, drivers, events, statuses }
}

const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const chunk = (text) => send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
`

describe('AgentSessionService', () => {
  it('reuses the active session unless the bound model or effort changed', async () => {
    const fx = setup({ nativeSessionId: 'native-1', modelUsed: 'model-a' })
    const open = (input: { modelOverride?: string | null; effort?: string | null } = {}) =>
      fx.service.open({
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        surface: 'bot',
        ...input
      })

    const first = await open({ modelOverride: 'model-a' })
    // 模型和强度都没变：复用同一个会话与驱动
    expect((await open({ modelOverride: 'model-a' })).id).toBe(first.id)
    // 不指定模型（只打开）：同样复用，不算改动
    expect((await open()).id).toBe(first.id)
    expect(fx.drivers).toHaveLength(1)

    // 换模型：旧会话关掉，新开一个带新模型的会话
    const switched = await open({ modelOverride: 'model-b' })
    expect(switched.id).not.toBe(first.id)
    expect(fx.store.getAgentSession(first.id)!.status).toBe('closed')
    expect(fx.drivers).toHaveLength(2)
    expect(fx.drivers[0].isClosed).toBe(true)
    expect(fx.drivers[1].driverOptions.modelOverride).toBe('model-b')

    // 换强度同理
    const withEffort = await open({ modelOverride: 'model-b', effort: 'high' })
    expect(withEffort.id).not.toBe(switched.id)
    expect(fx.drivers).toHaveLength(3)
    expect(fx.drivers[2].driverOptions.effort).toBe('high')
  })

  it('keeps the session while a turn is running even if the bound model changed', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup({
      nativeSessionId: 'native-1',
      prompt: async () => {
        await gate
        return { stopReason: 'end_turn', text: 'ok' }
      }
    })
    const open = (modelOverride: string) =>
      fx.service.open({
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride,
        surface: 'bot'
      })

    const first = await open('model-a')
    const sending = fx.service.send(first.id, 'hi')
    // 回合进行中：换了模型也不关这个会话，否则在途的回合会被打断
    expect((await open('model-b')).id).toBe(first.id)
    expect(fx.drivers).toHaveLength(1)

    release()
    await sending
    // 回合结束后再打开：这才换成新模型
    expect((await open('model-b')).id).not.toBe(first.id)
    expect(fx.drivers).toHaveLength(2)
  })
  it('opens a session, streams events, answers a permission and persists the transcript', async () => {
    const dir = makeTempDir('agent-session-service-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
let promptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-1', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read file', status: 'pending', kind: 'read' } } })
    chunk('hello')
    send({ id: 900, method: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { toolCallId: 'call-1', title: 'Read file' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }] } })
  } else if (msg.id === 900) {
    chunk(msg.result?.outcome?.outcome === 'selected' ? ' allowed' : ' denied')
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )

    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (options) =>
        new DshAcpSession({
          ...options,
          commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
        })
    })

    // 这个用例自带 try/finally 清理；其余用例走 setup() 注册的清理
    try {
      const projectId = setupProject(store)
      service.onEvent(({ sessionId, event }) => {
        if (event.type === 'permission') {
          const payload = event.payload as { requestId: number }
          // 让 handlePermission 先注册 resolver
          setTimeout(() => service.answerPermission(sessionId, payload.requestId, 'allow'), 0)
        }
      })

      const session = await service.open({ projectId, agentRole: 'coordinator' })
      expect(session.nativeSessionId).toBe('sess-1')
      expect(session.status).toBe('active')
      expect(session.surface).toBe('panel')

      const result = await service.send(session.id, 'hi')
      expect(result.stopReason).toBe('end_turn')
      expect(result.text).toBe('hello allowed')

      const types = service.listEvents(session.id).map((event) => event.type)
      expect(types).toContain('user')
      expect(types).toContain('text')
      expect(types).toContain('tool')
      expect(types).toContain('permission')
      expect(types).toContain('permission-answer')
      expect(types).toContain('turn-end')

      await service.closeAndWait(session.id)
      expect(store.getAgentSession(session.id)!.status).toBe('closed')
    } finally {
      await service.closeAllAndWait()
      store.close()
    }
  }, 30_000)

  it('queues sends on the same session and runs different sessions in parallel', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const order: string[] = []
    let callCount = 0
    const fx = setup({
      prompt: async (text) => {
        callCount += 1
        order.push(`start:${text}`)
        if (callCount === 1) await firstGate
        order.push(`end:${text}`)
        return { stopReason: 'end_turn', text }
      }
    })
    // 关闭自动起名，专注验证同一会话发送队列的串行顺序
    fx.store.updateAppSettings({ agentAutoName: false })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })

    const first = fx.service.send(session.id, 'first')
    const second = fx.service.send(session.id, 'second')
    await waitFor(() => fx.drivers[0].promptCalls.length >= 1)
    // 第一回合没结束，第二次 send 不能进入驱动
    expect(fx.drivers[0].promptCalls.map((call) => call.text)).toEqual(['first'])
    releaseFirst()
    await first
    await second
    // 严格先后：第一回合结束之后第二回合才开始
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second'])
  })

  it('sends on different sessions concurrently', async () => {
    const release: Array<() => void> = []
    const fx = setup({
      prompt: async (text, emit, index) => {
        await new Promise<void>((resolve) => {
          release[index] = resolve
        })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text }
      }
    })
    const a = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const b = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })

    const first = fx.service.send(a.id, 'a')
    const second = fx.service.send(b.id, 'b')
    // 两个会话的 prompt 都已发出、且都还没结束：互不阻塞
    await waitFor(() => release.length === 2)
    release[0]()
    release[1]()
    const results = await Promise.all([first, second])
    expect(results.map((result) => result.stopReason)).toEqual(['end_turn', 'end_turn'])
  })

  it.each([null, 'other', 'alpha'])('only credits the requested model with matching session evidence (%s)', async (modelUsed) => {
    const fx = setup({ modelUsed })
    const target = { runtimeId: 'cli_codex', modelOverride: 'alpha' } as const
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', ...target })
    await fx.service.send(session.id, 'test')
    expect(modelReadiness(fx.store, target).status).toBe(modelUsed === 'alpha' ? 'available' : 'unknown')
  })

  it('records and pushes the user message before the prompt starts', async () => {
    const order: string[] = []
    const fx = setup({
      prompt: async (text) => {
        order.push('prompt')
        return { stopReason: 'end_turn', text }
      }
    })
    // 关闭自动起名，专注验证 user 事件与首轮 prompt 的先后顺序
    fx.store.updateAppSettings({ agentAutoName: false })
    fx.service.onEvent((record) => {
      if (record.event.type === 'user') order.push('user')
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })

    const result = await fx.service.send(session.id, '你好')
    expect(result.stopReason).toBe('end_turn')
    // user 事件先于 prompt
    expect(order).toEqual(['user', 'prompt'])

    // 已落库，带 { text } payload
    const first = fx.service.listEvents(session.id)[0]
    expect(first.type).toBe('user')
    expect(first.payload).toEqual({ text: '你好' })
    // 推给订阅者的记录带 projectId / surface / phase（面板会话 phase 为 null）
    const pushed = fx.events.find((record) => record.event.type === 'user')
    expect(pushed).toMatchObject({
      sessionId: session.id,
      projectId: fx.projectId,
      surface: 'panel',
      phase: null
    })
  })

  it('merges thought/text increments per 300ms/2KB but still pushes every chunk', async () => {
    let clock = 1_000
    let sessionId = ''
    let serviceRef: AgentSessionService | null = null
    const typesBeforeInterval: string[] = []
    const fx = setup({
      prompt: async (_text, emit) => {
        emit({ type: 'thought', text: 'a' })
        emit({ type: 'thought', text: 'b' })
        // 未满 300 毫秒：订阅者已收到 2 片，落库还没有 thought 行
        typesBeforeInterval.push(
          ...serviceRef!.listEvents(sessionId).map((event) => event.type)
        )
        // 两片各 1500 字节、都不到 2 KB：累计超过 2 KB 就另起一行
        emit({ type: 'text', text: 'Y'.repeat(1_500) })
        emit({ type: 'text', text: 'Z'.repeat(1_500) })
        clock = 1_400
        emit({ type: 'thought', text: 'c' }) // 超过间隔：先落一行，再缓冲新的
        emit({ type: 'thought', text: 'd' }) // 不满间隔：先缓冲，回合结束时冲掉
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: '' }
      }
    }, { now: () => clock })
    serviceRef = fx.service
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    sessionId = session.id
    await fx.service.send(session.id, 'q')

    // 回合中途：增量还压在缓冲里，没有落库
    expect(typesBeforeInterval).toEqual(['user'])

    const rows = fx.service.listEvents(session.id)
    // 合并后的行序：user → text(2KB 触发) → thought(间隔触发) → thought(回合结束冲掉) → turn-end
    expect(rows.map((event) => event.type)).toEqual(['user', 'text', 'thought', 'thought', 'turn-end'])
    expect(rows.slice(0, 4).map((event) => (event.payload as { text: string }).text)).toEqual([
      'q',
      'Y'.repeat(1_500) + 'Z'.repeat(1_500),
      'abc',
      'd'
    ])
    expect((rows[4].payload as { stopReason: string }).stopReason).toBe('end_turn')
    const bufferedPayloads = rows.slice(1, 4).map((event) => event.payload as {
      turnId?: string
      attemptId?: string
      attribution?: string
    })
    expect(bufferedPayloads.every((payload) => (
      typeof payload.turnId === 'string' &&
      typeof payload.attemptId === 'string' &&
      typeof payload.attribution === 'string'
    ))).toBe(true)

    // 订阅者仍然逐片即时收到（4 片 thought + 2 片 text，payload 是单片内容）
    const pushedThoughts = fx.events
      .filter((record) => record.event.type === 'thought')
      .map((record) => (record.event.payload as { text: string }).text)
    const pushedTexts = fx.events
      .filter((record) => record.event.type === 'text')
      .map((record) => (record.event.payload as { text: string }).text)
    expect(pushedThoughts).toEqual(['a', 'b', 'c', 'd'])
    expect(pushedTexts).toEqual(['Y'.repeat(1_500), 'Z'.repeat(1_500)])
  })

  it('flushes merged buffers when the prompt fails', async () => {
    const fx = setup({
      prompt: async (_text, emit) => {
        emit({ type: 'thought', text: 'partial' })
        throw new Error('驱动炸了')
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })

    await expect(fx.service.send(session.id, 'q')).rejects.toThrow('驱动炸了')
    // 发送失败也要把缓冲冲掉，已收到的增量不丢
    const rows = fx.service.listEvents(session.id)
    expect(rows.map((event) => event.type)).toEqual(['user', 'thought'])
    expect((rows[1].payload as { text: string }).text).toBe('partial')
  })

  it('forwards status updates to onStatus subscribers without persisting them', async () => {
    let clock = 5_000
    const fx = setup(
      {
        prompt: async (_text, emit) => {
          emit({ type: 'status', stage: 'thinking' })
          emit({ type: 'text', text: 'hi' })
          emit({ type: 'status', stage: 'writing' })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: 'hi' }
        }
      },
      { now: () => clock }
    )
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    await fx.service.send(session.id, 'q', { phase: 'interpret' })

    // 不落库、不进 onEvent
    expect(fx.service.listEvents(session.id).map((event) => event.type)).not.toContain('status')
    expect(fx.events.map((record) => record.event.type)).not.toContain('status')
    // onStatus 的订阅者收到带 projectId / surface / phase 与回合归属元数据的记录
    expect(fx.statuses).toEqual([
      {
        sessionId: session.id,
        projectId: fx.projectId,
        surface: 'bot',
        phase: 'interpret',
        stage: 'thinking',
        at: 5_000,
        turnId: expect.any(String),
        attemptId: expect.any(String),
        runId: null,
        attribution: 'unknown'
      },
      {
        sessionId: session.id,
        projectId: fx.projectId,
        surface: 'bot',
        phase: 'interpret',
        stage: 'writing',
        at: 5_000,
        turnId: expect.any(String),
        attemptId: expect.any(String),
        runId: null,
        attribution: 'unknown'
      }
    ])
    expect(fx.statuses[0].turnId).toBe(fx.statuses[1].turnId)
    expect(fx.statuses[0].attemptId).toBe(fx.statuses[1].attemptId)
  })

  it('格式修复回合的状态记录带 repair 标记，普通回合不带（spec 5.3）', async () => {
    const fx = setup({
      prompt: async (_text, emit) => {
        emit({ type: 'status', stage: 'thinking' })
        emit({ type: 'status', stage: 'writing' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: 'ok' }
      }
    })
    const session = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    // 修复回合：send 带 repair，这一回合的所有状态记录都带 repair: true
    await fx.service.send(session.id, 'q', { phase: 'interpret', repair: true })
    expect(fx.statuses).toHaveLength(2)
    expect(fx.statuses[0].repair).toBe(true)
    expect(fx.statuses[1].repair).toBe(true)

    // 同一条会话上的普通回合：不带这个字段（界面按缺省处理）
    await fx.service.send(session.id, 'again', { phase: 'interpret' })
    expect(fx.statuses).toHaveLength(4)
    expect(fx.statuses[2].repair).toBeUndefined()
    expect(fx.statuses[3].repair).toBeUndefined()
  })

  it('D1 close 之后带 fresh 的 open 新建记录、原生会话 id 不同；不带 fresh 时仍续接（会话上下文注入规格 §5.5）', async () => {
    // 假驱动的 sessionId 按引用实时读取：换值即模拟「下一次启动拿到不同的原生会话 id」
    const behavior: FakeDriverBehavior = { nativeSessionId: 'native-d1-a', modelUsed: 'model-a' }
    const fx = setup(behavior)
    const open = (input: { fresh?: boolean } = {}) =>
      fx.service.open({
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        surface: 'bot',
        ...input
      })

    const first = await open()
    expect(first.nativeSessionId).toBe('native-d1-a')
    await fx.service.closeAndWait(first.id)

    // 不带 fresh（既有行为不变）：找回最近一条带原生 id 的已关闭记录续接，同一条记录
    const resumed = await open()
    expect(resumed.id).toBe(first.id)
    expect(resumed.nativeSessionId).toBe('native-d1-a')
    await fx.service.closeAndWait(resumed.id)

    // close 之后带 fresh：新建记录，不再回落到刚关闭的那条；启动拿到的是新的原生会话 id
    behavior.nativeSessionId = 'native-d1-b'
    const fresh = await open({ fresh: true })
    expect(fresh.id).not.toBe(first.id)
    expect(fresh.nativeSessionId).toBe('native-d1-b')
    expect(fx.store.getAgentSession(first.id)!.status).toBe('closed')
  })

  it('keeps bot and panel sessions apart and reads pre-v11 records as panel', async () => {
    const fx = setup()
    const bot = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    const panel = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    expect(bot.id).not.toBe(panel.id)
    expect(bot.surface).toBe('bot')
    expect(panel.surface).toBe('panel')

    // REL-03: bot 与面板会话统一挂同一个权限裁决入口（不再按 surface 分叉）；
    // 是否放行由宿主绑定的执行上下文与 Grant 决定
    expect(fx.drivers[0].driverOptions.onPermission).toBeTypeOf('function')
    expect(fx.drivers[1].driverOptions.onPermission).toBeTypeOf('function')

    // 复用判定按 surface 分开：各自复用自己的会话
    const botAgain = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    expect(botAgain.id).toBe(bot.id)

    // v10 的旧记录（没有 surface 的行）读出来是 panel，并被 panel 复用
    fx.store.db
      .prepare(
        `INSERT INTO agent_sessions (
          id, project_id, agent_role, runtime_id, native_session_id,
          model_override, effort, status, created_at, updated_at, last_active_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'sess_legacy',
        fx.projectId,
        'research',
        'cli_dsh',
        null,
        null,
        null,
        'active',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      )
    const legacy = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })
    expect(legacy.id).toBe('sess_legacy')
    expect(legacy.surface).toBe('panel')
  })

  it('returns usage from the prompt result or the usage events, plus the model from start()', async () => {
    const fx = setup({
      modelUsed: 'glm-5.3',
      prompt: async (_text, emit, index) => {
        emit({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })
        // 第二个会话的驱动返回值自带用量，应优先于事件里记住的那份
        return index === 0
          ? { stopReason: 'end_turn', text: '' }
          : { stopReason: 'end_turn', text: '', usage: { outputTokens: 99 } }
      }
    })
    const a = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const b = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })

    const first = await fx.service.send(a.id, 'q1')
    expect(first.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      source: 'root_turn',
      coverage: 'complete',
      costUsd: null,
      costStatus: 'unknown'
    })
    expect(first.modelUsed).toBe('glm-5.3')

    const second = await fx.service.send(b.id, 'q2')
    expect(second.usage).toEqual({
      outputTokens: 99,
      source: 'root_turn',
      coverage: 'partial',
      costUsd: null,
      costStatus: 'unknown'
    })
    expect(second.modelUsed).toBe('glm-5.3')

    // usage 事件照旧落库
    expect(fx.service.listEvents(a.id).map((event) => event.type)).toContain('usage')
    expect(fx.service.listEvents(b.id).map((event) => event.type)).toContain('usage')
  })

  it('closes sessions left active by a previous run on startup', () => {
    const dir = makeTempDir('agent-session-service-')
    const dbPath = join(dir, 'ade.db')
    const first = new AdeStore(dbPath)
    const projectId = setupProject(first)
    const session = first.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh'
    })
    expect(first.getAgentSession(session.id)!.status).toBe('active')
    first.close()

    // 重启：仅重开库不动记录；服务构造时把 active 记录关掉
    const reopened = new AdeStore(dbPath)
    try {
      expect(reopened.getAgentSession(session.id)!.status).toBe('active')
      const service = new AgentSessionService(reopened, { dataDir: join(dir, 'work') })
      expect(reopened.getAgentSession(session.id)!.status).toBe('closed')
      service.closeAll()
    } finally {
      reopened.close()
    }
  })

  it('rejects runtimes without a session driver and keeps mcode/agy on the resident driver', async () => {
    const fx = setup()
    await expect(
      fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_claude' })
    ).rejects.toThrow('cli_dsh, cli_dsh_external, cli_mcode, cli_codex, cli_agy, cli_kimi, cli_zcode')
    // 一个驱动都没建
    expect(fx.drivers).toHaveLength(0)

    // mcode 归 ACP 常驻驱动，不再走 resume 适配器，但仍然受支持
    const mcode = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_mcode'
    })
    expect(mcode.runtimeId).toBe('cli_mcode')
    // agy 同样归 ACP 常驻驱动（Antigravity 的启动定义在 ACP_LAUNCH_PROFILES）
    const agy = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_agy'
    })
    expect(agy.runtimeId).toBe('cli_agy')
    expect(fx.drivers).toHaveLength(2)
  })
})

describe('AgentSessionService session list', () => {
  const openPanel = (
    fx: Fixture,
    input: { fresh?: boolean; runtimeId?: 'cli_codex' | 'cli_dsh' } = {}
  ) =>
    fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: input.runtimeId ?? 'cli_codex',
      surface: 'panel',
      fresh: input.fresh
    })

  it('fresh open ends the online session of the same engine and starts a new one', async () => {
    const fx = setup({ nativeSessionId: 'native-1' })
    const first = await openPanel(fx)
    // 不带 fresh：照旧复用在线会话
    expect((await openPanel(fx)).id).toBe(first.id)
    await fx.service.send(first.id, '第一条会话')

    const second = await openPanel(fx, { fresh: true })
    expect(second.id).not.toBe(first.id)
    await fx.service.send(second.id, '第二条会话')
    // 旧会话被结束但记录还在，之后可以续接
    expect(fx.store.getAgentSession(first.id)?.status).toBe('closed')
    expect(fx.store.getAgentSession(second.id)?.status).toBe('active')
    expect(fx.service.listSessionSummaries(fx.projectId).map((s) => s.id)).toEqual([second.id, first.id])
  })

  it('refuses a fresh open while the same engine is mid-turn instead of reusing that session', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup({
      nativeSessionId: 'native-1',
      prompt: async () => {
        await gate
        return { stopReason: 'end_turn', text: '好' }
      }
    })
    const first = await openPanel(fx)
    const turn = fx.service.send(first.id, '第一句话')
    await waitFor(() => fx.drivers[0].promptCalls.length === 1)

    // 「新建会话」不能悄悄把话送进正在回合中的那段对话
    await expect(openPanel(fx, { fresh: true })).rejects.toThrow(/还在回合中/)
    expect(fx.store.getAgentSession(first.id)?.status).toBe('active')

    // 别的引擎不受牵连
    const other = await openPanel(fx, { fresh: true, runtimeId: 'cli_dsh' })
    expect(other.id).not.toBe(first.id)

    release()
    await turn
  })

  it('lists only panel sessions, newest first, titled by the first user message', async () => {
    const fx = setup({ nativeSessionId: 'native-1' })
    // 关闭自动起名，验证未存标题时回退取第一条用户消息的第一行
    fx.store.updateAppSettings({ agentAutoName: false })
    const older = await openPanel(fx, { fresh: true })
    await fx.service.send(older.id, '  帮我把童鞋的竞品分镜拆出来，\n再列一个拍摄清单  ')
    fx.service.close(older.id)

    const newer = await openPanel(fx, { fresh: true })
    await fx.service.send(newer.id, '第二条会话的第一句话')

    // 另一个引擎：新建它不会结束上面那条 codex 会话
    const empty = await openPanel(fx, { fresh: true, runtimeId: 'cli_dsh' })

    // Bot 的对话回合记在同一张表里（surface = bot），面板的列表不看它
    const bot = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    await fx.service.send(bot.id, 'bot 的回合')

    const summaries = fx.service.listSessionSummaries(fx.projectId)
    // 还没有一条用户消息的会话不列（发出第一条消息后才出现在列表里）
    expect(summaries.map((s) => s.id)).toEqual([newer.id, older.id])
    expect(summaries.map((s) => s.surface)).toEqual(['panel', 'panel'])
    // 标题取第一条用户消息的第一行，压掉首尾空白
    expect(summaries[1].title).toBe('帮我把童鞋的竞品分镜拆出来，')
    expect(summaries[1].messageCount).toBe(1)
    expect(summaries[1].status).toBe('closed')
    // 进程不在这个应用里（已结束）时为 false；刚用过的会话为 true
    expect(summaries[1].resident).toBe(false)
    expect(summaries[0].resident).toBe(true)
    expect(summaries[0].title).toBe('第二条会话的第一句话')
    expect(summaries[0].messageCount).toBe(1)
    expect(fx.store.getAgentSession(empty.id)).not.toBeNull()
  })

  it('resume brings a closed session back and continues its native session', async () => {
    const fx = setup({ nativeSessionId: 'native-1' })
    const session = await openPanel(fx)
    await fx.service.send(session.id, '这段对话的第一句话')
    const nativeId = fx.store.getAgentSession(session.id)?.nativeSessionId
    expect(nativeId).toBe('native-1')
    fx.service.close(session.id)
    expect(fx.service.listSessionSummaries(fx.projectId)[0]).toMatchObject({
      status: 'closed',
      resident: false
    })

    const resumed = await fx.service.resume(session.id)
    expect(resumed.id).toBe(session.id)
    expect(resumed.status).toBe('active')
    expect(fx.service.listSessionSummaries(fx.projectId)[0]).toMatchObject({
      status: 'active',
      resident: true
    })
    // 每次重建都重签宿主声明并续接原线程（2026-12-19 实测 thread/resume 带 config 生效）
    expect(fx.drivers[fx.drivers.length - 1].driverOptions.resumeSessionId).toBe('native-1')
    expect(fx.service.hostToolsAttached(session.id)).toBe(true)
    await expect(fx.service.resume('sess_missing')).rejects.toThrow(/not found/)
  })

  it('remove deletes the session with its transcript and refuses while a turn is running', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup({
      nativeSessionId: 'native-1',
      prompt: async (text, emit) => {
        emit({ type: 'text', text: `回复：${text}` })
        await gate
        return { stopReason: 'end_turn', text: `回复：${text}` }
      }
    })
    const session = await openPanel(fx)
    const turn = fx.service.send(session.id, '这条会话会被删除')
    await waitFor(() => fx.drivers[0].promptCalls.length === 1)

    // 回合进行中：不删
    await expect(fx.service.remove(session.id)).rejects.toThrow(/回合中/)
    expect(fx.store.getAgentSession(session.id)).not.toBeNull()

    release()
    await turn
    const workDir = join(fx.dataDir, 'agent-sessions', session.id)
    expect(existsSync(workDir)).toBe(true)
    await fx.service.remove(session.id)
    // 记录、对话记录、在线进程、工作目录都没有了
    expect(fx.store.getAgentSession(session.id)).toBeNull()
    expect(fx.store.listAgentSessionEvents(session.id)).toEqual([])
    expect(fx.service.listSessionSummaries(fx.projectId)).toEqual([])
    expect(fx.service.listEvents(session.id)).toEqual([])
    expect(fx.drivers[0].isClosed).toBe(true)
    expect(existsSync(workDir)).toBe(false)
    // 再删一次：如实报告找不到
    await expect(fx.service.remove(session.id)).rejects.toThrow(/not found/)
  })

  it('sweeps work folders of sessions whose records are gone when the service starts', () => {
    const fx = setup({ nativeSessionId: 'native-1' })
    const root = join(fx.dataDir, 'agent-sessions')
    mkdirSync(join(root, 'sess_orphan'), { recursive: true })
    writeFileSync(join(root, 'sess_orphan', 'session.log'), 'left behind')
    // 记录还在的会话（哪怕已结束）目录要留着：之后续接还要用
    mkdirSync(join(root, 'sess_kept'), { recursive: true })
    fx.store.createAgentSession({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      modelOverride: null,
      effort: null,
      surface: 'panel'
    })
    const keptId = fx.store.listAgentSessions(fx.projectId)[0].id
    renameSync(join(root, 'sess_kept'), join(root, keptId))

    new AgentSessionService(fx.store, { dataDir: fx.dataDir })

    expect(existsSync(join(root, 'sess_orphan'))).toBe(false)
    expect(existsSync(join(root, keptId))).toBe(true)
  })
})

describe('deriveAgentSessionTitle', () => {
  it('takes the first non-empty line and truncates long messages', () => {
    expect(deriveAgentSessionTitle('')).toBe('')
    expect(deriveAgentSessionTitle(null)).toBe('')
    expect(deriveAgentSessionTitle('   \n  ')).toBe('')
    expect(deriveAgentSessionTitle('\n\n  第二行才是正文  \n第三行')).toBe('第二行才是正文')
    const long = '一'.repeat(60)
    const title = deriveAgentSessionTitle(long)
    expect(title).toBe(`${'一'.repeat(40)}…`)
    expect(Array.from(title)).toHaveLength(41)
  })
})

it('project group edits stay scoped; bound interactive sessions read live instructions and reject inactive members', async () => {
  const fx = setup({ nativeSessionId: 'native-group' })
  const { projectId, store, service } = fx
  const originalName = store.getProject(projectId)!.name
  const invite = { projectId, displayName: '小研', role: 'research', runtimeId: 'cli_codex', separateIdentity: true }
  const { memberId } = inviteTeamMember(store, { ...invite, systemPrompt: 'private-instruction-a' })
  const other = inviteTeamMember(store, invite)
  const result = editProjectGroup(store, { kind: 'group', projectId, title: '增长组', description: '调研' })
  expect(store.getProject(projectId)?.name).toBe(originalName)
  expect(readProjectGroup(store, projectId).title).toBe('增长组')
  const savedManager = store.updateBotProfile({
    projectId, name: '增长管家', tagline: '推进增长计划', instructions: '沿用项目管家设置'
  })
  const groupWithManager = readProjectGroup(store, projectId)
  expect(groupWithManager.members.find(m => m.kind === 'manager')).toMatchObject({
    displayName: savedManager.name, responsibility: savedManager.tagline
  })
  expect(result.members.find(m => m.memberId === other.memberId)?.systemPrompt).toBe('')
  expect(JSON.stringify(listTeamMemberDirectory(store, projectId))).not.toContain('private-instruction')
  const session = await service.open({
    projectId, memberId, contextKey: 'direct', agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel'
  })
  await service.send(session.id, 'hello')
  expect(fx.drivers[0].promptCalls[0].text).toContain('private-instruction-a')
  const change = {
    kind: 'agent' as const, projectId, memberId, displayName: '研究员', responsibility: '调研',
    systemPrompt: 'private-instruction-b'
  }
  expect(() => editProjectGroup(store, { ...change, projectId: 'another-project' })).toThrow()
  expect(() => editProjectGroup(store, { ...change, memberId: result.members.find(m => m.kind === 'manager')!.memberId })).toThrow()
  editProjectGroup(store, change)
  await service.send(session.id, 'again')
  expect(fx.drivers[0].promptCalls[1].text).toContain('private-instruction-b')
  expect(fx.drivers[0].promptCalls[1].text).not.toContain('private-instruction-a')
  deactivateTeamMember(store, { projectId, memberId, strategy: 'wait' })
  await expect(service.send(session.id, 'blocked')).rejects.toThrow()
  expect(fx.drivers[0].promptCalls).toHaveLength(2)
  expect(() => editProjectGroup(store, change)).toThrow()
})
