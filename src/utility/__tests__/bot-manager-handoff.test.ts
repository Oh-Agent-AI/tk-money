import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import { orchestratorContextKey } from '../../shared/orchestrator-audience'
import { collectRecentWindow } from '../bot/context'
import { appendBotMessage, appendBotText } from '../bot/messages'
import { detectManagerEngineHandoff } from '../bot/manager-handoff'
import { buildManagerPrompt, createManagerTurnRunner } from '../bot/manager-runtime'
import {
  resetBotTurnUsageCacheForTests,
  runBotTurn,
  type BotPromptSegment,
  type BotTurnInput,
  type BotTurnSegmentsInfo,
  type BotTurnSendOptions,
  type BotTurnSessionPort
} from '../bot/turn'
import { createAgentSession } from '../db/agent-sessions'
import { AdeStore } from '../db/store'
import { setAgentSessionMemberBinding, listSessionMemberBindings } from '../db/team-contexts'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'

// ==================== 管家引擎切换的边界记录（会话上下文注入规格 §6.7 → L1/L6/L4） ====================
//
// 期二后半起交接不再调用旧引擎：这里全部用假会话端口验证「只剩检测与审计」——
// 任何阶段都没有 phase = 'summarize' 的发送（L1），换引擎写 manager.engine_handoff 审计且
// 标明由宿主生成（L6），换引擎后的首回合带开场简报（L4 的换引擎入口）。
// open 按真实会话服务的复用规则模拟（同运行时复用，否则往 agent_sessions 写一行并补同上下文
// 绑定，检测靠库内记录找旧会话）。合并事件序（send:<id>:<phase>、open:<runtime>）供顺序断言。

const cleanups: Array<() => void> = []
const tempDirs: string[] = []

beforeEach(() => {
  // 第一回合判定与占用缓存按 sessionId 记在模块里，用例之间必须清掉
  resetBotTurnUsageCacheForTests()
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  cleanups.push(() => store.close())
  return store
}

function newProject(store: AdeStore, name: string): string {
  return store.createProject({ name, category: '童鞋' }).id
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 种一条旧任管家的会话记录（bot / interactive / coordinator、未绑定成员、同上下文绑定） */
function seedOldSession(
  store: AdeStore,
  projectId: string,
  runtimeId: string,
  options?: {
    status?: 'active' | 'closed' | 'failed'
    nativeSessionId?: string | null
    contextKey?: string
    /** 需要比假端口新建的行更旧 / 更新时手工指定 */
    lastActiveAt?: string
  }
): string {
  const record = createAgentSession(store, {
    projectId,
    agentRole: 'coordinator',
    runtimeId: runtimeId as 'cli_dsh',
    surface: 'bot',
    status: options?.status ?? 'active',
    nativeSessionId:
      options?.nativeSessionId === undefined ? 'native-old' : options.nativeSessionId
  })
  setAgentSessionMemberBinding(
    store,
    record.id,
    null,
    options?.contextKey ?? orchestratorContextKey('team')
  )
  store.updateAgentSession(record.id, {
    lastActiveAt: options?.lastActiveAt ?? '2026-12-20T10:00:00.000Z'
  })
  return record.id
}

function summaryRows(store: AdeStore, projectId: string) {
  return store.listBotMessages(projectId).filter((message) => message.kind === 'summary')
}

function handoffAudits(store: AdeStore, projectId: string) {
  return store
    .listAuditLogs(projectId, 100)
    .filter((log) => log.action === 'manager.engine_handoff')
}

function summarizeSends(sends: Array<{ sessionId: string; options?: BotTurnSendOptions }>) {
  return sends.filter((send) => send.options?.phase === 'summarize')
}

interface PortConfig {
  /** 非 summarize 发送（对话理解 / Manager 信封回合）返回的文本 */
  reply?: string
  /** 置真时 open 抛错（A4 的「新引擎起不来」） */
  openError?: Error
}

/**
 * 假会话端口：open 与真实会话服务一致——同上下文同运行时的 active 会话直接复用，
 * 换运行时先结束同上下文的旧会话再往 agent_sessions 写一行并补（成员空、上下文键）绑定；
 * 检测按库内记录找旧会话。close 把 active 记录标成 closed。
 */
function makePort(store: AdeStore, projectId: string, config: PortConfig = {}) {
  const events: string[] = []
  const sends: Array<{ sessionId: string; text: string; options: BotTurnSendOptions | undefined }> = []
  const openedInputs: OpenAgentSessionInput[] = []
  const createdRowIds: string[] = []
  let currentRowId: string | null = null
  let currentRuntime: string | null = null

  const port: BotTurnSessionPort = {
    open: async (input) => {
      const runtimeId = input.runtimeId ?? 'cli_dsh'
      events.push(`open:${runtimeId}`)
      if (config.openError) throw config.openError
      openedInputs.push(input)
      const contextKey = input.contextKey ?? null
      const bindings = listSessionMemberBindings(store, projectId)
      // 与真实会话服务一致：同上下文、同运行时的 active 会话直接复用（含种子行）
      const reusable = store
        .listAgentSessions(projectId)
        .find(
          (session) =>
            session.agentRole === input.agentRole &&
            session.runtimeId === runtimeId &&
            session.surface === 'bot' &&
            session.purpose === 'interactive' &&
            session.status === 'active' &&
            bindings.get(session.id)?.memberId == null &&
            (bindings.get(session.id)?.contextKey ?? null) === contextKey
        )
      if (reusable) {
        currentRowId = reusable.id
        currentRuntime = runtimeId
        return reusable
      }
      // 换运行时打开新会话之前，同上下文的旧总控会话先结束（真实服务 open 的既有行为）
      for (const session of store.listAgentSessions(projectId)) {
        const binding = bindings.get(session.id)
        if (
          session.agentRole === input.agentRole &&
          session.surface === 'bot' &&
          session.purpose === 'interactive' &&
          session.status === 'active' &&
          session.runtimeId !== runtimeId &&
          binding?.memberId == null &&
          (binding?.contextKey ?? null) === contextKey
        ) {
          store.updateAgentSession(session.id, { status: 'closed' })
        }
      }
      const record = createAgentSession(store, {
        projectId,
        agentRole: input.agentRole,
        runtimeId,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null,
        surface: 'bot',
        nativeSessionId: `native-new-${createdRowIds.length + 1}`
      })
      setAgentSessionMemberBinding(store, record.id, null, contextKey)
      createdRowIds.push(record.id)
      currentRowId = record.id
      currentRuntime = runtimeId
      return record
    },
    send: async (sessionId, text, options) => {
      events.push(`send:${sessionId}:${options?.phase ?? 'interpret'}`)
      sends.push({ sessionId, text, options })
      const result: { stopReason: 'end_turn'; text: string; usage: null } = {
        stopReason: 'end_turn',
        text: config.reply ?? '',
        usage: null
      }
      return result
    },
    close: async (sessionId) => {
      const record = store.getAgentSession(sessionId)
      if (record?.status === 'active') store.updateAgentSession(sessionId, { status: 'closed' })
      if (currentRowId === sessionId) {
        currentRowId = null
        currentRuntime = null
      }
    }
  }

  return { port, events, sends, openedInputs, createdRowIds }
}

// ==================== 回合输入（信封回合，schema 对齐 bot-turn.test.ts 的写法） ====================

const TURN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply'],
  properties: { reply: { type: ['string', 'null'] } }
}

const TurnSchema = z.object({ reply: z.string().nullable() })

type TurnParsed = z.infer<typeof TurnSchema>

function bindingFor(runtimeId: RuntimeBinding['runtimeId']): RuntimeBinding {
  return {
    agentRole: 'coordinator',
    runtimeId,
    modelOverride: null,
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    scope: 'project',
    updatedAt: new Date().toISOString()
  }
}

/** segments 装配的最小替身：把回合层给的开场简报原样接进发送，供换引擎入口的断言用。
 * 第一个段带说明块键：与生产装配一样，首回合的说明块在 end_turn 后记进台账，
 * 第二回合才有台账记录、简报自然消失（§6.7 按台账判定）。 */
function segmentsInput(
  store: AdeStore,
  port: BotTurnSessionPort,
  projectId: string,
  overrides?: Partial<BotTurnInput<TurnParsed>>
): BotTurnInput<TurnParsed> {
  return {
    store,
    sessions: port,
    projectId,
    binding: bindingFor('cli_zcode'),
    jsonSchema: TURN_JSON_SCHEMA,
    zodSchema: TurnSchema,
    timeoutMs: 45_000,
    phase: 'interpret',
    segments: (info: BotTurnSegmentsInfo): BotPromptSegment[] => [
      { key: 'skills', text: '【回合提示词】' },
      ...(info.openingBrief ? [{ text: info.openingBrief.text }] : [])
    ],
    ...overrides
  }
}

// ==================== A. 检测与幂等 ====================

describe('交接检测与幂等（L6 的幂等半边）', () => {
  it('A1 首回合（本上下文没有 bot 会话）不交接：无审计、无 summarize 发送', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A1')
    const fx = makePort(store, projectId, { reply: '{"reply":"第一条回复"}' })

    const result = await runBotTurn(segmentsInput(store, fx.port, projectId))
    expect(result.data).toEqual({ reply: '第一条回复' })

    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
    expect(summarizeSends(fx.sends)).toHaveLength(0)
    // 检测用的是本回合上下文键
    expect(fx.openedInputs[0]?.contextKey).toBe('orchestrator:main_chat')
  })

  it('A2 同运行时不交接；同运行时的 closed 记录续接也不交接', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A2')
    seedOldSession(store, projectId, 'cli_zcode', { lastActiveAt: '2026-12-19T10:00:00.000Z' })
    seedOldSession(store, projectId, 'cli_zcode', {
      status: 'closed',
      lastActiveAt: '2026-12-21T10:00:00.000Z'
    })
    const fx = makePort(store, projectId, { reply: '{"reply":"续接回复"}' })

    await runBotTurn(segmentsInput(store, fx.port, projectId, { binding: bindingFor('cli_zcode') }))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
    expect(fx.events.every((event) => !event.endsWith(':summarize'))).toBe(true)
  })

  it('A3 旧会话没有 nativeSessionId 不交接', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A3')
    seedOldSession(store, projectId, 'cli_dsh', { nativeSessionId: null })
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(segmentsInput(store, fx.port, projectId))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
  })

  it('A4 幂等：交接审计落库后新会话 open 抛错，CEO 再发一条不再记新审计', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A4')
    const oldRowId = seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, {
      reply: '{"reply":"回复"}',
      openError: new Error('新引擎起不来（ZCode 启动失败）')
    })

    // 第一条：边界审计已落库，随后 open 抛错，回合失败
    await expect(runBotTurn(segmentsInput(store, fx.port, projectId))).rejects.toThrow('新引擎起不来')
    expect(handoffAudits(store, projectId)).toHaveLength(1)
    expect(summarizeSends(fx.sends)).toHaveLength(0)

    // 第二条：命中幂等键（旧会话 id → 目标运行时），不再记新审计
    await expect(runBotTurn(segmentsInput(store, fx.port, projectId))).rejects.toThrow('新引擎起不来')
    expect(handoffAudits(store, projectId)).toHaveLength(1)
    // 幂等键记录在审计 metadata 里，且标明由宿主生成（L6）
    const meta = JSON.parse(handoffAudits(store, projectId)[0]!.metadataJson) as {
      fromSessionId?: string
      toRuntimeId?: string
      trigger?: string
      source?: string
      botMessageId?: string | null
    }
    expect(meta.fromSessionId).toBe(oldRowId)
    expect(meta.toRuntimeId).toBe('cli_zcode')
    expect(meta.trigger).toBe('engine_switch')
    expect(meta.source).toBe('host')
    expect(meta.botMessageId).toBeNull()
  })

  it('A4b A → B → A 各交接一次，共两条审计', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A4b')
    const rowA = seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    // A → B：打开 B 之前记一次交接
    await runBotTurn(segmentsInput(store, fx.port, projectId, { binding: bindingFor('cli_zcode') }))
    expect(fx.createdRowIds).toHaveLength(1)
    const rowB = fx.createdRowIds[0]!

    // B → A：最近一条会话是 B，再记一次
    await runBotTurn(segmentsInput(store, fx.port, projectId, { binding: bindingFor('cli_dsh') }))

    const audits = handoffAudits(store, projectId)
    expect(audits).toHaveLength(2)
    // listAuditLogs 从新到旧：后一次交接（B → A）在前
    const fromIds = audits.map(
      (audit) => (JSON.parse(audit.metadataJson) as { fromSessionId?: string }).fromSessionId
    )
    expect(fromIds).toEqual([rowB, rowA])
  })

  it('A4c records the second handoff when closed and new sessions share the same millisecond', async () => {
    // Freeze Date only, not timers; both the closing update and new INSERT see
    // the exact same timestamp, as may happen on a fast local switch.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'))
    try {
      const store = newStore()
      const projectId = newProject(store, 'handoff equal timestamp')
      const rowA = seedOldSession(store, projectId, 'cli_dsh')
      const fx = makePort(store, projectId, { reply: '{"reply":"ok"}' })
      await runBotTurn(segmentsInput(store, fx.port, projectId, { binding: bindingFor('cli_zcode') }))
      const rowB = fx.createdRowIds[0]!
      expect(rowB).toBeDefined()
      const a = store.getAgentSession(rowA)!
      const b = store.getAgentSession(rowB)!
      expect(a.status).toBe('closed')
      expect(b.status).toBe('active')
      expect(a.createdAt).toBe(b.createdAt)
      expect(a.lastActiveAt).toBe(b.lastActiveAt)
      expect(detectManagerEngineHandoff(store, projectId, 'cli_dsh', orchestratorContextKey('team'))?.session.id).toBe(rowB)
      await runBotTurn(segmentsInput(store, fx.port, projectId, { binding: bindingFor('cli_dsh') }))
      expect(handoffAudits(store, projectId).map((audit) => JSON.parse(audit.metadataJson).fromSessionId)).toEqual([rowB, rowA])
    } finally {
      vi.useRealTimers()
    }
  })

  it('A5 不同上下文：私密线程的旧会话不触发 team 回合的交接', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A5')
    seedOldSession(store, projectId, 'cli_dsh', { contextKey: orchestratorContextKey('private') })
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(segmentsInput(store, fx.port, projectId))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
    // 直接验证检测口径：换到 private 上下文键才找得到那条旧会话
    expect(
      detectManagerEngineHandoff(store, projectId, 'cli_zcode', orchestratorContextKey('team'))
    ).toBeNull()
    expect(
      detectManagerEngineHandoff(store, projectId, 'cli_zcode', orchestratorContextKey('private'))
    ).not.toBeNull()
  })
})

// ==================== B. 退役后的交接边界（L1 / L6） ====================

describe('换引擎不再调用旧引擎，只写审计边界（L1 / L6）', () => {
  it('B1 换引擎：无 summarize 发送、无摘要行；审计一条，source = host、botMessageId = null、reason 写明宿主生成', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接B1')
    const oldRowId = seedOldSession(store, projectId, 'cli_dsh')
    appendBotText(store, projectId, 'CEO：先做三条挂车短片，素材从我给的链接里挑')
    const fx = makePort(store, projectId, { reply: '{"reply":"新的管家已就位"}' })

    const result = await runBotTurn(segmentsInput(store, fx.port, projectId))
    expect(result.data).toEqual({ reply: '新的管家已就位' })

    // 事件序：没有发往旧会话的请求，打开新运行时后直接是本回合的发送（L1 的换引擎半边）
    expect(fx.events).toEqual(['open:cli_zcode', `send:${fx.createdRowIds[0]}:interpret`])
    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(fx.sends.every((send) => send.sessionId !== oldRowId)).toBe(true)
    // 不再落 kind = 'summary' 的摘要行（库里已有的行保留，这里一条都没有）
    expect(summaryRows(store, projectId)).toHaveLength(0)

    // 审计一条，metadata 齐备：source = host、modelUsed 与 botMessageId 为 null（L6）
    const audits = handoffAudits(store, projectId)
    expect(audits).toHaveLength(1)
    expect(audits[0]!.actor).toBe('host')
    expect(audits[0]!.reason).toContain('开场简报由宿主从项目记录现取')
    expect(audits[0]!.reason).toContain('不再调用旧引擎写摘要')
    const meta = JSON.parse(audits[0]!.metadataJson) as Record<string, unknown>
    expect(meta).toMatchObject({
      trigger: 'engine_switch',
      fromSessionId: oldRowId,
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      contextKey: 'orchestrator:main_chat',
      source: 'host',
      modelUsed: null,
      botMessageId: null
    })
    // 假端口 open 写了新引擎的会话行（检测下一回合按它判同运行时）
    expect(store.getAgentSession(fx.createdRowIds[0]!)?.runtimeId).toBe('cli_zcode')
  })
})

// ==================== D. 换引擎入口的首回合与消费 ====================

describe('换引擎后的首回合与旧摘要行的消费（L4 的换引擎半边）', () => {
  it('D1 换引擎后的首回合带开场简报，第二回合不带；库里的旧摘要行不注入', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接D1')
    seedOldSession(store, projectId, 'cli_dsh')
    // 库里有一条旧引擎写的摘要行：保留可检索，但不再注入提示词（§6.7）
    appendBotMessage(store, {
      projectId,
      kind: 'summary',
      text: '【管家引擎交接】cli_mcode → cli_dsh\n旧摘要内容 LEGACY-HANDOFF-MARKER',
      generatedBy: 'DSH · 旧模型',
      audience: 'team'
    })
    const fx = makePort(store, projectId, { reply: '{"reply":"换引擎后的回复"}' })

    const first = await runBotTurn(segmentsInput(store, fx.port, projectId))
    expect(first.data).toEqual({ reply: '换引擎后的回复' })
    const firstPrompt = fx.sends[0]!.text
    expect(firstPrompt).toContain('【开场简报】')
    expect(firstPrompt).not.toContain('LEGACY-HANDOFF-MARKER')
    expect(handoffAudits(store, projectId)).toHaveLength(1)

    // 同一条原生会话的第二回合：简报不再带，也不再重复交接
    const sendsBefore = fx.sends.length
    await runBotTurn(segmentsInput(store, fx.port, projectId))
    const secondSend = fx.sends[sendsBefore]!
    expect(secondSend.sessionId).toBe(fx.sends[sendsBefore - 1]!.sessionId)
    expect(secondSend.text).not.toContain('【开场简报】')
    expect(handoffAudits(store, projectId)).toHaveLength(1)
  })

  it('D3 交接摘要行（库里的旧数据）不进 collectRecentWindow（与其它摘要行一致）', () => {
    const store = newStore()
    const projectId = newProject(store, '交接D3')
    appendBotText(store, projectId, '对话一')
    appendBotText(store, projectId, '对话二')
    appendBotMessage(store, {
      projectId,
      kind: 'summary',
      text: '【管家引擎交接】cli_dsh → cli_zcode\n由上一任管家（DSH · 默认模型）整理',
      generatedBy: 'DSH · 默认模型',
      audience: 'team'
    })
    const window = collectRecentWindow(store, projectId, 'team')
    expect(window.map((entry) => entry.text)).toEqual(['对话一', '对话二'])
  })

  it('D4 一次性调用路径（cliRunnerOverride）不交接，无审计', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接D4')
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    seedOldSession(store, projectId, 'cli_dsh')
    appendBotText(store, projectId, '已有的项目对话')
    const captured: string[] = []
    const runner = createManagerTurnRunner({
      store,
      dataDir: makeTempDir('handoff-d4-'),
      cliRunnerOverride: (async (request: { prompt: string }) => {
        captured.push(request.prompt)
        return { data: { reply: '一次性路径回复' }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })

    // 先按当前装配规则建出期望提示词（第 1 次调用没有历史，renderHistory 为空被过滤；
    // 夹具里没有能命中「分析一下」的记录，宿主代查不附段，公式与基线逐字相同）
    const bundle = buildManagerPrompt({ store, projectId, text: '分析一下' })
    const expectedPrompt = [
      bundle.prompt,
      '【本回合第 1 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。'
    ].join('\n\n')

    const { result } = await runner.run({ projectId, text: '分析一下', binding: bindingFor('cli_codex') })
    expect(result.reply).toBe('一次性路径回复')
    expect(captured).toHaveLength(1)
    expect(captured[0]).toBe(expectedPrompt)
    expect(captured[0]).not.toContain('【开场简报】')
    // 一次性路径不开会话，也没有引擎交接
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
  })
})

// ==================== E. 引擎切换不挡回合 ====================
//
// 经 createManagerTurnRunner 的真实会话路径（首回合带简报、无 summarize 发送）在
// bot-manager-runtime.test.ts 的 L4 用例里验证，那里才有完整的九段装配。
