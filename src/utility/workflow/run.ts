/**
 * Workflow 运行入口（Workflow Kit V0.1 §5.3「确认」、§5.4「推进」、§5.5「验收」、§5.6「修订」）。
 *
 * 三组跨领域夹具走同一个入口：校验 → 编译 → 试算 → 核对 planHash → 按（项目、requestId）去重启动。
 * 条目清单先过闸：空清单、空标识与重复标识在试算、启动两个入口都被拒绝，运行状态报告批次覆盖，
 * 冻结清单里的条目不会无声丢失（WK04）。requestId 绑定请求内容：内容相同的重复请求返回原运行，
 * 内容不同却复用同一 requestId 报 REQUEST_CONFLICT，不把旧运行交回去（WK05）。
 * 长图登记后立即返回运行关联，图线程在后台推进；宿主的调度槽在等待人工决定或等待结果时释放，
 * 其他就绪任务可以继续（AT32）。审批绑定当前候选摘要、修订号与停靠点，旧决定不能重放到新候选，
 * 同一候选在同一停靠点的重复确认只推进一次（WK03）。试算之后撤销授权，运行时核验拒绝实际调用，
 * 不自动切换执行者（WK02）。计量工具调用与 agent 委派都是付费调用：先落意图、再写回执，
 * 图内只保存引用；恢复时已完成直接读取、未知先对账，对账的结论落回账本（AT33）。运行标识由
 * （项目、请求、父运行）决定，进程重启后 operationKey 不变，已付费的调用不会被重复发起。
 * 取消先停止新的派工；在途调用照常写回执，结果未明的调用保持待对账，不自动重派，
 * 对账等待期间被取消的运行也不会因「对账确认未执行」而重发；未对账前不能派生修订另起一笔
 * （Workflow Kit V0.1 §5「停止与对账」）。
 *
 * 运行关联自 05B 起落宿主数据库（workflow_runs / workflow_items）：同一（项目、requestId）
 * 的唯一性、requestId 与请求内容的绑定、取消先落库，在两个实例乃至两个进程之间同样成立；
 * 运行与条目状态是写在库里的查询投影。取消意图可能由别的实例落库，没有信号可发：
 * 推进中的实例在每次派工、停靠、决定、重试和读状态之前读库同步，取消之后不再派发。
 * 一个运行只由登记它的实例推进，别的实例的推进类操作一律拒绝；库里已有、不在本实例内存里的
 * 运行只返回投影——投影读不到回执账本与图线程，相应的字段是「未知」而不是「没有」。
 * 真实执行端口（05A）接进来之后：取消时协调器把取消信号交给端口，由端口停掉在途调用并给出
 * REL-10 的停止处置；端口在调用发出之前拒绝（DelegationRefusedError）时，那笔意图当场结清——
 * 外部什么都没发生，不留一笔幽灵式的待对账；调用发出之后的失败照旧保持待对账。
 * 端口按协调器给的 operationKey 做费用预占，与这里的回执是同一笔逻辑操作。
 * 租约这一轮只登记不围栏。检查点与回执仍用内存实现，崩溃后恢复属下一轮：
 * 推进中的实例崩溃后，运行停在库里的投影上，在新实例里不能续跑。
 * 本文件是独立实验层：不接生产调度，不改任务执行器。
 */
import { Command, MemorySaver, interrupt } from '@langchain/langgraph'
import type { ArtifactRef, ExecutorDescriptor, KitIssue, WorkflowKit } from '../../shared/workflow/kit-contract'
import { KitValidationError } from '../../shared/workflow/kit-contract'
import type { RuntimeBinding } from '../../shared/contracts'
import type { AuthorSession } from './reviewer-policy'
import type { PackRef } from '../../shared/workflow/pack-contract'
import { packDuplicateProblem } from './pack-duplicate-settlement'
import { bindPackTools, PackExecutionError, type PackExecutionDeps } from './pack-execution'
import type { ExecutorLookup } from '../../shared/workflow/executor-registry'
import { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import type { AdeStore } from '../db/store'
import {
  cancelWorkflowReviewItems,
  getWorkflowRun,
  getWorkflowRunByRequest,
  listWorkflowItems,
  persistWorkflowItemOutputs,
  recordWorkflowCancelIntent,
  registerWorkflowRun,
  updateWorkflowItemState,
  workflowBatchStatus,
  workflowCancelRequested,
  workflowThreadId,
  type WorkflowBatchStatus,
  type WorkflowItemOutputInput,
  type WorkflowItemState,
  type WorkflowRunRow
} from '../db/workflow-runs'
import { newId, withTransaction } from '../db/store-shared'
import { persistWaitingReviewSnapshot, readWaitingReviewSnapshot, type StoredReviewSnapshot } from '../db/workflow-review-snapshots'
import type { CompiledPlan, CompiledStep, ExecutorCatalog } from './compile'
import { compileKit } from './compile'
import { canonicalJson, digestOf } from './canonical'
import {
  DuplicateItemIdError,
  PlanHashMismatchError,
  assertValidItems,
  confirmPlan,
  duplicateItemIds,
  planRun,
  runRequestDigest,
  verifyPlanHash,
  type ConfirmedPlan
} from './confirmation'
import type { RunItemSpec } from './confirmation'
import type { AgentReworkContext } from './ade-execution-port'
import {
  OutcomeUnknownError,
  ReceiptStore,
  UnresolvedCallsError,
  operationKey,
  requestDigestOf,
  type CallIntent,
  type Reconciler
} from './receipts'
import type { AuthorityGrant } from './authority'
import { DelegationRefusedError } from './ade-execution-port'
import type { AdeExecutionPort, AgentDelegationRequest, AgentDelegationUsage } from './ade-execution-port'
import {
  buildKitGraph,
  type DecisionEnvelope,
  type KitGraphHandlers,
  type KitGraphValue,
  type ReviewAsk,
  type ToolOutcome
} from './graph'

/** 与 ExecutorRegistry<undefined> 结构兼容的最小接口；宿主只经它调用精确版本的执行器。 */
export interface WorkflowExecutorRegistry {
  lookup(ref: string): ExecutorLookup
  resolver(): (ref: string) => ExecutorDescriptor | null | 'conflict'
  invoke<TOutput = unknown>(ref: string, input: Record<string, unknown>, context: undefined): Promise<TOutput>
}

export interface RunFaults {
  /** 意图落定后、真正调用前触发；用于验证「未知先对账」。 */
  readonly crashAfterIntent?: (operationKey: string) => boolean
  /** 回执落定后、图写回状态前触发；用于验证「恢复不重复付费」。 */
  readonly crashAfterReceipt?: (operationKey: string) => boolean
}

export class SimulatedCrashError extends Error {
  constructor(
    readonly phase: 'crash_after_intent' | 'crash_after_receipt',
    readonly opKey: string
  ) {
    super(`模拟崩溃于 ${phase}（${opKey}）：验证恢复路径，不涉及真实进程退出`)
    this.name = 'SimulatedCrashError'
  }
}

/** 运行已取消：取消之后不再开始任何新的工具调用或 agent 委派。 */
export class RunCancelledError extends Error {
  constructor(readonly runId: string) {
    super(`运行 ${runId} 已取消，不再派发新的调用；在途调用会写完回执，结果未明的调用保持待对账`)
    this.name = 'RunCancelledError'
  }
}

/** 项目已暂停：在途调用可以正常写回结果，但不再派发新的步骤；恢复后从检查点继续。 */
export class RunPausedError extends Error {
  constructor(readonly runId: string) {
    super(`运行 ${runId} 所属项目已暂停，暂停期间不派发新的步骤；恢复后继续未完成步骤`)
    this.name = 'RunPausedError'
  }
}

/**
 * 同一（项目、requestId）已经绑定了另一份请求内容（WK05）。不把旧运行交回去：
 * 原样重发才返回原运行，内容不同必须换一个新的 requestId。
 */
export class RequestConflictError extends Error {
  readonly code = 'REQUEST_CONFLICT' as const
  constructor(
    readonly requestId: string,
    readonly runId: string,
    /** 已登记运行的内容摘要。 */
    readonly expected: string,
    /** 本次请求的内容摘要。 */
    readonly actual: string
  ) {
    super(
      `请求 ${requestId} 已绑定运行 ${runId} 的另一份请求内容（原摘要 ${expected.slice(0, 12)}，本次 ${actual.slice(0, 12)}）；` +
        '原样重发会返回原运行，内容不同请换一个新的 requestId'
    )
    this.name = 'RequestConflictError'
  }
}

/** requestId 的长度上限：它是项目内请求幂等的业务键，会原样落在运行行上。 */
const MAX_REQUEST_ID_LENGTH = 200

/**
 * requestId 不能作为运行关联的键：空串、纯空白或超长。空键会让「同一个空请求」把互不相干的
 * 两次启动判成重复或冲突，超长的键会原样落库并进入请求摘要。
 */
export class InvalidRequestIdError extends Error {
  readonly code = 'INVALID_REQUEST_ID' as const
  constructor(
    readonly requestId: string,
    readonly reason: 'empty' | 'too_long'
  ) {
    super(
      reason === 'empty'
        ? 'requestId 不能为空或纯空白：它是项目内请求幂等的业务键'
        : `requestId 长度 ${requestId.length} 超过上限 ${MAX_REQUEST_ID_LENGTH}`
    )
    this.name = 'InvalidRequestIdError'
  }
}

function assertRequestId(requestId: string): void {
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw new InvalidRequestIdError(String(requestId), 'empty')
  }
  if (requestId.length > MAX_REQUEST_ID_LENGTH) {
    throw new InvalidRequestIdError(requestId, 'too_long')
  }
}

export interface StartRunOptions {
  readonly pack?: PackRef
  readonly projectId: string
  readonly requestId: string
  readonly kit: WorkflowKit
  readonly confirmed: ConfirmedPlan
  /** 冻结清单：条目顺序就是汇聚顺序，启动后不再改变。 */
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly goal?: string
  /**
   * 返工上下文（05D D3 复审修正 D3-02）：上一版交付被退回后重新执行时由启动方给出，随运行带给每一个
   * agent 步骤的委派请求，并进请求摘要；首次执行省略。派生的修订沿用父运行的返工上下文。
   */
  readonly rework?: AgentReworkContext
  /**
   * 承载本次运行的已审批 Task。给了就必须是本项目真实存在的 Task，写入运行关联并用于
   * agent 委派请求；不给时沿用占位标识（下一轮由入口传真实 Task）。
   */
  readonly taskId?: string
  readonly parent?: { readonly runId: string; readonly revision: number }
  /** 候选摘要函数：领域决定绑定的摘要来源；缺省用规范化内容摘要。 */
  readonly candidateDigest?: (value: unknown) => string
  readonly reconciler?: Reconciler
  readonly faults?: RunFaults
}

export interface RunAssociation {
  readonly status: 'started' | 'deduplicated'
  readonly runId: string
  readonly revision: number
  readonly parentRunId?: string
  /**
   * 承载本次运行的 Task：启动时给了 taskId 就是那个真实 Task，否则是项目内的占位标识
   * （宿主入口接入后由入口传真实 Task）。
   */
  readonly taskId: string
  readonly planHash: string
  readonly items: ReadonlyArray<{ readonly itemId: string; readonly threadId: string }>
}

export interface PendingReview {
  readonly stepId: string
  readonly actions: readonly string[]
  readonly candidateDigest: string
  readonly revision: number
  readonly interruptId: string
}

export interface DecisionSubmission {
  readonly action: string
  /** 决定所指向的候选摘要；与暂停时不一致即拒绝。 */
  readonly digest: string
  /** 领域决定对象，原样写入审批步骤的输出端口。 */
  readonly payload?: unknown
}

export type DecisionOutcome =
  | { readonly status: 'accepted'; readonly applied: true }
  | { readonly status: 'duplicate'; readonly applied: false; readonly message: string }
  | {
      readonly status: 'rejected'
      readonly applied: false
      readonly reason: 'no_pending_review' | 'stale_candidate' | 'run_cancelled' | 'action_not_allowed'
      readonly message: string
    }

/** 条目状态投影的词汇与数据库投影（workflow_items.state）保持同一套。 */
export type ItemRunState = WorkflowItemState

/**
 * 批次覆盖（WK04）：冻结清单里的每个条目都要有归属状态。签收整批之前核对它，
 * 声明的条目数、登记的条目数与各状态数量之和对不上，说明有条目被丢掉了。
 */
export interface RunCoverage {
  /** 冻结清单里的条目数。 */
  readonly declared: number
  /** 实际登记了状态的条目数。 */
  readonly tracked: number
  readonly byState: Readonly<Record<ItemRunState, number>>
}

export interface RunItemStatus {
  readonly itemId: string
  readonly threadId: string
  readonly state: ItemRunState
  readonly pendingReview?: PendingReview
  /** Historical read-only packet; never a live decision or accepted output. */
  readonly storedReviewSnapshot?: StoredReviewSnapshot
  readonly outputs?: Readonly<Record<string, unknown>>
  /** 缺口单列：缺失的必需输出与失败原因，不做无声丢弃。 */
  readonly gaps?: readonly string[]
  readonly error?: string
  /** 图内保存的回执引用（步骤 → operationKey）。 */
  readonly receiptRefs?: Readonly<Record<string, string>>
  readonly artifactRefs?: readonly ArtifactRef[]
  /**
   * 结果未明的调用（只有意图没有回执的 operationKey）。宿主据此保留费用风险占用：
   * 这些键在对账出结果之前不会自行消失，重启、超时或跨日都不解除。
   * null 表示这份状态看不到回执账本（库里的投影）：是未知，不是没有——
   * 宿主不能拿 null 当作「没有未决调用」去释放费用风险占用。
   */
  readonly unresolvedCalls: readonly string[] | null
  /** 条目线程被推进的次数；null 的含义同 unresolvedCalls——投影里读不到。 */
  readonly drives: number | null
}

export interface RunStatus {
  readonly runId: string
  readonly projectId: string
  readonly kitId: string
  readonly kitVersion: string
  readonly revision: number
  readonly parentRunId?: string
  readonly cancelled: boolean
  readonly items: readonly RunItemStatus[]
  readonly coverage: RunCoverage
  /**
   * 这份状态是谁算的。memory：本实例正在推进这个运行，条目的输出、待审内容、未决调用
   * 都是实时的；stored：库里已有、但不在本实例内存里的运行，只有条目状态可信，
   * 输出 / 待审内容 / 产物 / 回执引用缺省，未决调用与推进次数是 null。
   */
  readonly source: 'memory' | 'stored'
  /**
   * 批次汇总（05 规格 §7.1）：读状态时按条目投影现算，不落库；
   * 别的实例从数据库读到的批次状态与推进中的实例一致。
   */
  readonly batchStatus: WorkflowBatchStatus
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

interface ItemState {
  readonly itemId: string
  readonly threadId: string
  state: ItemRunState
  pendingReview?: PendingReview
  outputs?: Record<string, unknown>
  gaps?: string[]
  error?: string
  receiptRefs?: Record<string, string>
  artifactRefs?: ArtifactRef[]
  /** 暂停在步骤边界：条目没有失败，恢复后从检查点继续（内存态，不写业务失败）。 */
  paused?: boolean
  idle: Deferred
  drives: number
}

interface RunRecord {
  readonly runId: string
  readonly projectId: string
  readonly requestId: string
  /** 启动这份运行时的请求内容摘要；同一 requestId 再来时据此判断是不是同一份请求（WK05）。 */
  readonly requestDigest: string
  readonly taskId: string
  /**
   * 启动这份运行时挂载的真实 Task；null 表示没有挂载（taskId 是项目内的占位标识）。
   * 派生的修订沿用父运行的归属 Task：agent 节点在同一个 Task 名下建子运行，签收时按 Task 也找得到这次修订。
   */
  readonly owningTaskId: string | null
  readonly kit: WorkflowKit
  readonly plan: CompiledPlan
  readonly confirmed: ConfirmedPlan
  readonly pack?: PackRef
  readonly packReviewerBinding?: RuntimeBinding
  readonly packTools?: ReturnType<typeof bindPackTools>
  readonly packAttempts: Map<string, { attempts: number; failure?: PackExecutionError }>
  readonly items: readonly RunItemSpec[]
  readonly modelConfig: unknown
  readonly budget: unknown
  readonly goal: string
  readonly rework?: AgentReworkContext
  readonly revision: number
  readonly parentRunId?: string
  readonly candidateDigest: (value: unknown) => string
  readonly reconciler?: Reconciler
  readonly faults?: RunFaults
  /** 取消后置位：不再开始任何新的调用，在途调用照常写回执。 */
  cancelled: boolean
  /** 取消信号：运行被取消时触发，交给执行端口去停在途调用（不认这个字段的端口不受影响）。 */
  readonly abort: AbortController
  readonly itemStates: Map<string, ItemState>
}

export interface CoordinatorOptions {
  readonly deliveryDataDir?: string
  readonly packExecution?: PackExecutionDeps
  readonly registry: WorkflowExecutorRegistry
  readonly grant: AuthorityGrant
  readonly port: AdeExecutionPort
  /**
   * 运行关联的宿主数据库：运行与条目登记、取消意图、状态投影都写在这里，
   * 同一（项目、requestId）的唯一性由库里的唯一约束裁决。必填，不做「没传就退回纯内存」的静默降级。
   */
  readonly store: AdeStore
  /** 跨「进程重启」共享线程状态时，由调用方传入同一个检查点器。 */
  readonly checkpointer?: MemorySaver
  readonly receiptStore?: ReceiptStore
  readonly packGrant?: AuthorityGrant
  readonly artifacts?: ProjectArtifactStore
  readonly candidateDigest?: (value: unknown) => string
  /** Host-only observer for an item error before projection or checkpoint reads. */
  readonly observeItemFailure?: (error: unknown, state: 'failed' | 'cancelled') => void
}

/** 深拷贝启动快照：启动之后调用方再改动原始对象，不影响已启动的运行。 */
function frozenCopy<T>(value: T): T {
  return structuredClone(value)
}

export class WorkflowRunCoordinator {
  private readonly runs = new Map<string, RunRecord>()
  private readonly runsByRequest = new Map<string, string>()
  /** 已应用的审批决定：键 = 运行、条目、停靠点、动作、候选摘要。 */
  private readonly appliedDecisions = new Set<string>()
  /** 每个条目已应用过的（动作、候选摘要）：没有待审停靠点时据此识别重复提交。 */
  private readonly appliedActionsByItem = new Map<string, Set<string>>()
  private readonly receiptStore: ReceiptStore
  private readonly checkpointer: MemorySaver
  private readonly artifacts?: ProjectArtifactStore
  /** 本实例标识：写在 workflow_runs.lease_owner 里，标记哪个实例在推进这个运行。 */
  private readonly instanceId = newId('coord')

  constructor(private readonly options: CoordinatorOptions) {
    this.receiptStore = options.receiptStore ?? new ReceiptStore()
    this.checkpointer = options.checkpointer ?? new MemorySaver()
    this.artifacts = options.artifacts
  }

  /**
   * 按（项目、requestId）去重，且 requestId 绑定请求内容（WK05）：内容相同的重复请求返回原运行，
   * 不再启动第二份图；内容不同却复用同一 requestId 是冲突，不把旧运行交回去。
   * 请求内容包含归属 Task（复审修正 WF-12）：另一个 Task 用同一个 requestId 提交相同内容同样报冲突，
   * 不会拿到别人的运行。
   * 裁决在数据库（05 规格 §7.2「任务关联」的项目内请求幂等）：先查本实例内存（同一实例的快速路径），
   * 再查库——重启之后、另一个实例乃至另一个进程启动的运行都在库里；
   * 插入撞唯一约束（两方同时竞争）时同样按库里已有那行的请求摘要裁决。
   * 库里已有、但不在本实例内存里的运行只返回关联（deduplicated），不推进：恢复属下一轮。
   */
  startRun(options: StartRunOptions): RunAssociation {
    // requestId 是项目内请求幂等的业务键：空键与超长键在任何登记之前就被拒绝
    assertRequestId(options.requestId)
    // 清单先过闸：空标识与重复标识的清单在试算、启动两个入口都被拒绝，不留下任何运行
    assertValidItems(options.items)
    // 授权按项目发放：别的项目的授权清单不能用于本次运行
    if (this.options.grant.projectId !== options.projectId) {
      throw new Error(
        `授权清单属于项目 ${this.options.grant.projectId}，不能用于项目 ${options.projectId} 的运行`
      )
    }
    // taskId 必须是本项目真实存在的 Task；校验先于一切登记，被拒时库里不留任何运行行
    let taskId: string | null = null
    if (options.taskId !== undefined) {
      const task = this.options.store.getTask(options.taskId)
      if (!task) throw new Error(`Task ${options.taskId} 不存在，不能挂载项目 ${options.projectId} 的运行`)
      if (task.projectId !== options.projectId) {
        throw new Error(
          `Task ${options.taskId} 属于项目 ${task.projectId}，不能挂载项目 ${options.projectId} 的运行`
        )
      }
      taskId = task.id
    }
    const pack = options.pack ? frozenCopy(options.pack) : undefined
    const requestDigest = runRequestDigest({
      pack,
      kit: options.kit,
      items: options.items,
      modelConfig: options.modelConfig,
      budget: options.budget,
      goal: options.goal,
      parent: options.parent ?? null,
      taskId,
      rework: options.rework ?? null
    })
    const dedupeKey = `${options.projectId}\u0000${options.requestId}`
    const existing = this.runsByRequest.get(dedupeKey)
    if (existing) {
      const run = this.runs.get(existing)
      if (run) {
        if (run.requestDigest !== requestDigest) {
          throw new RequestConflictError(options.requestId, run.runId, run.requestDigest, requestDigest)
        }
        return this.association(run, 'deduplicated')
      }
    }
    const existingRow = getWorkflowRunByRequest(this.options.store, options.projectId, options.requestId)
    if (existingRow) {
      if (existingRow.requestDigest !== requestDigest) {
        throw new RequestConflictError(options.requestId, existingRow.id, existingRow.requestDigest, requestDigest)
      }
      // 库里已有的运行不在本实例内存里：只返回关联（投影），不推进；恢复属下一轮
      return this.associationFromRow(existingRow, 'deduplicated')
    }
    if (options.parent) {
      // 父运行里还有结果未明的调用时，不允许用新修订绕过对账另起一笔
      const parent = this.requireLocalRun(options.parent.runId)
      const unresolved = this.unresolvedCalls(parent)
      if (unresolved.length > 0) throw new UnresolvedCallsError(parent.runId, unresolved)
    }
    const kit = frozenCopy(options.kit)
    const packDeps = this.options.packExecution
    if (pack && (!packDeps || packDeps.projectId !== options.projectId)) {
      throw new PackExecutionError('PACK_PROJECT_UNAVAILABLE')
    }
    const packReviewerBinding = pack && kit.steps.some((step) => step.type === 'agent' && step.reviewerRole)
      ? frozenCopy(this.options.store.getRuntimeBinding('compliance', options.projectId))
      : undefined
    const packTools = pack && packDeps ? bindPackTools(packDeps, pack, kit, packReviewerBinding, options.taskId) : undefined
    const outcome = packTools ? { ok: true as const, plan: packTools.plan } : compileKit(kit, this.options.registry)
    if (!outcome.ok) throw new KitValidationError(outcome.issues as KitIssue[])
    const items = frozenCopy(options.items) as RunItemSpec[]
    const modelConfig = frozenCopy(options.modelConfig ?? null)
    const budget = frozenCopy(options.budget ?? null)
    const goal = options.goal ?? ''
    const rework = options.rework ? frozenCopy(options.rework) : undefined
    // 启动前按当前状态重算试算并逐段核对确认摘要（AT06）
    const trial = planRun({ plan: outcome.plan, items, modelConfig, budget, goal, pack })
    const verification = verifyPlanHash(options.confirmed, trial)
    if (!verification.ok) throw new PlanHashMismatchError(verification)
    // 运行标识由（项目、Kit、请求、父运行）决定，不用进程内序号：重启后用同一个请求重新启动
    // 得到同一个标识，嵌在 operationKey 里的运行部分才稳定，已付费的调用不会被重复发起
    const runId = `${options.projectId}:${kit.id}:${digestOf({
      requestId: options.requestId,
      parent: options.parent ?? null
    }).slice(0, 16)}`
    const confirmed = pack ? confirmPlan(trial) : options.confirmed
    const run: RunRecord = {
      runId,
      projectId: options.projectId,
      requestId: options.requestId,
      requestDigest,
      taskId: taskId ?? `${options.projectId}:task:${options.requestId}`,
      owningTaskId: taskId,
      kit,
      plan: outcome.plan,
      confirmed,
      pack,
      packTools,
      packReviewerBinding,
      packAttempts: new Map(),
      items,
      modelConfig,
      budget,
      goal,
      ...(rework ? { rework } : {}),
      revision: (options.parent?.revision ?? 0) + 1,
      parentRunId: options.parent?.runId,
      candidateDigest: pack ? digestOf : options.candidateDigest ?? this.options.candidateDigest ?? digestOf,
      reconciler: options.reconciler,
      faults: options.faults,
      cancelled: false,
      abort: new AbortController(),
      itemStates: this.indexItems(items, runId)
    }
    // 登记走数据库（运行行、租约认领与全部条目行在一个事务里）；真有并发竞争时由唯一约束裁决
    const registered = registerWorkflowRun(this.options.store, {
      id: runId,
      projectId: options.projectId,
      taskId,
      parentRunId: options.parent?.runId ?? null,
      requestId: options.requestId,
      requestDigest,
      kitId: kit.id,
      kitVersion: kit.version,
      planHash: options.confirmed.planHash,
      revision: run.revision,
      leaseOwner: this.instanceId,
      kit,
      items,
      modelConfig,
      budget,
      confirmed,
      goal
    })
    if (!registered.ok) {
      if (registered.existing.requestDigest !== requestDigest) {
        throw new RequestConflictError(
          options.requestId,
          registered.existing.id,
          registered.existing.requestDigest,
          requestDigest
        )
      }
      return this.associationFromRow(registered.existing, 'deduplicated')
    }
    this.runs.set(runId, run)
    this.runsByRequest.set(dedupeKey, runId)
    // 长图登记后立即返回关联；线程在后台推进，宿主调度槽不被占住
    for (const item of run.itemStates.values()) {
      const spec = run.items.find((entry) => entry.itemId === item.itemId)
      const seedPorts: Record<string, unknown> = {}
      for (const [name, value] of Object.entries(spec?.input ?? {})) seedPorts[`$input.${name}`] = value
      void this.drive(run, item, { ports: seedPorts })
    }
    return this.association(run, 'started')
  }

  /** 修订：沿用已验证的快照派生新修订号；模板、依赖、输入、预算任一变化都会在启动核对时被拒绝。 */
  deriveRun(runId: string, requestId: string): RunAssociation {
    const parent = this.requireLocalRun(runId)
    return this.startRun({
      projectId: parent.projectId,
      requestId,
      // 派生的修订挂在父运行同一个归属 Task 下（父运行没有挂载 Task 时派生后同样没有）
      ...(parent.owningTaskId !== null ? { taskId: parent.owningTaskId } : {}),
      kit: parent.kit,
      pack: parent.pack,
      confirmed: parent.confirmed,
      items: parent.items,
      modelConfig: parent.modelConfig,
      budget: parent.budget,
      goal: parent.goal,
      ...(parent.rework ? { rework: parent.rework } : {}),
      parent: { runId, revision: parent.revision },
      candidateDigest: parent.candidateDigest,
      reconciler: parent.reconciler,
      faults: parent.faults
    })
  }

  /**
   * 单一推进者：只有等待决定的条目可以提交决定；同一候选在同一停靠点的同一决定只推进一次。
   * 决定绑定当前候选摘要与修订号；旧候选的决定被拒绝，不重放。
   */
  submitDecision(runId: string, itemId: string, submission: DecisionSubmission): DecisionOutcome {
    const run = this.requireLocalRun(runId)
    const item = run.itemStates.get(itemId)
    if (!item) throw new Error(`运行 ${runId} 中没有条目 ${itemId}`)
    // 取消意图可能是别的实例落库的：先读库同步，再判断这个运行还接不接受决定
    this.syncCancelIntent(run)
    if (run.cancelled) {
      return {
        status: 'rejected',
        applied: false,
        reason: 'run_cancelled',
        message: `运行 ${runId} 已取消，不再接受审批决定；需要继续请在对账后派生新的修订`
      }
    }
    // 决定标识含停靠点：同一候选在同一停靠点的同一动作只算一次；
    // 同一候选之后经过另一个停靠点是新的决定，不能被误判成重复
    const itemKey = `${runId}\u0000${itemId}`
    const actionKey = `${submission.action}\u0000${submission.digest}`
    const pending = item.pendingReview
    if (pending) {
      if (this.appliedDecisions.has(`${itemKey}\u0000${pending.stepId}\u0000${actionKey}`)) {
        return { status: 'duplicate', applied: false, message: '同一候选的同一决定已经应用过，不再推进' }
      }
    } else {
      // 没有待审停靠点：这个决定之前应用过就是重复提交，否则没有可推进的审批
      if (this.appliedActionsByItem.get(itemKey)?.has(actionKey)) {
        return { status: 'duplicate', applied: false, message: '同一候选的同一决定已经应用过，不再推进' }
      }
      return {
        status: 'rejected',
        applied: false,
        reason: 'no_pending_review',
        message: `条目 ${itemId} 当前没有等待中的审批停靠点`
      }
    }
    const snapshot=readWaitingReviewSnapshot(this.options.store,run.projectId,runId,itemId)
    if(snapshot.status!=='preserved'||digestOf(snapshot.packet.pending)!==digestOf(pending))return {
      status:'rejected',applied:false,reason:'stale_candidate',message:'待审快照无法核验，不接受决定'
    }
    if (submission.digest !== pending.candidateDigest) {
      return {
        status: 'rejected',
        applied: false,
        reason: 'stale_candidate',
        message: `决定指向的候选摘要 ${submission.digest} 与当前候选 ${pending.candidateDigest} 不一致；旧决定不能重放到新候选`
      }
    }
    if (run.packTools && !pending.actions.includes(submission.action)) {
      return { status: 'rejected', applied: false, reason: 'action_not_allowed', message: 'Pack review action is not declared' }
    }
    this.appliedDecisions.add(`${itemKey}\u0000${pending.stepId}\u0000${actionKey}`)
    const appliedActions = this.appliedActionsByItem.get(itemKey) ?? new Set<string>()
    appliedActions.add(actionKey)
    this.appliedActionsByItem.set(itemKey, appliedActions)
    item.pendingReview = undefined
    item.state = 'running'
    this.projectItemState(run, item)
    item.idle = deferred()
    const envelope: DecisionEnvelope = {
      digest: submission.digest,
      revision: pending.revision,
      payload: run.packTools
        ? { action: submission.action, approved: submission.action === 'approve' }
        : submission.payload ?? { action: submission.action }
    }
    void this.drive(run, item, new Command({ resume: envelope }))
    return { status: 'accepted', applied: true }
  }

  /**
   * 取消：先把取消意图落库，再把它落到库里的条目投影上，最后才动内存（05 规格 §7.1
   * 「取消先持久化取消意图，再发中断信号」）。落库失败就不动内存，不假装取消。
   * 停在审批的条目直接结束；在途的条目在下一个步骤被拒后停下，已经开始的调用照常写回执。
   * 只有意图没有回执的调用保持待对账（status().unresolvedCalls），宿主据此保留费用风险占用；
   * 这里不做任何重派。还有条目在途时批次是 cancelling，不是 cancelled。
   * 运行不在本实例内存里时同样落意图、落投影，返回库里的投影；推进它的实例会在下一次
   * 派工、停靠或读状态时读到意图并停下。
   */
  cancelRun(runId: string): RunStatus {
    const run = this.runs.get(runId)
    if (!run) return this.cancelRunFromRecord(runId)
    this.persistCancel(runId)
    this.applyCancelIntent(run)
    return this.status(runId)
  }

  /** 库里已有、但不在本实例内存里的运行：落取消意图与投影（幂等）后返回库里的投影状态。 */
  private cancelRunFromRecord(runId: string): RunStatus {
    this.requireStoredRun(runId)
    this.persistCancel(runId)
    return this.statusFromRecord(this.requireStoredRun(runId))
  }

  /**
   * 取消意图先落库，再把「停在审批的条目直接结束」落到投影上；两步都在动任何内存之前。
   * 投影那一步是条件更新，重复调用无副作用。
   */
  private persistCancel(runId: string): void {
    recordWorkflowCancelIntent(this.options.store, runId)
    cancelWorkflowReviewItems(this.options.store, runId)
  }

  /**
   * 把取消作用到内存：置标志；停在审批的条目直接结束，不再展示待审内容。
   * 在途的条目不动——它们的调用照常写回执，在下一个步骤被拒后停下。
   * 先改完内存再逐个写投影：写投影半途失败时内存里的状态仍然是自洽的。
   */
  private applyCancelIntent(run: RunRecord): void {
    if (run.cancelled) return
    run.cancelled = true
    // 先发中断信号：执行端口据此停掉在途调用并落 REL-10 的停止处置（只发一次）
    run.abort.abort()
    const parked = [...run.itemStates.values()].filter(
      (item) => item.state === 'waiting_review' || item.paused === true
    )
    for (const item of parked) {
      item.paused = false
      item.state = 'cancelled'
      item.pendingReview = undefined
    }
    for (const item of parked) this.projectItemState(run, item)
  }

  /**
   * 别的实例落的取消意图没有信号可发给本实例：读库同步。
   * 每次派工前、图停靠后、接受决定或重试前、读状态前各查一次——一次主键查询。
   */
  private syncCancelIntent(run: RunRecord): void {
    if (run.cancelled) return
    if (workflowCancelRequested(this.options.store, run.runId)) this.applyCancelIntent(run)
  }

  /** 失败条目的恢复：重建图实例（等价于重启后从代码重建），同一检查点线程从上个落点继续。 */
  retryItem(runId: string, itemId: string): void {
    const run = this.requireLocalRun(runId)
    // 取消意图可能是别的实例落库的：已取消的运行不重派
    this.syncCancelIntent(run)
    if (run.cancelled) {
      throw new Error(`运行 ${runId} 已取消，不会重派条目 ${itemId}；需要继续请在对账后派生新的修订`)
    }
    const item = run.itemStates.get(itemId)
    if (!item) throw new Error(`运行 ${runId} 中没有条目 ${itemId}`)
    if (item.state !== 'failed') throw new Error(`条目 ${itemId} 处于 ${item.state}，只有失败条目可以重试`)
    item.idle = deferred()
    item.state = 'running'
    item.error = undefined
    this.projectItemState(run, item)
    void this.drive(run, item, {})
  }

  /**
   * 项目恢复后继续被暂停在步骤边界的条目：从各自检查点继续，不重放已经成功的步骤。
   * 暂停状态是内存态；项目本身仍暂停时不做任何事。
   */
  resumePausedRuns(projectId: string): string[] {
    if (this.projectPaused(projectId)) return []
    const resumed: string[] = []
    for (const run of this.runs.values()) {
      if (run.projectId !== projectId) continue
      this.syncCancelIntent(run)
      if (run.cancelled) continue
      let resumedThisRun = false
      for (const item of run.itemStates.values()) {
        if (!item.paused) continue
        item.paused = false
        item.error = undefined
        item.idle = deferred()
        item.state = 'running'
        this.projectItemState(run, item)
        void this.drive(run, item, {})
        resumedThisRun = true
      }
      if (resumedThisRun) resumed.push(run.runId)
    }
    return resumed
  }

  /** 等到所有条目线程不再推进（等待决定、待处理、完成或失败），供宿主安排后续派工。 */
  async waitUntilQuiescent(runId: string): Promise<void> {
    const run = this.requireLocalRun(runId)
    await Promise.all([...run.itemStates.values()].map((item) => item.idle.promise))
  }

  /**
   * 运行状态：本实例内存里的运行返回实时状态（先读库同步取消意图，别处落的取消立刻可见）；
   * 库里已有、但不在本实例内存里的运行返回基于投影的状态（条目状态取库里存的，见 statusFromRecord）。
   */
  status(runId: string): RunStatus {
    const run = this.runs.get(runId)
    if (run) return this.statusOfMemoryRun(run)
    return this.statusFromRecord(this.requireStoredRun(runId))
  }

  private statusOfMemoryRun(run: RunRecord): RunStatus {
    this.syncCancelIntent(run)
    // 审查 FIX-06：一次 status() 只扫一遍意图与回执账并按条目分组，避免 N 个条目各扫一遍整批账本（O(N*M)）。
    const unresolvedByItem = this.unresolvedCallsByItem(run)
    const items = run.items.map(({ itemId }) => {
      const item = run.itemStates.get(itemId)
      if (!item) throw new Error(`运行 ${run.runId} 缺少条目状态：${itemId}`)
      return {
        itemId,
        threadId: item.threadId,
        state: item.state,
        pendingReview: item.pendingReview,
        outputs: item.outputs,
        gaps: item.gaps,
        error: item.error,
        receiptRefs: item.receiptRefs,
        artifactRefs: item.artifactRefs,
        unresolvedCalls: unresolvedByItem.get(itemId) ?? [],
        drives: item.drives
      }
    })
    return {
      runId: run.runId,
      projectId: run.projectId,
      kitId: run.kit.id,
      kitVersion: run.kit.version,
      revision: run.revision,
      parentRunId: run.parentRunId,
      cancelled: run.cancelled,
      items,
      coverage: this.coverage(run),
      source: 'memory',
      batchStatus: workflowBatchStatus(run.cancelled, items.map((item) => item.state))
    }
  }

  /**
   * 基于数据库投影的状态：条目状态取库里存的投影。本实例看不到别的实例的回执账本
   * 与图线程——outputs、gaps、pendingReview、receiptRefs、artifactRefs 缺省，
   * unresolvedCalls 与 drives 是 null：读不到就是未知，不能写成「没有未决调用」「没推进过」。
   * 宿主要判断费用风险，得问正在推进这个运行的实例，或等回执账本落库。
   */
  private statusFromRecord(row: WorkflowRunRow): RunStatus {
    const items = listWorkflowItems(this.options.store, row.id)
    return {
      runId: row.id,
      projectId: row.projectId,
      kitId: row.kitId,
      kitVersion: row.kitVersion,
      revision: row.revision,
      parentRunId: row.parentRunId ?? undefined,
      cancelled: row.cancelRequestedAt !== null,
      items: items.map((item) => ({
        itemId: item.itemId,
        threadId: item.threadId,
        state: item.state,
        ...(item.state==='waiting_review'?{storedReviewSnapshot:readWaitingReviewSnapshot(this.options.store,row.projectId,row.id,item.itemId)}:{}),
        unresolvedCalls: null,
        drives: null
      })),
      // 覆盖对照的是两处：冻结清单（运行行里的快照）与实际落了状态的条目行。
      // 两边都取条目行数的话，行丢了这个对照也跟着缩，永远对得上（WK04 就空了）
      coverage: {
        declared: row.items.length,
        tracked: items.length,
        byState: this.countByState(items.map((item) => item.state))
      },
      source: 'stored',
      batchStatus: workflowBatchStatus(
        row.cancelRequestedAt !== null,
        items.map((item) => item.state)
      )
    }
  }

  /** 批次覆盖：声明的条目数、登记的条目数与各状态数量，签收整批之前用它核对没有丢条目。 */
  private coverage(run: RunRecord): RunCoverage {
    const byState = this.countByState([...run.itemStates.values()].map((item) => item.state))
    return { declared: run.items.length, tracked: run.itemStates.size, byState }
  }

  private countByState(states: readonly ItemRunState[]): Record<ItemRunState, number> {
    const byState: Record<ItemRunState, number> = {
      running: 0,
      waiting_review: 0,
      needs_review: 0,
      completed: 0,
      failed: 0,
      cancelled: 0
    }
    for (const state of states) byState[state] += 1
    return byState
  }

  /**
   * 清单里的每个条目登记一份自己的状态。按标识对齐的前提是标识唯一：登记数不等于清单数
   * 就有条目被覆盖掉了，宁可拒绝启动，也不让条目无声丢失（WK04）。
   */
  private indexItems(items: readonly RunItemSpec[], runId: string): Map<string, ItemState> {
    const states = new Map<string, ItemState>()
    for (const item of items) {
      states.set(item.itemId, {
        itemId: item.itemId,
        threadId: workflowThreadId(runId, item.itemId),
        state: 'running',
        idle: deferred(),
        drives: 0
      })
    }
    if (states.size !== items.length) throw new DuplicateItemIdError(duplicateItemIds(items))
    return states
  }

  itemState(runId: string, itemId: string): RunItemStatus {
    const status = this.status(runId)
    const item = status.items.find((entry) => entry.itemId === itemId)
    if (!item) throw new Error(`运行 ${runId} 中没有条目 ${itemId}`)
    return item
  }

  private association(run: RunRecord, status: 'started' | 'deduplicated'): RunAssociation {
    return {
      status,
      runId: run.runId,
      revision: run.revision,
      parentRunId: run.parentRunId,
      taskId: run.taskId,
      planHash: run.confirmed.planHash,
      items: [...run.itemStates.values()].map((item) => ({ itemId: item.itemId, threadId: item.threadId }))
    }
  }

  /** 库里那行运行给出的关联：条目与线程标识取条目表，taskId 缺省回落到项目内占位标识。 */
  private associationFromRow(row: WorkflowRunRow, status: 'started' | 'deduplicated'): RunAssociation {
    const items = listWorkflowItems(this.options.store, row.id)
    return {
      status,
      runId: row.id,
      revision: row.revision,
      parentRunId: row.parentRunId ?? undefined,
      taskId: row.taskId ?? `${row.projectId}:task:${row.requestId}`,
      planHash: row.planHash,
      items: items.map((item) => ({ itemId: item.itemId, threadId: item.threadId }))
    }
  }

  /**
   * 需要推进的操作（决定、重试、派生）只认本实例内存里的运行。库里已有但不在内存里的运行
   * 本轮明确拒绝：恢复属下一轮，这里不能假装成功；连库里都没有的运行按未登记拒绝。
   */
  private requireLocalRun(runId: string): RunRecord {
    const run = this.runs.get(runId)
    if (run) return run
    const row = getWorkflowRun(this.options.store, runId)
    if (row) {
      throw new Error(
        `运行 ${runId}（项目 ${row.projectId}）已登记在库，但不在本实例内存里；推进或恢复属下一轮，本实例不能操作它`
      )
    }
    throw new Error(`运行 ${runId} 未登记`)
  }

  /** status / cancel 的兜底查询：库里必须有这一行，否则按未登记拒绝。 */
  private requireStoredRun(runId: string): WorkflowRunRow {
    const row = getWorkflowRun(this.options.store, runId)
    if (!row) throw new Error(`运行 ${runId} 未登记`)
    return row
  }

  /** 条目状态投影写穿：本实例登记的运行一定有行，写不进去说明出现了不该有的并发接管。 */
  private projectItemState(run: RunRecord, item: ItemState): void {
    const updated = updateWorkflowItemState(this.options.store, run.runId, item.itemId, item.state)
    if (!updated) {
      throw new Error(
        `条目投影写不进去：运行 ${run.runId} 的条目 ${item.itemId} 在库里不存在（状态 ${item.state}）`
      )
    }
  }

  private grantFor(run: RunRecord): AuthorityGrant {
    return run.pack && this.options.packGrant ? this.options.packGrant : this.options.grant
  }

  /**
   * 条目停靠结算（05D D3）：结算产出的输出与条目状态在同一个事务里落库（05D 规格 §9「运行交付」）。
   * 输出只存 Kit outputs 声明的那些；没有可落库的输出时与普通投影完全一致。
   * 落库之后宿主才能从库里重建真实资产并幂等重试登记，不重跑已成功的付费节点。
   * 任一半失败（比如输出与已落库的候选冲突、条目行不存在）整个事务回滚，条目按失败处置。
   */
  private projectItemSettlement(run: RunRecord, item: ItemState): void {
    const outputs = this.settledOutputs(run, item)
    withTransaction(this.options.store, () => {
      if (item.state === 'completed' && run.packTools) {
        run.packTools.assertApproved()
        for (const capability of run.plan.requiredCapabilities) {
          const grant = this.grantFor(run).allowsCapability(capability)
          if (!grant.allowed) throw grant.denial
        }
        for (const key of run.plan.executorKeys) {
          const grant = this.grantFor(run).allowsExecutor(key)
          if (!grant.allowed) throw grant.denial
        }
        for (const [name, step] of run.packTools.sealedOutputs) {
          const receipt = this.receiptStore.lookup(item.receiptRefs?.[step] ?? '')
          if (receipt.status !== 'recorded' || receipt.receipt.evidence?.verdict !== 'pass' ||
              receipt.receipt.evidence.valueHash !== digestOf(item.outputs?.[name])) {
            throw new PackExecutionError('PACK_SEAL_REQUIRED')
          }
        }
        const duplicateProblem = packDuplicateProblem(this.options.store, {
          projectId: run.projectId, kitId: run.kit.id, kitVersion: run.kit.version,
          runId: run.runId, taskId: run.taskId, itemId: item.itemId
        }, item.outputs ?? {}, run.packTools.fingerprints, this.options.deliveryDataDir)
        if (duplicateProblem) {
          item.state = 'needs_review'
          item.gaps = [duplicateProblem]
          // Preserve the technical checker receipt without promoting provisional outputs.
          item.outputs = {}
        }
      }
      if (outputs.length && item.outputs && Object.keys(item.outputs).length > 0) {
        persistWorkflowItemOutputs(this.options.store, run.runId, run.revision, item.itemId, outputs)
      }
      const updated = updateWorkflowItemState(this.options.store, run.runId, item.itemId, item.state)
      if (!updated) {
        throw new Error(
          `条目投影写不进去：运行 ${run.runId} 的条目 ${item.itemId} 在库里不存在（状态 ${item.state}）`
        )
      }
    })
  }

  /** 结算时要落库的输出记录：只有结算写进条目的、Kit outputs 声明的输出才落库（暂停时的部分可见输出不落）。 */
  private settledOutputs(run: RunRecord, item: ItemState): WorkflowItemOutputInput[] {
    const outputs = item.outputs
    if (!outputs) return []
    const records: WorkflowItemOutputInput[] = []
    for (const [name, ref] of Object.entries(run.kit.outputs)) {
      const value = outputs[name]
      if (value === undefined) continue
      records.push({
        outputKey: name,
        portSchema: schemaOfPort(run.plan, ref),
        sha256: digestOf(value),
        byteLength: run.packTools ? Buffer.byteLength(canonicalJson(value)) : canonicalJson(value).length,
        valueJson: canonicalJson(value)
      })
    }
    return records
  }

  /** 结果未明的调用：本运行（可限定到某个条目）里只有意图没有回执的 operationKey。 */
  private unresolvedCallsByItem(run: RunRecord): Map<string, string[]> {
    const byItem = new Map<string, string[]>()
    for (const intent of this.receiptStore.listIntents()) {
      if (intent.runId !== run.runId) continue
      if (this.receiptStore.lookup(intent.operationKey).status !== 'intent_only') continue
      const list = byItem.get(intent.itemId)
      if (list) list.push(intent.operationKey)
      else byItem.set(intent.itemId, [intent.operationKey])
    }
    return byItem
  }

  private unresolvedCalls(run: RunRecord, itemId?: string): string[] {
    return this.receiptStore
      .listIntents()
      .filter((intent) => intent.runId === run.runId && (itemId === undefined || intent.itemId === itemId))
      .filter((intent) => this.receiptStore.lookup(intent.operationKey).status === 'intent_only')
      .map((intent) => intent.operationKey)
  }

  private assertNotCancelled(run: RunRecord): void {
    // 取消意图可能是别的实例落库的（只落库、发不了信号）：每次派工前读库同步。
    // 这是同步查询，查过之后到落意图之间没有等待，WF-01 的保证不受影响
    this.syncCancelIntent(run)
    if (run.cancelled) throw new RunCancelledError(run.runId)
  }

  private projectPaused(projectId: string): boolean {
    try {
      return Boolean(this.options.store.getBotState(projectId)?.paused)
    } catch {
      return false
    }
  }

  private isPauseStop(error: unknown): boolean {
    return error instanceof RunPausedError ||
      (error instanceof DelegationRefusedError && error.code === 'PROJECT_PAUSED')
  }

  /** 暂停只拦住新步骤派发；已经发出的调用照常返回、保存结果与费用。 */
  private assertNotPaused(run: RunRecord): void {
    if (this.projectPaused(run.projectId)) throw new RunPausedError(run.runId)
  }

  /**
   * 推进一个条目线程到下一个停靠点（暂停、待处理、完成或失败）。
   * 每次停靠都把条目状态投影写穿到库里：别的实例读 status() 时看到的是同一份状态
   * （05 规格 §7.2「批次清单」：状态是查询投影）。
   */
  private async drive(run: RunRecord, item: ItemState, input: object): Promise<void> {
    item.drives += 1
    const graph = buildKitGraph(run.plan, this.handlers(run, item), this.context(run, item), this.checkpointer)
    const config = { configurable: { thread_id: item.threadId } }
    try {
      const result = (await graph.invoke(input, config)) as KitGraphValue & { '__interrupt__'?: Array<{ id: string; value: unknown }> }
      // 图里保存的回执引用随每次停靠一起暴露：等待审批的条目也能追溯到已经付费的调用
      item.receiptRefs = { ...result.receipts }
      const pending = result.__interrupt__ ?? []
      // 图在跑的这一段里，可能有别的实例落了取消意图：先读库同步，再决定怎么停靠。
      // 否则条目会以「等待审批」停在库里，而运行已经取消了
      this.syncCancelIntent(run)
      if (run.cancelled) {
        // 取消之后停在当前位置：不展示待审内容，也不登记产物
        item.state = 'cancelled'
        item.pendingReview = undefined
      } else if (pending.length > 0) {
        const ask = pending[0].value as ReviewAsk
        item.state = 'waiting_review'
        item.pendingReview = {
          stepId: ask.stepId,
          actions: ask.actions,
          candidateDigest: ask.candidateDigest,
          revision: ask.revision,
          interruptId: pending[0].id
        }
        // 暂停时也暴露目前可见的输出，宿主据此展示待审内容
        const visible: Record<string, unknown> = {}
        for (const [name, ref] of Object.entries(run.kit.outputs)) {
          if (Object.prototype.hasOwnProperty.call(result.ports, ref)) visible[name] = result.ports[ref]
        }
        item.outputs = visible
        const reviewStep=run.plan.steps.find(step=>step.id===ask.stepId)
        if(!reviewStep||reviewStep.type!=='review')throw Error('WORKFLOW_REVIEW_SNAPSHOT_STEP')
        const candidate=result.ports[reviewStep.candidate as string]
        persistWaitingReviewSnapshot(this.options.store,{
          runId:run.runId,itemId:item.itemId,projectId:run.projectId,owner:this.instanceId,revision:run.revision,
          pending:item.pendingReview,candidate,outputs:visible,receiptRefs:item.receiptRefs??{},receiptStore:this.receiptStore
        })
        return
      } else {
        this.settle(run, item, result)
        // 结算的条目把输出与状态一起落库（05D D3）；失败或取消的条目照旧只写状态投影
        this.projectItemSettlement(run, item)
        if (run.packTools && item.state === 'completed') item.artifactRefs = this.registerArtifacts(run, item, item.outputs!)
        return
      }
      this.projectItemState(run, item)
    } catch (error) {
      if (!run.cancelled && this.isPauseStop(error)) {
        // 暂停不是业务失败：停在步骤边界，保留已完成步骤的检查点，恢复后从下一个步骤继续
        item.paused = true
        item.state = 'running'
        item.pendingReview = undefined
        item.error = undefined
        try {
          this.projectItemState(run, item)
        } catch {
          // 投影写不进去不影响内存里的暂停状态；恢复时会重试
        }
        item.receiptRefs = await this.checkpointReceipts(graph, config)
        return
      }
      item.state = run.cancelled ? 'cancelled' : 'failed'
      item.pendingReview = undefined
      try { this.options.observeItemFailure?.(error, item.state) } catch { /* diagnostics only */ }
      item.error = error instanceof Error ? error.message : String(error)
      // 失败本身的投影再写不进去（库里出问题时会这样）：内存状态已经是失败，不往外抛——
      // 这是后台线程，漏出去就是没人接的拒绝；投影失败的详情并进条目的错误里，不被吞掉
      try {
        this.projectItemState(run, item)
      } catch (projectionError) {
        item.error = `${item.error}；条目状态（${item.state}）写回数据库失败：${
          projectionError instanceof Error ? projectionError.message : String(projectionError)
        }`
      }
      // 失败或取消时也带上已经落进检查点的回执引用：在途调用写完的回执可以追溯
      item.receiptRefs = await this.checkpointReceipts(graph, config)
    } finally {
      item.idle.resolve()
    }
  }

  /** 从检查点读出已落图的回执引用；读不到就当没有，不影响失败本身的处理。 */
  private async checkpointReceipts(
    graph: ReturnType<typeof buildKitGraph>,
    config: { configurable: { thread_id: string } }
  ): Promise<Record<string, string>> {
    try {
      const checkpointState = await graph.getState(config)
      const receipts = (checkpointState.values as KitGraphValue | null)?.receipts
      return receipts && typeof receipts === 'object' ? { ...receipts } : {}
    } catch {
      return {}
    }
  }

  private settle(run: RunRecord, item: ItemState, result: KitGraphValue): void {
    const outputs: Record<string, unknown> = {}
    for (const [name, ref] of Object.entries(run.kit.outputs)) {
      if (Object.prototype.hasOwnProperty.call(result.ports, ref)) outputs[name] = result.ports[ref]
    }
    item.outputs = outputs
    item.receiptRefs = { ...result.receipts }
    const gaps: string[] = []
    for (const name of run.kit.acceptance.required) {
      if (outputs[name] === undefined) gaps.push(`必需输出「${name}」缺失，不能签收`)
    }
    for (const ref of run.kit.acceptance.mustPass) {
      if (result.ports[ref] !== true) gaps.push(`必需检查「${ref}」未通过，不能签收`)
    }
    for (const step of run.plan.steps) {
      if (result.steps[step.id]?.status === 'skipped' && step.outputs && Object.keys(step.outputs).length > 0) {
        const feedsRequired = Object.values(run.kit.outputs).some((ref) => ref.startsWith(`${step.id}.`))
        if (feedsRequired) gaps.push(`步骤「${step.id}」被跳过，其输出无法产生`)
      }
    }
    item.gaps = gaps
    item.state = gaps.length === 0 ? 'completed' : 'needs_review'
    item.artifactRefs = gaps.length === 0 && !run.packTools ? this.registerArtifacts(run, item, outputs) : []
  }

  /** 完成的条目把必需输出登记为本项目产物；摘要即产物版本引用的一部分。 */
  private registerArtifacts(run: RunRecord, item: ItemState, outputs: Record<string, unknown>): ArtifactRef[] {
    if (!this.artifacts) return []
    const refs: ArtifactRef[] = []
    for (const [name, ref] of Object.entries(run.kit.outputs)) {
      if (outputs[name] === undefined) continue
      const schema = schemaOfPort(run.plan, ref)
      const record = {
        projectId: run.projectId,
        artifactId: `${run.runId}:${item.itemId}:${name}`,
        version: 1,
        schema,
        sha256: digestOf(outputs[name]),
        byteLength: run.packTools ? Buffer.byteLength(canonicalJson(outputs[name])) : canonicalJson(outputs[name]).length
      }
      this.artifacts.put(record)
      refs.push(record)
    }
    return refs
  }

  private context(run: RunRecord, item: ItemState) {
    return { runId: run.runId, itemId: item.itemId, revision: run.revision, modelConfig: run.modelConfig }
  }

  private handlers(run: RunRecord, item: ItemState): KitGraphHandlers {
    return {
      candidateDigest: run.candidateDigest,
      invokeTool: (step, input, receipts) => this.invokeTool(run, item, step, input, receipts),
      invokeAgent: (step, input, receipts) => this.invokeAgent(run, item, step, input, receipts),
      // review 步骤只做暂停与读取决定；恢复值由宿主按绑定核对后下发
      review: (step, binding) => {
        this.assertNotPaused(run)
        return Promise.resolve(
          interrupt({
            stepId: step.id,
            actions: step.actions ?? [],
            candidateDigest: binding.candidateDigest,
            revision: binding.revision
          }) as unknown as DecisionEnvelope
        )
      }
    }
  }

  private invokeTool(
    run: RunRecord, item: ItemState, step: CompiledStep, input: Record<string, unknown>,
    receipts: Readonly<Record<string, string>>
  ): Promise<ToolOutcome> {
    const ref = step.use as string
    const assertAuthorized = (): void => {
      const allowed = this.grantFor(run).allowsExecutor(ref)
      if (!allowed.allowed) throw allowed.denial
    }
    assertAuthorized()
    this.assertNotCancelled(run)
    this.assertNotPaused(run)
    const packTools = run.packTools
    if (packTools) {
      const check = () => {
        this.assertNotCancelled(run)
        this.assertNotPaused(run)
        assertAuthorized()
        const capability = this.grantFor(run).allowsCapability('tool.run.isolated')
        if (!capability.allowed) throw capability.denial
        packTools.assertApproved()
      }
      check()
      const upstream = Object.fromEntries(Object.entries(receipts).flatMap(([node, key]) => {
        const result = this.receiptStore.lookup(key)
        return result.status === 'recorded' ? [[node, { key, executionRef: result.receipt.executionRef,
          evidence: result.receipt.evidence }]] : []
      }))
      const requestDigest = requestDigestOf({ pack: run.pack, stepId: step.id, executorKey: ref, input, upstream })
      const operation = `isolated:${ref}`
      const provenance = {
        projectId: run.projectId, runId: run.runId, itemId: item.itemId, revision: run.revision,
        operationKey: operationKey({ projectId: run.projectId, operation, target: `${run.runId}/${item.itemId}/${step.id}`, requestDigest }),
        upstream
      }
      return this.runMetered(run, item, step.id, ref, requestDigest, operation, check,
        () => packTools.invoke(step, input, run.abort.signal, check, provenance), true)
    }
    if (!step.metered) {
      return this.options.registry.invoke(ref, input, undefined).then((output) => ({ output }))
    }
    const requestDigest = requestDigestOf({ stepId: step.id, executorKey: ref, input })
    return this.runMetered(run, item, step.id, ref, requestDigest, `invoke:${ref}`, assertAuthorized, async () => {
      const output = await this.options.registry.invoke(ref, input, undefined)
      return { output }
    })
  }

  /**
   * 付费调用（计量工具、agent 委派）的统一包装：先落意图、再调用、再写回执，图内只保存 operationKey 引用。
   * 恢复时回执已存在就直接读取（不重复付费）；只有意图说明结果未知，必须先对账。
   * assertAuthorized 是调用方对这一步的授权核对：进入时查过一次，对账等待之后再查一次，两次用的是同一份授权清单。
   */
  private async runMetered(
    run: RunRecord,
    item: ItemState,
    stepId: string,
    executorKey: string,
    requestDigest: string,
    operation: string,
    assertAuthorized: () => void,
    call: () => Promise<{
      readonly output: unknown
      readonly executionRef?: string
      readonly usage?: AgentDelegationUsage
      readonly evidence?: Readonly<Record<string, unknown>>
    }>,
    isolated = false
  ): Promise<ToolOutcome> {
    const key = operationKey({
      projectId: run.projectId,
      operation,
      target: `${run.runId}/${item.itemId}/${stepId}`,
      requestDigest
    })
    const existing = this.receiptStore.lookup(key)
    if (existing.status === 'recorded') {
      return { output: existing.receipt.output, receiptKey: key }
    }
    if (existing.status === 'intent_only') {
      if (isolated || !run.reconciler) throw new OutcomeUnknownError(existing.intent)
      const verdict = await run.reconciler(existing.intent)
      if (verdict.executed) {
        if (!verdict.receipt) throw new OutcomeUnknownError(existing.intent)
        if (verdict.receipt.operationKey !== key) {
          throw new Error(`对账带回的回执（${verdict.receipt.operationKey}）不是这笔调用（${key}），不能采纳`)
        }
        // 对账拿到的回执落进账本：这笔调用有据可查，不再算结果未明
        this.receiptStore.recordReceipt(verdict.receipt)
        // 外部已经执行过，没有新的调用要发。但授权若在等待期间被撤销，这一步与进入时被拒一样不再往下走。
        // 先入账再拒绝：对账结论不因撤权丢失，这笔调用不会一直算未决。
        assertAuthorized()
        return { output: verdict.receipt.output, receiptKey: key }
      }
      // 对账确认外部没有执行：未决调用有了结论。重发与否是另一个决定，见下方
      this.receiptStore.resolveIntent(key, { note: verdict.note, resolvedAt: Date.now() })
    }
    // 对账要等外部答复，期间运行可能已被取消、授权也可能已被撤销。未执行只说明可以重发，不说明现在应该重发、
    // 现在有权重发：取消之后不落新的意图、不发起新的调用；授权撤销之后同样不落新的意图、不发起新的调用。
    // 两项检查都必须落在落意图之前——意图与调用之间没有等待，这里查过之后就没有再变的间隙；
    // 若在落意图之后才拒绝，会留下一笔从未发出的「未决调用」。
    this.assertNotCancelled(run)
    this.assertNotPaused(run)
    assertAuthorized()
    const attempt = isolated ? (run.packAttempts.get(key) ?? { attempts: 0 }) : undefined
    if (attempt) {
      if (attempt.failure && (!attempt.failure.retryable || attempt.attempts >= 2)) throw attempt.failure
      attempt.attempts++
      run.packAttempts.set(key, attempt)
    }
    const intent: CallIntent = {
      operationKey: key,
      projectId: run.projectId,
      runId: run.runId,
      itemId: item.itemId,
      stepId,
      executorKey,
      requestDigest,
      recordedAt: Date.now()
    }
    this.receiptStore.recordIntent(intent)
    if (run.faults?.crashAfterIntent?.(key)) throw new SimulatedCrashError('crash_after_intent', key)
    let result: Awaited<ReturnType<typeof call>>
    try {
      result = await call()
    } catch (error) {
      // 执行端口明确声明「调用发出之前被拒」：外部什么都没发生，这笔意图当场有了结论，
      // 不再占着费用风险。调用发出之后的失败不走这里——结果未知，意图保持待对账
      if (attempt && (!(error instanceof PackExecutionError) || error.code !== 'PACK_STOP_UNCONFIRMED')) {
        const failure = error instanceof PackExecutionError ? error : new PackExecutionError('PACK_DISPATCH_BLOCKED')
        if (this.isPauseStop(error)) attempt.attempts--
        else attempt.failure = failure
        this.receiptStore.resolveIntent(key, { note: failure.code, resolvedAt: Date.now() })
      }
      if (error instanceof DelegationRefusedError) {
        this.receiptStore.resolveIntent(key, {
          note: `调用发出之前被拒 [${error.code}]：${error.message}`,
          resolvedAt: Date.now()
        })
      }
      throw error
    }
    this.receiptStore.recordReceipt({
      operationKey: key,
      output: result.output,
      ...(result.executionRef ? { executionRef: result.executionRef } : {}),
      // 端口如实带出费用可知性；不带用量信息的端口（模拟端口、计量工具）保持未知
      costUnknown: isolated ? false : result.usage ? result.usage.costStatus !== 'known' : true,
      ...(result.evidence ? { evidence: result.evidence } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      recordedAt: Date.now()
    })
    if (run.faults?.crashAfterReceipt?.(key)) throw new SimulatedCrashError('crash_after_receipt', key)
    return { output: result.output, receiptKey: key }
  }

  /**
   * agent 步骤经 ADE 执行端口委派：能力必须在授权清单内，请求按 Task 契约的精简版组装。
   * 委派要调用模型，是付费调用，和计量工具一样先落意图、再写回执；回执里保存执行引用。
   * 运行带返工上下文时（05D D3 复审修正 D3-02）每一次委派都带上它，它也是这笔调用的请求内容：
   * 同一步骤换了退回意见就是另一笔调用。首次执行不带，请求与操作键与之前完全相同。
   */
  private invokeAgent(
    run: RunRecord, item: ItemState, step: CompiledStep, input: Record<string, unknown>,
    receipts: Readonly<Record<string, string>>
  ): Promise<ToolOutcome> {
    if (step.type !== 'agent' || step.goal === undefined) {
      throw new Error(`步骤「${step.id}」不是 agent 步骤，不能经执行端口委派`)
    }
    const boundAgent = run.packTools?.agent(step)
    const authorPort = boundAgent?.authorPort
    const authorReceipt = authorPort ? receipts[authorPort.split('.')[0]] : undefined
    const writer = authorReceipt ? this.receiptStore.lookup(authorReceipt) : undefined
    const author = writer?.status === 'recorded' ? writer.receipt.evidence?.session as AuthorSession | undefined : undefined
    const authorOutput = authorPort?.split('.')[1]
    const authorInput = Object.entries(step.inputs).find(([, source]) => source === authorPort)?.[0]
    const reviewValue = authorInput ? input[authorInput] : undefined
    const writerOutput = writer?.status === 'recorded' ? writer.receipt.output as Record<string, unknown> : undefined
    const reviewer = authorOutput && authorReceipt && author && run.packReviewerBinding &&
      typeof reviewValue === 'string' && writerOutput?.[authorOutput] === reviewValue ? {
        binding: run.packReviewerBinding,
        author,
        authorReceipt,
        candidateHash: digestOf(reviewValue)
      } : undefined
    if (boundAgent && step.reviewerRole && !reviewer) throw new PackExecutionError('PACK_AUTHOR_RECEIPT_REQUIRED')
    const assertAuthorized = (): void => {
      run.packTools?.assertApproved()
      for (const capability of step.requires ?? []) {
        const allowed = this.grantFor(run).allowsCapability(capability)
        if (!allowed.allowed) throw allowed.denial
      }
    }
    assertAuthorized()
    this.assertNotCancelled(run)
    this.assertNotPaused(run)
    // 同一步骤、同一份请求内容是同一笔逻辑操作：重试复用同一个键，只有请求内容变了才是新的委派
    const requestDigest = requestDigestOf({
      stepId: step.id,
      goal: step.goal,
      requires: step.requires ?? [],
      runtime: step.runtime ?? null,
      ...(step.reviewerRole ? { reviewerRole: step.reviewerRole } : {}),
      skills: step.skills ?? [],
      ...(run.pack ? { pack: run.pack, reviewer } : {}),
      budget: step.budget ?? null,
      timeoutMs: step.timeoutMs ?? null,
      acceptance: step.acceptance ?? [],
      revision: run.revision,
      input,
      ...(run.rework ? { rework: run.rework } : {})
    })
    // 与下面 runMetered 里的回执是同一个键：端口按它做费用预占与对账，回执与预占可以互查
    const key = operationKey({
      projectId: run.projectId,
      operation: `delegate:${step.id}`,
      target: `${run.runId}/${item.itemId}/${step.id}`,
      requestDigest
    })
    const request: AgentDelegationRequest = {
      ...(boundAgent ? { packAgent: { skills: boundAgent.skills, format: boundAgent.format, reviewer } } : {}),
      projectId: run.projectId,
      taskId: run.taskId,
      workflowRunId: run.runId,
      itemId: item.itemId,
      nodeId: step.id,
      goal: step.goal,
      requires: step.requires ?? [],
      runtime: step.runtime,
      ...(step.reviewerRole ? { reviewerRole: step.reviewerRole } : {}),
      skills: step.skills ?? [],
      acceptance: step.acceptance ?? [],
      inputs: input,
      outputs: step.outputs,
      budget: step.budget,
      timeoutMs: step.timeoutMs,
      revision: run.revision,
      operationKey: key,
      ...(run.rework ? { rework: run.rework } : {}),
      signal: run.abort.signal,
      // 端口打开会话要等外部握手：这段时间里运行可能被取消、这一步的能力授权可能被撤销，而上面那次核对
      // 在进入端口之前就已经做完。提示词真正发出之前再核对一次（复审修正 WF-10）
      beforeSend: () => {
        this.assertNotCancelled(run)
        assertAuthorized()
      }
    }
    return this.runMetered(run, item, step.id, `agent:${step.id}`, requestDigest, `delegate:${step.id}`, assertAuthorized, async () => {
      const result = await this.options.port.executeAgent(request)
      if (boundAgent && !result.evidence) throw new PackExecutionError('PACK_AGENT_EVIDENCE_REQUIRED')
      return {
        ...(result.evidence ? { evidence: result.evidence } : {}),
        output: result.output,
        ...(result.executionRef ? { executionRef: result.executionRef } : {}),
        ...(result.usage ? { usage: result.usage } : {})
      }
    })
  }
}

/** 找到产出某端口引用的步骤，取它声明的 Schema；找不到说明编排有缺陷。 */
function schemaOfPort(plan: CompiledPlan, ref: string): string {
  for (const step of plan.steps) {
    for (const [port, schema] of Object.entries(step.outputs)) {
      if (`${step.id}.${port}` === ref) return schema
    }
  }
  throw new Error(`端口引用「${ref}」没有声明它的步骤`)
}
