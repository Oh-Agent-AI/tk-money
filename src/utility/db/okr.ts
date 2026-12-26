import { createHash } from 'node:crypto'
import {
  PROJECT_MEMORY_LIMITS,
  type KeyResult,
  type KrDirection,
  type KrEvaluation,
  type KrEvidence,
  type KrEvaluationKind,
  type KrMetricSpec,
  type Objective,
  type ProjectMemoryEntry,
  type ProjectMemorySource,
  type RetroReport,
  type RetroReviewStatus,
  type Retrospective
} from '../../shared/contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { removeContextIndexRow, syncContextIndexForMemory } from '../search/context-index'

// ==================== 行映射 ====================

export function rowToObjective(row: SqlRow): Objective {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    cycleStart: String(row.cycle_start),
    cycleEnd: String(row.cycle_end),
    status: String(row.status) as Objective['status'],
    source: String(row.source) as Objective['source'],
    createdAt: String(row.created_at),
    closedAt: row.closed_at == null ? null : String(row.closed_at)
  }
}

export function rowToKeyResult(row: SqlRow): KeyResult {
  return {
    id: String(row.id),
    objectiveId: String(row.objective_id),
    projectId: String(row.project_id),
    title: String(row.title),
    metric: parseJsonObject<KrMetricSpec>(row.metric_json),
    direction: String(row.direction) as KrDirection,
    baseline: Number(row.baseline),
    target: Number(row.target),
    unit: String(row.unit),
    dataSource: String(row.data_source),
    weight: Number(row.weight),
    sortOrder: Number(row.sort_order),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function rowToKrEvaluation(row: SqlRow): KrEvaluation {
  return {
    id: String(row.id),
    keyResultId: String(row.key_result_id),
    objectiveId: String(row.objective_id),
    projectId: String(row.project_id),
    kind: String(row.kind) as KrEvaluationKind,
    actual: row.actual == null ? null : Number(row.actual),
    score: row.score == null ? null : Number(row.score),
    evidence: parseJsonObject<KrEvidence>(row.evidence_json),
    evaluatedAt: String(row.evaluated_at)
  }
}

export function rowToRetrospective(row: SqlRow): Retrospective {
  return {
    id: String(row.id),
    objectiveId: String(row.objective_id),
    projectId: String(row.project_id),
    report: parseJsonObject<RetroReport>(row.report_json),
    reviewStatus: String(row.review_status) as RetroReviewStatus,
    createdAt: String(row.created_at),
    reviewedAt: row.reviewed_at == null ? null : String(row.reviewed_at),
    reviewNote: row.review_note == null ? null : String(row.review_note)
  }
}

export function rowToProjectMemoryEntry(row: SqlRow): ProjectMemoryEntry {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    content: String(row.content),
    // 表列没有取值约束（V1.5 管家写记忆加 manager 来源）：ceo / manager 按存值，其余一律按 retro 读
    source: row.source === 'ceo' ? 'ceo' : row.source === 'manager' ? 'manager' : 'retro',
    sourceRetrospectiveId: row.source_retrospective_id == null
      ? null
      : String(row.source_retrospective_id),
    approvedContentHash: row.approved_content_hash == null ? null : String(row.approved_content_hash),
    createdAt: String(row.created_at)
  }
}

function parseJsonObject<T>(raw: unknown): T {
  const fallback = {} as T
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as T)
      : fallback
  } catch {
    return fallback
  }
}

// ==================== Objectives ====================

export interface CreateObjectiveInput {
  projectId: string
  title: string
  cycleStart: string
  cycleEnd: string
  source: Objective['source']
  createdAt?: string
}

export function createObjective(store: AdeStore, input: CreateObjectiveInput): Objective {
  const id = newId('obj')
  const createdAt = input.createdAt ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO objectives (
        id, project_id, title, cycle_start, cycle_end, status, source, created_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)`
    )
    .run(id, input.projectId, input.title, input.cycleStart, input.cycleEnd, input.source, createdAt)
  return getObjective(store, id)!
}

export function getObjective(store: AdeStore, objectiveId: string): Objective | null {
  const row = store.db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId) as
    | SqlRow
    | undefined
  return row ? rowToObjective(row) : null
}

export function getActiveObjective(store: AdeStore, projectId: string): Objective | null {
  const row = store.db
    .prepare(
      `SELECT * FROM objectives
       WHERE project_id = ? AND status = 'active'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(projectId) as SqlRow | undefined
  return row ? rowToObjective(row) : null
}

// getOverview 用：没有进行中的周期时取最近一个已结束的
export function getLatestClosedObjective(store: AdeStore, projectId: string): Objective | null {
  const row = store.db
    .prepare(
      `SELECT * FROM objectives
       WHERE project_id = ? AND status = 'closed'
       ORDER BY cycle_end DESC, created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(projectId) as SqlRow | undefined
  return row ? rowToObjective(row) : null
}

export function closeObjective(store: AdeStore, objectiveId: string, closedAt: string): void {
  store.db
    .prepare(`UPDATE objectives SET status = 'closed', closed_at = ? WHERE id = ?`)
    .run(closedAt, objectiveId)
}

// ==================== Key Results ====================

export interface CreateKeyResultInput {
  objectiveId: string
  projectId: string
  title: string
  metric: KrMetricSpec
  direction: KrDirection
  baseline: number
  target: number
  unit: string
  dataSource: string
  weight: number
  sortOrder: number
  createdAt?: string
}

export function createKeyResult(store: AdeStore, input: CreateKeyResultInput): KeyResult {
  const id = newId('kr')
  const now = input.createdAt ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO key_results (
        id, objective_id, project_id, title, metric_json, direction,
        baseline, target, unit, data_source, weight, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.objectiveId,
      input.projectId,
      input.title,
      JSON.stringify(input.metric),
      input.direction,
      input.baseline,
      input.target,
      input.unit,
      input.dataSource,
      input.weight,
      input.sortOrder,
      now,
      now
    )
  return getKeyResult(store, id)!
}

export function getKeyResult(store: AdeStore, keyResultId: string): KeyResult | null {
  const row = store.db.prepare('SELECT * FROM key_results WHERE id = ?').get(keyResultId) as
    | SqlRow
    | undefined
  return row ? rowToKeyResult(row) : null
}

export function listKeyResults(store: AdeStore, objectiveId: string): KeyResult[] {
  const rows = store.db
    .prepare('SELECT * FROM key_results WHERE objective_id = ? ORDER BY sort_order ASC, rowid ASC')
    .all(objectiveId) as SqlRow[]
  return rows.map(rowToKeyResult)
}

export interface UpdateKeyResultPatch {
  target?: number
  baseline?: number
  weight?: number
}

export function updateKeyResultRow(
  store: AdeStore,
  keyResultId: string,
  patch: UpdateKeyResultPatch
): KeyResult {
  const existing = getKeyResult(store, keyResultId)
  if (!existing) {
    throw new Error(`关键结果不存在: ${keyResultId}`)
  }
  store.db
    .prepare(
      `UPDATE key_results
       SET target = ?, baseline = ?, weight = ?, metric_json = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      patch.target ?? existing.target,
      patch.baseline ?? existing.baseline,
      patch.weight ?? existing.weight,
      JSON.stringify(patch.baseline == null ? existing.metric : { ...existing.metric, baselineUnknown: false }),
      nowIso(),
      keyResultId
    )
  return getKeyResult(store, keyResultId)!
}

// ==================== Project Memory ====================

export interface CreateProjectMemoryInput {
  projectId: string
  content: string
  source?: ProjectMemorySource
  sourceRetrospectiveId?: string | null
  createdAt?: string
}

function normalizeMemoryContent(content: string, enforceMaxChars: boolean): string {
  const trimmed = content.trim()
  if (trimmed.length === 0) {
    throw new Error('要记住的内容不能为空')
  }
  if (enforceMaxChars && Array.from(trimmed).length > PROJECT_MEMORY_LIMITS.entryChars) {
    throw new Error(`记忆内容过长，一条记忆最多 ${PROJECT_MEMORY_LIMITS.entryChars} 字`)
  }
  return trimmed
}

export function getProjectMemory(store: AdeStore, id: string): ProjectMemoryEntry | null {
  const row = store.db.prepare('SELECT * FROM project_memory WHERE id = ?').get(id) as
    | SqlRow
    | undefined
  return row ? rowToProjectMemoryEntry(row) : null
}

export function createProjectMemory(
  store: AdeStore,
  input: CreateProjectMemoryInput
): ProjectMemoryEntry {
  const id = newId('mem')
  const createdAt = input.createdAt ?? nowIso()
  const source: ProjectMemorySource = input.source ?? 'retro'
  // CEO 手动添加、「记住：」命令与管家自动写入（V1.5 管家写记忆）时强制校验 200 字上限：
  // 管家与 CEO 是同一条上限，不另设口径。
  const content = normalizeMemoryContent(input.content, source === 'ceo' || source === 'manager')
  let approvedContentHash: string | null = null
  if (input.sourceRetrospectiveId) {
    const report = store.getRetrospective(input.sourceRetrospectiveId)
    if (source !== 'retro' || !report || report.projectId !== input.projectId || report.reviewStatus !== 'approved') {
      throw new Error('项目记忆只能关联同项目已确认的复盘')
    }
    if (!report.report.lessons?.some((lesson) => lesson.trim() === content)) {
      throw new Error('项目记忆的内容必须与复盘已批准的经验原文一致')
    }
    approvedContentHash = createHash('sha256').update(content).digest('hex')
  }
  // 记忆与检索索引同事务写入（规格 §6.8）：包一层保存点，外层没有事务时也能原子提交
  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO project_memory (id, project_id, content, source, source_retrospective_id, created_at, approved_content_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.projectId, content, source, input.sourceRetrospectiveId ?? null, createdAt, approvedContentHash)
    syncContextIndexForMemory(store, { id, projectId: input.projectId, content, createdAt })
    return getProjectMemory(store, id)!
  })
}

/** 修改一条记忆的内容；不改动来源与创建时间，编辑不改变排序 */
export function updateProjectMemoryContent(
  store: AdeStore,
  id: string,
  content: string
): ProjectMemoryEntry {
  const existing = getProjectMemory(store, id)
  if (!existing) {
    throw new Error(`项目记忆不存在: ${id}`)
  }
  const normalized = normalizeMemoryContent(content, true)
  if (normalized === existing.content) return existing
  return withTransaction(store, () => {
    store.db
      .prepare('UPDATE project_memory SET content = ?, approved_content_hash = NULL WHERE id = ?')
      .run(normalized, id)
    // 内容变了要重写索引行（源哈希变了）；批准状态由查询时现算，这里不用管
    syncContextIndexForMemory(store, { id: existing.id, projectId: existing.projectId, content: normalized, createdAt: existing.createdAt })
    store.recordActivity({
      projectId: existing.projectId,
      actor: 'user',
      action: 'memory.update',
      eventType: 'project_memory_updated',
      decision: 'allowed',
      reason: '人工修改项目记忆',
      before: { id: existing.id, content: existing.content, source: existing.source, approvedContentHash: existing.approvedContentHash },
      after: { id: existing.id, content: normalized, source: existing.source, approvedContentHash: null }
    })
    return getProjectMemory(store, id)!
  })
}

export interface ReconfirmProjectMemoryOptions {
  /** 用户填写的确认说明（必填，记录到审计 reason 与 metadata.note） */
  note: string
  /** 操作者；缺省 'user'。只应由显式的人工确认入口调用，不能在自动流程里恢复批准 */
  actor?: string
}

/**
 * 显式确认当前记忆内容为新的已批准版本（FIX-05.2）。
 * - 只适用于关联了同项目、已批准复盘的 retro 记忆；
 * - 必须填写确认说明；
 * - 只写新的 approvedContentHash（当前 content 的 sha256），不改 content；
 * - 写 memory.reconfirm 审计：beforeJson/afterJson 含前后内容与 hash，metadata 含说明、操作者与时间。
 * 未调用本函数之前，编辑过的记忆 hash 为空，confirmedLessons / Planner 不会引用它。
 * 记忆内容不变，检索索引不用动（批准状态由查询时按 isApprovedRetroMemory 现算，规格 §6.5）。
 */
export function reconfirmProjectMemoryContent(
  store: AdeStore,
  id: string,
  options: ReconfirmProjectMemoryOptions
): ProjectMemoryEntry {
  const note = typeof options?.note === 'string' ? options.note.trim() : ''
  if (!note) {
    throw new Error('确认修改为新版本必须填写确认说明')
  }
  const existing = getProjectMemory(store, id)
  if (!existing) {
    throw new Error(`项目记忆不存在: ${id}`)
  }
  if (existing.source !== 'retro' || !existing.sourceRetrospectiveId) {
    throw new Error('只有关联了已批准复盘的 retro 记忆可以重新确认')
  }
  const retro = store.getRetrospective(existing.sourceRetrospectiveId)
  if (!retro || retro.projectId !== existing.projectId) {
    throw new Error('无法重新确认：来源复盘不存在或不属于本项目')
  }
  if (retro.reviewStatus !== 'approved') {
    throw new Error('无法重新确认：来源复盘尚未批准')
  }
  const newHash = createHash('sha256').update(existing.content).digest('hex')
  // 已是当前内容的有效批准版本：幂等返回，不重复写审计
  if (existing.approvedContentHash === newHash) return existing

  const actor = typeof options.actor === 'string' && options.actor.trim() ? options.actor.trim() : 'user'
  const confirmedAt = nowIso()
  const previousApprovedContentHash = existing.approvedContentHash ?? null
  const before = {
    id: existing.id,
    content: existing.content,
    source: existing.source,
    sourceRetrospectiveId: existing.sourceRetrospectiveId,
    approvedContentHash: previousApprovedContentHash
  }
  const after = { ...before, approvedContentHash: newHash }
  return withTransaction(store, () => {
    const result = store.db
      .prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ? AND content = ?')
      .run(newHash, id, existing.content)
    if (Number(result.changes) !== 1) {
      throw new Error('项目记忆在确认过程中被修改，请刷新后重试')
    }
    store.recordAudit({
      projectId: existing.projectId,
      actor,
      action: 'memory.reconfirm',
      eventType: 'project_memory_reconfirmed',
      decision: 'allowed',
      reason: note,
      beforeJson: JSON.stringify(before),
      afterJson: JSON.stringify(after),
      metadataJson: JSON.stringify({
        memoryId: existing.id,
        retrospectiveId: existing.sourceRetrospectiveId,
        note,
        confirmedBy: actor,
        confirmedAt,
        previousContent: existing.content,
        newContent: existing.content,
        previousApprovedContentHash,
        newApprovedContentHash: newHash
      })
    })
    return getProjectMemory(store, id)!
  })
}

/** 删除一条记忆；返回被删条目以便调用方获知所属项目，不存在时返回 null */
export function deleteProjectMemory(store: AdeStore, id: string): ProjectMemoryEntry | null {
  const existing = getProjectMemory(store, id)
  if (!existing) {
    return null
  }
  return withTransaction(store, () => {
    store.db.prepare('DELETE FROM project_memory WHERE id = ?').run(id)
    removeContextIndexRow(store, 'memory', id)
    return existing
  })
}

export function listProjectMemory(store: AdeStore, projectId: string): ProjectMemoryEntry[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM project_memory
       WHERE project_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToProjectMemoryEntry)
}
