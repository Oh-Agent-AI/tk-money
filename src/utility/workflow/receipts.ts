/**
 * 计量调用的意图与回执（Workflow Kit V0.1 §5「等待与重放」边界）。
 *
 * 付费调用与人工中断分属不同步骤；以项目、逻辑操作、对象、请求摘要生成稳定 operationKey。
 * 先持久化调用意图，再由宿主写回执，图内只保存引用。恢复时：已完成的直接读取回执，
 * 只有意图没有回执的属于「结果未知」，必须先对账再决定是否重发，不允许直接重复付费（AT33）。
 * 纯内存实现；生产里意图与回执落宿主账本，落库方式另行评估。
 */
import type { ExecutorLookup } from '../../shared/workflow/executor-registry'
import { digestOf } from './canonical'

export interface OperationKeyInput {
  readonly projectId: string
  /** 逻辑操作，例如 `invoke:<执行器精确版本>`；同一逻辑重试复用同一个键。 */
  readonly operation: string
  /** 操作对象，例如 `<运行>/<条目>/<步骤>`。 */
  readonly target: string
  /** 请求摘要：同摘要的重试视为同一逻辑操作。 */
  readonly requestDigest: string
}

/** 项目、逻辑操作、对象、请求摘要四段组合；各段转义后拼接，避免歧义。 */
export function operationKey(input: OperationKeyInput): string {
  const escape = (part: string): string => encodeURIComponent(part)
  return [input.projectId, input.operation, input.target, input.requestDigest].map(escape).join(':')
}

/** 由被调内容推导请求摘要；同一步骤的重复提交只要输入一致就得到同一个键。 */
export function requestDigestOf(parts: Record<string, unknown>): string {
  return digestOf(parts)
}

export interface CallIntent {
  readonly operationKey: string
  readonly projectId: string
  readonly runId: string
  readonly itemId: string
  readonly stepId: string
  readonly executorKey: string
  readonly requestDigest: string
  readonly recordedAt: number
}

export interface CallReceipt {
  readonly operationKey: string
  /** 调用结果；图内状态只保存本回执的引用（operationKey），值由宿主持有。 */
  readonly output: unknown
  /** 费用未知保持未知；模拟层统一记录为未知，不虚构数字。 */
  readonly costUnknown: boolean
  /** 经 ADE 执行端口委派时的执行引用；图内与回执里都只保存引用，不复制执行细节。 */
  readonly executionRef?: string
  readonly recordedAt: number
}

export type ReceiptLookup =
  | { readonly status: 'none' }
  | { readonly status: 'intent_only'; readonly intent: CallIntent }
  | { readonly status: 'recorded'; readonly intent: CallIntent; readonly receipt: CallReceipt }

/**
 * 对账钩子：宿主向外部渠道核实「这笔调用到底执行了没有」。
 * executed=true 时必须带回当时的回执；executed=false 表示外部没有执行，调用方可以安全重发。
 */
export type Reconciler = (intent: CallIntent) => Promise<ReconcileResult> | ReconcileResult

export interface ReconcileResult {
  readonly executed: boolean
  readonly receipt?: CallReceipt
  readonly note: string
}

export class ReceiptStore {
  private readonly intents = new Map<string, CallIntent>()
  private readonly receipts = new Map<string, CallReceipt>()

  /** 意图先行；同一 operationKey 重复落意图是幂等的，不产生第二条记录。 */
  recordIntent(intent: CallIntent): 'created' | 'existing' {
    if (this.intents.has(intent.operationKey)) return 'existing'
    this.intents.set(intent.operationKey, intent)
    return 'created'
  }

  recordReceipt(receipt: CallReceipt): void {
    if (!this.intents.has(receipt.operationKey)) {
      throw new Error(`回执没有对应的调用意图：${receipt.operationKey}；意图必须先于回执`)
    }
    this.receipts.set(receipt.operationKey, receipt)
  }

  lookup(operationKey: string): ReceiptLookup {
    const intent = this.intents.get(operationKey)
    if (!intent) return { status: 'none' }
    const receipt = this.receipts.get(operationKey)
    return receipt ? { status: 'recorded', intent, receipt } : { status: 'intent_only', intent }
  }

  /** 全部已落定的调用意图；宿主对账与测试断言从这里找键。 */
  listIntents(): readonly CallIntent[] {
    return [...this.intents.values()]
  }
}

export interface MeteredCallContext {
  readonly projectId: string
  readonly runId: string
  readonly itemId: string
  readonly stepId: string
  readonly executorKey: string
  readonly input: Record<string, unknown>
}

export type MeteredLookup = Exclude<ExecutorLookup, { status: 'ok' }>

export class MeteredCallBlockedError extends Error {
  constructor(readonly lookup: MeteredLookup) {
    super(`计量调用被阻断：${lookup.status}`)
    this.name = 'MeteredCallBlockedError'
  }
}

export class OutcomeUnknownError extends Error {
  constructor(readonly intent: CallIntent) {
    super(
      `调用 ${intent.operationKey} 只有意图没有回执，结果未知；必须先对账，不允许直接重发（未配置对账钩子）`
    )
    this.name = 'OutcomeUnknownError'
  }
}

/** 父运行里还有结果未明的调用时，不允许派生修订绕过对账另起一笔。 */
export class UnresolvedCallsError extends Error {
  constructor(
    readonly runId: string,
    readonly operationKeys: readonly string[]
  ) {
    super(
      `运行 ${runId} 有 ${operationKeys.length} 笔调用只有意图没有回执（${operationKeys.join('、')}），结果未知；先对账再派生修订，不能用新运行绕过`
    )
    this.name = 'UnresolvedCallsError'
  }
}
