/**
 * Kit 目录（TK-Money V1.5 · 05D D1，Manager 与 Workflow 产品集成规格 §3.2）。
 *
 * 纯模块：显式 import 进来的定义 → validateKit 校验 → 运行端可执行性核对 → 摘要。
 * 不扫描文件、不动态加载脚本、不读取项目数据，也不判断任何 Runtime 是否就绪（那是宿主试算时的事）。
 * 相同 ID + 版本 + 不同内容的登记隔离为冲突项，互不可用，正常模板不受影响。
 * 摘要只描述 Kit 本身：版本、输入、输出、依赖、效果、能力、兼容性、审批点与不可用原因，
 * 不含凭据或其他项目数据。详情用 lookup 按需展开，当前项目能否看到由调用方限制。
 */
import {
  isScalarSchema,
  validateKit,
  type ExecutorDescriptor,
  type KitIssue,
  type KitAgentRuntime,
  type KitStep,
  type PortRef,
  type SchemaRef,
  type WorkflowKit
} from '../../shared/workflow/kit-contract'
import { outputCheckLabel, scalarCheckId } from './output-checks'
import { compileKit, type ExecutorCatalog } from './compile'
import { digestOf } from './canonical'

export type KitUnavailableCode =
  /** validateKit 的诊断：结构、端口、依赖环、版本缺失等。 */
  | 'KIT_INVALID'
  /** 相同 ID + 版本登记了内容不同的定义，冲突项全部隔离。 */
  | 'KIT_CONFLICT'
  /** 子 Kit 步骤：运行端的图不展开子图。 */
  | 'SUBKIT_NOT_EXECUTABLE'
  /** 工具步骤依赖的执行器没有已登记的可调用实现。 */
  | 'TOOL_EXECUTOR_UNAVAILABLE'
  /** 工具步骤依赖的执行器声明了外部效果；只读 Kit 不允许。 */
  | 'EXTERNAL_EFFECT_NOT_ALLOWED'
  /** 非标量的输入：当前绑定只能提供字面量或文本。 */
  | 'INPUT_SCHEMA_UNSUPPORTED'
  /** 非标量的输出没有可执行的结构校验。 */
  | 'OUTPUT_VALIDATION_MISSING'
  /** 登记的具名检查没有实现。 */
  | 'OUTPUT_CHECK_UNKNOWN'
  /** 必需输出落在带条件的步骤上：条件不成立时输出会缺失。 */
  | 'CONDITIONAL_REQUIRED_OUTPUT'
  | 'PACK_STATIC_ONLY'
  | 'PACK_SKILL_UNAVAILABLE'
  | 'PACK_TOOL_NOT_AUTHORIZED'

export interface KitUnavailableReason {
  readonly code: KitUnavailableCode
  /** Kit 定义里的路径，例如 steps.2.use、outputs.report。 */
  readonly path: string
  readonly message: string
}

export interface KitSummary {
  readonly id: string
  readonly version: string
  /** Kit 规范化内容的摘要；相同 ID + 版本靠它区分内容。 */
  readonly contentHash: string
  readonly description: string
  /** 登记来源的说明，例如 builtin；只用于追溯。 */
  readonly source: string
  /** 输入名 → Schema。 */
  readonly inputs: Readonly<Record<string, SchemaRef>>
  /** 输出名 → 端口引用、Schema、是否验收必需，以及宿主会执行的检查。 */
  readonly outputs: Readonly<
    Record<string, {
      readonly ref: PortRef
      readonly schema: SchemaRef
      readonly required: boolean
      readonly checks: readonly string[]
    }>
  >
  /** 实际依赖：全部 tool / workflow 步骤的精确版本引用。 */
  readonly dependencies: readonly string[]
  /** 效果：计量工具、外部效果工具与 agent 委派的数量。 */
  readonly effects: {
    readonly meteredTools: readonly string[]
    readonly externalTools: readonly string[]
    readonly agentDelegations: number
  }
  /** agent 步骤必需能力的并集。 */
  readonly capabilities: readonly string[]
  readonly compatibility: {
    readonly stepTypes: readonly string[]
    readonly usesConditions: boolean
    /** 显式写了 runtime 的 agent 步骤；是否就绪由宿主核对。 */
    readonly pinnedRuntimeSteps: readonly string[]
  }
  /** 人工停靠点：review 步骤及其动作。 */
  readonly approvalPoints: ReadonlyArray<{ readonly stepId: string; readonly actions: readonly string[] }>
  readonly available: boolean
  readonly unavailableReasons: readonly KitUnavailableReason[]
}

/** 一条登记：Kit 原文不必合法——有问题的定义登记为不可用，不会让整个目录失效。 */
export interface KitCatalogEntry {
  readonly kit: unknown
  readonly source: string
  /**
   * 必需输出上宿主要执行的具名检查（output-checks.ts 登记的名字），按输出名索引。
   * 没有实现的名字让该 Kit 不可用；标量类型检查由宿主按 Schema 自动加上，不用在这里写。
   */
  readonly checks?: Readonly<Record<string, readonly string[]>>
}

export interface KitCatalogOptions {
  /** 已登记执行器；缺省时 tool 步骤按「宿主没有可调用实现」处理。 */
  readonly executors?: ExecutorCatalog
}

export type KitLookup =
  | { readonly status: 'ok'; readonly kit: WorkflowKit; readonly summary: KitSummary }
  | { readonly status: 'unknown_kit'; readonly reason: string }
  | {
      readonly status: 'unknown_version'
      readonly reason: string
      readonly knownVersions: readonly string[]
    }
  | { readonly status: 'conflict'; readonly reason: string }

export interface KitCatalog {
  /** 按 ID、版本排序的全部摘要，含不可用的。 */
  readonly summaries: readonly KitSummary[]
  /** 摘要里可用的那些，供规划提示列出候选。 */
  readonly available: readonly KitSummary[]
  /** 按精确版本取定义与摘要；未知与冲突都给出具体原因。 */
  lookup(kitId: string, version: string): KitLookup
}

const MAX_LISTED_REASONS = 8

function identityOf(raw: unknown): { id: string; version: string } {
  const record = raw as Partial<Record<string, unknown>> | null
  return {
    id: typeof record?.id === 'string' ? record.id : '',
    version: typeof record?.version === 'string' ? record.version : ''
  }
}

/** 端口引用对应的 Schema：`$input.x` 取输入契约，`step.port` 取步骤输出。 */
function portSchema(kit: WorkflowKit, ref: PortRef): SchemaRef | undefined {
  if (ref.startsWith('$input.')) return kit.inputs[ref.slice('$input.'.length)]
  const dot = ref.indexOf('.')
  if (dot === -1) return undefined
  const step = kit.steps.find((candidate) => candidate.id === ref.slice(0, dot))
  return step?.out[ref.slice(dot + 1)]
}

function pinnedRuntime(step: KitAgentRuntime | undefined): boolean {
  if (step === undefined) return false
  return typeof step === 'string' || (Array.isArray(step.preferred) && step.preferred.length > 0)
}

function textChecks(): string[] {
  return ['text.non_empty', 'text.readable', 'text.bounded']
}

/** 必需输出所在的步骤往上追溯，是否经过带条件的步骤。 */
function conditionalAncestor(kit: WorkflowKit, stepId: string): KitStep | null {
  const byId = new Map(kit.steps.map((step) => [step.id, step]))
  const seen = new Set<string>()
  const queue = [stepId]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (seen.has(current)) continue
    seen.add(current)
    const step = byId.get(current)
    if (!step) continue
    if (step.when) return step
    for (const ref of Object.values(step.in)) {
      const owner = refOwner(ref)
      if (owner !== '$input' && byId.has(owner)) queue.push(owner)
    }
  }
  return null
}

function refOwner(ref: PortRef): string {
  const dot = ref.indexOf('.')
  return dot === -1 ? ref : ref.slice(0, dot)
}

function summarize(
  kit: WorkflowKit,
  entry: KitCatalogEntry,
  contentHash: string,
  options: KitCatalogOptions
): KitSummary {
  const reasons: KitUnavailableReason[] = []
  const checks = entry.checks ?? {}

  for (const [name, schema] of Object.entries(kit.inputs)) {
    if (isScalarSchema(schema)) continue
    reasons.push({
      code: 'INPUT_SCHEMA_UNSUPPORTED',
      path: `inputs.${name}`,
      message: `输入「${name}」的 Schema 是 ${schema}，不是标量；当前的绑定只能提供字面量或文本`
    })
  }

  const outputs: Record<string, { ref: PortRef; schema: SchemaRef; required: boolean; checks: string[] }> = {}
  const requiredNames = new Set(kit.acceptance.required)
  for (const [name, ref] of Object.entries(kit.outputs)) {
    const schema = portSchema(kit, ref)
    const required = requiredNames.has(name)
    let outputChecks: string[] = []
    if (schema === undefined || !isScalarSchema(schema)) {
      reasons.push({
        code: 'OUTPUT_VALIDATION_MISSING',
        path: `outputs.${name}`,
        message: `输出「${name}」引用的端口「${ref}」不是标量，没有可执行的结构校验；补上校验登记前模板不能启用`
      })
    } else {
      const typeCheck = scalarCheckId(schema)!
      outputChecks = required && schema === 'string' ? [typeCheck, ...textChecks()] : [typeCheck]
      for (const check of checks[name] ?? []) {
        if (outputCheckLabel(check) === null) {
          reasons.push({
            code: 'OUTPUT_CHECK_UNKNOWN',
            path: `outputs.${name}`,
            message: `登记的检查「${check}」没有实现，宿主不能声称会核对这项输出`
          })
        } else {
          outputChecks = [...new Set([...outputChecks, check])]
        }
      }
    }
    outputs[name] = { ref, schema: schema ?? '', required, checks: outputChecks }
  }

  const meteredTools: string[] = []
  const externalTools: string[] = []
  const describeExecutor = (ref: string): ExecutorDescriptor | null => {
    if (!options.executors) return null
    const lookup = options.executors.lookup(ref)
    return lookup.status === 'ok' ? lookup.descriptor : null
  }
  kit.steps.forEach((step, index) => {
    const path = `steps.${index}`
    for (const [port, schema] of Object.entries(step.out)) {
      if (isScalarSchema(schema)) continue
      reasons.push({
        code: 'OUTPUT_VALIDATION_MISSING',
        path: `${path}.out.${port}`,
        message: `步骤「${step.id}」的输出端口「${port}」不是标量，没有可执行的结构校验`
      })
    }
    if (step.type === 'workflow') {
      reasons.push({
        code: 'SUBKIT_NOT_EXECUTABLE',
        path: `${path}.use`,
        message: `步骤「${step.id}」引用子 Kit「${step.use}」；运行端的图不展开子图，这一步不能执行`
      })
    }
    if (step.type === 'tool') {
      const descriptor = describeExecutor(step.use)
      if (!descriptor) {
        reasons.push({
          code: 'TOOL_EXECUTOR_UNAVAILABLE',
          path: `${path}.use`,
          message: `步骤「${step.id}」依赖执行器「${step.use}」，宿主没有已登记的可调用实现`
        })
      } else if (descriptor.effect === 'external') {
        reasons.push({
          code: 'EXTERNAL_EFFECT_NOT_ALLOWED',
          path: `${path}.use`,
          message: `步骤「${step.id}」依赖的执行器「${step.use}」声明了外部效果；只读 Kit 不允许外部效果`
        })
        externalTools.push(step.use)
      } else if (descriptor.effect === 'metered') {
        meteredTools.push(step.use)
      }
    }
  })

  const compiled = compileKit(kit, options.executors)
  if (compiled.ok) {
    for (const name of kit.acceptance.required) {
      const ref = kit.outputs[name]
      const owner = ref?.slice(0, ref.indexOf('.'))
      const conditional = owner ? conditionalAncestor(kit, owner) : null
      if (conditional) {
        reasons.push({
          code: 'CONDITIONAL_REQUIRED_OUTPUT',
          path: `outputs.${name}`,
          message: `必需输出「${name}」由带条件的步骤「${conditional.id}」产出；条件不成立时这一项会缺失`
        })
      }
    }
  }

  return {
    id: kit.id,
    version: kit.version,
    contentHash,
    description: kit.description?.trim() ?? '',
    source: entry.source,
    inputs: kit.inputs,
    outputs,
    dependencies: compiled.ok ? [...compiled.plan.executorKeys].sort() : [],
    effects: {
      meteredTools: [...meteredTools].sort(),
      externalTools: [...externalTools].sort(),
      agentDelegations: kit.steps.filter((step) => step.type === 'agent').length
    },
    capabilities: compiled.ok ? compiled.plan.requiredCapabilities : [],
    compatibility: {
      stepTypes: [...new Set(kit.steps.map((step) => step.type))],
      usesConditions: kit.steps.some((step) => step.when !== undefined),
      pinnedRuntimeSteps: kit.steps.flatMap((step) =>
        step.type === 'agent' && pinnedRuntime(step.runtime) ? [step.id] : []
      )
    },
    approvalPoints: kit.steps.flatMap((step) =>
      step.type === 'review' ? [{ stepId: step.id, actions: [...step.actions] }] : []
    ),
    available: reasons.length === 0,
    unavailableReasons: reasons
  }
}

function describeUnavailable(summary: KitSummary): string {
  return summary.unavailableReasons
    .slice(0, MAX_LISTED_REASONS)
    .map((reason) => `${reason.path}：${reason.message}`)
    .join('；')
}

/** 一条登记在目录里的落位；同键（ID + 版本）的登记放在一起，内容摘要不同就是冲突。 */
interface Slot {
  readonly id: string
  readonly version: string
  readonly entry: KitCatalogEntry
  readonly contentHash: string
  /** 校验后写入。 */
  summary?: KitSummary
}

function slotKey(id: string, version: string): string {
  return `${id}@${version}`
}

/** 有诊断的登记：只剩标识、来源与诊断，其余摘要为空。 */
function invalidSummary(slot: Slot, issues: readonly KitIssue[]): KitSummary {
  return {
    id: slot.id,
    version: slot.version,
    contentHash: slot.contentHash,
    description: '',
    source: slot.entry.source,
    inputs: {},
    outputs: {},
    dependencies: [],
    effects: { meteredTools: [], externalTools: [], agentDelegations: 0 },
    capabilities: [],
    compatibility: { stepTypes: [], usesConditions: false, pinnedRuntimeSteps: [] },
    approvalPoints: [],
    available: false,
    unavailableReasons: issues.map((issue) => ({
      code: 'KIT_INVALID' as const,
      path: issue.path,
      message: issue.message
    }))
  }
}

/**
 * 用显式登记的定义建目录。每条定义先过 validateKit：有诊断的登记为不可用并带上全部诊断；
 * 通过的再做运行端可执行性核对。目录构建是纯计算，不触发任何执行器调用。
 */
export function buildKitCatalog(
  entries: readonly KitCatalogEntry[],
  options: KitCatalogOptions = {}
): KitCatalog {
  const slots = new Map<string, Slot[]>()
  for (const entry of entries) {
    const { id, version } = identityOf(entry.kit)
    const key = slotKey(id, version)
    slots.set(key, [...(slots.get(key) ?? []), { id, version, entry, contentHash: digestOf(entry.kit) }])
  }

  const summaries: KitSummary[] = []
  for (const group of slots.values()) {
    const conflict = new Set(group.map((slot) => slot.contentHash)).size > 1
    for (const slot of group) {
      const issues = validateKit(slot.entry.kit, { resolveExecutor: options.executors?.resolver() })
      slot.summary = issues.length > 0
        ? invalidSummary(slot, issues)
        : summarize(slot.entry.kit as WorkflowKit, slot.entry, slot.contentHash, options)
      if (conflict) {
        const others = group
          .filter((other) => other !== slot)
          .map((other) => `${other.entry.source}（内容摘要 ${other.contentHash.slice(0, 12)}）`)
          .join('、')
        slot.summary = {
          ...slot.summary,
          available: false,
          unavailableReasons: [
            ...slot.summary.unavailableReasons,
            {
              code: 'KIT_CONFLICT',
              path: 'id',
              message: `Kit「${slot.id}@${slot.version}」登记了 ${group.length} 份内容不同的定义（${slot.entry.source} 与 ${others}），冲突项已隔离，修正登记前不能使用`
            }
          ]
        }
      }
      summaries.push(slot.summary!)
    }
  }
  summaries.sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version))

  const groupOf = (kitId: string, version: string): Slot[] | undefined => slots.get(slotKey(kitId, version))
  const knownVersions = (kitId: string): string[] =>
    [...new Set(
      [...slots.values()].flat().filter((slot) => slot.id === kitId).map((slot) => slot.version)
    )].sort()
  const offer = summaries
    .filter((summary) => summary.available)
    .map((summary) => `${summary.id}@${summary.version}`)
    .join('、')

  return {
    summaries,
    available: summaries.filter((summary) => summary.available),
    lookup(kitId: string, version: string): KitLookup {
      const group = groupOf(kitId, version)
      if (!group) {
        const versions = knownVersions(kitId)
        return versions.length === 0
          ? {
              status: 'unknown_kit',
              reason: `目录里没有 Kit「${kitId}」；可用：${offer || '（无）'}`
            }
          : {
              status: 'unknown_version',
              reason: `Kit「${kitId}」没有版本「${version}」；已登记：${versions.join('、')}`,
              knownVersions: versions
            }
      }
      if (group.length > 1 && new Set(group.map((slot) => slot.contentHash)).size > 1) {
        return {
          status: 'conflict',
          reason: `Kit「${kitId}@${version}」登记了 ${group.length} 份内容不同的定义，冲突项已隔离，修正登记前不能使用`
        }
      }
      const slot = group[0]!
      return { status: 'ok', kit: slot.entry.kit as WorkflowKit, summary: slot.summary! }
    }
  }
}

/** 给模型或用户看的不可用说明；可用的 Kit 返回 null。 */
export function kitUnavailableReason(summary: KitSummary): string | null {
  return summary.available ? null : describeUnavailable(summary)
}
