/**
 * Kit → LangGraph 图编译（Workflow Kit V0.1 §5、Rev 1.3 §6.2 的编译规则）。
 *
 * 每个步骤一个节点；节点先做就绪检查：上游有跳过则整支跳过、上游未齐则让出本轮，
 * 全部就绪才执行。汇合不依赖触发顺序：依赖在同一个超步完成时只触发一次，
 * 分布在不同超步时由就绪检查兜底，最终恰好执行一次。
 * agent 步骤不直接调用任何执行实现，一律经 ADE 执行端口委派；
 * review 步骤用 interrupt 暂停，恢复值是绑定候选摘要与修订号的决定信封。
 * 本文件不含任何领域判断；领域语义只存在于 Kit 数据、执行器与宿主提供的摘要函数里。
 */
import { Annotation, END, START, StateGraph, type MemorySaver } from '@langchain/langgraph'
import { isScalarSchema } from '../../shared/workflow/kit-contract'
import { evalCondition, type CompiledPlan, type CompiledStep } from './compile'

export interface KitStepContext {
  readonly runId: string
  readonly itemId: string
  readonly revision: number
  readonly modelConfig: unknown
}

export interface StepRecord {
  readonly status: 'done' | 'skipped'
}

export interface DecisionEnvelope {
  /** 决定所指向的候选摘要；与暂停时的绑定不一致就在节点内拒绝。 */
  readonly digest: string
  readonly revision: number
  /** 领域决定对象，原样写入步骤输出端口（例如由下游执行器再核对一次）。 */
  readonly payload: unknown
}

/** 审批暂停时广播给宿主的绑定信息；宿主据此决定接受、拒绝还是忽略重复的决定。 */
export interface ReviewAsk {
  readonly stepId: string
  readonly actions: readonly string[]
  readonly candidateDigest: string
  readonly revision: number
}

export interface KitGraphHandlers {
  /** tool 步骤：宿主完成授权核对与回执包装后调用注册表；返回输出值与回执引用（如有）。 */
  invokeTool(step: CompiledStep, input: Record<string, unknown>, receipts: Readonly<Record<string, string>>): Promise<ToolOutcome> | ToolOutcome
  /**
   * agent 步骤：经 ADE 执行端口委派。委派是付费调用，同样先落意图、再写回执；
   * 返回输出值与回执引用，图内只保存引用。
   */
  invokeAgent(step: CompiledStep, input: Record<string, unknown>, receipts: Readonly<Record<string, string>>): Promise<ToolOutcome> | ToolOutcome
  /** review 步骤：内部调用 interrupt 暂停；恢复时返回决定信封。 */
  review(step: CompiledStep, binding: { candidateDigest: string; revision: number }): Promise<DecisionEnvelope>
  /** 候选摘要：默认由宿主提供领域函数；通用层只保证同一值得到同一摘要。 */
  candidateDigest(value: unknown): string
}

export interface ToolOutcome {
  readonly output: unknown
  /** 回执引用（operationKey）；图内只保存引用，值由宿主的回执存储持有。 */
  readonly receiptKey?: string
}

export const KitGraphState = Annotation.Root({
  ports: Annotation<Record<string, unknown>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({})
  }),
  steps: Annotation<Record<string, StepRecord>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({})
  }),
  receipts: Annotation<Record<string, string>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({})
  })
})

export type KitGraphValue = typeof KitGraphState.State

export class MissingPortError extends Error {
  constructor(stepId: string, ref: string) {
    super(`步骤「${stepId}」需要的端口「${ref}」在上游完成后仍然缺失；这是编排缺陷，不允许以空结果继续`)
    this.name = 'MissingPortError'
  }
}

export class MissingOutputPortError extends Error {
  constructor(stepId: string, ports: readonly string[]) {
    super(`步骤「${stepId}」的返回值缺少声明的输出端口：${ports.join('、')}`)
    this.name = 'MissingOutputPortError'
  }
}

export class DecisionRejectedError extends Error {
  constructor(stepId: string) {
    super(`步骤「${stepId}」收到的决定与当前候选摘要或修订号不一致；旧决定不能重放到新候选上`)
    this.name = 'DecisionRejectedError'
  }
}

export class UnsupportedStepError extends Error {
  constructor(stepId: string, type: string) {
    super(`步骤「${stepId}」的类型「${type}」在本次独立实验中不执行：子图展开规则尚未纳入`)
    this.name = 'UnsupportedStepError'
  }
}

/**
 * 把编译计划构建为可运行的图。构建是纯组合：不执行任何步骤；
 * 检查点器由调用方提供，便于跨「进程重启」共享线程状态。
 */
export function buildKitGraph(
  plan: CompiledPlan,
  handlers: KitGraphHandlers,
  ctx: KitStepContext,
  checkpointer?: MemorySaver
) {
  // 节点名在循环里动态加入，宽化为 string 让边与节点用同一套标识
  const graph: StateGraph<typeof KitGraphState, KitGraphValue, Partial<KitGraphValue>, string> = new StateGraph(
    KitGraphState
  )
  for (const step of plan.steps) {
    graph.addNode(step.id, (state: KitGraphValue) => runStep(step, state, handlers, ctx))
  }
  const depended = new Set(plan.steps.flatMap((step) => step.deps))
  for (const step of plan.steps) {
    if (step.deps.length === 0) graph.addEdge(START, step.id)
    for (const dep of step.deps) graph.addEdge(dep, step.id)
    if (!depended.has(step.id)) graph.addEdge(step.id, END)
  }
  return graph.compile(checkpointer ? { checkpointer } : undefined)
}

async function runStep(
  step: CompiledStep,
  state: KitGraphValue,
  handlers: KitGraphHandlers,
  ctx: KitStepContext
): Promise<Partial<KitGraphValue>> {
  // 已结算的步骤不再执行：汇合节点可能被多次触发，只在最终一次真正干活
  if (state.steps[step.id]) return {}
  // 上游跳过 → 本支跳过；上游未齐 → 让出本轮，等剩余依赖完成时再次触发
  for (const dep of step.deps) {
    if (state.steps[dep]?.status === 'skipped') return { steps: { [step.id]: { status: 'skipped' } } }
  }
  if (!step.deps.every((dep) => state.steps[dep]?.status === 'done')) return {}
  if (step.when && !evalCondition(step.when, state.ports)) {
    return { steps: { [step.id]: { status: 'skipped' } } }
  }
  const input: Record<string, unknown> = {}
  for (const [port, ref] of Object.entries(step.inputs)) {
    if (!Object.prototype.hasOwnProperty.call(state.ports, ref)) throw new MissingPortError(step.id, ref)
    input[port] = state.ports[ref]
  }
  let result: unknown
  let receiptKey: string | undefined
  switch (step.type) {
    case 'tool': {
      const outcome = await handlers.invokeTool(step, input, state.receipts)
      result = outcome.output
      receiptKey = outcome.receiptKey
      break
    }
    case 'agent': {
      const outcome = await handlers.invokeAgent(step, input, state.receipts)
      result = outcome.output
      receiptKey = outcome.receiptKey
      break
    }
    case 'review': {
      const candidateValue = state.ports[step.candidate as string]
      const candidateDigest = handlers.candidateDigest(candidateValue)
      const envelope = await handlers.review(step, { candidateDigest, revision: ctx.revision })
      // 宿主已经核对过一次绑定；节点就绪后再核一次，防止恢复值指向旧候选或旧修订
      if (!envelope || envelope.digest !== candidateDigest || envelope.revision !== ctx.revision) {
        throw new DecisionRejectedError(step.id)
      }
      result = envelope.payload
      break
    }
    default:
      throw new UnsupportedStepError(step.id, step.type)
  }
  const outputs = extractStepOutputs(step, result)
  const ports: Record<string, unknown> = {}
  for (const [port, value] of Object.entries(outputs)) ports[`${step.id}.${port}`] = value
  return {
    ports,
    steps: { [step.id]: { status: 'done' } },
    ...(receiptKey ? { receipts: { [step.id]: receiptKey } } : {})
  }
}

/**
 * 按声明的端口 Schema 组织输出：非标量端口的值就是执行器的整个返回值（执行器返回的是领域对象，
 * 端口声明的是它的类型）；标量端口从返回对象的同名字段取值（质检通过位、冲突计数这类伴随值）。
 * 返回值不是对象时（单值结果），任何端口都取整个返回值。
 */
function extractStepOutputs(step: CompiledStep, result: unknown): Record<string, unknown> {
  const ports: Record<string, unknown> = {}
  const record =
    result !== null && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null
  for (const [port, schema] of Object.entries(step.outputs)) {
    if (record && isScalarSchema(schema)) {
      if (Object.prototype.hasOwnProperty.call(record, port)) ports[port] = record[port]
    } else {
      ports[port] = result
    }
  }
  return ports
}
