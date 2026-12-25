import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import { orchestratorContextKey } from '../../shared/orchestrator-audience'
import { collectRecentWindow } from '../bot/context'
import { interpretWithRuntime } from '../bot/conversation'
import { appendBotMessage, appendBotText, appendUserMessage } from '../bot/messages'
import {
  detectManagerEngineHandoff,
  parseManagerHandoffSummary,
  renderManagerHandoffDocument,
  type ManagerHandoffSections
} from '../bot/manager-handoff'
import { buildManagerPrompt, createManagerTurnRunner } from '../bot/manager-runtime'
import {
  resetBotTurnUsageCacheForTests,
  runBotTurn,
  type BotTurnInput,
  type BotTurnSendOptions,
  type BotTurnSessionPort
} from '../bot/turn'
import { createAgentSession } from '../db/agent-sessions'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { setAgentSessionMemberBinding, listSessionMemberBindings } from '../db/team-contexts'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'

// ==================== 管家引擎切换的交接压缩（v1.5 交接压缩 spec §7） ====================
//
// 全部用假会话端口（BotTurnSessionPort）：open 按真实会话服务的复用规则模拟（同运行时
// 复用，否则往 agent_sessions 写一行并补同上下文绑定，检测靠库内记录找旧会话），send 按
// phase 脚本化（summarize = 交接请求，interpret = 对话理解 / Manager 信封回合）。
// 合并事件序（send:<id>:summarize、open:<runtime>）供顺序断言。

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

function seedNeedsYouTask(store: AdeStore, projectId: string, title: string): string {
  const task = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title })
  store.updateTaskStatus(task.id, 'needs_you')
  return task.id
}

function seedPendingApproval(store: AdeStore, projectId: string, title: string): void {
  store.createApproval({ projectId, kind: 'publish_confirm', title, payloadJson: '{}' })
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

/** 旧引擎的八段交接回复（B1 等用例的默认脚本） */
const HANDOFF_REPLY_JSON = JSON.stringify({
  intent: 'CEO 要把童鞋爆款视频跑起来，先做三条挂车短片',
  decisions: ['CEO 决定日预算先压到 $80'],
  rejected: ['CEO 否定了用 AI 口播的做法'],
  progress: ['竞品拆解报告已交付'],
  inProgress: ['TOY-SQ-001 的剪映草稿还在剪辑'],
  pending: ['还在等 CEO 选定封面方案'],
  nextStep: '先确认封面方案，再提测发布',
  refs: ['TOY-SQ-001、brief-v2.md']
})

interface PortConfig {
  /** 非 summarize 发送（对话理解 / Manager 信封回合）返回的文本 */
  reply?: string
  /** summarize 阶段返回的文本；不传用默认八段 JSON */
  summarizeReply?: string
  /** summarize 阶段直接抛出的错误（超时等） */
  summarizeError?: Error
  /** send 返回的模型名 */
  modelUsed?: string
  /** 置真时 open 抛错（A4 的「新引擎起不来」） */
  openError?: Error
  /** 这些会话按「回合中」处理（B4） */
  busySessionIds?: string[]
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
      if (options?.phase === 'summarize' && config.summarizeError) throw config.summarizeError
      const replyText =
        options?.phase === 'summarize'
          ? config.summarizeReply !== undefined
            ? config.summarizeReply
            : HANDOFF_REPLY_JSON
          : (config.reply ?? '')
      const result: { stopReason: 'end_turn'; text: string; usage: null; modelUsed?: string } = {
        stopReason: 'end_turn',
        text: replyText,
        usage: null
      }
      if (config.modelUsed) result.modelUsed = config.modelUsed
      return result
    },
    close: async (sessionId) => {
      const record = store.getAgentSession(sessionId)
      if (record?.status === 'active') store.updateAgentSession(sessionId, { status: 'closed' })
      if (currentRowId === sessionId) {
        currentRowId = null
        currentRuntime = null
      }
    },
    ...(config.busySessionIds
      ? { hasActiveTurn: (sessionId: string) => config.busySessionIds!.includes(sessionId) }
      : {})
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

function turnInput(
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
    prompt: '【回合提示词】',
    jsonSchema: TURN_JSON_SCHEMA,
    zodSchema: TurnSchema,
    timeoutMs: 45_000,
    phase: 'interpret',
    ...overrides
  }
}

// ==================== A. 检测与幂等 ====================

describe('交接检测与幂等（spec §7 A）', () => {
  it('A1 首回合（本上下文没有 bot 会话）不交接：无摘要行、无审计、无 summarize 发送', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A1')
    const fx = makePort(store, projectId, { reply: '{"reply":"第一条回复"}' })

    const result = await runBotTurn(turnInput(store, fx.port, projectId))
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

    await runBotTurn(turnInput(store, fx.port, projectId, { binding: bindingFor('cli_zcode') }))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
    expect(fx.events.every((event) => !event.endsWith(':summarize'))).toBe(true)
  })

  it('A3 旧会话没有 nativeSessionId 不交接（连宿主兜底也不做）', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A3')
    seedOldSession(store, projectId, 'cli_dsh', { nativeSessionId: null })
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
  })

  it('A4 幂等：交接后新会话 open 抛错，CEO 再发一条不再调用旧引擎、不重复摘要行与审计', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A4')
    const oldRowId = seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, {
      reply: '{"reply":"回复"}',
      openError: new Error('新引擎起不来（ZCode 启动失败）')
    })

    // 第一条：交接已落库（摘要行 + 审计），随后 open 抛错，回合失败
    await expect(runBotTurn(turnInput(store, fx.port, projectId))).rejects.toThrow('新引擎起不来')
    expect(summaryRows(store, projectId)).toHaveLength(1)
    expect(handoffAudits(store, projectId)).toHaveLength(1)
    expect(summarizeSends(fx.sends).map((send) => send.sessionId)).toEqual([oldRowId])

    // 第二条：命中幂等键（旧会话 id → 目标运行时），不再调用旧引擎，副作用不再增加
    await expect(runBotTurn(turnInput(store, fx.port, projectId))).rejects.toThrow('新引擎起不来')
    expect(summarizeSends(fx.sends).map((send) => send.sessionId)).toEqual([oldRowId])
    expect(summaryRows(store, projectId)).toHaveLength(1)
    expect(handoffAudits(store, projectId)).toHaveLength(1)
    // 幂等键记录在审计 metadata 里
    const meta = JSON.parse(handoffAudits(store, projectId)[0]!.metadataJson) as {
      fromSessionId?: string
      toRuntimeId?: string
      trigger?: string
    }
    expect(meta.fromSessionId).toBe(oldRowId)
    expect(meta.toRuntimeId).toBe('cli_zcode')
    expect(meta.trigger).toBe('engine_switch')
  })

  it('A4b A → B → A 各交接一次，共两条摘要行与两条审计', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A4b')
    const rowA = seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    // A → B：向 A 的会话要交接摘要，打开 B
    await runBotTurn(turnInput(store, fx.port, projectId, { binding: bindingFor('cli_zcode') }))
    expect(fx.createdRowIds).toHaveLength(1)
    const rowB = fx.createdRowIds[0]!

    // B → A：最近一条会话是 B，向 B 要交接摘要，打开新的 A
    await runBotTurn(turnInput(store, fx.port, projectId, { binding: bindingFor('cli_dsh') }))

    expect(summaryRows(store, projectId)).toHaveLength(2)
    const audits = handoffAudits(store, projectId)
    expect(audits).toHaveLength(2)
    // listAuditLogs 从新到旧：后一次交接（B → A）在前
    const fromIds = audits.map(
      (audit) => (JSON.parse(audit.metadataJson) as { fromSessionId?: string }).fromSessionId
    )
    expect(fromIds).toEqual([rowB, rowA])
    // summarize 发送按时间先后：先向 A 的会话，再向 B 的会话
    expect(summarizeSends(fx.sends).map((send) => send.sessionId)).toEqual([rowA, rowB])
  })

  it('A5 不同上下文：私密线程的旧会话不触发 team 回合的交接', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接A5')
    seedOldSession(store, projectId, 'cli_dsh', { contextKey: orchestratorContextKey('private') })
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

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

// ==================== B. 生成 ====================

describe('交接摘要的生成（spec §7 B）', () => {
  it('B1 旧引擎可用：先 summarize（30 秒、带 outputSchema）后 open，摘要行与审计齐备', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接B1')
    const oldRowId = seedOldSession(store, projectId, 'cli_dsh')
    appendBotText(store, projectId, 'CEO：先做三条挂车短片，素材从我给的链接里挑')
    const fx = makePort(store, projectId, { reply: '{"reply":"新的管家已就位"}', modelUsed: 'old-model' })

    const result = await runBotTurn(turnInput(store, fx.port, projectId))
    expect(result.data).toEqual({ reply: '新的管家已就位' })

    // 事件序：先向旧会话发交接请求，再打开新运行时，最后才是本回合的发送
    expect(fx.events).toEqual([
      `send:${oldRowId}:summarize`,
      'open:cli_zcode',
      `send:${fx.createdRowIds[0]}:interpret`
    ])
    const summarizeSend = fx.sends[0]!
    expect(summarizeSend.sessionId).toBe(oldRowId)
    expect(summarizeSend.options?.phase).toBe('summarize')
    expect(summarizeSend.options?.timeoutMs).toBe(30_000)
    const schema = summarizeSend.options?.outputSchema as { required?: string[] }
    expect(schema.required).toEqual([
      'intent',
      'decisions',
      'rejected',
      'progress',
      'inProgress',
      'pending',
      'nextStep',
      'refs'
    ])
    // 请求文本带固定要求与本回合可读的最近对话摘录
    expect(summarizeSend.text).toContain('交接摘要')
    expect(summarizeSend.text).toContain('最近的对话')
    expect(summarizeSend.text).toContain('三条挂车短片')

    // 摘要行：kind / generatedBy / audience 正确，文本含标题行、八个标题与宿主补充段
    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.audience).toBe('team')
    expect(rows[0]!.generatedBy).toBe('DSH · old-model')
    expect(rows[0]!.text).toContain('【管家引擎交接】cli_dsh → cli_zcode')
    for (const title of [
      '【CEO 的主要要求】',
      '【CEO 已做的决定】',
      '【被 CEO 否定的做法】',
      '【已完成的事与结论】',
      '【进行中】',
      '【未决事项】',
      '【建议的下一步】',
      '【需要知道的文件、产物与任务】',
      '【宿主补充：当前项目状态】'
    ]) {
      expect(rows[0]!.text).toContain(title)
    }
    // 摘要行只落 bot 行、不投影群聊（既有行为）
    const projected = store.db
      .prepare("SELECT COUNT(*) AS n FROM team_messages WHERE source_kind = 'bot_message' AND source_id = ?")
      .get(rows[0]!.id) as { n: number }
    expect(projected.n).toBe(0)

    // 审计一条，metadata 齐备
    const audits = handoffAudits(store, projectId)
    expect(audits).toHaveLength(1)
    const meta = JSON.parse(audits[0]!.metadataJson) as Record<string, unknown>
    expect(meta).toMatchObject({
      trigger: 'engine_switch',
      fromSessionId: oldRowId,
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      contextKey: 'orchestrator:main_chat',
      source: 'old_engine',
      modelUsed: 'old-model',
      botMessageId: rows[0]!.id
    })
    // 假端口 open 写了新引擎的会话行（检测下一回合按它判同运行时）
    expect(store.getAgentSession(fx.createdRowIds[0]!)?.runtimeId).toBe('cli_zcode')
  })

  it('B2 旧引擎超时 / 非 JSON / 八段全空：各自落到宿主兜底，回合照常完成', async () => {
    const cases: Array<{ name: string; config: PortConfig; reasonFragment: string }> = [
      {
        name: '超时',
        config: { summarizeError: new Error('CLI runtime "fake" timed out after 30000ms') },
        reasonFragment: '超时 30 秒'
      },
      {
        name: '非 JSON',
        config: { summarizeReply: '这不是 JSON 输出' },
        reasonFragment: '返回的内容不是约定的 JSON'
      },
      {
        name: '八段全空',
        config: {
          summarizeReply: JSON.stringify({
            intent: '',
            decisions: [],
            rejected: [],
            progress: [],
            inProgress: [],
            pending: [],
            nextStep: '',
            refs: []
          })
        },
        reasonFragment: '出错'
      }
    ]
    for (const testCase of cases) {
      const store = newStore()
      const projectId = newProject(store, `交接B2-${testCase.name}`)
      seedOldSession(store, projectId, 'cli_dsh')
      const fx = makePort(store, projectId, { reply: '{"reply":"照常完成"}', ...testCase.config })

      const result = await runBotTurn(turnInput(store, fx.port, projectId))
      expect(result.data).toEqual({ reply: '照常完成' })

      // 新引擎的回合照常打开与发送
      expect(fx.events).toContain('open:cli_zcode')
      expect(fx.sends.some((send) => send.options?.phase === 'interpret')).toBe(true)

      // 仍是一条摘要行，来源行写明原因，generatedBy 是宿主
      const rows = summaryRows(store, projectId)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.generatedBy).toBe('tk-money 宿主')
      expect(rows[0]!.text).toContain('宿主按库内记录拼装')
      expect(rows[0]!.text).toContain(testCase.reasonFragment)
      // 审计 source = host 且有 failureReason
      const audits = handoffAudits(store, projectId)
      expect(audits).toHaveLength(1)
      const meta = JSON.parse(audits[0]!.metadataJson) as { source?: string; failureReason?: string }
      expect(meta.source).toBe('host')
      expect(meta.failureReason).toContain(testCase.reasonFragment)
    }
  })

  it('B3 botSummarize = false：不发 summarize，宿主兜底，原因写明设置已关闭', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接B3')
    store.updateAppSettings({ botSummarize: false })
    seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

    expect(summarizeSends(fx.sends)).toHaveLength(0)
    expect(fx.events).toContain('open:cli_zcode')
    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.generatedBy).toBe('tk-money 宿主')
    expect(rows[0]!.text).toContain('设置已关闭')
    const meta = JSON.parse(handoffAudits(store, projectId)[0]!.metadataJson) as {
      source?: string
      failureReason?: string
    }
    expect(meta.source).toBe('host')
    expect(meta.failureReason).toContain('设置已关闭')
  })

  it('B4 旧会话 failed 或在回合中：不发 summarize，宿主兜底', async () => {
    // failed 记录
    const failedStore = newStore()
    const failedProjectId = newProject(failedStore, '交接B4-failed')
    seedOldSession(failedStore, failedProjectId, 'cli_dsh', { status: 'failed' })
    const failedFx = makePort(failedStore, failedProjectId, { reply: '{"reply":"回复"}' })
    await runBotTurn(turnInput(failedStore, failedFx.port, failedProjectId))
    expect(summarizeSends(failedFx.sends)).toHaveLength(0)
    expect(summaryRows(failedStore, failedProjectId)).toHaveLength(1)
    expect(summaryRows(failedStore, failedProjectId)[0]!.generatedBy).toBe('tk-money 宿主')
    expect(summaryRows(failedStore, failedProjectId)[0]!.text).toContain('旧会话状态不可用（failed）')

    // 在回合中（hasActiveTurn 返回 true）
    const busyStore = newStore()
    const busyProjectId = newProject(busyStore, '交接B4-busy')
    const busyRowId = seedOldSession(busyStore, busyProjectId, 'cli_dsh')
    const busyFx = makePort(busyStore, busyProjectId, {
      reply: '{"reply":"回复"}',
      busySessionIds: [busyRowId]
    })
    await runBotTurn(turnInput(busyStore, busyFx.port, busyProjectId))
    expect(summarizeSends(busyFx.sends)).toHaveLength(0)
    expect(summaryRows(busyStore, busyProjectId)).toHaveLength(1)
    expect(summaryRows(busyStore, busyProjectId)[0]!.text).toContain('旧会话正在回合中')
    const meta = JSON.parse(handoffAudits(busyStore, busyProjectId)[0]!.metadataJson) as {
      failureReason?: string
    }
    expect(meta.failureReason).toBe('旧会话正在回合中')
  })

  it('B5 解析：缺键 / 多出键 / 值为 null 都能渲染，空段写明没有记录；超限按 §5 截断', () => {
    const store = newStore()
    const projectId = newProject(store, '交接B5')

    // 缺键 + 值为 null + 多出的键
    const sections = parseManagerHandoffSummary(
      JSON.stringify({ intent: '只给了主要要求', decisions: null, unknownKey: '多出的键' })
    )
    const doc = renderManagerHandoffDocument({
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      sections,
      store,
      projectId,
      turnAudience: 'team'
    })
    expect(doc).toContain('【CEO 的主要要求】只给了主要要求')
    expect(doc).toContain('【CEO 已做的决定】\n- （无）')
    expect(doc).toContain('【被 CEO 否定的做法】\n- （无）')
    expect(doc).toContain('【建议的下一步】（本段没有记录）')

    // null 单值 + 有一条列表：空单值写（本段没有记录），列表正常渲染
    const withNull = parseManagerHandoffSummary(JSON.stringify({ intent: null, decisions: ['唯一决定'] }))
    const nullDoc = renderManagerHandoffDocument({
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      sections: withNull,
      store,
      projectId,
      turnAudience: 'team'
    })
    expect(nullDoc).toContain('【CEO 的主要要求】（本段没有记录）')
    expect(nullDoc).toContain('- 唯一决定')

    // 截断：单值 300 字、列表每段 6 条、每条 160 字
    const longIntent = '长'.repeat(320)
    const items = Array.from({ length: 8 }, (_, i) => `决定${i}：${'细'.repeat(180)}`)
    const longDoc = renderManagerHandoffDocument({
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      sections: { ...emptySections(), intent: longIntent, decisions: items },
      store,
      projectId,
      turnAudience: 'team'
    })
    expect(longDoc).toContain(`【CEO 的主要要求】${'长'.repeat(299)}…`)
    expect(longDoc).not.toContain('长'.repeat(300))
    expect(longDoc).toContain('- 决定5：')
    expect(longDoc).not.toContain('- 决定6：')
    // 每条截到 160 字（159 字 + …）：前缀「决定0：」占 4 字，剩 155 个「细」
    expect(longDoc).toContain(`- 决定0：${'细'.repeat(155)}…`)
    expect(longDoc).not.toContain('细'.repeat(180))
  })

  it('B6 兜底摘要在没有任何未决事项时不输出对应行', () => {
    const store = newStore()
    const projectId = newProject(store, '交接B6')
    const doc = renderManagerHandoffDocument({
      fromRuntimeId: 'cli_dsh',
      toRuntimeId: 'cli_zcode',
      sections: null,
      failureReason: '摘要设置已关闭',
      store,
      projectId,
      turnAudience: 'team'
    })
    expect(doc).toContain('【管家引擎交接】cli_dsh → cli_zcode')
    expect(doc).toContain('宿主按库内记录拼装')
    // 宿主补充段标题保留（spec §4.3：两种来源都在文末追加），但数量为 0 的行不写
    expect(doc).toContain('【宿主补充：当前项目状态】')
    expect(doc).not.toContain('待你处理')
    expect(doc).not.toContain('进行中')
    expect(doc).not.toContain('待审批')
    expect(doc).not.toContain('【最近结论与决定】')
  })
})

/** 八段全空的形状（渲染截断用例的底稿） */
function emptySections(): ManagerHandoffSections {
  return {
    intent: '',
    decisions: [],
    rejected: [],
    progress: [],
    inProgress: [],
    pending: [],
    nextStep: '',
    refs: []
  }
}

// ==================== C. 受众 ====================

describe('交接摘要的受众（spec §7 C）', () => {
  it('C1 team 回合：摘要行 audience = team，文本不含待审批的标题', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接C1')
    seedOldSession(store, projectId, 'cli_dsh')
    seedNeedsYouTask(store, projectId, 'TOY-SQ-001 快复刻 + 剪映草稿')
    seedPendingApproval(store, projectId, '待确认发布：猫咪捏捏乐挂车片 #1')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.audience).toBe('team')
    expect(rows[0]!.text).toContain('【宿主补充：当前项目状态】')
    expect(rows[0]!.text).toContain('- 待你处理 1 项：TOY-SQ-001 快复刻 + 剪映草稿')
    expect(rows[0]!.text).not.toContain('待确认发布')
    const meta = JSON.parse(handoffAudits(store, projectId)[0]!.metadataJson) as {
      contextKey?: string
    }
    expect(meta.contextKey).toBe('orchestrator:main_chat')
  })

  it('C2 control 回合：audience = control，含待审批标题', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接C2')
    seedOldSession(store, projectId, 'cli_dsh', { contextKey: orchestratorContextKey('control') })
    seedPendingApproval(store, projectId, '待确认发布：猫咪捏捏乐挂车片 #2')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(
      turnInput(store, fx.port, projectId, { turnAudience: 'control' })
    )

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.audience).toBe('control')
    expect(rows[0]!.text).toContain('- 待审批 1 项：待确认发布：猫咪捏捏乐挂车片 #2')
    const meta = JSON.parse(handoffAudits(store, projectId)[0]!.metadataJson) as {
      contextKey?: string
    }
    expect(meta.contextKey).toBe('orchestrator:control')
  })

  it('C3 库里有 private 受众的管家文本时，team 回合的兜底摘要不含它的内容', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接C3')
    store.updateAppSettings({ botSummarize: false })
    seedOldSession(store, projectId, 'cli_dsh')
    appendBotText(store, projectId, '团队的公开结论：三条短片全部剪完')
    appendBotText(store, projectId, '私密记录：预算可以再加两百', undefined, null, 'private')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.audience).toBe('team')
    expect(rows[0]!.text).toContain('三条短片全部剪完')
    expect(rows[0]!.text).not.toContain('预算可以再加两百')
  })

  it('C4 兜底摘要只取管家的话：CEO 自己刚发的消息不进「最近结论与决定」', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接C4')
    store.updateAppSettings({ botSummarize: false })
    seedOldSession(store, projectId, 'cli_dsh')
    appendBotText(store, projectId, '结论：日预算先压到 $80，封面等 CEO 定')
    // 真实流程里 CEO 的这条消息在回合开始前就已落库（sendCore 先追加用户消息，再做理解）
    appendUserMessage(store, projectId, '我刚定的预算上限是多少？', 'team')
    const fx = makePort(store, projectId, { reply: '{"reply":"回复"}' })

    await runBotTurn(turnInput(store, fx.port, projectId))

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text).toContain('【最近结论与决定】\n- 结论：日预算先压到 $80，封面等 CEO 定')
    expect(rows[0]!.text).not.toContain('我刚定的预算上限是多少？')
  })
})

// ==================== D. 消费 ====================

describe('交接摘要的消费（spec §7 D）', () => {
  const CONVERSATION_REPLY = '{"intent":"chat","reply":"好的，收到","goalText":null,"control":null}'

  it('D1 对话理解首回合整篇带入交接摘要（超 300 字不截断），第二回合不再带', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接D1')
    seedOldSession(store, projectId, 'cli_mcode')
    // 摘要远超 300 字（最近对话摘录的单条截断上限），断言全文完整出现
    const longIntent = 'CEO 要求把解压玩具店铺的三条挂车短片在本周内发布，并要求每天晚上八点前汇报投放数据和库存变化情况'
    const summarizeReply = JSON.stringify({
      intent: longIntent,
      decisions: ['CEO 决定日预算先压到 $80', 'CEO 决定先不发 YouTube'],
      rejected: ['CEO 否定了用 AI 口播的做法'],
      progress: ['竞品拆解报告已交付', '三条素材已粗剪'],
      inProgress: ['TOY-SQ-001 的剪映草稿还在剪辑'],
      pending: ['还在等 CEO 选定封面方案', '还在等仓库确认发货时间'],
      nextStep: '先确认封面方案，再提测发布，最后回到投放数据复盘',
      refs: ['TOY-SQ-001、brief-v2.md、竞品拆解-v1.pdf']
    })
    const fx = makePort(store, projectId, { reply: CONVERSATION_REPLY, summarizeReply })
    const binding = bindingFor('cli_dsh')

    const first = await interpretWithRuntime(store, projectId, binding, '在吗', { sessions: fx.port })
    expect(first.intent).toBe('chat')

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    const summaryText = rows[0]!.text
    expect(summaryText.length).toBeGreaterThan(300)
    const firstPrompt = fx.sends.find((send) => send.options?.phase === 'interpret')!.text
    expect(firstPrompt).toContain('【上一段对话的摘要】')
    expect(firstPrompt).toContain(summaryText)
    expect(firstPrompt).toContain(longIntent)

    // 同一条原生会话的第二回合不再带摘要
    const sendsBefore = fx.sends.length
    await interpretWithRuntime(store, projectId, binding, '继续', { sessions: fx.port })
    const secondSend = fx.sends[sendsBefore]!
    expect(secondSend.options?.phase).toBe('interpret')
    expect(secondSend.sessionId).toBe(fx.sends[sendsBefore - 1]!.sessionId)
    expect(secondSend.text).not.toContain('【上一段对话的摘要】')
    expect(secondSend.text).not.toContain('【管家引擎交接】')
    // 第二回合也不再交接
    expect(summaryRows(store, projectId)).toHaveLength(1)
    expect(handoffAudits(store, projectId)).toHaveLength(1)
  })

  it('D2 Manager 会话路径：首回合带摘要段、第二回合不带；格式修复那次与现在一致', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接D2')
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    updateManagerSettings(store, projectId, { enabled: true })
    seedOldSession(store, projectId, 'cli_dsh')
    const fx = makePort(store, projectId, { reply: '{"reply":"会话路径回复"}' })
    const runner = createManagerTurnRunner({ store, dataDir: makeTempDir('handoff-d2-'), sessions: fx.port })

    const first = await runner.run({ projectId, text: '在吗', binding: bindingFor('cli_codex') })
    expect(first.result.reply).toBe('会话路径回复')
    expect(summarizeSends(fx.sends)).toHaveLength(1)
    const firstPrompt = fx.sends.find((send) => send.options?.phase === 'interpret')!.text
    expect(firstPrompt).toContain('【上一段对话的摘要】')
    expect(firstPrompt).toContain(summaryRows(store, projectId)[0]!.text)

    // 同一条原生会话的第二回合：不再交接、不再带摘要
    const interpretSendCount = fx.sends.filter((send) => send.options?.phase === 'interpret').length
    await runner.run({ projectId, text: '继续', binding: bindingFor('cli_codex') })
    const interpretSends = fx.sends.filter((send) => send.options?.phase === 'interpret')
    expect(interpretSends).toHaveLength(interpretSendCount + 1)
    expect(interpretSends.at(-1)!.text).not.toContain('【上一段对话的摘要】')
    expect(interpretSends.at(-1)!.text).not.toContain('【管家引擎交接】')
    expect(summaryRows(store, projectId)).toHaveLength(1)

    // 格式修复那次发的文本与现在一致：沿用原提示词，不追加摘要
    const repairStore = newStore()
    const repairProjectId = newProject(repairStore, '交接D2-修复')
    allowFreeManagerRuntime(repairStore, repairProjectId, 'cli_codex')
    updateManagerSettings(repairStore, repairProjectId, { enabled: true })
    seedOldSession(repairStore, repairProjectId, 'cli_dsh')
    const repairFx = makePort(repairStore, repairProjectId, {
      reply: '{"reply":"修好了"}',
      summarizeReply: HANDOFF_REPLY_JSON
    })
    let calls = 0
    const originalSend = repairFx.port.send
    const scriptedPort: BotTurnSessionPort = {
      ...repairFx.port,
      send: async (sessionId, text, options) => {
        calls += 1
        if (options?.phase === 'interpret' && calls === 2) {
          // 第一次模型调用返回不合格输出，触发 Manager 的格式修复循环
          return { stopReason: 'end_turn', text: '不是 JSON', usage: null }
        }
        return originalSend(sessionId, text, options)
      }
    }
    const scriptedRunner = createManagerTurnRunner({
      store: repairStore,
      dataDir: makeTempDir('handoff-d2-repair2-'),
      sessions: scriptedPort
    })
    const repaired = await scriptedRunner.run({ projectId: repairProjectId, text: '在吗', binding: bindingFor('cli_codex') })
    expect(repaired.result.reply).toBe('修好了')
    const repairSend = repairFx.sends.find((send) => send.text.includes('格式修复'))!
    expect(repairSend.sessionId).toBe(repairFx.sends[1]!.sessionId)
    expect(repairSend.text).not.toContain('【上一段对话的摘要】')
    expect(repairSend.text).not.toContain('【管家引擎交接】')
  })

  it('D3 交接摘要不进 collectRecentWindow（与其它摘要行一致）', () => {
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

  it('D4 一次性调用路径（cliRunnerOverride）不交接，提示词与既有装配逐字相同', async () => {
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

    // 先按当前装配规则建出期望提示词（第 1 次调用没有历史，renderHistory 为空被过滤）
    const bundle = buildManagerPrompt({ store, projectId, text: '分析一下' })
    const expectedPrompt = [
      bundle.prompt,
      '【本回合第 1 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。'
    ].join('\n\n')

    const { result } = await runner.run({ projectId, text: '分析一下', binding: bindingFor('cli_codex') })
    expect(result.reply).toBe('一次性路径回复')
    expect(captured).toHaveLength(1)
    expect(captured[0]).toBe(expectedPrompt)
    expect(captured[0]).not.toContain('【管家引擎交接】')
    // 一次性路径不交接：没有摘要行、没有审计
    expect(summaryRows(store, projectId)).toHaveLength(0)
    expect(handoffAudits(store, projectId)).toHaveLength(0)
  })
})

// ==================== E. 记忆常驻 ====================

describe('交接摘要与项目记忆常驻（spec §7 E）', () => {
  it('E1 带交接摘要的首回合提示词里项目记忆段仍在；摘要超 2000 字时摘录仍带满 20 条', async () => {
    const store = newStore()
    const projectId = newProject(store, '交接E1')
    store.createProjectMemory({ projectId, content: '这个客户不要用 AI 口播', source: 'ceo' })
    for (let i = 1; i <= 22; i++) {
      appendBotText(store, projectId, `摘录消息-${String(i).padStart(2, '0')}：项目里的一条历史对话`)
    }
    seedOldSession(store, projectId, 'cli_mcode')
    // 交接摘要远超 2000 字：八段撑满上限
    const giantSummarizeReply = JSON.stringify({
      intent: '长'.repeat(280),
      decisions: Array.from({ length: 6 }, (_, i) => `决定${i}：${'细'.repeat(150)}`),
      rejected: Array.from({ length: 6 }, (_, i) => `否定${i}：${'细'.repeat(150)}`),
      progress: Array.from({ length: 6 }, (_, i) => `进展${i}：${'细'.repeat(150)}`),
      inProgress: Array.from({ length: 6 }, (_, i) => `进行${i}：${'细'.repeat(150)}`),
      pending: Array.from({ length: 6 }, (_, i) => `待办${i}：${'细'.repeat(150)}`),
      nextStep: '长'.repeat(280),
      refs: Array.from({ length: 6 }, (_, i) => `引用${i}：${'细'.repeat(150)}`)
    })
    const fx = makePort(store, projectId, {
      reply: '{"intent":"chat","reply":"好的，收到","goalText":null,"control":null}',
      summarizeReply: giantSummarizeReply
    })

    const first = await interpretWithRuntime(store, projectId, bindingFor('cli_dsh'), '在吗', {
      sessions: fx.port
    })
    expect(first.intent).toBe('chat')

    const rows = summaryRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text.length).toBeGreaterThan(2000)
    const prompt = fx.sends.find((send) => send.options?.phase === 'interpret')!.text
    // 项目记忆段仍在
    expect(prompt).toContain('【CEO 交代和复盘确认的事】')
    expect(prompt).toContain('这个客户不要用 AI 口播')
    // 摘录仍带满下限 20 条（这里 22 条全部在场）
    for (let i = 1; i <= 22; i++) {
      expect(prompt).toContain(`摘录消息-${String(i).padStart(2, '0')}`)
    }
    // 摘要整篇在场
    expect(prompt).toContain(rows[0]!.text)
  })
})
