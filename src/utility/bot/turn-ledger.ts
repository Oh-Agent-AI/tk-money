import type { AdeStore } from '../db/store'
import { nowIso } from '../db/store-shared'
import { promptContentHash } from '../executor/skill-prompt'

// ==================== 会话上下文台账（会话上下文注入规格 §4.2 / §5，期一） ====================
//
// 同一条原生会话里说明块只发一次：哪些块发过什么版本、对话发到了哪一条，记在这份台账里。
// 存 app_settings 的一个键，不写审计行、不升 schema（§4.2 / §14 第 1 项：审计行会进 CEO 的
// 审计抽屉，把真正的审计记录挤出去）。读不出（键不存在、不是合法 JSON、结构不对）按空台账
// 处理退回整包：台账丢了只会重发一次，方向是安全的（§0 不变量：不确定一律退回整包）。
// 只在送达（end_turn）与清账时写，一次 send 至多写一次；读是按键取一个值，不扫描。
// 依赖方向：turn.ts → 本模块；本模块不依赖 turn.ts（§10）。

export const SESSION_CONTEXT_LEDGER_KEY = 'session_context_ledger_v1'

/**
 * 期一进台账的说明块键（§4.1 的表）。conversation 是增量块，走 lastMessageId（§5.8），
 * 不按哈希记；平台规则与经营上下文、CEO 这条消息没有键，每次照发。
 */
export const LEDGER_BLOCK_KEYS = ['duty', 'skills', 'readToolCatalog', 'outputContract', 'payloadGuide', 'readGuide'] as const

export type LedgerBlockKey = (typeof LEDGER_BLOCK_KEYS)[number]

/** 期一说明块只走会话记录这条通道（§4.2：channel 期一恒为 transcript；期四才有引擎通道） */
export const LEDGER_CHANNEL_TRANSCRIPT = 'transcript'

/** 每个项目只留最近更新过的 20 条原生会话，其余在写入时丢掉（§4.2） */
export const LEDGER_MAX_SESSIONS_PER_PROJECT = 20

/** 省掉说明块时紧跟在平台规则之后的一行指引（§5.7）；一块都没省（新会话第一次发送）就不加 */
export const LEDGER_STANDING_GUIDE_LINE =
  '【常驻说明】管理技能、只读工具目录、输出约定、动作与查询说明，本会话此前已发且未变化，不再重复；以本会话此前那一份为准。'

/**
 * 回声的第二行（§4.3）：只在本次发送不带输出约定块时补——输出约定块自己发的时候，
 * 它的第一句就是这一行，不另加。这样新会话的第一次发送与基线逐字相同。
 */
export const LEDGER_ECHO_OUTPUT_LINE = '只返回一个 JSON 对象，不要输出任何其他内容。'

/**
 * 一段提示词（§5.1）：有说明块键的段按台账裁剪，没有键的原样保留。
 * 定义在本模块、由 turn.ts 转出，是为了让「按台账裁剪」保持纯函数且不反向依赖回合层。
 */
export interface BotPromptSegment {
  /** 说明块键；缺省表示本段不是按哈希去重的说明块（回声、回合块、历史段、调用序号等） */
  key?: string
  text: string
  /**
   * 对话段专用（§5.8）：本次发送的窗口里最新一条消息的 id。送达（end_turn）后由回合层
   * 记进台账，作为同一原生会话下一回合的增量起点；不带对话段的发送不给这个字段。
   */
  lastMessageId?: string
}

/** 一个说明块最近一次送达的记录（§4.2：blockKey → { contentHash, channel, chars }） */
export interface LedgerBlockRecord {
  contentHash: string
  channel: string
  chars: number
}

/** 一条原生会话的台账条目：各说明块的送达记录、对话增量起点、更新时间 */
export interface SessionLedgerEntry {
  blocks: Partial<Record<LedgerBlockKey, LedgerBlockRecord>>
  /** 已发到的最后一条 bot 消息 id（§5.8）；还没发过对话时为 null */
  lastMessageId: string | null
  updatedAt: string
}

/** 台账整体（§4.2）：项目 id → 会话记录 id → 原生会话 id → 条目 */
export type SessionContextLedgerValue = Record<
  string,
  Record<string, Record<string, SessionLedgerEntry>>
>

/** 一次发送待记的台账内容：本次带上的说明块与对话进度（§4.2：end_turn 才记） */
export interface SessionLedgerDelivery {
  blocks?: Partial<Record<LedgerBlockKey, LedgerBlockRecord>>
  lastMessageId?: string
}

export function isLedgerBlockKey(key: string | undefined): key is LedgerBlockKey {
  return typeof key === 'string' && (LEDGER_BLOCK_KEYS as readonly string[]).includes(key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBlockRecord(value: unknown): value is LedgerBlockRecord {
  if (!isPlainObject(value)) return false
  return (
    typeof value.contentHash === 'string' &&
    typeof value.channel === 'string' &&
    typeof value.chars === 'number'
  )
}

function isLedgerEntry(value: unknown): value is SessionLedgerEntry {
  if (!isPlainObject(value)) return false
  if (!isPlainObject(value.blocks)) return false
  for (const record of Object.values(value.blocks)) {
    if (!isBlockRecord(record)) return false
  }
  if (value.lastMessageId !== null && typeof value.lastMessageId !== 'string') return false
  return typeof value.updatedAt === 'string'
}

function isLedgerValue(value: unknown): value is SessionContextLedgerValue {
  if (!isPlainObject(value)) return false
  for (const project of Object.values(value)) {
    if (!isPlainObject(project)) return false
    for (const record of Object.values(project)) {
      if (!isPlainObject(record)) return false
      for (const entry of Object.values(record)) {
        if (!isLedgerEntry(entry)) return false
      }
    }
  }
  return true
}

function readLedgerJson(store: AdeStore): unknown {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(SESSION_CONTEXT_LEDGER_KEY) as { value?: unknown } | undefined
  if (!row || typeof row.value !== 'string') return null
  try {
    return JSON.parse(row.value)
  } catch {
    return null
  }
}

function writeLedgerJson(store: AdeStore, value: SessionContextLedgerValue): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(SESSION_CONTEXT_LEDGER_KEY, JSON.stringify(value), nowIso())
}

/** 读整份台账；键不存在、不是合法 JSON、结构不对都按空台账处理（§4.2） */
export function readSessionContextLedger(store: AdeStore): SessionContextLedgerValue {
  const raw = readLedgerJson(store)
  return isLedgerValue(raw) ? raw : {}
}

/**
 * 取一条（会话记录 id，原生会话 id）的台账条目。原生会话 id 为空时对不上这条原生会话，
 * 按没给过处理、退回整包（§4.2 清账触发第 4 条），也不为它记账。
 */
export function readSessionLedgerEntry(
  store: AdeStore,
  projectId: string,
  sessionId: string,
  nativeSessionId: string | null
): SessionLedgerEntry | null {
  if (!nativeSessionId) return null
  return readSessionContextLedger(store)[projectId]?.[sessionId]?.[nativeSessionId] ?? null
}

/**
 * 记一次送达（§4.2）：块记录按键覆盖，对话进度只在给了新值时前移，其余保留。
 * 没有待记的块、也没有新的对话进度时不写（一次 send 至多写一次，没有就不写）。
 */
export function saveSessionLedgerDelivery(
  store: AdeStore,
  projectId: string,
  sessionId: string,
  nativeSessionId: string | null,
  delivery: SessionLedgerDelivery
): void {
  if (!nativeSessionId) return
  const hasBlocks = delivery.blocks !== undefined && Object.keys(delivery.blocks).length > 0
  if (!hasBlocks && delivery.lastMessageId === undefined) return
  const ledger = readSessionContextLedger(store)
  const project = ledger[projectId] ?? {}
  const record = project[sessionId] ?? {}
  const previous = record[nativeSessionId]
  record[nativeSessionId] = {
    blocks: { ...(previous?.blocks ?? {}), ...(delivery.blocks ?? {}) },
    lastMessageId:
      delivery.lastMessageId !== undefined ? delivery.lastMessageId : (previous?.lastMessageId ?? null),
    updatedAt: nowIso()
  }
  project[sessionId] = record
  ledger[projectId] = pruneProjectLedger(project)
  writeLedgerJson(store, ledger)
}

/** 清账就是删掉这一项，不写审计（§4.2）；没有这一项时不写 */
export function clearSessionLedgerEntry(
  store: AdeStore,
  projectId: string,
  sessionId: string,
  nativeSessionId: string | null
): void {
  if (!nativeSessionId) return
  const ledger = readSessionContextLedger(store)
  const project = ledger[projectId]
  const record = project?.[sessionId]
  if (!record || !(nativeSessionId in record)) return
  delete record[nativeSessionId]
  if (Object.keys(record).length === 0) delete project[sessionId]
  if (Object.keys(project).length === 0) delete ledger[projectId]
  writeLedgerJson(store, ledger)
}

/** 只留最近更新过的 20 条原生会话（跨会话记录一起数），其余在写入时丢掉（§4.2） */
function pruneProjectLedger(
  project: Record<string, Record<string, SessionLedgerEntry>>
): Record<string, Record<string, SessionLedgerEntry>> {
  const flat: Array<{ sessionId: string; nativeSessionId: string; entry: SessionLedgerEntry }> = []
  for (const [sessionId, record] of Object.entries(project)) {
    for (const [nativeSessionId, entry] of Object.entries(record)) {
      flat.push({ sessionId, nativeSessionId, entry })
    }
  }
  if (flat.length <= LEDGER_MAX_SESSIONS_PER_PROJECT) return project
  flat.sort((left, right) => right.entry.updatedAt.localeCompare(left.entry.updatedAt))
  const kept: Record<string, Record<string, SessionLedgerEntry>> = {}
  for (const { sessionId, nativeSessionId, entry } of flat.slice(0, LEDGER_MAX_SESSIONS_PER_PROJECT)) {
    kept[sessionId] = kept[sessionId] ?? {}
    kept[sessionId][nativeSessionId] = entry
  }
  return kept
}

/** 裁剪与装配的一次结果（§5.1 / §5.7） */
export interface LedgerAssembly {
  /** 裁剪说明块、补回声行与指引行之后真正发送的文本 */
  text: string
  /** 本次发送里带上的说明块（待送达；end_turn 才记进台账，§4.2） */
  pendingBlocks: Partial<Record<LedgerBlockKey, LedgerBlockRecord>>
  /** 本次发送里被台账省掉的说明块键 */
  trimmedKeys: LedgerBlockKey[]
  /** 调用方在对话段上给的对话进度；没带对话段时为 undefined（保持台账原值） */
  conversationLastMessageId: string | undefined
}

/**
 * 按台账裁剪段落并装配本次发送（§4.2 判定 / §5.7 提示词形态）：
 * - 说明块没有记录或哈希不同就发并登记为待送达；哈希相同就省掉；
 * - 省掉任何一块时在平台规则之后加一行指引；一块都没省（新会话的第一次发送）就不加；
 * - 本次发送不带输出约定块（被裁掉，或调用方本来就没传）时，给第一段补上回声第二行；
 *   输出约定块自己发的时候它的第一句就是这一行，不另加——这样新会话的第一次发送与基线逐字相同。
 * 平台规则等没有键的段不进台账，每次照发；conversation 不按哈希裁剪（增量起点由调用方处理）。
 */
export function assembleSegmentsForSend(
  segments: readonly BotPromptSegment[],
  entry: SessionLedgerEntry | null
): LedgerAssembly {
  const kept: BotPromptSegment[] = []
  const pendingBlocks: Partial<Record<LedgerBlockKey, LedgerBlockRecord>> = {}
  const trimmedKeys: LedgerBlockKey[] = []
  let conversationLastMessageId: string | undefined
  for (const segment of segments) {
    if (segment.lastMessageId !== undefined) {
      conversationLastMessageId = segment.lastMessageId
    }
    if (!isLedgerBlockKey(segment.key)) {
      kept.push(segment)
      continue
    }
    const key = segment.key
    const contentHash = promptContentHash(segment.text)
    const given = entry?.blocks[key]
    if (given && given.contentHash === contentHash) {
      trimmedKeys.push(key)
      continue
    }
    kept.push(segment)
    pendingBlocks[key] = { contentHash, channel: LEDGER_CHANNEL_TRANSCRIPT, chars: segment.text.length }
  }

  if (kept.length > 0) {
    const sentOutputContract = kept.some((segment) => segment.key === 'outputContract')
    if (!sentOutputContract) {
      kept[0] = { ...kept[0], text: `${kept[0].text}\n${LEDGER_ECHO_OUTPUT_LINE}` }
    }
    if (trimmedKeys.length > 0) {
      kept.splice(1, 0, { text: LEDGER_STANDING_GUIDE_LINE })
    }
  }
  return {
    text: kept.map((segment) => segment.text).join('\n\n'),
    pendingBlocks,
    trimmedKeys,
    conversationLastMessageId
  }
}
