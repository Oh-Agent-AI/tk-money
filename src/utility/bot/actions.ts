import type {
  BotAction,
  BotMessage,
  ConfirmPlanResult,
  PlanConfirmDispatch,
  PlanConfirmIssue,
  PlanPreviewState,
  Task
} from '../../shared/contracts'
import { confirmPlan } from '../coordinator/planner'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import {
  getPlanPreviewState,
  markPlanPreviewDispatch,
  recordFailedPlanPreviewAttempt
} from '../db/plan-previews'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { approveRetroById, createObjectiveFromDraft, rejectRetroById } from '../okr/service'
import { appendBotText, appendNeedsYou, openTaskAction, resumeAction } from './messages'
import { confirmProposedWorkOrder } from './operating-tools'
import { formatDecisionEffectText, respondManagerDecision } from './manager-decisions'
import { resolveTaskDependencies } from './dependency-gate'
import type { BotTaskRunner } from './workflow'

export interface BotActionContext {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  runTask: BotTaskRunner
  startWorkflow: (projectId: string) => void
  /** 恢复执行：区分已启动 / 等待停止确认 / 停止结果未核实仍然阻塞。 */
  resumeWorkflow?: (projectId: string) => 'started' | 'pending' | 'blocked'
  resetTaskFailures: (taskId: string) => void
}

export interface BotActionRequest {
  projectId: string
  message: BotMessage
  action: BotAction
  note?: string
}

/** 一次 Bot 动作的类型化结果（runtime.act 用它决定是否标记 actedAt，而不只看消息文本）。 */
export interface BotActionOutcome {
  messages: BotMessage[]
  /** confirm_plan：宿主确认记录/预览状态（成功、部分跳过、零任务、失败、过期都以它为准） */
  planConfirmation?: PlanPreviewState | null
  /** false 表示确认未成功且仍可重试（保留 pending 令牌，不把消息标成已执行） */
  markActed: boolean
}

function getTaskOrThrow(store: AdeStore, taskId: string | null): Task {
  const task = taskId ? store.getTask(taskId) : null
  if (!task) {
    throw new Error('任务不存在或已被删除，无法处理该操作')
  }
  return task
}


function cancelTaskBranch(ctx: BotActionContext, rootTaskId: string, note?: string): string[] {
  const project = ctx.store.getTask(rootTaskId)?.projectId ?? ''
  const allTasks = project ? ctx.store.listTasks(project) : []
  const childrenByParent = new Map<string, string[]>()
  for (const task of allTasks) {
    const dependencies = resolveTaskDependencies(ctx.store, task)
    if (dependencies.length !== 1) continue
    const parentId = dependencies[0].upstreamTaskId
    const siblings = childrenByParent.get(parentId) ?? []
    siblings.push(task.id)
    childrenByParent.set(parentId, siblings)
  }

  const cancelled: string[] = []
  const queue = [rootTaskId]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const taskId = queue.shift()!
    if (visited.has(taskId)) continue
    visited.add(taskId)

    const task = ctx.store.getTask(taskId)
    if (task && task.status !== 'cancelled' && task.status !== 'done') {
      ctx.store.transitionTask({
        taskId: task.id,
        toStatus: 'cancelled',
        actor: 'bot',
        reason: `CEO 指示取消${note ? `：${note}` : ''}`
      })
      cancelled.push(task.id)
    }
    for (const childId of childrenByParent.get(taskId) ?? []) {
      queue.push(childId)
    }
  }
  return cancelled
}

function clearPendingPlanTokenIfMatches(store: AdeStore, projectId: string, token: string): void {
  // 只清自己这个令牌：另一个窗口已经生成了更新的 pending 预览时，不能把新令牌一并清掉
  if (store.getBotState(projectId)?.pendingPlanToken === token) {
    store.setBotPendingPlanToken(projectId, null)
  }
}

/** 把 confirmPlan 抛出的错误归一为类型化问题清单；卡片路径与管家自动确认路径共用（V1.5 §2.2） */
export function planConfirmIssuesFromError(err: unknown, fallbackMessage: string): PlanConfirmIssue[] {
  const raw = (err as { issues?: unknown } | null)?.issues
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((value) => {
      const issue = (value ?? {}) as Record<string, unknown>
      return {
        code: String(issue.code ?? 'PLAN_CONFIRM_REJECTED'),
        field: String(issue.field ?? 'plan'),
        ...(typeof issue.taskKey === 'string' && issue.taskKey ? { taskKey: issue.taskKey } : {}),
        reason: String(issue.reason ?? fallbackMessage),
        resolution: String(issue.resolution ?? '查看原因，补齐条件后重试，或基于原需求重新生成计划。'),
        retryable: issue.retryable !== false
      }
    })
  }
  return [{
    code: 'PLAN_CONFIRM_FAILED',
    field: 'plan',
    reason: fallbackMessage,
    resolution: '查看原因，补齐条件后重试，或基于原需求重新生成计划。',
    retryable: true
  }]
}

/** 记一次失败的确认尝试（与卡片路径同一个函数；管家自动确认被拒时也用它，V1.5 §2.2） */
export function recordFailedConfirmAttempt(
  store: AdeStore,
  previewToken: string,
  issues: PlanConfirmIssue[]
): void {
  try {
    recordFailedPlanPreviewAttempt(store, previewToken, {
      outcome: 'failed',
      createdTaskIds: [],
      skipped: [],
      objectiveId: null,
      issues,
      warnings: [],
      deduplicated: false,
      at: new Date().toISOString(),
      dispatch: null
    })
  } catch {
    // 记录失败尝试不能遮蔽真正的确认失败原因
  }
}

/**
 * 确认计划的完整业务处理（UX-01 / UX-02）：
 * - 返回类型化结果；消息文本只是展示，成功与否以确认记录/回执为准；
 * - 校验失败保留 pending 令牌并记录失败尝试，卡片可重试（不标 actedAt）；
 * - 过期/取消/被替代是终态，清掉匹配的 pending 令牌；
 * - 创建成功与调度失败分开：调度抛错不回滚已创建的任务，重试调度只启动工作流，
 *   不会再次进入 confirmPlan（不会重复建任务）。
 */
async function applyConfirmPlanAction(
  ctx: BotActionContext,
  request: BotActionRequest
): Promise<BotActionOutcome> {
  const { projectId, message, action } = request
  const { store } = ctx
  const token = message.plan?.previewToken
  if (!token) {
    throw new Error('该消息不包含计划预览，无法确认执行')
  }
  const draft = message.plan?.okrDraft ?? null

  // 消息的 actedAt 不能证明成功：先按令牌查已提交的确认记录。
  const existingConfirmation = store.getPlanConfirmation(token)
  if (existingConfirmation && existingConfirmation.projectId === projectId) {
    const state = getPlanPreviewState(store, token)
    const createdCount = state.confirmation?.createdTaskIds.length ?? existingConfirmation.taskIds.length
    const skippedCount = state.confirmation?.skipped.length ?? 0
    clearPendingPlanTokenIfMatches(store, projectId, token)
    return {
      messages: [
        appendBotText(
          store,
          projectId,
          `该计划已经确认过，不会重复创建任务或再次派工。已创建 ${createdCount} 个任务` +
            (skippedCount > 0 ? `，跳过 ${skippedCount} 项` : '') +
            '。'
        )
      ],
      planConfirmation: state,
      markActed: true
    }
  }

  // 目标或数字尚未确认：确认计划不得创建任务，更不得启动 Workflow 派工（SPEC V1.1 §7.3）。
  // 联合提案的同一规则由 confirmPlan 内的 preparePlanObjective 校验，覆盖直接调用方。
  if (draft?.needsConfirmation && !message.plan?.objectiveProposal) {
    const prompt = draft.confirmationPrompt?.trim()
    const issues: PlanConfirmIssue[] = [{
      code: 'OBJECTIVE_CONFIRMATION_REQUIRED',
      field: 'okrDraft',
      reason: prompt || '目标或数字尚未确认',
      resolution: '补充目标与具体数字后重新制定计划。',
      retryable: true
    }]
    recordFailedConfirmAttempt(store, token, issues)
    clearPendingPlanTokenIfMatches(store, projectId, token)
    return {
      messages: [
        appendNeedsYou(store, projectId, {
          text:
            '目标或数字尚未确认：本次没有创建任务，也没有派工。' +
            (prompt || '请先确认目标和具体数字，再重新制定可执行计划。')
        })
      ],
      planConfirmation: getPlanPreviewState(store, token),
      markActed: true
    }
  }

  let confirmed: ConfirmPlanResult
  let objectiveTitle: string | null = null
  let objectiveKrCount = 0
  try {
    const outcome = withTransaction(store, () => {
      const result = confirmPlan(store, { previewToken: token, projectId, actor: 'ceo' })
      if (result.deduplicated) {
        return { result, objectiveTitle: null as string | null, objectiveKrCount: 0 }
      }
      // 联合提案的目标与 KR 已在 confirmPlan 的同一事务内创建，这里只读取用于回执。
      if (result.createdObjective) {
        return {
          result,
          objectiveTitle: result.createdObjective.title,
          objectiveKrCount: store.listKeyResults(result.createdObjective.id).length
        }
      }
      // 需要新 OKR 时，目标和任务在同一事务里提交。任一步失败都不会留下任务或派工。
      if (
        draft &&
        draft.keyResults.length > 0 &&
        !draft.needsConfirmation &&
        !message.plan?.objectiveProposal &&
        !store.getActiveObjective(projectId)
      ) {
        const objective = createObjectiveFromDraft(store, projectId, draft, 'bot_draft')
        return {
          result,
          objectiveTitle: objective.title,
          objectiveKrCount: draft.keyResults.length
        }
      }
      return { result, objectiveTitle: null as string | null, objectiveKrCount: 0 }
    })
    confirmed = outcome.result
    objectiveTitle = outcome.objectiveTitle
    objectiveKrCount = outcome.objectiveKrCount
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const issues = planConfirmIssuesFromError(err, errMsg)
    const before = getPlanPreviewState(store, token)
    if (!before.confirmation) recordFailedConfirmAttempt(store, token, issues)
    const state = getPlanPreviewState(store, token)
    const terminalCodes = new Set([
      'PLAN_PREVIEW_NOT_FOUND',
      'PLAN_PREVIEW_EXPIRED',
      'PLAN_PREVIEW_CANCELLED',
      'PLAN_PREVIEW_SUPERSEDED'
    ])
    const terminal =
      state.status === 'expired' ||
      state.status === 'cancelled' ||
      state.status === 'superseded' ||
      state.status === 'missing' ||
      issues.some((issue) => terminalCodes.has(issue.code))
    if (terminal) clearPendingPlanTokenIfMatches(store, projectId, token)

    let text: string
    if (errMsg.startsWith('OBJECTIVE_CONFIRMATION_REQUIRED')) {
      text = `${errMsg.replace(/^OBJECTIVE_CONFIRMATION_REQUIRED:\s*/, '')} 没有创建任务，也没有派工。`
    } else if (terminal) {
      const detail = state.status === 'superseded' && state.supersededBy
        ? `该计划已被新版本替代（新令牌 ${state.supersededBy}），请打开新版或基于原需求重新生成。`
        : state.status === 'cancelled'
          ? '该计划已被取消，请基于原需求重新生成。'
          : '计划已过期或无法确认，请基于原需求重新生成计划。'
      text = `${detail}（${errMsg}）`
    } else {
      text = `计划未能确认（${errMsg}）。没有创建任务，也没有派工。可以补条件后重新确认，或基于原需求重新生成计划。`
    }
    return {
      messages: [appendNeedsYou(store, projectId, { text })],
      planConfirmation: state,
      markActed: terminal
    }
  }

  if (confirmed.deduplicated) {
    clearPendingPlanTokenIfMatches(store, projectId, token)
    return {
      messages: [
        appendBotText(
          store,
          projectId,
          `该计划已经确认过，不会重复创建任务或再次派工。已创建 ${confirmed.createdTaskIds.length} 个任务` +
            (confirmed.skipped.length > 0 ? `，跳过 ${confirmed.skipped.length} 项` : '') +
            '。'
        )
      ],
      planConfirmation: getPlanPreviewState(store, token),
      markActed: true
    }
  }

  clearPendingPlanTokenIfMatches(store, projectId, token)
  const created: BotMessage[] = []
  if (confirmed.outcome === 'empty') {
    created.push(
      appendBotText(
        store,
        projectId,
        `本次确认没有创建任务：${confirmed.skipped.length} 项被跳过，未派工。可在计划卡片上查看跳过原因，修复后重新生成计划。`
      )
    )
  } else if (confirmed.outcome === 'partial') {
    created.push(
      appendBotText(
        store,
        projectId,
        `计划已确认：创建 ${confirmed.createdTaskIds.length} 个任务，跳过 ${confirmed.skipped.length} 项。已创建的任务见任务看板；跳过原因见下方。`
      )
    )
  } else {
    created.push(
      appendBotText(
        store,
        projectId,
        '计划已确认，开始派发任务。执行过程中需要你决策时我会提醒你。'
      )
    )
  }
  if (objectiveTitle) {
    created.push(
      appendBotText(
        store,
        projectId,
        `本周期目标已锁定：「${objectiveTitle}」，共 ${objectiveKrCount} 条关键结果。我会按周对照关键结果汇报进展，周期结束时给出评分和复盘。`
      )
    )
  } else if (draft?.needsConfirmation) {
    created.push(
      appendBotText(
        store,
        projectId,
        draft.confirmationPrompt?.trim() ||
          '经营目标或数字还没确认，这次没有锁定 KR，也没有填入默认 GMV 或涨粉目标。'
      )
    )
  }
  // 确认时会按账号最新阶段复核，被拦截或被改写的任务必须说出来，不能让计划悄悄少做
  if (confirmed.warnings.length > 0) {
    created.push(
      appendBotText(
        store,
        projectId,
        `确认时按账号当前阶段做了调整：\n${confirmed.warnings.map((w) => `- ${w}`).join('\n')}`
      )
    )
  }

  // 创建成功后的调度是独立步骤：调度抛错不回滚已提交的任务，也不把确认说成失败。
  if (confirmed.createdTasks.length > 0) {
    const attemptedAt = new Date().toISOString()
    let dispatch: PlanConfirmDispatch
    try {
      ctx.startWorkflow(projectId)
      dispatch = { status: 'scheduled', error: null, updatedAt: attemptedAt }
    } catch (err) {
      const dispatchError = err instanceof Error ? err.message : String(err)
      dispatch = { status: 'failed', error: dispatchError, updatedAt: attemptedAt }
      created.push(
        appendBotText(
          store,
          projectId,
          `任务已创建，但启动调度失败：${dispatchError}。任务已保留在待办中；可在计划卡片上重试调度，重试不会重复创建任务。`
        )
      )
    }
    try {
      markPlanPreviewDispatch(store, token, dispatch)
    } catch {
      // 调度回执落库失败不改变已创建任务／确认记录的既成事实
    }
  }
  return {
    messages: created,
    planConfirmation: getPlanPreviewState(store, token),
    markActed: true
  }
}

export async function applyBotAction(
  ctx: BotActionContext,
  request: BotActionRequest
): Promise<BotMessage[]> {
  const { projectId, message, action, note } = request
  const { store } = ctx

  switch (action.type) {
    case 'confirm_plan': {
      return (await applyConfirmPlanAction(ctx, request)).messages
    }

    case 'rerun_task': {
      const task = getTaskOrThrow(store, action.taskId)
      store.transitionTask({
        taskId: task.id,
        toStatus: 'todo',
        actor: 'bot',
        reason: `CEO 指示重跑${note ? `：${note}` : ''}`
      })
      ctx.resetTaskFailures(task.id)
      ctx.startWorkflow(projectId)
      return []
    }

    case 'cancel_task': {
      const task = getTaskOrThrow(store, action.taskId)
      cancelTaskBranch(ctx, task.id, note)
      ctx.startWorkflow(projectId)
      return []
    }

    case 'approve_publish':
    case 'reject_publish': {
      const approval = action.approvalId ? store.getApproval(action.approvalId) : null
      if (!approval) {
        throw new Error('审批单不存在或已被删除，无法处理')
      }
      const approved = action.type === 'approve_publish'
      store.resolveApproval(approval.id, approved ? 'approved' : 'rejected', note)
      const taskId = approval.taskId ?? action.taskId
      const text = approved
        ? '发布审批已通过。请在账号浏览器中完成平台发布，然后回到任务卡登记平台内容 ID，我会继续跟进。'
        : `发布审批已驳回${note ? `：${note}` : ''}。任务保留在看板，可调整后重新发起审批。`
      return [appendBotText(store, projectId, text, taskId ? [openTaskAction(taskId)] : undefined)]
    }

    case 'resume': {
      store.setBotPaused(projectId, false)
      const outcome = ctx.resumeWorkflow
        ? ctx.resumeWorkflow(projectId)
        : (ctx.startWorkflow(projectId), 'started' as const)
      if (outcome === 'pending') {
        return [appendBotText(store, projectId, '已恢复执行，当前执行确认停止后会继续推进任务。')]
      }
      if (outcome === 'blocked') {
        return [appendBotText(
          store,
          projectId,
          '已恢复执行，但检测到未核实的停止结果，暂不重新派工；请先核实停止结果后再恢复执行。',
          [resumeAction()]
        )]
      }
      return [appendBotText(store, projectId, '已恢复执行，继续推进任务。')]
    }

    case 'approve_retro': {
      const retroId = message.retrospectiveId
      if (!retroId) {
        throw new Error('该消息不包含复盘报告，无法确认')
      }
      const retro = approveRetroById(store, retroId, note ?? null)
      const lessonCount = retro.report.lessons?.length ?? 0
      return [
        appendBotText(
          store,
          projectId,
          `复盘已确认，${lessonCount} 条经验已写入项目记忆，后续规划会参考这些经验。下一周期草案已随复盘生成，可在「目标」面板里查看并采用。`
        )
      ]
    }

    case 'reject_retro': {
      const retroId = message.retrospectiveId
      if (!retroId) {
        throw new Error('该消息不包含复盘报告，无法退回')
      }
      const retro = rejectRetroById(store, retroId, note ?? null)
      return [
        appendBotText(
          store,
          projectId,
          `已记录你的意见${retro.reviewNote ? `：${retro.reviewNote}` : ''}。可在「目标」面板里对已结束的周期重新生成复盘，我会按新的口径重新评分。`
        )
      ]
    }

    case 'confirm_work_order': {
      const orderId = action.orderId
      if (!orderId) throw new Error('确认卡缺少工单标识，无法确认')
      const result = confirmProposedWorkOrder(store, projectId, orderId, `wo-confirm-msg-${message.id}`)
      if (result.alreadyConfirmed) return []
      return [
        appendBotText(
          store,
          projectId,
          `工单基线已确认，当前状态 ${result.state}。`
        )
      ]
    }

    case 'choose_decision': {
      if (message.kind !== 'needs_you') {
        throw new Error('该操作只能用于需要你决策的决策卡')
      }
      const approvalId = action.approvalId?.trim()
      const optionKey = action.decisionKey?.trim()
      if (!approvalId) throw new Error('决策卡缺少决策记录 id，无法裁决')
      if (!optionKey) throw new Error('决策卡缺少选项 key，无法裁决')
      const approval = store.getApproval(approvalId)
      if (!approval || approval.projectId !== projectId) {
        throw new Error('决策记录不存在或不属于当前项目，无法裁决')
      }
      const result = respondManagerDecision(store, {
        approvalId,
        optionKey,
        note,
        actor: 'ceo'
      })
      const effectText = formatDecisionEffectText(result.response.effect)
      const trimmedNote = note?.trim() ?? ''
      const outcome = `已选择「${result.response.optionLabel}」：${result.subject}${
        effectText ? `（${effectText}）` : ''
      }${trimmedNote ? `；补充说明：${trimmedNote}` : ''}。`
      const text = result.alreadyDecided
        ? `该决策已记录为「${result.response.optionLabel}」：${result.subject}${
            effectText ? `（${effectText}）` : ''
          }。`
        : outcome
      const taskId = result.approval.taskId ?? message.taskId
      return [
        appendBotText(
          store,
          projectId,
          text,
          taskId ? [openTaskAction(taskId)] : undefined,
          undefined,
          'control'
        )
      ]
    }

    case 'open_task': {
      throw new Error('open_task 由界面本地处理，不会到达后端')
    }

    default: {
      throw new Error(`未知的操作类型: ${String(action.type)}`)
    }
  }
}

/**
 * runtime.act 使用的入口：confirm_plan 返回类型化业务结果，其它动作保持原返回值。
 * applyBotAction 的既有签名继续返回 BotMessage[]，现有调用方与测试无需改动。
 */
export async function applyBotActionWithOutcome(
  ctx: BotActionContext,
  request: BotActionRequest
): Promise<BotActionOutcome> {
  if (request.action.type === 'confirm_plan') {
    return applyConfirmPlanAction(ctx, request)
  }
  return { messages: await applyBotAction(ctx, request), markActed: true }
}
