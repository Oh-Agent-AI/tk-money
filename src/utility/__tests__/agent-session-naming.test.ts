import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionEventRecord, AgentSessionStatusRecord } from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent, DshPermissionDecision } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'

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
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
interface FakeBehavior {
  nativeTitle?: () => Promise<string | null>
  prompt?: (
    text: string,
    ctx: { emit: (event: AgentDriverEvent) => void; requestPermission: () => Promise<DshPermissionDecision>; callIndex: number }
  ) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  nativeTitleCalls = 0
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {}

  get sessionId(): string { return 'native-1' }
  get isClosed(): boolean { return this.closed }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    const callIndex = this.promptCalls.length
    this.promptCalls.push({ text, options })
    if (!this.behavior.prompt) return { stopReason: 'end_turn', text: '默认回复' }
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    const requestPermission = async (): Promise<DshPermissionDecision> =>
      this.driverOptions.onPermission
        ? this.driverOptions.onPermission({
            requestId: 100 + callIndex,
            sessionId: this.sessionId,
            title: 'Write file',
            options: [{ optionId: 'allow', name: 'Allow' }]
          })
        : null
    return this.behavior.prompt(text, { emit, requestPermission, callIndex })
  }
  async readNativeTitle(_timeoutMs?: number): Promise<string | null> {
    this.nativeTitleCalls += 1
    return this.behavior.nativeTitle ? this.behavior.nativeTitle() : null
  }
  close(): void { this.closed = true }
  async waitForExit(): Promise<void> {}
}

function setup(behavior: FakeBehavior = {}, autoNameTimeoutMs?: number) {
  const dir = makeTempDir('agent-naming-')
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const events: AgentSessionEventRecord[] = []
  const statuses: AgentSessionStatusRecord[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    autoNameTimeoutMs,
    createSession: (opts) => {
      const driver = new FakeDriver(opts, behavior)
      drivers.push(driver)
      return driver
    }
  })
  service.onEvent((rec) => events.push(rec))
  service.onStatus((rec) => statuses.push(rec))
  cleanups.push(() => { service.closeAll(); store.close() })
  const projectId = store.createProject({ name: '起名测试', category: '童鞋' }).id
  return { store, service, projectId, dir, drivers, events, statuses }
}

describe('AgentSessionService rename & native title adoption', () => {
  it('rename trims whitespace, rejects blank titles, and truncates to 40 chars', async () => {
    const fx = setup()
    fx.store.updateAppSettings({ agentAutoName: false })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })

    await expect(fx.service.rename(session.id, '   \n\t  ')).rejects.toThrow(/不能为空/)
    await expect(fx.service.rename('sess_missing', '有效标题')).rejects.toThrow(/not found/)

    const trimmed = await fx.service.rename(session.id, '  东南亚选品讨论  ')
    expect(trimmed).toMatchObject({ title: '东南亚选品讨论', titleSource: 'user' })

    const long = await fx.service.rename(session.id, `  ${'鞋'.repeat(55)}  `)
    expect(long).toMatchObject({ title: '鞋'.repeat(40), titleSource: 'user' })
  })

  it('never sends a naming request anymore: title stays the first message (2026-12-14 decision ①)', async () => {
    const fx = setup({
      prompt: async (text, { emit, callIndex }) => {
        if (callIndex === 0) {
          emit({ type: 'text', text: '收到你的需求' })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
        }
        return { stopReason: 'end_turn', text: '收到你的需求' }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    // 首条消息超过 2000 字：以前会截断后拿去起名，现在根本没有起名请求
    await fx.service.send(session.id, '童'.repeat(2500))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fx.drivers[0].promptCalls).toHaveLength(1)
    expect(fx.drivers[0].promptCalls[0].text.startsWith('童')).toBe(true)
    // 标题保持空：列表按第一条消息显示（截到 40 字）
    expect(fx.store.getAgentSession(session.id)?.title).toBeNull()
    expect(fx.service.listSessionSummaries(fx.projectId)[0].title).toBe('童'.repeat(40) + '…')
    // 原生标题读了一次（DSH 的实现是本地直接返回 null，不发请求）：没有就保持首条消息
    expect(fx.drivers[0].nativeTitleCalls).toBe(1)

    await fx.service.send(session.id, '补充说明')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fx.drivers[0].promptCalls).toHaveLength(2)
    // 同一运行里最多读一次
    expect(fx.drivers[0].nativeTitleCalls).toBe(1)
  })

  it('adopts the engine native title once, cleans it, and never overwrites the CEO rename', async () => {
    const fx = setup({
      nativeTitle: async () => '  「MiniMax 原生会话名」  ',
      prompt: async () => ({ stopReason: 'end_turn', text: '收到' })
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_mcode' })
    await fx.service.send(session.id, '你好 MiniMax')
    await waitFor(() => fx.store.getAgentSession(session.id)?.title === 'MiniMax 原生会话名')
    expect(fx.store.getAgentSession(session.id)?.titleSource).toBe('model')
    // 标题只读一次：不发旁路请求、同一运行不重复读
    expect(fx.drivers[0].promptCalls).toHaveLength(1)
    expect(fx.drivers[0].nativeTitleCalls).toBe(1)

    await fx.service.send(session.id, '第二轮')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fx.drivers[0].nativeTitleCalls).toBe(1)
    expect(fx.store.getAgentSession(session.id)?.title).toBe('MiniMax 原生会话名')

    await fx.service.rename(session.id, 'CEO 定的名')
    expect(fx.store.getAgentSession(session.id)).toMatchObject({ title: 'CEO 定的名', titleSource: 'user' })
    await fx.service.send(session.id, '改名后再发')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fx.store.getAgentSession(session.id)?.title).toBe('CEO 定的名')
  })

  it('skips native-title adoption when disabled or for bot sessions, and the read stays cheap', async () => {
    const fx = setup({
      nativeTitle: async () => '不该被读走的名字',
      prompt: async () => ({ stopReason: 'end_turn', text: '正常回复' })
    })
    const bot = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', surface: 'bot' })
    await fx.service.send(bot.id, '管家消息')
    expect(fx.drivers[0].promptCalls).toHaveLength(1)
    expect(fx.drivers[0].nativeTitleCalls).toBe(0)

    fx.store.updateAppSettings({ agentAutoName: false })
    const panelOff = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })
    await fx.service.send(panelOff.id, '开关关闭时的首条消息')
    expect(fx.drivers[1].promptCalls).toHaveLength(1)
    expect(fx.drivers[1].nativeTitleCalls).toBe(0)
    expect(fx.service.listSessionSummaries(fx.projectId)[0].title).toBe('开关关闭时的首条消息')
  })

  it('keeps the first message when reading the native title times out, and retries once after restart', async () => {
    const dir = makeTempDir('agent-naming-restart-')
    const dbPath = join(dir, 'ade.db')
    let readAttempts = 0
    let hang = true
    const makeService = (store: AdeStore, timeoutMs: number | undefined) =>
      new AgentSessionService(store, {
        dataDir: dir,
        autoNameTimeoutMs: timeoutMs,
        createSession: (opts) =>
          new FakeDriver(opts, {
            nativeTitle: async () => {
              readAttempts += 1
              return hang
                ? new Promise<string | null>(() => {})
                : '重启后读到的原生标题'
            }
          })
      })

    const store1 = new AdeStore(dbPath)
    const projectId = store1.createProject({ name: '重启测试', category: '家居' }).id
    const service1 = makeService(store1, 40)
    const s = await service1.open({ projectId, agentRole: 'coordinator' })
    await service1.send(s.id, '超时测试首条消息')
    await waitFor(() => readAttempts === 1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    // 读标题超时：标题保持首条消息；同一运行里不再重试
    expect(service1.listSessionSummaries(projectId)[0].title).toBe('超时测试首条消息')
    await service1.send(s.id, '第二条消息')
    expect(readAttempts).toBe(1)
    service1.closeAll()
    store1.close()

    const store2 = new AdeStore(dbPath)
    const service2 = makeService(store2, undefined)
    try {
      hang = false
      await service2.resume(s.id)
      await service2.send(s.id, '重启后继续')
      await waitFor(() => store2.getAgentSession(s.id)?.title === '重启后读到的原生标题')
      expect(readAttempts).toBe(2)
      expect(store2.getAgentSession(s.id)?.titleSource).toBe('model')
    } finally {
      service2.closeAll()
      store2.close()
    }
  })
})
