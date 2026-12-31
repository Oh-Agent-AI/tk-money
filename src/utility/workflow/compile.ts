/**
 * Kit 编译（Workflow Kit V0.1 §5.1「校验」）。
 *
 * 先走共享层 validateKit 拿到全部诊断；有问题的定义拒绝编译，不做任何替代（AT05）。
 * 编译本身是纯转换：把步骤、依赖、条件、审批停靠点整理成图构建所需的计划，
 * 不构建 LangGraph 图、不触发任何执行器调用、不产生副作用。
 */
import {
  validateKit,
  type ExecutorDescriptor,
  type KitAgentRuntime,
  type KitCondition,
  type KitIssue,
  type KitStep,
  type KitStepType,
  type PortRef,
  type WorkflowKit
} from '../../shared/workflow/kit-contract'
import type { ExecutorLookup } from '../../shared/workflow/executor-registry'

/** 与 ExecutorRegistry<任意上下文> 结构兼容的最小接口；编译只需要查询，不需要调用。 */
export interface ExecutorCatalog {
  lookup(ref: string): ExecutorLookup
  resolver(): (ref: string) => ExecutorDescriptor | null | 'conflict'
}

export interface CompiledStep {
  readonly id: string
  readonly type: KitStepType
  /** 依赖的步骤 ID：输入引用、条件引用与审批候选引用的上游。 */
  readonly deps: readonly string[]
  readonly inputs: Readonly<Record<string, PortRef>>
  readonly outputs: Readonly<Record<string, string>>
  readonly when?: KitCondition
  /** tool / workflow 步骤的 `id@精确版本` 引用。 */
  readonly use?: string
  /** agent 步骤的必需能力与委派信息（runtime 等只透传，不在编译层解释）。 */
  readonly goal?: string
  readonly requires?: readonly string[]
  readonly runtime?: KitAgentRuntime
  readonly reviewerRole?: 'compliance'
  readonly skills?: readonly string[]
  readonly budget?: number
  readonly timeoutMs?: number
  readonly acceptance?: readonly string[]
  /** review 步骤的候选端口引用。 */
  readonly candidate?: string
  readonly actions?: readonly string[]
  /** 登记描述符声明为计量执行的步骤；实际调用必须先落意图、再写回执。 */
  readonly metered: boolean
}

export interface CompiledPlan {
  readonly packHostApprovalHash?: string
  readonly packReviewerHash?: string
  readonly packRuntimeHashes?: Readonly<Record<string, string>>
  readonly kit: WorkflowKit
  readonly steps: readonly CompiledStep[]
  readonly entryIds: readonly string[]
  readonly terminalIds: readonly string[]
  /** 实际依赖：全部 tool / workflow 步骤的精确版本引用。 */
  readonly executorKeys: readonly string[]
  readonly meteredStepIds: readonly string[]
  readonly reviewStepIds: readonly string[]
  readonly requiredCapabilities: readonly string[]
}

export type CompileOutcome =
  | { readonly ok: true; readonly plan: CompiledPlan }
  | { readonly ok: false; readonly issues: readonly KitIssue[] }

function refOwner(ref: PortRef): string {
  const dot = ref.indexOf('.')
  return dot === -1 ? ref : ref.slice(0, dot)
}

/** 条件只是白名单数据，按当前端口值求值；不执行任何代码。 */
export function evalCondition(condition: KitCondition, ports: Readonly<Record<string, unknown>>): boolean {
  if ('eq' in condition) return ports[condition.eq[0]] === condition.eq[1]
  if ('exists' in condition) return ports[condition.exists] !== undefined
  if ('and' in condition) return condition.and.every((child) => evalCondition(child, ports))
  return condition.or.some((child) => evalCondition(child, ports))
}

/**
 * 校验并编译一份 Kit 定义。校验失败时返回全部诊断（逐项定位，调用方必须整体拒收）；
 * 通过时返回计划。catalog 缺省时只校验结构与引用，执行器登记与计量标记按未登记处理。
 */
export function compileKit(kit: WorkflowKit, catalog?: ExecutorCatalog): CompileOutcome {
  const issues = validateKit(kit, { resolveExecutor: catalog?.resolver() })
  if (issues.length > 0) return { ok: false, issues }

  const stepIndex = new Map<string, number>()
  kit.steps.forEach((step, index) => stepIndex.set(step.id, index))

  const describe = (ref: string | undefined): ExecutorDescriptor | null => {
    if (!ref || !catalog) return null
    const lookup = catalog.lookup(ref)
    return lookup.status === 'ok' ? lookup.descriptor : null
  }
  const steps = kit.steps.map((step) => buildStep(step, stepIndex, describe))
  const depended = new Set<string>()
  for (const step of steps) for (const dep of step.deps) depended.add(dep)
  return {
    ok: true,
    plan: {
      kit,
      steps,
      entryIds: steps.filter((step) => step.deps.length === 0).map((step) => step.id),
      terminalIds: steps.filter((step) => !depended.has(step.id)).map((step) => step.id),
      executorKeys: steps.flatMap((step) => (step.use ? [step.use] : [])),
      meteredStepIds: steps.filter((step) => step.metered).map((step) => step.id),
      reviewStepIds: steps.filter((step) => step.type === 'review').map((step) => step.id),
      requiredCapabilities: [
        ...new Set(steps.flatMap((step) => (step.type === 'agent' ? (step.requires ?? []) : [])))
      ]
    }
  }
}

function buildStep(
  step: KitStep,
  stepIndex: Map<string, number>,
  describe: (ref: string | undefined) => ExecutorDescriptor | null
): CompiledStep {
  const refs: PortRef[] = [...Object.values(step.in)]
  if (step.when) collectConditionRefs(step.when, refs)
  if (step.type === 'review') refs.push(step.candidate)
  const deps = [
    ...new Set(
      refs
        .map((ref) => refOwner(ref))
        .filter((owner) => owner !== '$input' && stepIndex.has(owner))
    )
  ]
  const base = {
    id: step.id,
    type: step.type,
    deps,
    inputs: step.in,
    outputs: step.out,
    when: step.when
  }
  if (step.type === 'agent') {
    return {
      ...base,
      type: step.type,
      goal: step.goal,
      requires: step.requires,
      runtime: step.runtime,
      ...(step.reviewerRole ? { reviewerRole: step.reviewerRole } : {}),
      skills: step.skills,
      budget: step.budget,
      timeoutMs: step.timeoutMs,
      acceptance: step.acceptance,
      metered: false
    }
  }
  if (step.type === 'review') {
    return {
      ...base,
      type: step.type,
      candidate: step.candidate,
      actions: step.actions,
      metered: false
    }
  }
  return {
    ...base,
    type: step.type,
    use: step.use,
    metered: describe(step.use)?.effect === 'metered'
  }
}

function collectConditionRefs(condition: KitCondition, refs: PortRef[]): void {
  if ('eq' in condition) refs.push(condition.eq[0])
  else if ('exists' in condition) refs.push(condition.exists)
  else if ('and' in condition) condition.and.forEach((child) => collectConditionRefs(child, refs))
  else condition.or.forEach((child) => collectConditionRefs(child, refs))
}
