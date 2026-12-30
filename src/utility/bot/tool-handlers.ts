import { workflowCapacity } from '../executor/workflow-capacity'
import { workflowRunBatchStatus, workflowBatchTerminal } from '../db/workflow-runs'
import type { BotMessage, RuntimeBinding } from '../../shared/contracts'
import type { WorkflowRunRow } from '../db/workflow-runs'
import type { AdeStore } from '../db/store'
import { MEMORY_PROMPT_HEADING } from '../memory/prompt-memory'
import type {
  AdeBotToolHandlers,
  AdeProjectReadSection,
  AdeWorkflowCancelOutcome,
  AdeWorkflowDecisionOutcome,
  AdeWorkflowItemView,
  AdeWorkflowRetryOutcome,
  AdeWorkflowStatusOutcome
} from '../mcp/bot-tools'
import {
  capContextReadOutcome,
  capContextSearchOutcome,
  type AdeContextReadOutcome,
  type AdeContextSearchOutcome
} from '../mcp/context-tools'
import { isContextIndexKind, type ContextIndexKind } from '../search/context-index'
import { readContextItem, searchContext } from '../search/context-query'
import type { RunItemStatus, WorkflowBatchStatus, WorkflowHostDeps } from '../executor/workflow-host'
import type { DecisionOutcome } from '../workflow/run'
import { getProjectWorkflowHost } from '../executor/workflow-host'
import { reopenWorkflowTaskForAdvance, workflowAdvanceDependencyReason } from '../executor/workflow-start'
import { isBrainCliRuntime, type InterpretResult } from './conversation'
import { buildConversationContext, renderContextAsText } from './context'
import { currentTurnAudience } from './turn-audience'
import { proposeWorkOrder, recordMetrics } from './operating-tools'
import { handleInterpreted, type TurnHandlerDeps } from './turns'
import {
  createWorkflowDecisionConfirmationLookup,
  recordWorkflowDecisionRelay,
  verifyWorkflowDecisionConfirmation,
  type WorkflowDecisionConfirmationView
} from './workflow-decision-approval'

// ==================== 管家级工具的宿主执行器（spec 管家动作化 §6.1 / §6.2） ====================
//
// 工具调用翻译成对应的 InterpretResult，复用 handleInterpreted 现有入口执行：
// 模型只表达，不执行。项目此刻是否暂停 / 正忙由 handleInterpreted 里现有的判断决定，
// 执行器只通过「依赖有没有被触发」辨认结果，不自己再抄一遍状态判断。
// 定目标只出计划预览；CEO 确认之后才创建任务（postPlanCard / startGoalPlan 现有闸门不变）。

/** 只读项目内容的总长度上限；超过截断并在结果里注明 */
const MAX_PROJECT_READ_CHARS = 20_000

/** 项目事实各节（renderContextAsText 的节标题） */
const FACTS_HEADINGS = ['【项目】', '【账号与阶段目标】', '【SKU】', '【当前周期】', '【关键结果】', '【目标当前得分】']
/** 待办各节 */
const TODOS_HEADINGS = ['【等着 CEO 处理的任务】', '【待审批】', '【正在执行的任务】']

export interface BotToolHandlerOptions {
  store: AdeStore
  /** Bot 运行时的回合处理依赖（runtime.ts 组装）；动作执行走同一份 */
  turnDeps: TurnHandlerDeps
  /**
   * Workflow 宿主装配依赖（V1.5-05C）：四个 Workflow 管家工具经 workflow-host 的登记处
   * 操作本项目唯一的协调器。未装配时工具如实返回不可用，不假装查询或操作。
   */
  workflowHostDeps?: WorkflowHostDeps
  /**
   * 05D D2：决定或重试让运行重新推进之后调用。运行再停靠时由它把状态回写到任务并唤醒循环；
   * 不传时只操作运行，不回写（测试与未装配的宿主）。
   */
  onWorkflowAdvanced?: (projectId: string, runId: string) => void
}

interface HandledRun {
  messages: BotMessage[]
  /** 被监视的依赖是否被 handleInterpreted 触发（触发 = 动作真的执行了） */
  fired: boolean
}

type WatchedDep = 'startGoalPlan' | 'pauseProject' | 'resumeProject'

/**
 * 用带哨兵的依赖跑一次 handleInterpreted：被监视的依赖被调用时置 fired。
 * 这样「暂停中 / 正忙被挡下」与「真的执行了」的区分完全来自 handleInterpreted
 * 自己的判断，状态也严格在动作到达时读（spec §6.2）。
 */
function runInterpretedWithWatch(
  options: BotToolHandlerOptions,
  projectId: string,
  interpreted: InterpretResult,
  binding: RuntimeBinding,
  watched: WatchedDep
): HandledRun {
  let fired = false
  const base = options.turnDeps
  const deps: TurnHandlerDeps =
    watched === 'startGoalPlan'
      ? {
          ...base,
          startGoalPlan: (pid, text, runBinding, planOptions) => {
            fired = true
            return base.startGoalPlan(pid, text, runBinding, planOptions)
          }
        }
      : watched === 'pauseProject'
        ? {
            ...base,
            pauseProject: (pid) => {
              fired = true
              return base.pauseProject(pid)
            }
          }
        : {
            ...base,
            resumeProject: (pid) => {
              fired = true
              return base.resumeProject(pid)
            }
          }
  const messages = handleInterpreted(deps, projectId, '', interpreted, binding)
  return { messages, fired }
}

/** 动作被挡下时，CEO 看到的那条提示就是给模型的原因 */
function reasonOf(messages: BotMessage[]): string {
  const text = messages
    .map((message) => message.text)
    .join('；')
    .trim()
  return text || '项目当前状态不允许这个动作。'
}

function lastMessageOrThrow(messages: BotMessage[], what: string): BotMessage {
  const last = messages[messages.length - 1]
  if (!last) throw new Error(what + '没有落库，不能谎报成功')
  return last
}

interface RenderedSection {
  heading: string
  lines: string[]
}

/** renderContextAsText 的输出按「【」开头的节标题切块（recent:'none' 时没有最近对话节） */
function splitRenderedSections(text: string): RenderedSection[] {
  const sections: RenderedSection[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('【')) {
      sections.push({ heading: line, lines: [] })
    } else if (sections.length > 0) {
      sections[sections.length - 1]!.lines.push(line)
    }
  }
  return sections
}

function sectionGroupOf(heading: string): AdeProjectReadSection | null {
  if (heading.startsWith(MEMORY_PROMPT_HEADING)) return 'memory'
  if (FACTS_HEADINGS.some((fact) => heading.startsWith(fact))) return 'facts'
  if (TODOS_HEADINGS.some((todo) => heading.startsWith(todo))) return 'todos'
  return null
}

function renderProjectSection(text: string, section: Exclude<AdeProjectReadSection, 'all'>): string {
  const picked = splitRenderedSections(text).filter(
    (rendered) => sectionGroupOf(rendered.heading) === section
  )
  return picked
    .map((rendered) => [rendered.heading, ...rendered.lines].join('\n'))
    .join('\n')
    .trim()
}

function boundedProjectContent(text: string): { content: string; truncated: boolean } {
  if (text.length <= MAX_PROJECT_READ_CHARS) {
    return { content: text, truncated: false }
  }
  return {
    content: text.slice(0, MAX_PROJECT_READ_CHARS) + `\n…（内容超过 ${MAX_PROJECT_READ_CHARS} 字符上限，已截断）`,
    truncated: true
  }
}

// ==================== Workflow 管家工具（V1.5-05C） ====================
//
// 四个工具全部经 workflow-host 的登记处操作本项目唯一的协调器；项目身份由宿主从会话
// 绑定后传入，参数里只有 runId / requestId / itemId / approvalId。作用域先于一切操作：运行行
// 不属于当前绑定的项目时按「不存在」拒绝，不返回任何状态（越权与查无是同一句话）。
// 输出如实：source === 'stored' 写明「库里的投影，未决调用与推进次数未知」，null 不渲染成
// 「没有」；cancelling 写明「取消中，尚有在途调用」，不写成「已取消」。取消与决定写审计。
// 05D D4 复审修正 D4-01：决定工具只转达人已经做出的决定——动作与候选摘要取自确认卡上人的
// 裁决（bot/workflow-decision-approval.ts），宿主再与协调器当前的待审停靠逐项比对；
// 模型给的 approvalId 只是指向那张卡的线索，没有卡、卡还在等人、卡对不上或绑的是旧候选都不推进。

const WORKFLOW_HOST_DEPS_MISSING =
  '宿主还没有装配 Workflow 执行依赖（workflowHostDeps），Workflow 工具暂时不可用。'

/** 批次状态的如实说明：词汇与协调器（05 规格 §7.1）一致，不另造状态名。 */
function batchStatusText(batchStatus: WorkflowBatchStatus): string {
  switch (batchStatus) {
    case 'running':
      return '推进中'
    case 'paused':
      return '停在审批：等待决定，没有新的派工'
    case 'cancelling':
      return '取消中：取消意图已登记，还有在途调用，尚未停止（不要当作已取消）'
    case 'needs_review':
      return '待处理：可运行项已耗尽，有条目缺必需产物，等人工处理'
    case 'succeeded':
      return '全部完成'
    case 'partial':
      return '部分成功（终态）：默认不可整批签收'
    case 'failed':
      return '全部失败'
    case 'cancelled':
      return '已取消（批次保留成功项与费用）'
  }
}

const NO_CONFIRMATION: WorkflowDecisionConfirmationView = { approvalId: null, approvalStatus: null }

/** 协调器的条目状态透出成工具视图：unresolvedCalls / drives 原样保留，null 就是未知。 */
function itemViewOf(
  item: RunItemStatus,
  confirmation: WorkflowDecisionConfirmationView = NO_CONFIRMATION
): AdeWorkflowItemView {
  return {
    itemId: item.itemId,
    state: item.state,
    unresolvedCalls: item.unresolvedCalls,
    drives: item.drives,
    ...(item.error !== undefined ? { error: item.error } : {}),
    ...(item.gaps !== undefined ? { gaps: item.gaps } : {}),
    ...(item.pendingReview
      ? {
          pendingReview: {
            stepId: item.pendingReview.stepId,
            actions: item.pendingReview.actions,
            candidateDigest: item.pendingReview.candidateDigest,
            revision: item.pendingReview.revision,
            approvalId: confirmation.approvalId,
            approvalStatus: confirmation.approvalStatus
          }
        }
      : {})
  }
}

/** 确认卡的状态写给模型看：人裁决了没有。 */
function confirmationNote(confirmation: WorkflowDecisionConfirmationView): string {
  if (confirmation.approvalStatus === null) return '确认卡还没有生成'
  const card = `确认卡 ${confirmation.approvalId}`
  switch (confirmation.approvalStatus) {
    case 'pending':
      return `${card}：等人裁决`
    case 'approved':
      return `${card}：人已批准`
    case 'rejected':
      return `${card}：人已驳回`
    default:
      return `${card}：已失效`
  }
}

function workflowError(error: unknown): { status: 'error'; reason: string } {
  return { status: 'error', reason: error instanceof Error ? error.message : String(error) }
}

/**
 * 作用域内的运行行：不存在与属于别的项目是同一个回答——调用方只得到「不在当前项目」，
 * 拿不到别的项目的任何状态（含存在与否）。
 */
function scopedRunOf(options: BotToolHandlerOptions, projectId: string, runId: string): WorkflowRunRow | null {
  const row = options.store.getWorkflowRun(runId)
  return row && row.projectId === projectId ? row : null
}

function auditWorkflowAction(
  options: BotToolHandlerOptions,
  input: {
    projectId: string
    taskId: string | null
    action: string
    eventType: string
    decision: 'allowed' | 'blocked'
    reason: string
    runId: string
    itemId?: string
    extra?: Record<string, unknown>
  }
): void {
  options.store.recordActivity({
    projectId: input.projectId,
    taskId: input.taskId,
    actor: 'bot',
    action: input.action,
    eventType: input.eventType,
    decision: input.decision,
    reason: input.reason,
    metadata: {
      runId: input.runId,
      ...(input.itemId ? { itemId: input.itemId } : {}),
      ...(input.extra ?? {})
    }
  })
}

/**
 * 越权或查无的写操作被拒：记在调用方自己的项目下，只带调用方给出的运行标识，不带任何状态。
 * 与仓库里其它被拒的流转一样留痕——管家拿着不属于本项目的运行标识来取消、转达决定或重试，
 * 是事后要能查到的事。只读的状态查询不记。
 */
function refuseWorkflowTool(
  options: BotToolHandlerOptions,
  projectId: string,
  input: { action: string; eventType: string; runId: string; verb: string }
): { status: 'error'; reason: string } {
  const reason = `运行 ${input.runId} 不存在于当前项目，不能${input.verb}`
  auditWorkflowAction(options, {
    projectId,
    taskId: null,
    action: input.action,
    eventType: input.eventType,
    decision: 'blocked',
    reason,
    runId: input.runId
  })
  return { status: 'error', reason }
}

/** 05D D2：让停靠的运行重新推进；协调器拒绝时把任务停回原状，拒绝原样抛出。 */
function attemptWorkflowAdvance<T>(restoreParkedTask: () => void, advance: () => T): T {
  try {
    return advance()
  } catch (error) {
    restoreParkedTask()
    throw error
  }
}

/**
 * 组装管家级工具的执行器。 Bot 的绑定在执行时取（getRuntimeBinding），取不到或
 * 不是外部 Agent 时如实返回错误，不兜底（不用内置规则顶替，也不猜默认绑定）。
 */
export function createBotToolHandlers(options: BotToolHandlerOptions): AdeBotToolHandlers {
  const { store } = options

  function bindingOf(projectId: string): RuntimeBinding {
    return store.getRuntimeBinding('coordinator', projectId)
  }

  return {
    async goalPropose(projectId, args) {
      const binding = bindingOf(projectId)
      if (!isBrainCliRuntime(binding.runtimeId)) {
        return {
          status: 'blocked',
          reason: `这个项目还没有绑定可用的主 Agent（当前绑定：${binding.runtimeId}），不能制定计划。请 CEO 先绑定外部 Agent，再重新调用本工具。`
        }
      }
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'goal', reply: null, goalText: args.goalText, control: null, modelUsed: null },
        binding,
        'startGoalPlan'
      )
      if (run.fired) {
        const last = run.messages[run.messages.length - 1]
        return { status: 'planning', messageId: last?.id ?? null }
      }
      // 没走到 startGoalPlan：项目此刻已暂停或正忙，原因已按现有文案发给 CEO
      return { status: 'blocked', reason: reasonOf(run.messages) }
    },

    async statusReport(projectId) {
      const messages = handleInterpreted(
        options.turnDeps,
        projectId,
        '',
        { intent: 'status_question', reply: null, goalText: null, control: null, modelUsed: null },
        bindingOf(projectId)
      )
      const report = lastMessageOrThrow(messages, '进展报告')
      return { status: 'sent', messageId: report.id }
    },

    async executionPause(projectId) {
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'control', reply: null, goalText: null, control: 'pause', modelUsed: null },
        bindingOf(projectId),
        'pauseProject'
      )
      if (run.fired) {
        return { status: 'paused', messageId: lastMessageOrThrow(run.messages, '暂停提示').id }
      }
      return { status: 'unchanged', reason: reasonOf(run.messages) }
    },

    async executionResume(projectId) {
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'control', reply: null, goalText: null, control: 'resume', modelUsed: null },
        bindingOf(projectId),
        'resumeProject'
      )
      if (run.fired) {
        return { status: 'resumed', messageId: lastMessageOrThrow(run.messages, '恢复提示').id }
      }
      return { status: 'unchanged', reason: reasonOf(run.messages) }
    },

    async projectRead(projectId, args) {
      if (!store.getProject(projectId)) {
        return { status: 'error', reason: '项目不存在: ' + projectId }
      }
      const section = args.section ?? 'all'
      const rendered = renderContextAsText(
        buildConversationContext(store, projectId, {
          recent: 'none',
          turnAudience: currentTurnAudience(projectId) ?? 'team'
        })
      )
      const content =
        section === 'all' ? rendered.trim() : renderProjectSection(rendered, section)
      return { status: 'content', ...boundedProjectContent(content) }
    },

    workOrderPropose(projectId, args) {
      try {
        const result = proposeWorkOrder(store, projectId, { content: args.content ?? args })
        return {
          status: 'pending_confirmation',
          orderId: result.orderId,
          proposalId: result.proposalId,
          state: result.state,
          title: result.title,
          quote: result.quote,
          messageId: result.messageId
        }
      } catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) }
      }
    },

    metricsRecord(projectId, args) {
      try {
        const result = recordMetrics(store, projectId, args)
        return {
          status: 'recorded',
          imported: result.imported,
          failed: result.failed,
          snapshots: result.snapshots
        }
      } catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) }
      }
    },

    async workflowStatus(projectId, args) {
      if (!options.workflowHostDeps) return { status: 'error', reason: WORKFLOW_HOST_DEPS_MISSING }
      try {
        const row = args.runId !== undefined
          ? scopedRunOf(options, projectId, args.runId)
          : store.getWorkflowRunByRequest(projectId, args.requestId!)
        if (!row) {
          return {
            status: 'error',
            reason: args.runId !== undefined
              ? `运行 ${args.runId} 不存在于当前项目，不能查看`
              : `当前项目里没有请求标识为 ${args.requestId} 的运行`
          }
        }
        const host = getProjectWorkflowHost(store, projectId, options.workflowHostDeps)
        const status = host.coordinator.status(row.id)
        // 待审条目带上这次停靠的确认卡：人裁决了没有，决定能不能转达（FIX-06：一次快照索引，O(1) 查询）
        const lookupConfirmation = createWorkflowDecisionConfirmationLookup(store, projectId)
        const items = status.items.map((item) =>
          itemViewOf(
            item,
            item.pendingReview
              ? lookupConfirmation(row.id, item.itemId, item.pendingReview)
              : NO_CONFIRMATION
          )
        )
        const waitingOn = items.filter((item) => item.pendingReview !== undefined)
        const sourceNote =
          status.source === 'stored'
            ? '这是库里的投影：本实例看不到它的图线程与回执账本，未决调用与推进次数未知（未知不是没有）。'
            : '本实例正在推进，状态是实时的。'
        const waitingNote =
          waitingOn.length > 0
            ? `停在审批：等待决定 ${waitingOn.map((item) =>
                `${item.itemId}（步骤 ${item.pendingReview!.stepId}，可选动作 ${item.pendingReview!.actions.join('/') || '无'}，${confirmationNote(item.pendingReview!)}）`
              ).join('；')}。人没有在确认卡上裁决之前，审批节点不会推进；可以用确认卡标识转达人已经做出的决定。`
            : ''
        const summary = `${sourceNote}批次状态：${batchStatusText(status.batchStatus)}。${waitingNote}`
        return {
          status: 'found',
          runId: status.runId,
          requestId: row.requestId,
          kitId: status.kitId,
          kitVersion: status.kitVersion,
          revision: status.revision,
          batchStatus: status.batchStatus,
          source: status.source,
          cancelled: status.cancelled,
          summary,
          waitingOn,
          items
        }
      } catch (error) {
        return workflowError(error)
      }
    },

    async workflowCancel(projectId, args) {
      if (!options.workflowHostDeps) return { status: 'error', reason: WORKFLOW_HOST_DEPS_MISSING }
      try {
        const row = scopedRunOf(options, projectId, args.runId)
        if (!row) {
          return refuseWorkflowTool(options, projectId, {
            action: 'workflow.cancel', eventType: 'workflow_cancel', runId: args.runId, verb: '取消'
          })
        }
        const host = getProjectWorkflowHost(store, projectId, options.workflowHostDeps)
        const result = host.coordinator.cancelRun(row.id)
        const summary =
          result.batchStatus === 'cancelling'
            ? '取消中：取消意图已登记，还有在途调用，尚未停止；等在途调用返回后批次才会变成已取消。'
            : `取消已生效：${batchStatusText(result.batchStatus)}。`
        auditWorkflowAction(options, {
          projectId,
          taskId: row.taskId,
          action: 'workflow.cancel',
          eventType: 'workflow_cancel',
          decision: 'allowed',
          reason: `管家转达取消意图：批次状态 ${result.batchStatus}`,
          runId: row.id
        })
        // 05D D2：运行是经启动路径登记的，启动时已经挂了「停靠后回写」；在途调用返回、批次变成已取消时
        // 那条等待会把状态回写到任务，这里不需要再挂一次
        return {
          status: 'cancel_requested',
          runId: result.runId,
          batchStatus: result.batchStatus,
          cancelled: result.cancelled,
          summary
        }
      } catch (error) {
        return workflowError(error)
      }
    },

    async workflowDecision(projectId, args) {
      if (!options.workflowHostDeps) return { status: 'error', reason: WORKFLOW_HOST_DEPS_MISSING }
      try {
        const row = scopedRunOf(options, projectId, args.runId)
        if (!row) {
          return refuseWorkflowTool(options, projectId, {
            action: 'workflow.decision', eventType: 'workflow_decision', runId: args.runId, verb: '转达决定'
          })
        }
        const host = getProjectWorkflowHost(store, projectId, options.workflowHostDeps)
        // 协调器当前的待审停靠：只有本实例在推进的运行才看得到（库里的投影不带停靠点与候选摘要）
        const live = host.coordinator.status(row.id)
        const pending =
          live.source === 'memory'
            ? (live.items.find((entry) => entry.itemId === args.itemId)?.pendingReview ?? null)
            : null
        // 05D D4 复审修正 D4-01：先核对人工确认——动作与候选摘要取自确认卡上人的裁决，
        // 模型给的只有 approvalId。没有卡、卡还在等人、卡对不上、绑的是旧候选：都不推进，留审计
        const confirmation = verifyWorkflowDecisionConfirmation(
          store,
          projectId,
          row,
          args.itemId,
          args.approvalId,
          pending
        )
        if (!confirmation.ok) {
          auditWorkflowAction(options, {
            projectId,
            taskId: row.taskId,
            action: 'workflow.decision',
            eventType: 'workflow_decision',
            decision: 'blocked',
            reason: `${confirmation.code}：${confirmation.reason}`,
            runId: row.id,
            itemId: args.itemId,
            extra: { approvalId: args.approvalId, confirmation: confirmation.code }
          })
          return { status: 'error', reason: confirmation.code, summary: confirmation.reason }
        }
        const { approval, payload } = confirmation
        const relayNote = {
          approvalId: approval.id,
          decisionAction: confirmation.action,
          candidateDigest: payload.candidateDigest,
          confirmationSource: 'workflow_decision_approval'
        }
        const relayedAt = new Date().toISOString()
        // 05D D2 复审修正 D2-01：转达决定会让运行派出新的调用，上游被重新打开的不再按旧输入派发
        const upstream = workflowAdvanceDependencyReason(store, row)
        if (upstream) {
          recordWorkflowDecisionRelay(store, approval.id, { status: 'error', reason: upstream, at: relayedAt })
          auditWorkflowAction(options, {
            projectId,
            taskId: row.taskId,
            action: 'workflow.decision',
            eventType: 'workflow_decision',
            decision: 'blocked',
            reason: upstream,
            runId: row.id,
            itemId: args.itemId,
            extra: relayNote
          })
          return { status: 'error', reason: upstream }
        }
        // 05D D2：运行重新推进之前把它归属的任务放回进行中（端口只给 todo/running 的任务派发）；决定没被接受就停回原状
        const restoreParkedTask = reopenWorkflowTaskForAdvance(store, row)
        let outcome: DecisionOutcome
        try {
          outcome = attemptWorkflowAdvance(restoreParkedTask, () =>
            host.coordinator.submitDecision(row.id, args.itemId, {
              action: confirmation.action,
              digest: payload.candidateDigest
            })
          )
        } catch (error) {
          // 「已登记在库，但不在本实例内存里」等协调器拒绝：人的裁决已经记录在案，应用失败如实写在卡上
          const reason = error instanceof Error ? error.message : String(error)
          recordWorkflowDecisionRelay(store, approval.id, { status: 'error', reason, at: relayedAt })
          auditWorkflowAction(options, {
            projectId,
            taskId: row.taskId,
            action: 'workflow.decision',
            eventType: 'workflow_decision',
            decision: 'blocked',
            reason: `转达人工确认（${approval.status} / ${confirmation.action}，确认卡 ${approval.id}）：没有应用，${reason}`,
            runId: row.id,
            itemId: args.itemId,
            extra: relayNote
          })
          return { status: 'error', reason }
        }
        if (outcome.status !== 'accepted') restoreParkedTask()
        const summary =
          outcome.status === 'accepted'
            ? `人的决定（${confirmation.action}）已应用，条目 ${args.itemId} 继续推进。`
            : outcome.status === 'duplicate'
              ? `人的这个决定（${confirmation.action}）已经应用过，没有再次推进。${outcome.message}`
              : `人的决定（${confirmation.action}）被拒绝（${outcome.reason}）：${outcome.message}`
        recordWorkflowDecisionRelay(store, approval.id, {
          status: outcome.status,
          reason: outcome.status === 'rejected' ? outcome.reason : null,
          at: relayedAt
        })
        auditWorkflowAction(options, {
          projectId,
          taskId: row.taskId,
          action: 'workflow.decision',
          eventType: 'workflow_decision',
          decision: outcome.status === 'rejected' ? 'blocked' : 'allowed',
          reason: `转达人工确认（${approval.status} / ${confirmation.action}，确认卡 ${approval.id}）：${outcome.status}`,
          runId: row.id,
          itemId: args.itemId,
          extra: {
            ...relayNote,
            ...(outcome.status === 'rejected' ? { rejectReason: outcome.reason } : {})
          }
        })
        const relayed = { runId: row.id, itemId: args.itemId, approvalId: approval.id }
        if (outcome.status === 'accepted') {
          options.onWorkflowAdvanced?.(projectId, row.id)
          return {
            status: 'accepted',
            ...relayed,
            batchStatus: host.coordinator.status(row.id).batchStatus,
            summary
          }
        }
        if (outcome.status === 'duplicate') return { status: 'duplicate', ...relayed, summary }
        return { status: 'rejected', ...relayed, reason: outcome.reason, summary }
      } catch (error) {
        // 「已登记在库，但不在本实例内存里」等协调器拒绝原样透出，不吞掉：
        // 只有登记这个运行的实例能推进它，别的实例（别的进程）的运行操作不了
        return workflowError(error)
      }
    },

    async workflowRetry(projectId, args) {
      if (!options.workflowHostDeps) return { status: 'error', reason: WORKFLOW_HOST_DEPS_MISSING }
      try {
        const row = scopedRunOf(options, projectId, args.runId)
        if (!row) {
          return refuseWorkflowTool(options, projectId, {
            action: 'workflow.retry', eventType: 'workflow_retry', runId: args.runId, verb: '重试'
          })
        }
        // 05D D2 复审修正 D2-01：重试会派出新的调用，上游被重新打开的不再按旧输入派发
        const upstream = workflowAdvanceDependencyReason(store, row)
        if (upstream) {
          auditWorkflowAction(options, {
            projectId,
            taskId: row.taskId,
            action: 'workflow.retry',
            eventType: 'workflow_retry',
            decision: 'blocked',
            reason: upstream,
            runId: row.id,
            itemId: args.itemId
          })
          return { status: 'error', reason: upstream }
        }
        // Retry of a terminal batch would consume a new slot. Paused/nonterminal batches already hold one.
        if (workflowBatchTerminal(workflowRunBatchStatus(store,row.id))) {
          const capacity=workflowCapacity(store,projectId)
          if(capacity.occupants.some(o=>o.taskId===row.taskId&&o.reason==='unsettled execution/stop')) {
            return {status:'error',reason:'WORKFLOW_RECONCILIATION_REQUIRED：等待停止与在途调用结算确认'}
          }
          if(!capacity.available) return {status:'error',reason:'WORKFLOW_CAPACITY_FULL：等待当前工作流结算后再重试'}
        }
        const host = getProjectWorkflowHost(store, projectId, options.workflowHostDeps)
        // 05D D2：运行重新推进之前把它归属的任务放回进行中（端口只给 todo/running 的任务派发）；重试没被接受就停回原状
        const restoreParkedTask = reopenWorkflowTaskForAdvance(store, row)
        attemptWorkflowAdvance(restoreParkedTask, () =>
          // 条目不在这次运行里、条目没有失败、运行已取消：协调器自己会拒绝并说明原因，这里原样透出
          host.coordinator.retryItem(row.id, args.itemId)
        )
        options.onWorkflowAdvanced?.(projectId, row.id)
        const status = host.coordinator.status(row.id)
        // 重试已被接受：条目一定在这份状态里。如实带条目的状态，不另给缺省值
        const item = status.items.find((entry) => entry.itemId === args.itemId)!
        auditWorkflowAction(options, {
          projectId,
          taskId: row.taskId,
          action: 'workflow.retry',
          eventType: 'workflow_retry',
          decision: 'allowed',
          reason: `管家转达重试：条目 ${args.itemId} 重新派发（会再次产生付费调用）`,
          runId: row.id,
          itemId: args.itemId
        })
        return {
          status: 'retry_started',
          runId: row.id,
          itemId: args.itemId,
          itemState: item.state,
          batchStatus: status.batchStatus,
          summary: `条目 ${args.itemId} 已重新派发：会重新产生付费调用，费用按项目授权照常预占与记账。批次状态：${batchStatusText(status.batchStatus)}。`
        }
      } catch (error) {
        // 「已登记在库，但不在本实例内存里」等协调器拒绝原样透出
        return workflowError(error)
      }
    },

    // 会话上下文检索（V1.5 期二 §6.4/§6.5）：只读，项目身份取会话绑定的项目，
    // 回合受众按当前回合取（与 projectRead 同一口径），查询层再过项目/受众/批准/状态闸
    contextSearch(projectId, args): AdeContextSearchOutcome {
      const result = searchContext(store, {
        projectId,
        query: args.query,
        turnAudience: currentTurnAudience(projectId),
        kinds: args.kinds?.filter((kind): kind is ContextIndexKind => isContextIndexKind(kind)),
        since: args.since,
        until: args.until,
        taskId: args.taskId,
        memberId: args.memberId,
        approvedOnly: args.approvedOnly,
        sort: args.sort,
        limit: args.limit,
        offset: args.offset
      })
      return capContextSearchOutcome(result)
    },

    contextRead(projectId, args): AdeContextReadOutcome {
      if (!isContextIndexKind(args.kind)) {
        return { status: 'not_found', reason: `未知记录种类：${args.kind}` }
      }
      const found = readContextItem(store, {
        projectId,
        kind: args.kind,
        refId: args.refId,
        offset: args.offset,
        turnAudience: currentTurnAudience(projectId)
      })
      if (found.status === 'not_found') {
        return { status: 'not_found', reason: found.reason }
      }
      return capContextReadOutcome({
        status: 'found',
        kind: found.kind,
        refId: found.refId,
        author: found.author,
        at: found.at,
        taskId: found.taskId,
        source: found.source,
        approvalStatus: found.approvalStatus,
        recordStatus: found.recordStatus,
        text: found.text,
        offset: found.offset,
        nextOffset: found.nextOffset,
        totalChars: found.totalChars,
        ...(found.approvedRetro === undefined ? {} : { approvedRetro: found.approvedRetro }),
        ...(found.pendingConfirmation === undefined ? {} : { pendingConfirmation: found.pendingConfirmation })
      })
    }
  }
}
