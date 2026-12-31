import { configurationPatchSchema } from './project-configuration-service'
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
 * - 取值集合与 execution 形状取自 shared 的权威定义（INT-12），这里不再手抄：
 *   新增执行器、输出格式、Runtime 或角色时只改 execution-contract.ts / contracts.ts。
 */
import { z } from 'zod'
import { ACCOUNT_STAGES, AGENT_ROLES, TASK_PRIORITIES, TASK_TYPES } from '../../shared/contracts'
import { RUNTIME_PROVIDER_IDS, type RuntimeProviderId } from '../../shared/runtime-descriptors'
import { FEATURE_MAP_HASH_REGEX, FEATURE_MAP_ID_REGEX, isSafeFeatureMapSourcePath } from '../../shared/feature-map'
import { proposedExecutionZod } from '../contract-zod'
import {
  MANAGER_ACTION_TIER,
  MANAGER_ERROR_CODES,
  MANAGER_READ_TOOL_IDS,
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

const TaskPrioritySchema = z.enum(TASK_PRIORITIES)
const AgentRoleSchema = z.enum(AGENT_ROLES)
const RuntimeProviderIdSchema = z.custom<RuntimeProviderId>(
  (value) => typeof value === 'string' && (RUNTIME_PROVIDER_IDS as readonly string[]).includes(value),
  { message: '未知的执行引擎' }
)
const ManagerApprovalProposalSchema = z
  .object({
    kind: z.literal('role_binding'),
    agentRole: AgentRoleSchema,
    runtimeId: RuntimeProviderIdSchema
  })
  .strict()
const ManagerDecisionOptionSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(80),
    detail: z.string().max(1000).optional(),
    recommended: z.boolean().optional(),
    proposal: ManagerApprovalProposalSchema.optional()
  })
  .strict()

const ManagerDecisionOptionsSchema = z
  .array(ManagerDecisionOptionSchema)
  .min(2)
  .max(4)
  .superRefine((options, ctx) => {
    const seen = new Set<string>()
    for (const [index, option] of options.entries()) {
      if (seen.has(option.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'key'],
          message: `决策选项 key 重复：${option.key}`
        })
      }
      seen.add(option.key)
    }
  })
const TaskTypeSchema = z.enum(TASK_TYPES)
const AccountStageSchema = z.enum(ACCOUNT_STAGES)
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

/** execution 的形状由 execution-contract.ts 生成：执行器、输出格式、浏览器来源、Runtime 都与 Coordinator 同一份。 */
const TaskExecutionSchema = proposedExecutionZod()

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

const PlanWorkOrderLinkSchema = z
  .object({
    orderId: z.string().min(1),
    purpose: z.enum(['direct', 'support', 'exploration']),
    criterionIds: z.array(z.string().min(1)).optional(),
    supportsKeys: z.array(z.string().min(1)).optional(),
    purposeNote: z.string().optional(),
    question: z.string().nullable().optional(),
    stopCondition: z.string().nullable().optional(),
    reviewAt: z.string().nullable().optional(),
    resourceLimit: z.string().nullable().optional()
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
    assigneeMemberId: z.string().trim().min(1).nullish(),
    // 缺省仅表示未绑定，发布与账号/SKU 约束仍由宿主校验。
    accountTrackId: z.string().nullable().default(null),
    // 以下展示字段由宿主按真实账号 / SKU / 执行契约重算；模型可以省略，省略与显式 null 等价。
    accountName: z.string().nullable().default(null),
    accountStage: AccountStageSchema.nullable().default(null),
    skuId: z.string().nullable().default(null),
    skuCode: z.string().nullable().default(null),
    skills: z.array(z.string()),
    estimatedCostUsd: z.number(),
    requiresHumanConfirm: z.boolean(),
    humanConfirmNote: z.string().nullable().default(null),
    dependsOnKey: z.string().nullable().default(null),
    dependsOnKeys: z.array(z.string().min(1)).optional(),
    reviewTarget: z.object({
      taskKey: z.string().min(1),
      required: z.boolean(),
      independentReviewer: z.boolean(),
      checkDefinitionId: z.string().min(1).optional(),
      checkIds: z.array(z.string().min(1)).optional(),
      featureMap: z.object({
        mapId: z.string().trim().min(1).refine((v) => FEATURE_MAP_ID_REGEX.test(v), 'mapId 非法'),
        version: z.string().trim().min(1).max(64),
        definitionHash: z.string().trim().refine((v) => FEATURE_MAP_HASH_REGEX.test(v), 'definitionHash 必须是 64 位 SHA-256'),
        sourcePath: z.string().trim().refine(isSafeFeatureMapSourcePath, 'sourcePath 非法').optional()
      }).strict().optional(),
      candidateRef: z.string().min(1).optional()
    }).strict().optional(),
    artifactBindings: z.record(
      z.string(),
      z.object({
        from: z.literal('task'),
        taskKey: z.string().min(1),
        outputKey: z.string().min(1)
      }).strict()
    ).optional(),
    workOrderLink: PlanWorkOrderLinkSchema.optional(),
    executorSupported: z.boolean().default(false),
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
      type: z.literal('update_dependencies'),
      taskKey: z.string().min(1),
      dependsOnKeys: z.array(z.string().min(1))
    })
    .strict(),
  z
    .object({
      type: z.literal('update_bindings'),
      taskKey: z.string().min(1),
      artifactBindings: z.record(
        z.string(),
        z.object({
          from: z.literal('task'),
          taskKey: z.string().min(1),
          outputKey: z.string().min(1)
        }).strict()
      ).optional(),
      removePorts: z.array(z.string().min(1)).optional()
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

const TeamMemberInvitePayloadSchema = z
  .object({
    displayName: z.string().min(1).max(80),
    role: z.string().min(1).max(80).optional(),
    responsibility: z.string().min(1).max(120).optional(),
    runtimeId: z.string().min(1).max(80).optional(),
    scope: z.string().max(256).optional(),
    reason: z.string().max(500).optional(),
    mode: z.enum(['discuss', 'work']).optional(),
    discussOnly: z.boolean().optional(),
    reuseExisting: z.boolean().optional(),
    separateIdentity: z.boolean().optional(),
    parallelReason: z.string().max(256).optional(),
    requestId: z.string().min(1).max(128).optional(),
    tools: z.array(z.string().min(1).max(80)).max(20).optional(),
    estimatedCostUsd: z.number().finite().nonnegative().optional()
  })
  .strict()

const TeamMemberDeactivatePayloadSchema = z
  .object({
    memberId: z.string().min(1),
    strategy: z.enum(['wait', 'handoff', 'cancel']),
    handoffToMemberId: z.string().min(1).optional(),
    reason: z.string().max(500).optional(),
    requestId: z.string().min(1).max(128).optional()
  })
  .strict()

// 省略展示字段时由 Zod default 在输出中补齐；输入类型比 ManagerAction 宽，沿用 contract-zod 的显式断言。
export const ManagerActionSchema: z.ZodType<ManagerAction> = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('propose_configuration_patch'),payload:configurationPatchSchema}).strict(),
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
          feedback: z.string(),
          candidateArtifactId: z.string().min(1).optional(),
          candidateVersionNo: z.number().int().positive().optional()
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
      payload: z
        .object({
          subject: z.string().min(1),
          detail: z.string(),
          proposal: ManagerApprovalProposalSchema.optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('request_decision'),
      payload: z
        .object({
          subject: z.string().trim().min(1).max(200),
          detail: z.string().trim().min(1).max(2000),
          options: ManagerDecisionOptionsSchema,
          questionId: z.string().min(1).optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('propose_memory'),
      payload: z.object({ content: z.string().min(1), rationale: z.string() }).strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('team_member_invite'),
      payload: TeamMemberInvitePayloadSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('team_member_deactivate'),
      payload: TeamMemberDeactivatePayloadSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('propose_work_order'),
      payload: z
        .object({
          content: z.record(z.unknown()).optional(),
          title: z.string().optional(),
          ownerId: z.string().optional(),
          planId: z.string().nullable().optional(),
          originalRef: z.record(z.unknown()).optional(),
          intent: z.record(z.unknown()).optional(),
          constraints: z.array(z.unknown()).optional(),
          criteria: z.array(z.unknown()).optional(),
          deadline: z.string().nullable().optional(),
          timezone: z.string().nullable().optional(),
          pendingAuthorizations: z.array(z.string()).optional(),
          notes: z.string().nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('assign_member_work'),
      payload: z
        .object({
          memberId: z.string().min(1),
          title: z.string().min(1).max(200),
          instruction: z.string().min(1).max(4000),
          kind: z.enum(['task', 'inquiry']),
          taskId: z.string().min(1).nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('delegate_member_work'),
      payload: z
        .object({
          memberId: z.string().min(1),
          sourceMessageId: z.string().min(1).optional(),
          taskId: z.string().min(1).optional(),
          taskDraft: z
            .object({
              title: z.string().trim().min(1).max(200),
              description: z.string().max(4000).optional(),
              deliverable: z.string().trim().min(1).max(1000),
              acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
              taskType: z.enum(['content', 'research', 'general', 'compliance']).optional(),
              priority: TaskPrioritySchema.optional(),
              expectedOutputs: z
                .array(
                  z
                    .object({
                      key: z.string().trim().min(1).max(80),
                      kind: z.enum(['document', 'text']),
                      label: z.string().trim().min(1).max(120).optional(),
                      required: z.boolean().optional()
                    })
                    .strict()
                )
                .min(1)
                .max(8),
              skuId: z.string().min(1).nullable().optional(),
              accountTrackId: z.string().min(1).nullable().optional(),
              objectiveId: z.string().min(1).nullable().optional(),
              contributesTo: z.string().min(1).nullable().optional()
            })
            .strict()
            .optional(),
          instruction: z.string().min(1).max(4000),
          temporaryRuntimeId: RuntimeProviderIdSchema.optional(),
          independentInquiry: z.boolean().optional(),
          retryOfTurnId: z.string().trim().min(1).max(200).optional(),
          expectedResult: z.string().min(1).max(4000),
          replyToConversation: z.boolean().optional()
        })
        .strict()
        .superRefine((val, ctx) => {
          if (val.taskDraft) {
            if (val.taskId || val.retryOfTurnId || val.independentInquiry || val.temporaryRuntimeId) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'taskDraft 不能与 taskId / retryOfTurnId / independentInquiry / temporaryRuntimeId 同时使用'
              })
            }
          }
        })
    })
    .strict(),
  z
    .object({
      kind: z.literal('pause_member_work'),
      payload: z
        .object({
          memberId: z.string().min(1),
          taskId: z.string().min(1).nullable().optional(),
          turnId: z.string().min(1).nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('start_member_work'),
      payload: z
        .object({
          memberId: z.string().min(1),
          taskId: z.string().min(1).nullable().optional(),
          turnId: z.string().min(1).nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('continue_member_work'),
      payload: z
        .object({
          memberId: z.string().min(1),
          taskId: z.string().min(1).nullable().optional(),
          turnId: z.string().min(1).nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('reassign_task'),
      payload: z
        .object({
          taskId: z.string().min(1),
          toMemberId: z.string().min(1),
          reason: z.string().min(1),
          handoffNote: z.string().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('cancel_task'),
      payload: z
        .object({
          taskId: z.string().min(1),
          reason: z.string().min(1)
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('link_work_order_task'),
      payload: z
        .object({
          orderId: z.string().min(1),
          taskId: z.string().min(1),
          purpose: z.enum(['direct', 'support', 'exploration']),
          criterionIds: z.array(z.string().min(1)).optional(),
          supports: z.array(z.string().min(1)).optional(),
          purposeNote: z.string().optional(),
          question: z.string().nullable().optional(),
          stopCondition: z.string().nullable().optional(),
          reviewAt: z.string().nullable().optional(),
          resourceLimit: z.string().nullable().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('record_metrics'),
      payload: z
        .object({
          csvText: z.string().optional(),
          fileName: z.string().optional(),
          timezone: z.string().optional(),
          observation: z.record(z.unknown()).optional(),
          rows: z.array(z.record(z.unknown())).optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('answer_member_question'),
      payload: z.object({ questionId: z.string().min(1), answer: z.string().min(1) }).strict()
    })
    .strict(),
  z
    .object({
      kind: z.literal('send_member_note'),
      payload: z
        .object({
          memberId: z.string().min(1),
          text: z.string().min(1).max(2000),
          deliver: z.enum(['steer', 'next_turn']),
          turnId: z.string().min(1).optional()
        })
        .strict()
    })
    .strict()
]) as unknown as z.ZodType<ManagerAction>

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
 * 模型原始回合输出：claims 先按 unknown[] 接收，再逐条校验成 ManagerNumberClaim；
 * actions 同样在信封层只按数组接收，逐个解析成 ManagerActionProposal（spec 5.1）。
 *
 * 真实 Runtime 会把数字写成 "1200 元" 之类的描述字符串；这类单条数字声明应被逐条拒绝并
 * 标注，不能因为 claims[0].value 不是 number 就把整条回复（包括合法的 reply/actions）丢掉。
 * 一个动作参数不合格也只拒绝它自己，不再让整回合解析失败（spec 5.1 / 5.3）。
 * reply 改为可缺省：没有结论的回合可以不写这个键（spec 5.1）。动作参数本身仍 .strict()。
 */
export interface ManagerTurnWire {
  reply?: string | null
  actions?: unknown[]
  reads?: ManagerReadCall[]
  questions?: string[]
  claims?: unknown[]
}

export const ManagerReadCallSchema: z.ZodType<ManagerReadCall> = z
  .object({
    callId: z.string().min(1),
    tool: z.enum(MANAGER_READ_TOOL_IDS),
    input: z.record(z.unknown())
  })
  .strict()

export const ManagerTurnWireSchema: z.ZodType<ManagerTurnWire> = z.object({
  reply: z.string().nullish(),
  actions: z.array(z.unknown()).optional(),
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

function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
    return path + ': ' + issue.message
  }).join('；') || '不符合契约格式'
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
      reason: '动作格式不符合契约：' + formatZodIssues(parsed.error)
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
      reason: '动作提案不符合契约：' + formatZodIssues(parsed.error)
    }
  }
  return { ok: true, value: parsed.data }
}

/** 信封层被单独拒绝的动作提案（spec 5.1：一个不合格只拒绝它自己） */
export interface ManagerRejectedActionProposal {
  /** actions 数组里的位置，便于模型与回执对上是哪一个 */
  index: number
  /** 原始提案里能读到的 actionId；读不到时用序号占位，保证回执仍有稳定标识 */
  actionId: string
  code: ManagerErrorCode
  reason: string
}

export type ManagerTurnParseResult =
  | { ok: true; value: ManagerTurn; rejectedActions: ManagerRejectedActionProposal[] }
  | { ok: false; code: ManagerErrorCode; reason: string }

/**
 * 校验一次管理回合输出。顶层信封照旧整份校验（读不了才算整次调用失败，走 5.3 的修复）；
 * actions 逐个解析：合格的往下走，不合格的只拒绝它自己，拒绝原因进回执与下一轮历史。
 */
export function parseManagerTurn(input: unknown): ManagerTurnParseResult {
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
      reason: '管理回合输出不符合契约：' + formatZodIssues(parsed.error)
    }
  }
  const wire = parsed.data
  const rejectedActions: ManagerRejectedActionProposal[] = []
  const acceptedActions: ManagerActionProposal[] = []
  const rawActions = Array.isArray(wire.actions) ? wire.actions : []
  rawActions.forEach((proposal, index) => {
    const parsedProposal = parseManagerActionProposal(proposal)
    if (parsedProposal.ok) {
      acceptedActions.push(parsedProposal.value)
      return
    }
    rejectedActions.push({
      index,
      actionId: actionIdOfRaw(proposal) || `#${index + 1}`,
      code: parsedProposal.code,
      reason: parsedProposal.reason
    })
  })
  const claims = wire.claims === undefined ? undefined : wire.claims.map(normalizeRawNumberClaim)
  return {
    ok: true,
    rejectedActions,
    value: {
      reply: wire.reply ?? null,
      ...(acceptedActions.length > 0 ? { actions: acceptedActions } : {}),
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

export interface ManagerActionRecorded {
  envelope: ManagerActionEnvelope
  receipt: ManagerActionReceipt
}

export interface ManagerActionHost {
  /** 授权判定；通常由 manager-policy.authorizeManagerAction 提供 */
  authorize(envelope: ManagerActionEnvelope): ManagerAuthorizationDecision
  /** 读取 targetRef 所属项目 id；不存在返回 null */
  resolveTargetProjectId(targetRef: string, action: ManagerAction): string | null
  /** 读取宿主注入的当前状态版本；不存在/无法读取返回 null（任务用状态摘要，计划用持久版本计数） */
  resolveCurrentVersion(targetRef: string, action: ManagerAction): number | null
  /** 按当前项目与 actionId 读取首次已应用的 envelope 和原回执；不存在返回 null */
  findActionRecord(actionId: string): ManagerActionRecorded | null
  /** 依赖是否已完成；缺省按当前项目与 actionId 是否有已应用记录判断 */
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
  | { ok: true; envelope: ManagerActionEnvelope; replayReceipt?: ManagerActionReceipt }
  | { ok: false; code: ManagerErrorCode; reason: string }

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableJsonValue(value[key])])
  )
}

function normalizedEnvelopeJson(envelope: ManagerActionEnvelope): string {
  const parsed = parseManagerActionProposal(envelope)
  const normalized = parsed.ok
    ? bindManagerActionProposal(envelope.projectId, parsed.value)
    : envelope
  return JSON.stringify(stableJsonValue(normalized))
}

/**
 * 重投判定唯一入口：同项目、同 actionId 且规范化 envelope 相同则返回首次原回执；
 * 内容不同返回 conflict。没有已应用记录时返回 null。对象字段顺序不影响判定。
 */
export function managerActionReplayReceipt(
  envelope: ManagerActionEnvelope,
  recorded: ManagerActionRecorded | null
): ManagerActionReceipt | null {
  if (!recorded) return null
  if (normalizedEnvelopeJson(envelope) === normalizedEnvelopeJson(recorded.envelope)) {
    return recorded.receipt
  }
  return {
    actionId: envelope.actionId,
    status: 'conflict',
    reason:
      'actionId 内容冲突：动作 ' + envelope.actionId +
      ' 已以不同内容应用过；请使用新的 actionId，首次账本保持不变（' +
      MANAGER_ERROR_CODES.ACTION_DUPLICATE + '）'
  }
}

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

  const envelope = bindManagerActionProposal(normalizedProjectId, proposal)
  const replayReceipt = managerActionReplayReceipt(envelope, host.findActionRecord(envelope.actionId))
  if (replayReceipt) return { ok: true, envelope, replayReceipt }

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
  const dependencyDone = host.isDependencySatisfied ?? ((actionId) => host.findActionRecord(actionId) !== null)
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
 * 状态语义：applied / approval_required / rejected / conflict（版本过期或 actionId 内容冲突）。
 * 同内容重投返回首次保存的原回执；异内容重投不覆盖首次账本。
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
  if (validated.replayReceipt) return validated.replayReceipt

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
