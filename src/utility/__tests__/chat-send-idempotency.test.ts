import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isUncertainSendReceipt } from '../../shared/chat/send-contract'
import type { ConversationInterpreter } from '../bot/conversation'
import { createBotRuntime } from '../bot/runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { getChatSendRequest } from '../db/chat-send-requests'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

const tempDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface FakeBehavior {
  prompt?: (text: string, emit: (event: AgentDriverEvent) => void) => Promise<AgentPromptResult>
}

class FakeSession implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls: string[] = []
  constructor(
    private readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {}

  get sessionId(): string {
    return 'native-fake'
  }
  get isClosed(): boolean {
    return false
  }
  async start(): Promise<{ sessionId: string }> {
    return { sessionId: 'native-fake' }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push(text)
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt(text, emit)
    return { stopReason: 'end_turn', text: `回复:${text}` }
  }
  close(): void {}
  async waitForExit(): Promise<void> {}
}

function makeAgentHarness(options: { dbPath?: string; behavior?: FakeBehavior; dataDir?: string } = {}) {
  const dir = options.dataDir ?? makeTempDir('chat-send-agent-')
  const store = new AdeStore(options.dbPath ?? join(dir, `store-${Math.random().toString(36).slice(2)}.sqlite`))
  const drivers: FakeSession[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    mcpEnabled: false,
    createSession: (driverOptions) => {
      const driver = new FakeSession(driverOptions, options.behavior ?? {})
      drivers.push(driver)
      return driver
    }
  })
  cleanupFns.push(async () => {
    await service.closeAll()
    store.close()
  })
  return { store, service, drivers, dir }
}

function addAgentMember(store: AdeStore, projectId: string): string {
  const id = `tmm_agent_${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
    VALUES (?, ?, 'agent', '研发甲', 'research', 'cli_codex', 'active', ?, ?)
  `).run(id, projectId, now, now)
  return id
}

function userEvents(service: AgentSessionService, sessionId: string) {
  return service.listEvents(sessionId).filter((event) => event.type === 'user')
}

describe('AGENT_SESSION_SEND clientRequestId 幂等（U04）', () => {
  it('completed 同 ID 同载荷重放返回原结果且 user 事件一条，异载荷报 REQUEST_CONFLICT', async () => {
    const { store, service, drivers } = makeAgentHarness()
    const projectId = store.createProject({ name: '幂等项目', category: '玩具' }).id
    const opened = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })

    const first = await service.send(opened.id, '第一版方案', { clientRequestId: 'req-complete-1' })
    if (first.sendState !== 'completed') throw new Error(`预期 completed：${JSON.stringify(first)}`)
    expect(first.text).toContain('第一版方案')
    expect(drivers[0].promptCalls).toHaveLength(1)

    const userList = userEvents(service, opened.id)
    expect(userList).toHaveLength(1)
    expect(userList[0].payload).toMatchObject({
      text: '第一版方案',
      clientRequestId: 'req-complete-1'
    })
    const turnId = (userList[0].payload as { turnId: string }).turnId
    expect(turnId).toBeTruthy()

    const replay = await service.send(opened.id, '第一版方案', { clientRequestId: 'req-complete-1' })
    expect(replay).toEqual(first)
    expect(drivers[0].promptCalls).toHaveLength(1)
    expect(userEvents(service, opened.id)).toHaveLength(1)

    const ledger = getChatSendRequest(store.db, {
      channel: 'agent_session', scope: opened.id, projectId, clientRequestId: 'req-complete-1'
    })
    expect(ledger).toMatchObject({ state: 'completed', turnId, userRefId: userList[0].id })
    expect(ledger?.dispatchedAt).toBeTruthy()

    await expect(
      service.send(opened.id, '被改掉的内容', { clientRequestId: 'req-complete-1' })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
    expect(drivers[0].promptCalls).toHaveLength(1)

    // 未传 clientRequestId 的旧调用完全保持原返回形状与事件载荷
    const legacy = await service.send(opened.id, '普通发送')
    expect('sendState' in legacy).toBe(false)
    expect(legacy.stopReason).toBe('end_turn')
  })

  it('in-flight 同 key 合并为一次 prompt；in-flight 异载荷立即 REQUEST_CONFLICT', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { store, service, drivers } = makeAgentHarness({
      behavior: {
        prompt: async () => {
          await gate
          return { stopReason: 'end_turn', text: '并发完成' }
        }
      }
    })
    const projectId = store.createProject({ name: '并发项目', category: '玩具' }).id
    const opened = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })

    const p1 = service.send(opened.id, '并发正文', { clientRequestId: 'req-flight-1' })
    const p2 = service.send(opened.id, '并发正文', { clientRequestId: 'req-flight-1' })
    const p3Conflict = service.send(opened.id, '并发冲突正文', { clientRequestId: 'req-flight-1' })
      .then(() => null, (err: unknown) => err)

    await waitFor(() => drivers[0].promptCalls.length === 1)
    const conflictErr = await p3Conflict
    expect(conflictErr).toMatchObject({ code: 'REQUEST_CONFLICT' })
    expect(drivers[0].promptCalls).toHaveLength(1)

    release()
    const [r1, r2] = await Promise.all([p1, p2])
    if (r1.sendState !== 'completed' || r2.sendState !== 'completed') throw new Error('预期并发结果均 completed')
    expect(r2).toEqual(r1)
    expect(drivers[0].promptCalls).toHaveLength(1)
    expect(userEvents(service, opened.id)).toHaveLength(1)
  })

  it('beforePrompt 门禁失败后同 ID 重试成功，user 事件仍只有一条且沿用固定 turnId', async () => {
    let rejectGate = true
    const { store, service, drivers } = makeAgentHarness()
    const projectId = store.createProject({ name: '门禁项目', category: '玩具' }).id
    const opened = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const beforePrompt = (): void => {
      if (rejectGate) throw new Error('R02 门禁复核拒绝：成员已停用')
    }

    await expect(
      service.send(opened.id, '门禁后发送', { clientRequestId: 'req-gate-1', beforePrompt })
    ).rejects.toThrow('R02 门禁复核拒绝')
    expect(drivers[0].promptCalls).toHaveLength(0)
    expect(userEvents(service, opened.id)).toHaveLength(1)

    const failedLedger = getChatSendRequest(store.db, {
      channel: 'agent_session', scope: opened.id, projectId, clientRequestId: 'req-gate-1'
    })
    expect(failedLedger).toMatchObject({ state: 'failed', dispatchedAt: null, turnId: expect.any(String) })

    rejectGate = false
    const retried = await service.send(opened.id, '门禁后发送', { clientRequestId: 'req-gate-1', beforePrompt })
    expect(retried.sendState).toBe('completed')
    expect(drivers[0].promptCalls).toHaveLength(1)
    const users = userEvents(service, opened.id)
    expect(users).toHaveLength(1)
    expect((users[0].payload as { turnId: string }).turnId).toBe(failedLedger?.turnId)
  })

  it('派发后异常与 stopReason=unknown 返回 uncertain，prompt 只执行一次绝不自动重调', async () => {
    const { store, service, drivers } = makeAgentHarness({
      behavior: {
        prompt: async (text) => {
          if (text.includes('网络中断')) throw new Error('driver connection lost after write')
          return { stopReason: 'unknown', text: '部分输出' }
        }
      }
    })
    const projectId = store.createProject({ name: '异常项目', category: '玩具' }).id
    const opened = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })

    const failedAfterDispatch = await service.send(opened.id, '网络中断请处理', { clientRequestId: 'req-lost-1' })
    expect(isUncertainSendReceipt(failedAfterDispatch)).toBe(true)
    expect(failedAfterDispatch).toMatchObject({ clientRequestId: 'req-lost-1', reasonCode: 'DISPATCH_RECEIPT_UNKNOWN' })

    const replayLost = await service.send(opened.id, '网络中断请处理', { clientRequestId: 'req-lost-1' })
    expect(isUncertainSendReceipt(replayLost)).toBe(true)
    expect(drivers[0].promptCalls).toHaveLength(1)

    const unknownStop = await service.send(opened.id, '返回 unknown', { clientRequestId: 'req-unknown-1' })
    expect(isUncertainSendReceipt(unknownStop)).toBe(true)
    const replayUnknown = await service.send(opened.id, '返回 unknown', { clientRequestId: 'req-unknown-1' })
    expect(isUncertainSendReceipt(replayUnknown)).toBe(true)
    expect(drivers[0].promptCalls).toHaveLength(2)
  })

  it('进程重启恢复：已 dispatched 但未完成的账本行在新实例上返回 uncertain 且零重调', async () => {
    const dir = makeTempDir('chat-send-restart-')
    const dbPath = join(dir, 'restart.sqlite')
    let releasePrompt!: (value: AgentPromptResult) => void
    const hanging = new Promise<AgentPromptResult>((resolve) => { releasePrompt = resolve })
    const firstHarness = makeAgentHarness({ dbPath, dataDir: join(dir, 'd1'), behavior: { prompt: () => hanging } })
    const project = firstHarness.store.createProject({ name: '重启项目', category: '玩具' })
    const opened = await firstHarness.service.open({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex' })

    const firstPromise = firstHarness.service.send(opened.id, '重启前已发出', { clientRequestId: 'req-restart-1' })
    await waitFor(() => firstHarness.drivers[0].promptCalls.length === 1)
    const dispatchedRow = getChatSendRequest(firstHarness.store.db, {
      channel: 'agent_session', scope: opened.id, projectId: project.id, clientRequestId: 'req-restart-1'
    })
    expect(dispatchedRow).toMatchObject({ state: 'dispatched' })

    // 模拟宿主 utility 进程重启：第二个独立 DB 连接 + 新 AgentSessionService，旧调用尚未结算
    const secondStore = new AdeStore(dbPath)
    const secondDrivers: FakeSession[] = []
    const secondService = new AgentSessionService(secondStore, {
      dataDir: join(dir, 'd2'),
      mcpEnabled: false,
      createSession: (driverOptions) => {
        const d = new FakeSession(driverOptions, {})
        secondDrivers.push(d)
        return d
      }
    })
    cleanupFns.push(async () => {
      await secondService.closeAll()
      secondStore.close()
    })

    const afterRestart = await secondService.send(opened.id, '重启前已发出', { clientRequestId: 'req-restart-1' })
    expect(isUncertainSendReceipt(afterRestart)).toBe(true)
    expect(secondDrivers).toHaveLength(0)
    expect(getChatSendRequest(secondStore.db, {
      channel: 'agent_session', scope: opened.id, projectId: project.id, clientRequestId: 'req-restart-1'
    })).toMatchObject({ state: 'uncertain' })

    releasePrompt({ stopReason: 'end_turn', text: '迟到的回复' })
    const lateSettled = await firstPromise
    expect(lateSettled).toMatchObject({ sendState: 'completed', stopReason: 'end_turn', text: '迟到的回复' })
    expect(firstHarness.drivers[0].promptCalls).toHaveLength(1)
    expect(getChatSendRequest(firstHarness.store.db, {
      channel: 'agent_session', scope: opened.id, projectId: project.id, clientRequestId: 'req-restart-1'
    })).toMatchObject({ state: 'completed' })
    const reconciled = await secondService.send(opened.id, '重启前已发出', { clientRequestId: 'req-restart-1' })
    expect(reconciled).toMatchObject({ sendState: 'completed', stopReason: 'end_turn', text: '迟到的回复' })
    expect(secondDrivers).toHaveLength(0)
  })

  it('expectedProjectId/expectedMemberId/direct 核验在派发前拒绝错投且不写第二条 user 事件', async () => {
    const { store, service, drivers } = makeAgentHarness()
    const projectId = store.createProject({ name: '私聊项目', category: '玩具' }).id
    const otherProjectId = store.createProject({ name: '其他项目', category: '玩具' }).id
    const memberId = addAgentMember(store, projectId)
    const opened = await service.openMemberContext({
      projectId, memberId, contextKey: 'direct', agentRole: 'research', runtimeId: 'cli_codex'
    })
    expect(opened.session).not.toBeNull()
    const sessionId = opened.session!.id

    await expect(
      service.send(sessionId, '私聊正文', {
        clientRequestId: 'req-direct-1',
        expectedProjectId: otherProjectId,
        expectedMemberId: memberId,
        direct: true
      })
    ).rejects.toMatchObject({ code: 'AGENT_SESSION_TARGET_MISMATCH' })
    expect(drivers[0]?.promptCalls ?? []).toHaveLength(0)

    await expect(
      service.send(sessionId, '私聊正文', {
        clientRequestId: 'req-direct-2',
        expectedProjectId: projectId,
        expectedMemberId: 'someone-else',
        direct: true
      })
    ).rejects.toMatchObject({ code: 'AGENT_SESSION_TARGET_MISMATCH' })
    expect(drivers[0]?.promptCalls ?? []).toHaveLength(0)

    const sent = await service.send(sessionId, '私聊正文', {
      clientRequestId: 'req-direct-1',
      expectedProjectId: projectId,
      expectedMemberId: memberId,
      direct: true
    })
    expect(sent.sendState).toBe('completed')
    expect(drivers[0].promptCalls).toHaveLength(1)
    expect(userEvents(service, sessionId)).toHaveLength(1)
  })
})

describe('BOT_SEND sendIdempotent 幂等与派发边界（U04）', () => {
  function makeBot(store: AdeStore, dataDir: string, interpret?: ConversationInterpreter) {
    return createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir,
      getSkills: () => [],
      runTask: () => {
        throw new Error('测试不应触发执行器')
      },
      ...(interpret ? { interpretConversation: interpret } : {})
    })
  }

  it('本地无 Runtime 与「记住：」命令正常 completed，重放不新增 bot_message 也不调模型', async () => {
    const dir = makeTempDir('chat-send-bot-local-')
    const store = new AdeStore(join(dir, 'bot.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '本地项目', category: '玩具', projectDir: join(dir, 'proj') }).id
    // 经典路径是「显式关闭」的对照：默认解锁后必须写明 enabled=false（§2.6）
    updateManagerSettings(store, projectId, { enabled: false })

    let calls = 0
    const interpret: ConversationInterpreter = async () => {
      calls += 1
      return { intent: 'chat', reply: '模型回复', goalText: null, control: null, modelUsed: null }
    }
    const bot = makeBot(store, dir, interpret)

    const noRuntime = await bot.sendIdempotent(projectId, '你好管家', { clientRequestId: 'req-bot-local' })
    if (noRuntime.sendState !== 'completed') throw new Error('预期本地无 Runtime 返回 completed')
    expect(noRuntime.messages).toHaveLength(2)
    const noRuntimeReplay = await bot.sendIdempotent(projectId, '你好管家', { clientRequestId: 'req-bot-local' })
    expect(noRuntimeReplay).toEqual(noRuntime)
    expect(store.listBotMessages(projectId)).toHaveLength(2)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'req-bot-local'
    })).toMatchObject({ state: 'completed', dispatchedAt: null })

    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const remembered = await bot.sendIdempotent(projectId, '记住：不要用 AI 口播', { clientRequestId: 'req-bot-mem' })
    if (remembered.sendState !== 'completed') throw new Error('预期记忆命令返回 completed')
    expect(remembered.messages[1].text).toBe('已记住')
    const rememberedReplay = await bot.sendIdempotent(projectId, '记住：不要用 AI 口播', { clientRequestId: 'req-bot-mem' })
    expect(rememberedReplay).toEqual(remembered)
    expect(store.listProjectMemory(projectId)).toHaveLength(1)
    expect(calls).toBe(0)
  })

  it('模型完成回放返回原消息 IDs；派发后错误返回 uncertain 且模型只调一次', async () => {
    const dir = makeTempDir('chat-send-bot-model-')
    const store = new AdeStore(join(dir, 'bot.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '模型项目', category: '玩具' }).id
    updateManagerSettings(store, projectId, { enabled: false }) // 经典路径对照（§2.6）
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })

    let mode: 'ok' | 'throw' = 'ok'
    let calls = 0
    const interpret: ConversationInterpreter = async () => {
      calls += 1
      if (mode === 'throw') throw new Error('模型进程崩溃且回执丢失')
      return { intent: 'chat', reply: '管家正式回复', goalText: null, control: null, modelUsed: 'fake' }
    }
    const bot = makeBot(store, dir, interpret)

    const ok = await bot.sendIdempotent(projectId, '汇报一下', { clientRequestId: 'req-bot-ok' })
    if (ok.sendState !== 'completed') throw new Error('预期模型完成返回 completed')
    expect(ok.messages[1].text).toBe('管家正式回复')
    const replay = await bot.sendIdempotent(projectId, '汇报一下', { clientRequestId: 'req-bot-ok' })
    expect(replay).toEqual(ok)
    expect(calls).toBe(1)
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)

    await expect(
      bot.sendIdempotent(projectId, '汇报一下改成别的', { clientRequestId: 'req-bot-ok' })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })

    mode = 'throw'
    const uncertain = await bot.sendIdempotent(projectId, '这条会崩', { clientRequestId: 'req-bot-crash' })
    expect(isUncertainSendReceipt(uncertain)).toBe(true)
    const uncertainReplay = await bot.sendIdempotent(projectId, '这条会崩', { clientRequestId: 'req-bot-crash' })
    expect(uncertainReplay).toEqual(uncertain)
    expect(calls).toBe(2)
    // 已派发失败未额外写入本地失败文案充当完成结果，user 消息仅一条
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(2)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'req-bot-crash'
    })).toMatchObject({ state: 'uncertain' })
  })

  it('BOT_SEND before-dispatch 本地失败复用已写 user 消息重试成功', async () => {
    const dir = makeTempDir('chat-send-bot-before-')
    const store = new AdeStore(join(dir, 'bot.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '前置失败项目', category: '玩具' }).id
    updateManagerSettings(store, projectId, { enabled: false }) // 经典路径对照（§2.6）
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })

    let calls = 0
    const bot = makeBot(store, dir, async () => {
      calls += 1
      return { intent: 'chat', reply: '重试成功回复', goalText: null, control: null, modelUsed: null }
    })

    const originalEnsure = store.ensureBotState.bind(store)
    let failOnce = true
    store.ensureBotState = (pid: string) => {
      if (failOnce) {
        failOnce = false
        throw new Error('BOT_STATE_TEMPORARY_BUSY')
      }
      return originalEnsure(pid)
    }

    await expect(
      bot.sendIdempotent(projectId, '失败后重试', { clientRequestId: 'req-bot-before' })
    ).rejects.toThrow('BOT_STATE_TEMPORARY_BUSY')
    expect(calls).toBe(0)
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)

    const retried = await bot.sendIdempotent(projectId, '失败后重试', { clientRequestId: 'req-bot-before' })
    if (retried.sendState !== 'completed') throw new Error('预期重试返回 completed')
    expect(retried.messages[0].text).toBe('失败后重试')
    expect(calls).toBe(1)
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)
    expect(store.listBotMessages(projectId)).toHaveLength(2)
  })

  it('BOT_SEND in-flight 合并为一次模型调用与一条 user 消息', async () => {
    const dir = makeTempDir('chat-send-bot-flight-')
    const store = new AdeStore(join(dir, 'bot.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '在途项目', category: '玩具' }).id
    updateManagerSettings(store, projectId, { enabled: false }) // 经典路径对照（§2.6）
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })

    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    const bot = makeBot(store, dir, async () => {
      calls += 1
      await gate
      return { intent: 'chat', reply: '并发回复', goalText: null, control: null, modelUsed: null }
    })

    const p1 = bot.sendIdempotent(projectId, '同一条请求', { clientRequestId: 'req-bot-flight' })
    const p2 = bot.sendIdempotent(projectId, '同一条请求', { clientRequestId: 'req-bot-flight' })
    await waitFor(() => calls === 1)
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    if (r1.sendState !== 'completed') throw new Error('预期 BOT_SEND 并发返回 completed')
    expect(calls).toBe(1)
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)
  })
})
