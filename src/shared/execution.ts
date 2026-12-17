import type {
  AgentRole,
  Asset,
  PlanPreviewItem,
  RuntimeProviderId,
  Task,
  TaskType
} from './contracts'
import {
  DEFAULT_MAX_ACTIONS_PER_TURN,
  DEFAULT_MAX_TOOL_ACTIONS,
  DEFAULT_MAX_TOOL_TURNS,
  EXECUTOR_IDS,
  MAX_ACTIONS_PER_TURN,
  MAX_MAX_TOOL_TURNS,
  MAX_TOOL_ACTIONS,
  MAX_VIDEO_ASSEMBLY_INPUTS,
  MIN_MAX_TOOL_TURNS,
  OUTPUT_KEY_MAX_LENGTH,
  OUTPUT_KINDS,
  RUNTIME_PROVIDER_IDS,
  PROPOSED_EXECUTION_SHAPE,
  parseContractObject,
  type ContractIssue,
  type ExecutorId,
  type OutputKind,
  type OutputSpec,
  type TaskExecution
} from './execution-contract'
import { normalizeBrowserInteractionTestOrigins, normalizeResearchOrigins } from './browser-harness'
import {
  agentCapabilitySnapshotFromAdapterRecord,
  isAgentCapabilityVerified,
  type AgentCapabilityKey,
  type AgentCapabilitySnapshot
} from './agent-capabilities'
import { isSessionCapableRuntime } from './runtime-descriptors'
import {
  resolveRuntimeAdapterCapability,
  type RuntimeAdapterCapabilityOptions,
  type RuntimeAdapterCapabilityRecord,
  type RuntimeAdapterCapabilityStatus,
  type RuntimeAdapterEnvironment,
  type RuntimeAdapterRegistry
} from './runtime-adapter-capability'

export type {
  RuntimeAdapterCapabilityRecord,
  RuntimeAdapterCapabilityStatus,
  RuntimeAdapterEnvironment,
  RuntimeAdapterRegistry
} from './runtime-adapter-capability'

// 取值与上限只在 execution-contract.ts 声明一次；这里转出给既有调用方。
export {
  DEFAULT_MAX_ACTIONS_PER_TURN,
  DEFAULT_MAX_TOOL_ACTIONS,
  DEFAULT_MAX_TOOL_TURNS,
  MAX_ACTIONS_PER_TURN,
  MAX_MAX_TOOL_TURNS,
  MAX_TOOL_ACTIONS,
  MAX_VIDEO_ASSEMBLY_INPUTS,
  MIN_MAX_TOOL_TURNS,
  OUTPUT_KEY_MAX_LENGTH
}

/** 已登记执行器 ID，顺序即 plannerExecutionCapabilities 的展示顺序。 */
export { EXECUTOR_IDS }

const EXECUTOR_ID_SET: ReadonlySet<string> = new Set(EXECUTOR_IDS)
const RUNTIME_ID_SET: ReadonlySet<string> = new Set(RUNTIME_PROVIDER_IDS)
const OUTPUT_KIND_SET: ReadonlySet<string> = new Set(OUTPUT_KINDS)

export const VIDEO_ASSEMBLY_INPUT_KINDS: ReadonlySet<Asset['kind']> = new Set(['raw_footage', 'generated_video'])

export type GenericOutputKind = Extract<OutputKind, 'document' | 'text' | 'content_package' | 'structured_data' | 'image'>

const GENERIC_OUTPUT_KINDS: ReadonlySet<OutputKind> = new Set(['document', 'text', 'content_package', 'structured_data', 'image'])

export function isGenericOutputKind(kind: OutputKind): kind is GenericOutputKind {
  return GENERIC_OUTPUT_KINDS.has(kind)
}

export const OUTPUT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const RESERVED_OUTPUT_KEYS = new Set(['schema', 'output', 'stage', '.host'])
const WINDOWS_RESERVED_OUTPUT_KEYS = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/

/** Optional workspace attachments are text-like only; binaries/executables are never admitted. */
export const OPTIONAL_ATTACHMENT_KINDS = ['text', 'document', 'structured_data'] as const
export type OptionalAttachmentKind = (typeof OPTIONAL_ATTACHMENT_KINDS)[number]
export const MAX_OPTIONAL_ATTACHMENT_FILES = 3
export const MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES = 256 * 1024

/**
 * Output keys become host file names. They must not collide with the host's
 * metadata directory, protocol turn names, or Windows device names.
 */
export function outputKeyRejectionReason(key: string): string | null {
  if (!OUTPUT_KEY_PATTERN.test(key)) {
    return `输出键「${key}」不合法：只允许 1-${OUTPUT_KEY_MAX_LENGTH} 个 ASCII 字母、数字、下划线或短横线，禁止路径分隔符`
  }
  const lower = key.toLowerCase()
  if (RESERVED_OUTPUT_KEYS.has(lower) || lower.startsWith('turn-')) {
    return `输出键「${key}」是宿主保留名（schema/output/stage/turn-*/.host）`
  }
  if (WINDOWS_RESERVED_OUTPUT_KEYS.test(key.toUpperCase())) {
    return `输出键「${key}」是 Windows 保留设备名`
  }
  return null
}

/**
 * Local contract extension until contracts.ts owns these fields. Stored
 * execution JSON already keeps them; runtime reads them through
 * readExecutionLimits so existing rows use the defaults.
 */
export interface WorkspaceExecutionLimits {
  maxToolTurns?: number
  maxActionsPerTurn?: number
  maxActionsPerRun?: number
}
export type ExecutionWithWorkspaceLimits = TaskExecution & WorkspaceExecutionLimits

export interface EffectiveExecutionLimits {
  maxToolTurns: number
  maxActionsPerTurn: number
  maxActionsPerRun: number
}

export function executionLimitContractError(execution: WorkspaceExecutionLimits): string | null {
  const check = (name: string, value: number | undefined, min: number, max: number): string | null => {
    if (value === undefined) return null
    if (!Number.isInteger(value) || value < min || value > max) {
      return `执行契约的 ${name} 必须是 ${min}..${max} 的整数`
    }
    return null
  }
  const turns = check('maxToolTurns', execution.maxToolTurns, MIN_MAX_TOOL_TURNS, MAX_MAX_TOOL_TURNS)
  if (turns) return turns
  const perTurn = check('maxActionsPerTurn', execution.maxActionsPerTurn, 1, MAX_ACTIONS_PER_TURN)
  if (perTurn) return perTurn
  const perRun = check('maxActionsPerRun', execution.maxActionsPerRun, 1, MAX_TOOL_ACTIONS)
  if (perRun) return perRun
  const turnsValue = execution.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS
  const perTurnValue = execution.maxActionsPerTurn ?? DEFAULT_MAX_ACTIONS_PER_TURN
  const perRunValue = execution.maxActionsPerRun ?? turnsValue * perTurnValue
  if (perRunValue > turnsValue * perTurnValue) {
    return '执行契约的 maxActionsPerRun 不能超过 maxToolTurns × maxActionsPerTurn'
  }
  return null
}

export function readExecutionLimits(execution: TaskExecution): EffectiveExecutionLimits {
  return effectiveExecutionLimits(execution as WorkspaceExecutionLimits)
}

function effectiveExecutionLimits(limits: WorkspaceExecutionLimits): EffectiveExecutionLimits {
  const maxToolTurns = limits.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS
  const maxActionsPerTurn = limits.maxActionsPerTurn ?? DEFAULT_MAX_ACTIONS_PER_TURN
  const maxActionsPerRun = limits.maxActionsPerRun ?? maxToolTurns * maxActionsPerTurn
  return { maxToolTurns, maxActionsPerTurn, maxActionsPerRun }
}

/**
 * Generic agent contracts are checked before any model call. Unsupported or
 * optional-only declarations are rejected, never silently rewritten to a
 * required document.
 */
export function genericExecutionContractError(execution: WorkspaceExecutionLimits & {
  expectedOutputs: OutputSpec[]
  inputArtifactIds?: readonly string[]
  runtimeMode?: TaskExecution['runtimeMode']
  allowOptionalAttachments?: boolean
}): string | null {
  const limitError = executionLimitContractError(execution)
  if (limitError) return limitError
  if (execution.allowOptionalAttachments === true && execution.runtimeMode !== 'workspace') {
    return '可选附件仅支持受控工作区模式（runtimeMode=workspace）；不能在纯推理模式登记附件'
  }
  if (execution.expectedOutputs.length === 0) {
    return '通用执行器契约必须至少声明一项输出；不能把零输出静默改写为必需 document'
  }
  if (!execution.expectedOutputs.some(({ required }) => required)) {
    return '通用执行器契约至少需要一项 required 输出；不能把可选或非文本输出静默改写为必需 document'
  }
  const unsupported = execution.expectedOutputs.filter((output) => !isGenericOutputKind(output.kind) ||
    (output.kind === 'image' && (execution.runtimeMode !== 'workspace' || !execution.inputArtifactIds?.length)))
  if (unsupported.length > 0) {
    const kinds = unsupported.map((output) => `${output.key}:${output.kind}`).join('、')
    return `没有匹配的执行能力：通用执行器不支持声明输出 ${kinds}。只能交付文本、文档、结构化数据或纯文本内容包。图片需要受控工作区和声明的视频素材，不会改走视频复刻或带货。`
  }
  for (const output of execution.expectedOutputs) {
    const keyError = outputKeyRejectionReason(output.key)
    if (keyError) return keyError
  }
  if (new Set(execution.expectedOutputs.map(({ key }) => key.toLowerCase())).size !== execution.expectedOutputs.length) {
    return '通用执行器输出键重复（Windows 文件名大小写不敏感）'
  }
  const limits = effectiveExecutionLimits(execution)
  const requiredCount = execution.expectedOutputs.filter(({ required }) => required).length
  if (requiredCount > limits.maxActionsPerRun) {
    return `必需输出数量 ${requiredCount} 超过允许的动作预算 ${limits.maxActionsPerRun}`
  }
  return null
}

export type NativeToolIsolation = 'allowlist' | 'none' | 'unverified'

export interface WorkspaceRuntimeCapability {
  supportsWorkspace: boolean
  nativeToolIsolation: NativeToolIsolation
  /** Present when workspace capability is denied/narrowed (HC-16). */
  reason?: string
  status?: RuntimeAdapterCapabilityStatus
  /** The verified adapter record that admitted this Runtime, when available. */
  verification?: Pick<
    RuntimeAdapterCapabilityRecord,
    'adapterVersion' | 'os' | 'configDigest' | 'verifiedAt' | 'result'
  >
  /** Host-verified capability passport derived from the admitted HC-16 record. */
  capabilityPassport?: AgentCapabilitySnapshot
}

/**
 * Runtime capability declaration used by planning/confirmation. Access is
 * decided from the structured adapter verification registry (runtime, adapter
 * version, OS, config digest, capabilities, verification time and result)
 * instead of the Runtime name string. Missing/mismatched/conflicting records
 * fail closed with a reason. cli-runner still probes actual model-visible tool
 * definitions and monitors runtime tool events before/while executing.
 */
export function workspaceRuntimeCapability(
  runtimeId: RuntimeProviderId | string,
  options: RuntimeAdapterCapabilityOptions = {}
): WorkspaceRuntimeCapability {
  const resolution = resolveRuntimeAdapterCapability(runtimeId, options)
  // REL-03: 能力护照消费——受控工作区准入以宿主验证记录映射出的能力护照为准
  // （tools.workspace 必须为 verified），不再直接信旧布尔字段或驱动自报。
  const passport =
    resolution.verified && resolution.record
      ? agentCapabilitySnapshotFromAdapterRecord(resolution.record)
      : null
  const supportsWorkspace =
    resolution.supportsWorkspace && isAgentCapabilityVerified(passport, 'tools.workspace')
  const reason =
    !supportsWorkspace && !resolution.reason
      ? '能力护照未验证 tools.workspace，按未验证处理并拒绝受控工作区'
      : resolution.reason
  return {
    supportsWorkspace,
    nativeToolIsolation: resolution.nativeToolIsolation,
    status: resolution.status,
    ...(reason ? { reason } : {}),
    ...(resolution.record
      ? {
          verification: {
            adapterVersion: resolution.record.adapterVersion,
            os: resolution.record.os,
            configDigest: resolution.record.configDigest,
            verifiedAt: resolution.record.verifiedAt,
            result: resolution.record.result
          }
        }
      : {}),
    ...(passport ? { capabilityPassport: passport } : {})
  }
}

export function workspaceRuntimeGapReason(
  runtimeId: RuntimeProviderId | string,
  options: RuntimeAdapterCapabilityOptions = {}
): string | null {
  const capability = workspaceRuntimeCapability(runtimeId, options)
  if (!capability.supportsWorkspace || capability.nativeToolIsolation === 'unverified' ||
      capability.nativeToolIsolation !== 'allowlist') {
    return `当前 Runtime ${runtimeId} 没有接入受控工作区模式：${capability.reason ?? '隔离能力未验证'}。需使用已验证的 Runtime，或重新规划为推理模式。`
  }
  return null
}

export interface NativeSessionRuntimeCapability {
  supportsNativeSession: boolean
  structurallyCapable: boolean
  status?: RuntimeAdapterCapabilityStatus
  reason?: string
  verification?: Pick<
    RuntimeAdapterCapabilityRecord,
    'adapterVersion' | 'os' | 'configDigest' | 'verifiedAt' | 'result'
  >
  /** Host-verified capability passport derived from the admitted HC-16 record. */
  capabilityPassport?: AgentCapabilitySnapshot
}

/**
 * REL-06: native_session admission consumes the capability passport instead of
 * trusting membership in the Runtime id list. The Runtime must be structurally
 * session-capable (descriptor table) AND the host-owned verification record
 * matching the observed fingerprint must verify `native_session`.
 * Driver declarations, old `capabilities` booleans and the id list never admit.
 */
export function nativeSessionRuntimeCapability(
  runtimeId: RuntimeProviderId | string,
  options: RuntimeAdapterCapabilityOptions = {}
): NativeSessionRuntimeCapability {
  if (!isSessionCapableRuntime(runtimeId)) {
    return {
      supportsNativeSession: false,
      structurallyCapable: false,
      reason: `Runtime ${runtimeId} 不支持常驻 Agent Session（runtimeMode=native_session）；请绑定支持会话的 Runtime 或重新规划。`
    }
  }
  const resolution = resolveRuntimeAdapterCapability(runtimeId, options)
  const passport =
    resolution.verified && resolution.record
      ? agentCapabilitySnapshotFromAdapterRecord(resolution.record)
      : null
  const supportsNativeSession = resolution.verified && isAgentCapabilityVerified(passport, 'native_session')
  const reason = supportsNativeSession
    ? undefined
    : `Runtime ${runtimeId} 没有宿主已验证的 native_session 能力记录，按未验证处理并拒绝原生会话任务：${resolution.reason ?? '能力护照未验证 native_session'}`
  return {
    supportsNativeSession,
    structurallyCapable: true,
    status: resolution.status,
    ...(reason ? { reason } : {}),
    ...(resolution.record
      ? {
          verification: {
            adapterVersion: resolution.record.adapterVersion,
            os: resolution.record.os,
            configDigest: resolution.record.configDigest,
            verifiedAt: resolution.record.verifiedAt,
            result: resolution.record.result
          }
        }
      : {}),
    ...(passport ? { capabilityPassport: passport } : {})
  }
}

export function nativeSessionRuntimeGapReason(
  runtimeId: RuntimeProviderId | string,
  options: RuntimeAdapterCapabilityOptions = {}
): string | null {
  const capability = nativeSessionRuntimeCapability(runtimeId, options)
  return capability.supportsNativeSession
    ? null
    : (capability.reason ?? `Runtime ${runtimeId} 不支持常驻 Agent Session（runtimeMode=native_session）`)
}

/**
 * REL-06: capability keys a task actually needs, decided from its explicit
 * execution contract only. Unrelated capabilities (image, tree usage, cost,
 * descendants cancel, ...) are never required globally. The one-shot
 * inference / legacy paths keep their existing admission and are not newly
 * gated here.
 */
export function executionRequiredCapabilityKeys(
  execution: Pick<TaskExecution, 'mode' | 'executorId' | 'runtimeMode'> | null | undefined
): AgentCapabilityKey[] {
  if (!execution || execution.mode !== 'agent' || execution.executorId !== 'generic_agent') return []
  if (execution.runtimeMode === 'native_session') return ['native_session']
  if (execution.runtimeMode === 'workspace') return ['tools.workspace']
  return []
}

/** 对外发布由人工完成的渠道角色；发布任务与渠道角色任务只能走 human。 */
export const CHANNEL_ROLES: ReadonlySet<AgentRole> = new Set([
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu'
])

/**
 * @deprecated Role names are only a planning/display default hint and are never
 * consulted for workspace authorization. Access is derived from the task
 * contract in shared/workspace-task-authorization.ts (HC-06).
 */
export const WORKSPACE_WRITER_ROLES: readonly AgentRole[] = ['coordinator', 'research', 'creative']

export const MANUAL_STEP_MARK = '尚未接入自动执行器'

export type ExecutionDispatch =
  | { kind: 'legacy'; executorId: 'video_research' | 'video_replication' | 'video_compliance' }
  | { kind: 'legacy_unsupported' }
  | { kind: 'run'; executorId: ExecutorId; execution: TaskExecution }
  | { kind: 'human'; reason: string; execution: TaskExecution }
  | { kind: 'blocked'; reason: string; execution: TaskExecution | null }

export function humanExecution(skillIds: string[] = []): TaskExecution {
  return {
    mode: 'human',
    executorId: null,
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: []
  }
}

export function genericDocumentExecution(
  skillIds: string[] = [],
  acceptanceCriteria: string[] = []
): TaskExecution {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: [
      {
        key: 'delivery',
        kind: 'document',
        required: true,
        acceptanceCriteria:
          acceptanceCriteria.length > 0
            ? [...acceptanceCriteria]
            : ['正文非空，并与任务目标一致']
      }
    ]
  }
}

export function genericTextPackageExecution(
  skillIds: string[],
  acceptanceCriteria: string[]
): TaskExecution {
  const execution = genericDocumentExecution(skillIds, acceptanceCriteria)
  return {
    ...execution,
    expectedOutputs: execution.expectedOutputs.map((output) => ({ ...output, kind: 'content_package' }))
  }
}

export function videoExecution(
  executorId: 'video_research' | 'video_replication' | 'video_compliance',
  skillIds: string[] = []
): TaskExecution {
  const output: OutputSpec =
    executorId === 'video_replication'
      ? {
          key: 'video',
          kind: 'video',
          required: true,
          acceptanceCriteria: ['可播放的视频成片']
        }
      : executorId === 'video_research'
        ? {
            key: 'blueprint',
            kind: 'structured_data',
            required: true,
            acceptanceCriteria: ['有版本的分镜蓝图']
          }
        : {
            key: 'audit',
            kind: 'document',
            required: true,
            acceptanceCriteria: ['审核证据，发布仍由人批准']
          }
  return {
    mode: 'agent',
    executorId,
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: [output]
  }
}

export function executionForPlanItem(
  item: { agentRole: AgentRole; taskType: TaskType; skills?: string[] | null },
  ecommerce: boolean
): TaskExecution {
  const skills = item.skills ?? []
  if (item.taskType === 'publish' || CHANNEL_ROLES.has(item.agentRole)) {
    return humanExecution(skills)
  }
  if (!ecommerce) return genericDocumentExecution(skills)
  if (item.agentRole === 'research') return videoExecution('video_research', skills)
  if (item.agentRole === 'creative') return videoExecution('video_replication', skills)
  if (item.agentRole === 'compliance') return videoExecution('video_compliance', skills)
  return humanExecution(skills)
}

export function stampPreviewItem(item: PlanPreviewItem, ecommerce: boolean): PlanPreviewItem {
  const execution = item.execution ?? executionForPlanItem(item, ecommerce)
  const dispatch = classifyExecution({
    execution,
    executionContractError: null,
    agentRole: item.agentRole
  })
  return {
    ...item,
    execution,
    executorSupported: dispatch.kind === 'run' || dispatch.kind === 'legacy'
  }
}

export function stampPreviewItems(items: PlanPreviewItem[], ecommerce: boolean): PlanPreviewItem[] {
  return items.map((item) => stampPreviewItem(item, ecommerce))
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (!value.every((item) => typeof item === 'string')) return null
  return value
}

function parseOutput(value: unknown): OutputSpec | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.key !== 'string' || !raw.key.trim()) return null
  if (typeof raw.kind !== 'string' || !OUTPUT_KIND_SET.has(raw.kind)) return null
  const criteria = raw.acceptanceCriteria == null ? [] : asStringArray(raw.acceptanceCriteria)
  if (!criteria || (raw.format != null && (raw.format !== 'csv' || raw.kind !== 'structured_data'))) return null
  return {
    key: raw.key.trim(),
    kind: raw.kind as OutputKind,
    ...(raw.format === 'csv' ? { format: 'csv' } : {}),
    required: raw.required !== false,
    acceptanceCriteria: criteria
  }
}

export function parseTaskExecution(
  raw: unknown
): { execution: ExecutionWithWorkspaceLimits } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: '执行契约不是对象，不会按角色改走其他业务' }
  }
  const record = raw as Record<string, unknown>
  if (record.mode !== 'agent' && record.mode !== 'builtin' && record.mode !== 'human') {
    return { error: `未知执行方式「${String(record.mode)}」，不会按角色改走其他业务` }
  }
  let executorId: ExecutorId | null = null
  if (record.executorId != null && record.executorId !== '') {
    if (typeof record.executorId !== 'string' || !EXECUTOR_ID_SET.has(record.executorId)) {
      return {
        error: `没有匹配的执行能力：${String(record.executorId)}。不会改走视频复刻或带货。`
      }
    }
    executorId = record.executorId as ExecutorId
  }
  const skillIds = record.skillIds == null ? [] : asStringArray(record.skillIds)
  const inputArtifactIds =
    record.inputArtifactIds == null ? [] : asStringArray(record.inputArtifactIds)
  if (!skillIds || !inputArtifactIds) {
    return { error: '执行契约里的技能或输入产物不是字符串列表，不会按角色改走其他业务' }
  }
  const expectedOutputs: OutputSpec[] = []
  if (record.expectedOutputs != null) {
    if (!Array.isArray(record.expectedOutputs)) {
      return { error: '执行契约的预期输出不是列表，不会按角色改走其他业务' }
    }
    for (const item of record.expectedOutputs) {
      const output = parseOutput(item)
      if (!output) {
        return { error: '执行契约含有无法识别的输出种类，不会按角色改走其他业务' }
      }
      expectedOutputs.push(output)
    }
  }
  const runtimeBindingId =
    record.runtimeBindingId == null || record.runtimeBindingId === ''
      ? null
      : typeof record.runtimeBindingId === 'string'
        ? record.runtimeBindingId
        : null
  if (record.runtimeBindingId != null && record.runtimeBindingId !== '' && runtimeBindingId == null) {
    return { error: '执行契约的运行时绑定不是字符串，不会按角色改走其他业务' }
  }
  const runtimeId = record.runtimeId as RuntimeProviderId | undefined
  if (runtimeId !== undefined && !RUNTIME_ID_SET.has(runtimeId)) {
    return { error: '执行契约指定了未知的 Runtime' }
  }
  const runtimeMode = record.runtimeMode
  if (
    runtimeMode !== undefined &&
    runtimeMode !== 'inference' &&
    runtimeMode !== 'workspace' &&
    runtimeMode !== 'native_session'
  ) {
    return { error: '执行契约指定了未知的 Runtime 模式' }
  }
  const workspaceLimits: WorkspaceExecutionLimits = {}
  for (const field of ['maxToolTurns', 'maxActionsPerTurn', 'maxActionsPerRun'] as const) {
    const value = record[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return { error: `执行契约的 ${field} 必须是整数` }
    }
    workspaceLimits[field] = value
  }
  const limitError = executionLimitContractError(workspaceLimits)
  if (limitError) return { error: limitError }
  if (
    record.allowOptionalAttachments !== undefined && record.allowOptionalAttachments !== null &&
    typeof record.allowOptionalAttachments !== 'boolean'
  ) {
    return { error: '执行契约的 allowOptionalAttachments 必须是布尔值' }
  }
  let browserResearch: TaskExecution['browserResearch']
  if (record.browserResearch != null) {
    if (typeof record.browserResearch !== 'object' || Array.isArray(record.browserResearch)) {
      return { error: '执行契约的 browserResearch 必须是对象' }
    }
    const rawOrigins = (record.browserResearch as Record<string, unknown>).allowedOrigins
    if (!Array.isArray(rawOrigins) || rawOrigins.some((origin) => typeof origin !== 'string')) {
      return { error: '执行契约的 browserResearch.allowedOrigins 必须是字符串列表' }
    }
    const allowInteractionTest = (record.browserResearch as Record<string, unknown>).allowInteractionTest
    if (allowInteractionTest !== undefined && typeof allowInteractionTest !== 'boolean') {
      return { error: '执行契约的 browserResearch.allowInteractionTest 必须是布尔值' }
    }
    const normalized = allowInteractionTest === true
      ? normalizeBrowserInteractionTestOrigins(rawOrigins as string[])
      : normalizeResearchOrigins(rawOrigins as string[])
    if (normalized.rejected.length > 0) {
      const detail = normalized.rejected.map((item) => `${item.raw}（${item.reason}）`).join('；')
      return { error: `执行契约的浏览器研究来源不合法：${detail}` }
    }
    if (normalized.origins.length === 0) {
      return { error: allowInteractionTest === true
        ? '浏览器交互测试契约至少需要一项明确的本地/私网测试站点 origin'
        : '浏览器研究契约至少需要一项明确允许的公开来源 origin' }
    }
    browserResearch = {
      allowedOrigins: normalized.origins,
      ...(allowInteractionTest === true ? { allowInteractionTest: true } : {})
    }
  }
  return {
    execution: {
      mode: record.mode,
      executorId,
      runtimeBindingId,
      ...(runtimeId ? { runtimeId } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      skillIds,
      inputArtifactIds,
      expectedOutputs,
      ...(browserResearch ? { browserResearch } : {}),
      ...(record.allowOptionalAttachments === true ? { allowOptionalAttachments: true } : {}),
      ...workspaceLimits
    }
  }
}

export function readStoredExecution(raw: unknown): {
  execution: TaskExecution | null
  executionContractError: string | null
} {
  if (raw == null || String(raw).trim() === '') {
    return { execution: null, executionContractError: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    return {
      execution: null,
      executionContractError: '执行契约无法读取，不会按角色改走其他业务'
    }
  }
  const result = parseTaskExecution(parsed)
  if ('error' in result) {
    return { execution: null, executionContractError: result.error }
  }
  return { execution: result.execution, executionContractError: null }
}

// ==================== 模型提案的 execution（INT-12） ====================

export interface ProposedExecutionHost {
  /** 任务级技能；execution.skillIds 以它为准，模型在 execution 里写的会被替换。 */
  readonly skillIds: readonly string[]
}

export type ProposedExecutionParseResult =
  | { execution: TaskExecution; issues: [] }
  | { error: string; issues: readonly ContractIssue[] }

/** 把字段路径问题拼成一行可回喂给模型的说明；默认最多列 3 条，完整列表在 issues 里。 */
export function describeContractIssues(issues: readonly ContractIssue[], limit = 3): string {
  return issues
    .slice(0, limit)
    .map(({ path, reason }) => (path === '' ? reason : `${path}：${reason}`))
    .join('；')
}

function limitIssueField(message: string): string {
  for (const field of ['maxToolTurns', 'maxActionsPerTurn', 'maxActionsPerRun'] as const) {
    if (message.includes(field)) return field
  }
  return 'maxActionsPerRun'
}

/**
 * 模型提案里的 execution：先按权威形状严格解析（未知字段、缺字段、取值范围都按字段路径报错），
 * 再由宿主规范化——运行时绑定与技能以宿主为准，浏览器来源只保留合法的公开 origin。
 * 历史任务行的兼容读取走 parseTaskExecution；新提案一律用这里，否则字段级问题会被吞掉。
 */
export function parseProposedExecution(
  raw: unknown,
  host: ProposedExecutionHost
): ProposedExecutionParseResult {
  const issues = parseContractObject(raw, PROPOSED_EXECUTION_SHAPE)
  if (issues.length > 0) return { error: describeContractIssues(issues), issues }

  const record = raw as Record<string, unknown>
  const expectedOutputs = (record.expectedOutputs as Record<string, unknown>[]).map(
    (output): OutputSpec => ({
      key: String(output.key).trim(),
      kind: output.kind as OutputKind,
      ...(output.format ? { format: output.format as OutputSpec['format'] } : {}),
      required: output.required === true,
      acceptanceCriteria: [...(output.acceptanceCriteria as string[])]
    })
  )

  let browserResearch: TaskExecution['browserResearch']
  if (record.browserResearch != null) {
    const origins = (record.browserResearch as Record<string, unknown>).allowedOrigins as string[]
    const allowInteractionTest = (record.browserResearch as Record<string, unknown>).allowInteractionTest === true
    const normalized = allowInteractionTest
      ? normalizeBrowserInteractionTestOrigins(origins)
      : normalizeResearchOrigins(origins)
    if (normalized.rejected.length > 0 || normalized.origins.length === 0) {
      const originIssues: ContractIssue[] = normalized.rejected.map((item) => ({
        path: 'browserResearch.allowedOrigins',
        reason: `${item.raw}（${item.reason}）`
      }))
      if (originIssues.length === 0) {
        originIssues.push({
          path: 'browserResearch.allowedOrigins',
          reason: '浏览器研究契约至少需要一项明确允许的公开来源 origin'
        })
      }
      return { error: `执行契约的浏览器研究来源不合法：${describeContractIssues(originIssues)}`, issues: originIssues }
    }
    browserResearch = {
      allowedOrigins: normalized.origins,
      ...(allowInteractionTest ? { allowInteractionTest: true } : {})
    }
  }

  const execution: ExecutionWithWorkspaceLimits = {
    mode: record.mode as TaskExecution['mode'],
    executorId: (record.executorId ?? null) as ExecutorId | null,
    runtimeBindingId: null,
    ...(record.runtimeId ? { runtimeId: record.runtimeId as RuntimeProviderId } : {}),
    ...(record.runtimeMode ? { runtimeMode: record.runtimeMode as TaskExecution['runtimeMode'] } : {}),
    ...(record.maxToolTurns !== undefined ? { maxToolTurns: record.maxToolTurns as number } : {}),
    ...(record.maxActionsPerTurn !== undefined
      ? { maxActionsPerTurn: record.maxActionsPerTurn as number }
      : {}),
    ...(record.maxActionsPerRun !== undefined
      ? { maxActionsPerRun: record.maxActionsPerRun as number }
      : {}),
    ...(record.allowOptionalAttachments === true ? { allowOptionalAttachments: true } : {}),
    skillIds: [...host.skillIds],
    inputArtifactIds: [...(record.inputArtifactIds as string[])],
    expectedOutputs,
    ...(browserResearch ? { browserResearch } : {})
  }
  const limitError = executionLimitContractError(execution)
  if (limitError) {
    return { error: limitError, issues: [{ path: limitIssueField(limitError), reason: limitError }] }
  }
  return { execution, issues: [] }
}

function humanReason(role: AgentRole): string {
  return `执行方式是人工（human）。角色 ${role} ${MANUAL_STEP_MARK}，需要人工完成。不会自动代发、不会花费广告预算，也不会改走视频复刻或带货。`
}

export function classifyExecution(input: {
  execution: TaskExecution | null
  executionContractError: string | null
  agentRole: AgentRole
}): ExecutionDispatch {
  if (input.executionContractError) {
    return { kind: 'blocked', reason: input.executionContractError, execution: null }
  }
  if (!input.execution) {
    if (input.agentRole === 'research') return { kind: 'legacy', executorId: 'video_research' }
    if (input.agentRole === 'creative') return { kind: 'legacy', executorId: 'video_replication' }
    if (input.agentRole === 'compliance') return { kind: 'legacy', executorId: 'video_compliance' }
    return { kind: 'legacy_unsupported' }
  }
  const execution = input.execution
  if (execution.runtimeMode === 'workspace' &&
      (execution.mode !== 'agent' || execution.executorId !== 'generic_agent')) {
    return { kind: 'blocked', execution, reason: '受控工作区模式仅由通用 Agent 执行器使用。' }
  }
  if (execution.runtimeMode === 'native_session' &&
      (execution.mode !== 'agent' || execution.executorId !== 'generic_agent')) {
    return { kind: 'blocked', execution, reason: '原生 Session 模式仅由通用 Agent 执行器使用。' }
  }
  if (execution.browserResearch) {
    if (execution.executorId !== 'generic_agent') {
      return { kind: 'blocked', execution, reason: '浏览器只读研究工具只由通用 Agent 执行器提供。' }
    }
    if (execution.runtimeMode !== 'workspace' && execution.runtimeMode !== 'native_session') {
      return {
        kind: 'blocked',
        execution,
        reason: '浏览器只读研究工具仅在受控工作区模式（runtimeMode=workspace）或宿主已验证的原生会话模式（runtimeMode=native_session）可用。'
      }
    }
    const normalizedOrigins = execution.browserResearch.allowInteractionTest === true
      ? normalizeBrowserInteractionTestOrigins(execution.browserResearch.allowedOrigins)
      : normalizeResearchOrigins(execution.browserResearch.allowedOrigins)
    if (normalizedOrigins.rejected.length > 0 || normalizedOrigins.origins.length === 0) {
      return { kind: 'blocked', execution, reason: '浏览器研究契约的 allowedOrigins 不合法或为空。' }
    }
  }
  if (execution.mode === 'human') {
    return { kind: 'human', reason: humanReason(input.agentRole), execution }
  }
  if (execution.executorId === 'video_assembly') {
    const [output] = execution.expectedOutputs
    if (execution.mode !== 'builtin' || execution.runtimeMode ||
        (execution.runtimeId && execution.runtimeId !== 'local_builtin') ||
        execution.expectedOutputs.length !== 1 || output?.kind !== 'video' || output.key !== 'video' || !output.required ||
        execution.inputArtifactIds.length === 0 || execution.inputArtifactIds.length > MAX_VIDEO_ASSEMBLY_INPUTS ||
        execution.inputArtifactIds.some((id) => !id.trim()) ||
        new Set(execution.inputArtifactIds).size !== execution.inputArtifactIds.length) {
      return {
        kind: 'blocked', execution,
        reason: `本地视频拼接需使用 builtin 模式，按播放顺序声明 1–${MAX_VIDEO_ASSEMBLY_INPUTS} 个不同的项目视频，并交付必需输出 video。`
      }
    }
    return { kind: 'run', executorId: 'video_assembly', execution }
  }
  if (execution.mode === 'builtin') {
    return {
      kind: 'blocked',
      reason: `执行方式是 builtin，但没有匹配的内置能力（${execution.executorId ?? '未指定'}）。不会改走视频复刻或带货。`,
      execution
    }
  }
  if (execution.mode !== 'agent') {
    return {
      kind: 'blocked',
      reason: '未知执行方式，不会按角色改走其他业务',
      execution
    }
  }
  if (!execution.executorId) {
    return {
      kind: 'blocked',
      reason: '执行方式是 agent，但没有指定执行能力。不会改走视频复刻或带货。',
      execution
    }
  }
  if (execution.executorId === 'generic_agent') {
    const contractError = genericExecutionContractError(execution as ExecutionWithWorkspaceLimits)
    if (contractError) {
      return { kind: 'blocked', reason: contractError, execution }
    }
  }
  return { kind: 'run', executorId: execution.executorId, execution }
}

export function canAutoExecute(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>
): boolean {
  const dispatch = classifyExecution(task)
  return dispatch.kind === 'run' || dispatch.kind === 'legacy'
}

/** A bound brain CLI. local_builtin and the media runtime are not agents. */
export function isUsableAgentRuntime(runtimeId: string): boolean {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

/**
 * Explicit runtime constraints are checked against the task role's current binding.
 * Generic execution also requires an Agent runtime when no provider is pinned.
 */
export function executionRuntimeGapReason(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>,
  runtimeId: string,
  options: RuntimeAdapterCapabilityOptions = {}
): string | null {
  const dispatch = classifyExecution(task)
  if (dispatch.kind !== 'run') return null
  if (dispatch.executorId === 'video_assembly') return null
  const requiredRuntimeId = dispatch.execution.runtimeId
  if (requiredRuntimeId && runtimeId !== requiredRuntimeId) {
    return `执行契约要求 Runtime ${requiredRuntimeId}，角色 ${task.agentRole} 当前绑定 ${runtimeId}。请更新绑定或重新规划。`
  }
  if (dispatch.execution.runtimeMode === 'workspace') {
    const workspaceGap = workspaceRuntimeGapReason(runtimeId, options)
    if (workspaceGap) return workspaceGap
  }
  if (dispatch.execution.runtimeMode === 'native_session') {
    // REL-06: 消费能力护照与宿主验证记录，不再因 Runtime 在列表中就放行。
    const nativeGap = nativeSessionRuntimeGapReason(runtimeId, options)
    if (nativeGap) return nativeGap
  }
  if (dispatch.executorId !== 'generic_agent' || isUsableAgentRuntime(runtimeId)) return null
  return `角色 ${task.agentRole} 当前绑定 ${runtimeId}，没有可用的 Agent。通用文本执行不会开始，也不会改走视频复刻或带货。`
}

export function nonAutomaticReason(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>
): string {
  const dispatch = classifyExecution(task)
  if (dispatch.kind === 'human' || dispatch.kind === 'blocked') return dispatch.reason
  return `角色 ${task.agentRole} ${MANUAL_STEP_MARK}，需要人工完成。`
}

export function executionBadge(execution: TaskExecution | null | undefined): string | null {
  if (!execution) return null
  const mode =
    execution.mode === 'agent' ? 'Agent' : execution.mode === 'human' ? '人工' : '内置'
  const executor =
    execution.executorId === 'generic_agent'
      ? '通用文本'
      : execution.executorId === 'video_research'
        ? '视频拆解'
        : execution.executorId === 'video_replication'
          ? '视频复刻'
          : execution.executorId === 'video_compliance'
            ? '视频审片'
            : execution.executorId === 'video_assembly' ? '视频拼接' : '未指定能力'
  return `${mode} · ${executor}`
}

export function usesVideoResearch(item: PlanPreviewItem): boolean {
  if (item.execution) return item.execution.executorId === 'video_research'
  return item.taskType === 'research' && item.agentRole === 'research'
}

/**
 * 计划项是否必须使用同一 SKU 的实拍素材（raw_footage / product_image）。
 * 必要输入由显式执行契约决定：视频复刻要用镜头实拍；通用执行器的纯文案、文档与文本内容包
 * 不会因为 taskType=content 且带 skuId 就被要求补拍。video_assembly 的输入以声明的产物为准。
 * 没有契约的历史行沿用按角色分发的旧规则（creative → video_replication）。
 */
export function requiresSkuFootage(item: PlanPreviewItem): boolean {
  if (!item.skuId) return false
  if (item.execution) {
    if (item.execution.executorId === 'video_replication') return true
    return (
      item.execution.executorId !== 'video_assembly' &&
      item.execution.expectedOutputs.some((output) => output.required && output.kind === 'video')
    )
  }
  return item.taskType === 'content' && item.agentRole === 'creative'
}
