import type { AgentDriverEvent } from '../driver-events'

/**
 * Codex app-server 的协议消息与条目类型（JSON-RPC 2.0 over stdio，一行一条）。
 *
 * 字段名以 `codex app-server generate-json-schema` 导出的 0.175.0 稳定定义为准
 * （ClientRequest / ServerRequest / ServerNotification 及 v2 目录下的 Params/Response）；
 * 这里只声明驱动用到的部分，其余字段在解析时按 unknown 宽松处理。
 */

export interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

/** 服务器 → 客户端的请求里，本驱动会转成权限事件（或按协议回应拒绝）的那部分 */
export const CODEX_APPROVAL_METHODS = [
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request'
] as const

export type CodexApprovalMethod = (typeof CODEX_APPROVAL_METHODS)[number]

/**
 * thread 条目（item/started、item/completed 里的 item）。
 * 完整定义见导出的 ThreadItem：每种 type 各有专属字段，这里只列驱动要读的。
 */
export interface CodexThreadItem {
  type: string
  id?: unknown
  /** agentMessage / plan 的完整文字 */
  text?: unknown
  /** 原生 outputSchema 结果；不同协议版本也可能使用 camelCase */
  structured_output?: unknown
  structuredOutput?: unknown
  /** reasoning 的摘要（本机实测常常是空的）与原文 */
  summary?: unknown
  content?: unknown
  /** commandExecution */
  command?: unknown
  /** fileChange：路径 → 变更的映射 */
  changes?: unknown
  /** mcpToolCall / dynamicToolCall 的工具名与入参 */
  tool?: unknown
  arguments?: unknown
  result?: unknown
  /** commandExecution 的聚合输出 */
  aggregatedOutput?: unknown
  /** webSearch */
  query?: unknown
  [key: string]: unknown
}

/** 会出工具事件（只展示用）的条目类型 */
export const CODEX_TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'webSearch',
  'dynamicToolCall',
  'imageGeneration'
])

/** thread/tokenUsage/updated 里的 tokenUsage：last 是本回合，total 是线程累计 */
export interface CodexTokenUsage {
  last?: CodexTokenCount | null
  total?: CodexTokenCount | null
  modelContextWindow?: unknown
  [key: string]: unknown
}

export interface CodexTokenCount {
  inputTokens?: unknown
  cachedInputTokens?: unknown
  outputTokens?: unknown
  reasoningOutputTokens?: unknown
  totalTokens?: unknown
  [key: string]: unknown
}

/** turn/plan/updated 里的计划步骤 */
export interface CodexTurnPlanStep {
  step?: unknown
  status?: unknown
  [key: string]: unknown
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** 把条目映射成只展示用的工具事件；不是工具类条目时返回 null */
export function toolEventOfItem(item: CodexThreadItem): AgentDriverEvent | null {
  if (!CODEX_TOOL_ITEM_TYPES.has(item.type)) return null
  const id = asString(item.id)
  if (!id) return null
  const event: AgentDriverEvent & { type: 'tool' } = { type: 'tool', id, kind: item.type }
  const title = toolTitleOfItem(item)
  if (title) event.title = title
  const status = asString(item.status)
  if (status) event.status = status
  const input = toolInputOfItem(item)
  if (input !== undefined) event.input = input
  const output = toolOutputOfItem(item)
  if (output !== undefined) event.output = output
  return event
}

function toolTitleOfItem(item: CodexThreadItem): string | null {
  switch (item.type) {
    case 'commandExecution':
      return asString(item.command)?.trim() || '命令执行'
    case 'fileChange': {
      // changes 是「路径 → 变更」的映射，取路径列表当标题
      const changes = asRecord(item.changes)
      const paths = changes ? Object.keys(changes) : []
      return paths.length > 0 ? paths.join(', ') : '文件修改'
    }
    case 'mcpToolCall':
      return asString(item.tool) || 'MCP 工具调用'
    case 'dynamicToolCall':
      return asString(item.tool) || '动态工具调用'
    case 'webSearch':
      return asString(item.query) || '网页搜索'
    case 'imageGeneration':
      return '图片生成'
    default:
      return null
  }
}

function toolInputOfItem(item: CodexThreadItem): unknown {
  switch (item.type) {
    case 'commandExecution':
      return item.command
    case 'fileChange':
      return item.changes
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return item.arguments
    case 'webSearch':
      return item.query
    default:
      return undefined
  }
}

function toolOutputOfItem(item: CodexThreadItem): unknown {
  switch (item.type) {
    case 'commandExecution':
      return item.aggregatedOutput
    case 'mcpToolCall':
      return item.result
    case 'dynamicToolCall':
      return item.result
    default:
      return undefined
  }
}
