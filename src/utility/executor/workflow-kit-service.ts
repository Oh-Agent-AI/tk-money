/**
 * 工作流 Kit 任务的宿主侧核对与静态试算（TK-Money V1.5 · 05D D1）。
 *
 * 计划的每个入口（Manager 预览、Coordinator 预览、确认、Plan Patch、手工创建）都经 plan-validation
 * 来到这里：按目录核对 Kit 与精确版本、绑定与输入、输出与 Kit 契约，再用 compileKit + planRun 做试算。
 * 试算是纯推导：不调用执行器、不预占费用、不写运行记录；没有真实 Runtime 也允许试算，执行则必须就绪。
 * 就绪度只读宿主已有的会话适配器验证记录，不做任何握手。本文件不含 Kit 的领域内容。
 */
import type { TaskExecution, WorkflowTrialSummary } from '../../shared/contracts'
import type { WorkflowBinding } from '../../shared/execution-contract'
import {
  nativeSessionRuntimeCapability,
  WORKFLOW_KIT_START_ENV,
  WORKFLOW_START_DISABLED_MARK
} from '../../shared/execution'
import { SESSION_DRIVER_RUNTIMES } from '../../shared/runtime-descriptors'
import { compileKit, type CompiledPlan } from '../workflow/compile'
import { planRun, type RunItemSpec, type TrialPlan } from '../workflow/confirmation'
import { digestOf } from '../workflow/canonical'
import { kitUnavailableReason, type KitCatalog, type KitLookup } from '../workflow/kit-catalog'
import type { KitAgentRuntime, SchemaRef, WorkflowKit } from '../../shared/workflow/kit-contract'
import { builtinKitCatalog } from '../kits'
import { workflowKitPolicy } from '../coordinator/workflow-kit-policy'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { AGENT_SESSION_EXECUTION_CAPABILITY } from './workflow-agent-delegation'
import {
  loadArtifactInputs,
  MAX_INPUT_BYTES,
  preflightArtifactInputs
} from './artifact-input'

/** 单个字面量绑定的上限；更长的材料应登记为项目产物后用 asset 绑定。 */
export const WORKFLOW_MAX_LITERAL_BYTES = 16 * 1024

const encoder = new TextEncoder()

/** 工作流任务项在规划校验里的问题码；plan-validation 把它们并入 PLAN_ISSUE_CODES。 */
export const WORKFLOW_PLAN_ISSUE_CODES = {
  WORKFLOW_KIT_DISABLED: 'WORKFLOW_KIT_DISABLED',
  WORKFLOW_KIT_UNKNOWN: 'WORKFLOW_KIT_UNKNOWN',
  WORKFLOW_KIT_VERSION_UNKNOWN: 'WORKFLOW_KIT_VERSION_UNKNOWN',
  WORKFLOW_KIT_CONFLICT: 'WORKFLOW_KIT_CONFLICT',
  WORKFLOW_KIT_UNAVAILABLE: 'WORKFLOW_KIT_UNAVAILABLE',
  WORKFLOW_BINDING_INVALID: 'WORKFLOW_BINDING_INVALID',
  WORKFLOW_OUTPUT_MISMATCH: 'WORKFLOW_OUTPUT_MISMATCH'
} as const

export interface WorkflowPlanIssue {
  readonly code: string
  readonly field: string
  readonly reason: string
  readonly resolution: string
}

export interface WorkflowPlanCheck {
  readonly issues: readonly WorkflowPlanIssue[]
  /** 没有任何问题时才有值。 */
  readonly trial: WorkflowTrialSummary | null
}

export interface WorkflowPlanCheckInput {
  readonly store: Parameters<typeof preflightArtifactInputs>[0]
  readonly projectId: string
  /** 已通过 parseProposedExecution 的执行契约。 */
  readonly execution: TaskExecution
  /** 缺省用内置目录；测试可注入。 */
  readonly catalog?: KitCatalog
}

function lookupIssueCode(status: Exclude<KitLookup['status'], 'ok'>): string {
  switch (status) {
    case 'unknown_kit':
      return WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_KIT_UNKNOWN
    case 'unknown_version':
      return WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_KIT_VERSION_UNKNOWN
    default:
      return WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_KIT_CONFLICT
  }
}

/** 字面量与端口 Schema 是否相称；不相称时返回原因。 */
function literalSchemaProblem(value: string | number | boolean, schema: SchemaRef): string | null {
  switch (schema) {
    case 'string':
      return typeof value === 'string' ? null : `端口「${schema}」需要文本，收到${typeof value}`
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : '端口 number 需要数字'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) ? null : '端口 integer 需要整数'
    case 'positiveInteger':
      return typeof value === 'number' && Number.isInteger(value) && value > 0
        ? null
        : '端口 positiveInteger 需要正整数'
    case 'boolean':
      return typeof value === 'boolean' ? null : '端口 boolean 需要布尔值'
    default:
      return `端口 Schema「${schema}」不能用字面量绑定`
  }
}

/** Kit 的输出端口映射到的任务输出种类：文本给 text，其余标量给 structured_data。 */
export function outputKindFor(schema: SchemaRef): string {
  return schema === 'string' ? 'text' : 'structured_data'
}

/**
 * 核对一项工作流任务：目录里的精确版本 → 绑定覆盖全部输入且类型相称 → 产物已验收可读、版本一致
 * → 输出与 Kit 的必需输出一致。任何一条不满足都拒绝这一项，全部通过才做静态试算。
 * 全程只读：不改任务、不建运行、不预占费用。
 */
export function checkWorkflowPlanItem(input: WorkflowPlanCheckInput): WorkflowPlanCheck {
  const { store, projectId, execution } = input
  const workflow = execution.workflow
  const issues: WorkflowPlanIssue[] = []
  const reject = (code: string, field: string, reason: string, resolution: string): void => {
    issues.push({ code, field, reason, resolution })
  }
  if (!workflow || workflow.method.source !== 'kit') {
    // 契约层已经拒绝过草稿方法；这里只是兜底，不给试算
    reject(
      WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
      'execution.workflow.method',
      '只支持固定版本的 Kit（source=kit）',
      '从目录里选择精确版本的 Kit'
    )
    return { issues, trial: null }
  }
  const { kitId, version } = workflow.method
  const ref = `${kitId}@${version}`
  const lookup = (input.catalog ?? builtinKitCatalog()).lookup(kitId, version)
  if (lookup.status !== 'ok') {
    reject(
      lookupIssueCode(lookup.status),
      'execution.workflow.method',
      lookup.reason,
      '从内置目录选择精确版本。项目 Pack 候选可单独查看，执行需要独立的所有者授权和 Linux 工作节点。'
    )
    return { issues, trial: null }
  }
  const { kit, summary } = lookup
  if (!summary.available) {
    reject(
      WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_KIT_UNAVAILABLE,
      'execution.workflow.method',
      `Kit「${ref}」当前不可用：${kitUnavailableReason(summary)}`,
      '选用目录里可用的 Kit，或改为普通任务；宿主不会自动替换'
    )
    return { issues, trial: null }
  }

  const bindings = workflow.bindings
  for (const port of Object.keys(kit.inputs)) {
    if (bindings[port] === undefined) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
        `execution.workflow.bindings.${port}`,
        `Kit「${ref}」的输入「${port}」没有绑定`,
        '为每个 Kit 输入提供 literal 或 asset 绑定；空输入不能试算'
      )
    }
  }
  let literalBytes = 0
  for (const [port, binding] of Object.entries(bindings)) {
    const schema = kit.inputs[port]
    const path = `execution.workflow.bindings.${port}`
    if (schema === undefined) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
        path,
        `Kit「${ref}」没有输入端口「${port}」`,
        '只按 Kit 声明的输入端口名绑定'
      )
      continue
    }
    if (binding.from === 'literal') {
      const mismatch = literalSchemaProblem(binding.value, schema)
      if (mismatch) {
        reject(
          WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
          `${path}.value`,
          `输入「${port}」的字面量不合适：${mismatch}`,
          '按 Kit 的输入 Schema 提供字面量'
        )
        continue
      }
      if (typeof binding.value === 'string') literalBytes += encoder.encode(binding.value).length
    } else if (binding.from === 'asset') {
      if (schema !== 'string') {
        reject(
          WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
          path,
          `输入「${port}」需要 ${schema}；项目产物只能作为文本（string）绑定`,
          '改用字面量，或选择文本输入的 Kit'
        )
      }
    }
  }
  if (literalBytes > WORKFLOW_MAX_LITERAL_BYTES) {
    reject(
      WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
      'execution.workflow.bindings',
      `字面量绑定合计 ${literalBytes} 字节，超过 ${WORKFLOW_MAX_LITERAL_BYTES} 字节上限`,
      '把材料登记为项目产物后改用 asset 绑定'
    )
  }

  // 产物绑定走与普通任务同一套输入预检：归属项目、已验收、文本类、可读、数量与大小上限
  if (execution.inputArtifactIds.length > 0) {
    const preflight = preflightArtifactInputs(store, { projectId }, execution)
    for (const issue of preflight.issues) {
      reject(
        issue.code,
        'execution.workflow.bindings',
        issue.reason,
        issue.remediation ?? '仅引用当前项目中已验收的文本类产物，并遵守输入数量与大小上限'
      )
    }
    for (const [port, binding] of Object.entries(bindings)) {
      if (binding.from !== 'asset') continue
      const asset = store.getAsset(binding.artifactId)
      if (asset && asset.versionNo !== binding.version) {
        reject(
          WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
          `execution.workflow.bindings.${port}.version`,
          `产物「${binding.artifactId}」登记的版本是 ${asset.versionNo}，不是 ${binding.version}`,
          '按产物当前登记的版本号绑定；宿主不会改用其他版本'
        )
      }
    }
  }

  const requiredNames = new Set(kit.acceptance.required)
  for (const [name, output] of Object.entries(summary.outputs)) {
    const declared = execution.expectedOutputs.find((item) => item.key === name)
    const path = 'execution.expectedOutputs'
    if (requiredNames.has(name) && !declared) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_OUTPUT_MISMATCH,
        path,
        `Kit「${ref}」要求必需输出「${name}」，任务没有声明它`,
        `声明必需输出 ${name}，种类为 ${outputKindFor(output.schema)}`
      )
      continue
    }
    if (!declared) continue
    if (requiredNames.has(name) && !declared.required) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_OUTPUT_MISMATCH,
        path,
        `Kit「${ref}」要求必需输出「${name}」，任务把它声明成了可选`,
        `把输出 ${name} 声明为必需`
      )
      continue
    }
    if (declared.required && !requiredNames.has(name)) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_OUTPUT_MISMATCH,
        path,
        `「${name}」不是 Kit「${ref}」保证的必需输出，任务不能把它声明为必需`,
        '去掉这项输出，或把它声明为可选'
      )
      continue
    }
    const expected = outputKindFor(output.schema)
    if (declared.kind !== expected) {
      reject(
        WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_OUTPUT_MISMATCH,
        path,
        `输出「${name}」是 Kit 的 ${output.schema} 端口，任务声明的种类是 ${declared.kind}，应为 ${expected}`,
        `把输出 ${name} 的种类改为 ${expected}`
      )
    }
  }
  for (const output of execution.expectedOutputs) {
    if (summary.outputs[output.key] !== undefined) continue
    reject(
      WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_OUTPUT_MISMATCH,
      'execution.expectedOutputs',
      `输出「${output.key}」不是 Kit「${ref}」的输出`,
      '只声明 Kit 的 outputs 里列出的输出'
    )
  }
  if (issues.length > 0) return { issues, trial: null }

  const compiled = compileAvailable(kit)
  const inputs = resolveInputs(store, projectId, execution)
  if (inputs.problem) {
    reject(
      WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
      'execution.workflow.bindings',
      inputs.problem,
      '仅引用当前项目中已验收且未改变的文本类产物'
    )
    return { issues, trial: null }
  }
  const itemId = workflowTaskItemId(kit, bindings)
  const trial = planRun({ plan: compiled, items: [{ itemId, input: inputs.values }] })
  return {
    issues,
    trial: {
      kitId,
      version,
      contentHash: trial.sections.template,
      planHash: trial.planHash,
      maxExpansion: trial.maxExpansion,
      items: [{
        itemId,
        inputs: Object.keys(kit.inputs).map((port) => ({
          port,
          from: bindings[port]?.from === 'asset' ? ('asset' as const) : ('literal' as const)
        }))
      }],
      requiredCapabilities: trial.requiredCapabilities,
      meteredOps: trial.meteredOps,
      humanDocks: trial.humanDocks,
      unknowns: trial.unknowns,
      outputChecks: kit.acceptance.required.flatMap((name) => {
        const checks = summary.outputs[name]?.checks ?? []
        return checks.length > 0 ? [{ output: name, checks }] : []
      }),
      execution: workflowExecutionReadiness(store, compiled)
    }
  }
}

/** 可用的 Kit 一定能编译；编译失败说明目录与校验的结论不一致，按错误抛出而不是带病试算。 */
function compileAvailable(kit: WorkflowKit): CompiledPlan {
  const compiled = compileKit(kit)
  if (!compiled.ok) {
    throw new Error(
      `Kit「${kit.id}@${kit.version}」在目录里标记为可用却无法编译：${compiled.issues.map((issue) => issue.message).join('；')}`
    )
  }
  return compiled.plan
}

interface ResolvedInputs {
  readonly values: Record<string, unknown>
  /** 读取失败时的原因；成功为 null。 */
  readonly problem: string | null
}

/**
 * 把绑定解析成试算输入：字面量原样取值，产物按与普通任务相同的读取规则取出正文
 * （核对文件哈希、解码与文本格式）。总量沿用输入上限。
 */
function resolveInputs(store: WorkflowPlanCheckInput['store'], projectId: string, execution: TaskExecution): ResolvedInputs {
  const workflow = execution.workflow
  if (!workflow) return { values: {}, problem: '缺少 workflow 字段' }
  const values: Record<string, unknown> = {}
  let assetBytes = 0
  if (execution.inputArtifactIds.length > 0) {
    try {
      // 与普通任务同一条读取路径，只需要项目与上游两个字段
      const loaded = loadArtifactInputs(store, { projectId, parentTaskId: null }, execution)
      const contentById = new Map(loaded.artifacts.map((artifact) => [artifact.id, artifact]))
      for (const [port, binding] of Object.entries(workflow.bindings)) {
        if (binding.from !== 'asset') continue
        const artifact = contentById.get(binding.artifactId)
        if (!artifact) return { values: {}, problem: `输入产物 ${binding.artifactId} 没有读出正文` }
        values[port] = artifact.content
        assetBytes += artifact.byteLength
      }
    } catch (error) {
      return {
        values: {},
        problem: error instanceof Error ? error.message : String(error)
      }
    }
  }
  let literalBytes = 0
  for (const [port, binding] of Object.entries(workflow.bindings)) {
    if (binding.from !== 'literal') continue
    values[port] = binding.value
    if (typeof binding.value === 'string') literalBytes += encoder.encode(binding.value).length
  }
  if (literalBytes + assetBytes > MAX_INPUT_BYTES) {
    return {
      values: {},
      problem: `输入合计 ${literalBytes + assetBytes} 字节，超过 ${MAX_INPUT_BYTES} 字节上限`
    }
  }
  return { values, problem: null }
}

/** 输入身份：产物用产物 ID 与版本，字面量用内容摘要。重试得到同一个条目；输入换了就是另一个条目。 */
export function workflowInputIdentity(binding: WorkflowBinding): string {
  if (binding.from === 'asset') return `asset:${binding.artifactId}@${binding.version}`
  if (binding.from === 'task') return `task:${binding.taskKey}.${binding.outputKey}`
  return `literal:${digestOf(binding.value)}`
}

/** 05 把一项任务的全部绑定映射成一个 RunItemSpec；条目标识只由 Kit 与输入身份决定，不含时间或序号。 */
export function workflowTaskItemId(
  kit: Pick<WorkflowKit, 'id' | 'version'>,
  bindings: Readonly<Record<string, WorkflowBinding>>
): string {
  const identities = Object.entries(bindings)
    .map(([port, binding]) => [port, workflowInputIdentity(binding)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  return `item-${digestOf({ kit: `${kit.id}@${kit.version}`, inputs: identities }).slice(0, 24)}`
}

/** 一次启动的完整试算：Kit 原文、编译结果、冻结清单与试算结果（05D D2 的启动路径据此登记运行）。 */
export interface WorkflowRunPlan {
  readonly kit: WorkflowKit
  readonly plan: CompiledPlan
  readonly items: readonly RunItemSpec[]
  readonly trial: TrialPlan
}

/**
 * 按执行契约建出可直接登记的试算：与 checkWorkflowPlanItem 走同一条目录核对、编译与输入读取；
 * 模型配置与预算这一轮都不带（null），目标文字进 planHash。调用前应先经 checkWorkflowPlanItem 确认没有问题，
 * 这里遇到不一致按错误抛出，不带病启动。
 */
export function buildWorkflowRunPlan(
  store: WorkflowPlanCheckInput['store'],
  projectId: string,
  execution: TaskExecution,
  goal: string,
  catalog?: KitCatalog
): WorkflowRunPlan {
  const workflow = execution.workflow
  if (!workflow || workflow.method.source !== 'kit') {
    throw new Error('只有固定版本的 Kit（source=kit）可以启动')
  }
  const lookup = (catalog ?? builtinKitCatalog()).lookup(workflow.method.kitId, workflow.method.version)
  if (lookup.status !== 'ok') throw new Error(lookup.reason)
  const kit = lookup.kit
  const plan = compileAvailable(kit)
  const inputs = resolveInputs(store, projectId, execution)
  if (inputs.problem) throw new Error(inputs.problem)
  const items: RunItemSpec[] = [{ itemId: workflowTaskItemId(kit, workflow.bindings), input: inputs.values }]
  return { kit, plan, items, trial: planRun({ plan, items, modelConfig: null, budget: null, goal }) }
}

/**
 * 现在能否启动。启动开关关闭时一律未就绪并说明怎么打开；打开后看两件事：agent 步骤要求的能力
 * 有没有本机验证记录能支撑、候选 Runtime 有没有有效的会话适配器验证。只读登记记录，不做握手；
 * 真正派发前端口还会再核对一次。
 */
export function workflowExecutionReadiness(
  store: WorkflowPlanCheckInput['store'],
  plan: CompiledPlan
): { readonly ready: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = []
  if (!workflowKitPolicy().starting) {
    reasons.push(`${WORKFLOW_START_DISABLED_MARK}（宿主开关 ${WORKFLOW_KIT_START_ENV}=1 才打开）`)
  }
  for (const step of plan.steps) {
    if (step.type !== 'agent') continue
    const unsupported = (step.requires ?? []).filter(
      (capability) => capability !== AGENT_SESSION_EXECUTION_CAPABILITY
    )
    if (unsupported.length > 0) {
      reasons.push(`步骤「${step.id}」要求能力 ${unsupported.join('、')}，没有任何本机验证记录能支撑`)
    }
    const candidates = runtimeCandidates(step.runtime)
    const verified = candidates.filter((runtimeId) =>
      nativeSessionRuntimeCapability(runtimeId, hostRuntimeAdapterCapabilityOptions(store, runtimeId))
        .supportsNativeSession
    )
    if (verified.length === 0) {
      reasons.push(
        `步骤「${step.id}」需要已验证能承接 Agent 委派的 Runtime（能力 ${AGENT_SESSION_EXECUTION_CAPABILITY}）；候选 ${candidates.join('、')} 都没有有效的会话适配器验证记录`
      )
    }
  }
  return { ready: reasons.length === 0, reasons }
}

export interface WorkflowKitListing {
  readonly id: string
  readonly version: string
  readonly description: string
  /** 输入名 → Schema */
  readonly inputs: Readonly<Record<string, SchemaRef>>
  /** 输出名 → Schema；星号标出验收必需的输出 */
  readonly outputs: readonly string[]
  readonly requiredOutputs: readonly string[]
  readonly capabilities: readonly string[]
  readonly approvalPoints: readonly string[]
  readonly available: boolean
  /** 不可用的原因；可用时省略 */
  readonly unavailableReason?: string
}

/**
 * 给规划提示用的目录摘要。宿主开关关闭时不列任何 Kit，只告知未启用：Manager 与 Coordinator
 * 都据此决定是否提出工作流任务。摘要只含 Kit 自身的描述，不含项目数据或凭据。
 */
export function workflowKitCatalogListing(catalog: KitCatalog = builtinKitCatalog()): {
  readonly enabled: boolean
  readonly kits: readonly WorkflowKitListing[]
} {
  if (!workflowKitPolicy().planning) return { enabled: false, kits: [] }
  return {
    enabled: true,
    kits: catalog.summaries.map((summary) => ({
      id: summary.id,
      version: summary.version,
      description: summary.description,
      inputs: summary.inputs,
      outputs: Object.entries(summary.outputs).map(
        ([name, output]) => `${name}${output.required ? '*' : ''}:${output.schema}`
      ),
      requiredOutputs: Object.entries(summary.outputs)
        .filter(([, output]) => output.required)
        .map(([name]) => name),
      capabilities: summary.capabilities,
      approvalPoints: summary.approvalPoints.map((point) => `${point.stepId}（${point.actions.join('/')}）`),
      available: summary.available,
      ...(summary.available ? {} : { unavailableReason: kitUnavailableReason(summary) ?? '' })
    }))
  }
}

/** 候选 Runtime：显式 runtime 只有一个；{ preferred, fallback } 按声明顺序；省略时按常驻会话驱动的登记顺序。 */
function runtimeCandidates(runtime: KitAgentRuntime | undefined): readonly string[] {
  if (runtime === undefined) return SESSION_DRIVER_RUNTIMES
  if (typeof runtime === 'string') return [runtime]
  return [...runtime.preferred, ...(runtime.fallback ?? [])]
}
