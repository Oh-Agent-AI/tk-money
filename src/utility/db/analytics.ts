import type { Approval, AuditLog, CostEntry, Task, WorkbenchSummary } from '../../shared/contracts'
import {
  DailySpendScope,
  PlanConfirmationRecord,
  RecordActivityInput,
  RecordAuditInput,
  RecordCostInput,
  newId,
  nowIso,
  parseJsonArray,
  todayUtcPrefix,
  withTransaction,
  type SqlRow
} from './store-shared'
import { rowToApproval, rowToAuditLog, rowToCostEntry, rowToTask } from './rows'
import type { AdeStore } from './store'

function toOptionalJsonString(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

// ==================== Plan Confirmations ====================

export function savePlanConfirmation(store: AdeStore, previewToken: string, projectId: string, taskIds: string[]): void {
  const now = nowIso()
  store.db
    .prepare(
      `INSERT OR IGNORE INTO plan_confirmations (
        preview_token, project_id, task_ids_json, version, created_at
      ) VALUES (?, ?, ?, 1, ?)`
    )
    .run(previewToken, projectId, JSON.stringify(taskIds), now)
}

export function getPlanConfirmation(store: AdeStore, previewToken: string): PlanConfirmationRecord | null {
  const row = store.db
    .prepare('SELECT * FROM plan_confirmations WHERE preview_token = ?')
    .get(previewToken) as SqlRow | undefined
  if (!row) return null
  return {
    previewToken: String(row.preview_token),
    projectId: String(row.project_id),
    taskIds: parseJsonArray<string>(row.task_ids_json),
    version: row.version == null ? 1 : Number(row.version),
    createdAt: String(row.created_at)
  }
}

/** 项目下已确认的计划，最新优先。 */
export function listPlanConfirmations(store: AdeStore, projectId: string): PlanConfirmationRecord[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM plan_confirmations WHERE project_id = ? ORDER BY created_at DESC, rowid DESC'
    )
    .all(projectId) as SqlRow[]
  return rows.map((row) => ({
    previewToken: String(row.preview_token),
    projectId: String(row.project_id),
    taskIds: parseJsonArray<string>(row.task_ids_json),
    version: row.version == null ? 1 : Number(row.version),
    createdAt: String(row.created_at)
  }))
}

/** 读取项目最近的计划（计划版本计数的宿主真值来源）。 */
export function getLatestPlanConfirmation(
  store: AdeStore,
  projectId: string
): PlanConfirmationRecord | null {
  const row = store.db
    .prepare(
      'SELECT * FROM plan_confirmations WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    )
    .get(projectId) as SqlRow | undefined
  if (!row) return null
  return {
    previewToken: String(row.preview_token),
    projectId: String(row.project_id),
    taskIds: parseJsonArray<string>(row.task_ids_json),
    version: row.version == null ? 1 : Number(row.version),
    createdAt: String(row.created_at)
  }
}

/**
 * 成功应用一次 PlanPatch 后递增计划版本，并可同步计划覆盖的任务清单。
 * 提供 expectedVersion 时使用条件写，未命中返回 null；计划不存在或不属于项目时抛错。
 */
export function bumpPlanConfirmation(
  store: AdeStore,
  previewToken: string,
  projectId: string,
  nextTaskIds?: string[],
  expectedVersion?: number
): number | null {
  return withTransaction(store, () => {
    const current = getPlanConfirmation(store, previewToken)
    if (!current || current.projectId !== projectId) {
      throw new Error(`计划不存在或不属于当前项目: ${previewToken}`)
    }
    if (expectedVersion !== undefined) {
      const result = store.db
        .prepare(
          `UPDATE plan_confirmations
              SET version = ?, task_ids_json = ?
            WHERE preview_token = ? AND project_id = ? AND version = ?`
        )
        .run(
          expectedVersion + 1,
          JSON.stringify(nextTaskIds ?? current.taskIds),
          previewToken,
          projectId,
          expectedVersion
        )
      return Number(result.changes) === 1 ? expectedVersion + 1 : null
    }
    const nextVersion = current.version + 1
    if (nextTaskIds) {
      store.db
        .prepare('UPDATE plan_confirmations SET version = ?, task_ids_json = ? WHERE preview_token = ?')
        .run(nextVersion, JSON.stringify(nextTaskIds), previewToken)
    } else {
      store.db
        .prepare('UPDATE plan_confirmations SET version = ? WHERE preview_token = ?')
        .run(nextVersion, previewToken)
    }
    return nextVersion
  })
}

// ==================== Workbench Summary ====================

export function getWorkbenchSummary(store: AdeStore, projectId: string): WorkbenchSummary {
  const pendingApprovals = (
    store.db
      .prepare(
        `SELECT * FROM approvals
         WHERE project_id = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC`
      )
      .all(projectId) as SqlRow[]
  ).map(rowToApproval)

  const blockedTasks = (
    store.db
      .prepare(
        `SELECT * FROM tasks
         WHERE project_id = ?
           AND (
             status = 'needs_you'
             OR (
               blocked_reason IS NOT NULL
               AND TRIM(blocked_reason) != ''
               AND status NOT IN ('done', 'cancelled', 'failed')
             )
           )
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(projectId) as SqlRow[]
  ).map(rowToTask)

  const failedTasks = (
    store.db
      .prepare(
        `SELECT * FROM tasks
         WHERE project_id = ? AND status = 'failed'
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(projectId) as SqlRow[]
  ).map(rowToTask)

  const reviewTasks = (
    store.db
      .prepare(
        `SELECT * FROM tasks
         WHERE project_id = ? AND status = 'review'
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(projectId) as SqlRow[]
  ).map(rowToTask)

  return {
    projectId,
    pendingApprovals,
    blockedTasks,
    failedTasks,
    reviewTasks,
    totalActionCount:
      pendingApprovals.length +
      blockedTasks.length +
      failedTasks.length +
      reviewTasks.length
  }
}

// ==================== Costs & Daily Quotas ====================

export function recordCost(store: AdeStore, input: RecordCostInput): CostEntry {
  const id = newId('cost')
  const now = nowIso()

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO cost_entries (
          id, project_id, sku_id, account_track_id, task_id,
          provider, model, amount_usd, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.skuId ?? null,
        input.accountTrackId ?? null,
        input.taskId ?? null,
        input.provider,
        input.model,
        input.amountUsd,
        now
      )

    if (input.taskId) {
      store.db
        .prepare('UPDATE tasks SET actual_cost_usd = actual_cost_usd + ?, actual_cost_recorded = 1, updated_at = ? WHERE id = ?')
        .run(input.amountUsd, now, input.taskId)
    }

    const row = store.db.prepare('SELECT * FROM cost_entries WHERE id = ?').get(id) as SqlRow
    return rowToCostEntry(row)
  })
}

export function getDailySpend(store: AdeStore, scope: DailySpendScope): number {
  const today = todayUtcPrefix()
  const conditions: string[] = ['project_id = ?', "category = 'production'", 'substr(COALESCE(occurred_at, created_at), 1, 10) = ?']
  const params: Array<string> = [scope.projectId, today]

  if (scope.skuId) {
    conditions.push('sku_id = ?')
    params.push(scope.skuId)
  }
  if (scope.accountTrackId) {
    conditions.push('account_track_id = ?')
    params.push(scope.accountTrackId)
  }

  const row = store.db
    .prepare(`SELECT COALESCE(SUM(amount_usd), 0) AS total FROM cost_entries WHERE ${conditions.join(' AND ')}`)
    .get(...params) as SqlRow | undefined

  return Number(row?.total ?? 0)
}

export function getMonthlySpend(
  store: AdeStore,
  scope: {
    projectId: string
    skuId?: string | null
    accountTrackId?: string | null
  }
): number {
  const monthPrefix = `${new Date().toISOString().slice(0, 7)}%`
  const conditions: string[] = ['project_id = ?', "category = 'production'", 'COALESCE(occurred_at, created_at) LIKE ?']
  const params: Array<string> = [scope.projectId, monthPrefix]

  if (scope.skuId) {
    conditions.push('sku_id = ?')
    params.push(scope.skuId)
  }
  if (scope.accountTrackId) {
    conditions.push('account_track_id = ?')
    params.push(scope.accountTrackId)
  }

  const row = store.db
    .prepare(`SELECT COALESCE(SUM(amount_usd), 0) AS total FROM cost_entries WHERE ${conditions.join(' AND ')}`)
    .get(...params) as SqlRow | undefined

  return Number(row?.total ?? 0)
}

export function getDailyPublishCount(store: AdeStore, accountTrackId: string): number {
  const today = todayUtcPrefix()
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM publish_records
       WHERE account_track_id = ?
         AND substr(published_at, 1, 10) = ?`
    )
    .get(accountTrackId, today) as SqlRow | undefined

  return Number(row?.cnt ?? 0)
}

export function getLastPublishTimestamp(store: AdeStore, accountTrackId: string): string | null {
  const row = store.db
    .prepare('SELECT MAX(published_at) AS last_at FROM publish_records WHERE account_track_id = ?')
    .get(accountTrackId) as SqlRow | undefined

  return row?.last_at == null ? null : String(row.last_at)
}

// ==================== Audit Logs & Activity ====================

export function listAuditLogs(store: AdeStore, projectId?: string, limit = 100, taskId?: string): AuditLog[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const conditions: string[] = []
  const params: Array<string | number> = []

  if (projectId) {
    conditions.push('project_id = ?')
    params.push(projectId)
  }
  if (taskId) {
    conditions.push('task_id = ?')
    params.push(taskId)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  params.push(safeLimit)

  const rows = store.db
    .prepare(
      `SELECT * FROM audit_logs ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    )
    .all(...params) as SqlRow[]

  return rows.map(rowToAuditLog)
}

export function recordAudit(store: AdeStore, input: RecordAuditInput): AuditLog {
  const id = newId('aud')
  const now = nowIso()

  store.db
    .prepare(
      `INSERT INTO audit_logs (
        id, project_id, account_track_id, task_id,
        actor, action, event_type, decision, reason,
        before_json, after_json, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId ?? null,
      input.accountTrackId ?? null,
      input.taskId ?? null,
      input.actor,
      input.action,
      input.eventType ?? 'audit',
      input.decision,
      input.reason ?? null,
      input.beforeJson ?? null,
      input.afterJson ?? null,
      input.metadataJson ?? '{}',
      now
    )

  const row = store.db.prepare('SELECT * FROM audit_logs WHERE id = ?').get(id) as SqlRow
  return rowToAuditLog(row)
}

export function recordActivity(store: AdeStore, input: RecordActivityInput): AuditLog {
  return recordAudit(store, {
    projectId: input.projectId ?? null,
    accountTrackId: input.accountTrackId ?? null,
    taskId: input.taskId ?? null,
    actor: input.actor,
    action: input.action,
    eventType: input.eventType,
    decision: input.decision ?? 'allowed',
    reason: input.reason ?? null,
    beforeJson: toOptionalJsonString(input.before),
    afterJson: toOptionalJsonString(input.after),
    metadataJson: JSON.stringify(input.metadata ?? {})
  })
}
