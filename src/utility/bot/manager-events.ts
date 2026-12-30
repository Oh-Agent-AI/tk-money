import { CODEX_AUTH_REQUIRED } from '../runtime/codex-auth'
/**
 * Manager 事件唤醒的批处理、去重与频控（SPEC V1.1 §10），以及中断恢复与有界重试（TK-Money V1.3 INT-15）。
 *
 * 几层语义严格分开：
 * - 去重：eventId 在主键上唯一（db/manager-events.ts）。
 * - 批处理：一次回合取走当前全部到期的 pending 事件，渲染时保留每个事件对象。
 * - 频控：距上次成功唤醒不足 windowMs 时只延后（事件保持 pending），绝不丢弃。
 * - 租约：领取按「状态 + 租约版本」做条件更新，回合期间续期；提交结果时租约版本对不上的回执只进审计。
 * - 重试：失败先形成结构化 EngineFailure；结果未知、权限/认证等不可自动重跑的直接转待处理，
 *   其余按各类恢复策略的次数、退避表与 retryAfterMs 有界重试，超过上限转待人工。
 *   处理中崩溃的事件由启动与定时检查按通用上限恢复。
 *
 * CEO 请求与后台事件共用同一套领取、提交与完成判定（managerTurnOutcome）。
 */
import { randomUUID } from 'node:crypto'
import type { BotMessage } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import {
  parseWorkBrief,
  WORK_BRIEF_ISSUE_TYPE_LABELS,
  WORK_BRIEF_OUTCOME_LABELS,
  type WorkBrief
} from '../../shared/work-brief'
import type { ManagerTurnCheckpointSnapshot, ManagerTurnResult } from './manager-turn'
import type { AdeStore } from '../db/store'
import { countBriefRowsForTask, listBriefRowsForTask } from '../db/work-brief'
import {
  DEFAULT_MANAGER_EVENT_LEASE_MS,
  DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS,
  claimManagerEvents,
  completeManagerEvents,
  countPendingManagerEvents,
  failManagerEvents,
  getEarliestPendingManagerEventRetryAt,
  getManagerEvent,
  getLastManagerEventProcessedAt,
  listPendingManagerEvents,
  recoverExpiredManagerEventLeases,
  renewManagerEventLeases,
  type ManagerEventClaim,
  type ManagerEventFailureCommit,
  type ManagerEventRecovery,
  type ManagerEventRecord
} from '../db/manager-events'
import { listManagerActionsByTurns, type ManagerActionAppliedRecord } from '../db/manager-state'
import { markMemberWorkTurnsConfirmed } from '../db/member-work-turns'
import { getManagerSettings } from '../db/manager-policy'

function readProjectManagerEventWindowMs(store: AdeStore, projectId: string, fallbackMs: number): number {
  const raw = (store.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`manager_event_window_ms:${projectId}`) as { value?: string } | undefined)?.value
  if (raw == null || raw === '') return fallbackMs
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallbackMs
}
import {
  buildObligationView,
  findObligationForCeoEvent,
  getObligationById,
  listObligationsForLink,
  recordObligationReply,
  type ManagerRequestObligation
} from '../db/manager-obligations'
import {
  EMPTY_RUN_CHECKPOINT_USAGE,
  claimRunCheckpointLease,
  evaluateRunCheckpointResume,
  finishRunCheckpoint,
  getLatestRunCheckpoint,
  releaseRunCheckpointLease,
  saveRunCheckpoint,
  updateRunCheckpointStatus,
  type RunCheckpoint,
  type RunCheckpointExternalReceipt,
  type RunCheckpointExternalRequest,
  type RunCheckpointLease,
  type RunCheckpointUsage
} from '../db/run-checkpoints'
import {
  addManagerAttemptUsage,
  managerAcceptedOutputsFromResult,
  managerAttemptBudgetForRemaining,
  managerBudgetToCheckpointBudget,
  managerConfigFingerprint,
  managerEventBaselineVersion,
  managerEventInputVersion,
  managerEventLongRunScopeKey,
  managerExternalReceiptFromLedger,
  managerExternalRequestsFromResult,
  managerPendingActionsFromResult,
  managerPolicyFingerprint,
  managerProgressEvidenceFromResult
} from './manager-longrun'
import { appendNeedsYou, openTaskAction } from './messages'
import { explainManagerError } from './manager-error-explainer'
import {
  readManagerFailureFacts,
  type ManagerFailureFacts
} from './manager-failure-facts'
import {
  AUTH_FAILURE_TEXT_PATTERN,
  AUTH_FAILURE_TYPE_TOKENS,
  ENGINE_FAILURE_KINDS,
  HTTP_AUTH_STATUS_PATTERNS,
  TRANSIENT_FAILURE_TYPE_TOKENS,
  classifyEngineFailure,
  engineRecoveryHint,
  engineRecoveryPolicy,
  normalizedFailureToken,
  toEngineFailureSummary,
  type EngineFailureSummary
} from '../../shared/engine-failure'

export const DEFAULT_MANAGER_EVENT_WINDOW_MS = 10 * 60 * 1000

/** 同项目 Manager 回合串行闸门：消息/事件同时到达时排队，不并发。 */
export class ManagerTurnGate {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(projectId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    this.tails.set(projectId, tail)
    return next.finally(() => {
      if (this.tails.get(projectId) === tail) this.tails.delete(projectId)
    })
  }

  isBusy(projectId: string): boolean {
    return this.tails.has(projectId)
  }
}

// ==================== 完成判定与失败分类 ====================

export type ManagerTurnOutcome =
  | { kind: 'completed' }
  | { kind: 'retryable'; reason: string; failure?: EngineFailureSummary }
  | { kind: 'manual'; reason: string; failure?: EngineFailureSummary }

/** 一次没完成的回合：要么排定重试，要么交给人工。 */
export type ManagerTurnFailure = Exclude<ManagerTurnOutcome, { kind: 'completed' }>

/**
 * 必须由人处理或先对账的失败：认证与登录异常、额度或计费问题、运行时未绑定 / 未安装 / 被关闭、
 * 权限被撤销、回执或停止结果未知。
 * 其余失败按结构化恢复策略决定是否补跑及次数；通用临时故障保留 1 / 5 / 15 分钟退避。
 *
 * 认证失败优先看异常自带的结构化事实（HTTP 状态、错误类型/错误码），读不到才回退文案。
 */
const MANUAL_FAILURE_PATTERNS: readonly RegExp[] = [
  /quota|额度|计费|billing|余额不足|\busage\s+limit\b|insufficient_quota/i,
  /绑定|binding|未开启|已关闭|disabled|未授权|权限|permission/i,
  /未安装|is not installed or could not be resolved|不是外部推理|没有可用的主 Agent|尚未配置 Manager 引擎|不能用于推理回合/i,
  /\bENOENT\b|RUNTIME_UNAVAILABLE/i
]

type StructuredAuthDecision = 'manual' | 'not-auth' | 'unknown'

function structuredAuthDecision(facts: ManagerFailureFacts): StructuredAuthDecision {
  if (facts.httpStatus !== undefined) {
    return facts.httpStatus === 401 || facts.httpStatus === 403 ? 'manual' : 'not-auth'
  }
  const tokens = [normalizedFailureToken(facts.errorName), normalizedFailureToken(facts.errorCode)].filter(Boolean)
  if (tokens.some((token) => AUTH_FAILURE_TYPE_TOKENS.has(token))) return 'manual'
  if (tokens.some((token) => TRANSIENT_FAILURE_TYPE_TOKENS.has(token))) return 'not-auth'
  return 'unknown'
}

function textIndicatesAuthFailure(message: string): boolean {
  return (
    AUTH_FAILURE_TEXT_PATTERN.test(message) ||
    HTTP_AUTH_STATUS_PATTERNS.some((pattern) => pattern.test(message))
  )
}

function failureKind(
  message: string,
  facts: ManagerFailureFacts = { messages: [] },
  failure?: EngineFailureSummary
): ManagerTurnFailure['kind'] {
  const structured = structuredAuthDecision(facts)
  if (structured === 'manual') return 'manual'
  const text = facts.messages.length > 0 ? [message, ...facts.messages].join('\n') : message
  if (structured === 'unknown' && textIndicatesAuthFailure(text)) return 'manual'
  if (MANUAL_FAILURE_PATTERNS.some((pattern) => pattern.test(text))) return 'manual'
  if (
    failure &&
    failure.kind !== 'unknown' &&
    engineRecoveryPolicy(failure.kind).maxAttempts === 0
  ) {
    return 'manual'
  }
  return 'retryable'
}

/**
 * 一次回合是否把事件处理完了——CEO 请求与后台事件共用这一个判定。
 * 模型提出、宿主因预算没执行的动作只要还有，就不算完成（哪怕模型随后收尾了）：
 * 这些动作由下一次重试继续，重试时已生效的回执会回喂给模型，不重复执行。
 * 回合报错按原因分类。
 */
export function managerTurnOutcome(result: ManagerTurnResult): ManagerTurnOutcome {
  if (result.error) {
    const reason = `${result.error.code}: ${result.error.reason}`
    const failure = toEngineFailureSummary(
      classifyEngineFailure({ error: result.error, message: reason, source: 'manager_turn' })
    )
    // 费用门禁的拒绝只能由人补条件（确认计费方式、提高上限、先对账），不重试
    if (result.error.code === MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED) return { kind: 'manual', reason, failure }
    // 授权被宿主明确拒绝：补授权前重试不会改变结果
    if (result.error.code === MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED) return { kind: 'manual', reason, failure }
    return {
      kind: failureKind(result.error.reason, readManagerFailureFacts(result.error), failure),
      reason,
      failure
    }
  }
  const deferredActions = result.receipts.filter(
    (receipt) => receipt.status === 'rejected' && receipt.reason?.includes(MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
  )
  const deferredReads = result.readReceipts.filter(
    (receipt) => receipt.status === 'rejected' && receipt.code === MANAGER_ERROR_CODES.BUDGET_EXHAUSTED
  )
  if (!result.complete || deferredActions.length > 0 || deferredReads.length > 0) {
    const detail = result.stopDetail ?? result.continuation?.reason ?? result.stopReason
    const outstanding = [...deferredActions.map(({ actionId }) => actionId), ...deferredReads.map(({ callId }) => callId)]
    return {
      kind: 'retryable',
      reason: `回合尚未完成${detail ? `（${detail}）` : ''}${outstanding.length ? `，未执行的调用：${outstanding.join('、')}` : ''}`
    }
  }
  return { kind: 'completed' }
}

/** 后台事件回合完成时，若本批含 ceo_request（失败重试等）按与 CEO 回合同一规则推进义务。 */
function applyCeoRequestObligationReplies(
  store: AdeStore,
  projectId: string,
  events: readonly ManagerEventRecord[],
  turnId: string,
  questions: readonly string[]
): void {
  for (const event of events) {
    if (event.type !== 'ceo_request') continue
    const obligation = findObligationForCeoEvent(store, projectId, event)
    if (!obligation) continue
    recordObligationReply(store, {
      obligationId: obligation.id,
      projectId,
      turnId,
      questions
    })
  }
}

/** 回合本身抛出异常（运行时没绑定、CLI 启动失败等）时的分类。 */
export function thrownManagerTurnOutcome(error: unknown): ManagerTurnFailure {
  const message =
    error instanceof Error
      ? error.message
      : error !== null &&
          typeof error === 'object' &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error)
  const failure = toEngineFailureSummary(classifyEngineFailure({ error, message, source: 'manager_turn' }))
  return {
    kind: failureKind(message, readManagerFailureFacts(error), failure),
    reason: message,
    failure
  }
}

// ==================== 渲染与待办 ====================

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson)
  } catch {
    return null
  }
}

/** 一次唤醒渲染最多附 5 个任务的最新简报（V1.5 第二包 §2.1），超出的只列任务 id */
const WAKE_BRIEF_MAX_TASKS = 5
/** 单条简报紧凑版最多 600 字，超出截断末尾并标「（已截断）」 */
const WAKE_BRIEF_COMPACT_LIMIT = 600
/**
 * 紧凑版里事实段的停止原因与宿主说明各截到 120 字：这两项在事实段没有上限（取自任务的阻塞 / 错误文字），
 * 整段照搬会把成员自述整个挤出 600 字。
 */
const WAKE_BRIEF_FACT_TEXT_LIMIT = 120

function wakeFactText(text: string | null): string | null {
  const trimmed = text?.trim() ?? ''
  if (!trimmed) return null
  return trimmed.length > WAKE_BRIEF_FACT_TEXT_LIMIT
    ? trimmed.slice(0, WAKE_BRIEF_FACT_TEXT_LIMIT) + '…'
    : trimmed
}

function wakeDurationText(durationMs: number | null): string | null {
  if (durationMs == null || !Number.isFinite(durationMs)) return null
  const seconds = Math.round(durationMs / 1000)
  if (seconds < 60) return `${seconds} 秒`
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

/**
 * 一条简报的紧凑版（V1.5 第二包 §2.1，纯函数，只给唤醒渲染用）：事实与成员自述分开标注，
 * 自述里没有内容的项不写；「建议下一步」只是成员的说法，按信息呈现，不是指令。
 * 超过 600 字从末尾截断并标「（已截断）」。
 * 「第 {n} 轮」：回合表没有轮次列，n 取这个任务名下到这一条为止的简报总数（从旧到新数）。
 */
export function renderWorkBriefCompact(
  brief: WorkBrief,
  context: { taskTitle: string; ordinal: number }
): string {
  const facts = brief.facts
  const lines: string[] = [
    `- 任务 ${brief.taskId}「${context.taskTitle}」第 ${context.ordinal} 轮 · ${WORK_BRIEF_OUTCOME_LABELS[brief.outcome]} · ${facts.finishedAt ?? brief.createdAt ?? '时间未知'}`
  ]
  const factParts: string[] = []
  const stopReason = wakeFactText(facts.stopReason)
  if (stopReason) factParts.push(`停止原因：${stopReason}`)
  const hostNote = wakeFactText(facts.hostNote)
  if (hostNote) factParts.push(`宿主说明：${hostNote}`)
  const duration = wakeDurationText(facts.durationMs)
  if (duration) factParts.push(`耗时：${duration}`)
  if (factParts.length > 0) lines.push(`  事实：${factParts.join('；')}`)
  const report = brief.selfReport
  const reportParts: string[] = []
  if (report) {
    if (report.done) reportParts.push(`做成了什么：${report.done}`)
    if (report.remaining) reportParts.push(`没做完：${report.remaining}`)
    for (const issue of report.issues) {
      reportParts.push(`问题：[${WORK_BRIEF_ISSUE_TYPE_LABELS[issue.type]}] ${issue.text}`)
    }
    if (report.needsDecision) reportParts.push(`需要决定：${report.needsDecision}`)
    if (report.nextStep) reportParts.push(`建议下一步：${report.nextStep}`)
  }
  lines.push(
    reportParts.length > 0
      ? `  成员自述：${reportParts.join('；')}`
      : '  成员自述：这一轮成员没有留下自述'
  )
  if (brief.managerNote) lines.push(`  管家附言：${brief.managerNote}`)
  const text = lines.join('\n')
  if (text.length > WAKE_BRIEF_COMPACT_LIMIT) {
    return text.slice(0, WAKE_BRIEF_COMPACT_LIMIT) + '（已截断）'
  }
  return text
}

/** 归集结果：attached 是要附上的最新简报（最多 5 条），overflowIds 是超出上限、只列 id 的任务 */
interface WakeTaskBriefs {
  attached: Array<{ brief: WorkBrief; taskTitle: string; ordinal: number }>
  overflowIds: string[]
}

/**
 * 归集一批事件涉及的任务（V1.5 第二包 §2.1）：事件数据里有 taskId 的取它，否则看 ref 是不是
 * 当前项目里真实存在的任务 id（任务类事件的 ref 就是任务 id）。不属于当前项目的不附。
 * 每个任务取最新一条简报；没有简报（或简报损坏）的不附，也不占 5 个名额。
 */
function collectWakeTaskBriefs(store: AdeStore, events: readonly ManagerEventRecord[]): WakeTaskBriefs {
  const orderedTaskIds: string[] = []
  const seen = new Set<string>()
  for (const event of events) {
    const payload = parsePayload(event.payloadJson)
    const payloadTaskId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).taskId
        : undefined
    let taskId: string | null = null
    if (typeof payloadTaskId === 'string' && payloadTaskId) {
      const task = store.getTask(payloadTaskId)
      if (task && task.projectId === event.projectId) taskId = task.id
    } else if (event.ref) {
      const task = store.getTask(event.ref)
      if (task && task.projectId === event.projectId) taskId = task.id
    }
    if (!taskId || seen.has(taskId)) continue
    seen.add(taskId)
    orderedTaskIds.push(taskId)
  }
  const attached: WakeTaskBriefs['attached'] = []
  const overflowIds: string[] = []
  for (const taskId of orderedTaskIds) {
    const row = listBriefRowsForTask(store, taskId, 1)[0]
    if (!row) continue
    const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    if (!brief) continue
    const task = store.getTask(taskId)
    if (!task) continue
    if (attached.length >= WAKE_BRIEF_MAX_TASKS) {
      overflowIds.push(taskId)
      continue
    }
    attached.push({ brief, taskTitle: task.title, ordinal: countBriefRowsForTask(store, taskId) })
  }
  return { attached, overflowIds }
}

/**
 * 把整批事件对象原样渲染进 Manager 回合文本；不丢任何一条。
 * 上一次处理（崩溃或预算耗尽）已经生效的动作单独列出：模型只继续未完成的部分，不重复提交同一操作。
 * options.store 传入时（唯一的业务调用点持有 store），给每个涉及的任务附上最新一条工作简报；
 * 没有任何事件对得上带简报的任务时不追加任何行，渲染结果与改动前逐字一致。
 */
const OBLIGATION_FAILURE_REASON_KEYS = ['blockerText', 'reason', 'resultSummary', 'errorMessage', 'error'] as const
const OBLIGATION_EVENT_REASON_MAX_CHARS = 300

function clampEventReasonText(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  const chars = [...normalized]
  return chars.length > OBLIGATION_EVENT_REASON_MAX_CHARS
    ? `${chars.slice(0, OBLIGATION_EVENT_REASON_MAX_CHARS - 1).join('')}…`
    : normalized
}

/**
 * 按本批事件找关联义务（去重，保持首次出现的顺序）：
 * - member_turn_finished：先看 payload.obligationId，再按 manager_obligation_links(member_turn, ref) 反查；
 * - task_failed / task_review_ready / task_accepted：按 manager_obligation_links(task, ref) 反查。
 */
function collectBatchObligations(
  store: AdeStore,
  events: readonly ManagerEventRecord[]
): Array<{ obligation: ManagerRequestObligation; eventIndices: number[] }> {
  const order: string[] = []
  const byId = new Map<string, { obligation: ManagerRequestObligation; eventIndices: number[] }>()
  const add = (obligation: ManagerRequestObligation, index: number): void => {
    const existing = byId.get(obligation.id)
    if (existing) {
      if (!existing.eventIndices.includes(index)) existing.eventIndices.push(index)
      return
    }
    byId.set(obligation.id, { obligation, eventIndices: [index] })
    order.push(obligation.id)
  }
  for (const [index, event] of events.entries()) {
    const payload = parsePayload(event.payloadJson)
    const record =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null
    if (event.type === 'member_turn_finished') {
      const payloadObligationId =
        record && typeof record.obligationId === 'string' ? record.obligationId.trim() : ''
      if (payloadObligationId) {
        const byPayload = getObligationById(store, payloadObligationId)
        if (byPayload && byPayload.projectId === event.projectId) add(byPayload, index)
      }
      for (const linked of listObligationsForLink(store, event.projectId, 'member_turn', event.ref)) {
        add(linked, index)
      }
      continue
    }
    if (event.type === 'task_failed' || event.type === 'task_review_ready' || event.type === 'task_accepted') {
      for (const linked of listObligationsForLink(store, event.projectId, 'task', event.ref)) {
        add(linked, index)
      }
    }
  }
  return order.map((id) => byId.get(id)!)
}

function latestFailureReasonForEvents(
  events: readonly ManagerEventRecord[],
  eventIndices: readonly number[]
): string | null {
  for (let i = eventIndices.length - 1; i >= 0; i -= 1) {
    const event = events[eventIndices[i]!]
    if (!event) continue
    const payload = parsePayload(event.payloadJson)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue
    const record = payload as Record<string, unknown>
    for (const key of OBLIGATION_FAILURE_REASON_KEYS) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return clampEventReasonText(value)
    }
  }
  return null
}

/**
 * 本批事件有关联义务时，每个义务输出一段【原 CEO 请求】（V1.5 §5.7）：
 * 来源消息摘录、指定成员、当前状态与关联任务、最近失败原因，以及继续跟进的职责句。
 * 没有关联义务时不输出任何行（既有提示词逐字不变）。
 */
function appendOriginalCeoRequests(
  store: AdeStore,
  events: readonly ManagerEventRecord[],
  lines: string[]
): void {
  const items = collectBatchObligations(store, events)
  if (items.length === 0) return
  for (const item of items) {
    const view = buildObligationView(store, item.obligation)
    lines.push('【原 CEO 请求】')
    lines.push(`- 来源消息摘录（${view.obligation.sourceMessageId}）：${view.excerpt ?? '（来源消息缺失）'}`)
    lines.push(`- 指定成员：${view.designatedMemberName ?? '无'}`)
    const taskText =
      view.tasks.length > 0
        ? view.tasks.map((task) => `${task.title}（${task.status}）`).join('、')
        : '无'
    const attemptText = view.attemptCount > 0 ? `；已尝试 ${view.attemptCount} 次` : ''
    lines.push(`- 义务状态：${view.obligation.state}；关联任务：${taskText}${attemptText}`)
    const failureReason = latestFailureReasonForEvents(events, item.eventIndices) ?? view.lastFailureReason
    if (failureReason) lines.push(`- 最近失败原因：${failureReason}`)
    lines.push(
      '按管理技能继续跟进：查看 `get_task_briefs` 后恢复、改派、换人或重新委派；确实无可行方案再请求 CEO。'
    )
  }
}

export function renderManagerEventBatch(
  events: readonly ManagerEventRecord[],
  options: { priorActions?: readonly ManagerActionAppliedRecord[]; store?: AdeStore } = {}
): string {
  const lines: string[] = [
    '【经营事件唤醒】',
    '以下事件在同一批 Manager 回合中合并处理。请逐条核对并处理每一条事件，不得遗漏；面向 CEO 的中文回复请直接用任务标题/工单标题说明结论，不要把 eventId、task_xxx、wo_xxx、ast_xxx 等内部系统标识直接写进给用户看的正文里（关联任务卡片会由宿主自动附在消息下方）：'
  ]
  const validKinds = new Set<string>(ENGINE_FAILURE_KINDS)
  for (const [index, event] of events.entries()) {
    const payload = parsePayload(event.payloadJson)
    lines.push(
      `${index + 1}. ${JSON.stringify({
        eventId: event.eventId,
        type: event.type,
        ref: event.ref,
        occurredAt: event.occurredAt,
        stateVersion: event.stateVersion,
        ...(payload !== null ? { payload } : {})
      })}`
    )
    if (event.type === 'scheduled_check' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>
      const scheduledFor = typeof record.scheduledFor === 'string' ? record.scheduledFor : null
      const timezone = typeof record.timezone === 'string' ? record.timezone : null
      if (scheduledFor || timezone) {
        lines.push(
          `   ↳ 原排期：scheduledFor=${scheduledFor ?? 'unknown'}，timezone=${timezone ?? 'unknown'}。失败重跑沿用该原始排期时间与时区，不要改写成当前时刻。`
        )
      }
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const failure = (payload as Record<string, unknown>).failure
      if (failure && typeof failure === 'object' && !Array.isArray(failure)) {
        const record = failure as Record<string, unknown>
        if (typeof record.kind === 'string' && validKinds.has(record.kind)) {
          const kind = record.kind as Parameters<typeof engineRecoveryHint>[0]
          lines.push(
            `   ↳ 失败分类：failure.kind=${kind}，runtime=${typeof record.runtime === 'string' ? record.runtime : 'unknown'}，retryable=${String(record.retryable === true)}${typeof record.code === 'string' && record.code ? `，code=${record.code}` : ''}。恢复指引：${engineRecoveryHint(kind)}`
          )
          if (kind === 'model_unavailable') {
            const payloadRecord = payload as Record<string, unknown>
            const memberModelOverride = typeof payloadRecord.memberModelOverride === 'string'
              ? payloadRecord.memberModelOverride.trim()
              : ''
            if (memberModelOverride) {
              lines.push(`   ↳ 成员模型覆盖：${memberModelOverride}（仅影响该成员；同引擎默认模型的新成员不继承该覆盖）`)
            }
            lines.push('   ↳ 接续失败问询：delegate_member_work 必须沿用原 sourceMessageId 并带 retryOfTurnId=失败回合 turnId；缺少 retryOfTurnId 时原请求义务不会关闭。')
          }
        }
      }
    }
  }
  if (options.store) {
    const { attached, overflowIds } = collectWakeTaskBriefs(options.store, events)
    if (attached.length > 0) {
      lines.push('【任务最近的工作简报】（「事实」由宿主生成；「成员自述」是成员的说法，未经核实）')
      for (const item of attached) {
        lines.push(renderWorkBriefCompact(item.brief, { taskTitle: item.taskTitle, ordinal: item.ordinal }))
      }
      if (overflowIds.length > 0) {
        lines.push(
          `- 其余 ${overflowIds.length} 个任务也有工作简报：${overflowIds.join('、')}；可以用只读工具 get_task_briefs 按任务查看。`
        )
      }
    }
    appendOriginalCeoRequests(options.store, events, lines)
  }
  const priorActions = options.priorActions ?? []
  if (priorActions.length > 0) {
    lines.push(
      '【本批事件此前已经生效的动作】下面的动作已经生效，不要重复执行同样的操作（同一个 actionId 也不会再次生效）；只继续未完成的部分：'
    )
    for (const record of priorActions) {
      lines.push(
        `- ${record.actionId}（${record.actionKind} → ${record.targetRef}）：${record.receipt.reason ?? '已生效'}`
      )
    }
  }
  if (events.some((event) => event.attemptCount > 1)) {
    lines.push('【重试】这批事件此前处理失败过，原因见各事件的 lastError；请先判断上一次是否已经部分生效，再决定还需要做什么。')
  }
  if (events.some((event) => event.type === 'member_turn_finished')) {
    lines.push('成员回合已结束。重新委派失败问询时带上 retryOfTurnId=失败回合的 turnId 和原 sourceMessageId。请向用户确认该次结果，或要求返工；必须人工验收、发布或花费时只汇报，不能代签。同一任务若同时出现 task_review_ready，只确认一次。')
  }
  if (events.some((event) => event.type === 'task_comment_added')) {
    lines.push('CEO 在任务卡上留了评论。先读评论和任务现状再决定：需要返工就退回或改派，需要回答就回答并说明你做了什么，不需要处理就说明理由。评论没有同步到项目聊天时，不要把原文复述到项目聊天里。')
  }
  if (events.some((event) => event.type === 'member_turn_finished' || event.type === 'task_failed')) {
    lines.push('成员回合失败或任务失败时，先核对原因与原 CEO 请求；按管理技能继续解决（恢复、改派、换人、新建替补成员并重新委派），只有确实无法通过团队完成时才自己处理，直到交付或确实没有可行方案；只有需要 CEO 授权、经营决策、缺少外部凭据，或可行方案已耗尽时才请求 CEO 介入。')
    lines.push('失败事件 payload 里的 failure.kind 是宿主结构化失败分类（见上方「失败分类」行），优先结合它与恢复指引判断原因。')
  }
  if (events.some((event) => event.type === 'decision_resolved')) {
    lines.push('CEO 已对你提交的决策卡作出选择（decision_resolved，payload 里有 decisionId、optionKey、optionLabel、note 与宿主执行结果 effect）。按选中的选项继续完成被阻塞的步骤；选项带宿主执行结果时以 effect 为准，不要重复提交同一决策请求。')
  }
  if (events.some((event) => event.type === 'task_blocked')) {
    lines.push('有任务因为上游被取消而在等待，宿主不会自动取消它。请决定：用 propose_plan_patch 的 update_dependencies 改依赖、用 add_task 补一个替代任务并把下游接上去，或用 cancel_pending_task 明确取消；超出授权、预算或需要 CEO 决定时用 resolve_blocker（strategy=escalate）或 request_approval 升级；不需要处理就说明理由。')
  }
  lines.push('请结合当前经营上下文判断是否需要管理动作；没有把握时说明未处理问题或请求 CEO 确认。')
  return lines.join('\n')
}

/** 自动处理已用完：给用户一张可操作的待办卡片，说明卡在哪一条事件、原因是什么。 */
export function postManagerEventBlockedCard(store: AdeStore, event: ManagerEventRecord): BotMessage {
  const task = store.getTask(event.ref)
  const taskInProject = task && task.projectId === event.projectId ? task : null
  // 引擎报错原文对 CEO 没有直接意义：先按文本特征说一句人话；原文一个字不改，降为最后一行技术细节
  if (event.lastError?.includes(CODEX_AUTH_REQUIRED)) {
    return appendNeedsYou(store, event.projectId, {
      text: [taskInProject ? `「${taskInProject.title}」的管理请求已暂停。` : '管家请求已暂停。',
        CODEX_AUTH_REQUIRED, '实测通过后，请到项目看板的「项目设置」重试原请求。'].join('\n'),
      ...(taskInProject ? { actions: [openTaskAction(taskInProject.id)], taskId: taskInProject.id } : {})
    })
  }
  const explained = explainManagerError(event.lastError)
  const lines: string[] = [
    'Manager 事件处理已暂停，需要你处理。',
    `事件：${event.eventId}（${event.type}，关联 ${event.ref}）`,
    `原因：${explained.summary}`
  ]
  if (explained.hint) lines.push(`建议：${explained.hint}`)
  if (explained.detail) lines.push(`技术细节（排查用）：${explained.detail}`)
  lines.push(`已自动尝试 ${event.attemptCount} 次。处理完原因后，前往项目看板的「项目设置」重试。`)
  return appendNeedsYou(store, event.projectId, {
    text: lines.join('\n'),
    ...(taskInProject ? { actions: [openTaskAction(taskInProject.id)], taskId: taskInProject.id } : {})
  })
}

/**
 * 启动与定时检查：恢复过期的处理租约。进程在处理中退出的事件不会再有人提交，
 * 这里按与失败相同的规则排定重试或转为人工阻塞，并留下审计与待办。
 */
export function recoverManagerEvents(
  store: AdeStore,
  options: { nowMs?: number; maxAttempts?: number; projectId?: string } = {}
): ManagerEventRecovery[] {
  const recovered = recoverExpiredManagerEventLeases(store, options)
  for (const item of recovered) {
    store.recordAudit({
      projectId: item.event.projectId,
      actor: 'manager',
      action: 'manager.event_recovered',
      eventType: 'manager_event',
      decision: item.outcome === 'needs_manual' ? 'needs_you' : 'allowed',
      reason:
        item.outcome === 'needs_manual'
          ? `事件 ${item.event.eventId} 的处理者中途退出，自动重试已用完，转为人工处理`
          : `事件 ${item.event.eventId} 的处理者中途退出，已排定重试`,
      metadataJson: JSON.stringify({
        eventId: item.event.eventId,
        outcome: item.outcome,
        attemptCount: item.event.attemptCount,
        crashedTurnId: item.crashedTurnId,
        nextAttemptAt: item.nextAttemptAt
      })
    })
    if (item.outcome === 'needs_manual') postManagerEventBlockedCard(store, item.event)
  }
  return recovered
}

// ==================== 分发器 ====================

export interface ManagerEventTurnResult {
  result: ManagerTurnResult
  message: BotMessage
}

/** AA-05：长程续跑时随事件回合交给 runner 的上下文。 */
export interface ManagerEventLongRunTurnInput {
  /** 同一条续跑逻辑线的稳定键（项目 + 事件批次） */
  scopeKey: string
  /** 本次尝试可用的额度（单回合上限与原授权剩余取小） */
  budget: ManagerTurnBudget
  /** 续跑时领到的检查点与租约版本；首次尝试为 null */
  checkpointId: string | null
  leaseVersion: number | null
  /** 步骤级检查点快照；runner 负责把回调透传给 runManagerTurn */
  onCheckpoint: (snapshot: ManagerTurnCheckpointSnapshot) => void
}

export type ManagerEventTurnRunner = (input: {
  projectId: string
  text: string
  events: ManagerEventRecord[]
  turnId: string
  longRun?: ManagerEventLongRunTurnInput
}) => Promise<ManagerEventTurnResult>

/** AA-05：事件级长程续跑配置。不提供时保持旧的逐回合行为（不写检查点）。 */
export interface ManagerLongRunOptions {
  /** 原授权总额度：跨回合累计，不因重试或新回合重置。 */
  totalBudget: ManagerTurnBudget
  /** 单回合额度；缺省 DEFAULT_MANAGER_TURN_BUDGET。 */
  attemptBudget?: ManagerTurnBudget
  /**
   * 外部请求回执查询（可注入）。缺省只读本地成本账本。
   * 本地账本不能证明供应商实际扣费：真实对账接口需另行接入并验证。
   */
  lookupExternalReceipt?: (request: RunCheckpointExternalRequest) => RunCheckpointExternalReceipt
  /** 对账后可确认的费用总额：提供时替换检查点里的 null 费用（未知不得按 0）。 */
  reconciledCostUsd?: number | ((checkpoint: RunCheckpoint) => number | undefined)
  /** 额外的新增进展凭证（例如 CEO 补录的新材料）；没有时用上一回合的成功回执。 */
  newProgress?: (input: {
    projectId: string
    checkpoint: RunCheckpoint
    events: readonly ManagerEventRecord[]
  }) => string[]
}

export interface ManagerEventAdmission {
  allowed: boolean
  code?: string
  reason?: string
}

export interface ManagerEventDispatcherOptions {
  store: AdeStore
  runTurn: ManagerEventTurnRunner
  gate?: ManagerTurnGate
  windowMs?: number
  now?: () => number
  /** 每批最多取多少条 pending 事件（多的留在 pending 下一批继续，不丢）。 */
  batchSize?: number
  /** 租约时长；默认覆盖一次回合的最长耗时，回合期间自动续期。 */
  leaseMs?: number
  /** 一条事件最多自动处理几次（含第一次）；默认 3。 */
  maxAttempts?: number
  /** AA-05：启用持久检查点与跨回合总额度。缺省不启用（旧行为）。 */
  longRun?: ManagerLongRunOptions
  /**
   * 可选：领取前按当前状态再复核一次（例如调度检查的版本/授权/预算/关闭状态）。
   * 返回 allowed=false 的事件本轮不领取；由调用方决定保留 pending 还是撤回。
   */
  admission?: (event: ManagerEventRecord) => ManagerEventAdmission
}

export type ManagerEventDrainStatus = 'empty' | 'rate_limited' | 'processed' | 'failed'

export interface ManagerEventDrainResult {
  status: ManagerEventDrainStatus
  eventIds: string[]
  events?: ManagerEventRecord[]
  result?: ManagerTurnResult
  message?: BotMessage
  nextAllowedAt?: string
  error?: string
  remainingPending: number
  /** status 为 failed 时：retryable = 已排定重试，manual = 已转为人工阻塞 */
  failureKind?: 'retryable' | 'manual'
  /** 已排定重试的事件与下一次领取时间 */
  retryScheduled?: Array<{ eventId: string; attemptCount: number; nextAttemptAt: string }>
  /** 转为人工阻塞的事件 */
  needsManualEventIds?: string[]
  /** 租约版本已变（被恢复后重新领取）的迟到回执，只进了审计 */
  staleEventIds?: string[]
  /** 领取前复核未通过、本轮未领取的事件 */
  admissionDenied?: Array<{ eventId: string; code: string; reason: string }>
}

/** 合并跨回合的外部请求 ID：同一 requestId 以最新一次记录为准。 */
function mergeCheckpointExternalRequests(
  prior: readonly RunCheckpointExternalRequest[],
  next: readonly RunCheckpointExternalRequest[]
): RunCheckpointExternalRequest[] {
  const byId = new Map<string, RunCheckpointExternalRequest>()
  for (const request of prior) byId.set(request.requestId, { ...request })
  for (const request of next) byId.set(request.requestId, { ...request })
  return [...byId.values()]
}

export function createManagerEventDispatcher(options: ManagerEventDispatcherOptions): {
  drain(
    projectId: string,
    drainOptions?: { force?: boolean; nowMs?: number; ignoreWindowMs?: boolean }
  ): Promise<ManagerEventDrainResult>
  pendingCount(projectId: string): number
} {
  const { store } = options
  const windowMs = Math.max(0, Math.floor(options.windowMs ?? DEFAULT_MANAGER_EVENT_WINDOW_MS))
  const clock = options.now ?? (() => Date.now())
  const gate = options.gate ?? new ManagerTurnGate()
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 100))
  const leaseMs = Math.max(30, Math.floor(options.leaseMs ?? DEFAULT_MANAGER_EVENT_LEASE_MS))
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS))
  const retryTimers = new Map<string, { timer: NodeJS.Timeout; atMs: number }>()

  function clearRetryTimer(projectId: string): void {
    const entry = retryTimers.get(projectId)
    if (!entry) return
    clearTimeout(entry.timer)
    retryTimers.delete(projectId)
  }

  function schedulePendingRetry(projectId: string): void {
    try {
      // 最早的可处理时间取两者较早：退避中的 next_attempt_at，或窗口解锁时间
      // （确有被窗口挡住的 pending 事件、且窗口仍在阻挡时）。窗口型 rate_limited 不再
      // 只等 10 分钟周期 drain 漂移，到点精确唤醒；退避仍照常遵守。
      const backoffAt = getEarliestPendingManagerEventRetryAt(store, projectId)
      const pendingCount = countPendingManagerEvents(store, projectId)
      const lastProcessedAt = getLastManagerEventProcessedAt(store, projectId)
      const candidateMs: number[] = []
      if (backoffAt != null) {
        const backoffMs = Date.parse(backoffAt)
        if (Number.isFinite(backoffMs)) candidateMs.push(backoffMs)
      }
      if (pendingCount > 0 && lastProcessedAt != null) {
        const unblockMs = Date.parse(lastProcessedAt) + windowMs
        if (Number.isFinite(unblockMs) && unblockMs > clock()) candidateMs.push(unblockMs)
      }
      if (candidateMs.length === 0) {
        clearRetryTimer(projectId)
        return
      }
      const atMs = Math.min(...candidateMs)
      const existing = retryTimers.get(projectId)
      if (existing && existing.atMs === atMs) return
      clearRetryTimer(projectId)
      const delay = Math.max(0, atMs - clock())
      const timer = setTimeout(() => {
        retryTimers.delete(projectId)
        void drainPublic(projectId, { ignoreWindowMs: true }).catch(() => undefined)
      }, delay)
      timer.unref?.()
      retryTimers.set(projectId, { timer, atMs })
    } catch {
      // 存储已关闭或查询失败时不影响本次 drain 结果，后续仍有定时检查兜底。
    }
  }

  function drainPublic(
    projectId: string,
    drainOptions: { force?: boolean; nowMs?: number; ignoreWindowMs?: boolean } = {}
  ): Promise<ManagerEventDrainResult> {
    return gate.run(projectId, () => drainNow(projectId, drainOptions)).finally(() => {
      if (drainOptions.nowMs === undefined) schedulePendingRetry(projectId)
    })
  }

  async function drainNow(
    projectId: string,
    drainOptions: { force?: boolean; nowMs?: number; ignoreWindowMs?: boolean }
  ): Promise<ManagerEventDrainResult> {
    if (!store.getProject(projectId)) {
      return { status: 'empty', eventIds: [], remainingPending: 0, error: '项目不存在' }
    }
    const nowMs = drainOptions.nowMs ?? clock()
    const at = new Date(nowMs).toISOString()
    const force = drainOptions.force === true
    // 退避中的事件不到时间不会被领走；人工触发的 force 立即处理（尝试次数照常累加）
    const events = listPendingManagerEvents(store, projectId, batchSize, at, { includeNotDue: force })
    const remainingPending = countPendingManagerEvents(store, projectId)
    if (events.length === 0) {
      return { status: 'empty', eventIds: [], remainingPending }
    }
    const eventIds = events.map((event) => event.eventId)
    const lastProcessedAt = getLastManagerEventProcessedAt(store, projectId)
    const projectWindowMs = readProjectManagerEventWindowMs(store, projectId, windowMs)
    const priorityBypass = events.some((event) => event.priority === 'urgent' || event.priority === 'high')
    // ignoreWindowMs：只跳过窗口合并频控（用于成员回合完成后的即时接续唤醒），仍不忽略 next_attempt_at 退避
    // urgent / high 事件同样跳过合并窗口；退避与 ManagerTurnGate 仍然生效
    if (!force && drainOptions.ignoreWindowMs !== true && !priorityBypass && projectWindowMs > 0 && lastProcessedAt) {
      const lastMs = Date.parse(lastProcessedAt)
      if (Number.isFinite(lastMs) && nowMs - lastMs < projectWindowMs) {
        return {
          status: 'rate_limited',
          eventIds,
          events,
          nextAllowedAt: new Date(lastMs + projectWindowMs).toISOString(),
          remainingPending
        }
      }
    }

    // 领取前最后复核：不通过的事件本轮不领走（调用方可在 admission 中撤回 pending 事件）。
    let admittedIds = eventIds
    let admissionDenied: Array<{ eventId: string; code: string; reason: string }> = []
    if (options.admission) {
      admittedIds = []
      for (const event of events) {
        const verdict = options.admission(event)
        if (verdict.allowed) {
          admittedIds.push(event.eventId)
        } else {
          admissionDenied.push({
            eventId: event.eventId,
            code: verdict.code ?? 'ADMISSION_DENIED',
            reason: verdict.reason ?? '领取前复核未通过'
          })
        }
      }
      if (admittedIds.length === 0) {
        return {
          status: 'empty',
          eventIds: [],
          remainingPending: countPendingManagerEvents(store, projectId),
          ...(admissionDenied.length > 0 ? { admissionDenied } : {})
        }
      }
    }

    // 领取：只有仍为 pending 且到了时间的事件才会被领走，每个事件带上新的租约版本
    const turnId = `mgr_event_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const claims = claimManagerEvents(store, projectId, admittedIds, turnId, {
      leaseMs,
      at,
      includeNotDue: force
    })
    if (claims.length === 0) {
      // 都被别的处理者领走了（例如旧租约刚被恢复）：这一轮无事可做
      return { status: 'empty', eventIds: [], remainingPending: countPendingManagerEvents(store, projectId) }
    }
    const claimedEvents = claims.map((claim) => claim.event)
    const claimedIds = claimedEvents.map((event) => event.eventId)
    return holdManagerEventLeases(store, projectId, claims, { leaseMs, now: () => new Date(clock()).toISOString() }, async () => {
        // 先核对此前每个回合（崩溃、失败或预算耗尽）已经生效的动作回执，让模型只继续未完成的部分
        const priorActions = listManagerActionsByTurns(
          store,
          projectId,
          claims.flatMap((claim) => claim.priorTurnIds)
        )
        const text = renderManagerEventBatch(claimedEvents, { priorActions, store })
        let turn: ManagerEventTurnResult | undefined
        let failure: ManagerTurnFailure | undefined

        const longRun = options.longRun
        const longRunScopeKey = longRun ? managerEventLongRunScopeKey(projectId, claimedEvents) : null
        const longRunNowMs = drainOptions.nowMs ?? clock()
        const linkedTask = claimedEvents.length === 1 ? store.getTask(claimedEvents[0]!.ref) : null
        const linkedTaskId = linkedTask && linkedTask.projectId === projectId ? linkedTask.id : null
        const checkpointSettings = longRun ? getManagerSettings(store, projectId) : null
        const checkpointBinding = longRun ? store.getRuntimeBinding('coordinator', projectId) : null
        const checkpointBase =
          longRun && checkpointSettings && checkpointBinding
            ? {
                inputVersion: managerEventInputVersion(claimedEvents),
                baselineVersion: managerEventBaselineVersion(claimedEvents),
                policyFingerprint: managerPolicyFingerprint(checkpointSettings),
                configFingerprint: managerConfigFingerprint(checkpointBinding),
                budget: managerBudgetToCheckpointBudget(longRun.totalBudget)
              }
            : null
        let longRunLease: RunCheckpointLease | null = null
        let longRunPriorUsage: RunCheckpointUsage = { ...EMPTY_RUN_CHECKPOINT_USAGE }
        let longRunBaseExternalRequests: RunCheckpointExternalRequest[] = []
        let longRunBaseAcceptedOutputs: unknown[] = []
        let longRunBlocked: { code: string; reason: string } | null = null
        let plannedAttemptBudget: ManagerTurnBudget = longRun?.attemptBudget ?? DEFAULT_MANAGER_TURN_BUDGET

        if (longRun && longRunScopeKey && checkpointBase) {
          const latest = getLatestRunCheckpoint(store, 'manager_event', longRunScopeKey)
          if (latest && (latest.status === 'active' || latest.status === 'waiting')) {
            const receipts = latest.externalRequests
              .filter((request) => request.status === 'unknown' || request.status === 'reserved')
              .map((request) =>
                longRun.lookupExternalReceipt
                  ? longRun.lookupExternalReceipt(request)
                  : managerExternalReceiptFromLedger(store, projectId, request)
              )
            const reconciledCostUsd =
              typeof longRun.reconciledCostUsd === 'function'
                ? longRun.reconciledCostUsd(latest)
                : longRun.reconciledCostUsd
            const decision = evaluateRunCheckpointResume(latest, {
              nowMs: longRunNowMs,
              ...checkpointBase,
              newProgress: longRun.newProgress
                ? longRun.newProgress({ projectId, checkpoint: latest, events: claimedEvents })
                : [],
              externalReceipts: receipts,
              ...(reconciledCostUsd !== undefined ? { reconciledCostUsd } : {})
            })
            if (decision.allowed) {
              const claimedLease = claimRunCheckpointLease(store, latest.id, {
                owner: turnId,
                nowMs: longRunNowMs,
                leaseMs,
                expectedLeaseVersion: latest.leaseVersion
              })
              if (claimedLease.ok) {
                longRunLease = claimedLease.lease
                longRunPriorUsage = decision.usage
                longRunBaseExternalRequests = decision.externalRequests
                longRunBaseAcceptedOutputs = [...latest.acceptedOutputs]
                plannedAttemptBudget = managerAttemptBudgetForRemaining(
                  longRun.attemptBudget ?? DEFAULT_MANAGER_TURN_BUDGET,
                  decision.remaining
                )
              } else {
                longRunBlocked = { code: claimedLease.code, reason: '检查点租约不可用：' + claimedLease.code }
              }
            } else {
              longRunBlocked = { code: decision.code, reason: decision.reason }
            }
            if (longRunBlocked) {
              updateRunCheckpointStatus(store, latest.id, 'waiting', {
                reason: longRunBlocked.code + ': ' + longRunBlocked.reason,
                nowMs: longRunNowMs
              })
              store.recordAudit({
                projectId,
                actor: 'manager',
                action: 'manager.longrun_checkpoint_waiting',
                eventType: 'manager_event',
                decision: 'needs_you',
                reason: '长程检查点等待人工：' + longRunBlocked.code + ' ' + longRunBlocked.reason,
                metadataJson: JSON.stringify({
                  checkpointId: latest.id,
                  checkpointSeq: latest.seq,
                  scopeKey: longRunScopeKey,
                  code: longRunBlocked.code,
                  turnId
                })
              })
            }
          }
        }

        const persistSnapshot = (snapshot: ManagerTurnCheckpointSnapshot): void => {
          if (!longRun || !longRunScopeKey || !checkpointBase) return
          const elapsedMs = Math.max(0, clock() - snapshot.budgetState.startedAtMs)
          const usage = addManagerAttemptUsage(longRunPriorUsage, snapshot.budgetState, elapsedMs)
          const externalRequests = mergeCheckpointExternalRequests(
            longRunBaseExternalRequests,
            snapshot.externalRequests
          )
          const pendingActions = snapshot.pendingActionIds.map((id) => ({
            id,
            kind: 'action' as const
          }))
          saveRunCheckpoint(store, {
            projectId,
            taskId: linkedTaskId,
            runId: null,
            scope: 'manager_event',
            scopeKey: longRunScopeKey,
            attemptKey: turnId,
            status: 'active',
            ...checkpointBase,
            acceptedOutputs: longRunBaseAcceptedOutputs,
            usage,
            externalRequests,
            pendingActions,
            nextAction:
              pendingActions.length > 0
                ? '继续处理 ' + pendingActions.length + ' 个未决动作'
                : '继续 Manager 回合以完成剩余工作',
            progressEvidence: snapshot.progressEvidence,
            reason: snapshot.stopReason ? '预算耗尽：' + snapshot.stopReason : '步骤检查点（回合进行中）'
          })
        }

        if (longRunBlocked) {
          failure = {
            kind: 'manual',
            reason: '长程检查点等待人工（' + longRunBlocked.code + '）：' + longRunBlocked.reason
          }
        } else if (!managerEventClaimsStillHeld(
          store,
          projectId,
          claims,
          new Date(drainOptions.nowMs ?? clock()).toISOString()
        )) {
          auditStaleManagerTurnLease(store, projectId, turnId)
          failure = {
            kind: 'manual',
            reason: '租约已失效，本回合不调用模型'
          }
        } else {
          try {
            turn = await options.runTurn({
              projectId,
              text,
              events: claimedEvents,
              turnId,
              ...(longRun && longRunScopeKey
                ? {
                    longRun: {
                      scopeKey: longRunScopeKey,
                      budget: plannedAttemptBudget,
                      checkpointId: longRunLease?.checkpointId ?? null,
                      leaseVersion: longRunLease?.leaseVersion ?? null,
                      onCheckpoint: persistSnapshot
                    }
                  }
                : {})
            })
            const outcome = managerTurnOutcome(turn.result)
            if (outcome.kind === 'retryable' || outcome.kind === 'manual') failure = outcome
          } catch (err) {
            failure = thrownManagerTurnOutcome(err)
          }
        }

        const completedAt = new Date(drainOptions.nowMs ?? clock()).toISOString()
        if (failure === undefined) {
          if (!turn) throw new Error('Manager 回合没有返回结果')
          if (longRun && longRunScopeKey) {
            // 步骤快照可能已经为本回合建了一行检查点：成功提交时把这一行也标记为 completed，
            // 否则最新行仍是 active，会被下一次同逻辑线事件误当成可续跑状态。
            const latestCheckpoint = getLatestRunCheckpoint(store, 'manager_event', longRunScopeKey)
            if (
              latestCheckpoint &&
              latestCheckpoint.attemptKey === turnId &&
              (latestCheckpoint.status === 'active' || latestCheckpoint.status === 'waiting')
            ) {
              updateRunCheckpointStatus(store, latestCheckpoint.id, 'completed', {
                reason: 'Manager 回合完成并提交',
                nowMs: clock()
              })
            }
            if (longRunLease) {
              finishRunCheckpoint(store, longRunLease, 'completed', {
                reason: 'Manager 回合完成并提交',
                nowMs: clock()
              })
            }
          }
          const commit = completeManagerEvents(store, projectId, claims, completedAt)
          markMemberWorkTurnsConfirmed(store, projectId, commit.applied)
          if (commit.stale.length > 0) auditStaleReceipts(store, projectId, turnId, commit.stale)
          try {
            applyCeoRequestObligationReplies(store, projectId, claimedEvents, turnId, turn.result.questions)
          } catch {
            // 义务推进失败不影响事件提交
          }
          return {
            status: 'processed',
            eventIds: commit.applied,
            events: claimedEvents,
            result: turn.result,
            message: turn.message,
            remainingPending: countPendingManagerEvents(store, projectId),
            ...(commit.stale.length > 0 ? { staleEventIds: commit.stale } : {})
          }
        }

        // AA-05：失败提交前先把本次跨回合用量、回执 ID、未决动作与下一动作写入检查点。
        if (longRun && !longRunBlocked && longRunScopeKey && checkpointBase) {
          let savedCheckpointId: string | null = null
          if (turn) {
            const attemptEvidence = managerProgressEvidenceFromResult(turn.result)
            // 只对预算耗尽或有新增进展的失败落检查点；没有任何进展的一次性普通失败仍走既有
            // 事件重试上限（例如短暂 CLI 错误、或撤权后下一回合应先按新策略得到拒绝回执），
            // 不把既有「有限重试后按新策略核验」提前变成人工阻塞。
            if (turn.result.stopReason !== null || attemptEvidence.length > 0) {
              const elapsedMs = Math.max(0, clock() - turn.result.budgetState.startedAtMs)
              const usage = addManagerAttemptUsage(longRunPriorUsage, turn.result.budgetState, elapsedMs)
              const pendingActions = managerPendingActionsFromResult(turn.result)
              const acceptedOutputs = [
                ...longRunBaseAcceptedOutputs,
                ...managerAcceptedOutputsFromResult(turn.result)
              ]
              const externalRequests = mergeCheckpointExternalRequests(
                longRunBaseExternalRequests,
                managerExternalRequestsFromResult(turn.result)
              )
              const saved = saveRunCheckpoint(store, {
                projectId,
                taskId: linkedTaskId,
                runId: null,
                scope: 'manager_event',
                scopeKey: longRunScopeKey,
                attemptKey: turnId,
                status: failure.kind === 'retryable' ? 'active' : 'waiting',
                ...checkpointBase,
                acceptedOutputs,
                usage,
                externalRequests,
                pendingActions,
                nextAction:
                  pendingActions.length > 0
                    ? '继续处理 ' + pendingActions.length + ' 个未决动作'
                    : '从检查点继续 Manager 回合',
                progressEvidence: attemptEvidence,
                reason:
                  'Manager 回合中止：' +
                  (turn.result.stopReason ?? 'error') +
                  '；失败类型 ' +
                  failure.kind
              })
              savedCheckpointId = saved.checkpoint.id
            }
          }
          if (longRunLease) {
            if (savedCheckpointId && savedCheckpointId !== longRunLease.checkpointId) {
              finishRunCheckpoint(store, longRunLease, 'superseded', {
                reason: '已由后续检查点接续',
                nowMs: clock()
              })
            } else if (failure.kind === 'manual') {
              finishRunCheckpoint(store, longRunLease, 'waiting', {
                reason: failure.reason,
                nowMs: clock()
              })
            } else {
              releaseRunCheckpointLease(store, longRunLease)
            }
          }
        }

        const commit = commitFailedManagerTurn(store, projectId, claims, failure, {
          turnId,
          at: completedAt,
          maxAttempts
        })
        return {
          status: 'failed',
          eventIds: claimedIds,
          events: claimedEvents,
          ...(turn ? { result: turn.result, message: turn.message } : {}),
          error: failure.reason,
          remainingPending: countPendingManagerEvents(store, projectId),
          failureKind: failure.kind,
          retryScheduled: commit.rescheduled,
          needsManualEventIds: commit.needsManual,
          ...(commit.stale.length > 0 ? { staleEventIds: commit.stale } : {})
        }
    })
  }

  return {
    drain(projectId, drainOptions = {}) {
      return drainPublic(projectId, drainOptions)
    },
    pendingCount(projectId) {
      return countPendingManagerEvents(store, projectId)
    }
  }
}

/**
 * 把一次没完成的回合记入事件：排定重试，或转为人工阻塞并给待办卡片；留下审计。
 * 登录失效、额度用完这类原因重试也不会好，第一次失败就直接交给人工。
 * CEO 请求与后台事件共用这一个提交入口；租约版本对不上的迟到回执只进审计。
 */
export function commitFailedManagerTurn(
  store: AdeStore,
  projectId: string,
  claims: readonly ManagerEventClaim[],
  failure: ManagerTurnFailure,
  options: { turnId: string; at?: string; maxAttempts?: number }
): ManagerEventFailureCommit {
  const recovery = failure.failure ? engineRecoveryPolicy(failure.failure.kind) : null
  const configuredMaxAttempts = options.maxAttempts ?? DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS
  const maxAttempts = recovery && recovery.maxAttempts > 0
    ? Math.min(configuredMaxAttempts, recovery.maxAttempts + 1)
    : configuredMaxAttempts
  const commit = failManagerEvents(store, projectId, claims, {
    error: failure.reason,
    ...(options.at ? { at: options.at } : {}),
    maxAttempts,
    ...(recovery?.backoffMs ? { backoffMs: recovery.backoffMs } : {}),
    ...(failure.failure?.retryAfterMs != null ? { retryAfterMs: failure.failure.retryAfterMs } : {}),
    manual: failure.kind === 'manual'
  })
  for (const eventId of commit.needsManual) {
    const blocked = getManagerEvent(store, eventId)
    if (blocked) postManagerEventBlockedCard(store, blocked)
  }
  store.recordAudit({
    projectId,
    actor: 'manager',
    action: 'manager.event_turn_failed',
    eventType: 'manager_event',
    decision: commit.needsManual.length > 0 ? 'needs_you' : 'blocked',
    reason: failure.reason,
    metadataJson: JSON.stringify({
      turnId: options.turnId,
      failureKind: failure.kind,
      rescheduled: commit.rescheduled,
      needsManual: commit.needsManual,
      stale: commit.stale
    })
  })
  auditStaleReceipts(store, projectId, options.turnId, commit.stale)
  return commit
}

/**
 * 回合期间持有事件租约：回合可能跑得比租约久，持有期间按租约的三分之一周期续期；
 * 回合一结束（正常返回、失败或抛出）就停止续期，结果由调用方按租约版本提交。
 * CEO 请求与后台事件共用这一个入口。
 */
export async function holdManagerEventLeases<T>(
  store: AdeStore,
  projectId: string,
  claims: readonly ManagerEventClaim[],
  options: { leaseMs: number; now?: () => string },
  run: () => Promise<T>
): Promise<T> {
  const renewTimer = setInterval(() => {
    try {
      renewManagerEventLeases(store, projectId, claims, {
        leaseMs: options.leaseMs,
        ...(options.now ? { at: options.now() } : {})
      })
    } catch {
      // 续期失败不影响当前回合；提交结果时仍按租约版本校验
    }
  }, Math.max(10, Math.floor(options.leaseMs / 3)))
  renewTimer.unref?.()
  try {
    return await run()
  } finally {
    clearInterval(renewTimer)
  }
}

/** 领取后、调用模型前：租约版本仍属于这次领取且尚未过期。 */
export function managerEventClaimsStillHeld(
  store: AdeStore,
  projectId: string,
  claims: readonly Pick<ManagerEventClaim, 'eventId' | 'leaseVersion'>[],
  nowIsoValue: string = new Date().toISOString()
): boolean {
  if (claims.length === 0) return false
  for (const claim of claims) {
    const row = store.db
      .prepare(
        `SELECT status, lease_version, lease_expires_at
           FROM manager_events
          WHERE project_id = ? AND event_id = ?`
      )
      .get(projectId, claim.eventId) as
      | { status?: string; lease_version?: number; lease_expires_at?: string | null }
      | undefined
    if (!row || row.status !== 'processing') return false
    if (Number(row.lease_version) !== claim.leaseVersion) return false
    if (row.lease_expires_at && row.lease_expires_at <= nowIsoValue) return false
  }
  return true
}

export function managerTurnLeaseHeld(
  store: AdeStore,
  projectId: string,
  turnId: string,
  nowIsoValue: string = new Date().toISOString()
): boolean {
  const rows = store.db
    .prepare(
      `SELECT status, lease_expires_at
         FROM manager_events
        WHERE project_id = ? AND turn_id = ?`
    )
    .all(projectId, turnId) as Array<{ status?: string; lease_expires_at?: string | null }>
  if (rows.length === 0) return true
  return rows.every(
    (row) =>
      row.status === 'processing' &&
      (!row.lease_expires_at || row.lease_expires_at > nowIsoValue)
  )
}

export function auditStaleManagerTurnLease(store: AdeStore, projectId: string, turnId: string): void {
  store.recordAudit({
    projectId,
    actor: 'manager',
    action: 'manager.lease_stale_skip_model',
    eventType: 'manager_event',
    decision: 'blocked',
    reason: '租约已失效，跳过模型调用',
    metadataJson: JSON.stringify({ turnId })
  })
}

/** 迟到的回执：租约版本已变，说明这条事件已被恢复并重新领取；只留审计，不生效。 */
function auditStaleReceipts(store: AdeStore, projectId: string, turnId: string, eventIds: readonly string[]): void {
  if (eventIds.length === 0) return
  store.recordAudit({
    projectId,
    actor: 'manager',
    action: 'manager.event_stale_receipt',
    eventType: 'manager_event',
    decision: 'blocked',
    reason: '回合持有的租约已过期，事件已被重新领取；这次提交不生效',
    metadataJson: JSON.stringify({ turnId, eventIds })
  })
}
