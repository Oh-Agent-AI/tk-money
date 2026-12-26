import { z } from 'zod'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import type { AdeMcpToolDefinition } from './ade-mcp-credentials'
import type { ContextIndexKind } from '../search/context-index'
import type { ContextSearchResult } from '../search/context-query'

// ==================== 会话上下文检索的两个管家级只读工具（规格 V0.3 §6.4 / §6.5） ====================
//
// ade_context_search：在当前项目的记忆、群消息、管家对话、工作简报、任务交接与团队记忆
// 摘要里做中文分词全文检索；ade_context_read：按检索结果取回正文与来源信息。
// 可见面与执行走管家级工具的同一套闸（surface === 'bot' + 执行器登记，见 bot-tools.ts）。
// 工具说明里写明「这只是检索所得，不是全部记录」；回执上限：搜索 6,000 字符、取回 8,000 字符，
// 都在 DSH 工具结果裁剪阈值（8,192 字符）以内。

export type AdeContextToolName = 'ade_context_search' | 'ade_context_read'

export function isAdeContextToolName(name: string): name is AdeContextToolName {
  return name === 'ade_context_search' || name === 'ade_context_read'
}

/** 搜索回执的 JSON 字符上限（§6.4；给信封留出 tool/requestId 的余量） */
export const CONTEXT_SEARCH_RECEIPT_CHARS = 5_800
/** 取回回执的 JSON 字符上限（正文页 8,000 字以内，这里再兜一道信封总额） */
export const CONTEXT_READ_RECEIPT_CHARS = 7_800

export const AdeContextSearchArgsSchema = z
  .object({
    query: z
      .string({
        required_error: '缺少 query：工具调用必须带 query 参数',
        invalid_type_error: 'query 必须是字符串'
      })
      .trim()
      .min(1, 'query 不能为空或纯空白')
      .max(200, 'query 最长 200 字'),
    kinds: z
      .array(z.enum(['memory', 'team_message', 'bot_message', 'brief', 'handoff', 'digest']))
      .optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    taskId: z.string().optional(),
    memberId: z.string().optional(),
    approvedOnly: z.boolean().optional(),
    sort: z.enum(['relevance', 'time']).optional(),
    limit: z.number().int().min(1).max(20).optional(),
    offset: z.number().int().min(0).max(200).optional()
  })
  .strict()

export const AdeContextReadArgsSchema = z
  .object({
    kind: z.enum(['memory', 'team_message', 'bot_message', 'brief', 'handoff', 'digest']),
    refId: z
      .string({
        required_error: '缺少 refId：取回必须带 ade_context_search 结果里的记录 id',
        invalid_type_error: 'refId 必须是字符串'
      })
      .trim()
      .min(1, 'refId 不能为空'),
    offset: z.number().int().min(0).optional()
  })
  .strict()

const CONTEXT_TOOL_ARGS_HINTS: Record<AdeContextToolName, string> = {
  ade_context_search:
    'query 必填（1–200 字，中文按词切，支持英文型号与文件名）；kinds/since/until/taskId/memberId/approvedOnly/sort/limit/offset 都可省略。按 problems 修正后重新调用即可。',
  ade_context_read:
    '必须带 kind（六个种类之一）与 refId（ade_context_search 结果里的记录 id）；offset 省略从头读。按 problems 修正后重新调用即可。'
}

export interface AdeContextToolArgsProblem {
  path: string
  message: string
}

export type AdeContextToolArgsValidation =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; problems: AdeContextToolArgsProblem[]; hint: string }

/** 逐个校验两个检索工具的参数；问题清单与 hint 都是写给模型看的。 */
export function validateAdeContextToolArgs(
  name: string,
  args: Record<string, unknown>
): AdeContextToolArgsValidation {
  if (!isAdeContextToolName(name)) {
    return {
      ok: false,
      problems: [{ path: '', message: '不是会话上下文检索工具：' + name }],
      hint: '请改为调用 tools/list 里列出的工具。'
    }
  }
  const parsed = name === 'ade_context_search'
    ? AdeContextSearchArgsSchema.safeParse(args)
    : AdeContextReadArgsSchema.safeParse(args)
  if (parsed.success) {
    return { ok: true, args: parsed.data as Record<string, unknown> }
  }
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message
    })),
    hint: CONTEXT_TOOL_ARGS_HINTS[name]
  }
}

/** 两个工具的定义；由 bot-tools.ts 并入 ADE_BOT_TOOL_DEFINITIONS（工具面、指纹、提示词同源） */
export const ADE_CONTEXT_TOOL_DEFINITIONS: readonly AdeMcpToolDefinition[] = [
  {
    name: 'ade_context_search',
    action: ADE_MCP_ACTIONS.botContextSearch,
    description:
      '在当前项目的记忆、群消息、管家对话、工作简报、任务交接与团队记忆摘要里做全文检索（中文按词、支持英文型号与文件名）。返回匹配方式（全部词命中 / 任一词命中）、总数与每条的摘录。这只是检索所得，不是全部记录；查不全就换词再查，或按时间翻（sort=time）。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词，1–200 字；多个词用空格分隔，默认要求全部命中' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['memory', 'team_message', 'bot_message', 'brief', 'handoff', 'digest'] },
          description: '限定种类：memory 记忆 / team_message 群消息 / bot_message 管家对话 / brief 工作简报 / handoff 任务交接 / digest 团队记忆摘要'
        },
        since: { type: 'string', description: '只搜这个时间（ISO）之后的记录' },
        until: { type: 'string', description: '只搜这个时间（ISO）之前的记录' },
        taskId: { type: 'string', description: '只搜挂在这个任务下的记录' },
        memberId: { type: 'string', description: '只搜这个成员相关的记录' },
        approvedOnly: { type: 'boolean', description: '只搜已确认的复盘记忆' },
        sort: { type: 'string', enum: ['relevance', 'time'], description: '排序：relevance 相关度（默认）/ time 时间' },
        limit: { type: 'integer', description: '每页条数，1–20，默认 10' },
        offset: { type: 'integer', description: '翻页起点，0–200，默认 0' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_context_read',
    action: ADE_MCP_ACTIONS.botContextRead,
    description:
      '按 ade_context_search 给出的种类与记录 id 取回正文与来源信息（作者、时间、任务、来源、批准状态、状态）。每次最多 8,000 字，超出给 nextOffset，把 offset 传回来继续读。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['memory', 'team_message', 'bot_message', 'brief', 'handoff', 'digest'],
          description: '记录种类（ade_context_search 结果里的 kind）'
        },
        refId: { type: 'string', description: '记录 id（ade_context_search 结果里的 refId）' },
        offset: { type: 'integer', description: '上一次返回的 nextOffset；省略从头读' }
      },
      required: ['kind', 'refId'],
      additionalProperties: false
    }
  }
]

// ==================== 结果口径与回执上限 ====================

export interface AdeContextSearchOutcome {
  status: 'searched'
  matched: ContextSearchResult['matched']
  total: number
  hasMore: boolean
  items: ContextSearchResult['items']
  /** 因回执字符上限被裁掉条数时置 true（hasMore 同时置真），模型据此翻页 */
  truncatedByLimit?: boolean
  note?: string
}

export interface AdeContextReadOutcome {
  status: 'found' | 'not_found'
  reason?: string
  kind?: string
  refId?: string
  author?: string
  at?: string
  taskId?: string | null
  source?: string
  approvalStatus?: string | null
  recordStatus?: string | null
  text?: string
  offset?: number
  nextOffset?: number | null
  totalChars?: number
  approvedRetro?: boolean
  pendingConfirmation?: boolean
  note?: string
}

/**
 * 搜索回执裁剪：条数从尾部往回丢，直到 JSON 不超过上限字符；丢过就把 hasMore 置真。
 * 上限之内不改动任何字段——摘要与得分原样保留。
 */
export function capContextSearchOutcome(result: ContextSearchResult): AdeContextSearchOutcome {
  const outcome: AdeContextSearchOutcome = {
    status: 'searched',
    matched: result.matched,
    total: result.total,
    hasMore: result.hasMore,
    items: result.items
  }
  let dropped = 0
  while (JSON.stringify(outcome).length > CONTEXT_SEARCH_RECEIPT_CHARS && outcome.items.length > 1) {
    outcome.items = outcome.items.slice(0, -1)
    dropped += 1
  }
  if (dropped > 0) {
    outcome.hasMore = true
    outcome.truncatedByLimit = true
    outcome.note = `回执超过字符上限，已从尾部裁掉 ${dropped} 条；用 offset 翻页看其余命中。`
  }
  return outcome
}

/**
 * 取回回执裁剪：正文放不下时按字（码点）二分，留得下多少留多少，nextOffset 接在留下的字后面。
 * 取回的分页本来就按字计（查询层），这里不能用对半砍：一页 8,000 字的正文对半砍只剩 4,000，
 * 长记录要翻一倍的页数。
 */
export function capContextReadOutcome(outcome: AdeContextReadOutcome): AdeContextReadOutcome {
  if (outcome.status !== 'found' || !outcome.text) return outcome
  const fits = (text: string): boolean =>
    JSON.stringify({ ...outcome, text }).length <= CONTEXT_READ_RECEIPT_CHARS
  if (fits(outcome.text)) return outcome
  const chars = Array.from(outcome.text)
  // 空串按定义放得下；万一信封自己就超限（正常到不了），不动 nextOffset，免得调用方原地打转
  if (!fits('')) return outcome
  let low = 0
  let high = chars.length
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (fits(chars.slice(0, mid).join(''))) low = mid
    else high = mid
  }
  return {
    ...outcome,
    text: chars.slice(0, low).join(''),
    nextOffset: (outcome.offset ?? 0) + low,
    note: '正文因回执字符上限被截短；按 nextOffset 继续读。'
  }
}

export type { ContextIndexKind }
