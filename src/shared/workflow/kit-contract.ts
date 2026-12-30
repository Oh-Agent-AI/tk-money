/**
 * Workflow Kit 最小定义与校验（TK-Money V1.5 · Workflow Kit V0.1 §3、§5.1）。
 *
 * Kit 是一份可试跑、可复用、可版本化的生产方法：标识与版本、输入契约、步骤、输出契约和验收条件。
 * 首版只用 TypeScript 类型加运行时校验器验证内部对象；JSON 形状、打包格式与公开 DSL 都没有冻结（§8），
 * 对外只承诺这里的类型与校验结果。步骤只有 agent、tool、workflow、review 四种，条件是白名单数据，不执行代码。
 * 约定与 execution-contract.ts 相同：只放类型、常量与纯函数，不依赖 node 内置模块，也不依赖 zod。
 * agent 步骤携带的 Runtime 委派信息只做形状与登记校验；真正的选择、备用切换与授权核对由宿主在
 * ADE 执行入口完成（V1.5-04 增补：agent 步骤是 Task 执行契约的精简版，字段与 TaskExecution 对应）。
 */
import { RUNTIME_PROVIDER_IDS } from '../runtime-descriptors'

// ==================== 基础引用 ====================

export type SchemaRef = string

/** 运行时绑定的产物引用。实际媒体和长正文不放进 Kit，只带项目、版本与摘要。 */
export interface ArtifactRef {
  readonly projectId: string
  readonly artifactId: string
  readonly version: number
  readonly schema: SchemaRef
  readonly sha256: string
}

/**
 * 已注册能力的描述。注册键是 id 与精确版本；宿主按它给节点发放本次输入与最小权限工具。
 * 实际副作用取执行器声明与宿主策略中更严格的一方。
 */
export interface ExecutorDescriptor {
  readonly id: string
  readonly version: string
  readonly inputs: Readonly<Record<string, SchemaRef>>
  readonly outputs: Readonly<Record<string, SchemaRef>>
  readonly effect: 'pure' | 'metered' | 'external'
  readonly capabilities: readonly string[]
  readonly replay: 'safe' | 'receipt_required' | 'manual'
}

// ==================== Kit 定义 ====================

export const KIT_STEP_TYPES = ['agent', 'tool', 'workflow', 'review'] as const
export type KitStepType = (typeof KIT_STEP_TYPES)[number]

/** 受控条件的全部算子。条件只是数据，由宿主按白名单求值，不执行代码。 */
export const KIT_CONDITION_OPS = ['eq', 'and', 'or', 'exists'] as const

/** 标量端口的类型名；eq 只比较标量。 */
const SCALAR_KIND: Readonly<Record<string, 'string' | 'number' | 'boolean'>> = {
  string: 'string',
  number: 'number',
  integer: 'number',
  positiveInteger: 'number',
  boolean: 'boolean'
}

/** 端口引用：`$input.<输入名>` 或 `<步骤 ID>.<输出端口>`。 */
export type PortRef = string

export type KitCondition =
  | { readonly eq: readonly [PortRef, string | number | boolean] }
  | { readonly and: readonly KitCondition[] }
  | { readonly or: readonly KitCondition[] }
  | { readonly exists: PortRef }

interface KitStepBase {
  readonly id: string
  readonly in: Readonly<Record<string, PortRef>>
  readonly out: Readonly<Record<string, SchemaRef>>
  readonly when?: KitCondition
}

export interface KitToolStep extends KitStepBase {
  readonly type: 'tool'
  /** 已注册能力，写作 `id@精确版本`。 */
  readonly use: string
}

/**
 * agent 步骤的执行方式：字符串表示指定唯一的 Runtime；对象表示优先与备用列表。
 * 只写 requires 而省略 runtime，表示由宿主按能力自动选择。具体选择与切换不在 Kit 层发生。
 */
export type KitAgentRuntime = string | { readonly preferred: readonly string[]; readonly fallback?: readonly string[] }

export interface KitAgentStep extends KitStepBase {
  readonly type: 'agent'
  readonly goal: string
  /** 必需能力；无法核实时显示缺口，不凭运行时名称放行。 */
  readonly requires: readonly string[]
  /** 指定或偏好执行本步骤的 Runtime；省略时按 requires 自动选择。 */
  readonly runtime?: KitAgentRuntime
  /** Independent reviewer, requiring the project compliance binding; no fallback. */
  readonly reviewerRole?: 'compliance'
  /** 对应 TaskExecution.skillIds。 */
  readonly skills?: readonly string[]
  /** 本步骤的费用上限，正数；单位由宿主决定，经 ADE 执行入口原样携带。 */
  readonly budget?: number
  /** 本步骤的超时上限，毫秒，正数。 */
  readonly timeoutMs?: number
  /** 验收条件列表，对应 OutputSpec.acceptanceCriteria。 */
  readonly acceptance?: readonly string[]
}

export interface KitWorkflowStep extends KitStepBase {
  readonly type: 'workflow'
  /** 子 Kit，写作 `kitId@精确版本`；禁止递归引用。 */
  readonly use: string
}

export interface KitReviewStep extends KitStepBase {
  readonly type: 'review'
  /** 待审产物；人工决定绑定它的候选版本与修订号。 */
  readonly candidate: PortRef
  readonly actions: readonly string[]
}

export type KitStep = KitToolStep | KitAgentStep | KitWorkflowStep | KitReviewStep

export interface WorkflowKit {
  readonly id: string
  readonly version: string
  readonly description?: string
  readonly inputs: Readonly<Record<string, SchemaRef>>
  readonly steps: readonly KitStep[]
  readonly outputs: Readonly<Record<string, PortRef>>
  readonly acceptance: {
    readonly required: readonly string[]
    readonly mustPass: readonly PortRef[]
  }
}

// ==================== 执行器引用 ====================

/** `id@version` 的拆分；写法不合规时返回 null，调用方必须阻断，不能猜一个版本。 */
export function parseExecutorRef(ref: string): { id: string; version: string } | null {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9._+-]*)$/.exec(ref.trim())
  return match ? { id: match[1], version: match[2] } : null
}

export function executorKey(id: string, version: string): string {
  return `${id}@${version}`
}

// ==================== 校验 ====================

export type KitIssueCode =
  | 'UNKNOWN_FIELD'
  | 'INVALID_FIELD'
  | 'DUPLICATE_STEP_ID'
  | 'UNKNOWN_PORT'
  | 'SCHEMA_MISMATCH'
  | 'UNSUPPORTED_CONDITION'
  | 'DEPENDENCY_CYCLE'
  | 'VERSION_MISSING'
  | 'VERSION_UNKNOWN'
  | 'EXECUTOR_CONFLICT'
  | 'UNKNOWN_KIT'
  | 'RECURSIVE_WORKFLOW'
  | 'RUNTIME_UNKNOWN'

/** 定位到步骤与字段的诊断；路径写法与 ContractIssue 相同，例如 steps.2.in.graph。 */
export interface KitIssue {
  readonly path: string
  readonly code: KitIssueCode
  readonly message: string
}

export interface KitValidationOptions {
  /** 按 `id@version` 返回执行器描述：null 表示未写版本或该版本未注册，'conflict' 表示同键冲突已被隔离。 */
  readonly resolveExecutor?: (ref: string) => ExecutorDescriptor | null | 'conflict'
  /** 按 `kitId@version` 返回子 Kit，用于检查递归引用；不提供时只检查自引用。 */
  readonly resolveKit?: (ref: string) => WorkflowKit | null
}

export class KitValidationError extends Error {
  constructor(readonly issues: readonly KitIssue[]) {
    super(issues.map((issue) => `${issue.path || 'kit'}：${issue.message}`).join('\n'))
    this.name = 'KitValidationError'
  }
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTextRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(isText)
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText)
}

function isScalar(value: unknown): value is string | number | boolean {
  const kind = typeof value
  return kind === 'string' || kind === 'number' || kind === 'boolean'
}

function joinPath(base: string, key: string | number): string {
  return base === '' ? String(key) : `${base}.${key}`
}

function ownField(record: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function scalarKind(schema: SchemaRef): 'string' | 'number' | 'boolean' | undefined {
  return Object.prototype.hasOwnProperty.call(SCALAR_KIND, schema) ? SCALAR_KIND[schema] : undefined
}

/** 标量端口（字符串、数字、布尔）；执行结果的对应字段直接作为端口值。 */
export function isScalarSchema(schema: SchemaRef): boolean {
  return scalarKind(schema) !== undefined
}

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/
const KIT_KEYS = ['id', 'version', 'description', 'inputs', 'steps', 'outputs', 'acceptance']
const STEP_REQUIRED_KEYS = ['id', 'type', 'in', 'out']
const STEP_KEYS_BY_TYPE: Record<KitStepType, readonly string[]> = {
  tool: ['id', 'type', 'in', 'out', 'when', 'use'],
  agent: ['id', 'type', 'in', 'out', 'when', 'goal', 'requires', 'runtime', 'reviewerRole', 'skills', 'budget', 'timeoutMs', 'acceptance'],
  workflow: ['id', 'type', 'in', 'out', 'when', 'use'],
  review: ['id', 'type', 'in', 'out', 'when', 'candidate', 'actions']
}

function checkKeys(
  raw: UnknownRecord,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  issues: KitIssue[]
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push({ path: joinPath(path, key), code: 'UNKNOWN_FIELD', message: '未知的字段，Kit 定义里没有这一项' })
    }
  }
  for (const key of required) {
    if (raw[key] === undefined) {
      issues.push({ path: joinPath(path, key), code: 'INVALID_FIELD', message: '缺少必填字段' })
    }
  }
}

function checkConditionShape(raw: unknown, path: string, issues: KitIssue[]): void {
  if (!isRecord(raw)) {
    issues.push({ path, code: 'UNSUPPORTED_CONDITION', message: '条件必须是对象' })
    return
  }
  const [op, ...rest] = Object.keys(raw)
  if (rest.length > 0 || !KIT_CONDITION_OPS.includes(op as (typeof KIT_CONDITION_OPS)[number])) {
    issues.push({
      path,
      code: 'UNSUPPORTED_CONDITION',
      message: `条件只支持 ${KIT_CONDITION_OPS.join(' | ')}，并且只能有一个算子`
    })
    return
  }
  if (op === 'eq') {
    const args = raw.eq
    if (!Array.isArray(args) || args.length !== 2 || !isText(args[0]) || !isScalar(args[1])) {
      issues.push({ path, code: 'INVALID_FIELD', message: 'eq 的参数是 [端口引用, 比较值]' })
    }
  } else if (op === 'exists') {
    if (!isText(raw.exists)) issues.push({ path, code: 'INVALID_FIELD', message: 'exists 的参数是端口引用' })
  } else {
    const list = raw[op]
    if (!Array.isArray(list) || list.length === 0) {
      issues.push({ path, code: 'INVALID_FIELD', message: `${op} 的参数是非空条件列表` })
      return
    }
    list.forEach((child, index) => checkConditionShape(child, joinPath(joinPath(path, op), index), issues))
  }
}

function isRegisteredRuntime(id: string): boolean {
  return (RUNTIME_PROVIDER_IDS as readonly string[]).includes(id)
}

/**
 * Runtime 选择的三种写法：单个已登记的 Runtime ID；或 { preferred, fallback } 列表。
 * 未登记的 ID 只报诊断，不会替换成其他 Runtime；选择与备用切换由宿主在执行入口完成。
 */
function checkRuntimeSelection(raw: unknown, path: string, issues: KitIssue[]): void {
  const unknownId = (id: string, fieldPath: string): void => {
    issues.push({
      path: fieldPath,
      code: 'RUNTIME_UNKNOWN',
      message: `Runtime「${id}」未登记，不会改用其他 Runtime`
    })
  }
  if (typeof raw === 'string') {
    if (!isRegisteredRuntime(raw)) unknownId(raw, path)
    return
  }
  if (!isRecord(raw)) {
    issues.push({ path, code: 'INVALID_FIELD', message: 'runtime 必须是 Runtime ID 或 { preferred, fallback } 对象' })
    return
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'preferred' && key !== 'fallback') {
      issues.push({ path: joinPath(path, key), code: 'UNKNOWN_FIELD', message: '未知的字段，runtime 对象只有 preferred 与 fallback' })
    }
  }
  const preferred = raw.preferred
  if (!isTextList(preferred) || preferred.length === 0) {
    issues.push({ path: `${path}.preferred`, code: 'INVALID_FIELD', message: 'preferred 必须是非空的 Runtime ID 列表' })
  } else {
    preferred.forEach((id, index) => {
      if (!isRegisteredRuntime(id)) unknownId(id, `${path}.preferred.${index}`)
    })
  }
  if (raw.fallback !== undefined) {
    const fallback = raw.fallback
    if (!isTextList(fallback) || fallback.length === 0) {
      issues.push({ path: `${path}.fallback`, code: 'INVALID_FIELD', message: 'fallback 必须是非空的 Runtime ID 列表' })
    } else {
      fallback.forEach((id, index) => {
        if (!isRegisteredRuntime(id)) unknownId(id, `${path}.fallback.${index}`)
      })
    }
  }
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function checkStepShape(raw: unknown, path: string, issues: KitIssue[]): void {
  if (!isRecord(raw)) {
    issues.push({ path, code: 'INVALID_FIELD', message: '步骤必须是对象' })
    return
  }
  const type = raw.type
  if (typeof type !== 'string' || !KIT_STEP_TYPES.includes(type as KitStepType)) {
    issues.push({ path: joinPath(path, 'type'), code: 'UNKNOWN_FIELD', message: `步骤类型必须是 ${KIT_STEP_TYPES.join(' | ')}` })
    return
  }
  checkKeys(raw, STEP_KEYS_BY_TYPE[type as KitStepType], STEP_REQUIRED_KEYS, path, issues)
  if (!isText(raw.id) || !ID_PATTERN.test(raw.id)) {
    issues.push({ path: joinPath(path, 'id'), code: 'INVALID_FIELD', message: '步骤 ID 以字母开头，只能包含字母、数字、_ 与 -' })
  }
  if (!isTextRecord(raw.in)) {
    issues.push({ path: joinPath(path, 'in'), code: 'INVALID_FIELD', message: 'in 必须是「端口名 → 引用」的对象' })
  }
  if (!isTextRecord(raw.out)) {
    issues.push({ path: joinPath(path, 'out'), code: 'INVALID_FIELD', message: 'out 必须是「端口名 → Schema」的对象' })
  }
  if (raw.when !== undefined) checkConditionShape(raw.when, joinPath(path, 'when'), issues)
  if ((type === 'tool' || type === 'workflow') && !isText(raw.use)) {
    issues.push({ path: joinPath(path, 'use'), code: 'INVALID_FIELD', message: 'use 必须是非空字符串' })
  }
  if (type === 'agent') {
    if (!isText(raw.goal)) issues.push({ path: joinPath(path, 'goal'), code: 'INVALID_FIELD', message: 'goal 必须是非空字符串' })
    if (!isTextList(raw.requires)) {
      issues.push({ path: joinPath(path, 'requires'), code: 'INVALID_FIELD', message: 'requires 必须是能力名列表' })
    }
    if (raw.runtime !== undefined) checkRuntimeSelection(raw.runtime, joinPath(path, 'runtime'), issues)
    if (raw.reviewerRole !== undefined && (raw.reviewerRole !== 'compliance' || raw.runtime !== undefined)) {
      issues.push({ path: joinPath(path, 'reviewerRole'), code: 'INVALID_FIELD', message: '独立审稿仅允许项目 compliance 绑定，禁止 runtime 覆盖/备用' })
    }
    if (raw.skills !== undefined && !isTextList(raw.skills)) {
      issues.push({ path: joinPath(path, 'skills'), code: 'INVALID_FIELD', message: 'skills 必须是 Skill ID 列表' })
    }
    if (raw.budget !== undefined && !isPositiveNumber(raw.budget)) {
      issues.push({ path: joinPath(path, 'budget'), code: 'INVALID_FIELD', message: 'budget 必须是正数' })
    }
    if (raw.timeoutMs !== undefined && !isPositiveNumber(raw.timeoutMs)) {
      issues.push({ path: joinPath(path, 'timeoutMs'), code: 'INVALID_FIELD', message: 'timeoutMs 必须是正数' })
    }
    if (raw.acceptance !== undefined && !isTextList(raw.acceptance)) {
      issues.push({ path: joinPath(path, 'acceptance'), code: 'INVALID_FIELD', message: 'acceptance 必须是验收条件文本列表' })
    }
  }
  if (type === 'review') {
    if (!isText(raw.candidate)) {
      issues.push({ path: joinPath(path, 'candidate'), code: 'INVALID_FIELD', message: 'candidate 必须是端口引用' })
    }
    if (!isTextList(raw.actions) || raw.actions.length === 0) {
      issues.push({ path: joinPath(path, 'actions'), code: 'INVALID_FIELD', message: 'actions 必须是非空的动作名列表' })
    }
  }
}

function checkKitShape(raw: unknown, issues: KitIssue[]): void {
  if (!isRecord(raw)) {
    issues.push({ path: '', code: 'INVALID_FIELD', message: 'Kit 必须是对象' })
    return
  }
  checkKeys(raw, KIT_KEYS, ['id', 'version', 'inputs', 'steps', 'outputs', 'acceptance'], '', issues)
  if (!isText(raw.id) || !ID_PATTERN.test(raw.id)) {
    issues.push({ path: 'id', code: 'INVALID_FIELD', message: 'Kit ID 以字母开头，只能包含字母、数字、_ 与 -' })
  }
  if (!isText(raw.version)) issues.push({ path: 'version', code: 'INVALID_FIELD', message: 'version 必须是非空字符串' })
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    issues.push({ path: 'description', code: 'INVALID_FIELD', message: 'description 必须是字符串' })
  }
  if (!isTextRecord(raw.inputs)) {
    issues.push({ path: 'inputs', code: 'INVALID_FIELD', message: 'inputs 必须是「输入名 → Schema」的对象' })
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    issues.push({ path: 'steps', code: 'INVALID_FIELD', message: 'steps 必须是非空列表' })
  } else {
    raw.steps.forEach((step, index) => checkStepShape(step, `steps.${index}`, issues))
  }
  if (!isTextRecord(raw.outputs)) {
    issues.push({ path: 'outputs', code: 'INVALID_FIELD', message: 'outputs 必须是「输出名 → 引用」的对象' })
  }
  if (isRecord(raw.acceptance)) {
    checkKeys(raw.acceptance, ['required', 'mustPass'], ['required', 'mustPass'], 'acceptance', issues)
    if (!isTextList(raw.acceptance.required)) {
      issues.push({ path: 'acceptance.required', code: 'INVALID_FIELD', message: 'required 必须是输出名列表' })
    }
    if (!isTextList(raw.acceptance.mustPass)) {
      issues.push({ path: 'acceptance.mustPass', code: 'INVALID_FIELD', message: 'mustPass 必须是端口引用列表' })
    }
  } else {
    issues.push({ path: 'acceptance', code: 'INVALID_FIELD', message: 'acceptance 必须包含 required 与 mustPass' })
  }
}

interface PortUse {
  readonly ref: PortRef
  readonly path: string
}

function refOwner(ref: PortRef): string {
  const dot = ref.indexOf('.')
  return dot === -1 ? ref : ref.slice(0, dot)
}

function resolveToolExecutor(
  step: KitToolStep,
  path: string,
  options: KitValidationOptions,
  issues: KitIssue[]
): ExecutorDescriptor | null {
  if (!parseExecutorRef(step.use)) {
    issues.push({ path: `${path}.use`, code: 'VERSION_MISSING', message: `「${step.use}」必须写明精确版本，例如 tool@1.0.0` })
    return null
  }
  if (!options.resolveExecutor) return null
  const found = options.resolveExecutor(step.use)
  if (found === 'conflict') {
    issues.push({
      path: `${path}.use`,
      code: 'EXECUTOR_CONFLICT',
      message: `执行器「${step.use}」存在同键冲突并已被隔离，不会任选其一`
    })
    return null
  }
  if (!found || executorKey(found.id, found.version) !== step.use) {
    issues.push({
      path: `${path}.use`,
      code: 'VERSION_UNKNOWN',
      message: `执行器「${step.use}」的该版本未注册，不会改用其他版本或执行器`
    })
    return null
  }
  return found
}

function resolveChildKit(
  step: KitWorkflowStep,
  kit: WorkflowKit,
  path: string,
  options: KitValidationOptions,
  issues: KitIssue[]
): WorkflowKit | null {
  const self = executorKey(kit.id, kit.version)
  if (!parseExecutorRef(step.use)) {
    issues.push({ path: `${path}.use`, code: 'VERSION_MISSING', message: `子 Kit「${step.use}」必须写明精确版本` })
    return null
  }
  if (step.use === self) {
    issues.push({ path: `${path}.use`, code: 'RECURSIVE_WORKFLOW', message: `子 Kit 引用了自身：${self}` })
    return null
  }
  if (!options.resolveKit) return null
  const resolve = options.resolveKit
  const child = resolve(step.use)
  if (!child) {
    issues.push({ path: `${path}.use`, code: 'UNKNOWN_KIT', message: `子 Kit「${step.use}」不存在或该版本未登记，不会改用其他版本` })
    return null
  }
  // 沿 workflow 步骤向下查：回到当前链路上的任一 Kit 即为递归引用
  const chain = [self, step.use]
  const seen = new Set(chain)
  const walk = (current: WorkflowKit): void => {
    for (const nested of current.steps) {
      if (nested.type !== 'workflow') continue
      if (chain.includes(nested.use)) {
        issues.push({
          path: `${path}.use`,
          code: 'RECURSIVE_WORKFLOW',
          message: `子 Kit 形成递归引用：${[...chain, nested.use].join(' → ')}`
        })
        continue
      }
      if (seen.has(nested.use) || !parseExecutorRef(nested.use)) continue
      seen.add(nested.use)
      const next = resolve(nested.use)
      if (!next) {
        issues.push({
          path: `${path}.use`,
          code: 'UNKNOWN_KIT',
          message: `子 Kit 链路上的「${nested.use}」不存在或该版本未登记`
        })
        continue
      }
      chain.push(nested.use)
      walk(next)
      chain.pop()
    }
  }
  walk(child)
  return child
}

function checkKitSemantics(kit: WorkflowKit, options: KitValidationOptions, issues: KitIssue[]): void {
  const declared = new Map<string, SchemaRef>()
  for (const [name, schema] of Object.entries(kit.inputs)) declared.set(`$input.${name}`, schema)
  const stepIndex = new Map<string, number>()
  kit.steps.forEach((step, index) => {
    if (stepIndex.has(step.id)) {
      issues.push({ path: `steps.${index}.id`, code: 'DUPLICATE_STEP_ID', message: `步骤 ID「${step.id}」重复` })
    } else {
      stepIndex.set(step.id, index)
    }
    for (const [port, schema] of Object.entries(step.out)) declared.set(`${step.id}.${port}`, schema)
  })

  const checkRef = (ref: PortRef, path: string): SchemaRef | undefined => {
    const schema = declared.get(ref)
    if (schema === undefined) {
      issues.push({ path, code: 'UNKNOWN_PORT', message: `引用「${ref}」没有对应的输入或上游输出端口` })
    }
    return schema
  }

  const checkCondition = (condition: KitCondition, path: string, uses: PortUse[]): void => {
    if ('eq' in condition) {
      const [ref, literal] = condition.eq
      uses.push({ ref, path: `${path}.eq.0` })
      const schema = checkRef(ref, `${path}.eq.0`)
      const kind = schema === undefined ? undefined : scalarKind(schema)
      if (schema !== undefined && kind === undefined) {
        issues.push({ path: `${path}.eq.0`, code: 'SCHEMA_MISMATCH', message: `「${ref}」不是标量端口，eq 只比较标量` })
      } else if (kind !== undefined && typeof literal !== kind) {
        issues.push({ path: `${path}.eq.1`, code: 'SCHEMA_MISMATCH', message: `「${ref}」是 ${schema}，比较值必须是 ${kind}` })
      }
      return
    }
    if ('exists' in condition) {
      uses.push({ ref: condition.exists, path: `${path}.exists` })
      checkRef(condition.exists, `${path}.exists`)
      return
    }
    if ('and' in condition) {
      condition.and.forEach((child, index) => checkCondition(child, `${path}.and.${index}`, uses))
    } else {
      condition.or.forEach((child, index) => checkCondition(child, `${path}.or.${index}`, uses))
    }
  }

  // 每个步骤读取的端口：既用于类型核对，也构成依赖边
  const usesByStep: PortUse[][] = kit.steps.map(() => [])
  kit.steps.forEach((step, index) => {
    const path = `steps.${index}`
    const uses = usesByStep[index]
    let inputContract: Readonly<Record<string, SchemaRef>> | null = null
    let contractName = ''
    if (step.type === 'tool') {
      const descriptor = resolveToolExecutor(step, path, options, issues)
      if (descriptor) {
        inputContract = descriptor.inputs
        contractName = executorKey(descriptor.id, descriptor.version)
        for (const [port, schema] of Object.entries(step.out)) {
          const produced = ownField(descriptor.outputs, port)
          if (produced !== undefined && produced !== schema) {
            issues.push({
              path: `${path}.out.${port}`,
              code: 'SCHEMA_MISMATCH',
              message: `「${contractName}」的输出端口「${port}」是 ${produced}，Kit 声明为 ${schema}`
            })
          }
        }
      }
    } else if (step.type === 'workflow') {
      const child = resolveChildKit(step, kit, path, options, issues)
      if (child) {
        inputContract = child.inputs
        contractName = step.use
      }
    }
    for (const [port, ref] of Object.entries(step.in)) {
      uses.push({ ref, path: `${path}.in.${port}` })
      const schema = checkRef(ref, `${path}.in.${port}`)
      if (schema === undefined || !inputContract) continue
      const expected = ownField(inputContract, port)
      if (expected === undefined) {
        issues.push({ path: `${path}.in.${port}`, code: 'UNKNOWN_PORT', message: `「${contractName}」没有名为「${port}」的输入端口` })
      } else if (expected !== schema) {
        issues.push({
          path: `${path}.in.${port}`,
          code: 'SCHEMA_MISMATCH',
          message: `输入端口「${port}」需要 ${expected}，引用「${ref}」是 ${schema}`
        })
      }
    }
    if (step.when) checkCondition(step.when, `${path}.when`, uses)
    if (step.type === 'review') {
      uses.push({ ref: step.candidate, path: `${path}.candidate` })
      checkRef(step.candidate, `${path}.candidate`)
    }
  })

  // 依赖环：引用指回仍在遍历路径上的步骤即成环；同一个环只报一次，定位到闭合依赖的那条引用。
  // 按步骤下标遍历，重名步骤不会互相覆盖。
  const idOf = (index: number): string => kit.steps[index].id
  const state = new Map<number, 'active' | 'done'>()
  const reported = new Set<number>()
  const stack: number[] = []
  const visit = (index: number): void => {
    state.set(index, 'active')
    stack.push(index)
    for (const { ref, path } of usesByStep[index]) {
      const owner = refOwner(ref)
      if (owner === '$input' || !stepIndex.has(owner)) continue
      const target = stepIndex.get(owner)
      if (target === undefined) continue
      if (state.get(target) === 'active') {
        if (reported.has(target)) continue
        reported.add(target)
        issues.push({
          path,
          code: 'DEPENDENCY_CYCLE',
          message: `步骤依赖成环：${[...stack.slice(stack.indexOf(target)), target].map(idOf).join(' → ')}`
        })
      } else if (!state.has(target)) {
        visit(target)
      }
    }
    stack.pop()
    state.set(index, 'done')
  }
  for (let index = 0; index < kit.steps.length; index++) {
    if (!state.has(index)) visit(index)
  }

  for (const [name, ref] of Object.entries(kit.outputs)) checkRef(ref, `outputs.${name}`)
  kit.acceptance.required.forEach((name, index) => {
    if (ownField(kit.outputs, name) === undefined) {
      issues.push({
        path: `acceptance.required.${index}`,
        code: 'UNKNOWN_FIELD',
        message: `验收要求的输出「${name}」没有在 outputs 中声明`
      })
    }
  })
  kit.acceptance.mustPass.forEach((ref, index) => {
    const schema = checkRef(ref, `acceptance.mustPass.${index}`)
    if (schema !== undefined && scalarKind(schema) !== 'boolean') {
      issues.push({ path: `acceptance.mustPass.${index}`, code: 'SCHEMA_MISMATCH', message: `「${ref}」不是布尔端口，不能作为必须通过的条件` })
    }
  })
}

/**
 * 校验一份 Kit 定义并一次返回全部诊断：先报结构与未知字段，再核对步骤 ID、端口类型、条件引用、
 * 依赖环、缺失版本与子图递归。每条诊断定位到步骤与字段；发现问题时不做任何替代。
 */
export function validateKit(raw: unknown, options: KitValidationOptions = {}): KitIssue[] {
  const issues: KitIssue[] = []
  checkKitShape(raw, issues)
  if (issues.length > 0) return issues
  checkKitSemantics(raw as unknown as WorkflowKit, options, issues)
  return issues
}

/** 严格解析：有任何诊断即拒绝，不会带着问题继续加载。 */
export function parseKit(raw: unknown, options: KitValidationOptions = {}): WorkflowKit {
  const issues = validateKit(raw, options)
  if (issues.length > 0) throw new KitValidationError(issues)
  return raw as unknown as WorkflowKit
}
