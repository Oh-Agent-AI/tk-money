/**
 * Manager 跨回合状态：已应用动作幂等账本、计划任务 key 映射与用量累计。
 *
 * 账本只记录 applied 的动作；rejected / approval_required / conflict 不写入，
 * 因为它们没有改变状态，模型可以在修正参数后重试。
 */
import type {
  ManagerActionEnvelope,
  ManagerActionReceipt
} from '../../shared/manager-contracts'
import type { PlanConfirmationRecord } from './store-shared'
import { nowIso, type SqlRow } from './store-shared'
import { listPlanConfirmations } from './analytics'
import type { AdeStore } from './store'

export interface ManagerActionUsage {
  recoveryAttemptsUsed: number
  additionalTasksUsed: number
}

export interface ManagerActionAppliedRecord {
  projectId: string
  actionId: string
  actionKind: string
  targetRef: string
  envelope: ManagerActionEnvelope
  receipt: ManagerActionReceipt
  recoveryAttempts: number
  addedTasks: number
  /** 应用这个动作的 Manager 回合；回合崩溃后重试时据此把已生效的回执回喂给模型（INT-15） */
  turnId: string | null
  createdAt: string
}

function addedTaskCount(envelope: ManagerActionEnvelope, receipt: ManagerActionReceipt): number {
  if (envelope.action.kind === 'delegate_member_work') {
    const data = receipt.data as { pendingConfirmation?: boolean; recoveredFailedTask?: boolean } | undefined
    return envelope.action.payload.taskDraft && data?.pendingConfirmation === false ? 1 : 0
  }
  if (envelope.action.kind !== 'propose_plan_patch') return 0
  return envelope.action.payload.changes.filter((change) => change.type === 'add_task').length
}

function recoveryAttemptCount(envelope: ManagerActionEnvelope, receipt: ManagerActionReceipt): number {
  if (envelope.action.kind === 'delegate_member_work') {
    const data = receipt.data as { pendingConfirmation?: boolean; recoveredFailedTask?: boolean } | undefined
    return data?.recoveredFailedTask === true ? 1 : 0
  }
  return envelope.action.kind === 'resolve_blocker' && envelope.action.payload.strategy === 'retry' ? 1 : 0
}

function toManagerActionAppliedRecord(row: SqlRow): ManagerActionAppliedRecord {
  return {
    projectId: String(row.project_id),
    actionId: String(row.action_id),
    actionKind: String(row.action_kind),
    targetRef: String(row.target_ref),
    envelope: JSON.parse(String(row.envelope_json)) as ManagerActionEnvelope,
    receipt: JSON.parse(String(row.receipt_json)) as ManagerActionReceipt,
    recoveryAttempts: Number(row.recovery_attempts),
    addedTasks: Number(row.added_tasks),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    createdAt: String(row.created_at)
  }
}

/** 某项目已经成功应用过的管理动作（幂等/依赖判断的唯一真源）。 */
export function isManagerActionRecorded(
  store: AdeStore,
  projectId: string,
  actionId: string
): boolean {
  const row = store.db
    .prepare('SELECT 1 AS ok FROM manager_action_ledger WHERE project_id = ? AND action_id = ?')
    .get(projectId, actionId) as SqlRow | undefined
  return Boolean(row)
}

/** 读取当前项目与 actionId 对应的首次已应用动作及原回执。 */
export function findManagerActionRecord(
  store: AdeStore,
  projectId: string,
  actionId: string
): ManagerActionAppliedRecord | null {
  const row = store.db
    .prepare('SELECT * FROM manager_action_ledger WHERE project_id = ? AND action_id = ?')
    .get(projectId, actionId) as SqlRow | undefined
  return row ? toManagerActionAppliedRecord(row) : null
}

/** 跨回合累计的自动恢复次数 / 新增任务数（用于 ManagerPolicy 上限）。 */
export function readManagerActionUsage(store: AdeStore, projectId: string): ManagerActionUsage {
  const row = store.db
    .prepare(
      `SELECT COALESCE(SUM(recovery_attempts), 0) AS recovery,
              COALESCE(SUM(added_tasks), 0) AS added
         FROM manager_action_ledger WHERE project_id = ?`
    )
    .get(projectId) as SqlRow | undefined
  return {
    recoveryAttemptsUsed: Number(row?.recovery ?? 0),
    additionalTasksUsed: Number(row?.added ?? 0)
  }
}

export function listManagerActionLedger(
  store: AdeStore,
  projectId: string
): ManagerActionAppliedRecord[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM manager_action_ledger WHERE project_id = ? ORDER BY created_at ASC, rowid ASC'
    )
    .all(projectId) as SqlRow[]
  return rows.map(toManagerActionAppliedRecord)
}

/** 某几个回合已经应用的动作：事件重试前先核对这些回执，只继续未完成的部分。 */
export function listManagerActionsByTurns(
  store: AdeStore,
  projectId: string,
  turnIds: readonly (string | null)[]
): ManagerActionAppliedRecord[] {
  const wanted = [...new Set(turnIds.filter((id): id is string => Boolean(id)))]
  if (wanted.length === 0) return []
  const placeholders = wanted.map(() => '?').join(', ')
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_action_ledger
        WHERE project_id = ? AND turn_id IN (${placeholders})
        ORDER BY created_at ASC, rowid ASC`
    )
    .all(projectId, ...wanted) as SqlRow[]
  return rows.map(toManagerActionAppliedRecord)
}

/**
 * 记录一个已经 applied 的管理动作。调用方应把它和业务副作用放在同一个事务里，
 * 由 store 的 savepoint 一起回滚，避免「动作生效了但账本没记」。
 * turnId 是应用动作的 Manager 回合，供事件恢复时核对回执。
 */
export function recordManagerActionApplied(
  store: AdeStore,
  projectId: string,
  envelope: ManagerActionEnvelope,
  receipt: ManagerActionReceipt,
  at: string = nowIso(),
  turnId: string | null = null
): void {
  if (receipt.status !== 'applied') {
    throw new Error('只有 applied 的管理动作才写入幂等账本')
  }
  store.db
    .prepare(
      `INSERT INTO manager_action_ledger (
         project_id, action_id, action_kind, target_ref, envelope_json, receipt_json,
         recovery_attempts, added_tasks, created_at, turn_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      projectId,
      envelope.actionId,
      envelope.action.kind,
      envelope.targetRef,
      JSON.stringify(envelope),
      JSON.stringify(receipt),
      recoveryAttemptCount(envelope, receipt),
      addedTaskCount(envelope, receipt),
      at,
      turnId
    )
}

// ==================== 计划任务 key 映射 ====================

export interface PlanTaskKeyEntry {
  taskKey: string
  taskId: string
}

/** 确认计划时保存 plan item 的局部 key → 真实 taskId，供 PlanPatch 的 taskKey 解析。 */
export function savePlanTaskKeys(
  store: AdeStore,
  planId: string,
  entries: readonly PlanTaskKeyEntry[],
  at: string = nowIso()
): void {
  const statement = store.db.prepare(
    `INSERT INTO manager_plan_tasks (plan_id, task_key, task_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(plan_id, task_key) DO UPDATE SET task_id = excluded.task_id`
  )
  for (const entry of entries) {
    statement.run(planId, entry.taskKey, entry.taskId, at)
  }
}

export function getPlanTaskKeyMap(store: AdeStore, planId: string): Map<string, string> {
  const rows = store.db
    .prepare('SELECT task_key, task_id FROM manager_plan_tasks WHERE plan_id = ?')
    .all(planId) as SqlRow[]
  return new Map(rows.map((row) => [String(row.task_key), String(row.task_id)]))
}

/**
 * 解析 PlanPatch 的 taskKey：优先按确认计划时保存的局部 key 映射；没有映射时
 * 允许 taskKey 直接是计划内的真实 taskId（模型从上下文读到的就是 taskId）。
 */
export function resolvePlanTaskKey(
  store: AdeStore,
  planId: string,
  taskKey: string,
  planTaskIds: readonly string[]
): string | null {
  const keyed = store.db
    .prepare('SELECT task_id FROM manager_plan_tasks WHERE plan_id = ? AND task_key = ?')
    .get(planId, taskKey) as SqlRow | undefined
  if (keyed) return String(keyed.task_id)
  return planTaskIds.includes(taskKey) ? taskKey : null
}

/** 找出覆盖某任务的已确认计划。 */
export function findConfirmedPlanForTask(
  store: AdeStore,
  projectId: string,
  taskId: string
): PlanConfirmationRecord | null {
  return listPlanConfirmations(store, projectId).find((plan) => plan.taskIds.includes(taskId)) ?? null
}
