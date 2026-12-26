// ==================== 开场简报（会话上下文注入规格 §6.7，期二后半） ====================
//
// 新原生会话的第一次发送不再带模型写的摘要（换引擎交接与换会话摘要一并退役），改带宿主
// 从库里整理的指针清单：只读库、不调模型；每项一行、带记录 id；合计不超过 4,000 字符。
// 是否带上由回合层按台账判（§6.7：台账里没有这条原生会话的送达记录才带，§11 L4），
// 本模块只负责取数与渲染。受众规则沿用交接压缩规格的 D-1：team 回合不带待审批明细，
// 也不带 private 与 control 消息；private 回合都带。
// 依赖方向（§10）：本模块只依赖读方法，不依赖 turn.ts；context.ts 可以引它，不能反向。

import type { Task } from '../../shared/contracts'
import { parseWorkBrief, WORK_BRIEF_OUTCOME_LABELS } from '../../shared/work-brief'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import { projectConversationKey, readableAudiences } from '../../shared/orchestrator-audience'
import type { AdeStore } from '../db/store'
import { rowToBotMessage } from '../db/bot-messages'
import type { SqlRow } from '../db/store-shared'
import { getLatestPlanConfirmation } from '../db/analytics'
import { listPlanPreviews } from '../db/plan-previews'
import { listBriefRowsForTask } from '../db/work-brief'
import { listUnconfirmedMemberWorkTurns } from '../db/member-work-turns'
import {
  listUnfinishedObligationViews,
  OBLIGATION_PROMPT_LIMIT
} from '../db/manager-obligations'
import { authorInfo, listProjectTaskCommentRows } from '../db/team-collaboration'
import { buildManagementTeamRoster } from './management-context'
import {
  collectRelatedContext,
  CONTEXT_KIND_TITLES,
  type RelatedContextResult
} from '../search/context-query'

/** 简报全量的字符上限（§6.7 的表：合计不超过 4,000 字符，按字计；§14 第 12 项：要调就改常量） */
export const OPENING_BRIEF_MAX_CHARS = 4_000
/** 目标节最多 2 行（§6.7 的表） */
export const BRIEF_OBJECTIVE_MAX_LINES = 2
/** 计划状态节最多 5 行（§6.7 的表） */
export const BRIEF_PLAN_MAX_LINES = 5
/** 进行中的任务节最多 10 行（§6.7 的表） */
export const BRIEF_TASK_MAX_LINES = 10
/** 等 CEO 决定节最多 5 行（§6.7 的表） */
export const BRIEF_PENDING_MAX_LINES = 5
/** 未完成的 CEO 请求节最多 5 行（V1.5 §5.6，与提示词节上限一致） */
export const BRIEF_OBLIGATION_MAX_LINES = OBLIGATION_PROMPT_LIMIT
/** 最近被否决的做法节最多 3 行（§6.7 的表） */
export const BRIEF_REJECTED_MAX_LINES = 3
/** CEO 原话最多 5 条（§6.7 的表） */
export const BRIEF_CEO_QUOTE_MAX_ITEMS = 5
/** 每条 CEO 原话不超过 200 字（§6.7 的表） */
export const BRIEF_CEO_QUOTE_CHARS = 200
/** CEO 原话节的字符上限（§6.7 的表：1,000 字符） */
export const BRIEF_CEO_QUOTE_MAX_CHARS = 1_000
/**
 * 任务行里「最新简报的一句」的截断（§6.7 没定数值；一行要放得下标题、执行人、阻塞、
 * 简报、评论，取 80 字）。规格没说清的取值记进证据文档「解读与待确认」。
 */
export const BRIEF_TASK_BRIEF_CLAUSE_CHARS = 80
/** 任务行里「最新评论的一句」的截断（同上，取 60 字） */
export const BRIEF_TASK_COMMENT_CLAUSE_CHARS = 60
/** 否决理由一句的截断（同上，取 120 字） */
export const BRIEF_REJECTED_REASON_CHARS = 120
/**
 * 各行里的标题（经营目标、Sprint 目标、任务、审批、成员工作回合）的截断（§6.7 没定数值）。
 * 标题在库里没有长度上限，不截的话一个长标题就能把后面的节挤出 4,000 字符。取 80 字。
 */
export const BRIEF_TITLE_CHARS = 80

/** 有 MCP 工具通道时的末行（§6.7 的表原文） */
export const BRIEF_END_LINE_WITH_TOOLS =
  '以上是宿主从记录里整理的索引；细节用 ade_context_search、ade_context_read 查，更早的聊天用 ade_team_read_messages 翻。'
/**
 * 没有工具通道的兜底车道的末行（§6.7：末行改成指向只读查询）。信封车道里模型只能提交 reads，
 * 能点的就是下面这几个；更早的聊天在这条车道上确实取不到，照实说。
 */
export const BRIEF_END_LINE_FALLBACK =
  '以上是宿主从记录里整理的索引；细节用只读查询 reads 查（get_project_state、get_task_briefs、get_task_discussion、search_resources）；更早的聊天这条车道查不了，缺了就照实说。'
/** 全量超限、后面的行没有带全时加在末行之前的一句 */
export const BRIEF_TRUNCATED_NOTICE = '（简报到了长度上限，后面的条目没有带全。）'

/** 简报的一节：标题不带括号（渲染时统一加【】），行数为空时整节省略（§11 L2） */
export interface OpeningBriefSection {
  title: string
  lines: string[]
}

/** 开场简报的结构化形状：各节按 §6.7 的表排序，渲染时再拼 */
export interface OpeningBrief {
  sections: OpeningBriefSection[]
  /** 有 MCP 工具通道时末行指向检索工具，没有时指向只读查询（§6.7） */
  hasToolChannel: boolean
}

/** 超限截断并加「…」（省略号算在限内），与交接文档的截法一致；按字（码点）计 */
function clampChars(text: string, limit: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ')
  const chars = [...trimmed]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : trimmed
}

/** ISO 时间戳的日期部分（每项一行里只写日期，时间靠记录 id 追） */
function dayOf(at: string): string {
  return at.slice(0, 10)
}

/** 金额显示统一到分，避免浮点尾数进提示词 */
function moneyUsd(value: number): string {
  return (Math.round(value * 100) / 100).toString()
}

// ==================== 取数（纯函数：只读库，不调模型，§6.7） ====================

/** 目标节（§6.7 的表：经营目标与当前 Sprint，最多 2 行；没有进行中的目标取最近的已关闭目标） */
function objectiveSection(store: AdeStore, projectId: string): OpeningBriefSection | null {
  const lines: string[] = []
  const objective = store.getActiveObjective(projectId) ?? store.getLatestClosedObjective(projectId)
  if (objective) {
    lines.push(
      `- 经营目标 ${objective.id}：${clampChars(objective.title, BRIEF_TITLE_CHARS)}（${objective.cycleStart} 至 ${objective.cycleEnd}${objective.status === 'closed' ? '，已关闭' : ''}）`
    )
  }
  const sprint = store.getActiveSprint(projectId)
  if (sprint) {
    lines.push(
      `- 当前 Sprint ${sprint.id}：${clampChars(sprint.name, BRIEF_TITLE_CHARS)}（${sprint.startDate} 至 ${sprint.endDate}）：${clampChars(sprint.goal, BRIEF_TITLE_CHARS)}`
    )
  }
  if (lines.length === 0) return null
  return { title: '目标与周期', lines: lines.slice(0, BRIEF_OBJECTIVE_MAX_LINES) }
}

/**
 * 计划状态节（§6.7 的表：已确认的计划、待确认的计划预览，最多 5 行）。
 * 待确认的预览同时属于「等 CEO 决定」的数据来源，但为免同一份索引里重复，
 * 只在本节列出（证据文档「解读与待确认」）。
 */
function planSection(store: AdeStore, projectId: string, nowIso: string): OpeningBriefSection | null {
  const lines: string[] = []
  const confirmed = getLatestPlanConfirmation(store, projectId)
  if (confirmed) {
    lines.push(
      `- 已确认的计划 ${confirmed.previewToken}（v${confirmed.version}，${dayOf(confirmed.createdAt)}）：${confirmed.taskIds.length} 个任务`
    )
  }
  // 只取 pending 且没过期的（ISO 字符串按字典序比较即时间序）
  const pendingPreviews = listPlanPreviews(store, projectId).filter(
    (preview) => preview.status === 'pending' && preview.expiresAt > nowIso
  )
  for (const preview of pendingPreviews) {
    lines.push(
      `- 待确认的计划预览 ${preview.previewToken}（v${preview.version}，${dayOf(preview.createdAt)} 生成）：${clampChars(preview.preview.summary, 80)}`
    )
  }
  if (lines.length === 0) return null
  return { title: '计划状态', lines: lines.slice(0, BRIEF_PLAN_MAX_LINES) }
}

/** 进行中的任务在简报里的顺序：running 最前，其后 review、failed、todo（done/cancelled/needs_you 不列） */
const BRIEF_TASK_STATUS_ORDER: ReadonlyArray<Task['status']> = ['running', 'review', 'failed', 'todo']

/** 任务最新一份工作简报的一句话：成员自述优先，宿主事实段的产出兜底 */
function taskBriefClause(row: SqlRow): string | null {
  const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
  if (!brief) return null
  const outcome = WORK_BRIEF_OUTCOME_LABELS[brief.outcome] ?? brief.outcome
  const body = brief.selfReport?.done || brief.facts.outputSummary || brief.facts.hostNote || ''
  const text = body.trim()
  if (!text) return outcome
  return `${outcome}：${text}`
}

/** 任务卡的最新一条评论（listProjectTaskCommentRows 按 seq 升序，取每个任务的最后一条） */
function latestCommentByTask(store: AdeStore, projectId: string): Map<string, { author: string; text: string }> {
  const latest = new Map<string, { author: string; text: string }>()
  for (const row of listProjectTaskCommentRows(store, projectId)) {
    const taskId = row.task_id == null ? null : String(row.task_id)
    if (!taskId) continue
    const text = String(row.body ?? '').trim()
    if (!text) continue
    latest.set(taskId, { author: authorInfo(store, row).name, text })
  }
  return latest
}

/** 进行中的任务节（§6.7 的表：标题、执行人、阻塞原因、最新简报的一句、最新评论的一句；最多 10 行） */
function taskSection(store: AdeStore, projectId: string): OpeningBriefSection | null {
  const tasks = store
    .listTasks(projectId)
    .filter((task) => BRIEF_TASK_STATUS_ORDER.includes(task.status))
    .sort(
      (left, right) =>
        BRIEF_TASK_STATUS_ORDER.indexOf(left.status) - BRIEF_TASK_STATUS_ORDER.indexOf(right.status)
    )
  if (tasks.length === 0) return null
  const roster = buildManagementTeamRoster(store, projectId, 50)
  const comments = latestCommentByTask(store, projectId)
  const lines: string[] = []
  for (const task of tasks) {
    const assigneeName =
      (task.assigneeMemberId ? roster.nameById.get(task.assigneeMemberId) : undefined) ??
      task.assignee ??
      '未指定'
    const parts = [
      `- [${task.status}] ${task.id}「${clampChars(task.title, BRIEF_TITLE_CHARS)}」执行人：${clampChars(assigneeName, 40)}`
    ]
    if (task.blockedReason) parts.push(`阻塞：${clampChars(task.blockedReason, 60)}`)
    const briefRow = listBriefRowsForTask(store, task.id, 1)[0]
    const briefClause = briefRow ? taskBriefClause(briefRow) : null
    if (briefClause) parts.push(`最新简报：${clampChars(briefClause, BRIEF_TASK_BRIEF_CLAUSE_CHARS)}`)
    const comment = comments.get(task.id)
    if (comment) {
      parts.push(`最新评论（${comment.author}）：${clampChars(comment.text, BRIEF_TASK_COMMENT_CLAUSE_CHARS)}`)
    }
    lines.push(parts.join('；'))
    if (lines.length >= BRIEF_TASK_MAX_LINES) break
  }
  if (lines.length === 0) return null
  return { title: '进行中的任务', lines }
}

/**
 * 等 CEO 决定节（§6.7 的表：待处理的事项与待审批，每项带指向；最多 5 行）。
 * 待审批明细只在 control / private 回合列出（D-1：team 回合不带待审批明细）。
 */
function pendingSection(store: AdeStore, projectId: string, turnAudience: MessageAudience): OpeningBriefSection | null {
  const lines: string[] = []
  const tasks = store.listTasks(projectId)
  for (const task of tasks.filter((task) => task.status === 'needs_you')) {
    const reason = task.blockedReason ? `：${clampChars(task.blockedReason, 60)}` : ''
    lines.push(`- 任务等你处理 ${task.id}「${clampChars(task.title, BRIEF_TITLE_CHARS)}」${reason}`)
  }
  for (const turn of listUnconfirmedMemberWorkTurns(store, projectId)) {
    const taskRef = turn.taskId ? `，任务 ${turn.taskId}` : ''
    lines.push(`- 成员工作回合待确认 ${turn.id}（${clampChars(turn.title, BRIEF_TITLE_CHARS)}${taskRef}）`)
  }
  if (turnAudience === 'control' || turnAudience === 'private') {
    for (const approval of store.listApprovals(projectId).filter((approval) => approval.status === 'pending')) {
      lines.push(`- 待审批 ${approval.id}「${clampChars(approval.title, BRIEF_TITLE_CHARS)}」（${approval.kind}）`)
    }
  }
  if (lines.length === 0) return null
  return { title: '等 CEO 决定的事', lines: lines.slice(0, BRIEF_PENDING_MAX_LINES) }
}

/**
 * 未完成的 CEO 请求节（V1.5 §5.6）：与管家提示词同源数据，只列本回合受众可读的来源消息；
 * 没有未完成请求时整节省略（既有简报基线不变）。
 */
function unfinishedRequestsSection(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience
): OpeningBriefSection | null {
  const views = listUnfinishedObligationViews(store, projectId, {
    turnAudience,
    limit: OBLIGATION_PROMPT_LIMIT
  })
  if (views.length === 0) return null
  const lines = views.slice(0, BRIEF_OBLIGATION_MAX_LINES).map((view) => {
    const excerpt = view.excerpt ? clampChars(view.excerpt, 120) : '（来源消息缺失）'
    const memberName = clampChars(view.designatedMemberName ?? '无', 40)
    const taskText =
      view.tasks.length > 0
        ? view.tasks.map((task) => `${clampChars(task.title, 60)}（${task.status}）`).join('、')
        : '无'
    const reasonText = view.lastFailureReason
      ? `；最近失败原因：${clampChars(view.lastFailureReason, 100)}`
      : ''
    return `- [${view.obligation.state}] 请求 ${view.obligation.id}：${excerpt}（来源 ${view.obligation.sourceMessageId}）；指定成员：${memberName}；关联任务：${taskText}${reasonText}`
  })
  return { title: '未完成的 CEO 请求（宿主记录）', lines }
}

/**
 * 最近被否决的做法节（§6.7 的表：审计里最近的否决及理由，最多 3 行）。
 * CEO 的否决只有 approval.rejected 与 task.review_rejected 两个动作；
 * plan.proposal_rejected 是宿主校验拒绝管家的提案，不算（listAuditLogs 不能按动作过滤，
 * 这里写一条只读查询）。
 */
function rejectedSection(store: AdeStore, projectId: string): OpeningBriefSection | null {
  let rows: SqlRow[]
  try {
    rows = store.db
      .prepare(
        `SELECT action, task_id, reason, metadata_json, created_at FROM audit_logs
         WHERE project_id = ? AND action IN ('approval.rejected', 'task.review_rejected')
         ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(projectId, BRIEF_REJECTED_MAX_LINES) as SqlRow[]
  } catch {
    // 审计表读不了时本节省略，简报照常出
    return null
  }
  const lines: string[] = []
  for (const row of rows) {
    const isApproval = String(row.action) === 'approval.rejected'
    let ref = isApproval ? '审批' : `任务 ${String(row.task_id ?? '')}`
    if (isApproval) {
      try {
        const meta = JSON.parse(String(row.metadata_json ?? '{}')) as { approvalId?: unknown }
        if (typeof meta.approvalId === 'string' && meta.approvalId) ref = `审批 ${meta.approvalId}`
      } catch {
        // metadata 读不出就写「审批」不带 id
      }
    }
    const reason = row.reason == null ? '' : String(row.reason)
    lines.push(`- ${dayOf(String(row.created_at))}${isApproval ? '审批被否' : '验收被退回'}（${ref}）：${clampChars(reason, BRIEF_REJECTED_REASON_CHARS)}`)
  }
  if (lines.length === 0) return null
  return { title: '最近被否决的做法', lines }
}

/** 预算节（§6.7 的表：上限与已花费，1 行） */
function budgetSection(store: AdeStore, projectId: string): OpeningBriefSection | null {
  const project = store.getProject(projectId)
  if (!project) return null
  const daily = store.getDailySpend({ projectId })
  const monthly = store.getMonthlySpend({ projectId })
  const pendingDay = store.pendingProductionUsd({ projectId }, 'day')
  const pendingMonth = store.pendingProductionUsd({ projectId }, 'month')
  const parts = [
    `- 预算：今日 $${moneyUsd(daily)} / $${moneyUsd(project.budgetDailyUsd)}，本月 $${moneyUsd(monthly)} / $${moneyUsd(project.budgetMonthlyUsd)}`
  ]
  if (pendingDay > 0) parts.push(`今日在途 $${moneyUsd(pendingDay)}`)
  if (pendingMonth > 0) parts.push(`本月在途 $${moneyUsd(pendingMonth)}`)
  return { title: '预算', lines: [parts.join('，')] }
}

/**
 * 项目聊天里 CEO（role = 'user'）的最近几条原话（§6.7 的表：各不超过 200 字，节合计 1,000 字符）。
 * 按本回合受众过滤（复用 context.ts 里 listReadableProjectBotMessages 的同一口径与排序；
 * 不直接引它是为了让 context.ts → 本模块的依赖方向成立，§10）。
 */
function ceoQuoteSection(store: AdeStore, projectId: string, turnAudience: MessageAudience): OpeningBriefSection | null {
  const audiences = readableAudiences(turnAudience)
  const placeholders = audiences.map(() => '?').join(', ')
  const page = store.db
    .prepare(
      `SELECT * FROM bot_messages
       WHERE project_id = ?
         AND conversation_key = ?
         AND audience IN (${placeholders})
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(projectId, projectConversationKey(projectId), ...audiences, 100) as SqlRow[]
  const quotes: string[] = []
  let totalChars = 0
  for (const row of page) {
    if (quotes.length >= BRIEF_CEO_QUOTE_MAX_ITEMS) break
    const message = rowToBotMessage(row)
    if (message.role !== 'user' || !message.text.trim()) continue
    const clamped = clampChars(message.text, BRIEF_CEO_QUOTE_CHARS)
    const line = `- ${dayOf(message.createdAt)} CEO（${message.id}）：${clamped}`
    if (totalChars + [...line].length > BRIEF_CEO_QUOTE_MAX_CHARS) break
    quotes.push(line)
    totalChars += [...line].length
  }
  if (quotes.length === 0) return null
  // 最新的排在最前：全量超限时渲染层从最后一行起少带，被少带的是更旧的几条
  return { title: 'CEO 最近的原话', lines: quotes }
}

/**
 * 开场简报（§6.7）：纯函数，只读库，不调模型。各节在夹具有对应数据时才有，没有数据时
 * 整节省略（§11 L2）。取数出错由调用方的入口兜住（openingBriefText），本函数按约定抛出。
 */
export function buildOpeningBrief(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience,
  options?: { now?: string }
): OpeningBrief {
  const sections: OpeningBriefSection[] = []
  const push = (section: OpeningBriefSection | null): void => {
    if (section && section.lines.length > 0) sections.push(section)
  }
  const now = options?.now ?? new Date().toISOString()
  push(objectiveSection(store, projectId))
  push(planSection(store, projectId, now))
  push(taskSection(store, projectId))
  push(pendingSection(store, projectId, turnAudience))
  push(unfinishedRequestsSection(store, projectId, turnAudience))
  push(rejectedSection(store, projectId))
  push(budgetSection(store, projectId))
  push(ceoQuoteSection(store, projectId, turnAudience))
  return { sections, hasToolChannel: false }
}

// ==================== 渲染 ====================

/** 按字（码点）计的长度：各处上限都是这个口径 */
function charCount(text: string): number {
  return [...text].length
}

/**
 * 把简报渲染成一段提示词：全文以「【开场简报】」开头，节标题自定；空节不渲染，
 * 末行按有没有工具通道给两种写法（§6.7）。全量不超过 OPENING_BRIEF_MAX_CHARS：超限时
 * 从最后一行起整行少带（一个节的行去光连标题一起去），末行之前加一句说明，末行永远保留。
 * 节表自下而上去，先少带的是 CEO 原话与预算（对话窗口里有最近的消息，预算别处也拿得到）。
 */
export function renderOpeningBrief(brief: OpeningBrief, options?: { maxChars?: number }): string {
  const endLine = brief.hasToolChannel ? BRIEF_END_LINE_WITH_TOOLS : BRIEF_END_LINE_FALLBACK
  const limit = options?.maxChars ?? OPENING_BRIEF_MAX_CHARS
  const kept = brief.sections.map((section) => ({ title: section.title, lines: [...section.lines] }))
  const render = (notice: string | null): string => {
    const lines: string[] = ['【开场简报】']
    for (const section of kept) {
      if (section.lines.length === 0) continue
      lines.push(`【${section.title}】`, ...section.lines)
    }
    if (notice) lines.push(notice)
    lines.push(endLine)
    return lines.join('\n')
  }

  if (charCount(render(null)) <= limit) return render(null)
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    while (kept[index]!.lines.length > 0 && charCount(render(BRIEF_TRUNCATED_NOTICE)) > limit) {
      kept[index]!.lines.pop()
    }
  }
  const text = render(BRIEF_TRUNCATED_NOTICE)
  // 上限比「标题 + 说明 + 末行」还小（只有测试会传这么小的上限）：照上限硬截
  return charCount(text) > limit ? [...text].slice(0, limit).join('') : text
}

/**
 * 把宿主代查（collectRelatedContext）的结果渲染成【相关记录（检索所得，不是全部）】一段：
 * 每条带种类、时间、记录 id（§6.4 / §11 L7）。没有命中（items 为空）时返回 null，
 * 提示词里不多一个空标题。条数与字符上限由 collectRelatedContext 收口（M22 针它）。
 */
export function renderRelatedContextSection(result: RelatedContextResult): string | null {
  if (result.items.length === 0) return null
  const lines: string[] = ['【相关记录（检索所得，不是全部）】']
  for (const item of result.items) {
    const kind = CONTEXT_KIND_TITLES[item.kind] ?? item.kind
    const flag = item.pendingConfirmation ? '（待确认）' : ''
    lines.push(`- ${kind} ${item.refId}（${item.at}）：${item.excerpt}${flag}`)
  }
  if (result.truncated) {
    lines.push('（以上只是与这条消息最相关的一部分，不是全部记录。）')
  }
  return lines.join('\n')
}

/** 简报取数或渲染出错时不带简报（少带一份索引，方向安全），绝不挡回合 */
export function openingBriefText(
  store: AdeStore,
  projectId: string,
  turnAudience: MessageAudience,
  options?: { hasToolChannel?: boolean; now?: string }
): string | null {
  try {
    const brief = buildOpeningBrief(store, projectId, turnAudience, { now: options?.now })
    return renderOpeningBrief({ ...brief, hasToolChannel: options?.hasToolChannel ?? false })
  } catch {
    return null
  }
}
