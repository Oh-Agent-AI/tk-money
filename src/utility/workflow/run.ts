/**
 * Workflow 运行入口（Workflow Kit V0.1 §5.3「确认」、§5.4「推进」、§5.5「验收」、§5.6「修订」）。
 *
 * 三组跨领域夹具走同一个入口：校验 → 编译 → 试算 → 核对 planHash → 按（项目、requestId）去重启动。
 * 长图登记后立即返回运行关联，图线程在后台推进；宿主的调度槽在等待人工决定或等待结果时释放，
 * 其他就绪任务可以继续（AT32）。审批绑定当前候选摘要与修订号，旧决定不能重放到新候选，
 * 同一新候选的重复确认只推进一次（WK03）。试算之后撤销授权，运行时核验拒绝实际调用，
 * 不自动切换执行者（WK02）。计量调用先落意图、再写回执，图内只保存引用；
 * 恢复时已完成直接读取、未知先对账（AT33）。
 *
 * 本文件是独立实验层：不接生产调度，不改任务执行器；检查点用内存实现。
 */
import { Command, MemorySaver, interrupt } from '@langchain/langgraph'
import type { ArtifactRef, ExecutorDescriptor, KitIssue, WorkflowKit } from '../../shared/workflow/kit-contract'
import { KitValidationError } from '../../shared/workflow/kit-contract'
import type { ExecutorLookup } from '../../shared/workflow/executor-registry'
import { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import type { CompiledPlan, CompiledStep, ExecutorCatalog } from './compile'
import { compileKit } from './compile'
import { canonicalJson, digestOf } from './canonical'
import { PlanHashMismatchError, confirmPlan, planRun, verifyPlanHash, type ConfirmedPlan } from './confirmation'
import type { RunItemSpec } from './confirmation'
import {
  OutcomeUnknownError,
  ReceiptStore,
  operationKey,
  requestDigestOf,
  type Reconciler
} from './receipts'
import type { AuthorityGrant } from './authority'
import type { AdeExecutionPort, AgentDelegationRequest } from './ade-execution-port'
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

export interface StartRunOptions {
  readonly projectId: string
  readonly requestId: string
  readonly kit: WorkflowKit
  readonly confirmed: ConfirmedPlan
  /** 冻结清单：条目顺序就是汇聚顺序，启动后不再改变。 */
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly goal?: string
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
  /** 承载本次运行的 Task 占位标识；05 接通 ADE 时映射为真实任务。 */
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
  | { readonly status: 'rejected'; readonly applied: false; readonly reason: 'no_pending_review' | 'stale_candidate'; readonly message: string }

export type ItemRunState = 'running' | 'waiting_review' | 'needs_review' | 'completed' | 'failed'

export interface RunItemStatus {
  readonly itemId: string
  readonly threadId: string
  readonly state: ItemRunState
  readonly pendingReview?: PendingReview
  readonly outputs?: Readonly<Record<string, unknown>>
  /** 缺口单列：缺失的必需输出与失败原因，不做无声丢弃。 */
  readonly gaps?: readonly string[]
  readonly error?: string
  /** 图内保存的回执引用（步骤 → operationKey）。 */
  readonly receiptRefs?: Readonly<Record<string, string>>
  readonly artifactRefs?: readonly ArtifactRef[]
  readonly drives: number
}

export interface RunStatus {
  readonly runId: string
  readonly projectId: string
  readonly kitId: string
  readonly kitVersion: string
  readonly revision: number
  readonly parentRunId?: string
  readonly items: readonly RunItemStatus[]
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
  idle: Deferred
  drives: number
}

interface RunRecord {
  readonly runId: string
  readonly projectId: string
  readonly requestId: string
  readonly taskId: string
  readonly kit: WorkflowKit
  readonly plan: CompiledPlan
  readonly confirmed: ConfirmedPlan
  readonly items: readonly RunItemSpec[]
  readonly modelConfig: unknown
  readonly budget: unknown
  readonly goal: string
  readonly revision: number
  readonly parentRunId?: string
  readonly candidateDigest: (value: unknown) => string
  readonly reconciler?: Reconciler
  readonly faults?: RunFaults
  readonly itemStates: Map<string, ItemState>
}

export interface CoordinatorOptions {
  readonly registry: WorkflowExecutorRegistry
  readonly grant: AuthorityGrant
  readonly port: AdeExecutionPort
  /** 跨「进程重启」共享线程状态时，由调用方传入同一个检查点器。 */
  readonly checkpointer?: MemorySaver
  readonly receiptStore?: ReceiptStore
  readonly artifacts?: ProjectArtifactStore
  readonly candidateDigest?: (value: unknown) => string
}

/** 深拷贝启动快照：启动之后调用方再改动原始对象，不影响已启动的运行。 */
function frozenCopy<T>(value: T): T {
  return structuredClone(value)
}

export class WorkflowRunCoordinator {
  private readonly runs = new Map<string, RunRecord>()
  private readonly runsByRequest = new Map<string, string>()
  private readonly appliedDecisions = new Map<string, string>()
  private readonly receiptStore: ReceiptStore
  private readonly checkpointer: MemorySaver
  private readonly artifacts?: ProjectArtifactStore
  private seq = 0

  constructor(private readonly options: CoordinatorOptions) {
    this.receiptStore = options.receiptStore ?? new ReceiptStore()
    this.checkpointer = options.checkpointer ?? new MemorySaver()
    this.artifacts = options.artifacts
  }

  /** 按（项目、requestId）去重：重复的启动请求返回原运行关联，不再启动第二份图。 */
  startRun(options: StartRunOptions): RunAssociation {
    const dedupeKey = `${options.projectId}\u0000${options.requestId}`
    const existing = this.runsByRequest.get(dedupeKey)
    if (existing) {
      const run = this.runs.get(existing)
      if (run) return this.association(run, 'deduplicated')
    }
    const kit = frozenCopy(options.kit)
    const outcome = compileKit(kit, this.options.registry)
    if (!outcome.ok) throw new KitValidationError(outcome.issues as KitIssue[])
    const items = frozenCopy(options.items) as RunItemSpec[]
    const modelConfig = frozenCopy(options.modelConfig ?? null)
    const budget = frozenCopy(options.budget ?? null)
    const goal = options.goal ?? ''
    // 启动前按当前状态重算试算并逐段核对确认摘要（AT06）
    const trial = planRun({ plan: outcome.plan, items, modelConfig, budget, goal })
    const verification = verifyPlanHash(options.confirmed, trial)
    if (!verification.ok) throw new PlanHashMismatchError(verification)
    this.seq += 1
    const runId = `${options.projectId}:${kit.id}:${this.seq}`
    const run: RunRecord = {
      runId,
      projectId: options.projectId,
      requestId: options.requestId,
      taskId: `${options.projectId}:task:${options.requestId}`,
      kit,
      plan: outcome.plan,
      confirmed: options.confirmed,
      items,
      modelConfig,
      budget,
      goal,
      revision: (options.parent?.revision ?? 0) + 1,
      parentRunId: options.parent?.runId,
      candidateDigest: options.candidateDigest ?? this.options.candidateDigest ?? ((value: unknown) => digestOf(value)),
      reconciler: options.reconciler,
      faults: options.faults,
      itemStates: new Map(
        items.map((item) => [
          item.itemId,
          { itemId: item.itemId, threadId: `${runId}:${item.itemId}`, state: 'running', idle: deferred(), drives: 0 } as ItemState
        ])
      )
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
    const parent = this.requireRun(runId)
    return this.startRun({
      projectId: parent.projectId,
      requestId,
      kit: parent.kit,
      confirmed: parent.confirmed,
      items: parent.items,
      modelConfig: parent.modelConfig,
      budget: parent.budget,
      goal: parent.goal,
      parent: { runId, revision: parent.revision },
      candidateDigest: parent.candidateDigest,
      reconciler: parent.reconciler,
      faults: parent.faults
    })
  }

  /**
   * 单一推进者：只有等待决定的条目可以提交决定；同一决定重复提交只推进一次。
   * 决定绑定当前候选摘要与修订号；旧候选的决定被拒绝，不重放。
   */
  submitDecision(runId: string, itemId: string, submission: DecisionSubmission): DecisionOutcome {
    const run = this.requireRun(runId)
    const item = run.itemStates.get(itemId)
    if (!item) throw new Error(`运行 ${runId} 中没有条目 ${itemId}`)
    // 决定标识只含（运行、条目、动作、候选摘要）：同一候选的同一动作天然幂等
    const decisionId = [runId, itemId, submission.action, submission.digest].join('\u0000')
    if (this.appliedDecisions.has(decisionId)) {
      return { status: 'duplicate', applied: false, message: '同一候选的同一决定已经应用过，不再推进' }
    }
    const pending = item.pendingReview
    if (!pending) {
      return {
        status: 'rejected',
        applied: false,
        reason: 'no_pending_review',
        message: `条目 ${itemId} 当前没有等待中的审批停靠点`
      }
    }
    if (submission.digest !== pending.candidateDigest) {
      return {
        status: 'rejected',
        applied: false,
        reason: 'stale_candidate',
        message: `决定指向的候选摘要 ${submission.digest} 与当前候选 ${pending.candidateDigest} 不一致；旧决定不能重放到新候选`
      }
    }
    this.appliedDecisions.set(
      decisionId,
      [runId, itemId, pending.stepId, pending.candidateDigest, pending.revision].join('\u0000')
    )
    item.pendingReview = undefined
    item.state = 'running'
    item.idle = deferred()
    const envelope: DecisionEnvelope = {
      digest: submission.digest,
      revision: pending.revision,
      payload: submission.payload ?? { action: submission.action }
    }
    void this.drive(run, item, new Command({ resume: envelope }))
    return { status: 'accepted', applied: true }
  }

  /** 失败条目的恢复：重建图实例（等价于重启后从代码重建），同一检查点线程从上个落点继续。 */
  retryItem(runId: string, itemId: string): void {
    const run = this.requireRun(runId)
    const item = run.itemStates.get(itemId)
    if (!item) throw new Error(`运行 ${runId} 中没有条目 ${itemId}`)
    if (item.state !== 'failed') throw new Error(`条目 ${itemId} 处于 ${item.state}，只有失败条目可以重试`)
    item.idle = deferred()
    item.state = 'running'
    item.error = undefined
    void this.drive(run, item, {})
  }

  /** 等到所有条目线程不再推进（等待决定、待处理、完成或失败），供宿主安排后续派工。 */
  async waitUntilQuiescent(runId: string): Promise<void> {
    const run = this.requireRun(runId)
    await Promise.all([...run.itemStates.values()].map((item) => item.idle.promise))
  }

  status(runId: string): RunStatus {
    const run = this.requireRun(runId)
    return {
      runId: run.runId,
      projectId: run.projectId,
      kitId: run.kit.id,
      kitVersion: run.kit.version,
      revision: run.revision,
      parentRunId: run.parentRunId,
      items: run.items.map(({ itemId }) => {
        const item = run.itemStates.get(itemId)
        if (!item) throw new Error(`运行 ${runId} 缺少条目状态：${itemId}`)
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
          drives: item.drives
        }
      })
    }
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

  private requireRun(runId: string): RunRecord {
    const run = this.runs.get(runId)
    if (!run) throw new Error(`运行 ${runId} 未登记`)
    return run
  }

  /** 推进一个条目线程到下一个停靠点（暂停、待处理、完成或失败）。 */
  private async drive(run: RunRecord, item: ItemState, input: object): Promise<void> {
    item.drives += 1
    const graph = buildKitGraph(run.plan, this.handlers(run, item), this.context(run, item), this.checkpointer)
    const config = { configurable: { thread_id: item.threadId } }
    try {
      const result = (await graph.invoke(input, config)) as KitGraphValue & { '__interrupt__'?: Array<{ id: string; value: unknown }> }
      const pending = result.__interrupt__ ?? []
      if (pending.length > 0) {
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
      } else {
        this.settle(run, item, result)
      }
    } catch (error) {
      item.state = 'failed'
      item.pendingReview = undefined
      item.error = error instanceof Error ? error.message : String(error)
    } finally {
      item.idle.resolve()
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
    for (const step of run.plan.steps) {
      if (result.steps[step.id]?.status === 'skipped' && step.outputs && Object.keys(step.outputs).length > 0) {
        const feedsRequired = Object.values(run.kit.outputs).some((ref) => ref.startsWith(`${step.id}.`))
        if (feedsRequired) gaps.push(`步骤「${step.id}」被跳过，其输出无法产生`)
      }
    }
    item.gaps = gaps
    item.state = gaps.length === 0 ? 'completed' : 'needs_review'
    item.artifactRefs = gaps.length === 0 ? this.registerArtifacts(run, item, outputs) : []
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
        byteLength: canonicalJson(outputs[name]).length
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
      invokeTool: (step, input) => this.invokeTool(run, item, step, input),
      invokeAgent: (step, input) => this.invokeAgent(run, item, step, input),
      // review 步骤只做暂停与读取决定；恢复值由宿主按绑定核对后下发
      review: (step, binding) =>
        Promise.resolve(
          interrupt({
            stepId: step.id,
            actions: step.actions ?? [],
            candidateDigest: binding.candidateDigest,
            revision: binding.revision
          }) as unknown as DecisionEnvelope
        )
    }
  }

  private invokeTool(run: RunRecord, item: ItemState, step: CompiledStep, input: Record<string, unknown>): Promise<ToolOutcome> {
    const ref = step.use as string
    const allowed = this.options.grant.allowsExecutor(ref)
    if (!allowed.allowed) throw allowed.denial
    if (!step.metered) {
      return this.options.registry.invoke(ref, input, undefined).then((output) => ({ output }))
    }
    return this.invokeMetered(run, item, step, input)
  }

  /**
   * 计量调用：先落意图、再调用、再写回执，图内只保存 operationKey 引用。
   * 恢复时回执已存在就直接读取（不重复付费）；只有意图说明结果未知，必须先对账。
   */
  private async invokeMetered(
    run: RunRecord,
    item: ItemState,
    step: CompiledStep,
    input: Record<string, unknown>
  ): Promise<ToolOutcome> {
    const ref = step.use as string
    const digest = requestDigestOf({ stepId: step.id, executorKey: ref, input })
    const key = operationKey({
      projectId: run.projectId,
      operation: `invoke:${ref}`,
      target: `${run.runId}/${item.itemId}/${step.id}`,
      requestDigest: digest
    })
    const existing = this.receiptStore.lookup(key)
    if (existing.status === 'recorded') {
      return { output: existing.receipt.output, receiptKey: key }
    }
    if (existing.status === 'intent_only') {
      if (!run.reconciler) throw new OutcomeUnknownError(existing.intent)
      const verdict = await run.reconciler(existing.intent)
      if (verdict.executed) {
        if (!verdict.receipt) throw new OutcomeUnknownError(existing.intent)
        return { output: verdict.receipt.output, receiptKey: key }
      }
    }
    this.receiptStore.recordIntent({
      operationKey: key,
      projectId: run.projectId,
      runId: run.runId,
      itemId: item.itemId,
      stepId: step.id,
      executorKey: ref,
      requestDigest: digest,
      recordedAt: Date.now()
    })
    if (run.faults?.crashAfterIntent?.(key)) throw new SimulatedCrashError('crash_after_intent', key)
    const output = await this.options.registry.invoke(ref, input, undefined)
    this.receiptStore.recordReceipt({ operationKey: key, output, costUnknown: true, recordedAt: Date.now() })
    if (run.faults?.crashAfterReceipt?.(key)) throw new SimulatedCrashError('crash_after_receipt', key)
    return { output, receiptKey: key }
  }

  /** agent 步骤经 ADE 执行端口委派；能力必须在授权清单内，请求按 Task 契约的精简版组装。 */
  private async invokeAgent(run: RunRecord, item: ItemState, step: CompiledStep, input: Record<string, unknown>): Promise<unknown> {
    if (step.type !== 'agent' || step.goal === undefined) {
      throw new Error(`步骤「${step.id}」不是 agent 步骤，不能经执行端口委派`)
    }
    for (const capability of step.requires ?? []) {
      const allowed = this.options.grant.allowsCapability(capability)
      if (!allowed.allowed) throw allowed.denial
    }
    const request: AgentDelegationRequest = {
      projectId: run.projectId,
      taskId: run.taskId,
      workflowRunId: run.runId,
      itemId: item.itemId,
      nodeId: step.id,
      goal: step.goal,
      requires: step.requires ?? [],
      runtime: step.runtime,
      skills: step.skills ?? [],
      acceptance: step.acceptance ?? [],
      inputs: input,
      outputs: step.outputs,
      budget: step.budget,
      timeoutMs: step.timeoutMs,
      revision: run.revision
    }
    const result = await this.options.port.executeAgent(request)
    return result.output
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
