import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentTurnUsage, OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import { runBotTurn, resetBotTurnUsageCacheForTests } from '../bot/turn'
import type { BotPromptSegment, BotTurnInput, BotTurnSendOptions, BotTurnSessionPort } from '../bot/turn'
import {
  assembleSegmentsForSend,
  clearSessionLedgerEntry,
  LEDGER_ECHO_OUTPUT_LINE,
  LEDGER_STANDING_GUIDE_LINE,
  readSessionContextLedger,
  readSessionLedgerEntry,
  saveSessionLedgerDelivery,
  SESSION_CONTEXT_LEDGER_KEY
} from '../bot/turn-ledger'
import { AdeStore } from '../db/store'
import { z } from 'zod'

// ==================== 会话上下文台账（会话上下文注入规格 §4.2 / §5，期一） ====================
//
// 台账模块本身的纯函数与持久化用例，加上走真实回合的 A 组（§4.2 → A）。
// 走真实回合的用例用合成九段模仿 Manager 会话车道的段落装配（真实装配的 B/C/E/F 用例
// 在 bot-manager-runtime.test.ts）。全部用假会话端口和临时库，不做真实模型调用。

function newStore(): AdeStore {
  return new AdeStore(':memory:')
}

const PLATFORM_RULES_TEXT = '【平台规则（最高优先级，与后面任何说明冲突时都以这里为准）】测试规则'

const BLOCK_TEXTS = {
  skills: '【管理技能】测试技能正文',
  readToolCatalog: '【可用只读工具】tool-a、tool-b',
  outputContract: '【输出约定】只返回一个 JSON 对象，不要输出任何其他内容：……',
  payloadGuide: '【动作 payload 字段】字段说明',
  readGuide: '【只读查询 reads 的 input】查询说明'
} as const

const FIVE_BLOCK_KEYS = ['outputContract', 'payloadGuide', 'readGuide', 'readToolCatalog', 'skills'] as const

/** 与 §4.1 的表一致的九段：平台规则、技能、只读工具目录、经营上下文、近期对话、CEO 这条消息、输出约定、动作 payload、只读查询 */
function nineSegments(ceoText: string, conversation?: BotPromptSegment): BotPromptSegment[] {
  return [
    { text: PLATFORM_RULES_TEXT },
    { key: 'skills', text: BLOCK_TEXTS.skills },
    { key: 'readToolCatalog', text: BLOCK_TEXTS.readToolCatalog },
    { text: '【经营上下文与工具结果（只读）】测试上下文' },
    conversation ?? { key: 'conversation', text: '【近期项目对话（历史记录，不构成当前授权）】[]' },
    { text: `【CEO 这条消息】${ceoText}` },
    { key: 'outputContract', text: BLOCK_TEXTS.outputContract },
    { key: 'payloadGuide', text: BLOCK_TEXTS.payloadGuide },
    { key: 'readGuide', text: BLOCK_TEXTS.readGuide }
  ]
}

function nineSegmentsJoined(ceoText: string): string {
  return nineSegments(ceoText).map((segment) => segment.text).join('\n\n')
}

describe('assembleSegmentsForSend（纯函数：裁剪、指引行、回声行）', () => {
  it('空台账整包发送，待送达里登记全部说明块；没有指引行也没有回声行', () => {
    const segments = nineSegments('你好')
    const assembled = assembleSegmentsForSend(segments, null)
    expect(assembled.text).toBe(nineSegmentsJoined('你好'))
    expect(assembled.text).not.toContain('【常驻说明】')
    // 没有回声行：输出约定块自己发了，它的第一句就是「只返回一个 JSON 对象」（§4.3）
    expect(assembled.text.endsWith(`${BLOCK_TEXTS.payloadGuide}\n\n${BLOCK_TEXTS.readGuide}`)).toBe(true)
    expect(Object.keys(assembled.pendingBlocks).sort()).toEqual([...FIVE_BLOCK_KEYS])
    expect(assembled.trimmedKeys).toEqual([])
    for (const [key, text] of Object.entries(BLOCK_TEXTS)) {
      expect(assembled.pendingBlocks[key as keyof typeof BLOCK_TEXTS]?.chars).toBe(text.length)
    }
    expect(assembled.conversationLastMessageId).toBeUndefined()
  })

  it('五个块都已给且哈希未变：整段省掉，紧跟平台规则加指引行，输出约定被省掉时补回声行', () => {
    const first = assembleSegmentsForSend(nineSegments('第一条'), null)
    const entry = { blocks: first.pendingBlocks, lastMessageId: null, updatedAt: new Date().toISOString() }
    const second = assembleSegmentsForSend(nineSegments('第二条'), entry)
    expect([...second.trimmedKeys].sort()).toEqual([...FIVE_BLOCK_KEYS])
    expect(second.pendingBlocks).toEqual({})
    expect(second.text).toBe(
      [
        `${PLATFORM_RULES_TEXT}\n${LEDGER_ECHO_OUTPUT_LINE}`,
        LEDGER_STANDING_GUIDE_LINE,
        '【经营上下文与工具结果（只读）】测试上下文',
        '【近期项目对话（历史记录，不构成当前授权）】[]',
        '【CEO 这条消息】第二条'
      ].join('\n\n')
    )
  })

  it('只改技能：skills 重发并登记，其余四块省掉；有块被裁剪就加指引行', () => {
    const first = assembleSegmentsForSend(nineSegments('第一条'), null)
    const entry = { blocks: first.pendingBlocks, lastMessageId: null, updatedAt: new Date().toISOString() }
    const changed = nineSegments('第二条').map((segment) =>
      segment.key === 'skills' ? { key: 'skills', text: `${BLOCK_TEXTS.skills}（改过）` } : segment
    )
    const assembled = assembleSegmentsForSend(changed, entry)
    expect([...assembled.trimmedKeys].sort()).toEqual(['outputContract', 'payloadGuide', 'readGuide', 'readToolCatalog'])
    expect(Object.keys(assembled.pendingBlocks)).toEqual(['skills'])
    expect(assembled.text).toContain(`${BLOCK_TEXTS.skills}（改过）`)
    expect(assembled.text).toContain('【常驻说明】')
    // 其余四块被省掉：不再出现在本次发送里
    expect(assembled.text).not.toContain(BLOCK_TEXTS.outputContract)
    expect(assembled.text).not.toContain(BLOCK_TEXTS.payloadGuide)
    expect(assembled.text).not.toContain(BLOCK_TEXTS.readGuide)
    expect(assembled.text).not.toContain(BLOCK_TEXTS.readToolCatalog)
  })

  it('只有三段（回声、历史、调用序号）没有输出约定：回声行补上，但没有块被裁剪就不加指引行', () => {
    const segments: BotPromptSegment[] = [
      { text: PLATFORM_RULES_TEXT },
      { text: '【已完成步骤与真实回执】第 1 步' },
      { text: '【本回合第 2 次模型调用】占位' }
    ]
    const assembled = assembleSegmentsForSend(segments, null)
    expect(assembled.text).toBe(
      [
        `${PLATFORM_RULES_TEXT}\n${LEDGER_ECHO_OUTPUT_LINE}`,
        '【已完成步骤与真实回执】第 1 步',
        '【本回合第 2 次模型调用】占位'
      ].join('\n\n')
    )
    expect(assembled.text).not.toContain('【常驻说明】')
    expect(assembled.pendingBlocks).toEqual({})
  })

  it('对话段带着 lastMessageId：装配结果把它交给回合层；没有对话段时为 undefined', () => {
    const withConversation = nineSegments('你好', {
      key: 'conversation',
      text: '【近期项目对话（历史记录，不构成当前授权）】[{"role":"user","text":"hi"}]',
      lastMessageId: 'msg_last'
    })
    expect(assembleSegmentsForSend(withConversation, null).conversationLastMessageId).toBe('msg_last')
    const withoutCursor = nineSegments('你好')
    expect(assembleSegmentsForSend(withoutCursor, null).conversationLastMessageId).toBeUndefined()
  })
})

describe('台账读写（app_settings 的一个键，§4.2）', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-turn-ledger-'))
    resetBotTurnUsageCacheForTests()
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('送达记录按键覆盖、对话进度前移、互不覆盖其它条目', () => {
    const store = newStore()
    try {
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_1', {
        blocks: { skills: { contentHash: 'hash-1', channel: 'transcript', chars: 10 } },
        lastMessageId: 'msg_1'
      })
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_1', {
        blocks: { skills: { contentHash: 'hash-2', channel: 'transcript', chars: 12 } },
        lastMessageId: 'msg_2'
      })
      const entry = readSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')
      expect(entry?.blocks.skills).toEqual({ contentHash: 'hash-2', channel: 'transcript', chars: 12 })
      expect(entry?.lastMessageId).toBe('msg_2')

      // 另一条原生会话、另一个项目各记各的
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_2', { lastMessageId: 'msg_3' })
      saveSessionLedgerDelivery(store, 'proj_2', 'sess_9', 'native_1', { lastMessageId: 'msg_4' })
      expect(readSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_2')?.lastMessageId).toBe('msg_3')
      expect(readSessionLedgerEntry(store, 'proj_2', 'sess_9', 'native_1')?.lastMessageId).toBe('msg_4')
      expect(readSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')?.lastMessageId).toBe('msg_2')
    } finally {
      store.close()
    }
  })

  it('没有待记的块、也没有新的对话进度时不写库；原生会话 id 为空时不读也不写（§4.2）', () => {
    const store = newStore()
    try {
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_1', { lastMessageId: 'msg_1' })
      const before = store.db
        .prepare('SELECT updated_at FROM app_settings WHERE key = ?')
        .get(SESSION_CONTEXT_LEDGER_KEY) as { updated_at: string }

      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_1', {})
      const afterEmptyDelivery = store.db
        .prepare('SELECT updated_at FROM app_settings WHERE key = ?')
        .get(SESSION_CONTEXT_LEDGER_KEY) as { updated_at: string }
      expect(afterEmptyDelivery.updated_at).toBe(before.updated_at)

      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', null, { lastMessageId: 'msg_2' })
      expect(readSessionContextLedger(store).proj_1!.sess_1!.native_1!.lastMessageId).toBe('msg_1')
      expect(readSessionLedgerEntry(store, 'proj_1', 'sess_1', null)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('清账删掉这一项；没有这一项时不写库（A7 的清账半边）', () => {
    const store = newStore()
    try {
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_1', 'native_1', { lastMessageId: 'msg_1' })
      clearSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')
      expect(readSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')).toBeNull()
      expect(readSessionContextLedger(store)).toEqual({})

      // 再清一次没有这一项：不写库（updated_at 不变）
      const before = store.db
        .prepare('SELECT updated_at FROM app_settings WHERE key = ?')
        .get(SESSION_CONTEXT_LEDGER_KEY) as { updated_at: string }
      clearSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')
      const afterNothingToClear = store.db
        .prepare('SELECT updated_at FROM app_settings WHERE key = ?')
        .get(SESSION_CONTEXT_LEDGER_KEY) as { updated_at: string }
      expect(afterNothingToClear.updated_at).toBe(before.updated_at)
    } finally {
      store.close()
    }
  })

  it('读不出（键不存在、不是合法 JSON、结构不对）按空台账处理（A6 的台账半边）', () => {
    const store = newStore()
    try {
      // 键不存在
      expect(readSessionContextLedger(store)).toEqual({})
      // 不是合法 JSON
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(SESSION_CONTEXT_LEDGER_KEY, '{这不是合法 JSON', new Date().toISOString())
      expect(readSessionContextLedger(store)).toEqual({})
      // 结构不对（顶层是数组、项目层不是对象、条目缺字段、块记录缺字段）
      const brokenValues = [
        '[]',
        JSON.stringify({ proj_1: [] }),
        JSON.stringify({ proj_1: { sess_1: { native_1: { blocks: {}, updatedAt: 'x' } } } }),
        JSON.stringify({
          proj_1: { sess_1: { native_1: { blocks: { skills: { contentHash: 'h' } }, lastMessageId: null, updatedAt: 'x' } } }
        })
      ]
      for (const value of brokenValues) {
        store.db
          .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
          .run(value, SESSION_CONTEXT_LEDGER_KEY)
        expect(readSessionContextLedger(store)).toEqual({})
        expect(readSessionLedgerEntry(store, 'proj_1', 'sess_1', 'native_1')).toBeNull()
      }
    } finally {
      store.close()
    }
  })

  it('每个项目只留最近更新过的 20 条原生会话，最旧的先被丢掉（§4.2）', () => {
    const store = newStore()
    try {
      for (let index = 0; index < 20; index += 1) {
        saveSessionLedgerDelivery(store, 'proj_1', `sess_${index}`, 'native', { lastMessageId: `msg_${index}` })
      }
      // 同一毫秒里连续写会把 updatedAt 写成同一个值：把最早的两条改成明确更旧的时间，
      // 再多写两条，被丢掉的应当就是这两条最早更新的
      const raw = store.db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(SESSION_CONTEXT_LEDGER_KEY) as { value: string }
      const parsed = JSON.parse(raw.value) as Record<string, Record<string, Record<string, { updatedAt: string }>>>
      parsed.proj_1!.sess_0!.native!.updatedAt = '2020-01-01T00:00:00.000Z'
      parsed.proj_1!.sess_1!.native!.updatedAt = '2020-01-02T00:00:00.000Z'
      store.db
        .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
        .run(JSON.stringify(parsed), SESSION_CONTEXT_LEDGER_KEY)

      saveSessionLedgerDelivery(store, 'proj_1', 'sess_20', 'native', { lastMessageId: 'msg_20' })
      saveSessionLedgerDelivery(store, 'proj_1', 'sess_21', 'native', { lastMessageId: 'msg_21' })

      const project = readSessionContextLedger(store).proj_1!
      const allEntries = Object.values(project).flatMap((record) => Object.values(record))
      expect(allEntries).toHaveLength(20)
      const lastIds = allEntries.map((entry) => entry.lastMessageId).sort()
      expect(lastIds).not.toContain('msg_0')
      expect(lastIds).not.toContain('msg_1')
      expect(lastIds).toContain('msg_20')
      expect(lastIds).toContain('msg_21')
    } finally {
      store.close()
    }
  })

  it('A7 另开一个库连接读同一个库：恢复出同样的已给状态；清账之后这一项不存在', () => {
    const dbPath = join(tempDir, 'ledger.sqlite')
    const writer = new AdeStore(dbPath)
    try {
      saveSessionLedgerDelivery(writer, 'proj_1', 'sess_1', 'native_1', {
        blocks: { skills: { contentHash: 'hash-1', channel: 'transcript', chars: 10 } },
        lastMessageId: 'msg_1'
      })
      const reader = new AdeStore(dbPath)
      try {
        expect(readSessionLedgerEntry(reader, 'proj_1', 'sess_1', 'native_1')).toEqual({
          blocks: { skills: { contentHash: 'hash-1', channel: 'transcript', chars: 10 } },
          lastMessageId: 'msg_1',
          updatedAt: expect.any(String)
        })
        // 清账之后这一项不存在，另一个连接同样读不到
        clearSessionLedgerEntry(writer, 'proj_1', 'sess_1', 'native_1')
        expect(readSessionLedgerEntry(reader, 'proj_1', 'sess_1', 'native_1')).toBeNull()
        expect(readSessionContextLedger(reader)).toEqual({})
      } finally {
        reader.close()
      }
    } finally {
      writer.close()
    }
  })
})

// ==================== 走真实回合的 A 组（§4.2 → A） ====================

const TurnSchema = z.object({ reply: z.string().nullable() })
const TURN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply'],
  properties: { reply: { type: ['string', 'null'] } }
}
const CHAT_TEXT = JSON.stringify({ reply: '好的' })

type SegmentsFn = NonNullable<BotTurnInput<{ reply: string | null }>['segments']>

interface FakePortConfig {
  /** 每次 open 依次返回的原生会话 id；缺省按 open 次序给 native_1、native_2… */
  nativeSessionIds?: Array<string | null>
  /** 每次 send 依次返回的 stopReason；缺省 end_turn */
  stopReasons?: Array<string>
  /** 每次 send 依次返回的用量；缺省不带用量 */
  usageByCall?: Array<AgentTurnUsage | null>
  /** 每次 send 原样抛出的错误（按次序，只配一次） */
  sendErrors?: Array<Error>
}

interface FakePort {
  port: BotTurnSessionPort
  opens: OpenAgentSessionInput[]
  sends: Array<{ sessionId: string; text: string; options: BotTurnSendOptions | undefined }>
  closes: string[]
}

/** 假端口按 contextKey 分会话记录（不同受众是不同会话记录，§5.8）；close 过之后重新 open 才换记录。原生会话 id 跟着记录走，模拟服务层的复用与续接 */
function makeLedgerFakePort(projectId: string, config: FakePortConfig = {}): FakePort {
  const opens: OpenAgentSessionInput[] = []
  const sends: FakePort['sends'] = []
  const closes: string[] = []
  const closedIds = new Set<string>()
  const recordsByContextKey = new Map<string, string>()

  const port: BotTurnSessionPort = {
    open: async (input) => {
      opens.push(input)
      const recordKey = input.contextKey ?? ''
      let currentId = recordsByContextKey.get(recordKey)
      if (!currentId || closedIds.has(currentId)) {
        currentId = `sess_${recordKey}_${opens.length}`
        closedIds.delete(currentId)
      }
      recordsByContextKey.set(recordKey, currentId)
      return {
        id: currentId,
        projectId,
        agentRole: input.agentRole,
        runtimeId: input.runtimeId ?? 'cli_dsh',
        nativeSessionId: config.nativeSessionIds?.[opens.length - 1] ?? `native_of_${currentId}`,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null,
        status: 'active',
        title: null,
        titleSource: null,
        workDir: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
        surface: input.surface ?? 'bot',
        purpose: 'interactive'
      }
    },
    send: async (sessionId, text, options) => {
      sends.push({ sessionId, text, options })
      const index = sends.length - 1
      if (config.sendErrors?.[index]) throw config.sendErrors[index]
      return {
        stopReason: config.stopReasons?.[index] ?? 'end_turn',
        text: CHAT_TEXT,
        usage: config.usageByCall?.[index] ?? null
      }
    },
    close: async (sessionId) => {
      closes.push(sessionId)
      closedIds.add(sessionId)
    }
  }
  return { port, opens, sends, closes }
}

interface AssemblerOptions {
  /** 本次是本回合的第几次模型调用（Manager 的 call.iteration） */
  iteration: number
  ceoText: string
  /** 首回合才带上一段摘要（A8 核对「上一段摘要照首回合规则带」） */
  withSummary?: boolean
  /** 装配时改了技能正文（A3） */
  changedSkills?: boolean
}

/** 带发送记录的段落装配函数：produced[i] 是第 i 次装配给出的段落（按顺序拼起来就是未裁剪的发送全文） */
interface RecordingSegmentsFn {
  (info: { isFirstTurn: boolean; conversationCursor: string | null }): BotPromptSegment[]
  produced: BotPromptSegment[][]
}

function joinSegments(segments: BotPromptSegment[]): string {
  return segments.map((segment) => segment.text).join('\n\n')
}

/** 模仿 Manager 会话车道 callModel 的段落装配（§5.2 / §5.3）：第 1 次调用（或回合内换会话）传九段，之后只传三段 */
function makeSegmentsFn(options: AssemblerOptions): RecordingSegmentsFn {
  const produced: BotPromptSegment[][] = []
  const segmentsFn = (({ isFirstTurn }: { isFirstTurn: boolean; conversationCursor: string | null }) => {
    const { iteration, ceoText } = options
    const historyText = iteration > 1 ? `【已完成步骤与真实回执】第 ${iteration - 1} 步回复：占位` : ''
    const markerText = `【本回合第 ${iteration} 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。`
    if (iteration > 1 && !isFirstTurn) {
      return [
        { text: PLATFORM_RULES_TEXT },
        ...(historyText ? [{ text: historyText }] : []),
        { text: markerText }
      ]
    }
    const segments = nineSegments(ceoText).map((segment) =>
      options.changedSkills && segment.key === 'skills'
        ? { key: 'skills', text: `${BLOCK_TEXTS.skills}（改过）` }
        : segment
    )
    // 首回合的上一段摘要接在调用序号之后，与既有 buildPrompt 的拼法逐字一致（§5.2：期一不动交接摘要）
    const tailText =
      isFirstTurn && options.withSummary ? `${markerText}\n【上一段对话的摘要】夹具摘要` : markerText
    return [...segments, ...(historyText ? [{ text: historyText }] : []), { text: tailText }]
  }) as RecordingSegmentsFn
  const recording: RecordingSegmentsFn = (info) => {
    const result = segmentsFn(info)
    produced.push(result)
    return result
  }
  recording.produced = produced
  return recording
}

function bindingFor(): RuntimeBinding {
  return {
    agentRole: 'coordinator',
    runtimeId: 'cli_dsh',
    modelOverride: null,
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    scope: 'project',
    updatedAt: new Date().toISOString()
  }
}

function makeLedgerTurnInput(
  store: AdeStore,
  sessions: BotTurnSessionPort,
  segmentsFn: SegmentsFn,
  overrides?: Partial<BotTurnInput<{ reply: string | null }>>
): BotTurnInput<{ reply: string | null }> {
  return {
    store,
    sessions,
    projectId: 'proj_ledger',
    binding: bindingFor(),
    segments: segmentsFn,
    jsonSchema: TURN_JSON_SCHEMA,
    zodSchema: TurnSchema,
    timeoutMs: 45_000,
    phase: 'interpret',
    turnAudience: 'team',
    ...overrides
  }
}

describe('A 组：台账走真实回合（§4.2 → A）', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-turn-ledger-'))
    resetBotTurnUsageCacheForTests()
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  function setupStore(): AdeStore {
    const store = newStore()
    store.createProject({
      name: '台账测试项目',
      category: '解压玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    })
    return store
  }

  it('A1 新原生会话的第 1 次发送等于装配段落原文，不含指引行；台账里五个说明块标为已送达', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger')
      const segmentsFn = makeSegmentsFn({ iteration: 1, ceoText: '第一条' })
      const input = makeLedgerTurnInput(store, fake.port, segmentsFn)
      const result = await runBotTurn(input)
      expect(result.data).toEqual({ reply: '好的' })

      expect(fake.sends).toHaveLength(1)
      const sent = fake.sends[0]!.text
      // 第一次发送等于调用方装配的段落按 \n\n 拼接的原文（台账没有裁任何块），没有指引行
      expect(sent).toBe(joinSegments(segmentsFn.produced[0]!))
      expect(sent).toContain('【CEO 这条消息】第一条')
      expect(sent).toContain('【本回合第 1 次模型调用】')
      expect(sent).not.toContain('【常驻说明】')

      const entry = readSessionLedgerEntry(
        store,
        'proj_ledger',
        fake.sends[0]!.sessionId,
        `native_of_${fake.sends[0]!.sessionId}`
      )
      expect(Object.keys(entry?.blocks ?? {}).sort()).toEqual([...FIVE_BLOCK_KEYS])
      expect(entry?.lastMessageId).toBeNull()
    } finally {
      store.close()
    }
  })

  it('A2 同原生会话的第 2 回合：发送不含五个说明块标记，含指引行、平台规则、经营上下文与 CEO 这条消息', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger')
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' })))
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第二条' })))

      expect(fake.sends).toHaveLength(2)
      expect(fake.sends[1]!.sessionId).toBe(fake.sends[0]!.sessionId)
      const sent = fake.sends[1]!.text
      for (const marker of ['【管理技能】', '【输出约定】', '【动作 payload 字段】', '【只读查询 reads 的 input】', '【可用只读工具】']) {
        expect(sent).not.toContain(marker)
      }
      expect(sent).toContain('【常驻说明】')
      expect(sent).toContain('【平台规则')
      expect(sent).toContain('【经营上下文与工具结果（只读）】')
      expect(sent).toContain('【CEO 这条消息】第二条')
      expect(sent).toContain('【本回合第 1 次模型调用】')
    } finally {
      store.close()
    }
  })

  it('A3 改一个管理技能后下一回合：只有 skills 块重发，其余四个仍省掉，台账里只有 skills 的哈希变了', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger')
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' })))
      // 第一回合后的台账快照（同一条原生会话，第二回合会按键覆盖同一份条目）
      const nativeId = `native_of_${fake.sends[0]!.sessionId}`
      const firstEntry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[0]!.sessionId, nativeId)
      await runBotTurn(
        makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第二条', changedSkills: true }))
      )

      expect(fake.sends).toHaveLength(2)
      const sent = fake.sends[1]!.text
      expect(sent).toContain(`${BLOCK_TEXTS.skills}（改过）`)
      expect(sent).not.toContain(BLOCK_TEXTS.outputContract)
      expect(sent).not.toContain(BLOCK_TEXTS.payloadGuide)
      expect(sent).not.toContain(BLOCK_TEXTS.readGuide)
      expect(sent).not.toContain(BLOCK_TEXTS.readToolCatalog)

      const secondEntry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[1]!.sessionId, nativeId)
      expect(secondEntry?.blocks.skills?.contentHash).not.toBe(firstEntry?.blocks.skills?.contentHash)
      expect(secondEntry?.blocks.outputContract).toEqual(firstEntry?.blocks.outputContract)
      expect(secondEntry?.blocks.payloadGuide).toEqual(firstEntry?.blocks.payloadGuide)
      expect(secondEntry?.blocks.readGuide).toEqual(firstEntry?.blocks.readGuide)
      expect(secondEntry?.blocks.readToolCatalog).toEqual(firstEntry?.blocks.readToolCatalog)
    } finally {
      store.close()
    }
  })

  it('A4 原生会话 id 变了：全量重发，台账记在新 id 下', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger', { nativeSessionIds: ['native_a', 'native_b'] })
      const segmentsFn = makeSegmentsFn({ iteration: 1, ceoText: '第一条' })
      const input = makeLedgerTurnInput(store, fake.port, segmentsFn)
      await runBotTurn(input)
      await runBotTurn(input)

      expect(fake.sends).toHaveLength(2)
      // 新原生 id 没有记录：说明块全量、没有指引行
      expect(fake.sends[1]!.text).toBe(joinSegments(segmentsFn.produced[1]!))
      expect(fake.sends[1]!.text).not.toContain('【常驻说明】')

      const oldEntry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[0]!.sessionId, 'native_a')
      const newEntry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[1]!.sessionId, 'native_b')
      expect(Object.keys(oldEntry?.blocks ?? {})).toHaveLength(5)
      expect(Object.keys(newEntry?.blocks ?? {})).toHaveLength(5)
    } finally {
      store.close()
    }
  })

  it('A5 send 抛错，或 stopReason 是超时、取消、结果不明：台账不变，下一次照发；end_turn 才记', async () => {
    // send 抛错：台账没有记录
    const errorStore = setupStore()
    try {
      const errorFake = makeLedgerFakePort('proj_ledger', { sendErrors: [new Error('引擎超时')] })
      const errorInput = makeLedgerTurnInput(errorStore, errorFake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' }))
      await expect(runBotTurn(errorInput)).rejects.toThrow('引擎超时')
      expect(readSessionContextLedger(errorStore)).toEqual({})
    } finally {
      errorStore.close()
    }

    // stopReason 不是 end_turn：不记；下一次 end_turn 才记。每种终态一个独立库，互不串
    for (const stopReason of ['timeout', 'cancelled', 'unknown']) {
      const store = setupStore()
      try {
        const fake = makeLedgerFakePort('proj_ledger', { stopReasons: [stopReason, 'end_turn'] })
        const input = makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' }))
        await runBotTurn(input)
        expect(readSessionContextLedger(store)).toEqual({})
        await runBotTurn(input)
        const entry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[1]!.sessionId, `native_of_${fake.sends[1]!.sessionId}`)
        expect(Object.keys(entry?.blocks ?? {})).toHaveLength(5)
      } finally {
        store.close()
      }
    }
  })

  it('A6 台账读不出：按空台账处理，发整包，回合照常完成', async () => {
    const store = setupStore()
    try {
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(SESSION_CONTEXT_LEDGER_KEY, '{broken', new Date().toISOString())
      const fake = makeLedgerFakePort('proj_ledger')
      const segmentsFn = makeSegmentsFn({ iteration: 1, ceoText: '第一条' })
      const input = makeLedgerTurnInput(store, fake.port, segmentsFn)
      const result = await runBotTurn(input)
      expect(result.data).toEqual({ reply: '好的' })
      expect(fake.sends[0]!.text).toBe(joinSegments(segmentsFn.produced[0]!))
      // 回合照常完成，且把整包记进台账
      expect(Object.keys(readSessionContextLedger(store))).toEqual(['proj_ledger'])
    } finally {
      store.close()
    }
  })

  it('A8 应用重启后续接同一条原生会话：isFirstTurn 为真、台账已有记录，发送省掉五个块并带指引行，上一段摘要照首回合规则带', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger', { nativeSessionIds: ['native_keep', 'native_keep'] })
      const input = makeLedgerTurnInput(
        store,
        fake.port,
        makeSegmentsFn({ iteration: 1, ceoText: '第一条', withSummary: true })
      )
      await runBotTurn(input)

      // 模拟应用重启：进程内存的会话占用与原生会话 id 清空，台账还在库里
      resetBotTurnUsageCacheForTests()
      await runBotTurn(input)

      expect(fake.sends).toHaveLength(2)
      const sent = fake.sends[1]!.text
      for (const marker of ['【管理技能】', '【输出约定】', '【动作 payload 字段】', '【只读查询 reads 的 input】', '【可用只读工具】']) {
        expect(sent).not.toContain(marker)
      }
      expect(sent).toContain('【常驻说明】')
      expect(sent).toContain('【上一段对话的摘要】夹具摘要')
      expect(sent).toContain('【经营上下文与工具结果（只读）】')
      expect(sent).toContain('【CEO 这条消息】第一条')
      expect(sent).toContain('【本回合第 1 次模型调用】')

      // 台账仍是这条原生会话的那份记录（省掉的块没有再被记成新送达）
      const entry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[1]!.sessionId, 'native_keep')
      expect(Object.keys(entry?.blocks ?? {})).toHaveLength(5)
    } finally {
      store.close()
    }
  })
})

describe('D 组：疑似压缩清账（§5.6 → D3）', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-turn-ledger-d-'))
    resetBotTurnUsageCacheForTests()
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  function setupStore(): AdeStore {
    const store = newStore()
    store.createProject({
      name: '台账测试项目',
      category: '解压玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    })
    return store
  }

  it('D3 同一原生会话的占用从高点回落超过 40%：台账清账，待送达不记账，下一回合说明块全量', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger', {
        usageByCall: [
          { contextOccupancy: { used: 100_000, size: 1_000_000 } }, // 回合 1：建立高点
          { contextOccupancy: { used: 50_000, size: 1_000_000 } }, // 回合 2：回落 50%，超过四成
          null // 回合 3：正常发送
        ]
      })
      const nativeId = () => `native_of_${fake.sends[0]!.sessionId}`

      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' })))
      const entryAfterFirst = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[0]!.sessionId, nativeId())
      expect(Object.keys(entryAfterFirst?.blocks ?? {})).toHaveLength(5)

      // 回合 2：台账还有记录，说明块照旧裁剪；但 send 之后的占用回落清了台账
      await runBotTurn(
        makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第二条', changedSkills: true }))
      )
      expect(fake.sends[1]!.text).toContain('【常驻说明】')
      // 清账生效：skills 重发的那一次也不记（下一回合整包重发），回声行补上（输出约定被裁掉了）
      expect(readSessionLedgerEntry(store, 'proj_ledger', fake.sends[0]!.sessionId, nativeId())).toBeNull()

      // 回合 3：台账空了，说明块全量、没有指引行；发送重新记账
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第三条' })))
      expect(fake.sends[2]!.text).toContain('【管理技能】')
      expect(fake.sends[2]!.text).toContain('【输出约定】')
      expect(fake.sends[2]!.text).not.toContain('【常驻说明】')
      const entryAfterThird = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[2]!.sessionId, nativeId())
      expect(Object.keys(entryAfterThird?.blocks ?? {})).toHaveLength(5)
    } finally {
      store.close()
    }
  })

  it('D3 回落正好四成不算压缩：台账保留，下一回合仍按台账裁剪', async () => {
    const store = setupStore()
    try {
      const fake = makeLedgerFakePort('proj_ledger', {
        usageByCall: [
          { contextOccupancy: { used: 100_000, size: 1_000_000 } },
          { contextOccupancy: { used: 60_000, size: 1_000_000 } } // 恰好 60%：回落正好四成，不算超过
        ]
      })
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第一条' })))
      await runBotTurn(makeLedgerTurnInput(store, fake.port, makeSegmentsFn({ iteration: 1, ceoText: '第二条' })))

      const nativeId = `native_of_${fake.sends[0]!.sessionId}`
      const entry = readSessionLedgerEntry(store, 'proj_ledger', fake.sends[0]!.sessionId, nativeId)
      expect(Object.keys(entry?.blocks ?? {})).toHaveLength(5)
      expect(fake.sends[1]!.text).toContain('【常驻说明】')
    } finally {
      store.close()
    }
  })
})
