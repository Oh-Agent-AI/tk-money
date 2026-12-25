/**
 * 管家引擎切换的交接压缩（spec TK_MONEY_V1.5_MANAGER_HANDOFF_COMPACT_V0.1）。
 *
 * CEO 换掉管家引擎后，新引擎看不到旧引擎的原生会话。打开新运行时会话之前，
 * 让旧引擎按固定八段写一份交接摘要（一次真实调用，30 秒超时），落成一条
 * kind = 'summary' 的一等摘要记录 + 一条 manager.engine_handoff 审计边界记录；
 * 旧引擎不可用时宿主按库内记录兜底。摘要不是记忆（管家记忆 spec §6.3）：
 * 不写 project_memory，不改 MEMORY.md，需要长期保留的决定仍走 propose_memory。
 */
import { z } from 'zod'
import type { AgentSession, BotMessage, RuntimeProviderId } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import type { SqlRow } from '../db/store-shared'
import { listSessionMemberBindings } from '../db/team-contexts'
import { extractJsonValue } from '../runtime/cli-runner'
import {
  buildConversationContext,
  listReadableProjectBotMessages,
  renderRecentAsText
} from './context'
import { runtimeDisplayName } from './conversation'
import { appendBotMessage } from './messages'
import { SUMMARY_TIMEOUT_MS, summarizeFailureReason } from './summary'
import type { BotTurnSessionPort } from './turn'
import { orchestratorContextKey, type MessageAudience } from '../../shared/orchestrator-audience'

// ==================== 检测（spec §4.2） ====================

/** 审计里的幂等键是（旧会话 id，目标运行时）：审计被清理后会再交接一次，除此之外不重试 */
const HANDOFF_AUDIT_ACTION = 'manager.engine_handoff'
const HANDOFF_TITLE = '【管家引擎交接】'
const HANDOFF_INTENT_MAX_CHARS = 300
const HANDOFF_LIST_MAX_ITEMS = 6
const HANDOFF_ITEM_MAX_CHARS = 160
/** 兜底摘要沿用 88bc387 的口径：最近 3 条管家文本各 120 字，但只取本回合受众可读的行 */
const HANDOFF_FALLBACK_SNIPPETS = 3
const HANDOFF_FALLBACK_SNIPPET_CHARS = 120
/** 兜底摘录按固定页宽从新往旧翻页，直到凑够条数或历史见底 */
const HANDOFF_FALLBACK_PAGE_SIZE = 50
const HOST_FALLBACK_GENERATED_BY = 'tk-money 宿主'
const NO_RECORD_SINGLE = '（本段没有记录）'
const NO_RECORD_LIST = '- （无）'

export interface ManagerHandoffDetection {
  /** 上一任引擎的会话记录（bot / interactive / coordinator、未绑定成员、同上下文的最近一条） */
  session: Pick<AgentSession, 'id' | 'runtimeId' | 'nativeSessionId' | 'status' | 'modelOverride'>
  fromRuntimeId: RuntimeProviderId
}

/**
 * 判定是否需要引擎交接（spec §4.2）：同上下文最近一条管家会话，运行时不同、
 * 没有交接过（旧会话 id → 目标运行时）、且带原生会话 id 才交接。
 * 没有原生会话 id 时不交接（连兜底也不做）：那台引擎从没跑起来过，没有东西可交。
 */
export function detectManagerEngineHandoff(
  store: AdeStore,
  projectId: string,
  toRuntimeId: string,
  contextKey: string
): ManagerHandoffDetection | null {
  const bindings = listSessionMemberBindings(store, projectId)
  const latest = store
    .listAgentSessions(projectId)
    .find(
      (session) =>
        session.surface === 'bot' &&
        session.purpose === 'interactive' &&
        session.agentRole === 'coordinator' &&
        bindings.get(session.id)?.memberId == null &&
        (bindings.get(session.id)?.contextKey ?? null) === contextKey
    )
  if (!latest) return null
  if (latest.runtimeId === toRuntimeId) return null
  if (hasHandoffAuditRecord(store, projectId, latest.id, toRuntimeId)) return null
  const nativeSessionId = latest.nativeSessionId?.trim() ?? ''
  if (!nativeSessionId) return null
  return {
    session: {
      id: latest.id,
      runtimeId: latest.runtimeId,
      nativeSessionId,
      status: latest.status,
      modelOverride: latest.modelOverride
    },
    fromRuntimeId: latest.runtimeId
  }
}

/** 直接按（项目，动作）查审计并解析 metadata：不用带条数上限的列表扫描 */
function hasHandoffAuditRecord(
  store: AdeStore,
  projectId: string,
  fromSessionId: string,
  toRuntimeId: string
): boolean {
  let rows: SqlRow[]
  try {
    rows = store.db
      .prepare('SELECT metadata_json FROM audit_logs WHERE project_id = ? AND action = ?')
      .all(projectId, HANDOFF_AUDIT_ACTION) as SqlRow[]
  } catch {
    // 审计表读不了按「没交接过」处理：最多多付一次旧引擎调用，不挡回合
    return false
  }
  return rows.some((row) => {
    try {
      const meta = JSON.parse(String(row.metadata_json ?? '{}')) as {
        fromSessionId?: unknown
        toRuntimeId?: unknown
      }
      return meta.fromSessionId === fromSessionId && meta.toRuntimeId === toRuntimeId
    } catch {
      return false
    }
  })
}

// ==================== 请求与解析（spec §4.3 / §5） ====================

/** 交接请求的超时与失败短语复用换会话摘要的口径（spec §4.3） */
export const MANAGER_HANDOFF_TIMEOUT_MS = SUMMARY_TIMEOUT_MS

/** 交接请求文本（spec §5）：旧引擎只写摘要，不调工具 */
const HANDOFF_REQUEST_TEXT = [
  '你要卸任本项目经理了：CEO 把管家换成了另一个 Agent，它看不到你的原生会话。请把到目前为止的工作整理成一份交接摘要，交给接手的 Agent。',
  '依据：你在这段会话里知道的事，以及下面附的「最近的对话」和「上一段摘要」（如有）。',
  '要求：',
  '1. 只写对话里真实发生的事，不推测、不编造。CEO 说的话才算决定；你自己的建议写成建议。',
  '2. 逐条写，一条一句话；提到任务、产物或文件时带上名称或编号。',
  '3. decisions、pending、nextStep 三项必须给出；确实没有就写空数组或空字符串。',
  '4. 不要调用任何工具。全文 800 字以内。',
  '只返回一个 JSON 对象，不要输出任何其他内容：',
  '{ "intent": "CEO 的主要要求与意图", "decisions": ["CEO 已做的决定"], "rejected": ["你提过、被 CEO 否定的做法"], "progress": ["已完成的事与结论"], "inProgress": ["进行中的事与当前状态"], "pending": ["未决事项：待办、还在等 CEO 回答的问题、待审批"], "nextStep": "建议接手后先做的事", "refs": ["接手的人需要知道的文件、产物与任务"] }'
].join('\n')

/** 输出结构（spec §5）：八个键全部列在 required 里；zod 侧宽松（nullish），缺键当作空 */
const HANDOFF_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'decisions', 'rejected', 'progress', 'inProgress', 'pending', 'nextStep', 'refs'],
  properties: {
    intent: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
    rejected: { type: 'array', items: { type: 'string' } },
    progress: { type: 'array', items: { type: 'string' } },
    inProgress: { type: 'array', items: { type: 'string' } },
    pending: { type: 'array', items: { type: 'string' } },
    nextStep: { type: 'string' },
    refs: { type: 'array', items: { type: 'string' } }
  }
}

const HandoffCliSchema = z.object({
  intent: z.string().nullish(),
  decisions: z.array(z.string()).nullish(),
  rejected: z.array(z.string()).nullish(),
  progress: z.array(z.string()).nullish(),
  inProgress: z.array(z.string()).nullish(),
  pending: z.array(z.string()).nullish(),
  nextStep: z.string().nullish(),
  refs: z.array(z.string()).nullish()
})

/** 八段摘要的结构化形状：字符串列表里的空串过滤掉，渲染时不再特判 */
export interface ManagerHandoffSections {
  intent: string
  decisions: string[]
  rejected: string[]
  progress: string[]
  inProgress: string[]
  pending: string[]
  nextStep: string
  refs: string[]
}

function cleanList(items: Array<string> | null | undefined): string[] {
  return (items ?? []).map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * 解析旧引擎的交接回复（spec §4.3）：extractJsonValue 后过宽松 zod。
 * 八段全空算失败（抛错，由调用方转宿主兜底）；不做格式修复，不重试。
 * 纯函数，用例直接调用。
 */
export function parseManagerHandoffSummary(rawText: string): ManagerHandoffSections {
  const payload = extractJsonValue(rawText)
  const parsed = HandoffCliSchema.parse(payload)
  const sections: ManagerHandoffSections = {
    intent: (parsed.intent ?? '').trim(),
    decisions: cleanList(parsed.decisions),
    rejected: cleanList(parsed.rejected),
    progress: cleanList(parsed.progress),
    inProgress: cleanList(parsed.inProgress),
    pending: cleanList(parsed.pending),
    nextStep: (parsed.nextStep ?? '').trim(),
    refs: cleanList(parsed.refs)
  }
  const allEmpty =
    sections.intent === '' &&
    sections.nextStep === '' &&
    sections.decisions.length === 0 &&
    sections.rejected.length === 0 &&
    sections.progress.length === 0 &&
    sections.inProgress.length === 0 &&
    sections.pending.length === 0 &&
    sections.refs.length === 0
  if (allEmpty) {
    throw new Error('manager handoff summary is empty')
  }
  return sections
}

// ==================== 渲染（spec §5） ====================

/** 超限截断并加「…」（省略号算在限内），与换会话摘要的截法一致 */
function clampChars(text: string, limit: number): string {
  const trimmed = text.trim()
  const chars = [...trimmed]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : trimmed
}

function clampList(items: string[]): string[] {
  return items.slice(0, HANDOFF_LIST_MAX_ITEMS).map((item) => clampChars(item, HANDOFF_ITEM_MAX_CHARS))
}

/** 列表段：空列表写（无），条数与每条长度按 spec §5 截断 */
function renderListSection(title: string, items: string[]): string[] {
  const lines = [title]
  const clamped = clampList(items)
  if (clamped.length === 0) {
    lines.push(NO_RECORD_LIST)
  } else {
    for (const item of clamped) lines.push(`- ${item}`)
  }
  return lines
}

export interface RenderManagerHandoffDocumentInput {
  fromRuntimeId: string
  toRuntimeId: string
  /** 旧引擎解析出的八段；null = 宿主兜底（按库内记录拼装） */
  sections: ManagerHandoffSections | null
  /** 旧引擎回复的模型名；来源行的「上一任管家（…）」用它显示 */
  modelUsed?: string | null
  /** 宿主兜底时的失败原因（写进来源行与审计） */
  failureReason?: string
  /** 宿主补充段与兜底摘录按项目现状现取 */
  store: AdeStore
  projectId: string
  /** 本回合受众：摘录按它过滤，待审批只在 control / private 列出 */
  turnAudience: MessageAudience
}

/**
 * 渲染交接文档（spec §5）：标题行保持首行原样；两种来源都在文末追加宿主补充段，
 * 数量为 0 的行不写。纯渲染，用例直接调用。
 */
export function renderManagerHandoffDocument(input: RenderManagerHandoffDocumentInput): string {
  const lines: string[] = [`${HANDOFF_TITLE}${input.fromRuntimeId} → ${input.toRuntimeId}`]

  if (input.sections) {
    lines.push(
      `由上一任管家（${runtimeDisplayName(input.fromRuntimeId as RuntimeProviderId, input.modelUsed)}）整理，供接手的 Agent 参考；事实以项目上下文为准。`
    )
    lines.push(
      `【CEO 的主要要求】${input.sections.intent ? clampChars(input.sections.intent, HANDOFF_INTENT_MAX_CHARS) : NO_RECORD_SINGLE}`
    )
    lines.push(...renderListSection('【CEO 已做的决定】', input.sections.decisions))
    lines.push(...renderListSection('【被 CEO 否定的做法】', input.sections.rejected))
    lines.push(...renderListSection('【已完成的事与结论】', input.sections.progress))
    lines.push(...renderListSection('【进行中】', input.sections.inProgress))
    lines.push(...renderListSection('【未决事项】', input.sections.pending))
    lines.push(
      `【建议的下一步】${input.sections.nextStep ? clampChars(input.sections.nextStep, HANDOFF_INTENT_MAX_CHARS) : NO_RECORD_SINGLE}`
    )
    lines.push(...renderListSection('【需要知道的文件、产物与任务】', input.sections.refs))
  } else {
    const reason = input.failureReason?.trim() || '出错'
    lines.push(
      `上一任管家（${input.fromRuntimeId}）的引擎这次不可用（${reason}），以下由 tk-money 宿主按库内记录拼装；事实以项目上下文为准。`
    )
    const recentTexts = latestReadableManagerTexts(input.store, input.projectId, input.turnAudience, HANDOFF_FALLBACK_SNIPPETS)
    if (recentTexts.length > 0) {
      lines.push('【最近结论与决定】')
      for (const message of recentTexts) {
        lines.push(`- ${clampChars(message.text.replace(/\r?\n+/g, ' '), HANDOFF_FALLBACK_SNIPPET_CHARS)}`)
      }
    }
  }

  lines.push(...renderHostSupplement(input.store, input.projectId, input.turnAudience))
  return lines.join('\n')
}

/** 兜底摘录：本回合受众可读的最近几条管家文本，从新往旧翻页凑够条数（spec §4.3 的受众口径） */
function latestReadableManagerTexts(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience,
  count: number
): BotMessage[] {
  const found: BotMessage[] = []
  let scanned = 0
  while (found.length < count) {
    const page = listReadableProjectBotMessages(store, projectId, turnAudience, HANDOFF_FALLBACK_PAGE_SIZE, scanned)
    if (page.length === 0) break
    for (let i = page.length - 1; i >= 0 && found.length < count; i--) {
      const message = page[i]
      // 只取管家的话：回合开始前 CEO 的新消息已经在库里，它不是「结论与决定」
      if (message.kind === 'text' && message.role === 'bot' && message.text.trim()) found.push(message)
    }
    scanned += page.length
  }
  return found
}

/**
 * 宿主补充段（spec §4.3 / §5）：待你处理（needs_you / failed / review）、进行中（running）；
 * 待审批只在回合受众是 control 或 private 时列出（D-1：公开回合不带待审批明细）。
 * 数量为 0 的行不写；段标题两种来源都在文末保留（spec §4.3：都在文末追加当前项目状态）。
 */
function renderHostSupplement(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience
): string[] {
  const lines: string[] = []
  const tasks = store.listTasks(projectId)
  const needsYou = tasks.filter(
    (task) => task.status === 'needs_you' || task.status === 'failed' || task.status === 'review'
  )
  if (needsYou.length > 0) {
    lines.push(`- 待你处理 ${needsYou.length} 项：${needsYou.map((task) => task.title).join('；')}`)
  }
  const running = tasks.filter((task) => task.status === 'running')
  if (running.length > 0) {
    lines.push(`- 进行中 ${running.length} 项：${running.map((task) => task.title).join('；')}`)
  }
  if (turnAudience === 'control' || turnAudience === 'private') {
    const pendingApprovals = store
      .listApprovals(projectId)
      .filter((approval) => approval.status === 'pending')
    if (pendingApprovals.length > 0) {
      lines.push(`- 待审批 ${pendingApprovals.length} 项：${pendingApprovals.map((approval) => approval.title).join('；')}`)
    }
  }
  if (lines.length === 0) return ['【宿主补充：当前项目状态】']
  return ['【宿主补充：当前项目状态】', ...lines]
}

// ==================== 交接入口（spec §4.1 / §4.4） ====================

export interface HandoffManagerEngineInput {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  /** 本回合即将打开的运行时 */
  toRuntimeId: string
  /** 本回合受众：上下文键、摘要行受众、摘录过滤都按它取 */
  turnAudience: MessageAudience
}

export interface ManagerEngineHandoffResult {
  fromRuntimeId: string
  toRuntimeId: string
  source: 'old_engine' | 'host'
  document: string
  botMessageId: string | null
}

/**
 * 换引擎后的交接（spec §4）：检测 → 旧引擎压缩（失败一律宿主兜底）→ 摘要行 + 审计。
 * 绝不抛出：请求失败、解析失败、写库失败都只影响摘要行本身，回合照常打开新会话。
 */
export async function handoffManagerEngine(
  input: HandoffManagerEngineInput
): Promise<ManagerEngineHandoffResult | null> {
  try {
    const contextKey = orchestratorContextKey(input.turnAudience)
    const detected = detectManagerEngineHandoff(input.store, input.projectId, input.toRuntimeId, contextKey)
    if (!detected) return null
    const fromSession = detected.session

    let sections: ManagerHandoffSections | null = null
    let modelUsed: string | null = null
    let failureReason: string
    if (!readBotSummarizeEnabled(input.store)) {
      failureReason = '摘要设置已关闭'
    } else if (fromSession.status !== 'active' && fromSession.status !== 'closed') {
      failureReason = `旧会话状态不可用（${fromSession.status}）`
    } else if (input.sessions.hasActiveTurn?.(fromSession.id) === true) {
      failureReason = '旧会话正在回合中'
    } else {
      try {
        const sendResult = await input.sessions.send(
          fromSession.id,
          buildHandoffRequestText(input.store, input.projectId, input.turnAudience),
          {
            timeoutMs: MANAGER_HANDOFF_TIMEOUT_MS,
            outputSchema: HANDOFF_JSON_SCHEMA,
            phase: 'summarize'
          }
        )
        const replyModel = sendResult.modelUsed?.trim()
        // 旧引擎没报模型名时退回旧会话记录上的模型覆盖，来源行与审计保持可归属
        modelUsed = replyModel ? replyModel : (fromSession.modelOverride ?? null)
        sections = parseManagerHandoffSummary(sendResult.text)
        failureReason = ''
      } catch (err) {
        failureReason = summarizeFailureReason(err)
      }
    }

    const source = sections ? 'old_engine' : 'host'
    const document = renderManagerHandoffDocument({
      fromRuntimeId: detected.fromRuntimeId,
      toRuntimeId: input.toRuntimeId,
      sections,
      modelUsed,
      failureReason: source === 'host' ? failureReason : undefined,
      store: input.store,
      projectId: input.projectId,
      turnAudience: input.turnAudience
    })

    // 摘要行只落 bot 行、不投影群聊（appendBotMessage 既有行为）；写不进库时审计里如实记 botMessageId = null
    let botMessageId: string | null = null
    try {
      const message = appendBotMessage(input.store, {
        projectId: input.projectId,
        kind: 'summary',
        text: document,
        generatedBy: sections
          ? runtimeDisplayName(detected.fromRuntimeId, modelUsed)
          : HOST_FALLBACK_GENERATED_BY,
        audience: input.turnAudience
      })
      botMessageId = message.id
    } catch {
      // 摘要行写不进库也不挡回合
    }

    // 审计是压缩边界记录，幂等键也在里面：摘要行写失败也要记，避免下一回合再付一次旧引擎调用
    try {
      input.store.recordActivity({
        projectId: input.projectId,
        actor: 'host',
        action: HANDOFF_AUDIT_ACTION,
        eventType: 'manager_engine_handoff',
        decision: 'allowed',
        reason: `管家引擎切换 ${detected.fromRuntimeId} → ${input.toRuntimeId}（${source === 'old_engine' ? '旧引擎压缩' : `宿主兜底：${failureReason}`}）`,
        metadata: {
          trigger: 'engine_switch',
          fromSessionId: fromSession.id,
          fromRuntimeId: detected.fromRuntimeId,
          toRuntimeId: input.toRuntimeId,
          contextKey,
          source,
          modelUsed,
          ...(source === 'host' ? { failureReason } : {}),
          botMessageId
        }
      })
    } catch {
      // 审计写不进库也不挡回合（下次可能再交接一次，可接受）
      return null
    }

    return {
      fromRuntimeId: detected.fromRuntimeId,
      toRuntimeId: input.toRuntimeId,
      source,
      document,
      botMessageId
    }
  } catch {
    // 交接绝不影响回合
    return null
  }
}

/** 读交接开关（沿用换会话摘要的 botSummarize）；读不到按默认（开）继续 */
function readBotSummarizeEnabled(store: AdeStore): boolean {
  try {
    return store.getAppSettings().botSummarize
  } catch {
    return true
  }
}

/** 组装发给旧引擎的请求文本：固定要求 + 本回合可读的最近对话摘录与上一段摘要（spec §4.3） */
function buildHandoffRequestText(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience
): string {
  const ctx = buildConversationContext(store, projectId, { recent: 'excerpt', turnAudience })
  return `${HANDOFF_REQUEST_TEXT}\n${renderRecentAsText(ctx)}`
}
