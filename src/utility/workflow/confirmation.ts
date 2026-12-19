/**
 * 试算与确认摘要 planHash（Workflow Kit V0.1 §5.2「试算」、§5.3「确认」）。
 *
 * 试算只做静态推导：输入范围、最大展开量、必要能力、实际依赖、计量操作、人工停靠点与未知项，
 * 不触发任何执行器调用、扣费或发布。确认把模板、实际依赖、模型配置、输入版本、预算与目标摘要
 * 绑定为 planHash；启动时按当前状态重算并逐段比对，任一段变化都拒绝用旧摘要启动（AT06），
 * 已启动运行用的是启动时的快照，不受后续变化影响。
 */
import type { CompiledPlan } from './compile'
import { digestOf } from './canonical'

export interface RunItemSpec {
  readonly itemId: string
  readonly input: Record<string, unknown>
}

/** planHash 的六个绑定段；每段单独留摘要，便于在失配时定位是哪一项变了。 */
export interface PlanSections {
  readonly template: string
  readonly dependencies: string
  readonly modelConfig: string
  readonly inputs: string
  readonly budget: string
  readonly goal: string
}

export type PlanSectionName = keyof PlanSections

export interface TrialPlan {
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly sections: PlanSections
  /** 输入契约（输入名 → Schema）。 */
  readonly inputRange: Readonly<Record<string, string>>
  /** 最大展开量：本次运行的条目数。 */
  readonly maxExpansion: number
  readonly requiredCapabilities: readonly string[]
  /** 实际依赖的执行器精确版本键。 */
  readonly executors: readonly string[]
  /** 计量操作：调用前必须落意图、写回执。 */
  readonly meteredOps: readonly string[]
  /** 人工停靠点：等待人工决定的步骤。 */
  readonly humanDocks: ReadonlyArray<{ readonly stepId: string; readonly actions: readonly string[] }>
  /** 已知不可估算的项；模拟执行器的费用统一按未知列出。 */
  readonly unknowns: readonly string[]
}

export interface ConfirmedPlan {
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly sections: PlanSections
}

export interface PlanRunOptions {
  readonly plan: CompiledPlan
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly goal?: string
}

/** 试算：纯静态推导，零副作用。费用在模拟层不可估算，一律列入未知项。 */
export function planRun(options: PlanRunOptions): TrialPlan {
  const { plan, items, modelConfig, budget, goal } = options
  const sections: PlanSections = {
    template: digestOf(plan.kit),
    dependencies: digestOf({ executors: [...plan.executorKeys].sort(), capabilities: [...plan.requiredCapabilities].sort() }),
    modelConfig: digestOf(modelConfig ?? null),
    inputs: digestOf(items.map((item) => ({ itemId: item.itemId, input: item.input }))),
    budget: digestOf(budget ?? null),
    goal: digestOf(goal ?? '')
  }
  const delegations = plan.steps.filter((step) => step.type === 'agent').map((step) => step.id)
  const meteredOps = [...plan.meteredStepIds, ...delegations]
  return {
    kitId: plan.kit.id,
    kitVersion: plan.kit.version,
    planHash: digestOf(sections),
    sections,
    inputRange: plan.kit.inputs,
    maxExpansion: items.length,
    requiredCapabilities: [...plan.requiredCapabilities].sort(),
    executors: [...plan.executorKeys].sort(),
    // 计量操作：声明为计量执行的工具步骤，加上全部 agent 委派（经模型执行，同样是付费调用）
    meteredOps,
    humanDocks: plan.reviewStepIds.map((stepId) => ({
      stepId,
      actions: [...(plan.steps.find((step) => step.id === stepId)?.actions ?? [])]
    })),
    unknowns: [
      ...plan.meteredStepIds.map((stepId) => `步骤 ${stepId} 的费用未知，等待明确额度`),
      ...delegations.map((stepId) => `agent 步骤 ${stepId} 的委派费用未知，等待明确额度`)
    ]
  }
}

/** 冻结试算结果为可启动的确认快照；快照不可变。 */
export function confirmPlan(trial: TrialPlan): ConfirmedPlan {
  return Object.freeze({
    kitId: trial.kitId,
    kitVersion: trial.kitVersion,
    planHash: trial.planHash,
    sections: Object.freeze({ ...trial.sections })
  })
}

export type PlanHashVerification =
  | { readonly ok: true; readonly planHash: string }
  | {
      readonly ok: false
      readonly section: PlanSectionName
      readonly expected: string
      readonly actual: string
      readonly message: string
    }

/** 用当前状态重算的试算与确认快照逐段比对；任一段失配都拒绝启动。 */
export function verifyPlanHash(confirmed: ConfirmedPlan, current: TrialPlan): PlanHashVerification {
  for (const section of Object.keys(confirmed.sections) as PlanSectionName[]) {
    const expected = confirmed.sections[section]
    const actual = current.sections[section]
    if (expected !== actual) {
      return {
        ok: false,
        section,
        expected,
        actual,
        message: `确认后的 ${section} 段已变化（确认时 ${expected}，当前 ${actual}），旧 planHash 不能启动，需要重新试算确认`
      }
    }
  }
  return confirmed.planHash === current.planHash
    ? { ok: true, planHash: current.planHash }
    : { ok: false, section: 'template', expected: confirmed.planHash, actual: current.planHash, message: 'planHash 不一致' }
}

export class PlanHashMismatchError extends Error {
  constructor(readonly verification: Extract<PlanHashVerification, { ok: false }>) {
    super(verification.message)
    this.name = 'PlanHashMismatchError'
  }
}
