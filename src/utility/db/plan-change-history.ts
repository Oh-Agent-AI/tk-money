import { createHash } from 'node:crypto'
import type {
  PlanChangeDiffView,
  PlanPatchHistoryEntryView,
  PlanTaskSnapshotView
} from '../../shared/d5d-board-contracts'
import type { PlanChange } from '../../shared/manager-contracts'
import type { TeamDecisionRecord, TeamProgressWriteback } from '../../shared/team-contracts'
import { newId, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export const TEAM_DECISION_AUDIT_ACTION = 'team.decision_recorded'
export const TEAM_PROGRESS_AUDIT_ACTION = 'team.progress_writeback'

export function teamDecisionAuditId(...parts: Array<string | number>): string {
  const hash = createHash('sha256').update(parts.map(String).join('\u001f'), 'utf8').digest('hex')
  return `tdec_${hash.slice(0, 32)}`
}

function parseDecisionAuditRow(row: SqlRow): TeamDecisionRecord | null {
  try {
    const parsed = JSON.parse(String(row.metadata_json ?? '{}')) as TeamDecisionRecord
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * E5 决策留痕：写入既有 audit_logs，以确定性 id + ON CONFLICT(id) DO NOTHING 原子抢占首次写入。
 * onFirstInsert 在同一事务内执行，返回补丁字段合并后落库；抛错则整笔回滚，不留半截记录。
 */
export function writeTeamDecisionRecord(
  store: AdeStore,
  record: TeamDecisionRecord,
  onFirstInsert?: () => Partial<TeamDecisionRecord> | void
): { record: TeamDecisionRecord; created: boolean } {
  return withTransaction(store, () => {
    const decisionFlag = record.status === 'effective' ? 'allowed' : record.status === 'proposed' ? 'needs_you' : 'blocked'
    const claim = store.db.prepare(`
      INSERT INTO audit_logs (
        id, project_id, account_track_id, task_id, actor, action, event_type,
        decision, reason, before_json, after_json, metadata_json, created_at
      ) VALUES (?, ?, NULL, NULL, ?, ?, 'team_decision', ?, ?, NULL, NULL, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(
      record.id,
      record.projectId,
      record.confirmedBy ?? 'host',
      TEAM_DECISION_AUDIT_ACTION,
      decisionFlag,
      record.content.slice(0, 1000),
      JSON.stringify(record),
      record.createdAt
    )
    const row = store.db.prepare('SELECT * FROM audit_logs WHERE id = ?').get(record.id) as SqlRow | undefined
    if (Number(claim.changes) !== 1) {
      const existing = row ? parseDecisionAuditRow(row) : null
      return { record: existing ?? record, created: false }
    }
    if (!onFirstInsert) return { record, created: true }
    const patch = onFirstInsert() ?? {}
    const finalRecord: TeamDecisionRecord = {
      ...record,
      ...patch,
      id: record.id,
      projectId: record.projectId,
      createdAt: record.createdAt
    }
    const finalFlag = finalRecord.status === 'effective'
      ? 'allowed'
      : finalRecord.status === 'proposed'
        ? 'needs_you'
        : 'blocked'
    store.db.prepare('UPDATE audit_logs SET decision = ?, reason = ?, metadata_json = ? WHERE id = ?')
      .run(finalFlag, finalRecord.content.slice(0, 1000), JSON.stringify(finalRecord), record.id)
    return { record: finalRecord, created: true }
  })
}

export function listTeamDecisionAuditRows(store: AdeStore, projectId: string): TeamDecisionRecord[] {
  const rows = store.db.prepare(
    'SELECT * FROM audit_logs WHERE project_id = ? AND action = ? ORDER BY rowid ASC'
  ).all(projectId, TEAM_DECISION_AUDIT_ACTION) as SqlRow[]
  return rows.flatMap((row) => {
    const parsed = parseDecisionAuditRow(row)
    return parsed ? [parsed] : []
  })
}

export function appendTeamProgressWritebackAudit(store: AdeStore, writeback: TeamProgressWriteback): void {
  store.db.prepare(`
    INSERT INTO audit_logs (
      id, project_id, account_track_id, task_id, actor, action, event_type,
      decision, reason, before_json, after_json, metadata_json, created_at
    ) VALUES (?, ?, NULL, NULL, 'host', ?, 'team_progress_writeback', 'allowed', ?, NULL, NULL, ?, ?)
  `).run(
    newId('tprog'),
    writeback.projectId,
    TEAM_PROGRESS_AUDIT_ACTION,
    writeback.progressText.slice(0, 1000),
    JSON.stringify(writeback),
    writeback.occurredAt
  )
}

/** 原始进度回写审计：按落库顺序全量返回，绝不在审计层折叠。 */
export function listTeamProgressWritebackAudits(
  store: AdeStore,
  projectId: string
): TeamProgressWriteback[] {
  const rows = store.db.prepare(
    'SELECT metadata_json FROM audit_logs WHERE project_id = ? AND action = ? ORDER BY rowid ASC'
  ).all(projectId, TEAM_PROGRESS_AUDIT_ACTION) as SqlRow[]
  return rows.flatMap((row) => {
    try {
      const parsed = JSON.parse(String(row.metadata_json ?? '{}')) as TeamProgressWriteback
      return parsed && parsed.projectId === projectId ? [parsed] : []
    } catch {
      return []
    }
  })
}

interface PlanPatchAuditMetadata {
  planId?: unknown
  previousVersion?: unknown
  version?: unknown
  patchReason?: unknown
  changes?: unknown
  addedTaskIds?: unknown
  changedTaskIds?: unknown
  affectedTaskIds?: unknown
  before?: unknown
  after?: unknown
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function snapshotList(value: unknown): PlanTaskSnapshotView[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.taskId !== 'string' || typeof row.title !== 'string' || typeof row.status !== 'string') return []
    return [{
      taskId: row.taskId,
      key: stringOrNull(row.key),
      title: row.title,
      status: row.status as PlanTaskSnapshotView['status'],
      priority: typeof row.priority === 'string' ? row.priority : 'P1',
      dependsOnTaskIds: stringArray(row.dependsOnTaskIds),
      inputPorts: stringArray(row.inputPorts),
      requiredCheckTaskIds: stringArray(row.requiredCheckTaskIds),
      estimatedCostUsd: typeof row.estimatedCostUsd === 'number' ? row.estimatedCostUsd : 0
    }]
  })
}

function describeChange(
  change: PlanChange,
  before: readonly PlanTaskSnapshotView[],
  after: readonly PlanTaskSnapshotView[],
  taskTitles: ReadonlyMap<string, string>
): PlanChangeDiffView {
  const byKey = (key: string | null): { before: PlanTaskSnapshotView | null; after: PlanTaskSnapshotView | null; taskId: string | null } => {
    const beforeTask = before.find((item) => item.key === key) ?? null
    const afterTask = after.find((item) => item.key === key) ?? null
    return { before: beforeTask, after: afterTask, taskId: afterTask?.taskId ?? beforeTask?.taskId ?? null }
  }
  const titleOfTaskId = (id: string): string => {
    const found = [...before, ...after].find((item) => item.taskId === id)
    return found?.title ?? taskTitles.get(id) ?? id
  }
  switch (change.type) {
    case 'add_task': {
      const added = after.find((item) => item.key === change.item.key) ?? null
      const deps = added?.dependsOnTaskIds.map(titleOfTaskId) ?? []
      const parts = [`新增任务「${change.item.title}」`]
      if (deps.length > 0) parts.push(`依赖：${deps.join('、')}`)
      if (added?.inputPorts.length) parts.push(`输入端口：${added.inputPorts.join('、')}`)
      if (added?.requiredCheckTaskIds.length) parts.push(`必需检查 ${added.requiredCheckTaskIds.length} 项`)
      if (typeof change.item.estimatedCostUsd === 'number') parts.push(`预估费用 ${change.item.estimatedCostUsd}`)
      return { type: change.type, taskKey: change.item.key, taskId: added?.taskId ?? null, summary: parts.join('；') }
    }
    case 'update_pending_task': {
      const target = byKey(change.taskKey)
      const fields = Object.keys(change.patch).filter((key) => (change.patch as Record<string, unknown>)[key] !== undefined)
      const title = target.after?.title ?? target.before?.title ?? change.taskKey
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `更新任务「${title}」：${fields.join('、') || '无字段变更'}`
      }
    }
    case 'update_priority': {
      const target = byKey(change.taskKey)
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」优先级 ${target.before?.priority ?? '?'} → ${change.priority}`
      }
    }
    case 'update_dependencies': {
      const target = byKey(change.taskKey)
      const beforeDeps = (target.before?.dependsOnTaskIds ?? []).map(titleOfTaskId)
      const afterDeps = (target.after?.dependsOnTaskIds ?? change.dependsOnKeys).map((entry) => {
        const resolved = after.find((item) => item.key === entry || item.taskId === entry)
        return resolved?.title ?? taskTitles.get(entry) ?? entry
      })
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」依赖 ${beforeDeps.length ? beforeDeps.join('、') : '无'} → ${afterDeps.length ? afterDeps.join('、') : '无'}`
      }
    }
    case 'update_bindings': {
      const target = byKey(change.taskKey)
      const beforePorts = target.before?.inputPorts ?? []
      const afterPorts = target.after?.inputPorts ?? []
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `任务「${target.after?.title ?? target.before?.title ?? change.taskKey}」输入端口 ${beforePorts.join('、') || '无'} → ${afterPorts.join('、') || '无'}`
      }
    }
    case 'cancel_pending_task': {
      const target = byKey(change.taskKey)
      return {
        type: change.type,
        taskKey: change.taskKey,
        taskId: target.taskId,
        summary: `取消待执行任务「${target.before?.title ?? target.after?.title ?? change.taskKey}」：${change.reason}`
      }
    }
  }
}

function parseHistoryEntry(row: SqlRow, taskTitles: ReadonlyMap<string, string>): {
  entry: PlanPatchHistoryEntryView
  planId: string | null
  affectedTaskIds: string[]
} {
  let metadata: PlanPatchAuditMetadata = {}
  try {
    metadata = JSON.parse(String(row.metadata_json ?? '{}')) as PlanPatchAuditMetadata
  } catch {
    metadata = {}
  }
  const before = snapshotList(metadata.before)
  const after = snapshotList(metadata.after)
  const rawChanges = Array.isArray(metadata.changes) ? metadata.changes as PlanChange[] : null
  const structuredDiff = Boolean(rawChanges && rawChanges.length > 0 && before.length > 0 && after.length > 0)
  const changes = structuredDiff
    ? rawChanges!.map((change) => describeChange(change, before, after, taskTitles))
    : []
  const reason = stringOrNull(metadata.patchReason)
  const affectedTaskIds = [
    ...new Set([
      ...stringArray(metadata.affectedTaskIds),
      ...stringArray(metadata.addedTaskIds),
      ...stringArray(metadata.changedTaskIds),
      ...before.map((item) => item.taskId),
      ...after.map((item) => item.taskId)
    ])
  ]
  return {
    planId: stringOrNull(metadata.planId),
    affectedTaskIds,
    entry: {
      id: String(row.id),
      planId: stringOrNull(metadata.planId),
      previousVersion: numberOrNull(metadata.previousVersion),
      version: numberOrNull(metadata.version),
      reason,
      appliedAt: String(row.created_at),
      actor: String(row.actor),
      changes,
      before,
      after,
      structuredDiff,
      note: structuredDiff ? null : '历史未记录：该记录没有结构化差异，不从当前图反推旧图'
    }
  }
}

/**
 * D5-D D5D-04：只从宿主成功回执（manager.plan_patch_applied 审计）投影已应用历史。
 * 拒绝或过期提议不会出现在这里；旧记录缺少结构化差异时明确标记「历史未记录」。
 */
export function getPlanPatchHistory(
  store: AdeStore,
  projectId: string,
  options: { taskId?: string | null; planId?: string | null } = {}
): PlanPatchHistoryEntryView[] {
  const project = String(projectId ?? '').trim()
  if (!project) throw new Error('projectId 必须是非空字符串')
  const rows = store.db
    .prepare(
      `SELECT * FROM audit_logs
        WHERE project_id = ? AND action = 'manager.plan_patch_applied' AND decision = 'allowed'
        ORDER BY created_at DESC, rowid DESC`
    )
    .all(project) as SqlRow[]
  const taskId = options.taskId ? String(options.taskId).trim() : null
  const planId = options.planId ? String(options.planId).trim() : null
  const taskTitles = new Map(store.listTasks(project).map((task) => [task.id, task.title]))
  const entries: PlanPatchHistoryEntryView[] = []
  for (const row of rows) {
    const parsed = parseHistoryEntry(row, taskTitles)
    if (planId && parsed.planId !== planId) continue
    if (taskId && !parsed.affectedTaskIds.includes(taskId)) continue
    entries.push(parsed.entry)
  }
  return entries
}

export function getTaskPlanPatchHistory(
  store: AdeStore,
  projectId: string,
  taskId: string
): PlanPatchHistoryEntryView[] {
  return getPlanPatchHistory(store, projectId, { taskId })
}

function resolveUserMemberId(store: AdeStore, projectId: string, actor: string | null | undefined): string | null {
  if (!actor) return null
  const row = store.db.prepare(
    "SELECT id FROM team_members WHERE project_id = ? AND id = ? AND kind = 'user'"
  ).get(projectId, actor) as SqlRow | undefined
  return row ? String(row.id) : null
}

export function recordPlanConfirmationDecisionAudit(
  store: AdeStore,
  input: {
    projectId: string
    previewToken: string
    previewVersion: number | null
    version: number
    taskIds: string[]
    actor: string
    sourceMessageId?: string | null
    cardBotMessageId?: string | null
    sprintId?: string | null
    objectiveId?: string | null
    selectedKeys?: string[] | null
    summary?: string | null
    estimatedCostUsd?: number | null
    outcome?: string
    createdAt: string
  }
): { record: TeamDecisionRecord; created: boolean } {
  const sourceMessageId = input.sourceMessageId ?? null
  const record: TeamDecisionRecord = {
    id: teamDecisionAuditId('plan_confirmation', input.projectId, input.previewToken),
    projectId: input.projectId,
    kind: 'plan_confirmation',
    status: 'effective',
    title: input.summary?.trim() || `确认计划（版本 ${input.version}）`,
    content: input.summary?.trim()
      ? `${input.summary.trim()}（计划版本 ${input.version}）`
      : `确认计划预览 ${input.previewToken}，生效版本 ${input.version}`,
    source: {
      kind: 'plan_confirmation',
      refId: input.previewToken,
      messageId: sourceMessageId,
      previewToken: input.previewToken,
      cardBotMessageId: input.cardBotMessageId ?? null
    },
    sourceMessageId,
    confirmedBy: input.actor,
    confirmerMemberId: resolveUserMemberId(store, input.projectId, input.actor),
    scope: {
      taskIds: [...input.taskIds],
      selectedKeys: input.selectedKeys ? [...input.selectedKeys] : null,
      sprintId: input.sprintId ?? null,
      objectiveId: input.objectiveId ?? null,
      estimatedCostUsd: input.estimatedCostUsd ?? null,
      summary: input.summary ?? null
    },
    planId: input.previewToken,
    previewVersion: input.previewVersion,
    previousVersion: null,
    effectiveVersion: input.version,
    dedupeKey: `plan_confirmation:${input.projectId}:${input.previewToken}`,
    originSurface: sourceMessageId ? 'chat' : 'card',
    result: { previewToken: input.previewToken, outcome: input.outcome ?? 'confirmed' },
    createdAt: input.createdAt
  }
  return writeTeamDecisionRecord(store, record)
}

export function recordPlanPatchDecisionAudit(
  store: AdeStore,
  input: {
    projectId: string
    planId: string
    previousVersion: number
    version: number
    reason: string
    taskIds: string[]
    addedTaskIds: string[]
    changedTaskIds: string[]
    actor?: string
    sourceMessageId?: string | null
    cardBotMessageId?: string | null
    createdAt: string
  }
): { record: TeamDecisionRecord; created: boolean } {
  const actor = input.actor ?? 'manager'
  const sourceMessageId = input.sourceMessageId ?? null
  const affected = [...new Set([...input.addedTaskIds, ...input.changedTaskIds])]
  const record: TeamDecisionRecord = {
    id: teamDecisionAuditId('plan_patch', input.projectId, input.planId, input.version),
    projectId: input.projectId,
    kind: 'plan_patch',
    status: 'effective',
    title: `计划变更至版本 ${input.version}`,
    content: `PlanPatch 已应用（${input.reason}）：版本 ${input.previousVersion} → ${input.version}`,
    source: {
      kind: 'plan_patch',
      refId: input.planId,
      messageId: sourceMessageId,
      previewToken: input.planId,
      cardBotMessageId: input.cardBotMessageId ?? null
    },
    sourceMessageId,
    confirmedBy: actor,
    confirmerMemberId: resolveUserMemberId(store, input.projectId, actor),
    scope: {
      taskIds: [...input.taskIds],
      summary: `${input.reason}；新增 ${input.addedTaskIds.length} 项，变更 ${affected.length} 项`
    },
    planId: input.planId,
    previewVersion: null,
    previousVersion: input.previousVersion,
    effectiveVersion: input.version,
    dedupeKey: `plan_patch:${input.projectId}:${input.planId}:${input.version}`,
    originSurface: sourceMessageId ? 'chat' : 'manager',
    result: {
      planId: input.planId,
      previousVersion: input.previousVersion,
      version: input.version,
      addedTaskIds: [...input.addedTaskIds],
      changedTaskIds: [...input.changedTaskIds]
    },
    createdAt: input.createdAt
  }
  return writeTeamDecisionRecord(store, record)
}

export function recordActionReceiptDecisionAudit(
  store: AdeStore,
  input: {
    projectId: string
    dedupeRef: string
    actionId: string
    actionKind: string
    receiptStatus: string
    title?: string
    reason?: string | null
    data?: unknown
    confirmedBy?: string | null
    confirmerMemberId?: string | null
    sourceMessageId?: string | null
    cardBotMessageId?: string | null
    planId?: string | null
    effectiveVersion?: number | null
    taskIds?: string[]
    originSurface?: string | null
    createdAt: string
  }
): { record: TeamDecisionRecord; created: boolean } {
  const effective = input.receiptStatus === 'applied'
  const title = input.title?.trim() || `动作 ${input.actionKind}（${input.receiptStatus}）`
  const reasonSuffix = input.reason ? `：${input.reason}` : ''
  const record: TeamDecisionRecord = {
    id: teamDecisionAuditId('action_receipt', input.projectId, input.dedupeRef),
    projectId: input.projectId,
    kind: 'action_receipt',
    status: effective ? 'effective' : 'proposed',
    title,
    content: `${title}${reasonSuffix}`,
    source: {
      kind: 'action_receipt',
      refId: input.actionId,
      messageId: input.sourceMessageId ?? null,
      actionId: input.actionId,
      cardBotMessageId: input.cardBotMessageId ?? null
    },
    sourceMessageId: input.sourceMessageId ?? null,
    confirmedBy: input.confirmedBy ?? null,
    confirmerMemberId: input.confirmerMemberId ?? resolveUserMemberId(store, input.projectId, input.confirmedBy),
    scope: {
      taskIds: input.taskIds ? [...input.taskIds] : []
    },
    planId: input.planId ?? null,
    previewVersion: null,
    effectiveVersion: input.effectiveVersion ?? null,
    dedupeKey: `action_receipt:${input.projectId}:${input.dedupeRef}`,
    originSurface: input.originSurface ?? (input.sourceMessageId ? 'chat' : 'manager'),
    result: {
      actionKind: input.actionKind,
      receiptStatus: input.receiptStatus,
      ...(input.data === undefined ? {} : { data: input.data })
    },
    createdAt: input.createdAt
  }
  return writeTeamDecisionRecord(store, record)
}
