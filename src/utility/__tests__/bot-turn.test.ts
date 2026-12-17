import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type {
  AgentSession,
  AgentSessionSendResult,
  AgentTurnUsage,
  OpenAgentSessionInput,
  RuntimeBinding,
  SkillMeta
} from '../../shared/contracts'
import { interpretWithRuntime } from '../bot/conversation'
import {
  runBotTurn,
  resetBotTurnUsageCacheForTests,
  type BotTurnInput,
  type BotTurnSendOptions,
  type BotTurnSessionPort
} from '../bot/turn'
import { previewPlanWithRuntime } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { extractJsonValue, type runStructuredCli } from '../runtime/cli-runner'

// ==================== Bot 回合（runBotTurn）与两个调用点的分流 ====================
//
// 全部用假的会话端口（BotTurnSessionPort）和假的一次性调用（cliRunnerOverride），
// 不做真实模型调用、不写真实数据目录。

const MOCK_SKILLS: SkillMeta[] = [
  {
    id: 'platform-tiktok',
    name: 'platform-tiktok',
    description: 'Mock skill',
    scope: 'custom',
    filePath: '/skills/platform-tiktok/SKILL.md',
    platforms: ['tiktok'],
    stages: ['selling'],
    content: '# platform-tiktok'
  }
]

const TURN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'reply'],
  properties: {
    intent: { type: 'string', enum: ['chat', 'goal'] },
    reply: { type: ['string', 'null'] }
  }
}

const TurnSchema = z.object({
  intent: z.enum(['chat', 'goal']),
  reply: z.string().nullable()
})

type TurnParsed = z.infer<typeof TurnSchema>

const CHAT_TEXT = JSON.stringify({ intent: 'chat', reply: '你好呀' })

// interpretWithRuntime 的输出约定比上面的回合 schema 多两个字段（goalText / control）
const INTERPRET_CHAT_TEXT = JSON.stringify({
  intent: 'chat',
  reply: '你好呀',
  goalText: null,
  control: null
})

const PLAN_TEXT = JSON.stringify({
  summary: 'fake 计划',
  items: [
    {
      key: 'research_1',
      title: '竞品拆解',
      deliverable: '拆解报告',
      description: '拆一条竞品',
      taskType: 'research',
      agentRole: 'research',
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      execution: { mode: 'agent', executorId: 'video_research', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'blueprint', kind: 'structured_data', required: true, acceptanceCriteria: [] }] }
    }
  ]
})

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-bot-turn-'))
  // 用量缓存按 sessionId 记在模块里，每个用例前清掉避免互相污染
  resetBotTurnUsageCacheForTests()
})

afterEach(() => {
  // 测试只写 tmpdir 下的临时目录，不触碰真实用户数据目录
  rmSync(tempDir, { recursive: true, force: true })
})

function newStore(): AdeStore {
  return new AdeStore(':memory:')
}

function setupProject(store: AdeStore, options?: { withAccount?: boolean }): string {
  const project = store.createProject({
    name: '回合测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  if (options?.withAccount !== false) {
    store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Turn-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
  }
  return project.id
}

function bindingFor(overrides?: Partial<RuntimeBinding>): RuntimeBinding {
  return {
    agentRole: 'coordinator',
    runtimeId: 'cli_codex',
    modelOverride: 'gpt-5.5',
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    scope: 'project',
    updatedAt: new Date().toISOString(),
    ...overrides
  }
}

/**
 * 假会话端口：open 按会话服务的复用规则模拟——active 会话直接复用同一个 id，
 * 只有 close 过之后重新 open 才发新 id。send/close 的调用记录全部留在局部数组里供断言。
 */
function makeFakePort(config?: {
  /** 每回合 send 依次返回的文本；不传按空串处理 */
  text?: string
  /** 按 send 次序给出返回文本；没给的回合回落到 text */
  textByCall?: Array<string>
  /** 每回合 send 依次返回的用量；没给的回合不带用量 */
  usageByCall?: Array<AgentTurnUsage | null>
  /** open 第 n 次返回的原生会话 id；没给的按 null（模拟拿不到原生 id 的驱动） */
  nativeSessionIds?: Array<string | null>
  /** 这些阶段的 send 原样抛出（例如 summarize 阶段超时），验证失败语义 */
  errorPhases?: Array<NonNullable<BotTurnSendOptions['phase']>>
  /** send 返回的模型名；不传则结果里不带 modelUsed（回落到绑定） */
  modelUsed?: string | null
  /** 注入后 send 原样抛出，验证失败语义不变 */
  sendError?: Error
  /** 注入后 open 原样抛出，验证失败语义不变 */
  openError?: Error
}) {
  const opens: OpenAgentSessionInput[] = []
  const sends: Array<{
    sessionId: string
    text: string
    options: BotTurnSendOptions | undefined
  }> = []
  const closes: string[] = []
  const closedIds = new Set<string>()
  let currentId: string | null = null
  let nextId = 0

  const port: BotTurnSessionPort = {
    open: async (input) => {
      if (config?.openError) throw config.openError
      opens.push(input)
      if (!currentId || closedIds.has(currentId)) {
        nextId += 1
        currentId = `sess_${nextId}`
      }
      const session: AgentSession = {
        id: currentId,
        projectId: input.projectId,
        agentRole: input.agentRole,
        runtimeId: input.runtimeId ?? 'cli_dsh',
        nativeSessionId: config?.nativeSessionIds?.[opens.length - 1] ?? null,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null,
        status: 'active',
        title: null,
        titleSource: null,
        workDir: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
        surface: input.surface ?? 'panel',
        purpose: 'interactive'
      }
      return session
    },
    send: async (sessionId, text, options) => {
      sends.push({ sessionId, text, options })
      if (config?.sendError) throw config.sendError
      if (options?.phase && config?.errorPhases?.includes(options.phase)) {
        throw new Error('CLI runtime "fake" timed out after 30000ms')
      }
      const result: AgentSessionSendResult = {
        stopReason: 'end_turn',
        text: config?.textByCall?.[sends.length - 1] ?? config?.text ?? '',
        usage: config?.usageByCall?.[sends.length - 1] ?? null
      }
      if (config?.modelUsed !== undefined) {
        result.modelUsed = config.modelUsed
      }
      return result
    },
    close: async (sessionId) => {
      closes.push(sessionId)
      closedIds.add(sessionId)
    }
  }

  return { port, opens, sends, closes }
}

function makeTurnInput(
  store: AdeStore,
  sessions: BotTurnSessionPort,
  overrides?: Partial<BotTurnInput<TurnParsed>>
): BotTurnInput<TurnParsed> {
  return {
    store,
    sessions,
    projectId: 'proj_turn',
    binding: bindingFor(),
    prompt: '【回合提示词】',
    jsonSchema: TURN_JSON_SCHEMA,
    zodSchema: TurnSchema,
    timeoutMs: 45_000,
    phase: 'interpret',
    ...overrides
  }
}

function makeFakeCli(data: unknown, modelUsed: string | null) {
  let calls = 0
  const fake: typeof runStructuredCli = async (req) => {
    calls += 1
    return {
      data: req.zodSchema.parse(data),
      rawOutput: '',
      modelUsed,
      durationMs: 1
    }
  }
  return { fake, callCount: () => calls }
}

/** buildPrompt 记下每次拿到的「是否第一回合」，提示词里带上可断言的标记 */
function recordingInput(
  store: AdeStore,
  port: BotTurnSessionPort,
  overrides?: Partial<BotTurnInput<TurnParsed>>
): { input: BotTurnInput<TurnParsed>; flags: boolean[] } {
  const flags: boolean[] = []
  const input = makeTurnInput(store, port, {
    buildPrompt: (isFirstTurn) => {
      flags.push(isFirstTurn)
      return isFirstTurn ? '【第一回合提示词】【最近对话】' : '【后续回合提示词】'
    },
    ...overrides
  })
  return { input, flags }
}

describe('runBotTurn（假会话端口）', () => {
  it('returns the same shape as runStructuredCli with parsed data, raw output, model and duration', async () => {
    const store = newStore()
    try {
      const { port } = makeFakePort({ text: CHAT_TEXT, modelUsed: 'gpt-5.5' })
      const result = await runBotTurn(
        makeTurnInput(store, port, { timeoutMs: 45_000, phase: 'interpret' })
      )
      expect(result.data).toEqual({ intent: 'chat', reply: '你好呀' })
      expect(result.rawOutput).toBe(CHAT_TEXT)
      expect(result.modelUsed).toBe('gpt-5.5')
      expect(typeof result.durationMs).toBe('number')
      expect(result.durationMs).toBeGreaterThanOrEqual(0)
    } finally {
      store.close()
    }
  })

  it('falls back to the binding model (or null) when the send result has no model', async () => {
    const store = newStore()
    try {
      // send 不带 modelUsed：回落到绑定里的 override
      const { port } = makeFakePort({ text: CHAT_TEXT })
      const result = await runBotTurn(makeTurnInput(store, port))
      expect(result.modelUsed).toBe('gpt-5.5')

      // 绑定也没有 override：为 null
      const bare = makeFakePort({ text: CHAT_TEXT })
      const bareResult = await runBotTurn(
        makeTurnInput(store, bare.port, { binding: bindingFor({ modelOverride: null }) })
      )
      expect(bareResult.modelUsed).toBeNull()
    } finally {
      store.close()
    }
  })

  it('throws the exact same message as the one-shot path when the output is not JSON', async () => {
    const store = newStore()
    try {
      const notJson = makeFakePort({ text: '这不是 JSON 输出' })
      // 期望文案直接取自一次性路径共用的 extractJsonValue，两边必然一致
      let expected = ''
      try {
        extractJsonValue('这不是 JSON 输出')
      } catch (err) {
        expected = err instanceof Error ? err.message : String(err)
      }
      await expect(runBotTurn(makeTurnInput(store, notJson.port))).rejects.toThrow(expected)

      const empty = makeFakePort({ text: '   ' })
      await expect(runBotTurn(makeTurnInput(store, empty.port))).rejects.toThrow(
        'CLI returned empty output; expected JSON payload'
      )
    } finally {
      store.close()
    }
  })

  it('propagates schema failures as the raw zod error, and port failures untouched', async () => {
    const store = newStore()
    try {
      // schema 不过：和 runStructuredCli 一样把 zod 的错误原样抛出（调用方换成人话）
      const badSchema = makeFakePort({
        text: JSON.stringify({ intent: 'bogus', reply: null })
      })
      await expect(runBotTurn(makeTurnInput(store, badSchema.port))).rejects.toBeInstanceOf(
        z.ZodError
      )

      // send / open 报错原样向上抛：不吞错、不重试、不退回一次性调用
      const sendFail = makeFakePort({ sendError: new Error('会话驱动超时') })
      await expect(runBotTurn(makeTurnInput(store, sendFail.port))).rejects.toThrow('会话驱动超时')

      const openFail = makeFakePort({ openError: new Error('打不开会话') })
      await expect(runBotTurn(makeTurnInput(store, openFail.port))).rejects.toThrow('打不开会话')
    } finally {
      store.close()
    }
  })

  it('passes outputSchema, phase and timeoutMs through to send as-is', async () => {
    const store = newStore()
    try {
      const jsonSchema = { type: 'object', properties: { intent: { type: 'string' } } }
      const { port, sends } = makeFakePort({ text: CHAT_TEXT })
      await runBotTurn(
        makeTurnInput(store, port, { jsonSchema, timeoutMs: 45_000, phase: 'interpret' })
      )
      expect(sends).toHaveLength(1)
      // 原样传给 send：同一个对象、同一个阶段、同一个超时
      expect(sends[0].options?.outputSchema).toBe(jsonSchema)
      expect(sends[0].options?.phase).toBe('interpret')
      expect(sends[0].options?.timeoutMs).toBe(45_000)

      const plan = makeFakePort({ text: CHAT_TEXT })
      await runBotTurn(makeTurnInput(store, plan.port, { phase: 'plan', timeoutMs: 180_000 }))
      expect(plan.sends[0].options?.phase).toBe('plan')
      expect(plan.sends[0].options?.timeoutMs).toBe(180_000)
    } finally {
      store.close()
    }
  })

  it('opens bot-surface coordinator sessions with the binding runtime and model', async () => {
    const store = newStore()
    try {
      const { port, opens } = makeFakePort({ text: CHAT_TEXT })
      await runBotTurn(makeTurnInput(store, port))
      expect(opens).toHaveLength(1)
      expect(opens[0]).toEqual({
        projectId: 'proj_turn',
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5.5',
        effort: null,
        surface: 'bot'
      })

      // 绑定里的 effort 一并带给 open
      const withEffort = makeFakePort({ text: CHAT_TEXT })
      await runBotTurn(
        makeTurnInput(store, withEffort.port, {
          binding: bindingFor({ effort: 'high', runtimeId: 'cli_dsh' })
        })
      )
      expect(withEffort.opens[0].runtimeId).toBe('cli_dsh')
      expect(withEffort.opens[0].effort).toBe('high')
      expect(withEffort.opens[0].surface).toBe('bot')
    } finally {
      store.close()
    }
  })

  it('closes and reopens before sending when the last turn used over half of the context window', async () => {
    const store = newStore()
    try {
      // 只验证换会话机制：摘要关掉，send 次序里不出现 summarize 请求
      store.updateAppSettings({ botSummarize: false })
      // 第一回合记录用量（60000 / 100000 > 一半），第二回合先 close 再 open 新会话
      const { port, opens, sends, closes } = makeFakePort({
        text: CHAT_TEXT,
        usageByCall: [{ contextWindow: 100_000, inputTokens: 60_000 }]
      })
      const input = makeTurnInput(store, port)
      await runBotTurn(input)
      expect(closes).toHaveLength(0)

      await runBotTurn(input)
      // 第一回合 open 一次；第二回合 open 复用旧会话、判断要换后 close 再重新 open 一次
      expect(opens).toHaveLength(3)
      expect(closes).toHaveLength(1)
      expect(closes[0]).toBe(sends[0].sessionId)
      expect(sends[1].sessionId).not.toBe(sends[0].sessionId)
    } finally {
      store.close()
    }
  })

  it('keeps the session when usage is at or under half of the window or missing fields', async () => {
    const store = newStore()
    try {
      // 用量没过一半：不换会话
      const underHalf = makeFakePort({
        text: CHAT_TEXT,
        usageByCall: [{ contextWindow: 100_000, inputTokens: 40_000 }]
      })
      const underInput = makeTurnInput(store, underHalf.port)
      await runBotTurn(underInput)
      await runBotTurn(underInput)
      expect(underHalf.closes).toHaveLength(0)
      expect(underHalf.opens).toHaveLength(2)
      expect(underHalf.sends[1].sessionId).toBe(underHalf.sends[0].sessionId)

      // 正好一半：不算超过，不换
      const atHalf = makeFakePort({
        text: CHAT_TEXT,
        usageByCall: [{ contextWindow: 100_000, inputTokens: 50_000 }]
      })
      const atInput = makeTurnInput(store, atHalf.port)
      await runBotTurn(atInput)
      await runBotTurn(atInput)
      expect(atHalf.closes).toHaveLength(0)

      // 用量缺 inputTokens 或缺 contextWindow：没法判断，不换
      const partial = makeFakePort({
        text: CHAT_TEXT,
        usageByCall: [{ contextWindow: 100_000 }, { inputTokens: 99_000 }]
      })
      const partialInput = makeTurnInput(store, partial.port)
      await runBotTurn(partialInput)
      await runBotTurn(partialInput)
      expect(partial.closes).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('rotates by accumulated prompt size when the agent never reports usage', async () => {
    const store = newStore()
    try {
      // 只验证换会话机制：摘要关掉，send 次序里不出现 summarize 请求
      store.updateAppSettings({ botSummarize: false })
      // 不报用量（usage 一直是 null）：按累计发进去的提示词字符估，超过 15 万才换
      const longPrompt = '字'.repeat(80_000)
      const { port, opens, sends, closes } = makeFakePort({ text: CHAT_TEXT })
      const input = makeTurnInput(store, port, { prompt: longPrompt })

      await runBotTurn(input) // 累计 8 万
      await runBotTurn(input) // 累计 16 万，但这次 open 时还只有 8 万，不换
      expect(closes).toHaveLength(0)
      expect(opens).toHaveLength(2)

      await runBotTurn(input) // open 时累计 16 万 > 15 万：先 close 再 open
      expect(closes).toHaveLength(1)
      expect(opens).toHaveLength(4)
      expect(sends[2].sessionId).not.toBe(sends[1].sessionId)

      // 换出来的新会话从零开始计：下一回合不换
      await runBotTurn(input)
      expect(closes).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('第一回合按原生会话 id 判（spec 5.1）', () => {
  it('原生会话 id 变了按第一回合处理，且占用估算清零', async () => {
    const store = newStore()
    try {
      // 三次 open 都复用同一条会话记录，但第 2 次起原生会话 id 变了
      //（闲置回收后续接失败，驱动退回新开的场景）
      const { port, opens, sends, closes } = makeFakePort({
        text: CHAT_TEXT,
        nativeSessionIds: ['native_1', 'native_2', 'native_2'],
        usageByCall: [{ contextWindow: 100_000, inputTokens: 60_000 }]
      })
      const { input, flags } = recordingInput(store, port)
      await runBotTurn(input) // 第 1 回合：缓存里没有这条 → 第一回合
      await runBotTurn(input) // 原生会话 id 变了 → 仍是第一回合；占用清零所以不换会话
      await runBotTurn(input) // 同一条原生会话 → 不是第一回合

      expect(flags).toEqual([true, true, false])
      expect(sends[1].text).toContain('【最近对话】')
      expect(sends[2].text).not.toContain('【最近对话】')
      // 第 1 回合报过「超过窗口一半」的用量：若没清零，这里就会换会话
      expect(closes).toHaveLength(0)
      expect(opens).toHaveLength(3)
      expect(sends.map((s) => s.sessionId)).toEqual(['sess_1', 'sess_1', 'sess_1'])
    } finally {
      store.close()
    }
  })

  it('同一条原生会话的第二回合不带最近对话，第一回合带', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      const { port, sends } = makeFakePort({
        text: CHAT_TEXT,
        nativeSessionIds: ['native_a', 'native_a']
      })
      const { input } = recordingInput(store, port, { projectId })
      await runBotTurn(input)
      await runBotTurn(input)
      expect(sends[0].sessionId).toBe(sends[1].sessionId)
      expect(sends[0].text).toContain('【最近对话】')
      expect(sends[1].text).not.toContain('【最近对话】')
    } finally {
      store.close()
    }
  })

  it('计划回合走现成 prompt，不破坏缓存：原生会话 id 和占用照常更新', async () => {
    const store = newStore()
    try {
      // 只验证缓存机制：摘要关掉，send 次序里不出现 summarize 请求
      store.updateAppSettings({ botSummarize: false })
      const { port, sends, closes } = makeFakePort({
        text: CHAT_TEXT,
        nativeSessionIds: ['native_p', 'native_p', 'native_p'],
        usageByCall: [null, { contextWindow: 100_000, inputTokens: 60_000 }]
      })
      const { input: interpretInput, flags } = recordingInput(store, port)
      await runBotTurn(interpretInput) // 第 1 回合（第一回合），不报用量
      // 计划回合：现成提示词原样发出去，不带最近对话
      await runBotTurn(
        makeTurnInput(store, port, { prompt: '【计划提示词】【硬约束】', phase: 'plan' })
      )
      expect(sends[1].text).toBe('【计划提示词】【硬约束】')
      expect(sends[1].options?.phase).toBe('plan')
      expect(sends[1].text).not.toContain('【最近对话】')
      // 计划回合把用量记进同一条缓存：下一回合超窗口一半 → 先换会话，新会话按第一回合装配
      await runBotTurn(interpretInput)
      expect(flags).toEqual([true, true])
      expect(closes).toHaveLength(1)
      expect(sends[2].sessionId).not.toBe(sends[1].sessionId)
      expect(sends[2].text).toContain('【最近对话】')
    } finally {
      store.close()
    }
  })
})

describe('换会话前让 Agent 写摘要（spec 5.4）', () => {
  const SUMMARY_TEXT = JSON.stringify({ summary: '上一段的摘要：定了预算，还在等素材。' })

  it('成功：换会话前先发一次只做总结的请求，摘要存库，新会话按第一回合装配', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      const { port, sends, closes } = makeFakePort({
        textByCall: [CHAT_TEXT, SUMMARY_TEXT, CHAT_TEXT],
        nativeSessionIds: ['n1', 'n1', 'n2'],
        usageByCall: [{ contextWindow: 100_000, inputTokens: 90_000 }],
        modelUsed: 'gpt-5.5'
      })
      const { input, flags } = recordingInput(store, port, { projectId })
      await runBotTurn(input) // 第 1 回合，报告超窗口一半的用量
      await runBotTurn(input) // 触发换会话：先 summarize，再 close、open

      // 摘要请求在换会话之前发给旧会话：超时 30 秒、要 JSON
      expect(sends).toHaveLength(3)
      expect(sends[1].options?.phase).toBe('summarize')
      expect(sends[1].options?.timeoutMs).toBe(30_000)
      expect(sends[1].options?.outputSchema).toBeDefined()
      expect(sends[1].sessionId).toBe(sends[0].sessionId)
      expect(closes[0]).toBe(sends[0].sessionId)
      expect(sends[2].sessionId).not.toBe(sends[0].sessionId)
      // 新会话从第一回合的上下文规则重新开始
      expect(flags).toEqual([true, true])

      // 摘要存库：kind = 'summary'，generatedBy 记「Agent · 模型」
      const summaries = store.listBotMessages(projectId).filter((m) => m.kind === 'summary')
      expect(summaries).toHaveLength(1)
      expect(summaries[0].text).toContain('上一段的摘要')
      expect(summaries[0].generatedBy).toBe('Codex · gpt-5.5')
    } finally {
      store.close()
    }
  })

  it('失败：不重试、不换方式，照常换会话并写一行如实的记录', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      const { port, sends, closes } = makeFakePort({
        text: CHAT_TEXT,
        nativeSessionIds: ['n1', 'n1', 'n2'],
        usageByCall: [{ contextWindow: 100_000, inputTokens: 90_000 }],
        errorPhases: ['summarize']
      })
      const { input } = recordingInput(store, port, { projectId })
      await runBotTurn(input)
      // summarize 阶段超时也不会让回合失败：照常换会话
      await expect(runBotTurn(input)).resolves.toMatchObject({ data: { intent: 'chat' } })

      expect(closes).toHaveLength(1)
      expect(sends).toHaveLength(3)
      expect(sends[1].options?.phase).toBe('summarize')
      expect(sends[2].sessionId).not.toBe(sends[0].sessionId)

      const summaries = store.listBotMessages(projectId).filter((m) => m.kind === 'summary')
      expect(summaries).toHaveLength(1)
      expect(summaries[0].generatedBy).toBeNull()
      expect(summaries[0].text).toBe('这一段没有生成摘要（超时 30 秒）')
    } finally {
      store.close()
    }
  })

  it('设置关闭：跳过摘要，直接换会话', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      store.updateAppSettings({ botSummarize: false })
      const { port, sends, closes } = makeFakePort({
        text: CHAT_TEXT,
        nativeSessionIds: ['n1', 'n1', 'n2'],
        usageByCall: [{ contextWindow: 100_000, inputTokens: 90_000 }]
      })
      const { input } = recordingInput(store, port, { projectId })
      await runBotTurn(input)
      await runBotTurn(input)

      // 没有 summarize 请求，换会话照常
      expect(sends).toHaveLength(2)
      expect(closes).toHaveLength(1)
      expect(sends[1].sessionId).not.toBe(sends[0].sessionId)
      expect(store.listBotMessages(projectId).filter((m) => m.kind === 'summary')).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe('interpretWithRuntime分流（sessions + 运行时是否带常驻驱动）', () => {
  it('uses the session turn when sessions are given, the runtime has a driver and no override', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      const { port, opens, sends } = makeFakePort({ text: INTERPRET_CHAT_TEXT, modelUsed: 'gpt-5.5' })

      const result = await interpretWithRuntime(
        store,
        projectId,
        bindingFor({ runtimeId: 'cli_dsh' }),
        '你好',
        { dataDir: tempDir, sessions: port }
      )

      expect(result.intent).toBe('chat')
      expect(result.reply).toBe('你好呀')
      expect(result.modelUsed).toBe('gpt-5.5')
      expect(opens[0].surface).toBe('bot')
      expect(sends[0].options?.phase).toBe('interpret')
      expect(sends[0].options?.timeoutMs).toBe(45_000)
      // 提示词与一次性调用完全相同：会话回合只是换传输方式
      expect(sends[0].text).toContain('【CEO 这条消息】你好')
    } finally {
      store.close()
    }
  }, 30_000)

  it('still goes through cliRunner without sessions, without a driver runtime, or with an override', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store)
      const chat = { intent: 'chat', reply: '一次性调用的回复', goalText: null, control: null }

      // 1) 没传 sessions：照旧一次性调用，端口完全没被碰
      const noSessions = makeFakeCli(chat, 'gpt-5.5')
      const portA = makeFakePort({ text: CHAT_TEXT })
      const resultA = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: noSessions.fake
      })
      expect(resultA.intent).toBe('chat')
      expect(noSessions.callCount()).toBe(1)
      expect(portA.opens).toHaveLength(0)
      expect(portA.sends).toHaveLength(0)

      // 2) 传了 sessions 但运行时没有常驻驱动：照旧一次性调用
      const nonDriver = makeFakeCli(chat, null)
      const portB = makeFakePort({ text: CHAT_TEXT })
      const resultB = await interpretWithRuntime(
        store,
        projectId,
        bindingFor({ runtimeId: 'cli_zcode' }),
        '你好',
        { dataDir: tempDir, cliRunnerOverride: nonDriver.fake, sessions: portB.port }
      )
      expect(resultB.intent).toBe('chat')
      expect(nonDriver.callCount()).toBe(1)
      expect(portB.opens).toHaveLength(0)
      expect(portB.sends).toHaveLength(0)

      // 3) 传了 sessions 且有驱动，但同时注入了一次性调用（测试注入优先）：照旧一次性调用
      const override = makeFakeCli(chat, null)
      const portC = makeFakePort({ text: CHAT_TEXT })
      const resultC = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: override.fake,
        sessions: portC.port
      })
      expect(resultC.intent).toBe('chat')
      expect(override.callCount()).toBe(1)
      expect(portC.opens).toHaveLength(0)
      expect(portC.sends).toHaveLength(0)
    } finally {
      store.close()
    }
  }, 30_000)
})

describe('previewPlanWithRuntime 分流（sessions + 运行时是否带常驻驱动）', () => {
  it('uses the session turn for the plan phase when sessions are given and the runtime has a driver', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      const { port, opens, sends } = makeFakePort({ text: PLAN_TEXT, modelUsed: 'gpt-5.5' })

      const preview = await previewPlanWithRuntime(
        store,
        MOCK_SKILLS,
        projectId,
        '把解压玩具做成爆款',
        undefined,
        tempDir,
        undefined,
        port
      )

      expect(preview.items).toHaveLength(1)
      expect(preview.summary).toContain('fake 计划')
      expect(opens[0].surface).toBe('bot')
      expect(opens[0].agentRole).toBe('coordinator')
      expect(sends[0].options?.phase).toBe('plan')
      // 计划沿用一次性调用的默认超时 180 秒
      expect(sends[0].options?.timeoutMs).toBe(180_000)
      // 计划的提示词照旧：硬约束、参考基线都在
      expect(sends[0].text).toContain('【硬约束】')
      expect(sends[0].text).toContain('把解压玩具做成爆款')
    } finally {
      store.close()
    }
  }, 30_000)

  it('still goes through cliRunner without sessions or without a driver runtime', async () => {
    const store = newStore()
    try {
      const projectId = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      const planData = JSON.parse(PLAN_TEXT)

      // 1) 没传 sessions（手动预览计划的旧调用方）：照旧一次性调用
      const noSessions = makeFakeCli(planData, 'gpt-5.5')
      const portA = makeFakePort({ text: PLAN_TEXT })
      const previewA = await previewPlanWithRuntime(
        store,
        MOCK_SKILLS,
        projectId,
        '把解压玩具做成爆款',
        undefined,
        tempDir,
        noSessions.fake
      )
      expect(previewA.items).toHaveLength(1)
      expect(noSessions.callCount()).toBe(1)
      expect(portA.opens).toHaveLength(0)
      expect(portA.sends).toHaveLength(0)

      // 2) 传了 sessions 但运行时没有常驻驱动：照旧一次性调用
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_zcode', projectId })
      const nonDriver = makeFakeCli(planData, null)
      const portB = makeFakePort({ text: PLAN_TEXT })
      const previewB = await previewPlanWithRuntime(
        store,
        MOCK_SKILLS,
        projectId,
        '把解压玩具做成爆款',
        undefined,
        tempDir,
        nonDriver.fake,
        portB.port
      )
      expect(previewB.items).toHaveLength(1)
      expect(nonDriver.callCount()).toBe(1)
      expect(portB.opens).toHaveLength(0)
      expect(portB.sends).toHaveLength(0)
    } finally {
      store.close()
    }
  }, 30_000)
})
