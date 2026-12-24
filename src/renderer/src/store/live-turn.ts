import type {
  AgentSessionEventRecord,
  AgentSessionPhase,
  AgentSessionStage,
  AgentSessionStatusRecord
} from '@shared/contracts'
import { hostToolLabelOf } from '@shared/ade-tool-labels'
import { REPAIRING_FORMAT_TEXT } from '@shared/bot-turn-copy'

/** 实时回合里的一条工具行；同一个 id 的后续事件只更新标题与状态 */
export interface LiveTurnTool {
  id: string
  /** Agent 实际报的原始标题；没有中文标签时直接显示它 */
  title: string
  /** 宿主工具的中文短标签（shared/ade-tool-labels）；标题里认不出工具名时为 null */
  label: string | null
  status: string
}

/**
 * Bot 对话的「实时回合」状态。一次用户消息对应一个 liveTurn：后端可能在
 * 同一会话里连续跑两个 prompt（先 interpret，需要出计划时再跑 plan），
 * 两个 prompt 之间没有显式的回合结束通知，所以 startedAt 记整个回合
 * （第一个 prompt 的提交时间），promptStartedAt 记当前 prompt。
 */
export interface LiveTurnState {
  sessionId: string
  projectId: string
  phase: AgentSessionPhase | null
  stage: AgentSessionStage
  /** 用户这条消息开始处理的时间（第一个 prompt 的提交时间） */
  startedAt: number
  /** 当前 prompt 开始的时间 */
  promptStartedAt: number
  /** 当前 prompt 累计的思考文字，超长时只保留末尾 */
  thought: string
  /** 当前 prompt 累计的模型回复原文（可能还是 JSON 的一半），超长时只保留开头 */
  text: string
  /** 当前 prompt 的工具行，最多保留最后几条 */
  tools: LiveTurnTool[]
  /** 当前 prompt 是不是格式修复回合（spec 5.3）：状态文案与 data-repair 据此区分 */
  repair: boolean
  /** 同一回合内恒定的流身份（streaming:<sessionId>:<startedAt>），不随内容增长变化 */
  streamKey?: string
  /** 记录级回合锚点：只记录，不因锚点变化丢弃正文；缺省视为旧数据/unknown */
  turnId?: string | null
  attemptId?: string | null
  attribution?: 'known' | 'unknown'
}

/** 思考文字的保留上限（字符数）：长回合的早期思考对界面没有价值，只留末尾 */
const THOUGHT_TAIL_LIMIT = 16 * 1024
/** 回复原文的保留上限（字符数）：保留开头，JSON 的 reply 字段通常在前面 */
const TEXT_HEAD_LIMIT = 64 * 1024
/** 工具行的保留上限：只展示最近几条，丢最旧的 */
const TOOLS_LIMIT = 12

/** status 记录带 stage 字段；事件记录没有，用这个区分两种记录 */
function isStatusRecord(
  record: AgentSessionEventRecord | AgentSessionStatusRecord
): record is AgentSessionStatusRecord {
  return 'stage' in record
}

function truncateTail(text: string, limit: number): string {
  return text.length > limit ? text.slice(text.length - limit) : text
}

function truncateHead(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text
}

interface LiveTurnRecordAnchor {
  turnId: string | null
  attemptId: string | null
  attribution: 'known' | 'unknown'
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** 只记录记录级锚点；字段完全缺省表示旧记录，不覆盖已有锚点 */
function anchorOfRecord(record: AgentSessionEventRecord | AgentSessionStatusRecord): LiveTurnRecordAnchor | null {
  const hasAny = record.turnId !== undefined || record.attemptId !== undefined || record.attribution !== undefined
  if (!hasAny) return null
  return {
    turnId: nonEmpty(record.turnId),
    attemptId: nonEmpty(record.attemptId),
    attribution: record.attribution === 'known' ? 'known' : 'unknown'
  }
}

function applyRecordAnchor(
  state: LiveTurnState,
  record: AgentSessionEventRecord | AgentSessionStatusRecord
): LiveTurnState {
  const anchor = anchorOfRecord(record)
  if (!anchor) return state
  if (
    (state.turnId ?? null) === anchor.turnId &&
    (state.attemptId ?? null) === anchor.attemptId &&
    (state.attribution ?? 'unknown') === anchor.attribution
  ) {
    return state
  }
  return { ...state, ...anchor }
}

function applyThought(state: LiveTurnState, payload: unknown): LiveTurnState {
  const text = (payload as { text?: unknown } | null)?.text
  if (typeof text !== 'string') return state
  return { ...state, thought: truncateTail(state.thought + text, THOUGHT_TAIL_LIMIT) }
}

function applyText(state: LiveTurnState, payload: unknown): LiveTurnState {
  const text = (payload as { text?: unknown } | null)?.text
  if (typeof text !== 'string') return state
  return { ...state, text: truncateHead(state.text + text, TEXT_HEAD_LIMIT) }
}

function applyTool(state: LiveTurnState, payload: unknown): LiveTurnState {
  const tool = payload as { id?: unknown; title?: unknown; status?: unknown; kind?: unknown } | null
  const id = typeof tool?.id === 'string' ? tool.id : ''
  if (!id) return state
  const title = typeof tool?.title === 'string' ? tool.title : '工具调用'
  const status = typeof tool?.status === 'string' ? tool.status : ''
  // 标签按标题里的宿主工具名匹配（各家 Agent 起的标题不一样）；认不出就显示原始标题
  const label = hostToolLabelOf({
    title: typeof tool?.title === 'string' ? tool.title : undefined,
    kind: typeof tool?.kind === 'string' ? tool.kind : undefined
  })
  const tools = [...state.tools]
  const index = tools.findIndex((item) => item.id === id)
  if (index >= 0) {
    tools[index] = { ...tools[index], title, label, status }
  } else {
    tools.push({ id, title, label, status })
  }
  return { ...state, tools: tools.length > TOOLS_LIMIT ? tools.slice(-TOOLS_LIMIT) : tools }
}

/**
 * 汇入一条 Agent 会话记录，返回下一个实时回合状态（不可变更新）。
 * 只处理 surface === 'bot' 的记录；面板会话原样返回，事件只认当前回合的会话。
 */
export function reduceLiveTurn(
  state: LiveTurnState | null,
  record: AgentSessionEventRecord | AgentSessionStatusRecord
): LiveTurnState | null {
  if (record.surface !== 'bot') return state

  if (isStatusRecord(record)) {
    // 换了会话（或当前没有回合）→ 开启一个新回合
    if (state === null || state.sessionId !== record.sessionId) {
      const anchor = anchorOfRecord(record)
      return {
        sessionId: record.sessionId,
        projectId: record.projectId,
        phase: record.phase,
        stage: record.stage,
        startedAt: record.at,
        promptStartedAt: record.at,
        thought: '',
        text: '',
        tools: [],
        repair: record.repair === true,
        streamKey: `streaming:${record.sessionId}:${record.at}`,
        turnId: anchor?.turnId ?? null,
        attemptId: anchor?.attemptId ?? null,
        attribution: anchor?.attribution ?? 'unknown'
      }
    }
    // 同一会话再次 submitted → 同一回合里的新 prompt：保留开始时间与项目，
    // 更新相位与阶段，清空当前 prompt 的思考与工具行
    if (record.stage === 'submitted') {
      const anchored = applyRecordAnchor(state, record)
      return {
        ...anchored,
        phase: record.phase,
        stage: record.stage,
        promptStartedAt: record.at,
        thought: '',
        text: '',
        tools: [],
        // 修复是同一回合里的又一个 prompt（spec 5.3）：thinking / 工具行照旧清空，
        // 只有 submitted 才重判 repair 标记
        repair: record.repair === true
      }
    }
    // thinking / writing 只推进相位与阶段；锚点变化只记录，不清空正文
    const anchored = applyRecordAnchor(state, record)
    return { ...anchored, phase: record.phase, stage: record.stage }
  }

  // 事件记录：不是当前回合会话的（含还没有回合时）一律忽略
  if (state === null || record.sessionId !== state.sessionId) return state
  // 记录级锚点只记录，不因锚点变化丢弃事件或清空正文
  const anchored = applyRecordAnchor(state, record)
  switch (record.event.type) {
    case 'thought':
      return applyThought(anchored, record.event.payload)
    case 'text':
      return applyText(anchored, record.event.payload)
    case 'tool':
      return applyTool(anchored, record.event.payload)
    // plan / usage / turn-end / user / permission / error 不进实时块
    default:
      return anchored
  }
}

const REPLY_KEY_PATTERN = /"reply"\s*:\s*/

/** 解码从 pos 开始的 JSON 字符串（流可能只到一半）；还没到字符串值时返回空串 */
function decodePartialJsonString(raw: string, pos: number): string {
  if (raw[pos] !== '"') return ''
  let out = ''
  for (let i = pos + 1; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '"') break
    if (ch !== '\\') {
      out += ch
      continue
    }
    i += 1
    if (i >= raw.length) break
    const esc = raw[i]
    if (esc === '"' || esc === '\\' || esc === '/') out += esc
    else if (esc === 'b') out += '\b'
    else if (esc === 'f') out += '\f'
    else if (esc === 'n') out += '\n'
    else if (esc === 'r') out += '\r'
    else if (esc === 't') out += '\t'
    else if (esc === 'u') {
      const hex = raw.slice(i + 1, i + 5)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break
      out += String.fromCharCode(parseInt(hex, 16))
      i += 4
    } else {
      out += esc
    }
  }
  return out
}

/**
 * 实时回合的文字预览：模型按约定输出 JSON 时，边生成边提取 reply 字符串里
 * 已经到达的部分；不是 JSON（动作回合的自然语言）就原样返回。JSON 还没写到
 * reply 的值时返回空串，避免把半截 JSON 标点画出来。
 */
export function liveTurnTextPreview(raw: string): string {
  if (!raw) return ''
  const trimmed = raw.trimStart()
  const replyMatch = REPLY_KEY_PATTERN.exec(raw)
  if (!trimmed.startsWith('{') && !replyMatch) return raw
  if (!replyMatch) return ''
  return decodePartialJsonString(raw, replyMatch.index + replyMatch[0].length)
}

/**
 * 阶段的界面文案；phase 为 null 按「回复」处理，summarize 是换会话前的整理（spec §5.4）。
 * repair 为真是 spec 5.3 的格式修复回合：submitted / thinking / writing 显示「正在让
 * Agent 修正格式」，summarize 相位的规则优先级不变。
 */
export function stageText(
  stage: AgentSessionStage,
  phase: AgentSessionPhase | null,
  repair = false
): string {
  if (stage === 'submitted') return repair ? REPAIRING_FORMAT_TEXT : '已提交'
  if (stage === 'thinking') return repair ? REPAIRING_FORMAT_TEXT : '思考中'
  if (phase === 'summarize') return '正在整理这段对话'
  if (stage === 'writing' && repair) return REPAIRING_FORMAT_TEXT
  return phase === 'plan' ? '正在制定计划' : '正在回复'
}

export function stageLabel(state: LiveTurnState): string {
  return stageText(state.stage, state.phase, state.repair)
}

/**
 * 实时块要不要渲染。这条 prompt 的回复已经落库（hiddenPromptAt 命中当前 prompt）时不渲染：
 * 落库正文是唯一权威，不能同时出现两份正文。实时回合状态本身保留，
 * 新 prompt 的 submitted 改写 promptStartedAt 之后自动恢复显示。
 */
export function shouldRenderLiveTurn(
  liveTurn: LiveTurnState | null,
  hiddenPromptAt: number | null
): liveTurn is LiveTurnState {
  return liveTurn !== null && liveTurn.promptStartedAt !== hiddenPromptAt
}
