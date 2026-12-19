import { z } from 'zod'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import type { AdeMcpToolDefinition, AdeMcpToolName } from './ade-mcp-credentials'
import type { ItemRunState, RunStatus, WorkflowBatchStatus } from '../executor/workflow-host'

// ==================== 管家级工具（spec 管家动作化 §6.1 / §7.1 / §7.4） ====================
//
// 第一批管家级工具：定义（给模型看的 description 与 JSON Schema）、参数 zod schema
// 和执行器接口。工具调用是「模型提出动作」：定目标只出计划预览（CEO 确认之后才创建
// 任务），暂停 / 继续 / 进展报告沿用宿主现有路径；本文件不含任何业务状态判断。

export const ADE_BOT_TOOL_NAMES = [
  'ade_goal_propose',
  'ade_status_report',
  'ade_execution_pause',
  'ade_execution_resume',
  'ade_project_read'
] as const

export type AdeBotToolName = (typeof ADE_BOT_TOOL_NAMES)[number]

/** 管家对话里可见的只读任务级工具（spec §7.4）；写类的三个不进管家对话 */
export const ADE_BOT_VISIBLE_TASK_TOOLS: readonly AdeMcpToolName[] = [
  'ade_work_order_read',
  'ade_artifact_read',
  'ade_workspace_read'
]

/** 管家对话里不可见、调用即拒绝的写类任务级工具（spec §7.4） */
export const ADE_BOT_EXCLUDED_TASK_TOOLS: readonly string[] = [
  'ade_workspace_write',
  'ade_delivery_submit',
  'ade_browser_research'
]

export function isAdeBotToolName(name: string): name is AdeBotToolName {
  return (ADE_BOT_TOOL_NAMES as readonly string[]).includes(name)
}

// ==================== Workflow 管家工具（V1.5-05C：宿主入口的四个操作） ====================
//
// 状态 / 取消 / 决定 / 重试四个工具，全部经 executor/workflow-host.ts 的登记处操作
// 本项目唯一的协调器实例。它们与上面五个管家级工具同一套样式（定义、参数 schema、
// 校验与分派、宿主执行器），但这一轮**不**并入 ADE_BOT_TOOL_DEFINITIONS：
// 生产里协调器还没有任何调用方（Kit 来源是待用户决定的约定），工具面一变，
// 会话适配器指纹就跟着变，已验证的会话要全部重新握手。登记处与执行器先就位，
// MCP 面的登记（ADE_BOT_TOOL_DEFINITIONS / ADE_MCP_ACTIONS / 标签表 / 授权规则）
// 留到 Loop 启动入口一起接。

export const ADE_BOT_WORKFLOW_TOOL_NAMES = [
  'ade_workflow_status',
  'ade_workflow_cancel',
  'ade_workflow_decision',
  'ade_workflow_retry'
] as const

export type AdeBotWorkflowToolName = (typeof ADE_BOT_WORKFLOW_TOOL_NAMES)[number]

export function isAdeBotWorkflowToolName(name: string): name is AdeBotWorkflowToolName {
  return (ADE_BOT_WORKFLOW_TOOL_NAMES as readonly string[]).includes(name)
}

/** 非空字符串参数：空白与空串都算没给（runId / requestId 是要精确查找的键）。 */
const nonEmpty = (label: string) =>
  z
    .string({
      required_error: `缺少 ${label}：工具调用必须带 ${label} 参数`,
      invalid_type_error: `${label} 必须是字符串`
    })
    .trim()
    .min(1, `${label} 不能为空或纯空白`)

export const AdeWorkflowStatusArgsSchema = z
  .object({
    runId: nonEmpty('runId').optional(),
    requestId: nonEmpty('requestId').optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Boolean(value.runId) === Boolean(value.requestId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'runId 与 requestId 必须二选一：要么按运行标识查，要么按项目内的请求标识查'
      })
    }
  })

export const AdeWorkflowCancelArgsSchema = z.object({ runId: nonEmpty('runId') }).strict()

export const AdeWorkflowDecisionArgsSchema = z
  .object({
    runId: nonEmpty('runId'),
    itemId: nonEmpty('itemId'),
    action: nonEmpty('action'),
    digest: nonEmpty('digest'),
    note: nonEmpty('note')
  })
  .strict()

export const AdeWorkflowRetryArgsSchema = z
  .object({ runId: nonEmpty('runId'), itemId: nonEmpty('itemId') })
  .strict()

const ADE_BOT_WORKFLOW_TOOL_ARGS_SCHEMAS: Record<AdeBotWorkflowToolName, z.ZodType<unknown>> = {
  ade_workflow_status: AdeWorkflowStatusArgsSchema,
  ade_workflow_cancel: AdeWorkflowCancelArgsSchema,
  ade_workflow_decision: AdeWorkflowDecisionArgsSchema,
  ade_workflow_retry: AdeWorkflowRetryArgsSchema
}

const ADE_BOT_WORKFLOW_TOOL_ARGS_HINTS: Record<AdeBotWorkflowToolName, string> = {
  ade_workflow_status:
    'runId 与 requestId 二选一（都是字符串，不能为空）：runId 按运行标识精确查，requestId 按当前项目内的请求标识查；按 problems 修正后重新调用即可。',
  ade_workflow_cancel:
    '必须带 runId（字符串，不能为空）；按 problems 修正后重新调用即可。',
  ade_workflow_decision:
    '必须带 runId、itemId、action、digest、note 五个字符串：action 与 digest 要用状态查询里给出的待审信息原样转达，note 写明是谁、为什么做出这个决定；按 problems 修正后重新调用即可。',
  ade_workflow_retry:
    '必须带 runId 与 itemId 两个字符串；只有失败的条目可以重试；按 problems 修正后重新调用即可。'
}

export interface AdeBotToolArgsProblem {
  path: string
  message: string
}

export type AdeBotWorkflowToolArgsValidation =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; problems: AdeBotToolArgsProblem[]; hint: string }

/** 逐个校验 Workflow 工具的参数；返回的问题清单与 hint 都是写给模型看的。 */
export function validateAdeBotWorkflowToolArgs(
  name: string,
  args: Record<string, unknown>
): AdeBotWorkflowToolArgsValidation {
  if (!isAdeBotWorkflowToolName(name)) {
    return {
      ok: false,
      problems: [{ path: '', message: '不是 Workflow 管家工具：' + name }],
      hint: '请改为调用 tools/list 里列出的工具。'
    }
  }
  const parsed = ADE_BOT_WORKFLOW_TOOL_ARGS_SCHEMAS[name].safeParse(args)
  if (parsed.success) {
    return { ok: true, args: parsed.data as Record<string, unknown> }
  }
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message
    })),
    hint: ADE_BOT_WORKFLOW_TOOL_ARGS_HINTS[name]
  }
}

/**
 * Workflow 管家工具的动作 id：跟随管家级工具的 mcp.ade.bot.* 前缀。它们尚未登记进
 * shared/execution-authorization.ts 的 ADE_MCP_ACTIONS 与交互式授权规则——那一步与
 * MCP 工具面的登记一起做（见本文件开头的说明）。
 */
export const ADE_BOT_WORKFLOW_ACTIONS = {
  botWorkflowStatus: 'mcp.ade.bot.workflow.status',
  botWorkflowCancel: 'mcp.ade.bot.workflow.cancel',
  botWorkflowDecision: 'mcp.ade.bot.workflow.decision',
  botWorkflowRetry: 'mcp.ade.bot.workflow.retry'
} as const

/**
 * Workflow 管家工具定义（与管家级工具同一张表结构）。字段结构对齐 AdeMcpToolDefinition，
 * 但 name 用自己的字面量联合：这一轮工具尚未登记进 ade-mcp-credentials 的工具面
 * （见本文件开头的说明），不借用任务级工具的 name 联合类型。
 */
export interface AdeBotWorkflowToolDefinition {
  name: AdeBotWorkflowToolName
  action: string
  description: string
  inputSchema: Record<string, unknown>
}

export const ADE_BOT_WORKFLOW_TOOL_DEFINITIONS: readonly AdeBotWorkflowToolDefinition[] = [
  {
    name: 'ade_workflow_status',
    action: ADE_BOT_WORKFLOW_ACTIONS.botWorkflowStatus,
    description:
      '查询本项目中一次 Workflow 运行的状态：按 runId 或项目内 requestId。批次状态如实区分「取消中（还有在途调用）」与「已取消」；库里的投影会写明未决调用与推进次数未知。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行标识（与 requestId 二选一）' },
        requestId: { type: 'string', description: '项目内的请求标识（与 runId 二选一）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ade_workflow_cancel',
    action: ADE_BOT_WORKFLOW_ACTIONS.botWorkflowCancel,
    description:
      '取消本项目中一次 Workflow 运行（按 runId）：控制意图，先落取消意图再停在途调用，不需要人工审批。返回的批次状态如实带回——「取消中」表示还有在途调用，尚未停止。',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: '要取消的运行标识' } },
      required: ['runId'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_workflow_decision',
    action: ADE_BOT_WORKFLOW_ACTIONS.botWorkflowDecision,
    description:
      '把人已经做出的审批决定转达给一次 Workflow 运行：runId、itemId、action、digest（状态查询里给出的候选摘要）与决定人说明。工具只转达，不代替人做决定；候选摘要过期、没有待审停靠点或运行已取消时会原样拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行标识' },
        itemId: { type: 'string', description: '等待决定的条目标识' },
        action: { type: 'string', description: '人做出的动作（如 approve / reject），原样转达' },
        digest: { type: 'string', description: '决定所指向的候选摘要，与状态查询里给出的一致' },
        note: { type: 'string', description: '决定人说明：谁、为什么做出这个决定' }
      },
      required: ['runId', 'itemId', 'action', 'digest', 'note'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_workflow_retry',
    action: ADE_BOT_WORKFLOW_ACTIONS.botWorkflowRetry,
    description:
      '重试本项目中一次 Workflow 运行里失败的条目（按 runId 与 itemId）。重试会重新派发付费调用（模型或工具调用），费用按项目授权照常预占与记账；已取消的运行与非失败条目都会被原样拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行标识' },
        itemId: { type: 'string', description: '要重试的条目标识（必须处于失败状态）' }
      },
      required: ['runId', 'itemId'],
      additionalProperties: false
    }
  }
]

// ==================== Workflow 工具的结果口径 ====================

/** 单个条目的状态视图：协调器的字段原样透出；unresolvedCalls / drives 为 null 是未知，不是没有。 */
export interface AdeWorkflowItemView {
  readonly itemId: string
  readonly state: ItemRunState
  /** 未决调用的 operationKey；null 表示这份状态看不到回执账本（库里的投影）。 */
  readonly unresolvedCalls: readonly string[] | null
  /** 条目线程被推进的次数；null 的含义同 unresolvedCalls。 */
  readonly drives: number | null
  readonly error?: string
  readonly gaps?: readonly string[]
  readonly pendingReview?: {
    readonly stepId: string
    readonly actions: readonly string[]
    readonly candidateDigest: string
    readonly revision: number
  }
}

export type AdeWorkflowStatusOutcome =
  | {
      status: 'found'
      runId: string
      requestId: string
      kitId: string
      kitVersion: string
      revision: number
      batchStatus: WorkflowBatchStatus
      /** memory：实时状态；stored：库里的投影，未决调用与推进次数未知。 */
      source: RunStatus['source']
      cancelled: boolean
      /** 给模型看的如实汇总：投影写明未知，取消中写明还有在途调用。 */
      summary: string
      /** 停在审批时等谁决定：条目、待审步骤、候选摘要。 */
      waitingOn: readonly AdeWorkflowItemView[]
      items: readonly AdeWorkflowItemView[]
    }
  | { status: 'error'; reason: string }

export type AdeWorkflowCancelOutcome =
  | {
      status: 'cancel_requested'
      runId: string
      batchStatus: WorkflowBatchStatus
      cancelled: boolean
      /** cancelling 时明确说还没停。 */
      summary: string
    }
  | { status: 'error'; reason: string }

export type AdeWorkflowDecisionOutcome =
  | { status: 'accepted'; runId: string; itemId: string; batchStatus: WorkflowBatchStatus; summary: string }
  | { status: 'duplicate'; runId: string; itemId: string; summary: string }
  | {
      status: 'rejected'
      runId: string
      itemId: string
      reason: 'no_pending_review' | 'stale_candidate' | 'run_cancelled'
      summary: string
    }
  | { status: 'error'; reason: string }

export type AdeWorkflowRetryOutcome =
  | {
      status: 'retry_started'
      runId: string
      itemId: string
      itemState: ItemRunState
      batchStatus: WorkflowBatchStatus
      /** 重试会重新派发付费调用；这里如实说明。 */
      summary: string
    }
  | { status: 'error'; reason: string }

// ==================== 参数 schema（.strict()：多余的键算不合格） ====================

export const AdeGoalProposeArgsSchema = z
  .object({
    goalText: z
      .string({
        required_error: '缺少 goalText：工具调用必须带 goalText 参数',
        invalid_type_error: 'goalText 必须是字符串'
      })
      .trim()
      .min(1, 'goalText 需要一句可执行的目标描述，不能为空或纯空白')
  })
  .strict()

export const AdeNoArgsSchema = z.object({}).strict()

export type AdeProjectReadSection = 'facts' | 'memory' | 'todos' | 'all'

export const AdeProjectReadArgsSchema = z
  .object({
    section: z
      .enum(['facts', 'memory', 'todos', 'all'], {
        errorMap: () => ({
          message: 'section 只接受 facts / memory / todos / all；不传默认读全部'
        })
      })
      .optional()
  })
  .strict()

const ADE_BOT_TOOL_ARGS_SCHEMAS: Record<AdeBotToolName, z.ZodType<unknown>> = {
  ade_goal_propose: AdeGoalProposeArgsSchema,
  ade_status_report: AdeNoArgsSchema,
  ade_execution_pause: AdeNoArgsSchema,
  ade_execution_resume: AdeNoArgsSchema,
  ade_project_read: AdeProjectReadArgsSchema
}

const ADE_BOT_TOOL_ARGS_HINTS: Record<AdeBotToolName, string> = {
  ade_goal_propose:
    'goalText 需要一句可执行的目标描述，例如「三个月内把 TikTok 主账号做到 1 万粉」。按 problems 修正后重新调用本工具即可；这次拒绝不影响其它工具调用。',
  ade_status_report:
    '本工具没有参数；不要携带任何键，按 problems 修正后重新调用即可。',
  ade_execution_pause:
    '本工具没有参数；不要携带任何键，按 problems 修正后重新调用即可。',
  ade_execution_resume:
    '本工具没有参数；不要携带任何键，按 problems 修正后重新调用即可。',
  ade_project_read:
    'section 只接受 facts / memory / todos / all（可省略，默认 all）；按 problems 修正后重新调用即可。'
}

export interface AdeBotToolArgsProblem {
  path: string
  message: string
}

export type AdeBotToolArgsValidation =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; problems: AdeBotToolArgsProblem[]; hint: string }

/**
 * 逐个校验管家级工具的参数。参数不合格只拒绝这一次调用：返回的问题清单和 hint
 * 都是写给模型看的、能照着改的话；调用方把它作为 isError 结果返回即可。
 */
export function validateAdeBotToolArgs(
  name: string,
  args: Record<string, unknown>
): AdeBotToolArgsValidation {
  if (!isAdeBotToolName(name)) {
    return { ok: false, problems: [{ path: '', message: '不是管家级工具：' + name }], hint: '请改为调用 tools/list 里列出的工具。' }
  }
  const parsed = ADE_BOT_TOOL_ARGS_SCHEMAS[name].safeParse(args)
  if (parsed.success) {
    return { ok: true, args: parsed.data as Record<string, unknown> }
  }
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message
    })),
    hint: ADE_BOT_TOOL_ARGS_HINTS[name]
  }
}

// ==================== 定义（tools/list 返回给模型） ====================

/** 第一批管家级工具定义；沿用 ade_ 前缀与任务级工具同一张表的结构。 */
export const ADE_BOT_TOOL_DEFINITIONS: readonly AdeMcpToolDefinition[] = [
  {
    name: 'ade_goal_propose',
    action: ADE_MCP_ACTIONS.botGoalPropose,
    description:
      '向宿主提出一个经营目标：宿主让主 Agent 生成计划预览卡片发给 CEO。只出预览，不创建任务、不花钱；CEO 在卡片上确认之后才开始执行。项目已暂停或正忙（执行中 / 制定计划中）时调用会被挡下并说明原因。',
    inputSchema: {
      type: 'object',
      properties: {
        goalText: { type: 'string', description: '一句可执行的目标描述，原样转达 CEO 的目标' }
      },
      required: ['goalText'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_status_report',
    action: ADE_MCP_ACTIONS.botStatusReport,
    description:
      '让宿主直接把确定性的项目进度报告贴进对话（任务状态分布、待处理事项、待审批、最近执行与花费）。只读，数字全部来自数据库，不经你转述。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'ade_execution_pause',
    action: ADE_MCP_ACTIONS.botExecutionPause,
    description:
      '暂停项目执行：正在运行的任务会被安全取消，对话里会出现带「恢复执行」按钮的提示。已经是暂停状态时返回 unchanged 并说明。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'ade_execution_resume',
    action: ADE_MCP_ACTIONS.botExecutionResume,
    description:
      '恢复项目执行：取消暂停位并继续推进任务。项目没有暂停时返回 unchanged 并说明，不会谎称已恢复。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'ade_project_read',
    action: ADE_MCP_ACTIONS.botProjectRead,
    description:
      '只读当前项目的项目事实（账号、SKU、周期目标）、项目记忆和待办。不做任何修改；recent 对话不包含在内。',
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['facts', 'memory', 'todos', 'all'],
          description: '读取哪一部分：facts 项目事实 / memory 项目记忆 / todos 待办；省略默认 all'
        }
      },
      additionalProperties: false
    }
  }
]

export function adeBotMcpToolDefinition(name: string): AdeMcpToolDefinition | null {
  return ADE_BOT_TOOL_DEFINITIONS.find((tool) => tool.name === name) ?? null
}

// ==================== 执行器接口（bot/tool-handlers.ts 实现） ====================
//
// projectId 由宿主从会话状态绑定后传入，工具参数永远不选择项目身份。

/** 下目标：planning 表示预览已在生成；blocked 表示被项目状态挡下，reason 给 CEO 看的原因 */
export type AdeGoalProposeOutcome =
  | { status: 'planning'; messageId: string | null }
  | { status: 'blocked'; reason: string }

export type AdeStatusReportOutcome = { status: 'sent'; messageId: string }

export type AdeExecutionPauseOutcome =
  | { status: 'paused'; messageId: string }
  | { status: 'unchanged'; reason: string }

export type AdeExecutionResumeOutcome =
  | { status: 'resumed'; messageId: string }
  | { status: 'unchanged'; reason: string }

export type AdeProjectReadOutcome =
  | { status: 'content'; content: string; truncated: boolean }
  | { status: 'error'; reason: string }

export interface AdeBotToolHandlers {
  goalPropose(
    projectId: string,
    args: { goalText: string }
  ): Promise<AdeGoalProposeOutcome> | AdeGoalProposeOutcome
  statusReport(projectId: string): Promise<AdeStatusReportOutcome> | AdeStatusReportOutcome
  executionPause(
    projectId: string
  ): Promise<AdeExecutionPauseOutcome> | AdeExecutionPauseOutcome
  executionResume(
    projectId: string
  ): Promise<AdeExecutionResumeOutcome> | AdeExecutionResumeOutcome
  projectRead(
    projectId: string,
    args: { section?: AdeProjectReadSection }
  ): Promise<AdeProjectReadOutcome> | AdeProjectReadOutcome
  // Workflow 管家工具（V1.5-05C）：全部经 workflow-host 的登记处操作本项目唯一的协调器
  workflowStatus(
    projectId: string,
    args: { runId?: string; requestId?: string }
  ): Promise<AdeWorkflowStatusOutcome> | AdeWorkflowStatusOutcome
  workflowCancel(
    projectId: string,
    args: { runId: string }
  ): Promise<AdeWorkflowCancelOutcome> | AdeWorkflowCancelOutcome
  workflowDecision(
    projectId: string,
    args: { runId: string; itemId: string; action: string; digest: string; note: string }
  ): Promise<AdeWorkflowDecisionOutcome> | AdeWorkflowDecisionOutcome
  workflowRetry(
    projectId: string,
    args: { runId: string; itemId: string }
  ): Promise<AdeWorkflowRetryOutcome> | AdeWorkflowRetryOutcome
}

/**
 * 宿主按工具名分派到执行器；args 已通过 validateAdeBotToolArgs 校验。
 * 结果对象原样序列化进工具结果，不在这里改写成功 / 失败语义。
 */
export async function callAdeBotTool(
  handlers: AdeBotToolHandlers,
  projectId: string,
  name: AdeBotToolName,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case 'ade_goal_propose':
      return handlers.goalPropose(projectId, { goalText: String(args.goalText) })
    case 'ade_status_report':
      return handlers.statusReport(projectId)
    case 'ade_execution_pause':
      return handlers.executionPause(projectId)
    case 'ade_execution_resume':
      return handlers.executionResume(projectId)
    case 'ade_project_read': {
      const section = args.section as AdeProjectReadSection | undefined
      return handlers.projectRead(projectId, section ? { section } : {})
    }
  }
}

/**
 * Workflow 管家工具的分派：与 callAdeBotTool 同一口径（args 已通过
 * validateAdeBotWorkflowToolArgs 校验），结果对象原样序列化进工具结果。
 */
export async function callAdeBotWorkflowTool(
  handlers: AdeBotToolHandlers,
  projectId: string,
  name: AdeBotWorkflowToolName,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case 'ade_workflow_status':
      return handlers.workflowStatus(projectId, {
        ...(typeof args.runId === 'string' ? { runId: args.runId } : {}),
        ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {})
      })
    case 'ade_workflow_cancel':
      return handlers.workflowCancel(projectId, { runId: String(args.runId) })
    case 'ade_workflow_decision':
      return handlers.workflowDecision(projectId, {
        runId: String(args.runId),
        itemId: String(args.itemId),
        action: String(args.action),
        digest: String(args.digest),
        note: String(args.note)
      })
    case 'ade_workflow_retry':
      return handlers.workflowRetry(projectId, {
        runId: String(args.runId),
        itemId: String(args.itemId)
      })
  }
}
