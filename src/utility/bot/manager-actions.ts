/**
 * 强类型管理动作契约、宿主校验与回执（SPEC V1.1 §7.2）。
 *
 * 约定：
 * - 类型一律来自 src/shared/manager-contracts.ts；本文件只负责 Zod Schema 校验、
 *   宿主侧项目绑定、目标归属、版本、幂等、依赖检查与执行器分发。
 * - 本包不实现具体业务变更：applyManagerAction 通过注入的 executor 调用，
 *   具体计划/任务/验收/记忆变更由其他包实现。
 * - 未知 action.kind 整条拒绝，返回 MANAGER_ERROR_CODES 中的结构化错误。
 * - 模型提案里的 projectId 一律不可信：解析时丢弃，由宿主 bindManagerActionProposal 绑定。
 */
import { z } from 'zod'
import {
  MANAGER_ACTION_TIER,
  MANAGER_ERROR_CODES,
  type ManagerAction,
  type ManagerActionEnvelope,
  type ManagerActionProposal,
  type ManagerActionReceipt,
  type ManagerErrorCode,
  type ManagerNumberClaim,
  type ManagerReadCall,
  type ManagerTurn
} from '../../shared/manager-contracts'
import type { ManagerAuthorizationDecision } from './manager-policy'

// ==================== Zod Schema（类型来自 shared 契约） ====================

const TaskPrioritySchema = z.enum(['P0', 'P1', 'P2'])
const AgentRoleSchema = z.enum([
  'coordinator',
  'research',
  'creative',
  'compliance',
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu',
  'growth_analyst'
])
const TaskTypeSchema = z.enum(['content', 'publish', 'research', 'compliance', 'general'])
const AccountStageSchema = z.enum(['setup', 'warmup', 'limited', 'selling', 'scaling', 'paused'])
const RuntimeProviderIdSchema = z.enum([
  'cli_agy',
  'cli_codex',
  'cli_claude',
  'cli_gemini',
  'cli_dsh',
  'cli_mcode',
  'cli_zcode',
  'cli_mmx',
  'local_builtin'
])
const ExecutionModeSchema = z.enum(['agent', 'builtin', 'human'])
const ExecutorIdSchema = z.enum([
  'generic_agent',
  'video_research',
  'video_replication',
  'video_compliance'
])
const OutputKindSchema = z.enum([
  'document',
  'text',
  'image',
  'video',
  'structured_data',
  'content_package'
])
const KrMetricKindSchema = z.enum([
  'platform_metric',
  'cost_per_output',
  'publish_count',
  'task_completion_rate',
  'guardrail_blocks'
])
const KrPlatformFieldSchema = z.enum([
  'followers',
  'views',
  'completion_rate',
  'clicks',
  'organic_gmv_usd',
  'paid_gmv_usd',
  'ad_spend_usd'
])
const KrPlatformAggregateSchema = z.enum(['latest', 'avg', 'daily_avg', 'roas'])
const KrDirectionSchema = z.enum(['higher', 'lower'])
const KrGranularitySchema = z.enum(['account', 'content', 'project'])

const OutputSpecSchema = z
  .object({
    key: z.string(),
    kind: OutputKindSchema,
    required: z.boolean(),
    acceptanceCriteria: z.array(z.string())
  })
  .strict()

const TaskExecutionSchema = z
  .object({
    mode: ExecutionModeSchema,
    executorId: ExecutorIdSchema.nullable(),
    runtimeBindingId: z.string().nullable(),
    runtimeId: RuntimeProviderIdSchema.optional(),
    runtimeMode: z.enum(['inference', 'workspace']).optional(),
    maxToolTurns: z.number().optional(),
    maxActionsPerTurn: z.number().optional(),
    maxActionsPerRun: z.number().optional(),
    skillIds: z.array(z.string()),
    inputArtifactIds: z.array(z.string()),
    expectedOutputs: z.array(OutputSpecSchema)
  })
  .strict()

const GoalRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('existing_kr'), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('proposed_kr'), key: z.string().min(1) }).strict()
])

const KrMetricSpecSchema = z
  .object({
    kind: KrMetricKindSchema,
    baselineUnknown: z.boolean().optional(),
    field: KrPlatformFieldSchema.optional(),
    aggregate: KrPlatformAggregateSchema.optional(),
    accountTrackId: z.string().nullable().optional(),
    skuId: z.string().nullable().optional(),
    agentRole: AgentRoleSchema.optional(),
    taskType: TaskTypeSchema.optional(),
    scale: z.number().optional()
  })
  .strict()

const ManagerKeyResultProposalSchema = z
  .object({
    key: z.string().min(1),
    title: z.string(),
    metric: KrMetricSpecSchema,
    direction: KrDirectionSchema,
    baseline: z.number(),
    target: z.number(),
    unit: z.string(),
    dataSource: z.string(),
    weight: z.number(),
    measurementWindow: z.string().optional(),
    granularity: KrGranularitySchema.optional()
  })
  .strict()

const ObjectiveProposalSchema = z
  .object({
    title: z.string().min(1),
    cycleDays: z.number(),
    needsConfirmation: z.boolean().optional(),
    confirmationPrompt: z.string().nullable().optional()
  })
  .strict()

const PlanLearningSchema = z
  .object({
    evidence: z.array(
      z
        .object({
          memoryId: z.string(),
          retrospectiveId: z.string(),
          contentHash: z.string()
        })
        .strict()
    ),
    hypotheses: z.array(z.string()),
    verificationPlan: z.string()
  })
  .strict()

const ManagerPlanItemSchema = z
  .object({
    key: z.string().min(1),
    title: z.string(),
    deliverable: z.string(),
    description: z.string(),
    taskType: TaskTypeSchema,
    agentRole: AgentRoleSchema,
    accountTrackId: z.string().nullable(),
    accountName: z.string().nullable(),
    accountStage: AccountStageSchema.nullable(),
    skuId: z.string().nullable(),
    skuCode: z.string().nullable(),
    skills: z.array(z.string()),
    estimatedCostUsd: z.number(),
    requiresHumanConfirm: z.boolean(),
    humanConfirmNote: z.string().nullable(),
    dependsOnKey: z.string().nullable(),
    executorSupported: z.boolean(),
    execution: TaskExecutionSchema.optional(),
    // ManagerPlanItem 扩展字段
    objective: z.string().optional(),
    contributesTo: z.array(GoalRefSchema).optional(),
    priority: TaskPrioritySchema.optional(),
    inputRefs: z.array(z.string()).optional(),
    requiredCapabilities: z.array(z.string()).optional()
  })
  .strict()

const ManagerPlanProposalSchema = z
  .object({
    summary: z.string(),
    objectiveProposal: ObjectiveProposalSchema.optional(),
    keyResultProposals: z.array(ManagerKeyResultProposalSchema).optional(),
    strategy: z.string().optional(),
    hypotheses: z.array(z.string()).optional(),
    assumptions: z.array(z.string()).optional(),
    items: z.array(ManagerPlanItemSchema),
    learning: PlanLearningSchema.optional()
  })
  .strict()

const PendingTaskPatchSchema = z
  .object({
    title: z.string().optional(),
    deliverable: z.string().optional(),
    description: z.string().optional(),
    acceptanceCriteria: z.array(z.string()).optional(),
    priority: TaskPrioritySchema.optional(),
    inputRefs: z.array(z.string()).optional()
  })
  .strict()

const PlanChangeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('add_task'), item: ManagerPlanItemSchema }).strict(),
  z
    .object({
      type: z.literal('update_pending_task'),
      taskKey: z.string().min(1),
      patch: PendingTaskPatchSchema
    })
    .strict(),
  z
    .object({
      type: z.literal('update_priority'),
      taskKey: z.string().min(1),
      priority: TaskPrioritySchema
    })
    .strict(),
  z
    .object({
      type: z.literal('cancel_pending_task'),
      taskKey: z.string().min(1),
      reason: z.string()
    })
    .strict()
])

const PlanPatchSchema = z
  .object({
    planId: z.string().min(1),
    expectedVersion: z.number().int().nonnegative(),
    reason: z.string(),
    changes: z.array(PlanChangeSchema),
    expectedImpact: z.string().optional()
  })
  .strict()

const TaskIdPayloadSchema = z.object({ taskId: z.string().min(1) }).strict()

export const ManagerActionSchema: z.ZodType<ManagerAction> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('propose_plan'), payload: ManagerPlanProposalSchema }).strict(),
  z.object({ kind: z.literal('propose_plan_patch'), payload: PlanPatchSchema }).strict(),
  z.object({ kind: z.literal('dispatch_task'), payload: TaskIdPayloadSchema }).strict(),
  z
    .object({
      kind: z.literal('review_delivery'),
      payload: z
        .object({
          taskId: z.string().min(1),
          decision: z.enum(['accept', 'rework']),
          feedback: z.string()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('resolve_blocker'),
      payload: z
        .object({
          taskId: z.string().min(1),
          strategy: z.enum(['retry', 'replan', 'escalate'])
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('request_approval'),
      payload: z.object({ subject: z.string().min(1), detail: z.string() }).strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('propose_memory'),
      payload: z.object({ content: z.string().min(1), rationale: z.string() }).strict()
    })
    .strict()
])

export const ManagerNumberClaimSchema: z.ZodType<ManagerNumberClaim> = z.object({
  kind: z.enum(['observed', 'derived', 'estimated', 'assumption', 'target']),
  label: z.string(),
  value: z.number(),
  unit: z.string().optional(),
  sourceRef: z.string().optional(),
  formula: z.string().optional(),
  basis: z.string().optional(),
  pendingConfirmation: z.boolean().optional()
})

/**
 * 模型原始提案 Schema。不使用 strict：模型若自行附带 projectId 等多余字段会被剥离，
 * 绝不能因此切换到另一个项目；宿主归属由 bindManagerActionProposal 绑定。
 */
export const ManagerActionProposalSchema: z.ZodType<ManagerActionProposal> = z.object({
  actionId: z.string().min(1),
  targetRef: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().min(1),
  dependencies: z.array(z.string().min(1)).optional(),
  action: ManagerActionSchema
})

/**
 * 模型原始回合输出：claims 先按 unknown[] 接收，再逐条校验成 ManagerNumberClaim。
 *
 * 真实 Runtime 会把数字写成 "1200 元" 之类的描述字符串；这类单条数字声明应被逐条拒绝并
 * 标注，不能因为 claims[0].value 不是 number 就把整条回复（包括合法的 reply/actions）丢掉。
 * 动作与回复结构仍然严格校验。
 */
export interface ManagerTurnWire {
  reply: string | null
  actions?: ManagerActionProposal[]
  reads?: ManagerReadCall[]
  questions?: string[]
  claims?: unknown[]
}

export const ManagerReadCallSchema: z.ZodType<ManagerReadCall> = z
  .object({
    callId: z.string().min(1),
    tool: z.enum(['get_project_state', 'query_metrics', 'search_resources', 'read_artifact']),
    input: z.record(z.unknown())
  })
  .strict()

export const ManagerTurnWireSchema: z.ZodType<ManagerTurnWire> = z.object({
  reply: z.string().nullable(),
  actions: z.array(ManagerActionProposalSchema).optional(),
  reads: z.array(ManagerReadCallSchema).optional(),
  questions: z.array(z.string()).optional(),
  claims: z.array(z.unknown()).optional()
})

/** 一次管理回合的模型输出 Schema；reply 必须显式给（可为 null） */
export const ManagerTurnSchema: z.ZodType<ManagerTurn> = z.object({
  reply: z.string().nullable(),
  actions: z.array(ManagerActionProposalSchema).optional(),
  reads: z.array(ManagerReadCallSchema).optional(),
  questions: z.array(z.string()).optional(),
  claims: z.array(ManagerNumberClaimSchema).optional()
})

/** 把模型给的单条 claim 归一成可交给 validateNumberClaim 的形式；形状不对的也会转成一条待拒绝声明。 */
function normalizeRawNumberClaim(raw: unknown): ManagerNumberClaim {
  const strict = ManagerNumberClaimSchema.safeParse(raw)
  if (strict.success) return strict.data
  const record = isRecord(raw) ? raw : {}
  const rawValue = record.value
  const value =
    typeof rawValue === 'number'
      ? rawValue
      : typeof rawValue === 'string' && rawValue.trim() !== ''
        ? Number(rawValue)
        : Number.NaN
  return {
    kind: (typeof record.kind === 'string' ? record.kind : 'observed') as ManagerNumberClaim['kind'],
    label: typeof record.label === 'string' ? record.label : '',
    value,
    ...(typeof record.unit === 'string' ? { unit: record.unit } : {}),
    ...(typeof record.sourceRef === 'string' ? { sourceRef: record.sourceRef } : {}),
    ...(typeof record.formula === 'string' ? { formula: record.formula } : {}),
    ...(typeof record.basis === 'string' ? { basis: record.basis } : {}),
    ...(typeof record.pendingConfirmation === 'boolean'
      ? { pendingConfirmation: record.pendingConfirmation }
      : {})
  }
}

// ==================== 解析结果与错误映射 ====================

export type ManagerParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ManagerErrorCode; reason: string }

const KNOWN_ACTION_KINDS = new Set<string>(Object.keys(MANAGER_ACTION_TIER))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatZodIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return '不符合契约格式'
  const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
  return path + ': ' + issue.message
}

function isUnknownActionKind(kind: unknown): boolean {
  return typeof kind !== 'string' || !KNOWN_ACTION_KINDS.has(kind)
}

function unknownKindFailure(kind: unknown): ManagerParseResult<never> {
  const label = typeof kind === 'string' ? kind : String(kind)
  return {
    ok: false,
    code: MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN,
    reason: '未知的管理动作类型：' + label + '（整条拒绝）'
  }
}

/** 校验单条 ManagerAction；未知 kind 整条拒绝 */
export function parseManagerAction(input: unknown): ManagerParseResult<ManagerAction> {
  if (isRecord(input) && 'kind' in input && isUnknownActionKind(input.kind)) {
    return unknownKindFailure(input.kind)
  }
  const parsed = ManagerActionSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const code =
      issue && issue.path.length === 1 && issue.path[0] === 'kind'
        ? MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN
        : MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
    return {
      ok: false,
      code,
      reason: '动作格式不符合契约：' + formatZodIssue(parsed.error)
    }
  }
  return { ok: true, value: parsed.data }
}

/** 校验模型提交的动作提案；未知 kind 整条拒绝，模型提供的 projectId 会被剥离 */
export function parseManagerActionProposal(input: unknown): ManagerParseResult<ManagerActionProposal> {
  if (isRecord(input)) {
    const action = input.action
    if (isRecord(action) && isUnknownActionKind(action.kind)) {
      return unknownKindFailure(action.kind)
    }
  }
  const parsed = ManagerActionProposalSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path ?? []
    const code =
      path[path.length - 1] === 'kind'
        ? MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN
        : MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
    return {
      ok: false,
      code,
      reason: '动作提案不符合契约：' + formatZodIssue(parsed.error)
    }
  }
  return { ok: true, value: parsed.data }
}

/** 校验一次管理回合输出；任意动作未知 kind 时整条回合拒绝 */
export function parseManagerTurn(input: unknown): ManagerParseResult<ManagerTurn> {
  if (isRecord(input) && Array.isArray(input.actions)) {
    for (const proposal of input.actions) {
      if (!isRecord(proposal)) continue
      const action = proposal.action
      if (isRecord(action) && isUnknownActionKind(action.kind)) {
        return unknownKindFailure(action.kind)
      }
    }
  }
  const parsed = ManagerTurnWireSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path ?? []
    const code = path[0] === 'claims'
      ? MANAGER_ERROR_CODES.NUMBER_CLAIM_INVALID
      : path[0] === 'reads'
        ? MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE
      : path.includes('kind')
        ? MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN
        : MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
    return {
      ok: false,
      code,
      reason: '管理回合输出不符合契约：' + formatZodIssue(parsed.error)
    }
  }
  const wire = parsed.data
  const claims = wire.claims === undefined ? undefined : wire.claims.map(normalizeRawNumberClaim)
  return {
    ok: true,
    value: {
      reply: wire.reply,
      ...(wire.actions !== undefined ? { actions: wire.actions } : {}),
      ...(wire.reads !== undefined ? { reads: wire.reads } : {}),
      ...(wire.questions !== undefined ? { questions: wire.questions } : {}),
      ...(claims !== undefined ? { claims } : {})
    }
  }
}

// ==================== 宿主绑定 ====================

/**
 * 宿主绑定项目归属：丢弃提案中任何 projectId（即使调用方绕过 Zod 直接塞入），
 * 只信任宿主传入的 projectId。
 */
export function bindManagerActionProposal(
  projectId: string,
  proposal: ManagerActionProposal
): ManagerActionEnvelope {
  const copy = { ...(proposal as ManagerActionProposal & { projectId?: unknown }) }
  delete copy.projectId
  return { ...copy, projectId }
}

// ==================== 宿主校验与执行 ====================

export interface ManagerActionExecutorOutcome {
  ok: boolean
  reason?: string
  code?: ManagerErrorCode
}

/** 具体业务变更执行器接口：由其他包注入，本包不实现业务副作用 */
export interface ManagerActionExecutor {
  execute(
    envelope: ManagerActionEnvelope
  ): Promise<ManagerActionExecutorOutcome> | ManagerActionExecutorOutcome
}

export interface ManagerActionHost {
  /** 授权判定；通常由 manager-policy.authorizeManagerAction 提供 */
  authorize(envelope: ManagerActionEnvelope): ManagerAuthorizationDecision
  /** 读取 targetRef 所属项目 id；不存在返回 null */
  resolveTargetProjectId(targetRef: string, action: ManagerAction): string | null
  /** 读取宿主注入的当前状态版本；不存在/无法读取返回 null（任务用状态摘要，计划用持久版本计数） */
  resolveCurrentVersion(targetRef: string, action: ManagerAction): number | null
  /** actionId 是否已成功应用过（跨回合幂等账本由宿主落库，见 db/manager-state.ts） */
  isActionRecorded(actionId: string): boolean
  /** 依赖是否已完成；缺省按 isActionRecorded 判断 */
  isDependencySatisfied?(actionId: string): boolean
  /** 业务执行器；未注入时返回 CAPABILITY_UNAVAILABLE */
  executor?: ManagerActionExecutor
  /** 动作成功应用后的幂等记账回调（生产宿主写入 manager_action_ledger，并与业务副作用同事务） */
  recordAction?(actionId: string, envelope: ManagerActionEnvelope, receipt: ManagerActionReceipt): void
}

export interface ApplyManagerActionInput {
  /** 宿主绑定的项目 id，不信任模型提供的项目归属 */
  projectId: string
  /** 模型提交的动作提案 */
  proposal: ManagerActionProposal
  host: ManagerActionHost
}

export type ManagerActionHostValidation =
  | { ok: true; envelope: ManagerActionEnvelope }
  | { ok: false; duplicate?: boolean; code: ManagerErrorCode; reason: string }

/**
 * 宿主侧确定性校验：契约格式、projectId 绑定、目标归属、幂等、依赖、版本。
 * 不调用执行器、不做授权判定（授权由 applyManagerAction 在版本校验之后调用）。
 */
export function validateManagerActionForHost(
  projectId: string,
  rawProposal: unknown,
  host: ManagerActionHost
): ManagerActionHostValidation {
  const parsed = parseManagerActionProposal(rawProposal)
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, reason: parsed.reason }
  }
  const proposal = parsed.value

  const normalizedProjectId = projectId.trim()
  if (normalizedProjectId.length === 0) {
    return {
      ok: false,
      code: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID,
      reason: '宿主未绑定项目归属（projectId 为空）'
    }
  }

  // 幂等：重复提交同一 actionId 直接返回 duplicate，不重复执行
  if (host.isActionRecorded(proposal.actionId)) {
    return {
      ok: false,
      duplicate: true,
      code: MANAGER_ERROR_CODES.ACTION_DUPLICATE,
      reason: 'duplicate: 动作 ' + proposal.actionId + ' 已提交过，不会重复执行'
    }
  }

  const envelope = bindManagerActionProposal(normalizedProjectId, proposal)

  // 目标必须存在且属于宿主绑定的当前项目
  const targetProject = host.resolveTargetProjectId(envelope.targetRef, envelope.action)
  if (targetProject === null || targetProject !== normalizedProjectId) {
    return {
      ok: false,
      code: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID,
      reason:
        targetProject === null
          ? '动作目标不存在：' + envelope.targetRef
          : '动作目标 ' +
            envelope.targetRef +
            ' 属于项目 ' +
            targetProject +
            '，不属于当前项目 ' +
            normalizedProjectId
    }
  }

  // 依赖未完成则整条拒绝（含自依赖）
  const dependencies = envelope.dependencies ?? []
  const dependencyDone = host.isDependencySatisfied ?? host.isActionRecorded
  const unmet = dependencies.filter(
    (dependencyId) => dependencyId === envelope.actionId || !dependencyDone(dependencyId)
  )
  if (unmet.length > 0) {
    return {
      ok: false,
      code: MANAGER_ERROR_CODES.ACTION_DEPENDENCY_UNMET,
      reason: '依赖动作尚未完成：' + unmet.join('、')
    }
  }

  // 版本比对：版本来源由调用方注入（生产宿主见 manager-executor.ts）
  const currentVersion = host.resolveCurrentVersion(envelope.targetRef, envelope.action)
  if (currentVersion === null) {
    return {
      ok: false,
      code: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID,
      reason: '无法读取目标 ' + envelope.targetRef + ' 的当前版本'
    }
  }
  if (currentVersion !== envelope.expectedVersion) {
    return {
      ok: false,
      code: MANAGER_ERROR_CODES.ACTION_STALE_VERSION,
      reason: '版本冲突：预期 ' + envelope.expectedVersion + '，当前 ' + currentVersion
    }
  }

  return { ok: true, envelope }
}

function withCode(reason: string, code?: ManagerErrorCode): string {
  if (!code) return reason
  return reason.includes(code) ? reason : reason + '（' + code + '）'
}

function actionIdOfRaw(raw: unknown): string {
  if (isRecord(raw) && typeof raw.actionId === 'string') return raw.actionId
  return ''
}

/**
 * 应用一条管理动作：宿主校验 → 授权 → 注入的 executor → 真实回执。
 * 状态语义：applied / approval_required / rejected / conflict（版本过期）。
 * 重复提交（幂等命中）返回 rejected，原因以 duplicate 开头并带 ACTION_DUPLICATE。
 */
export async function applyManagerAction(
  input: ApplyManagerActionInput
): Promise<ManagerActionReceipt> {
  const { projectId, proposal, host } = input
  const rawActionId = actionIdOfRaw(proposal)

  const validated = validateManagerActionForHost(projectId, proposal, host)
  if (!validated.ok) {
    const status: ManagerActionReceipt['status'] =
      validated.code === MANAGER_ERROR_CODES.ACTION_STALE_VERSION ? 'conflict' : 'rejected'
    return {
      actionId: rawActionId,
      status,
      reason: withCode(validated.reason, validated.code)
    }
  }

  const envelope = validated.envelope

  let decision: ManagerAuthorizationDecision
  try {
    decision = host.authorize(envelope)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      actionId: envelope.actionId,
      status: 'rejected',
      reason: withCode('授权判定失败：' + message, MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
    }
  }

  if (!decision.allowed) {
    if (decision.outcome === 'approval_required') {
      return {
        actionId: envelope.actionId,
        status: 'approval_required',
        reason: decision.reason
      }
    }
    return {
      actionId: envelope.actionId,
      status: 'rejected',
      reason: withCode(
        decision.reason ?? '动作未获授权',
        decision.code ?? MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED
      )
    }
  }

  if (!host.executor) {
    return {
      actionId: envelope.actionId,
      status: 'rejected',
      reason: withCode('未注入动作执行器，无法应用该管理动作', MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
  }

  let outcome: ManagerActionExecutorOutcome
  try {
    outcome = await host.executor.execute(envelope)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      actionId: envelope.actionId,
      status: 'rejected',
      reason: '动作执行失败：' + message
    }
  }

  if (!outcome || outcome.ok !== true) {
    return {
      actionId: envelope.actionId,
      status: 'rejected',
      reason: withCode(outcome?.reason ?? '动作执行器返回失败', outcome?.code)
    }
  }

  const receipt: ManagerActionReceipt = {
    actionId: envelope.actionId,
    status: 'applied',
    ...(outcome.reason ? { reason: outcome.reason } : {})
  }
  host.recordAction?.(envelope.actionId, envelope, receipt)
  return receipt
}
