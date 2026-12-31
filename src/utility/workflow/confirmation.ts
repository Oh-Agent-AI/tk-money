import type { PackRef } from '../../shared/workflow/pack-contract'
/**
 * 试算与确认摘要 planHash（Workflow Kit V0.1 §5.2「试算」、§5.3「确认」）。
 *
 * 试算只做静态推导：输入范围、最大展开量、必要能力、实际依赖、计量操作、人工停靠点与未知项，
 * 不触发任何执行器调用、扣费或发布。确认把模板、实际依赖、模型配置、输入版本、预算与目标摘要
 * 绑定为 planHash；启动时按当前状态重算并逐段比对，任一段变化都拒绝用旧摘要启动（AT06），
 * 已启动运行用的是启动时的快照，不受后续变化影响。
 * 条目清单先校验：空清单、空标识与重复标识在试算与启动两个入口都被拒绝（WK04）。
 * 启动请求的内容摘要与 planHash 的五段同源，供运行入口按 requestId 去重时比对请求内容（WK05）。
 */
import type { CompiledPlan } from './compile'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { AgentReworkContext } from './ade-execution-port'
import { digestOf } from './canonical'

export interface RunItemSpec {
  readonly itemId: string
  readonly input: Record<string, unknown>
}

/** 条目标识就是规格里的业务键（Workflow Kit V0.1 §5.4「图内批量项用稳定 itemId 对齐」）。 */
export abstract class InvalidRunItemsError extends Error {
  abstract readonly code: 'EMPTY_ITEM_LIST' | 'EMPTY_ITEM_ID' | 'DUPLICATE_ITEM_ID'
}

/** 清单里一个条目都没有：多半是上游筛选或映射出了错，这样的运行没有意义，却会占掉 requestId。 */
export class EmptyRunItemsError extends InvalidRunItemsError {
  readonly code = 'EMPTY_ITEM_LIST' as const
  constructor() {
    super('条目清单为空：批次里没有任何条目，不会启动')
    this.name = 'EmptyRunItemsError'
  }
}

/** 有条目没有标识：它无法与任何输出对齐，签收时只能被丢掉。 */
export class EmptyItemIdError extends InvalidRunItemsError {
  readonly code = 'EMPTY_ITEM_ID' as const
  constructor(readonly indexes: readonly number[]) {
    super(`条目清单第 ${indexes.join('、')} 位（从 0 数）没有 itemId；每个条目都要有非空白的标识`)
    this.name = 'EmptyItemIdError'
  }
}

/** 同一个标识出现多次：按标识对齐时这些条目会互相覆盖，只留下最后一份（WK04）。 */
export class DuplicateItemIdError extends InvalidRunItemsError {
  readonly code = 'DUPLICATE_ITEM_ID' as const
  constructor(readonly duplicates: ReadonlyArray<{ readonly itemId: string; readonly indexes: readonly number[] }>) {
    const listing = duplicates.map(({ itemId, indexes }) => `「${itemId}」（第 ${indexes.join('、')} 位）`).join('、')
    super(`条目清单里有重复的 itemId：${listing}；每个条目的标识必须唯一，重复的清单不会启动`)
    this.name = 'DuplicateItemIdError'
  }
}

/** 去掉首尾空白后相同的标识算同一个键：只有空白不同的两个标识是同一个键写了两次。 */
export function duplicateItemIds(
  items: readonly RunItemSpec[]
): Array<{ readonly itemId: string; readonly indexes: readonly number[] }> {
  const positions = new Map<string, number[]>()
  items.forEach((item, index) => {
    if (typeof item?.itemId !== 'string') return
    const key = item.itemId.trim()
    positions.set(key, [...(positions.get(key) ?? []), index])
  })
  return [...positions]
    .filter(([, indexes]) => indexes.length > 1)
    .map(([itemId, indexes]) => ({ itemId, indexes }))
}

/**
 * 拒绝空清单、空标识与重复标识。试算与启动两个入口都先过这一关：条目按标识对齐，
 * 空标识与重复标识的清单一旦进入运行，条目会在无声无息中丢失或相互覆盖。
 */
export function assertValidItems(items: readonly RunItemSpec[]): void {
  if (!Array.isArray(items) || items.length === 0) throw new EmptyRunItemsError()
  const blank = items.flatMap((item, index) =>
    typeof item?.itemId !== 'string' || item.itemId.trim().length === 0 ? [index] : []
  )
  if (blank.length > 0) throw new EmptyItemIdError(blank)
  const duplicates = duplicateItemIds(items)
  if (duplicates.length > 0) throw new DuplicateItemIdError(duplicates)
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
  readonly pack?: PackRef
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
  readonly pack?: PackRef
  readonly kitId: string
  readonly kitVersion: string
  readonly planHash: string
  readonly sections: PlanSections
}

export interface PlanRunOptions {
  readonly pack?: PackRef
  readonly plan: CompiledPlan
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly goal?: string
}

/** planHash 里来自 Kit 原文与本次请求的五段；启动请求摘要与它同源（模板段已含 Kit 的标识与版本）。 */
function contentSections(
  kit: WorkflowKit,
  items: readonly RunItemSpec[],
  modelConfig: unknown,
  budget: unknown,
  goal: string
): Pick<PlanSections, 'template' | 'modelConfig' | 'inputs' | 'budget' | 'goal'> {
  return {
    template: digestOf(kit),
    modelConfig: digestOf(modelConfig ?? null),
    inputs: digestOf(items.map((item) => ({ itemId: item.itemId, input: item.input }))),
    budget: digestOf(budget ?? null),
    goal: digestOf(goal)
  }
}

/**
 * 启动请求的内容摘要（WK05）：模板、输入清单、模型配置、预算、目标五段与 planHash 同源，
 * 另含父运行关联与归属 Task。同一（项目、requestId）只有摘要相同才算同一份请求的重复提交。
 * 归属 Task 进摘要（复审修正 WF-12）：requestId 在项目内唯一，不挂 Task 的运行也各算各的——
 * 两个不同的 Task 用同一个 requestId 提交相同内容时，报冲突，不把旧运行交出去。
 * 返工上下文进摘要（05D D3 复审修正 D3-02）：带它的请求与不带的不算同一份；首次执行不带，摘要与之前逐字相同。
 */
export function runRequestDigest(input: {
  readonly kit: WorkflowKit
  readonly pack?: PackRef
  readonly items: readonly RunItemSpec[]
  readonly modelConfig?: unknown
  readonly budget?: unknown
  readonly goal?: string
  readonly parent?: { readonly runId: string; readonly revision: number } | null
  /** 本次运行挂载的 Task；不挂载时省略或为 null。 */
  readonly taskId?: string | null
  /** 返工上下文；首次执行省略或为 null。 */
  readonly rework?: AgentReworkContext | null
}): string {
  const { kit, items, modelConfig, budget, goal, parent, taskId, rework, pack } = input
  return digestOf({
    ...contentSections(kit, items, modelConfig, budget, goal ?? ''),
    parent: parent ? { runId: parent.runId, revision: parent.revision } : null,
    task: taskId ?? null,
    ...(pack ? { pack } : {}),
    ...(rework ? { rework } : {})
  })
}

/** 试算：纯静态推导，零副作用。费用在模拟层不可估算，一律列入未知项。 */
export function planRun(options: PlanRunOptions): TrialPlan {
  const { plan, items, modelConfig, budget, goal } = options
  assertValidItems(items)
  const sections: PlanSections = {
    ...contentSections(plan.kit, items, modelConfig, budget, goal ?? ''),
    dependencies: digestOf({
      executors: [...plan.executorKeys].sort(), capabilities: [...plan.requiredCapabilities].sort(),
      ...(options.pack ? { pack: options.pack, runtimes: plan.packRuntimeHashes, reviewer: plan.packReviewerHash, hostApproval: plan.packHostApprovalHash } : {})
    })
  }
  const delegations = plan.steps.filter((step) => step.type === 'agent').map((step) => step.id)
  const meteredOps = [...plan.meteredStepIds, ...delegations]
  return {
    ...(options.pack ? { pack: Object.freeze({ ...options.pack }) } : {}),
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
    ...(trial.pack ? { pack: Object.freeze({ ...trial.pack }) } : {}),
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
