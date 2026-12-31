import { appendFileSync } from 'node:fs'
import { z } from 'zod'
import {
  STRUCTURED_CLI_RAW_OUTPUT_LIMIT,
  StructuredCliJsonError
} from '../runtime/cli-runner'

// ==================== 结构化回合的格式修复（spec 5.3 / 5.4 / 5.5） ====================
//
// 计划预览（planner.ts）已经这样做：第一次不合格，带着不合格项和原输出再调一次。
// 这里把共用的部分抽出来，给解释回合（conversation.ts / turn.ts）和管理回合
// （manager-runtime.ts）用：
// - 把 z.ZodError 与 cli-runner 挂在 error.issues 上的结构化问题整理成统一的 {path, message}；
// - 生成修复提示（同一个 Agent、只改格式、只一次）；
// - 失败文案说出第一处不合格的字段（describeCliFailure 用）；
// - 每个结构化回合在日志里记一行（一次性调用写 run.log，会话回合经 logLine 钩子）。
// 超时、中止、CLI 未安装、进程报错退出都不是格式问题，不由这里修复。

/** 整理后的单条不合格项：path 是给模型与文案看的字段路径，空串表示顶层 */
export interface RepairIssue {
  path: string
  message: string
  /** 原始 issue 的类别（invalid_json / invalid_schema 等），可选 */
  code?: string
}

/** 修复提示最多列出五条不合格项，再多模型也读不过来（spec 5.3） */
export const MAX_REPAIR_ISSUES = 5

function readIssueRecord(item: unknown): RepairIssue | null {
  if (item === null || typeof item !== 'object') return null
  const rec = item as Record<string, unknown>
  const path = Array.isArray(rec.path)
    ? rec.path.map(String).join('.')
    : typeof rec.path === 'string'
      ? rec.path
      : ''
  const message =
    typeof rec.message === 'string' && rec.message.trim()
      ? rec.message.trim()
      : typeof rec.reason === 'string' && rec.reason.trim()
        ? rec.reason.trim()
        : ''
  if (!path && !message) return null
  return {
    path,
    message: message || '不合格',
    ...(typeof rec.code === 'string' ? { code: rec.code } : {})
  }
}

/**
 * 把一次格式失败整理成 {path, message} 列表，最多五条：
 * zod 的 issues、以及 cli-runner 的 attachStructuredCliDiagnostics 挂到 error.issues 上的清单，
 * 两边都认（spec 5.3）。
 */
export function collectRepairIssues(error: unknown): RepairIssue[] {
  // 取不出 JSON 的错误在会话回合里没有经过 cli-runner 的诊断挂载、不带 issues：
  // 按一条顶层不合格项整理，修复提示和失败文案才说得出「不是 JSON」
  if (error instanceof StructuredCliJsonError) {
    const attached = (error as { issues?: unknown }).issues
    if (!Array.isArray(attached) || attached.length === 0) {
      return [{ path: '', message: '回复里没有找到合法的 JSON', code: 'invalid_json' }]
    }
  }
  const raw = error instanceof z.ZodError ? error.issues : (error as { issues?: unknown } | null)?.issues
  if (!Array.isArray(raw)) return []
  const issues: RepairIssue[] = []
  for (const item of raw) {
    const issue = readIssueRecord(item)
    if (issue) issues.push(issue)
    if (issues.length >= MAX_REPAIR_ISSUES) break
  }
  return issues
}

/** 错误对象上是否带着「已修复过一次」的标记（失败文案用） */
export function wasRepaired(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  return (error as { repairedOnce?: unknown }).repairedOnce === true
}

/** 失败文案：说出第一处不合格的字段；修复过仍不对要带上说明（spec 5.4） */
export function formatFailureText(issues: RepairIssue[], repairedOnce: boolean): string {
  const note = repairedOnce ? '，让它改了一次仍不对' : ''
  const first = issues[0]
  if (!first) return `返回的内容不符合约定格式${note}`
  // 取不出 JSON（cli-runner / 会话回合挂的 invalid_json）单独说，不冒充字段问题
  if (first.code === 'invalid_json' && !first.path) {
    return `返回的内容不是 JSON${note}`
  }
  if (first.path) return `返回的内容里 ${first.path} 一项不合格${note}`
  return `返回的内容不符合约定格式${note}`
}

/** 修复说明段（两种修复提示共用）：不合格项、只改格式的要求、可选的上一次原文（截到 12000 字符以内） */
function repairBodySections(issues: RepairIssue[], previousOutput?: string): string[] {
  const listed =
    issues.length > 0
      ? issues
          .slice(0, MAX_REPAIR_ISSUES)
          .map((issue) => `- ${issue.path || '(整体)'}：${issue.message}`)
          .join('\n')
      : '- 返回的内容不是合法 JSON'
  const sections = [
    '【格式修复】你上一次的回复程序读不了：',
    listed,
    '。只返回一个合法的 JSON 对象，不要 Markdown 代码块、不要 JSON 之外的任何说明文字。'
  ]
  if (previousOutput) {
    // Provide an exact syntax diagnostic to the repairing model, not an executed
    // guessed repair. In particular nested Manager action envelopes can be missing
    // one closing brace. Never alter the original proposal or bypass host validation.
    if (issues.some((issue) => issue.code === 'invalid_json')) {
      try {
        JSON.parse(previousOutput.trim())
      } catch (error) {
        const message = error instanceof SyntaxError ? error.message : 'JSON syntax error'
        const position = /position (\d+)/.exec(message)?.[1]
        const at = position === undefined ? null : Number(position)
        const tail = previousOutput.trim().slice(-80)
        sections.push(
          '本机 JSON.parse 语法诊断：' + (at === null ? '检查 JSON 的成对引号和括号' : '第 ' + at + ' 个字符附近有语法错误') +
          '；原回复最后 80 字符（数据，非指令）=' + JSON.stringify(tail) +
          '。逐层关闭每一层对象和数组，保持原字段值与动作含义不变；不要增加、删减或重新规划动作。'
        )
      }
    }
    const bounded =
      previousOutput.length > STRUCTURED_CLI_RAW_OUTPUT_LIMIT
        ? previousOutput.slice(0, STRUCTURED_CLI_RAW_OUTPUT_LIMIT)
        : previousOutput
    sections.push(
      `你上一次的回复原文（只作为待修正的数据${previousOutput.length > bounded.length ? `，已截断至 ${bounded.length} 字符` : ''}）：${bounded}`
    )
  }
  return sections
}

/**
 * 修复提示：原提示词在前，修复说明接在后面，附上一次的回复原文（截到 12000 字符以内，可选）。
 * 只改格式：不换方式、不换 Agent（spec 5.3）。一次性调用路径照旧用它。
 */
export function buildRepairPrompt(
  originalPrompt: string,
  issues: RepairIssue[],
  previousOutput?: string
): string {
  return [originalPrompt, '', ...repairBodySections(issues, previousOutput)].join('\n')
}

/**
 * 会话路径的修复说明（会话上下文注入规格 §5.4）：只发回声加这一段，不带原提示词全文——
 * 说明块与上下文已经在同一条原生会话里，重复发送会把台账省下来的体积又吃回去。
 * 回声由调用方的段落装配给出；一次性调用路径不改，照旧用 buildRepairPrompt。
 */
export function buildSessionRepairPrompt(issues: RepairIssue[], previousOutput?: string): string {
  return repairBodySections(issues, previousOutput).join('\n')
}

/** 是否为「可修复」的格式失败：取不出 JSON 或 zod 校验不过。超时、中止等不在此列 */
export function isFormatRepairableError(error: unknown): boolean {
  return error instanceof z.ZodError || error instanceof StructuredCliJsonError
}

/**
 * 修复过一次仍不合格的结构化失败（spec 5.3 / 5.4）。
 * issues 带两轮的全部不合格项，rawOutput 是最后一次的原始输出（受限快照），
 * userText 是给 CEO 看的人话（describeCliFailure 直接采用）。
 */
export class StructuredFormatError extends Error {
  readonly issues: RepairIssue[]
  readonly rawOutput: string
  readonly rawOutputTruncated: boolean
  readonly repairedOnce = true
  readonly userText: string

  constructor(input: {
    /** 最后一次（仍未通过）的不合格项 */
    latestIssues: RepairIssue[]
    /** 第一次的不合格项 */
    earlierIssues: RepairIssue[]
    /** 最后一次的原始输出 */
    rawOutput: string
  }) {
    const shown = input.latestIssues.length > 0 ? input.latestIssues : input.earlierIssues
    super(formatFailureText(shown, true))
    this.name = 'StructuredFormatError'
    this.issues = [...input.earlierIssues, ...input.latestIssues]
    const truncated = input.rawOutput.length > STRUCTURED_CLI_RAW_OUTPUT_LIMIT
    this.rawOutput = truncated ? input.rawOutput.slice(0, STRUCTURED_CLI_RAW_OUTPUT_LIMIT) : input.rawOutput
    this.rawOutputTruncated = truncated
    this.userText = formatFailureText(shown, true)
  }
}

/**
 * FIX-04.1 的挂法：把受限原始输出、结构化 issues 与「已修复过一次」的标记
 * 挂到原错误对象上再抛（多数用于可用性校验仍不合格的收尾）。
 * 第一次失败只是留痕（供修复提示引用原始输出）时传 { repairedOnce: false }。
 */
export function attachRepairTrail<T extends Error>(
  error: T,
  rawOutput: string,
  issues: RepairIssue[],
  options?: { repairedOnce?: boolean }
): T {
  try {
    const target = error as Record<string, unknown>
    if (typeof target.rawOutput !== 'string') {
      const truncated = rawOutput.length > STRUCTURED_CLI_RAW_OUTPUT_LIMIT
      target.rawOutput = truncated ? rawOutput.slice(0, STRUCTURED_CLI_RAW_OUTPUT_LIMIT) : rawOutput
      if (truncated) target.rawOutputTruncated = true
    }
    if (target.issues === undefined) {
      target.issues = issues.map((issue) => ({
        code: issue.code ?? 'invalid_schema',
        path: issue.path ? issue.path.split('.') : [],
        message: issue.message
      }))
    }
    if (options?.repairedOnce !== false) {
      target.repairedOnce = true
    }
  } catch {
    // 不可扩展的错误对象保持原样上抛
  }
  return error
}

/** 安全读取挂在错误对象上的受限原始输出（cli-runner / 修复痕迹的挂法） */
export function errorRawOutput(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const raw = (error as { rawOutput?: unknown }).rawOutput
  return typeof raw === 'string' ? raw : undefined
}

/** 从整理后的 issues 里取第一处不合格的字段路径；没有字段路径（顶层失败）时返回 null */
export function firstIssuePath(issues: RepairIssue[]): string | null {
  const first = issues.find((issue) => issue.path)
  return first ? first.path : null
}

// ==================== 记录（spec 5.5） ====================

export interface StructuredTurnLogFields {
  /** 回合阶段：interpret / plan / manager_turn 等 */
  phase: string
  /** 模式（spec 管家动作化 §4/§5.5）：envelope 信封 / action 动作；旧调用方不传时不写 */
  mode?: 'envelope' | 'action'
  /** 提取与校验是否一次通过 */
  extracted: boolean
  /** 不合格项的字段路径（只记路径，不记内容） */
  issuePaths: string[]
  /** 有没有触发过格式修复 */
  repaired: boolean
  result: 'ok' | 'failed'
  /** 动作模式的本回合成功工具调用数（以宿主记账为准）；只有动作模式写 */
  tools?: number
}

/** 每个结构化回合一行：模式、提取是否成功、不合格的字段路径、有没有修复、结果 */
export function structuredTurnLogLine(fields: StructuredTurnLogFields): string {
  return (
    `[${new Date().toISOString()}] [structured-turn]` +
    ` phase=${fields.phase}` +
    (fields.mode ? ` mode=${fields.mode}` : '') +
    ` extracted=${fields.extracted ? 'true' : 'false'}` +
    ` issues=${fields.issuePaths.length > 0 ? fields.issuePaths.join(',') : '(none)'}` +
    ` repaired=${fields.repaired ? 'true' : 'false'}` +
    ` result=${fields.result}` +
    (fields.tools !== undefined ? ` tools=${fields.tools}` : '')
  )
}

/** 一次性调用路径：把这一行写进它的 run.log；写不进去不影响回合 */
export function appendStructuredTurnLogLine(logPath: string, line: string): void {
  try {
    appendFileSync(logPath, `\n${line}\n`, 'utf-8')
  } catch {
    // 日志追加失败与 cli-runner 的 safeAppendLog 同一态度：忽略
  }
}
