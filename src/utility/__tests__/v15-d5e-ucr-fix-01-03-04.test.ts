import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSession, RuntimeBinding } from '../../shared/contracts'
import { isUncertainSendReceipt } from '../../shared/chat/send-contract'
import type { ManagerTurn } from '../../shared/manager-contracts'
import { createBotRuntime } from '../bot/runtime'
import { interpretWithRuntime } from '../bot/conversation'
import { executeChatSendIdempotent } from '../chat/send-idempotency'
import { updateManagerSettings } from '../db/manager-policy'
import { ensureDefaultTeam, initializeTeamProject, routeTeamSend } from '../db/team-collaboration'
import { getChatSendRequest } from '../db/chat-send-requests'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runStructuredCli, StructuredCliNotStartedError } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { revokeCostAuthorization } from '../db/cost-authorization'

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

function makeBot(store: AdeStore, dataDir: string, extra: Partial<Parameters<typeof createBotRuntime>[0]> = {}) {
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir,
    getSkills: () => [],
    runTask: () => {
      throw new Error('测试不应触发执行器')
    },
    ...extra
  })
}

function validConversationCli(reply: string): Awaited<ReturnType<typeof runStructuredCli>> {
  const data = { intent: 'chat', reply, goalText: null, control: null }
  return { data, modelUsed: 'fake-cli-model', rawOutput: JSON.stringify(data) } as Awaited<
    ReturnType<typeof runStructuredCli>
  >
}

describe('UCR-FIX-01：Manager 与普通 interpret 派发边界及业务回复落账', () => {
  it('Manager 预算/计费被拒（V1.5 默认放开后拒绝夹具改为显式撤销）：费用门禁拒绝时不越过派发边界、账本不为 uncertain，私聊与群均有回复且确认预算后可继续', async () => {
    const dir = makeTempDir('ucr-fix01-budget-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({
      name: '预算门禁项目',
      category: '玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    }).id
    initializeTeamProject(store, projectId)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    updateManagerSettings(store, projectId, { enabled: true })
    // V1.5 费用默认放开：新项目读取为默认授权并放行，被拒前提改为 CEO 显式撤销
    revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')

    let cliCalls = 0
    const cliRunner: typeof runStructuredCli = (async () => {
      cliCalls += 1
      return validConversationCli('预算后正常回复')
    }) as typeof runStructuredCli
    const bot = makeBot(store, dir, { cliRunnerOverride: cliRunner })

    // 管家私聊：费用授权已撤销 -> authorizeManagerModelCall 在 beforeModelDispatch 之前拒绝
    const directRes = await bot.sendIdempotent(projectId, '先分析一下近况', {
      clientRequestId: 'fix01-budget-direct'
    })
    expect(directRes.sendState).toBe('completed')
    if (directRes.sendState !== 'completed') return
    expect(directRes.messages).toHaveLength(2)
    expect(directRes.messages[1].role).toBe('bot')
    expect(directRes.messages[1].text).toContain('未发起调用')
    expect(cliCalls).toBe(0)
    const directLedger = getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-budget-direct'
    })
    expect(directLedger).toMatchObject({ state: 'completed', dispatchedAt: null })
    expect(directLedger?.state).not.toBe('uncertain')

    // 项目群：同一预算拒绝路径，管家回复投影进群，群与 bot 账本均不锁 uncertain
    const groupReceipt = await routeTeamSend(store, bot, {
      projectId,
      clientRequestId: 'fix01-budget-group',
      operationKind: 'message',
      text: '群里问预算状态',
      mode: 'discuss'
    })
    expect(groupReceipt.sendState).not.toBe('uncertain')
    expect(groupReceipt.status).toBe('stored')
    expect(cliCalls).toBe(0)
    const groupBotLedger = getChatSendRequest(store.db, {
      channel: 'bot',
      scope: projectId,
      projectId,
      clientRequestId: `team:${ensureDefaultTeam(store, projectId).user.id}:fix01-budget-group`
    })
    expect(groupBotLedger).toMatchObject({ state: 'completed', dispatchedAt: null })
    const projectedCount = Number(
      (store.db.prepare(
        "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'bot_message'"
      ).get(projectId) as { n: number }).n
    )
    expect(projectedCount).toBeGreaterThanOrEqual(1)

    // 确认费用授权后，新请求正常调用模型并 completed；旧请求重放返回原消息不重复调模型
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    const afterAuth = await bot.sendIdempotent(projectId, '预算已确认，请继续', {
      clientRequestId: 'fix01-budget-after'
    })
    expect(afterAuth.sendState).toBe('completed')
    if (afterAuth.sendState !== 'completed') return
    expect(afterAuth.messages[1].text).toBe('预算后正常回复')
    expect(cliCalls).toBe(1)
    const directReplay = await bot.sendIdempotent(projectId, '先分析一下近况', {
      clientRequestId: 'fix01-budget-direct'
    })
    expect(directReplay).toEqual(directRes)
    expect(cliCalls).toBe(1)
  })

  it('Manager retryable 业务态：runner.run 已落库 BotMessage，正常返回并入账 completed、不抛 MANAGER_TURN_INCOMPLETE', async () => {
    const dir = makeTempDir('ucr-fix01-retryable-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '预算耗尽项目', category: '玩具' }).id
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    updateManagerSettings(store, projectId, { enabled: true })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')

    let cliCalls = 0
    const loopingTurn: ManagerTurn = {
      reply: '还在核对经营数据，尚未收尾',
      reads: [{ callId: 'r1', tool: 'get_project_state', input: { includeText: false } }]
    }
    const cliRunner: typeof runStructuredCli = (async () => {
      cliCalls += 1
      return { data: loopingTurn, modelUsed: 'fake-cli-model', rawOutput: JSON.stringify(loopingTurn) }
    }) as unknown as typeof runStructuredCli
    const bot = makeBot(store, dir, { cliRunnerOverride: cliRunner })

    const res = await bot.sendIdempotent(projectId, '持续推进直到确认结果', {
      clientRequestId: 'fix01-retryable-1'
    })
    expect(res.sendState).toBe('completed')
    if (res.sendState !== 'completed') return
    expect(res.messages).toHaveLength(2)
    expect(res.messages[1].role).toBe('bot')
    expect(res.messages[1].id).toBeTruthy()
    expect(store.getBotMessage(res.messages[1].id)?.id).toBe(res.messages[1].id)
    expect(cliCalls).toBeGreaterThan(1)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-retryable-1'
    })).toMatchObject({ state: 'completed', dispatchedAt: expect.any(String) })
  })

  it('Manager cliRunner 未启动（StructuredCliNotStartedError）：不伪造已派发，dispatched_at 回退 NULL，如实返回未启动原因', async () => {
    const dir = makeTempDir('ucr-fix01-mgr-enoent-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: 'CLI未安装项目', category: '玩具' }).id
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    updateManagerSettings(store, projectId, { enabled: true })
    allowFreeManagerRuntime(store, projectId, 'cli_codex')

    let mode: 'not-installed' | 'ok' = 'not-installed'
    let cliCalls = 0
    const cliRunner: typeof runStructuredCli = (async () => {
      cliCalls += 1
      if (mode === 'not-installed') {
        throw new StructuredCliNotStartedError('CLI runtime "cli_codex" is not installed or could not be resolved')
      }
      return validConversationCli('CLI 安装后回复')
    }) as typeof runStructuredCli
    const bot = makeBot(store, dir, { cliRunnerOverride: cliRunner })

    const res = await bot.sendIdempotent(projectId, '帮我推进一下', {
      clientRequestId: 'fix01-mgr-enoent'
    })
    expect(res.sendState).toBe('completed')
    if (res.sendState !== 'completed') return
    expect(res.messages[1].text).toContain('not installed')
    expect(res.messages[1].text).not.toContain('CLI 安装后回复')
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-mgr-enoent'
    })).toMatchObject({ state: 'completed', dispatchedAt: null })

    mode = 'ok'
    const next = await bot.sendIdempotent(projectId, '再试一次', { clientRequestId: 'fix01-mgr-after-install' })
    expect(next.sendState).toBe('completed')
    if (next.sendState !== 'completed') return
    expect(next.messages[1].text).toBe('CLI 安装后回复')
    expect(cliCalls).toBe(2)
  })

  it('普通 interpret（默认实现）：beforeModelDispatch 在 cliRunner 紧前触发；原始 spawn ENOENT 回退未派发并允许同 ID 重试', async () => {
    const dir = makeTempDir('ucr-fix01-interpret-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '普通理解项目', category: '玩具' }).id
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    // 「普通 interpret」即经典路径：默认解锁后需显式关闭 Manager（§2.6）
    updateManagerSettings(store, projectId, { enabled: false })

    let cliCalls = 0
    let stateSeenInsideCli: string | null = null
    const cliRunner: typeof runStructuredCli = (async () => {
      cliCalls += 1
      const ledger = getChatSendRequest(store.db, {
        channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-interp-1'
      })
      stateSeenInsideCli = ledger?.state ?? null
      if (cliCalls === 1) {
        throw Object.assign(new Error('spawn codex ENOENT'), {
          code: 'ENOENT',
          errno: -2,
          syscall: 'spawn codex',
          path: 'codex'
        })
      }
      return validConversationCli('ENOENT 修复后的真实回复')
    }) as typeof runStructuredCli
    const bot = makeBot(store, dir, { cliRunnerOverride: cliRunner })

    await expect(
      bot.sendIdempotent(projectId, '测试 ENOENT 边界', { clientRequestId: 'fix01-interp-1' })
    ).rejects.toThrow('ENOENT')
    expect(stateSeenInsideCli).toBe('dispatched')
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-interp-1'
    })).toMatchObject({ state: 'failed', dispatchedAt: null })

    const retried = await bot.sendIdempotent(projectId, '测试 ENOENT 边界', {
      clientRequestId: 'fix01-interp-1'
    })
    expect(retried.sendState).toBe('completed')
    if (retried.sendState !== 'completed') return
    expect(retried.messages[1].text).toBe('ENOENT 修复后的真实回复')
    expect(cliCalls).toBe(2)
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-interp-1'
    })).toMatchObject({ state: 'completed', dispatchedAt: expect.any(String) })
  })

  it('普通 interpret（sessions 会话路径）：会话打开失败不标 dispatched；sessions.send 前账本已标 dispatched', async () => {
    const dir = makeTempDir('ucr-fix01-sessions-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '会话理解项目', category: '玩具' }).id
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    updateManagerSettings(store, projectId, { enabled: false }) // 经典路径对照（§2.6）

    let failOpen = true
    let sendCalls = 0
    const fakeSession = {
      id: `bot-sess-${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      nativeSessionId: null
    } as unknown as AgentSession
    const sessions = {
      open: async () => {
        if (failOpen) throw new Error('会话服务启动失败（未进入模型发送）')
        return fakeSession
      },
      send: async () => {
        sendCalls += 1
        return {
          stopReason: 'end_turn',
          text: JSON.stringify({ intent: 'chat', reply: '会话通道回复', goalText: null, control: null }),
          modelUsed: 'fake-session-model'
        }
      },
      close: () => {}
    }

    const bot = makeBot(store, dir, { sessions })
    await expect(
      bot.sendIdempotent(projectId, '会话打开会失败', { clientRequestId: 'fix01-sess-open-fail' })
    ).rejects.toThrow('会话服务启动失败')
    expect(sendCalls).toBe(0)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-sess-open-fail'
    })).toMatchObject({ state: 'failed', dispatchedAt: null })

    failOpen = false
    let stateSeenAtSend: string | null = null
    const wrappedSessions = {
      ...sessions,
      send: async (...args: Parameters<typeof sessions.send>) => {
        const ledger = getChatSendRequest(store.db, {
          channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix01-sess-send-1'
        })
        stateSeenAtSend = ledger?.state ?? null
        return sessions.send(...args)
      }
    }
    const bot2 = makeBot(store, dir, { sessions: wrappedSessions })
    const res = await bot2.sendIdempotent(projectId, '走会话模型调用', {
      clientRequestId: 'fix01-sess-send-1'
    })
    expect(res.sendState).toBe('completed')
    if (res.sendState !== 'completed') return
    expect(res.messages[1].text).toBe('会话通道回复')
    expect(stateSeenAtSend).toBe('dispatched')
  })
})

describe('UCR-FIX-03：BOT_SEND 与 AGENT_SESSION 真实后端对账（绝不重调模型）', () => {
  it('BOT_SEND：bot_messages 已有回复但账本 stuck uncertain 时，同 clientRequestId 只读对账收敛 completed 且零重调', async () => {
    const dir = makeTempDir('ucr-fix03-bot-reconcile-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: 'bot对账项目', category: '玩具' }).id
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    updateManagerSettings(store, projectId, { enabled: false }) // 经典路径对照（§2.6）

    let cliCalls = 0
    const cliRunner: typeof runStructuredCli = (async () => {
      cliCalls += 1
      return validConversationCli('已落库的真实管家回复')
    }) as typeof runStructuredCli

    const bot1 = makeBot(store, dir, { cliRunnerOverride: cliRunner })
    const first = await bot1.sendIdempotent(projectId, '请核对这条结果', { clientRequestId: 'fix03-bot-1' })
    if (first.sendState !== 'completed') throw new Error('预期首次 completed')
    expect(cliCalls).toBe(1)

    // 模拟主进程在 bot_messages 落库后、写账本 completed 前崩溃 / IPC 回执丢失
    store.db.prepare(`
      UPDATE chat_send_requests
         SET state = 'uncertain', result_json = NULL, completed_at = NULL, error = '模拟 IPC 回执丢失'
       WHERE channel = 'bot' AND client_request_id = 'fix03-bot-1'
    `).run()

    const bot2 = makeBot(store, join(dir, 'bot2'), { cliRunnerOverride: cliRunner })
    const reconciled = await bot2.sendIdempotent(projectId, '请核对这条结果', { clientRequestId: 'fix03-bot-1' })
    expect(reconciled.sendState).toBe('completed')
    if (reconciled.sendState !== 'completed') return
    expect(reconciled.messages.map((m) => m.id)).toEqual(first.messages.map((m) => m.id))
    expect(cliCalls).toBe(1)
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'fix03-bot-1'
    })).toMatchObject({ state: 'completed', resultJson: expect.any(String) })
    expect(store.listBotMessages(projectId).filter((m) => m.role === 'user')).toHaveLength(1)

    // 无回复证据：保持 uncertain，绝不自动重调；后台迟到回复落库后再次核对才收敛
    const failingCli: typeof runStructuredCli = (async () => {
      cliCalls += 1
      throw new Error('模型进程异常中断，回执丢失')
    }) as typeof runStructuredCli
    const bot3 = makeBot(store, join(dir, 'bot3'), { cliRunnerOverride: failingCli })
    const uncertain = await bot3.sendIdempotent(projectId, '第二条可能丢失回执', { clientRequestId: 'fix03-bot-2' })
    expect(isUncertainSendReceipt(uncertain)).toBe(true)
    const stillUncertain = await bot2.sendIdempotent(projectId, '第二条可能丢失回执', { clientRequestId: 'fix03-bot-2' })
    expect(isUncertainSendReceipt(stillUncertain)).toBe(true)
    expect(cliCalls).toBe(2)

    const secondUserMsg = store.listBotMessages(projectId).filter((m) => m.role === 'user')[1]
    store.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '后台迟到完成的回复' })
    const lateReconciled = await bot2.sendIdempotent(projectId, '第二条可能丢失回执', { clientRequestId: 'fix03-bot-2' })
    expect(lateReconciled.sendState).toBe('completed')
    if (lateReconciled.sendState !== 'completed') return
    expect(lateReconciled.messages[0].id).toBe(secondUserMsg.id)
    expect(lateReconciled.messages[lateReconciled.messages.length - 1].text).toBe('后台迟到完成的回复')
    expect(cliCalls).toBe(2)
  })

  interface FakeBehavior {
    prompt: (text: string, emit: (event: AgentDriverEvent) => void) => Promise<AgentPromptResult>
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
      return this.behavior.prompt(text, emit)
    }
    close(): void {}
    async waitForExit(): Promise<void> {}
  }

  function makeAgentService(store: AdeStore, dataDir: string, behavior: FakeBehavior) {
    const drivers: FakeSession[] = []
    const service = new AgentSessionService(store, {
      dataDir,
      mcpEnabled: false,
      createSession: (driverOptions) => {
        const driver = new FakeSession(driverOptions, behavior)
        drivers.push(driver)
        return driver
      }
    })
    cleanupFns.push(async () => {
      await service.closeAll()
    })
    return { service, drivers }
  }

  function markLedgerUncertain(store: AdeStore, sessionId: string, clientRequestId: string): void {
    store.db.prepare(`
      UPDATE chat_send_requests
         SET state = 'uncertain', result_json = NULL, completed_at = NULL, error = '模拟重启/回执丢失'
       WHERE channel = 'agent_session' AND scope = ? AND client_request_id = ?
    `).run(sessionId, clientRequestId)
  }

  it('AGENT_SESSION：真实 agent_session_events 有 text + turn-end(end_turn) 时，新进程服务对账为 completed 且零模型重调', async () => {
    const dir = makeTempDir('ucr-fix03-agent-endturn-')
    const dbPath = join(dir, 'agent.sqlite')
    const store1 = new AdeStore(dbPath)
    cleanupFns.push(() => store1.close())
    const projectId = store1.createProject({ name: '会话对账项目', category: '玩具' }).id
    const first = makeAgentService(store1, join(dir, 'svc1'), {
      prompt: async (_text, emit) => {
        emit({ type: 'text', text: '落库分段A' })
        emit({ type: 'text', text: '落库分段B' })
        emit({ type: 'turn-end', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', text: '落库分段A落库分段B' }
      }
    })
    const opened = await first.service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const initial = await first.service.send(opened.id, '跑一次真实回合', { clientRequestId: 'fix03-agent-1' })
    expect(initial.sendState).toBe('completed')
    expect(first.drivers[0].promptCalls).toHaveLength(1)

    markLedgerUncertain(store1, opened.id, 'fix03-agent-1')

    const store2 = new AdeStore(dbPath)
    cleanupFns.push(() => store2.close())
    const second = makeAgentService(store2, join(dir, 'svc2'), {
      prompt: async () => {
        throw new Error('对账绝不应触发第二次模型调用')
      }
    })
    const reconciled = await second.service.send(opened.id, '跑一次真实回合', { clientRequestId: 'fix03-agent-1' })
    expect(reconciled).toMatchObject({
      sendState: 'completed',
      stopReason: 'end_turn',
      text: '落库分段A落库分段B'
    })
    expect(second.drivers).toHaveLength(0)
    expect(store2.listAgentSessionEvents(opened.id).filter((e) => e.type === 'user')).toHaveLength(1)
    expect(getChatSendRequest(store2.db, {
      channel: 'agent_session', scope: opened.id, projectId, clientRequestId: 'fix03-agent-1'
    })).toMatchObject({ state: 'completed' })
  })

  it('AGENT_SESSION：turn-end(cancelled) 对账收敛为与同步取消一致的终态；turn-end(timeout) 与无 turn-end 保持 uncertain 且零重调', async () => {
    const dir = makeTempDir('ucr-fix03-agent-cancel-')
    const dbPath = join(dir, 'agent.sqlite')
    const store1 = new AdeStore(dbPath)
    cleanupFns.push(() => store1.close())
    const projectId = store1.createProject({ name: '取消对账项目', category: '玩具' }).id
    const first = makeAgentService(store1, join(dir, 'svc1'), {
      prompt: async (text, emit) => {
        if (text.includes('取消')) {
          emit({ type: 'text', text: '取消前片段' })
          emit({ type: 'turn-end', stopReason: 'cancelled' })
          return { stopReason: 'cancelled', text: '取消前片段' }
        }
        emit({ type: 'text', text: '超时片段' })
        emit({ type: 'turn-end', stopReason: 'timeout' })
        return { stopReason: 'timeout', text: '超时片段' }
      }
    })
    const opened = await first.service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const cancelled = await first.service.send(opened.id, '取消这条', { clientRequestId: 'fix03-cancel-1' })
    expect(cancelled).toMatchObject({ sendState: 'completed', stopReason: 'cancelled' })
    const timeoutRes = await first.service.send(opened.id, '超时这条', { clientRequestId: 'fix03-timeout-1' })
    expect(isUncertainSendReceipt(timeoutRes)).toBe(true)

    markLedgerUncertain(store1, opened.id, 'fix03-cancel-1')
    markLedgerUncertain(store1, opened.id, 'fix03-timeout-1')

    const store2 = new AdeStore(dbPath)
    cleanupFns.push(() => store2.close())
    const second = makeAgentService(store2, join(dir, 'svc2'), {
      prompt: async () => {
        throw new Error('对账不应重调模型')
      }
    })
    const reconciledCancel = await second.service.send(opened.id, '取消这条', { clientRequestId: 'fix03-cancel-1' })
    expect(reconciledCancel).toMatchObject({
      sendState: 'completed',
      stopReason: 'cancelled',
      text: '取消前片段'
    })
    const reconciledTimeout = await second.service.send(opened.id, '超时这条', { clientRequestId: 'fix03-timeout-1' })
    expect(isUncertainSendReceipt(reconciledTimeout)).toBe(true)
    expect(second.drivers).toHaveLength(0)
    expect(getChatSendRequest(store2.db, {
      channel: 'agent_session', scope: opened.id, projectId, clientRequestId: 'fix03-cancel-1'
    })?.state).toBe('completed')
    expect(getChatSendRequest(store2.db, {
      channel: 'agent_session', scope: opened.id, projectId, clientRequestId: 'fix03-timeout-1'
    })?.state).toBe('uncertain')
  })

  it('send-idempotency not_executed 分支：释放 dispatched 锁并抛出明确未执行错误，允许人工决定后的安全重试', async () => {
    const dir = makeTempDir('ucr-fix03-notexec-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '未执行项目', category: '玩具' }).id
    const base = {
      db: store.db,
      channel: 'bot' as const,
      scope: projectId,
      projectId,
      clientRequestId: 'notexec-1',
      payload: { text: 'a' }
    }
    const first = await executeChatSendIdempotent<string>({
      ...base,
      execute: async (ctx) => {
        ctx.markDispatched()
        throw new Error('中断')
      }
    })
    expect(first.status).toBe('uncertain')

    await expect(
      executeChatSendIdempotent<string>({
        ...base,
        reconcileDispatched: async () => ({ status: 'not_executed' }),
        execute: async () => 'should-not-run'
      })
    ).rejects.toMatchObject({ code: 'CHAT_SEND_NOT_EXECUTED' })
    expect(getChatSendRequest(store.db, {
      channel: 'bot', scope: projectId, projectId, clientRequestId: 'notexec-1'
    })).toMatchObject({ state: 'failed', dispatchedAt: null })
  })
})

describe('UCR-FIX-04：AgentSessionService.send 归属前置与载荷哈希', () => {
  function addAgentMember(store: AdeStore, projectId: string): string {
    const id = `tmm_fix04_${Math.random().toString(36).slice(2, 10)}`
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
      VALUES (?, ?, 'agent', '研发甲', 'research', 'cli_codex', 'active', ?, ?)
    `).run(id, projectId, now, now)
    return id
  }

  it('completed 缓存重放不能绕过 assertSendTargetMatches；新 ID 错配不写账本；归属字段纳入 payload hash', async () => {
    const dir = makeTempDir('ucr-fix04-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '归属项目', category: '玩具' }).id
    const otherProjectId = store.createProject({ name: '其他项目', category: '玩具' }).id
    const memberId = addAgentMember(store, projectId)

    const drivers: Array<AgentSessionHandle & { promptCalls: string[] }> = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      createSession: () => {
        const calls: string[] = []
        const driver = {
          calls,
          promptCalls: calls,
          capabilities: { streams: true, structuredOutput: true },
          get sessionId() { return 'native-fake' },
          get isClosed() { return false },
          start: async () => ({ sessionId: 'native-fake' }),
          prompt: async (text: string) => {
            calls.push(text)
            return { stopReason: 'end_turn', text: `回复:${text}` }
          },
          close: () => {},
          waitForExit: async () => {}
        } as unknown as AgentSessionHandle & { promptCalls: string[] }
        drivers.push(driver)
        return driver
      }
    })
    cleanupFns.push(async () => {
      await service.closeAll()
    })

    const opened = await service.openMemberContext({
      projectId, memberId, contextKey: 'direct', agentRole: 'research', runtimeId: 'cli_codex'
    })
    if (!opened.session) throw new Error(`openMemberContext blocked: ${JSON.stringify(opened.continuity)}`)
    const sessionId = opened.session.id
    const first = await service.send(sessionId, '私聊归属校验', {
      clientRequestId: 'fix04-completed',
      expectedProjectId: projectId,
      expectedMemberId: memberId,
      direct: true
    })
    expect(first.sendState).toBe('completed')

    for (const bad of [
      { expectedProjectId: otherProjectId, expectedMemberId: memberId, direct: true },
      { expectedProjectId: projectId, expectedMemberId: 'other-member', direct: true },
      { expectedProjectId: projectId, expectedMemberId: memberId, direct: false }
    ]) {
      await expect(
        service.send(sessionId, '私聊归属校验', { clientRequestId: 'fix04-completed', ...bad })
      ).rejects.toMatchObject({ code: 'AGENT_SESSION_TARGET_MISMATCH' })
    }

    await expect(
      service.send(sessionId, '新请求错配', {
        clientRequestId: 'fix04-new-mismatch',
        expectedMemberId: 'other-member',
        expectedProjectId: projectId,
        direct: true
      })
    ).rejects.toMatchObject({ code: 'AGENT_SESSION_TARGET_MISMATCH' })
    expect(
      getChatSendRequest(store.db, {
        channel: 'agent_session', scope: sessionId, projectId, clientRequestId: 'fix04-new-mismatch'
      })
    ).toBeNull()
    expect(drivers[0].promptCalls).toHaveLength(1)

    // 归属匹配但显式携带字段与首次省略不同（null vs 实际值）-> payload hash 不同触发 REQUEST_CONFLICT
    await service.send(sessionId, '哈希载荷测试', {
      clientRequestId: 'fix04-hash-1'
    })
    await expect(
      service.send(sessionId, '哈希载荷测试', {
        clientRequestId: 'fix04-hash-1',
        expectedProjectId: projectId
      })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
    await expect(
      service.send(sessionId, '哈希载荷测试', {
        clientRequestId: 'fix04-hash-1',
        expectedMemberId: memberId
      })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
    await expect(
      service.send(sessionId, '哈希载荷测试', {
        clientRequestId: 'fix04-hash-1',
        direct: true
      })
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
  })

  it('interpretWithRuntime 直接调用也支持 beforeModelDispatch/onModelNotStarted', async () => {
    const dir = makeTempDir('ucr-fix01-interpret-direct-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanupFns.push(() => store.close())
    const projectId = store.createProject({ name: '直接理解项目', category: '玩具' }).id
    const binding: RuntimeBinding = store.getRuntimeBinding('coordinator', projectId)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const updatedBinding = store.getRuntimeBinding('coordinator', projectId)
    void binding

    const events: string[] = []
    const res = await interpretWithRuntime(store, projectId, updatedBinding, '你好', {
      cliRunnerOverride: (async () => validConversationCli('直接回复')) as typeof runStructuredCli,
      beforeModelDispatch: () => events.push('before'),
      onModelNotStarted: () => events.push('not-started')
    })
    expect(res.reply).toBe('直接回复')
    expect(events).toEqual(['before'])
  })
})
