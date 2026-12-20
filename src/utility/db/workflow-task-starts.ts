/**
 * 05D D2：工作流任务的启动记录（05D 规格 §4.2、§9「Task 方法快照」）。
 *
 * 一行是一次启动：认领任务与登记运行之间留下的可恢复凭据。请求号（id）在项目内唯一，与
 * workflow_runs 的 request_id 对齐；同一任务同一内容按 attempt 区分——重试同一次启动复用同一行，
 * 上一次运行已经结束后的重新执行另起一行。state 说明这次启动走到了哪一步：登记先于任何外部效果，
 * 所以 claiming 且没有运行行就是什么都没发生，可以安全重试。
 * 这里只做读写，不做判定：能不能重试、要不要另起一行由启动路径（executor/workflow-start）决定。
 */
import type { ConfirmedPlan } from '../workflow/confirmation'
import type { AdeStore } from './store'
import { nowIso, type SqlRow } from './store-shared'

/** claiming 已认领未登记；registered 已登记运行；failed 确定性拒绝，不再自动重试。 */
export type WorkflowStartState = 'claiming' | 'registered' | 'failed'

export interface WorkflowTaskStartRow {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly requestDigest: string
  readonly attempt: number
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  /** 已批准的确认快照：启动时与当前状态重算的试算逐段核对。 */
  readonly confirmed: ConfirmedPlan
  readonly goal: string
  readonly state: WorkflowStartState
  readonly runId: string | null
  readonly failureReason: string | null
  /** 最近一次回写到 Task 的运行状态键；状态回写靠它幂等。 */
  readonly settledKey: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function rowToStart(row: SqlRow): WorkflowTaskStartRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    requestDigest: String(row.request_digest),
    attempt: Number(row.attempt),
    kitId: String(row.kit_id),
    kitVersion: String(row.kit_version),
    planHash: String(row.plan_hash),
    confirmed: JSON.parse(String(row.confirmed_json)) as ConfirmedPlan,
    goal: textOrNull(row.goal) ?? '',
    state: String(row.state) as WorkflowStartState,
    runId: textOrNull(row.run_id),
    failureReason: textOrNull(row.failure_reason),
    settledKey: textOrNull(row.settled_key),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function getWorkflowTaskStart(store: AdeStore, id: string): WorkflowTaskStartRow | null {
  const row = store.db.prepare('SELECT * FROM workflow_task_starts WHERE id = ?').get(id) as SqlRow | undefined
  return row ? rowToStart(row) : null
}

/**
 * 同一任务最近的一次启动。给了 requestDigest 时取这个内容的最大 attempt（给下一次同内容启动编号用）；
 * 不给时看任何内容的、按写入先后取最后一条——判断「这张任务现在有没有在途的启动」要看这一条。
 * 不能按 attempt 排：内容换了之后 attempt 从 1 重新数，按 attempt 排会把旧内容的高次记录当成最近的一次，
 * 漏掉新内容那次还在途的运行。
 */
export function latestWorkflowTaskStart(
  store: AdeStore,
  taskId: string,
  requestDigest?: string
): WorkflowTaskStartRow | null {
  const row = requestDigest
    ? store.db
        .prepare(
          `SELECT * FROM workflow_task_starts
            WHERE task_id = ? AND request_digest = ?
            ORDER BY attempt DESC LIMIT 1`
        )
        .get(taskId, requestDigest)
    : store.db
        .prepare(
          `SELECT * FROM workflow_task_starts
            WHERE task_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1`
        )
        .get(taskId)
  return row ? rowToStart(row as SqlRow) : null
}

/** 项目里还在 claiming 的启动记录：任务已认领、运行还没登记——重启后据此补查登记结果。 */
export function listClaimingWorkflowTaskStarts(store: AdeStore, projectId: string): WorkflowTaskStartRow[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM workflow_task_starts
        WHERE project_id = ? AND state = 'claiming'
        ORDER BY created_at ASC, rowid ASC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToStart)
}

export interface InsertWorkflowTaskStartInput {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly requestDigest: string
  readonly attempt: number
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly confirmed: ConfirmedPlan
  readonly goal: string
  readonly now?: string
}

export type InsertWorkflowTaskStartResult =
  | { readonly ok: true; readonly row: WorkflowTaskStartRow }
  | { readonly ok: false; readonly existing: WorkflowTaskStartRow }

/**
 * 新开一次启动。撞唯一约束（两方同时为同一任务同一内容开同一次启动）时不抛错，
 * 返回已有的那一行，由调用方沿用——同一个请求号之后只会登记出一个运行。
 */
export function insertWorkflowTaskStart(
  store: AdeStore,
  input: InsertWorkflowTaskStartInput
): InsertWorkflowTaskStartResult {
  const now = input.now ?? nowIso()
  try {
    store.db
      .prepare(
        `INSERT INTO workflow_task_starts (
          id, project_id, task_id, request_digest, attempt,
          kit_id, kit_version, plan_hash, confirmed_json, goal,
          state, run_id, failure_reason, settled_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claiming', NULL, NULL, NULL, ?, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.taskId,
        input.requestDigest,
        input.attempt,
        input.kitId,
        input.kitVersion,
        input.planHash,
        JSON.stringify(input.confirmed),
        input.goal,
        now,
        now
      )
  } catch (error) {
    const existing = latestWorkflowTaskStart(store, input.taskId, input.requestDigest)
    if (existing && existing.attempt === input.attempt) return { ok: false, existing }
    // 不是「同一行已经有人写进去了」：原样抛出（外键、取值约束等由库说明原因）
    throw error
  }
  return { ok: true, row: getWorkflowTaskStart(store, input.id)! }
}

/** 登记成功：记下运行标识。运行行不存在时返回 false。 */
export function markWorkflowTaskStartRegistered(
  store: AdeStore,
  id: string,
  runId: string,
  options: { now?: string } = {}
): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare(
      `UPDATE workflow_task_starts SET state = 'registered', run_id = ?, failure_reason = NULL, updated_at = ?
        WHERE id = ?`
    )
    .run(runId, now, id).changes
  return Number(changes) === 1
}

/** 确定性拒绝：记下原因，不再自动重试。 */
export function markWorkflowTaskStartFailed(
  store: AdeStore,
  id: string,
  reason: string,
  options: { now?: string } = {}
): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare(
      `UPDATE workflow_task_starts SET state = 'failed', failure_reason = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(reason, now, id).changes
  return Number(changes) === 1
}

/** 记下最近一次回写到 Task 的运行状态键；之后的回写拿它判断有没有变化。 */
export function markWorkflowTaskStartSettled(
  store: AdeStore,
  id: string,
  settledKey: string,
  options: { now?: string } = {}
): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare('UPDATE workflow_task_starts SET settled_key = ?, updated_at = ? WHERE id = ?')
    .run(settledKey, now, id).changes
  return Number(changes) === 1
}
