import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionEventRecord, AgentSessionStatusRecord } from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent, DshPermissionDecision } from '../agent-session/driver-events'
import { AUTO_NAME_INSTRUCTION } from '../agent-session/prompt-context'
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
  async readNativeTitle(): Promise<string | null> {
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

describe('AgentSessionService rename & auto-naming', () => {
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

  it('auto-names once after first reply with text, cleans output, and suppresses bypass events & permissions', async () => {
    let permissionDecision: DshPermissionDecision = { decision: 'allow', optionId: 'unset' }
    const fx = setup({
      prompt: async (text, { emit, requestPermission, callIndex }) => {
        if (callIndex === 0) return { stopReason: 'end_turn', text: '   ' }
        if (callIndex === 1) {
          emit({ type: 'text', text: '收到你的需求' })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: '收到你的需求' }
        }
        if (text.startsWith(AUTO_NAME_INSTRUCTION)) {
          emit({ type: 'status', stage: 'thinking' })
          emit({ type: 'thought', text: '思考起名' })
          permissionDecision = await requestPermission()
          const raw = '  「东南亚童鞋爆款分镜拆解」  \n附注：忽略第二行'
          emit({ type: 'text', text: raw })
          emit({ type: 'turn-end', stopReason: 'end_turn' })
          return { stopReason: 'end_turn', text: raw }
        }
        return { stopReason: 'end_turn', text: '第三轮回复' }
      }
    })

    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    await fx.service.send(session.id, '童'.repeat(2500))
    expect(fx.drivers[0].promptCalls).toHaveLength(1)
    expect(fx.store.getAgentSession(session.id)?.title).toBeNull()

    await fx.service.send(session.id, '补充说明')
    await waitFor(() => fx.store.getAgentSession(session.id)?.title === '东南亚童鞋爆款分镜拆解')

    expect(fx.store.getAgentSession(session.id)?.titleSource).toBe('model')
    expect(fx.drivers[0].promptCalls[2].text).toBe(`${AUTO_NAME_INSTRUCTION}\n\n${'童'.repeat(2000)}`)
    expect(permissionDecision).toBeNull()
    expect(fx.service.listEvents(session.id).map((e) => e.type)).toEqual(['user', 'user', 'text', 'turn-end'])
    expect(fx.events.filter((e) => e.event.type === 'permission')).toHaveLength(0)
    expect(fx.statuses).toHaveLength(0)

    await fx.service.send(session.id, '再来一轮')
    expect(fx.drivers[0].promptCalls).toHaveLength(4)
  })

  it('defers auto-naming while another message is queued, then runs when queue drains', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const promptsSeen: string[] = []
    const fx = setup({
      prompt: async (text) => {
        promptsSeen.push(text)
        if (promptsSeen.length === 1) await firstGate
        return { stopReason: 'end_turn', text: text.startsWith(AUTO_NAME_INSTRUCTION) ? '排队后生成的标题' : `回:${text}` }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator' })
    const p1 = fx.service.send(session.id, '第一句需求')
    const p2 = fx.service.send(session.id, '第二句补充')
    await waitFor(() => promptsSeen.length === 1)
    releaseFirst()
    await Promise.all([p1, p2])
    await waitFor(() => fx.store.getAgentSession(session.id)?.title === '排队后生成的标题')
    expect(promptsSeen).toEqual(['第一句需求', '第二句补充', `${AUTO_NAME_INSTRUCTION}\n\n第一句需求`])
  })

  it('skips auto-naming when disabled or for bot sessions, and never overwrites user titles', async () => {
    const fx = setup({
      prompt: async (text) => ({
        stopReason: 'end_turn',
        text: text.startsWith(AUTO_NAME_INSTRUCTION) ? '模型起的名' : '正常回复'
      })
    })
    const bot = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', surface: 'bot' })
    await fx.service.send(bot.id, '管家消息')
    expect(fx.drivers[0].promptCalls).toHaveLength(1)

    fx.store.updateAppSettings({ agentAutoName: false })
    const panelOff = await fx.service.open({ projectId: fx.projectId, agentRole: 'research' })
    await fx.service.send(panelOff.id, '开关关闭时的首条消息')
    expect(fx.drivers[1].promptCalls).toHaveLength(1)
    expect(fx.service.listSessionSummaries(fx.projectId)[0].title).toBe('开关关闭时的首条消息')

    let releaseNaming!: () => void
    const namingGate = new Promise<void>((resolve) => { releaseNaming = resolve })
    const fxRace = setup({
      prompt: async (text) => {
        if (text.startsWith(AUTO_NAME_INSTRUCTION)) {
          await namingGate
          return { stopReason: 'end_turn', text: '迟到的模型标题' }
        }
        return { stopReason: 'end_turn', text: '收到' }
      }
    })
    const s = await fxRace.service.open({ projectId: fxRace.projectId, agentRole: 'coordinator' })
    await fxRace.service.send(s.id, '第一句话')
    await waitFor(() => fxRace.drivers[0].promptCalls.length === 2)
    await fxRace.service.rename(s.id, 'CEO 定的名')
    releaseNaming()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fxRace.store.getAgentSession(s.id)).toMatchObject({ title: 'CEO 定的名', titleSource: 'user' })
  })

  it('keeps original title on timeout without retrying in the same run, and retries once after restart', async () => {
    const dir = makeTempDir('agent-naming-restart-')
    const dbPath = join(dir, 'ade.db')
    let namingAttempts = 0
    const makeService = (store: AdeStore, timeoutMs: number | undefined, hangNaming: boolean) =>
      new AgentSessionService(store, {
        dataDir: dir,
        autoNameTimeoutMs: timeoutMs,
        createSession: (opts) =>
          new FakeDriver(opts, {
            prompt: async (text) => {
              if (!text.startsWith(AUTO_NAME_INSTRUCTION)) return { stopReason: 'end_turn', text: '好' }
              namingAttempts += 1
              return hangNaming
                ? new Promise<AgentPromptResult>(() => {})
                : { stopReason: 'end_turn', text: '重启后起好的标题' }
            }
          })
      })

    const store1 = new AdeStore(dbPath)
    const projectId = store1.createProject({ name: '重启测试', category: '家居' }).id
    const service1 = makeService(store1, 40, true)
    const s = await service1.open({ projectId, agentRole: 'coordinator' })
    await service1.send(s.id, '超时测试首条消息')
    await waitFor(() => namingAttempts === 1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    await service1.send(s.id, '第二条消息')
    expect(namingAttempts).toBe(1)
    expect(service1.listSessionSummaries(projectId)[0].title).toBe('超时测试首条消息')
    service1.closeAll()
    store1.close()

    const store2 = new AdeStore(dbPath)
    const service2 = makeService(store2, undefined, false)
    try {
      await service2.resume(s.id)
      await service2.send(s.id, '重启后继续')
      await waitFor(() => store2.getAgentSession(s.id)?.title === '重启后起好的标题')
      expect(namingAttempts).toBe(2)
      expect(store2.getAgentSession(s.id)?.titleSource).toBe('model')
    } finally {
      service2.closeAll()
      store2.close()
    }
  })

  it('uses MiniMax Code native title when available and falls back to bypass prompt when unavailable', async () => {
    const fxHit = setup({
      nativeTitle: async () => '  MiniMax 原生会话名  ',
      prompt: async () => ({ stopReason: 'end_turn', text: '收到' })
    })
    const s1 = await fxHit.service.open({ projectId: fxHit.projectId, agentRole: 'coordinator', runtimeId: 'cli_mcode' })
    await fxHit.service.send(s1.id, '你好 MiniMax')
    await waitFor(() => fxHit.store.getAgentSession(s1.id)?.title === 'MiniMax 原生会话名')
    expect(fxHit.drivers[0].nativeTitleCalls).toBe(1)
    expect(fxHit.drivers[0].promptCalls).toHaveLength(1)
    expect(fxHit.store.getAgentSession(s1.id)?.titleSource).toBe('model')

    const fxMiss = setup({
      nativeTitle: async () => null,
      prompt: async (text) => ({
        stopReason: 'end_turn',
        text: text.startsWith(AUTO_NAME_INSTRUCTION) ? '兜底旁路标题' : '收到'
      })
    })
    const s2 = await fxMiss.service.open({ projectId: fxMiss.projectId, agentRole: 'coordinator', runtimeId: 'cli_mcode' })
    await fxMiss.service.send(s2.id, '没有原生标题')
    await waitFor(() => fxMiss.store.getAgentSession(s2.id)?.title === '兜底旁路标题')
    expect(fxMiss.drivers[0].nativeTitleCalls).toBe(1)
    expect(fxMiss.drivers[0].promptCalls).toHaveLength(2)
  })
})
