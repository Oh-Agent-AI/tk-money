/**
 * OPT-4C（一）：MEMORY.md 定时整理（可审查 Diff + 一键 Undo 回滚）。
 *
 * 原则：
 * - 整理前先生成可审查 Diff（去重完全相同或仅空白差异的记忆条目）；
 * - 执行整理前在 app_settings 保存完整可回滚快照（含条目与原 MEMORY.md），支持一键 Undo 恢复；
 * - 严格沿用 writeMemoryFileSync 的所有权护栏，绝不覆盖非 tk-money 生成的 MEMORY.md。
 */
import { randomUUID } from 'node:crypto'
import type { ProjectMemoryEntry } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { nowIso } from '../db/store-shared'
import { renderMemoryMarkdown, writeMemoryFileSync } from './memory-file'

const UNDO_KEY_PREFIX = 'memory_upkeep_undo:'

export interface MemoryUpkeepDiffLine {
  kind: 'context' | 'removed' | 'added'
  text: string
}

export interface MemoryUpkeepPreview {
  projectId: string
  hasChanges: boolean
  duplicateEntryIds: string[]
  beforeCount: number
  afterCount: number
  beforeMarkdown: string
  afterMarkdown: string
  diffLines: MemoryUpkeepDiffLine[]
  summary: string
}

export interface MemoryUpkeepApplyResult {
  applied: boolean
  snapshotId: string | null
  removedCount: number
  diffLines: MemoryUpkeepDiffLine[]
  fileError: string | null
  undoAvailable: boolean
}

export interface MemoryUpkeepUndoResult {
  restored: boolean
  restoredEntryCount: number
  fileError: string | null
}

interface UpkeepUndoSnapshot {
  snapshotId: string
  projectId: string
  createdAt: string
  entries: Array<{
    id: string
    content: string
    source: ProjectMemoryEntry['source']
    createdAt: string
  }>
}

function undoKey(projectId: string): string {
  return `${UNDO_KEY_PREFIX}${projectId}`
}

function normalizeMemoryText(content: string): string {
  return content.replace(/\s+/g, ' ').trim().toLowerCase()
}

function computeLineDiff(before: string, after: string): MemoryUpkeepDiffLine[] {
  const beforeLines = before.split('\n')
  const afterLines = after.split('\n')
  const afterRemaining = new Map<string, number>()
  for (const line of afterLines) {
    afterRemaining.set(line, (afterRemaining.get(line) ?? 0) + 1)
  }
  const out: MemoryUpkeepDiffLine[] = []
  for (const line of beforeLines) {
    const count = afterRemaining.get(line) ?? 0
    if (count > 0) {
      afterRemaining.set(line, count - 1)
      out.push({ kind: 'context', text: line })
    } else {
      out.push({ kind: 'removed', text: line })
    }
  }
  for (const [line, count] of afterRemaining.entries()) {
    for (let i = 0; i < count; i += 1) {
      out.push({ kind: 'added', text: line })
    }
  }
  return out
}

export function previewMemoryUpkeep(store: AdeStore, projectId: string): MemoryUpkeepPreview {
  const project = store.getProject(projectId)
  if (!project) throw new Error(`项目不存在：${projectId}`)

  const entries = store.listProjectMemory(projectId)
  const kept: ProjectMemoryEntry[] = []
  const duplicateEntryIds: string[] = []
  const seen = new Set<string>()

  // 按时间正序保留最早出现的一条，去重同来源同内容的重复记忆
  const chronological = [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const entry of chronological) {
    const key = `${entry.source}::${normalizeMemoryText(entry.content)}`
    if (!normalizeMemoryText(entry.content) || seen.has(key)) {
      duplicateEntryIds.push(entry.id)
      continue
    }
    seen.add(key)
    kept.push(entry)
  }

  const beforeMarkdown = renderMemoryMarkdown(project, entries)
  const afterMarkdown = renderMemoryMarkdown(project, kept)
  const hasChanges = duplicateEntryIds.length > 0 || beforeMarkdown !== afterMarkdown
  const diffLines = hasChanges ? computeLineDiff(beforeMarkdown, afterMarkdown) : []

  return {
    projectId,
    hasChanges,
    duplicateEntryIds,
    beforeCount: entries.length,
    afterCount: kept.length,
    beforeMarkdown,
    afterMarkdown,
    diffLines,
    summary: hasChanges
      ? `发现 ${duplicateEntryIds.length} 条重复或空白记忆条目，整理后保留 ${kept.length} 条`
      : '当前记忆无重复项，无需整理'
  }
}

export function applyMemoryUpkeep(store: AdeStore, projectId: string): MemoryUpkeepApplyResult {
  const preview = previewMemoryUpkeep(store, projectId)
  if (!preview.hasChanges) {
    return {
      applied: false,
      snapshotId: null,
      removedCount: 0,
      diffLines: [],
      fileError: null,
      undoAvailable: hasMemoryUpkeepUndo(store, projectId)
    }
  }

  const entries = store.listProjectMemory(projectId)
  const snapshot: UpkeepUndoSnapshot = {
    snapshotId: `mem_undo_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    projectId,
    createdAt: nowIso(),
    entries: entries.map((e) => ({
      id: e.id,
      content: e.content,
      source: e.source,
      createdAt: e.createdAt
    }))
  }

  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(undoKey(projectId), JSON.stringify(snapshot), nowIso())

  const delStmt = store.db.prepare('DELETE FROM project_memory WHERE id = ? AND project_id = ?')
  for (const id of preview.duplicateEntryIds) {
    delStmt.run(id, projectId)
  }

  const writeResult = writeMemoryFileSync(store, projectId)
  return {
    applied: true,
    snapshotId: snapshot.snapshotId,
    removedCount: preview.duplicateEntryIds.length,
    diffLines: preview.diffLines,
    fileError: writeResult.error,
    undoAvailable: true
  }
}

export function hasMemoryUpkeepUndo(store: AdeStore, projectId: string): boolean {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(undoKey(projectId)) as { value?: string } | undefined
  return Boolean(row?.value)
}

export function undoMemoryUpkeep(store: AdeStore, projectId: string): MemoryUpkeepUndoResult {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(undoKey(projectId)) as { value?: string } | undefined
  if (!row?.value) {
    return { restored: false, restoredEntryCount: 0, fileError: null }
  }
  const snapshot = JSON.parse(row.value) as UpkeepUndoSnapshot

  store.db.prepare('DELETE FROM project_memory WHERE project_id = ?').run(projectId)
  const insertStmt = store.db.prepare(
    'INSERT INTO project_memory (id, project_id, content, source, created_at) VALUES (?, ?, ?, ?, ?)'
  )
  for (const entry of snapshot.entries) {
    insertStmt.run(entry.id, projectId, entry.content, entry.source, entry.createdAt)
  }
  store.db.prepare('DELETE FROM app_settings WHERE key = ?').run(undoKey(projectId))

  const writeResult = writeMemoryFileSync(store, projectId)
  return {
    restored: true,
    restoredEntryCount: snapshot.entries.length,
    fileError: writeResult.error
  }
}
