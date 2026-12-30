/**
 * 执行契约的唯一权威定义（TK-Money V1.3 · INT-12）。
 *
 * 执行方式、执行器 ID、Runtime、工作区预算、浏览器来源、输入与输出格式只在这里声明一次：
 * - 模型输出的 JSON Schema 由 contractJsonSchema 生成；
 * - Zod 校验由 utility/contract-zod.ts 按同一份形状生成；
 * - 宿主严格解析与规范化走 execution.ts 的 parseProposedExecution；
 * - 提示词里的形状说明由 contractShapeTypeText 生成。
 * 新增能力只改这里，契约一致性测试会发现没有跟着生成的入口。
 *
 * 约定（与 manager-contracts.ts 相同）：只放类型、常量与纯函数，不依赖 node 内置模块，也不依赖 zod。
 * 这里描述的是「模型提交的 execution 形状」；模型给的值要经过 parseProposedExecution 才成为宿主认可的
 * TaskExecution。历史任务行的兼容读取仍走 parseTaskExecution，两者不混用。
 */

// ==================== 取值集合 ====================
import type { ResolvedArtifactBinding } from './artifact-bindings'

export const EXECUTION_MODES = ['agent', 'builtin', 'human'] as const
export type ExecutionMode = (typeof EXECUTION_MODES)[number]

export const EXECUTOR_IDS = [
  'generic_agent',
  'video_research',
  'video_replication',
  'video_assembly',
  'govuk_source_capture',
  'video_compliance',
  'workflow_kit'
] as const
export type ExecutorId = (typeof EXECUTOR_IDS)[number]

/**
 * 工作流 Kit 执行器（05D D1）：只作 Task 的路由标志（mode=builtin + 受限 workflow 字段），
 * 不是图内可递归调用的工具，也不占角色的 Runtime 绑定。
 */
export const WORKFLOW_KIT_EXECUTOR_ID: Extract<ExecutorId, 'workflow_kit'> = 'workflow_kit'

export const OUTPUT_KINDS = [
  'document',
  'text',
  'image',
  'video',
  'structured_data',
  'content_package'
] as const
export type OutputKind = (typeof OUTPUT_KINDS)[number]

/** structured_data 的导出格式；其余输出种类没有格式选项。 */
export const OUTPUT_FORMATS = ['csv'] as const
export type OutputFormat = (typeof OUTPUT_FORMATS)[number]

/**
 * 成员交付实测契约版本（V1.5 管家自主运营 §5.3）：交付输出解析 / 契约变化时递增。
 * 交付实测记录带这个版本；与当前版本不一致的记录按过期处理，需要重新实测。
 */
export const MEMBER_DELIVERY_CONTRACT_VERSION = 2

export const RUNTIME_MODES = ['inference', 'workspace'] as const
export type RuntimeMode = (typeof RUNTIME_MODES)[number]

/**
 * 仅宿主可写入的 runtimeMode（不进入模型输出 Schema 与提示词，planner 不能选择）：
 * `native_session` = 把一次 Task Run 委派给现有 AgentSessionService 的原生根会话。
 * 能力护照只在宿主留下适配器验证记录后才把 `native_session` / tools.workspace 标为 verified（REL-06）；
 * 它对模型保持不可见，只由宿主写入（任务契约，或宿主的原生会话选择），
 * 并且只有显式注入 AgentSessionService 才会走通用执行器的这一分支。
 */
export type TaskRuntimeMode = RuntimeMode | 'native_session'

/**
 * 有常驻 Agent Session 驱动、可承接 runtimeMode=native_session 的 Runtime（SPEC V0.1 EQ-09 / §4.2）。
 * native_session 仍是 generic_agent 执行器的一个 runtimeMode；任务仍按 Task Run 粒度，原生子代理不进 Task 表。
 */
// CLEANUP-02: Runtime 列表由共享描述表派生，这里只转出保持既有 import 路径。
import { RUNTIME_PROVIDER_IDS } from './runtime-descriptors'
import type { RuntimeProviderId } from './runtime-descriptors'
export { NATIVE_SESSION_RUNTIME_IDS, RUNTIME_PROVIDER_IDS } from './runtime-descriptors'
export type { RuntimeProviderId } from './runtime-descriptors'

// ==================== 工作区预算 ====================

export const DEFAULT_MAX_TOOL_TURNS = 8
export const MIN_MAX_TOOL_TURNS = 1
export const MAX_MAX_TOOL_TURNS = 32
export const DEFAULT_MAX_ACTIONS_PER_TURN = 8
export const MAX_ACTIONS_PER_TURN = 32
export const DEFAULT_MAX_TOOL_ACTIONS = DEFAULT_MAX_TOOL_TURNS * DEFAULT_MAX_ACTIONS_PER_TURN
export const MAX_TOOL_ACTIONS = MAX_MAX_TOOL_TURNS * MAX_ACTIONS_PER_TURN

/** 本地视频拼接按播放顺序接受的输入数量上限。 */
export const MAX_VIDEO_ASSEMBLY_INPUTS = 8

/** 输出键会成为宿主文件名，长度上限与字符集在 execution.ts 的 outputKeyRejectionReason 校验。 */
export const OUTPUT_KEY_MAX_LENGTH = 64

// ==================== 契约类型 ====================

export interface OutputSpec {
  key: string
  kind: OutputKind
  format?: OutputFormat
  required: boolean
  acceptanceCriteria: string[]
}

export interface TaskExecution {
  mode: ExecutionMode
  executorId: ExecutorId | null
  /** 宿主写入的运行时绑定；模型不提供。 */
  runtimeBindingId: string | null
  /** Confirmed task-level Runtime constraint; execution resolves it ahead of member and role defaults. */
  runtimeId?: RuntimeProviderId
  runtimeMode?: TaskRuntimeMode
  /** Optional workspace tool budget, validated by the host contract. */
  maxToolTurns?: number
  maxActionsPerTurn?: number
  maxActionsPerRun?: number
  /** Workspace-only: allow bounded, optional text/table attachments beyond declared output keys. */
  allowOptionalAttachments?: boolean
  skillIds: string[]
  inputArtifactIds: string[]
  expectedOutputs: OutputSpec[]
  /**
   * Host-validated origins for the read-only anonymous browser research tools.
   * Only generic_agent + runtimeMode=workspace accepts this field (see classifyExecution).
   */
  browserResearch?: { allowedOrigins: string[]; allowInteractionTest?: boolean }
  /**
   * 已确认任务按端口解析后的上游产物绑定（D5 A2）。只由宿主在计划确认/补丁写入；
   * 模型提案的 execution 形状不包含该字段。
   */
  artifactBindings?: ResolvedArtifactBinding[]
  /**
   * 工作流 Kit 的方法与输入绑定（05D D1）。只与 executorId=workflow_kit + mode=builtin 同时出现；
   * 模型不得借它提交运行 ID、授权、回执、宿主摘要或审批结果。
   */
  workflow?: ProposedWorkflow
}

// ==================== 工作流方法 ====================

export const WORKFLOW_METHOD_SOURCES = ['kit', 'draft'] as const
export type WorkflowMethodSource = (typeof WORKFLOW_METHOD_SOURCES)[number]

export const WORKFLOW_BINDING_SOURCES = ['literal', 'asset', 'task'] as const
export type WorkflowBindingSource = (typeof WORKFLOW_BINDING_SOURCES)[number]

/** 产物版本号与草稿修订号按正整数声明；上限只是契约形状的边界，不是业务承诺。 */
export const MAX_WORKFLOW_REVISION = 1_000_000

/**
 * 方法引用：05 只启用固定版本的 Kit；草稿（draft）由 M1 开启。
 * Kit 版本必须是精确版本号（如 1.0.0），范围、通配与前缀都算浮动版本，宿主一律拒绝。
 */
export type WorkflowMethod =
  | { readonly source: 'kit'; readonly kitId: string; readonly version: string }
  | { readonly source: 'draft'; readonly draftId: string; readonly revision: number }

/**
 * 按 Kit 输入端口名索引的绑定。05 实现 literal 与 asset；task 绑定由 D5 增加。
 * 已有的 inputRefs 只用于展示与原协议兼容，不是可执行路径。
 */
export type WorkflowBinding =
  | { readonly from: 'literal'; readonly value: string | number | boolean }
  | { readonly from: 'asset'; readonly artifactId: string; readonly version: number }
  | { readonly from: 'task'; readonly taskKey: string; readonly outputKey: string }

export interface ProposedWorkflow {
  readonly method: WorkflowMethod
  readonly bindings: Readonly<Record<string, WorkflowBinding>>
  /** 选择这个方法的依据；用户明确指定 Kit 或普通任务时必须如实写明。 */
  readonly selectionReason: string
}

// ==================== 字段形状 ====================

/**
 * 一份可被机器读取的字段形状。JSON Schema、Zod、严格解析与提示词说明都从它生成，
 * 所以「模型能写什么」只有这一处定义。
 */
export interface ContractObjectShape {
  readonly fields: Readonly<Record<string, ContractField>>
  /** 模型可以省略的字段；省略时的取值由宿主按契约决定。 */
  readonly optional: readonly string[]
  /**
   * 由宿主补齐、不需要模型填写的字段：解析时容忍（模型写了也以宿主为准），
   * 但生成的输出 Schema 与提示词形状说明里不出现。
   */
  readonly hostFilled?: readonly string[]
}

export type ContractFieldShape =
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'string' }
  | { readonly kind: 'integer'; readonly min: number; readonly max: number }
  | { readonly kind: 'number'; readonly min: number }
  | { readonly kind: 'boolean' }
  /** 字符串、数字或布尔三选一；具体取哪种由宿主按语义核对（例如绑定字面量）。 */
  | { readonly kind: 'scalar' }
  | { readonly kind: 'string_array' }
  | { readonly kind: 'object'; readonly shape: ContractObjectShape }
  | { readonly kind: 'object_array'; readonly shape: ContractObjectShape }
  /** 任意键 → 固定形状的值（例如按输入端口名索引的绑定）；键名由宿主按语义核对。 */
  | { readonly kind: 'record'; readonly value: ContractField }

export type ContractField = ContractFieldShape & { readonly nullable?: true }

export const OUTPUT_SPEC_SHAPE: ContractObjectShape = {
  optional: ['format'],
  fields: {
    key: { kind: 'string' },
    kind: { kind: 'enum', values: OUTPUT_KINDS },
    format: { kind: 'enum', values: OUTPUT_FORMATS, nullable: true },
    required: { kind: 'boolean' },
    acceptanceCriteria: { kind: 'string_array' }
  }
}

export const BROWSER_RESEARCH_SHAPE: ContractObjectShape = {
  optional: ['allowInteractionTest'],
  fields: {
    allowedOrigins: { kind: 'string_array' },
    allowInteractionTest: { kind: 'boolean' }
  }
}

/**
 * 方法引用。source 决定哪几个字段有效：kit 用 kitId + version，draft 用 draftId + revision；
 * 另一支的字段出现即按字段路径拒绝（语义核对在 execution.ts）。
 */
export const WORKFLOW_METHOD_SHAPE: ContractObjectShape = {
  optional: ['kitId', 'version', 'draftId', 'revision'],
  fields: {
    source: { kind: 'enum', values: WORKFLOW_METHOD_SOURCES },
    kitId: { kind: 'string' },
    version: { kind: 'string' },
    draftId: { kind: 'string' },
    revision: { kind: 'integer', min: 1, max: MAX_WORKFLOW_REVISION }
  }
}

/** 一个输入端口的绑定。from 决定哪几个字段有效，其余字段必须省略。 */
export const WORKFLOW_BINDING_SHAPE: ContractObjectShape = {
  optional: ['value', 'artifactId', 'version', 'taskKey', 'outputKey'],
  fields: {
    from: { kind: 'enum', values: WORKFLOW_BINDING_SOURCES },
    value: { kind: 'scalar' },
    artifactId: { kind: 'string' },
    version: { kind: 'integer', min: 1, max: MAX_WORKFLOW_REVISION },
    taskKey: { kind: 'string' },
    outputKey: { kind: 'string' }
  }
}

export const WORKFLOW_SHAPE: ContractObjectShape = {
  optional: [],
  fields: {
    method: { kind: 'object', shape: WORKFLOW_METHOD_SHAPE },
    bindings: { kind: 'record', value: { kind: 'object', shape: WORKFLOW_BINDING_SHAPE } },
    selectionReason: { kind: 'string' }
  }
}

/**
 * 模型提交的 execution。必填项是 mode、executorId、inputArtifactIds、expectedOutputs；
 * 其余可省略，省略即「未指定」。runtimeBindingId 与 skillIds 由宿主按任务与绑定补齐。
 */
export const PROPOSED_EXECUTION_SHAPE: ContractObjectShape = {
  optional: [
    'runtimeBindingId',
    'runtimeId',
    'runtimeMode',
    'maxToolTurns',
    'maxActionsPerTurn',
    'maxActionsPerRun',
    'allowOptionalAttachments',
    'skillIds',
    'browserResearch',
    'workflow'
  ],
  hostFilled: ['runtimeBindingId', 'skillIds'],
  fields: {
    mode: { kind: 'enum', values: EXECUTION_MODES },
    executorId: { kind: 'enum', values: EXECUTOR_IDS, nullable: true },
    runtimeBindingId: { kind: 'string', nullable: true },
    runtimeId: { kind: 'enum', values: RUNTIME_PROVIDER_IDS, nullable: true },
    runtimeMode: { kind: 'enum', values: RUNTIME_MODES, nullable: true },
    maxToolTurns: { kind: 'integer', min: MIN_MAX_TOOL_TURNS, max: MAX_MAX_TOOL_TURNS },
    maxActionsPerTurn: { kind: 'integer', min: 1, max: MAX_ACTIONS_PER_TURN },
    maxActionsPerRun: { kind: 'integer', min: 1, max: MAX_TOOL_ACTIONS },
    allowOptionalAttachments: { kind: 'boolean' },
    skillIds: { kind: 'string_array', nullable: true },
    inputArtifactIds: { kind: 'string_array' },
    expectedOutputs: { kind: 'object_array', shape: OUTPUT_SPEC_SHAPE },
    browserResearch: { kind: 'object', shape: BROWSER_RESEARCH_SHAPE, nullable: true },
    workflow: { kind: 'object', shape: WORKFLOW_SHAPE }
  }
}

export function isContractFieldOptional(shape: ContractObjectShape, key: string): boolean {
  return shape.optional.includes(key)
}

export function isContractFieldHostFilled(shape: ContractObjectShape, key: string): boolean {
  return shape.hostFilled?.includes(key) === true
}

// ==================== JSON Schema ====================

export interface ContractJsonSchemaOptions {
  /** 整个对象是否接受 null。 */
  nullable?: boolean
}

/** 由字段形状生成模型输出用的 JSON Schema：不允许多余字段，可选字段不进 required。 */
export function contractJsonSchema(
  shape: ContractObjectShape,
  options: ContractJsonSchemaOptions = {}
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, field] of Object.entries(shape.fields)) {
    if (isContractFieldHostFilled(shape, key)) continue
    properties[key] = contractFieldJsonSchema(field)
    if (!isContractFieldOptional(shape, key)) required.push(key)
  }
  return {
    type: options.nullable === true ? ['object', 'null'] : 'object',
    additionalProperties: false,
    required,
    properties
  }
}

function contractFieldJsonSchema(field: ContractField): Record<string, unknown> {
  const nullable = field.nullable === true
  switch (field.kind) {
    case 'enum':
      return {
        type: nullable ? ['string', 'null'] : 'string',
        enum: nullable ? [...field.values, null] : [...field.values]
      }
    case 'string':
      return { type: nullable ? ['string', 'null'] : 'string' }
    case 'integer':
      return { type: nullable ? ['integer', 'null'] : 'integer', minimum: field.min, maximum: field.max }
    case 'number':
      return { type: nullable ? ['number', 'null'] : 'number', minimum: field.min }
    case 'boolean':
      return { type: nullable ? ['boolean', 'null'] : 'boolean' }
    case 'scalar':
      return { type: nullable ? ['string', 'number', 'boolean', 'null'] : ['string', 'number', 'boolean'] }
    case 'string_array':
      return { type: nullable ? ['array', 'null'] : 'array', items: { type: 'string' } }
    case 'object':
      return contractJsonSchema(field.shape, { nullable })
    case 'record':
      return {
        type: nullable ? ['object', 'null'] : 'object',
        additionalProperties: contractFieldJsonSchema(field.value)
      }
    case 'object_array':
      return {
        type: nullable ? ['array', 'null'] : 'array',
        items: contractJsonSchema(field.shape)
      }
  }
}

// ==================== 严格解析 ====================

export interface ContractIssue {
  /** 字段路径，例如 expectedOutputs.1.format；整个值出错时是被解析对象的路径。 */
  readonly path: string
  readonly reason: string
}

function joinContractPath(base: string, key: string | number): string {
  return base === '' ? String(key) : `${base}.${key}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function displayValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * 按形状严格解析一个对象：未知字段、缺字段、类型与取值范围都按字段路径报错。
 * 一次返回全部问题，调用方决定取第一条还是全部回喂给模型修复。
 */
export function parseContractObject(
  raw: unknown,
  shape: ContractObjectShape,
  basePath = ''
): ContractIssue[] {
  if (!isPlainObject(raw)) {
    return [{ path: basePath, reason: '必须是对象' }]
  }
  const issues: ContractIssue[] = []
  for (const key of Object.keys(raw)) {
    if (!(key in shape.fields)) {
      issues.push({ path: joinContractPath(basePath, key), reason: '未知的字段，契约里没有这一项' })
    }
  }
  for (const [key, field] of Object.entries(shape.fields)) {
    if (raw[key] === undefined) {
      if (!isContractFieldOptional(shape, key)) {
        issues.push({ path: joinContractPath(basePath, key), reason: '缺少必填字段' })
      }
      continue
    }
    issues.push(...parseContractField(raw[key], field, joinContractPath(basePath, key)))
  }
  return issues
}

function parseContractField(value: unknown, field: ContractField, path: string): ContractIssue[] {
  if (value === null) {
    return field.nullable === true ? [] : [{ path, reason: '不能为 null' }]
  }
  switch (field.kind) {
    case 'enum':
      return typeof value === 'string' && field.values.includes(value)
        ? []
        : [{
            path,
            reason: `取值必须是 ${field.values.join(' | ')}${field.nullable === true ? ' 或 null' : ''}，收到「${displayValue(value)}」`
          }]
    case 'string':
      return typeof value === 'string' ? [] : [{ path, reason: '必须是字符串' }]
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= field.min && value <= field.max
        ? []
        : [{ path, reason: `必须是 ${field.min}..${field.max} 的整数` }]
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= field.min
        ? []
        : [{ path, reason: `必须是不小于 ${field.min} 的数字` }]
    case 'boolean':
      return typeof value === 'boolean' ? [] : [{ path, reason: '必须是布尔值' }]
    case 'scalar':
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? []
        : [{ path, reason: '必须是字符串、数字或布尔值' }]
    case 'string_array':
      return Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? []
        : [{ path, reason: '必须是字符串列表' }]
    case 'object':
      return parseContractObject(value, field.shape, path)
    case 'record': {
      if (!isPlainObject(value)) return [{ path, reason: '必须是对象' }]
      return Object.entries(value).flatMap(([key, item]) =>
        parseContractField(item, field.value, joinContractPath(path, key))
      )
    }
    case 'object_array': {
      if (!Array.isArray(value)) return [{ path, reason: '必须是列表' }]
      return value.flatMap((item, index) => parseContractObject(item, field.shape, joinContractPath(path, index)))
    }
  }
}

// ==================== 提示词说明 ====================

/**
 * 形状的类型表达式，直接放进提示词。与生成的 Schema 同源，
 * 模型看到的字段、可选性和取值不会与宿主校验的不一致。
 */
export function contractShapeTypeText(shape: ContractObjectShape): string {
  const parts: string[] = []
  for (const [key, field] of Object.entries(shape.fields)) {
    if (isContractFieldHostFilled(shape, key)) continue
    parts.push(`${key}${isContractFieldOptional(shape, key) ? '?' : ''}: ${contractFieldTypeText(field)}`)
  }
  return `{ ${parts.join(', ')} }`
}

function contractFieldTypeText(field: ContractField): string {
  let text: string
  switch (field.kind) {
    case 'enum':
      text = field.values.map((value) => JSON.stringify(value)).join(' | ')
      break
    case 'string':
      text = 'string'
      break
    case 'integer':
      text = `integer(${field.min}..${field.max})`
      break
    case 'number':
      text = `number(>= ${field.min})`
      break
    case 'boolean':
      text = 'boolean'
      break
    case 'scalar':
      text = 'string | number | boolean'
      break
    case 'string_array':
      text = 'string[]'
      break
    case 'object':
      text = contractShapeTypeText(field.shape)
      break
    case 'record':
      text = `Record<string, ${contractFieldTypeText(field.value)}>`
      break
    case 'object_array':
      text = `${contractShapeTypeText(field.shape)}[]`
      break
  }
  return field.nullable === true ? `${text} | null` : text
}

/** 模型必须填写的字段名，按形状里的声明顺序。 */
export function contractRequiredFields(shape: ContractObjectShape): string[] {
  return Object.keys(shape.fields).filter(
    (key) => !isContractFieldOptional(shape, key) && !isContractFieldHostFilled(shape, key)
  )
}
