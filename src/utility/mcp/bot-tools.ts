import { z } from 'zod'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import type { AdeMcpToolDefinition, AdeMcpToolName } from './ade-mcp-credentials'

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
