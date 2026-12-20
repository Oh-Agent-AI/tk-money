/**
 * V1.5-05B：Workflow 运行关联记录（05 规格 §7.2「任务关联」「批次清单」）。
 *
 * workflow_runs 是「项目内请求幂等」的落点：同（项目、requestId）只允许一行，
 * 唯一约束就是两个进程竞争同一请求时的裁决者——谁先插入谁启动，后到的按请求内容摘要
 * 要么拿到原运行（内容相同，deduplicated）、要么被拒绝（内容不同，REQUEST_CONFLICT）。
 * 租约三列这一轮只登记、不围栏：持有者是发起登记的协调器实例，版本 1，没有到期时间。
 * 本轮既不续期也不接管，写一个会「过期」的时间只会让活着的运行看起来被遗弃；
 * 到期、续期、接管，以及带租约围栏的条件更新，留给崩溃恢复那一轮一起设计（V1.5-05C）。
 * 「别的实例不能推进这个运行」这一轮靠协调器拒绝推进不在自己内存里的运行来保证，
 * 不是靠租约。条目状态是投影：协调器每次停靠写回，批次汇总在读的时候用
 * workflowBatchStatus 现算，不另存一份会漂移的运行状态。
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
 * 批次汇总（05 规格 §7.1）：读投影时现算，不落库，词汇取自规格里 Run 的状态表。
 * - 已记录取消意图：没有条目还在途就是 cancelled（保留成功项与费用）；
 *   还有在途调用就是 cancelling——未确认期间宿主不得当成已停止；
 * - running：有条目在推进；paused：没有在途条目，但有条目停在审批等人决定；
 * - 未取消时全完成 succeeded、全失败 failed；
 * - needs_review：可运行项耗尽（没有在途、没有待审）且仍有待处理条目（缺必需产物等人工处理）；
 * - partial：其余的终态组合，即部分成功。
 * 「仍在推进」不是 partial：规格里 partial 的含义是部分成功，是终态。
 */
export type WorkflowBatchStatus =
  | 'running'
  | 'paused'
  | 'cancelling'
  | 'needs_review'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'

export function workflowBatchStatus(
  cancelled: boolean,
  states: readonly WorkflowItemState[]
): WorkflowBatchStatus {
  const inFlight = states.some((state) => state === 'running')
  if (cancelled) return inFlight ? 'cancelling' : 'cancelled'
  if (inFlight) return 'running'
  if (states.some((state) => state === 'waiting_review')) return 'paused'
  if (states.length > 0 && states.every((state) => state === 'completed')) return 'succeeded'
  if (states.length > 0 && states.every((state) => state === 'failed')) return 'failed'
  if (states.some((state) => state === 'needs_review')) return 'needs_review'
  return 'partial'
}

/** 条目线程标识：与运行标识一样由稳定 ID 拼出，重启后不变。 */
export function workflowThreadId(runId: string, itemId: string): string {
  return `${runId}:${itemId}`
}

/** 登记时撞上别的进程的写锁最多等这么久：登记事务不到一毫秒，等它提交后由唯一约束裁决。 */
const REGISTER_BUSY_TIMEOUT_MS = 500

function currentBusyTimeout(store: AdeStore): number {
  const row = store.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined
  return Number(row?.timeout ?? 0)
}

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
  /** 本轮恒为 null：没有续期与接管，就不设到期时间（见文件头注）。 */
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
  /** 租约持有者 = 发起登记的协调器实例标识（只登记，不围栏）。 */
  readonly leaseOwner: string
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
 * 启动登记：运行行（含租约登记：持有者 = 本实例，版本 1，无到期时间）与全部条目行在一个事务里写入。
 * 唯一约束冲突时不抛错，返回结构化结果让调用方读出已有那一行做裁决；
 * 其他插入失败（比如外键指向不存在的项目）原样抛出，不吞掉。
 *
 * 两个进程同时登记同一请求时，后到的 INSERT 先撞上的是先到者的写锁，不是唯一约束。
 * 连接默认不等锁（打开数据库时没有设 busy timeout），那就直接报「database is locked」，
 * 唯一约束根本没机会裁决——2026-12-19 用两个真实进程实测，40 轮全部如此。
 * 所以只在下面这段同步登记期间给这一条连接设一个短暂的等锁时间：先到者的事务不到一毫秒，
 * 等它提交后唯一约束照常裁决。返回前把连接的 busy timeout 恢复成原值，不改别的写入的行为；
 * 等锁超过上限则照旧抛错，不登记第二份。
 */
export function registerWorkflowRun(store: AdeStore, input: RegisterWorkflowRunInput): RegisterWorkflowRunResult {
  const now = input.now ?? nowIso()
  const previousTimeout = currentBusyTimeout(store)
  store.db.exec(`PRAGMA busy_timeout = ${REGISTER_BUSY_TIMEOUT_MS}`)
  try {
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
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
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
  } finally {
    store.db.exec(`PRAGMA busy_timeout = ${previousTimeout}`)
  }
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

/**
 * 运行列表按登记先后返回（复审修正 WF-11）：登记时间只精确到毫秒，同一毫秒登记的几次运行
 * 靠 rowid 分先后——它是 SQLite 插入时顺次分配的行号，与登记顺序一致。运行标识由请求标识拼出来，
 * 字典序与登记顺序没有关系，不能用它兜底：签收按「最近的一次运行」核对，排错了会签收错的版本。
 */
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
    ORDER BY created_at ASC, rowid ASC`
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

/**
 * 取消意图是否已落库。别的实例落的取消意图没有信号可发给推进中的实例——
 * 推进中的实例每次派工、停靠和读状态之前读一次这里来同步。运行行不存在按没有意图处理。
 */
export function workflowCancelRequested(store: AdeStore, runId: string): boolean {
  const row = store.db
    .prepare('SELECT cancel_requested_at FROM workflow_runs WHERE id = ?')
    .get(runId) as SqlRow | undefined
  return row !== undefined && row.cancel_requested_at !== null
}

/**
 * 取消落在投影上：停在审批的条目直接结束（条件更新，只动 waiting_review 的行，可重复调用）。
 * 取消方不一定是推进中的实例：它改不了别人的内存，但能让库里的投影立刻说实话；
 * 推进中的实例读到意图后在内存里做同样的迁移。返回这次改写的行数。
 */
export function cancelWorkflowReviewItems(store: AdeStore, runId: string, options: { now?: string } = {}): number {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare(
      `UPDATE workflow_items SET state = 'cancelled', updated_at = ?
        WHERE run_id = ? AND state = 'waiting_review'`
    )
    .run(now, runId).changes
  return Number(changes)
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

/** 批次状态按条目投影现算（05 规格 §7.1）；取消意图已落库时按取消后的口径算。运行行不存在时条目为空。 */
export function workflowRunBatchStatus(store: AdeStore, runId: string): WorkflowBatchStatus {
  const states = listWorkflowItems(store, runId).map((item) => item.state)
  return workflowBatchStatus(workflowCancelRequested(store, runId), states)
}

const TERMINAL_BATCH_STATUSES: ReadonlySet<WorkflowBatchStatus> = new Set([
  'succeeded',
  'partial',
  'failed',
  'cancelled'
])

/** 终态批次不会再变化；仍在推进、停在审批、取消未确认的都不是终态。 */
export function workflowBatchTerminal(status: WorkflowBatchStatus): boolean {
  return TERMINAL_BATCH_STATUSES.has(status)
}

/**
 * 任务取消时把取消意图落到它名下所有还没结束的运行上（含暂停与旧修订）；历史终态不改（05D 规格 §4.3）。
 * 落意图的是数据库：谁取消任务都生效，推进中的实例在下一次派工、停靠或读状态之前读到它就停止派工。
 * 返回这次落了意图的运行，供装配点让本进程里的协调器立刻发停止信号（registerWorkflowCancelNotifier）。
 */
export function cancelWorkflowRunsOfTask(
  store: AdeStore,
  taskId: string,
  options: { now?: string } = {}
): WorkflowRunRow[] {
  const now = options.now ?? nowIso()
  const affected: WorkflowRunRow[] = []
  for (const run of listWorkflowRuns(store, { taskId })) {
    if (workflowBatchTerminal(workflowRunBatchStatus(store, run.id))) continue
    if (recordWorkflowCancelIntent(store, run.id, { now })) affected.push(run)
    cancelWorkflowReviewItems(store, run.id, { now })
  }
  return affected
}

type WorkflowCancelNotifier = (projectId: string, runIds: readonly string[]) => void

/** 每个库一份：装配点登记后，任务取消落了意图就通知它，让本进程里推进这些运行的协调器立刻停止。 */
const cancelNotifiers = new WeakMap<AdeStore, WorkflowCancelNotifier>()

export function registerWorkflowCancelNotifier(
  store: AdeStore,
  notifier: WorkflowCancelNotifier | null
): void {
  if (notifier) cancelNotifiers.set(store, notifier)
  else cancelNotifiers.delete(store)
}

/** 通知只是加速：停止信号发不出去，已落库的取消意图仍然在下一个同步点生效。 */
export function notifyWorkflowRunsCancelled(
  store: AdeStore,
  projectId: string,
  runIds: readonly string[]
): void {
  const notifier = cancelNotifiers.get(store)
  if (!notifier || runIds.length === 0) return
  try {
    notifier(projectId, runIds)
  } catch (err) {
    console.error(`[workflow] 取消信号没能发给本进程的协调器：${err instanceof Error ? err.message : String(err)}`)
  }
}

// ==================== 05D D3：条目输出的落库（05D 规格 §9「运行交付」） ====================

/** 条目停靠结算时要落库的一份输出。命名保持宿主中立：协调器按它写入，不带任何领域判断。 */
export interface WorkflowItemOutputInput {
  /** Kit outputs 里声明的输出名。 */
  readonly outputKey: string
  /** 产出该端口的步骤声明的 Schema（如 string）。 */
  readonly portSchema: string
  /** 输出值的规范化内容摘要（与图内产物摘要同一算法）。 */
  readonly sha256: string
  /** 规范化 JSON 的字节数。 */
  readonly byteLength: number
  /** 输出值的规范化 JSON 文本；读取方按它还原值。 */
  readonly valueJson: string
}

export interface WorkflowItemOutputRow extends WorkflowItemOutputInput {
  readonly runId: string
  readonly revision: number
  readonly itemId: string
  /** 宿主登记的真实资产；null 表示还没有登记（资产登记从这份落库数据幂等重试）。 */
  readonly assetId: string | null
  /** 登记的资产版本号；assetId 为 null 时也是 null。 */
  readonly assetVersion: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

function rowToItemOutput(row: SqlRow): WorkflowItemOutputRow {
  return {
    runId: String(row.run_id),
    revision: Number(row.revision),
    itemId: String(row.item_id),
    outputKey: String(row.output_key),
    portSchema: String(row.port_schema),
    sha256: String(row.sha256),
    byteLength: Number(row.byte_length),
    valueJson: String(row.value_json),
    assetId: row.asset_id === null ? null : String(row.asset_id),
    assetVersion: row.asset_version === null ? null : Number(row.asset_version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

/**
 * 条目输出的写穿：同一（运行、条目、输出键）只写一行——唯一约束就是「重放不重复建」的裁决者。
 * 已有行且摘要一致时原样跳过（幂等，返回 unchanged）；同键不同摘要是冲突（05D 规格 §5 第 3 条），
 * 抛错并定位到条目与输出键，由调用方决定怎么处置。资产回填走 linkWorkflowItemOutputAsset。
 */
export function persistWorkflowItemOutputs(
  store: AdeStore,
  runId: string,
  revision: number,
  itemId: string,
  outputs: readonly WorkflowItemOutputInput[],
  options: { now?: string } = {}
): { written: string[]; unchanged: string[] } {
  const now = options.now ?? nowIso()
  const written: string[] = []
  const unchanged: string[] = []
  for (const output of outputs) {
    const existing = store.db
      .prepare('SELECT * FROM workflow_item_outputs WHERE run_id = ? AND item_id = ? AND output_key = ?')
      .get(runId, itemId, output.outputKey) as SqlRow | undefined
    if (existing) {
      const row = rowToItemOutput(existing)
      if (row.sha256 !== output.sha256 || row.byteLength !== output.byteLength || row.valueJson !== output.valueJson) {
        throw new Error(
          `条目输出的内容与已落库的候选不一致：运行 ${runId} 条目 ${itemId} 输出「${output.outputKey}」` +
            `（已登记摘要 ${row.sha256.slice(0, 12)}，本次 ${output.sha256.slice(0, 12)}）；` +
            '同一候选的内容必须一致，内容变化属于另一次运行或修订'
        )
      }
      unchanged.push(output.outputKey)
      continue
    }
    store.db
      .prepare(
        `INSERT INTO workflow_item_outputs (
          run_id, revision, item_id, output_key, port_schema, sha256, byte_length, value_json,
          asset_id, asset_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(
        runId,
        revision,
        itemId,
        output.outputKey,
        output.portSchema,
        output.sha256,
        output.byteLength,
        output.valueJson,
        now,
        now
      )
    written.push(output.outputKey)
  }
  return { written, unchanged }
}

/** 按运行列出已落库的条目输出（条目与输出都按写入先后）。 */
export function listWorkflowItemOutputs(store: AdeStore, runId: string): WorkflowItemOutputRow[] {
  const rows = store.db
    .prepare('SELECT * FROM workflow_item_outputs WHERE run_id = ? ORDER BY rowid ASC')
    .all(runId) as SqlRow[]
  return rows.map(rowToItemOutput)
}

/** 按条目取已落库的输出；没有时返回空列表。 */
export function listWorkflowItemOutputsOfItem(store: AdeStore, runId: string, itemId: string): WorkflowItemOutputRow[] {
  const rows = store.db
    .prepare('SELECT * FROM workflow_item_outputs WHERE run_id = ? AND item_id = ? ORDER BY rowid ASC')
    .all(runId, itemId) as SqlRow[]
  return rows.map(rowToItemOutput)
}

/**
 * 宿主登记真实资产之后回填关联：按（run、item、outputKey）条件更新，只写还没有关联的行，
 * 重复调用不覆盖已有的关联（重放不重复建资产）。返回是否写上了。
 */
export function linkWorkflowItemOutputAsset(
  store: AdeStore,
  runId: string,
  itemId: string,
  outputKey: string,
  assetId: string,
  assetVersion: number,
  options: { now?: string } = {}
): boolean {
  const now = options.now ?? nowIso()
  const changes = store.db
    .prepare(
      `UPDATE workflow_item_outputs SET asset_id = ?, asset_version = ?, updated_at = ?
        WHERE run_id = ? AND item_id = ? AND output_key = ? AND asset_id IS NULL`
    )
    .run(assetId, assetVersion, now, runId, itemId, outputKey).changes
  return Number(changes) === 1
}
