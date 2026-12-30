// ==================== 会话上下文检索的查询层（规格 V0.3 §6.4 / §6.5） ====================
//
// 搜索是新的读路径，不得绕过任何一道闸：项目范围、受众（readableAudiences 的口径）、
// 状态（交接只搜 current、摘要只搜 current——由索引同步保证）、批准状态（现算，不信索引）。
// 全部词命中的记录排在前，没有才退到任一词命中，matched 如实写明。
// 摘录从源文本切（J7），取回按源表现读（索引只用于定位，正文永远以源表为准）。

import type { MessageAudience } from '../../shared/orchestrator-audience'
import { parseMessageAudience, projectConversationKey, readableAudiences } from '../../shared/orchestrator-audience'
import type { SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { getProjectMemory, rowToProjectMemoryEntry } from '../db/okr'
import { teamDigestRecordFromRow } from '../db/team-memory'
import { isLearningDigestCurrentForRecall, isLearningPromotionCurrent } from '../memory/organization-learning'
import { isApprovedRetroMemory } from '../memory/prompt-memory'
import {
  renderDigestIndexText,
  renderHandoffIndexText,
  renderWorkBriefIndexText,
  type ContextIndexKind
} from './context-index'
import { ensureContextIndexCurrent } from './context-index'
import { contextQueryTerms } from './tokenize'

/** 单条结果的摘录上限（§6.4：摘录不超过 200 字） */
export const CONTEXT_EXCERPT_CHARS = 200
/** 代查的条数上限（§6.4：不超过 5 条） */
export const RELATED_CONTEXT_MAX_ITEMS = 5
/** 代查的合计字符上限（§6.4：不超过 800 字符） */
export const RELATED_CONTEXT_MAX_CHARS = 800
/** 每次取回最多 8,000 字符（§6.4），按字（码点）计 */
export const CONTEXT_READ_PAGE_CHARS = 8_000

export const CONTEXT_KIND_TITLES: Record<ContextIndexKind, string> = {
  memory: '项目记忆',
  team_message: '群消息',
  bot_message: '管家对话',
  brief: '工作简报',
  handoff: '任务交接',
  digest: '团队记忆摘要'
}

export interface ContextSearchInput {
  projectId: string
  query: string
  /** 本回合受众；缺省按 team 读（与对话上下文同一缺省） */
  turnAudience?: MessageAudience | null
  kinds?: readonly ContextIndexKind[]
  since?: string
  until?: string
  taskId?: string
  memberId?: string
  approvedOnly?: boolean
  sort?: 'relevance' | 'time'
  limit?: number
  offset?: number
}

export interface ContextSearchItem {
  kind: ContextIndexKind
  refId: string
  at: string
  title: string
  /** 从源文本切的摘录（≤200 字），不含分词插入的空格 */
  excerpt: string
  /** 相关度得分：-bm25，越大越相关 */
  score: number
  /** 只有 kind = memory 的命中带；用 isApprovedRetroMemory 现算（§6.5） */
  approvedRetro?: boolean
  /** retro 记忆未批准时标「待确认」 */
  pendingConfirmation?: boolean
}

export interface ContextSearchResult {
  matched: 'all' | 'any' | 'none'
  total: number
  hasMore: boolean
  items: ContextSearchItem[]
}

export interface ContextReadInput {
  projectId: string
  kind: ContextIndexKind
  refId: string
  /** 按字（码点）分页取正文 */
  offset?: number
  turnAudience?: MessageAudience | null
}

export interface ContextReadFound {
  status: 'found'
  kind: ContextIndexKind
  refId: string
  /** 来源信息（§6.4：作者、时间、任务、来源、批准状态、状态） */
  author: string
  at: string
  taskId: string | null
  source: string
  approvalStatus: string | null
  recordStatus: string | null
  text: string
  offset: number
  nextOffset: number | null
  totalChars: number
  approvedRetro?: boolean
  pendingConfirmation?: boolean
}

export interface ContextReadNotFound {
  status: 'not_found'
  reason: string
}

// ==================== 闸门与批准状态 ====================

function audienceFilter(turnAudience?: MessageAudience | null): MessageAudience[] {
  return [...readableAudiences(turnAudience ?? 'team')]
}

/**
 * 当前项目里未通过严格批准判定的记忆 id（approvedOnly 用它做 SQL 级过滤）。
 * 数量以项目记忆条数为上界，逐条现算 isApprovedRetroMemory（§6.5：不信索引）。
 */
function unapprovedMemoryIds(store: AdeStore, projectId: string): string[] {
  const rows = store.db
    .prepare('SELECT * FROM project_memory WHERE project_id = ?')
    .all(projectId) as SqlRow[]
  const unapproved: string[] = []
  for (const row of rows) {
    const entry = rowToProjectMemoryEntry(row)
    if (entry.projectId !== projectId) continue
    if (!isApprovedRetroMemory(store, projectId, entry)) unapproved.push(entry.id)
  }
  return unapproved
}

function memoryApprovalFlags(store: AdeStore, projectId: string, refId: string): { approvedRetro: boolean; pendingConfirmation: boolean } {
  const entry = getProjectMemory(store, refId)
  if (!entry || entry.projectId !== projectId) return { approvedRetro: false, pendingConfirmation: true }
  const approved = isApprovedRetroMemory(store, projectId, entry)
  return { approvedRetro: approved, pendingConfirmation: !approved }
}

// ==================== 搜索 ====================

/** FTS5 的 MATCH 表达式：中文二元词组之间按 AND/OR 连接；ASCII 段整段一个短语词。 */
export function buildContextMatchExpr(query: string, operator: 'AND' | 'OR'): string | null {
  const terms = contextQueryTerms(query)
  if (terms.length === 0) return null
  const quoted = terms.map((term) => '"' + term.replaceAll('"', '') + '"')
  return quoted.join(` ${operator} `)
}

/** 从源文本切摘录：优先落在第一次命中词的附近；找不到命中词就取开头（J7：摘录是原文） */
export function cutContextExcerpt(sourceText: string, query: string, limit = CONTEXT_EXCERPT_CHARS): string {
  const text = sourceText.trim()
  if (text.length <= limit) return text
  const needles = [...new Set([query.trim(), ...contextQueryTerms(query)])]
    .filter((needle) => needle.length > 0 && needle.length <= 32)
  let anchor = -1
  for (const needle of needles) {
    const at = text.indexOf(needle)
    if (at >= 0 && (anchor < 0 || at < anchor)) anchor = at
  }
  if (anchor < 0) return text.slice(0, limit)
  const start = Math.max(0, Math.min(anchor - 40, text.length - limit))
  const slice = text.slice(start, start + limit)
  return `${start > 0 ? '…' : ''}${slice}${start + limit < text.length ? '…' : ''}`
}

interface QueryPage {
  total: number
  rows: SqlRow[]
}

/** 搜索（§6.4/§6.5）。matched 如实标注；limit 缺省 10、上限 20；offset 缺省 0、上限 200。 */
export function searchContext(store: AdeStore, input: ContextSearchInput): ContextSearchResult {
  // 版本键对不上（分词方案变了）时全量重建（§6.8）；一致时只是一次按键读
  ensureContextIndexCurrent(store)
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 20)
  const offset = Math.min(Math.max(0, Math.floor(input.offset ?? 0)), 200)
  const audience = audienceFilter(input.turnAudience)

  const runQuery = (operator: 'AND' | 'OR'): QueryPage | null => {
    const matchSql = buildContextMatchExpr(input.query, operator)
    if (matchSql === null) return null
    const clauses = ['context_search MATCH ?', 'project_id = ?', `audience IN (${audience.map(() => '?').join(', ')})`]
    // node:sqlite 的绑定参数类型是 SQLInputValue；这里收窄成它接受的联合
    const params: Array<string | number | null> = [matchSql, input.projectId, ...audience]
    if (input.kinds && input.kinds.length > 0) {
      clauses.push(`kind IN (${input.kinds.map(() => '?').join(', ')})`)
      params.push(...input.kinds)
    }
    if (input.since) {
      clauses.push('at >= ?')
      params.push(input.since)
    }
    if (input.until) {
      clauses.push('at <= ?')
      params.push(input.until)
    }
    if (input.taskId) {
      clauses.push('task_id = ?')
      params.push(input.taskId)
    }
    if (input.memberId) {
      clauses.push('member_id = ?')
      params.push(input.memberId)
    }
    if (input.approvedOnly) {
      // 只把未批准的复盘记忆挡在门外（K2 口径）；ceo/manager 记忆不在此列
      const unapproved = unapprovedMemoryIds(store, input.projectId)
      if (unapproved.length > 0) {
        clauses.push(`ref_id NOT IN (${unapproved.map(() => '?').join(', ')})`)
        params.push(...unapproved)
      }
    }
    const whereSql = `WHERE ${clauses.join(' AND ')}`
    const countRow = store.db
      .prepare(`SELECT COUNT(*) AS n FROM context_search ${whereSql}`)
      .get(...params) as { n?: unknown }
    const order = (input.sort ?? 'relevance') === 'time'
      ? 'ORDER BY at DESC, rowid DESC'
      : 'ORDER BY bm25(context_search) ASC, at DESC, rowid DESC'
    const rows = store.db
      .prepare(
        `SELECT kind, ref_id, at, bm25(context_search) AS rank_score
         FROM context_search ${whereSql} ${order} LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as SqlRow[]
    return { total: Number(countRow?.n ?? 0), rows }
  }

  // 全部词命中在前；没有才退到任一词命中（§6.4），两种都没有就是无命中
  const all = runQuery('AND')
  if (all === null) {
    return { matched: 'none', total: 0, hasMore: false, items: [] }
  }
  let matched: ContextSearchResult['matched'] = 'all'
  let page = all
  if (all.total === 0) {
    const any = runQuery('OR')
    if (any === null || any.total === 0) {
      return { matched: 'none', total: 0, hasMore: false, items: [] }
    }
    matched = 'any'
    page = any
  }

  // 源记录此刻读不到的命中（索引行过期、状态离开 current、受众变了）不返回：搜得到却读不到的条目只会误导
  const items: ContextSearchItem[] = page.rows.flatMap((row) => {
    const kindRaw = String(row.kind)
    const kind = (kindRaw === 'memory' || kindRaw === 'team_message' || kindRaw === 'bot_message' ||
      kindRaw === 'brief' || kindRaw === 'handoff' || kindRaw === 'digest' ? kindRaw : 'memory') as ContextIndexKind
    const refId = String(row.ref_id)
    const source = readContextSource(store, kind, refId, input.projectId, input.turnAudience ?? null)
    if (!source) return []
    const flags = kind === 'memory'
      ? memoryApprovalFlags(store, input.projectId, refId)
      : { approvedRetro: undefined as boolean | undefined, pendingConfirmation: undefined as boolean | undefined }
    return [{
      kind,
      refId,
      at: String(row.at),
      title: CONTEXT_KIND_TITLES[kind],
      excerpt: cutContextExcerpt(source.text, input.query),
      score: -Number(row.rank_score ?? 0),
      ...(flags.approvedRetro === undefined ? {} : { approvedRetro: flags.approvedRetro }),
      ...(flags.pendingConfirmation === undefined ? {} : { pendingConfirmation: flags.pendingConfirmation })
    }]
  })
  return {
    matched,
    total: page.total,
    hasMore: offset + page.rows.length < page.total,
    items
  }
}

// ==================== 源文本回读（搜索摘录与取回共用） ====================

interface SourceRead {
  text: string
  author: string
  at: string
  taskId: string | null
  source: string
  approvalStatus: string | null
  recordStatus: string | null
  audience: MessageAudience
  approvedRetro?: boolean
}

/**
 * 按种类回源表读正文与来源信息；行不存在、项目对不上、受众不可读或状态离开 current
 * 都返回 null。取回走「源表现读」：索引只用于定位，正文与状态以源表此刻的值为准。
 */
function readContextSource(
  store: AdeStore,
  kind: ContextIndexKind,
  refId: string,
  projectId: string,
  turnAudience: MessageAudience | null
): SourceRead | null {
  const audienceOk = (rowAudience: unknown, fallback: MessageAudience): boolean =>
    audienceFilter(turnAudience).includes(parseMessageAudience(rowAudience, fallback))
  switch (kind) {
    case 'memory': {
      const entry = getProjectMemory(store, refId)
      if (!entry || entry.projectId !== projectId) return null
      if (entry.source === 'retro' && !isLearningPromotionCurrent(store, projectId, entry)) return null
      const approved = isApprovedRetroMemory(store, projectId, entry)
      return {
        text: entry.content,
        author: entry.source === 'ceo' ? 'CEO 交代' : entry.source === 'manager' ? '管家记录' : '复盘记忆',
        at: entry.createdAt,
        taskId: null,
        source: entry.sourceRetrospectiveId ? `复盘 ${entry.sourceRetrospectiveId}` : entry.source,
        approvalStatus: approved ? 'approved' : 'pending',
        recordStatus: null,
        audience: 'team',
        approvedRetro: entry.source === 'retro' ? approved : undefined
      }
    }
    case 'team_message': {
      const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(refId) as SqlRow | undefined
      if (!row || String(row.project_id) !== projectId) return null
      if (!audienceOk(row.audience, 'team')) return null
      return {
        text: String(row.body ?? ''),
        author: String(row.author_name_snapshot ?? '成员'),
        at: String(row.created_at),
        taskId: row.task_id == null ? null : String(row.task_id),
        source: String(row.source_kind ?? 'message'),
        approvalStatus: null,
        recordStatus: String(row.visibility ?? ''),
        audience: 'team'
      }
    }
    case 'bot_message': {
      const row = store.db.prepare('SELECT * FROM bot_messages WHERE id = ?').get(refId) as SqlRow | undefined
      if (!row || String(row.project_id) !== projectId) return null
      // 与 botMessageReadableInTurn 同一口径：只读项目聊天里的行；别的会话键的行任何回合都读不到
      if (String(row.conversation_key ?? '') !== projectConversationKey(projectId)) return null
      if (!audienceOk(row.audience, 'private')) return null
      return {
        text: String(row.text ?? ''),
        author: String(row.role) === 'user' ? 'CEO' : '管家',
        at: String(row.created_at),
        taskId: row.task_id == null ? null : String(row.task_id),
        source: String(row.kind ?? 'text'),
        approvalStatus: null,
        recordStatus: null,
        audience: 'team'
      }
    }
    case 'brief': {
      const row = store.db.prepare('SELECT * FROM member_work_turns WHERE id = ?').get(refId) as SqlRow | undefined
      if (!row || String(row.project_id) !== projectId) return null
      return {
        text: renderWorkBriefIndexText(row.brief_json == null ? null : String(row.brief_json)),
        author: '成员工作回合',
        at: String(row.finished_at ?? row.updated_at ?? row.created_at),
        taskId: row.task_id == null ? null : String(row.task_id),
        source: String(row.kind ?? 'task'),
        approvalStatus: null,
        recordStatus: String(row.status ?? ''),
        audience: 'team'
      }
    }
    case 'handoff': {
      const row = store.db.prepare('SELECT * FROM task_handoffs WHERE id = ?').get(refId) as SqlRow | undefined
      if (!row || String(row.project_id) !== projectId) return null
      if (String(row.status) !== 'current') return null
      return {
        text: renderHandoffIndexText(row.snapshot_json == null ? null : String(row.snapshot_json)),
        author: '宿主',
        at: String(row.created_at),
        taskId: String(row.task_id ?? ''),
        source: 'D5D 交接快照',
        approvalStatus: null,
        recordStatus: 'current',
        audience: 'team'
      }
    }
    case 'digest': {
      const row = store.db.prepare('SELECT * FROM team_memory_digests WHERE id = ?').get(refId) as SqlRow | undefined
      if (!row || String(row.project_id) !== projectId) return null
      if (String(row.state) !== 'current') return null
      const projectAudience = String(row.audience_ref ?? 'project') === 'project'
      if (!audienceOk(projectAudience ? 'team' : 'private', 'team')) return null
      if (String(row.kind) === 'memory_candidate' &&
          !isLearningDigestCurrentForRecall(store, projectId, teamDigestRecordFromRow(row))) return null
      return {
        text: renderDigestIndexText(String(row.topic ?? ''), row.payload_json == null ? null : String(row.payload_json)),
        author: `来源 ${String(row.origin ?? 'host')}`,
        at: String(row.updated_at),
        taskId: null,
        source: String(row.logical_key ?? ''),
        approvalStatus: null,
        recordStatus: 'current',
        audience: projectAudience ? 'team' : 'private'
      }
    }
  }
}

/** 取回（§6.4）：来源信息 + 正文；每次最多 8,000 字，超出给 nextOffset（按字计） */
export function readContextItem(store: AdeStore, input: ContextReadInput): ContextReadFound | ContextReadNotFound {
  const found = readContextSource(store, input.kind, input.refId, input.projectId, input.turnAudience ?? null)
  if (!found) {
    return { status: 'not_found', reason: '记录不存在、不属于当前项目、不在当前回合受众范围内或已失效' }
  }
  const chars = Array.from(found.text)
  const offset = Math.min(Math.max(0, Math.floor(input.offset ?? 0)), Math.max(0, chars.length))
  const page = chars.slice(offset, offset + CONTEXT_READ_PAGE_CHARS).join('')
  const end = offset + CONTEXT_READ_PAGE_CHARS
  const flags = input.kind === 'memory'
    ? memoryApprovalFlags(store, input.projectId, input.refId)
    : null
  return {
    status: 'found',
    kind: input.kind,
    refId: input.refId,
    author: found.author,
    at: found.at,
    taskId: found.taskId,
    source: found.source,
    approvalStatus: found.approvalStatus,
    recordStatus: found.recordStatus,
    text: page,
    offset,
    nextOffset: end < chars.length ? end : null,
    totalChars: chars.length,
    ...(flags ? { approvedRetro: flags.approvedRetro, pendingConfirmation: flags.pendingConfirmation } : {})
  }
}

// ==================== 宿主代查（§6.4） ====================

export interface RelatedContextInput {
  projectId: string
  query: string
  /** 调用方的回合受众 */
  audience?: MessageAudience | null
  limit?: number
  maxChars?: number
}

export interface RelatedContextItem {
  kind: ContextIndexKind
  refId: string
  at: string
  title: string
  excerpt: string
  approvedRetro?: boolean
  pendingConfirmation?: boolean
}

export interface RelatedContextResult {
  matched: 'all' | 'any' | 'none'
  items: RelatedContextItem[]
  /** 合计字符（标题加摘录，按字计） */
  totalChars: number
  /** 撞到条数或字符上限时为 true，提示词里据此写「不是全部」 */
  truncated: boolean
}

/**
 * 宿主代查：与搜索工具共用同一个查询函数，按相关度取前几条。
 * 硬上限：不超过 5 条、合计不超过 800 字符——调用方给更大的值也按上限收（§6.4；M22 钉这里）。
 */
export function collectRelatedContext(store: AdeStore, input: RelatedContextInput): RelatedContextResult {
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? RELATED_CONTEXT_MAX_ITEMS)), RELATED_CONTEXT_MAX_ITEMS)
  const maxChars = Math.min(Math.max(1, Math.floor(input.maxChars ?? RELATED_CONTEXT_MAX_CHARS)), RELATED_CONTEXT_MAX_CHARS)
  const result = searchContext(store, {
    projectId: input.projectId,
    query: input.query,
    turnAudience: input.audience ?? null,
    sort: 'relevance',
    limit,
    offset: 0
  })
  const items: RelatedContextItem[] = []
  let totalChars = 0
  let charCapped = false
  for (const item of result.items) {
    const chars = Array.from(`${item.title} ${item.excerpt}`).length
    if (totalChars + chars > maxChars) {
      charCapped = true
      break
    }
    items.push({
      kind: item.kind,
      refId: item.refId,
      at: item.at,
      title: item.title,
      excerpt: item.excerpt,
      ...(item.approvedRetro === undefined ? {} : { approvedRetro: item.approvedRetro }),
      ...(item.pendingConfirmation === undefined ? {} : { pendingConfirmation: item.pendingConfirmation })
    })
    totalChars += chars
  }
  return {
    matched: result.matched,
    items,
    totalChars,
    truncated: result.total > items.length || charCapped
  }
}
