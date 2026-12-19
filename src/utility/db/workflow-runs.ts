/**
 * V1.5-05B：Workflow 运行关联记录（05 规格 §7.2「任务关联」「批次清单」）。
 *
 * workflow_runs 是「项目内请求幂等」的落点：同（项目、requestId）只允许一行，
 * 唯一约束就是两个进程竞争同一请求时的裁决者——谁先插入谁启动，后到的按请求内容摘要
 * 要么拿到原运行（内容相同，deduplicated）、要么被拒绝（内容不同，REQUEST_CONFLICT）。
 * 租约三列沿用 run_checkpoints 的围栏写法：一个运行只有一个有效持有者，
 * 旧持有者拿旧版本回写会被条件更新拒绝。条目状态是投影：协调器每次停靠写回，
 * 批次汇总在读的时候用 workflowBatchStatus 现算，不另存一份会漂移的运行状态。
 * 检查点与回执的落库、崩溃后恢复不在这一层（V1.5-05C）。
 */
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { ConfirmedPlan, RunItemSpec } from '../workflow/confirmation'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'

/** 条目状态投影；与协调器的 ItemRunState 同一词汇（05 规格 §7.1 Item 层）。 */
export type WorkflowItemState =
  | 'running'
  | 'waiting_review'
  | 'needs_review'
  | 'completed'
  | 'failed'
  | 'cancelled'

/**
 * 批次汇总（05 规格 §7.1）：读投影时现算，不落库。
 * 已取消的批次保留成功项与费用，标 cancelled；未取消时全成功 succeeded、全失败 failed；
 * 可运行项耗尽且仍有待处理项（停在 needs_review，缺必需产物等人工处理）时 needs_review；
 * 其余（有成功有失败、或仍在推进）都是 partial。
 */
export type WorkflowBatchStatus = 'succeeded' | 'failed' | 'partial' | 'cancelled' | 'needs_review'

/** 仍可自行推进的条目状态；只剩这些之外的状态时批次才会进入 needs_review。 */
const RUNNABLE_STATES: readonly WorkflowItemState[] = ['running', 'waiting_review']

export function workflowBatchStatus(
  cancelled: boolean,
  states: readonly WorkflowItemState[]
): WorkflowBatchStatus {
  if (cancelled) return 'cancelled'
  if (states.length > 0 && states.every((state) => state === 'completed')) return 'succeeded'
  if (states.length > 0 && states.every((state) => state === 'failed')) return 'failed'
  const runnable = states.some((state) => RUNNABLE_STATES.includes(state))
  const attention = states.some((state) => state === 'needs_review')
  if (!runnable && attention) return 'needs_review'
  return 'partial'
}

/** 条目线程标识：与运行标识一样由稳定 ID 拼出，重启后不变。 */
export function workflowThreadId(runId: string, itemId: string): string {
  return `${runId}:${itemId}`
}

/** 租约到期时间；这一轮只登记不接管，过期接管与续期留给崩溃恢复那轮。 */
const DEFAULT_RUN_LEASE_MS = 30 * 60 * 1000

export interface WorkflowRunRow {
  readonly id: string
  readonly projectId: string
  readonly taskId: string | null
  readonly parentRunId: string | null
  readonly requestId: string
  readonly requestDigest: string
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly revision: number
  /** 取消意图的落库时间；null 表示还没有取消意图（05 规格 §7.1：取消先持久化意图再发信号）。 */
  readonly cancelRequestedAt: string | null
  readonly leaseOwner: string | null
  readonly leaseVersion: number
  readonly leaseExpiresAt: string | null
  /** 启动快照：下一轮崩溃恢复要用，登记时就存。 */
  readonly kit: WorkflowKit
  readonly items: readonly RunItemSpec[]
  readonly modelConfig: unknown
  readonly budget: unknown
  readonly confirmed: ConfirmedPlan
  readonly goal: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface WorkflowItemRow {
  readonly runId: string
  readonly itemId: string
  /** 冻结清单里的顺序，从 0 数。 */
  readonly position: number
  readonly threadId: string
  readonly state: WorkflowItemState
  readonly createdAt: string
  readonly updatedAt: string
}

export interface RegisterWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  /** 图启动挂到的已审批 Task；未给时保持 null，关联标识由调用方用占位符。 */
  readonly taskId?: string | null
  readonly parentRunId?: string | null
  readonly requestId: string
  readonly requestDigest: string
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly revision: number
  /** 租约持有者 = 发起登记的协调器实例标识。 */
  readonly leaseOwner: string
  readonly leaseMs?: number
  readonly kit: WorkflowKit
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly confirmed: ConfirmedPlan
  readonly goal: string
  readonly now?: string
}

export type RegisterWorkflowRunResult =
  | { readonly ok: true; readonly run: WorkflowRunRow }
  | {
      /** 同（项目、requestId）已有另一行：existing 就是裁决依据，由调用方比对请求摘要。 */
      readonly ok: false
      readonly code: 'REQUEST_ALREADY_BOUND'
      readonly existing: WorkflowRunRow
    }

function rowToWorkflowRun(row: SqlRow): WorkflowRunRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    parentRunId: row.parent_run_id === null ? null : String(row.parent_run_id),
    requestId: String(row.request_id),
    requestDigest: String(row.request_digest),
    kitId: String(row.kit_id),
    kitVersion: String(row.kit_version),
    planHash: String(row.plan_hash),
    revision: Number(row.revision),
    cancelRequestedAt: row.cancel_requested_at === null ? null : String(row.cancel_requested_at),
    leaseOwner: row.lease_owner === null ? null : String(row.lease_owner),
    leaseVersion: Number(row.lease_version),
    leaseExpiresAt: row.lease_expires_at === null ? null : String(row.lease_expires_at),
    kit: JSON.parse(String(row.kit_json)) as WorkflowKit,
    items: JSON.parse(String(row.items_json)) as RunItemSpec[],
    modelConfig: JSON.parse(String(row.model_config_json)),
    budget: JSON.parse(String(row.budget_json)),
    confirmed: JSON.parse(String(row.confirmed_json)) as ConfirmedPlan,
    goal: String(row.goal),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

function rowToWorkflowItem(row: SqlRow): WorkflowItemRow {
  return {
    runId: String(row.run_id),
    itemId: String(row.item_id),
    position: Number(row.position),
    threadId: String(row.thread_id),
    state: String(row.state) as WorkflowItemState,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

/**
 * 启动登记：运行行（含租约认领：持有者 = 本实例，版本 1）与全部条目行在一个事务里写入。
 * 唯一约束冲突时不抛错，返回结构化结果让调用方读出已有那一行做裁决；
 * 其他插入失败（比如外键指向不存在的项目）原样抛出，不吞掉。
 */
export function registerWorkflowRun(store: AdeStore, input: RegisterWorkflowRunInput): RegisterWorkflowRunResult {
  const now = input.now ?? nowIso()
  const leaseMs = Math.max(1, input.leaseMs ?? DEFAULT_RUN_LEASE_MS)
  const expiresAt = new Date(Date.parse(now) + leaseMs).toISOString()
  return withTransaction(store, () => {
    try {
      store.db
        .prepare(
          `INSERT INTO workflow_runs (
            id, project_id, task_id, parent_run_id, request_id, request_digest,
            kit_id, kit_version, plan_hash, revision,
            cancel_requested_at, lease_owner, lease_version, lease_expires_at,
            kit_json, items_json, model_config_json, budget_json, confirmed_json, goal,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.projectId,
          input.taskId ?? null,
          input.parentRunId ?? null,
          input.requestId,
          input.requestDigest,
          input.kitId,
          input.kitVersion,
          input.planHash,
          input.revision,
          input.leaseOwner,
          expiresAt,
          JSON.stringify(input.kit),
          JSON.stringify(input.items),
          JSON.stringify(input.modelConfig ?? null),
          JSON.stringify(input.budget ?? null),
          JSON.stringify(input.confirmed),
          input.goal,
          now,
          now
        )
    } catch (err) {
      const existing = getWorkflowRunByRequest(store, input.projectId, input.requestId)
      if (existing) return { ok: false as const, code: 'REQUEST_ALREADY_BOUND' as const, existing }
      throw err
    }
    const statement = store.db.prepare(
      `INSERT INTO workflow_items (run_id, item_id, position, thread_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?)`
    )
    input.items.forEach((item, position) => {
      statement.run(input.id, item.itemId, position, workflowThreadId(input.id, item.itemId), now, now)
    })
    return { ok: true as const, run: getWorkflowRun(store, input.id)! }
  })
}

export function getWorkflowRun(store: AdeStore, runId: string): WorkflowRunRow | null {
  const row = store.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(runId) as SqlRow | undefined
  return row ? rowToWorkflowRun(row) : null
}

export function getWorkflowRunByRequest(store: AdeStore, projectId: string, requestId: string): WorkflowRunRow | null {
  const row = store.db
    .prepare('SELECT * FROM workflow_runs WHERE project_id = ? AND request_id = ?')
    .get(projectId, requestId) as SqlRow | undefined
  return row ? rowToWorkflowRun(row) : null
}

export function listWorkflowRuns(
  store: AdeStore,
  filter: { projectId?: string; taskId?: string } = {}
): WorkflowRunRow[] {
  const where: string[] = []
  const params: string[] = []
  if (filter.projectId) {
    where.push('project_id = ?')
    params.push(filter.projectId)
  }
  if (filter.taskId) {
    where.push('task_id = ?')
    params.push(filter.taskId)
  }
  const sql = `SELECT * FROM workflow_runs${where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''}
    ORDER BY created_at ASC, id ASC`
  return (store.db.prepare(sql).all(...params) as SqlRow[]).map(rowToWorkflowRun)
}

export function getWorkflowItem(store: AdeStore, runId: string, itemId: string): WorkflowItemRow | null {
  const row = store.db
    .prepare('SELECT * FROM workflow_items WHERE run_id = ? AND item_id = ?')
    .get(runId, itemId) as SqlRow | undefined
  return row ? rowToWorkflowItem(row) : null
}

/** 条目按冻结清单顺序（position）返回。 */
export function listWorkflowItems(store: AdeStore, runId: string): WorkflowItemRow[] {
  const rows = store.db
    .prepare('SELECT * FROM workflow_items WHERE run_id = ? ORDER BY position ASC')
    .all(runId) as SqlRow[]
  return rows.map(rowToWorkflowItem)
}

/**
 * 落取消意图：条件更新（尚未有意图才写成功）。返回 true 表示这次调用落的意图，
 * false 表示之前已经有意图——取消是幂等操作，重复取消不算变化。
 */
export function recordWorkflowCancelIntent(store: AdeStore, runId: string, options: { now?: string } = {}): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare(
      `UPDATE workflow_runs SET cancel_requested_at = ?, updated_at = ?
        WHERE id = ? AND cancel_requested_at IS NULL`
    )
    .run(now, now, runId).changes
  return Number(changes) === 1
}

/** 条目状态投影：按（run_id、item_id）写回；行不存在返回 false，由调用方决定怎么处理。 */
export function updateWorkflowItemState(
  store: AdeStore,
  runId: string,
  itemId: string,
  state: WorkflowItemState,
  options: { now?: string } = {}
): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare('UPDATE workflow_items SET state = ?, updated_at = ? WHERE run_id = ? AND item_id = ?')
    .run(state, now, runId, itemId).changes
  return Number(changes) === 1
}
