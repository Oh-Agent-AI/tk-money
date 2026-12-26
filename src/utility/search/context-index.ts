// ==================== 会话上下文检索的索引层（规格 V0.3 §6.1 / §6.8） ====================
//
// 一张 FTS5 索引表（context_search），一行对应一条源记录；源表是唯一的事实，索引只用于
// 查找，可以随时重建。写入口的约定：索引行与源记录在同一事务里写（调用方多数已在
// withTransaction 里， SAVEPOINT 嵌套安全）；源文本哈希没变就跳过重写。
// 受众键的映射（实现时定的口径，见证据文档）：记忆、简报、交接全回合可读 → team；
// 群消息与管家对话取源记录的受众列；团队记忆摘要 project 受众 → team，其余 → private（宁可不可搜，不可越权搜）。

import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  WORK_BRIEF_ISSUE_TYPE_LABELS,
  WORK_BRIEF_OUTCOME_LABELS,
  parseWorkBrief,
  type WorkBriefIssueType
} from '../../shared/work-brief'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import { parseMessageAudience, projectConversationKey } from '../../shared/orchestrator-audience'
import { TEAM_DIGEST_AUDIENCE_PROJECT } from '../../shared/team-memory-contracts'
import { withTransaction, type SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { CONTEXT_TOKENIZER_ID, tokenize } from './tokenize'

export const CONTEXT_INDEX_KINDS = [
  'memory',
  'team_message',
  'bot_message',
  'brief',
  'handoff',
  'digest'
] as const

export type ContextIndexKind = (typeof CONTEXT_INDEX_KINDS)[number]

export function isContextIndexKind(value: string): value is ContextIndexKind {
  return (CONTEXT_INDEX_KINDS as readonly string[]).includes(value)
}

/** 版本键存在 app_settings（§6.8）；值是分词方案标识，分词器或索引结构变化时递增并全量重建 */
export const CONTEXT_INDEX_VERSION_KEY = 'contextIndexVersion'

const CONTEXT_SEARCH_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS context_search USING fts5(
  text,
  kind UNINDEXED, ref_id UNINDEXED, project_id UNINDEXED,
  audience UNINDEXED, at UNINDEXED, source_hash UNINDEXED,
  task_id UNINDEXED, member_id UNINDEXED
)
`

/**
 * （种类，记录 id）→ 索引行号的映射表。FTS5 表的 kind、ref_id 是 UNINDEXED 列，按它们查是全表扫描
 * （实测 6 万行约 60 毫秒），而每写一条消息都要定位一到两次；映射表带主键，定位是对数级。
 * 与索引表同事务维护：写入、删除、重建都成对发生。
 */
const CONTEXT_INDEX_KEYS_DDL = `
CREATE TABLE IF NOT EXISTS context_index_keys (
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
) WITHOUT ROWID
`

export interface ContextIndexEntry {
  kind: ContextIndexKind
  refId: string
  projectId: string
  audience: MessageAudience
  /** 源记录的排序时间（created_at / finished_at / updated_at，ISO 串按字典序比较） */
  at: string
  /** 源文本原文；入库前在这里统一分词。空文本不入索引。 */
  text: string
  taskId?: string | null
  memberId?: string | null
}

export function contextSourceHash(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

// ==================== 表与版本键（DatabaseSync 层：迁移与重建共用） ====================

export function ensureContextSearchTable(db: DatabaseSync): void {
  db.exec(CONTEXT_SEARCH_DDL)
  db.exec(CONTEXT_INDEX_KEYS_DDL)
}

interface VersionKeyDb {
  prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown }
}

export function readContextIndexVersion(db: VersionKeyDb): string | null {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(CONTEXT_INDEX_VERSION_KEY) as
    | { value?: unknown }
    | undefined
  return row && typeof row.value === 'string' && row.value ? row.value : null
}

function writeContextIndexVersion(db: VersionKeyDb, version: string, now: string): void {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(CONTEXT_INDEX_VERSION_KEY, version, now)
}

// ==================== 行级维护 ====================

interface IndexKeyRow {
  source_hash?: unknown
  fts_rowid?: unknown
}

/** 按（种类，记录 id）定位索引行：走映射表的主键，不扫描 FTS 表 */
export function readContextIndexKey(db: DatabaseSync, kind: string, refId: string): IndexKeyRow | undefined {
  return db
    .prepare('SELECT source_hash, fts_rowid FROM context_index_keys WHERE kind = ? AND ref_id = ?')
    .get(kind, refId) as IndexKeyRow | undefined
}

function writeContextIndexKey(db: DatabaseSync, kind: string, refId: string, sourceHash: string, ftsRowid: number): void {
  db.prepare(
    `INSERT INTO context_index_keys (kind, ref_id, source_hash, fts_rowid) VALUES (?, ?, ?, ?)
     ON CONFLICT(kind, ref_id) DO UPDATE SET source_hash = excluded.source_hash, fts_rowid = excluded.fts_rowid`
  ).run(kind, refId, sourceHash, ftsRowid)
}

/**
 * 同键（kind, ref_id）先删后写：源文本哈希没变就跳过；文本为空（软删、正文清空）只删不写。
 * 返回 'unchanged' | 'written' | 'removed'，供调用方与测试辨认。
 */
export function upsertContextIndexRowRaw(db: DatabaseSync, entry: ContextIndexEntry): 'unchanged' | 'written' | 'removed' {
  ensureContextSearchTable(db)
  const sourceHash = contextSourceHash(entry.text)
  const existing = readContextIndexKey(db, entry.kind, entry.refId)
  if (existing && String(existing.source_hash ?? '') === sourceHash) return 'unchanged'
  if (existing) {
    db.prepare('DELETE FROM context_search WHERE rowid = ?').run(Number(existing.fts_rowid))
    db.prepare('DELETE FROM context_index_keys WHERE kind = ? AND ref_id = ?').run(entry.kind, entry.refId)
  }
  if (!entry.text.trim()) return 'removed'
  const inserted = db
    .prepare(
      `INSERT INTO context_search (text, kind, ref_id, project_id, audience, at, source_hash, task_id, member_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      tokenize(entry.text),
      entry.kind,
      entry.refId,
      entry.projectId,
      entry.audience,
      entry.at,
      sourceHash,
      entry.taskId ?? null,
      entry.memberId ?? null
    )
  writeContextIndexKey(db, entry.kind, entry.refId, sourceHash, Number(inserted.lastInsertRowid))
  return 'written'
}

export function removeContextIndexRowRaw(db: DatabaseSync, kind: ContextIndexKind, refId: string): void {
  ensureContextSearchTable(db)
  const existing = readContextIndexKey(db, kind, refId)
  if (existing) {
    db.prepare('DELETE FROM context_search WHERE rowid = ?').run(Number(existing.fts_rowid))
  }
  db.prepare('DELETE FROM context_index_keys WHERE kind = ? AND ref_id = ?').run(kind, refId)
}

/** AdeStore 封装：调用方都在自己的源表事务里调用，保存点嵌套后与源写入同事务提交 */
export function upsertContextIndexRow(store: AdeStore, entry: ContextIndexEntry): void {
  upsertContextIndexRowRaw(store.db, entry)
}

export function removeContextIndexRow(store: AdeStore, kind: ContextIndexKind, refId: string): void {
  removeContextIndexRowRaw(store.db, kind, refId)
}

// ==================== 源文本的渲染（§6.1 的「进索引的文本」） ====================

/** 简报：事实段与自述段渲染成文本；解析失败返回空串（不入索引，等下次简报写入覆盖） */
export function renderWorkBriefIndexText(briefJson: string | null): string {
  const brief = parseWorkBrief(briefJson)
  if (!brief) return ''
  const lines: string[] = [`结果：${WORK_BRIEF_OUTCOME_LABELS[brief.outcome] ?? brief.outcome}`]
  const facts = brief.facts
  if (facts.stopReason) lines.push(`停止原因：${facts.stopReason}`)
  if (facts.outputSummary) lines.push(`产出：${facts.outputSummary}`)
  if (facts.hostNote) lines.push(`宿主说明：${facts.hostNote}`)
  if (brief.managerNote) lines.push(`管家附言：${brief.managerNote}`)
  const report = brief.selfReport
  if (report) {
    lines.push(`做成了什么：${report.done}`)
    if (report.remaining) lines.push(`还剩什么：${report.remaining}`)
    for (const issue of report.issues) {
      const label = WORK_BRIEF_ISSUE_TYPE_LABELS[issue.type as WorkBriefIssueType] ?? issue.type
      lines.push(`问题（${label}）：${issue.text}`)
    }
    if (report.needsDecision) lines.push(`需要谁决定：${report.needsDecision}`)
    if (report.nextStep) lines.push(`建议下一步：${report.nextStep}`)
  }
  return lines.join('\n')
}

interface HandoffSnapshotLike {
  completed?: Array<{ label?: unknown }>
  unknownInFlight?: Array<{ label?: unknown; reason?: unknown }>
  remaining?: Array<{ label?: unknown }>
  nextSteps?: Array<{ label?: unknown }>
}

/** 交接：宿主渲染任务标题加快照各节标签，不带产物 id（正文取回时按记录整行给） */
export function renderHandoffIndexText(snapshotJson: string | null, taskTitle?: string | null): string {
  const snapshot = parseJsonAllowRaw<HandoffSnapshotLike>(snapshotJson)
  if (!snapshot) return ''
  const lines: string[] = []
  if (taskTitle && taskTitle.trim()) lines.push(`任务：${taskTitle.trim()}`)
  for (const item of snapshot.completed ?? []) {
    if (typeof item?.label === 'string' && item.label.trim()) lines.push(`已完成：${item.label}`)
  }
  for (const item of snapshot.unknownInFlight ?? []) {
    const reason = typeof item?.reason === 'string' && item.reason.trim() ? `：${item.reason}` : ''
    if (typeof item?.label === 'string' && item.label.trim()) lines.push(`待核对：${item.label}${reason}`)
  }
  for (const item of snapshot.remaining ?? []) {
    if (typeof item?.label === 'string' && item.label.trim()) lines.push(`待办：${item.label}`)
  }
  for (const item of snapshot.nextSteps ?? []) {
    if (typeof item?.label === 'string' && item.label.trim()) lines.push(`下一步：${item.label}`)
  }
  return lines.join('\n')
}

interface DigestPayloadLike {
  facts?: Array<{ text?: unknown }>
  suggestions?: unknown[]
  openQuestions?: unknown[]
  nextActions?: unknown[]
  why?: unknown
  appliesWhen?: unknown
}

/** 团队记忆摘要：主题加正文（§6.1） */
export function renderDigestIndexText(topic: string, payloadJson: string | null): string {
  const lines: string[] = []
  if (topic.trim()) lines.push(`主题：${topic.trim()}`)
  const payload = parseJsonAllowRaw<DigestPayloadLike>(payloadJson)
  if (payload) {
    for (const fact of payload.facts ?? []) {
      if (typeof fact?.text === 'string' && fact.text.trim()) lines.push(fact.text)
    }
    for (const listKey of ['suggestions', 'openQuestions', 'nextActions'] as const) {
      for (const item of payload[listKey] ?? []) {
        if (typeof item === 'string' && item.trim()) lines.push(item)
      }
    }
    if (typeof payload.why === 'string' && payload.why.trim()) lines.push(`缘由：${payload.why}`)
    if (typeof payload.appliesWhen === 'string' && payload.appliesWhen.trim()) {
      lines.push(`适用：${payload.appliesWhen}`)
    }
  }
  return lines.join('\n')
}

function parseJsonAllowRaw<T>(raw: string | null | undefined): T | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

// ==================== 回填与重建（§6.8） ====================

interface IndexableRow {
  kind: ContextIndexKind
  refId: string
  projectId: string
  audience: MessageAudience
  at: string
  text: string
  taskId: string | null
  memberId: string | null
}

/** 六个源表的可索引行（§6.1）。正文化在这里做，重建与迁移走同一条路。 */
function readIndexableRows(db: DatabaseSync): IndexableRow[] {
  const rows: IndexableRow[] = []

  const memories = db
    .prepare('SELECT id, project_id, content, created_at FROM project_memory')
    .all() as SqlRow[]
  for (const row of memories) {
    rows.push({
      kind: 'memory',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: 'team',
      at: String(row.created_at),
      text: String(row.content ?? ''),
      taskId: null,
      memberId: null
    })
  }

  const teamMessages = db
    .prepare("SELECT id, project_id, body, audience, created_at, task_id, author_member_id FROM team_messages WHERE body IS NOT NULL AND TRIM(body) <> ''")
    .all() as SqlRow[]
  for (const row of teamMessages) {
    rows.push({
      kind: 'team_message',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: parseMessageAudience(row.audience, 'team'),
      at: String(row.created_at),
      text: String(row.body),
      taskId: row.task_id == null ? null : String(row.task_id),
      memberId: row.author_member_id == null ? null : String(row.author_member_id)
    })
  }

  // 管家对话只索引项目聊天里的行（botMessageReadableInTurn 的口径：conversation_key 对不上
  // 的行任何回合都读不到，索引它们只会变成搜得到、读不到的鬼行）。
  const botMessages = db
    .prepare(
      `SELECT id, project_id, text, audience, created_at, task_id FROM bot_messages
       WHERE conversation_key = 'group:' || project_id AND TRIM(text) <> ''`
    )
    .all() as SqlRow[]
  for (const row of botMessages) {
    rows.push({
      kind: 'bot_message',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: parseMessageAudience(row.audience, 'private'),
      at: String(row.created_at),
      text: String(row.text),
      taskId: row.task_id == null ? null : String(row.task_id),
      memberId: null
    })
  }

  const briefs = db
    .prepare('SELECT id, project_id, brief_json, task_id, member_id, created_at, updated_at, finished_at FROM member_work_turns WHERE brief_json IS NOT NULL')
    .all() as SqlRow[]
  for (const row of briefs) {
    rows.push({
      kind: 'brief',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: 'team',
      at: String(row.finished_at ?? row.updated_at ?? row.created_at),
      text: renderWorkBriefIndexText(row.brief_json == null ? null : String(row.brief_json)),
      taskId: row.task_id == null ? null : String(row.task_id),
      memberId: row.member_id == null ? null : String(row.member_id)
    })
  }

  const handoffs = db
    .prepare(`SELECT h.id, h.project_id, h.task_id, h.snapshot_json, h.created_at, t.title AS task_title
              FROM task_handoffs h LEFT JOIN tasks t ON t.id = h.task_id
              WHERE h.status = 'current'`)
    .all() as SqlRow[]
  for (const row of handoffs) {
    rows.push({
      kind: 'handoff',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: 'team',
      at: String(row.created_at),
      text: renderHandoffIndexText(row.snapshot_json == null ? null : String(row.snapshot_json), row.task_title == null ? null : String(row.task_title)),
      taskId: row.task_id == null ? null : String(row.task_id),
      memberId: null
    })
  }

  const digests = db
    .prepare("SELECT id, project_id, topic, payload_json, audience_ref, updated_at FROM team_memory_digests WHERE state = 'current'")
    .all() as SqlRow[]
  for (const row of digests) {
    const audienceRef = String(row.audience_ref ?? TEAM_DIGEST_AUDIENCE_PROJECT)
    rows.push({
      kind: 'digest',
      refId: String(row.id),
      projectId: String(row.project_id),
      audience: audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT ? 'team' : 'private',
      at: String(row.updated_at),
      text: renderDigestIndexText(String(row.topic ?? ''), row.payload_json == null ? null : String(row.payload_json)),
      taskId: null,
      memberId: null
    })
  }

  return rows
}

/** 清空后按源表回填（§6.8）；返回索引行数。调用方负责事务。索引行号从 1 顺排，映射表同步重建。 */
export function backfillContextIndex(db: DatabaseSync): number {
  ensureContextSearchTable(db)
  db.exec('DELETE FROM context_search')
  db.exec('DELETE FROM context_index_keys')
  const insert = db.prepare(
    `INSERT INTO context_search (rowid, text, kind, ref_id, project_id, audience, at, source_hash, task_id, member_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const insertKey = db.prepare(
    'INSERT INTO context_index_keys (kind, ref_id, source_hash, fts_rowid) VALUES (?, ?, ?, ?)'
  )
  let count = 0
  for (const row of readIndexableRows(db)) {
    if (!row.text.trim()) continue
    count += 1
    const hash = contextSourceHash(row.text)
    insert.run(
      count,
      tokenize(row.text),
      row.kind,
      row.refId,
      row.projectId,
      row.audience,
      row.at,
      hash,
      row.taskId,
      row.memberId
    )
    insertKey.run(row.kind, row.refId, hash, count)
  }
  return count
}

/**
 * 幂等重建（§6.8）：清空后按源表回填，并刷新 app_settings 里的版本键。
 * 分词器换了（版本键对不上）时调用方也可以走它。
 */
export function rebuildContextIndex(store: AdeStore): number {
  return withTransaction(store, () => {
    const count = backfillContextIndex(store.db)
    writeContextIndexVersion(store.db, CONTEXT_TOKENIZER_ID, new Date().toISOString())
    return count
  })
}

/**
 * 版本键不是当前分词方案时全量重建；一致时不动索引（一次按键读，代价可忽略）。
 * 返回是否发生了重建。
 */
export function ensureContextIndexCurrent(store: AdeStore): boolean {
  if (readContextIndexVersion(store.db) === CONTEXT_TOKENIZER_ID) return false
  rebuildContextIndex(store)
  return true
}

/** 索引行数（测试与诊断用） */
export function countContextIndexRows(store: AdeStore): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM context_search').get() as { n?: unknown }
  return Number(row?.n ?? 0)
}

// ==================== 各源表的同步入口（写入口逐个调用） ====================

/** 项目记忆：增改后同步（删除走 removeContextIndexRow） */
export function syncContextIndexForMemory(
  store: AdeStore,
  row: { id: string; projectId: string; content: string; createdAt: string }
): void {
  upsertContextIndexRow(store, {
    kind: 'memory',
    refId: row.id,
    projectId: row.projectId,
    audience: 'team',
    at: row.createdAt,
    text: row.content,
    taskId: null,
    memberId: null
  })
}

/** 团队消息：插入后同步（body 原文不就地改写，后续 revision 变更不动索引） */
export function syncContextIndexForTeamMessageRow(store: AdeStore, row: SqlRow): void {
  const body = String(row.body ?? '')
  if (!body.trim()) return
  upsertContextIndexRow(store, {
    kind: 'team_message',
    refId: String(row.id),
    projectId: String(row.project_id),
    audience: parseMessageAudience(row.audience, 'team'),
    at: String(row.created_at),
    text: body,
    taskId: row.task_id == null ? null : String(row.task_id),
    memberId: row.author_member_id == null ? null : String(row.author_member_id)
  })
}

/**
 * 管家消息：只在项目聊天里的行进索引（与 botMessageReadableInTurn 同一口径）。
 * conversation_key 为空或别的键的行任何回合都读不到，不进索引。
 */
export function syncContextIndexForBotMessageRow(store: AdeStore, row: SqlRow): void {
  const projectId = String(row.project_id)
  if (String(row.conversation_key ?? '') !== projectConversationKey(projectId)) return
  const text = String(row.text ?? '')
  if (!text.trim()) return
  upsertContextIndexRow(store, {
    kind: 'bot_message',
    refId: String(row.id),
    projectId,
    audience: parseMessageAudience(row.audience, 'private'),
    at: String(row.created_at),
    text,
    taskId: row.task_id == null ? null : String(row.task_id),
    memberId: null
  })
}

/** 工作简报：brief_json 写入后同步；解析失败渲染为空 → 索引行删除（下次收口覆盖） */
export function syncContextIndexForBriefRow(store: AdeStore, row: SqlRow): void {
  const briefJson = row.brief_json == null ? null : String(row.brief_json)
  upsertContextIndexRow(store, {
    kind: 'brief',
    refId: String(row.id),
    projectId: String(row.project_id),
    audience: 'team',
    at: String(row.finished_at ?? row.updated_at ?? row.created_at),
    text: renderWorkBriefIndexText(briefJson),
    taskId: row.task_id == null ? null : String(row.task_id),
    memberId: row.member_id == null ? null : String(row.member_id)
  })
}

/** 交接快照：按行同步；status 不是 current 的行直接删索引（被取代后不可搜，§6.5） */
export function syncContextIndexForHandoffRow(store: AdeStore, row: SqlRow): void {
  const status = String(row.status ?? '')
  if (status !== 'current') {
    removeContextIndexRow(store, 'handoff', String(row.id))
    return
  }
  const taskRow = row.task_id == null
    ? null
    : (store.db.prepare('SELECT title FROM tasks WHERE id = ?').get(String(row.task_id)) as { title?: unknown } | undefined)
  upsertContextIndexRow(store, {
    kind: 'handoff',
    refId: String(row.id),
    projectId: String(row.project_id),
    audience: 'team',
    at: String(row.created_at),
    text: renderHandoffIndexText(
      row.snapshot_json == null ? null : String(row.snapshot_json),
      taskRow && taskRow.title != null ? String(taskRow.title) : null
    ),
    taskId: row.task_id == null ? null : String(row.task_id),
    memberId: null
  })
}

/** 团队记忆摘要：按行同步；state 不是 current 直接删索引（§6.5） */
export function syncContextIndexForDigestRow(store: AdeStore, row: SqlRow): void {
  const state = String(row.state ?? '')
  if (state !== 'current') {
    removeContextIndexRow(store, 'digest', String(row.id))
    return
  }
  const audienceRef = String(row.audience_ref ?? TEAM_DIGEST_AUDIENCE_PROJECT)
  upsertContextIndexRow(store, {
    kind: 'digest',
    refId: String(row.id),
    projectId: String(row.project_id),
    audience: audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT ? 'team' : 'private',
    at: String(row.updated_at),
    text: renderDigestIndexText(String(row.topic ?? ''), row.payload_json == null ? null : String(row.payload_json)),
    taskId: null,
    memberId: null
  })
}

/** 摘要按 id 同步：行不存在（已删）时也把索引行清掉 */
export function syncContextIndexForDigestById(store: AdeStore, projectId: string, digestId: string): void {
  const row = store.db
    .prepare('SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ?')
    .get(digestId, projectId) as SqlRow | undefined
  if (!row) {
    removeContextIndexRow(store, 'digest', digestId)
    return
  }
  syncContextIndexForDigestRow(store, row)
}
