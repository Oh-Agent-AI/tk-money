/**
 * 有界 Manager Agent Loop（SPEC V1.1 §3.3）。
 *
 * 约定：
 * - 模型调用次数与工具动作次数分别计数，预算统一用契约的 budgetStopReason() 判定。
 * - callModel 由调用方注入，测试与本模块都不发起真实 CLI 调用。
 * - 费用未知（costUsd 为 null 或省略）时保持未知，不得按 0 处理，也不参与「预算已用完」判断；
 *   按量付费调用预占的额度（reservedCostUsd）是确定的，计入费用预算。
 * - callModel 抛出带宿主 Manager 错误码（managerCode）的异常时沿用该错误码，其余归为能力不可用。
 * - 预算耗尽不得丢弃整个回合：返回已得结论 + 未完成问题 + 继续建议。
 * - 输出中的数字声明逐条用 validateNumberClaim() 校验；不合规的拒绝并明确标注。
 * - 格式不合格的动作提案只拒绝它自己（spec 5.1），回执进下一轮历史；顶层信封读不了才算整回合失败。
 * - 回合内跨动作累计恢复/新增任务次数；真实接线用 authorizationContext 读宿主持久账本。
 */
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  budgetStopReason,
  validateNumberClaim,
  type ManagerActionEnvelope,
  type ManagerActionKind,
  type ManagerActionReceipt,
  type ManagerBudgetState,
  type ManagerBudgetStopReason,
  type ManagerErrorCode,
  type ManagerNumberClaim,
  type ManagerPolicy,
  type ManagerReadCall,
  type ManagerReadReceipt,
  type ManagerTurn,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import type { RunCheckpointExternalRequest } from '../db/run-checkpoints'
import {
  bindManagerActionProposal,
  managerActionReplayReceipt,
  parseManagerTurn,
  type ManagerActionRecorded
} from './manager-actions'
import {
  authorizeManagerAction,
  resolveManagerPolicy,
  type ManagerAuthorizationContext
} from './manager-policy'
import { readManagerFailureFacts } from './manager-failure-facts'
import { recordActionReceiptDecisionAudit } from '../db/plan-change-history'

// ==================== 注入接口 ====================

/** 宿主工具：负责一类或多类管理动作的实际执行（内部含宿主校验/事务/幂等） */
export interface ManagerTurnTool {
  kinds: readonly ManagerActionKind[]
  /** 供模型选择能力时参考的名称与说明 */
  label?: string
  description?: string
  execute(envelope: ManagerActionEnvelope): Promise<ManagerActionReceipt> | ManagerActionReceipt
}

export interface ManagerTurnStep {
  /** 第几次模型调用（从 1 开始） */
  iteration: number
  turn: ManagerTurn
  receipts: ManagerActionReceipt[]
  /** 本步只读查询的真实回执（结果会在下一轮历史中回喂给模型） */
  readReceipts: ManagerReadReceipt[]
  /** 该步结束后的预算快照 */
  budgetState: ManagerBudgetState
}

export interface ManagerModelCallInput {
  projectId: string
  text: string
  /** 第几次模型调用（从 1 开始） */
  iteration: number
  /** 已完成的步骤，含历史回合与真实工具回执 */
  history: readonly ManagerTurnStep[]
  policy: ManagerPolicy
  tools: ReadonlyArray<{
    kinds: readonly ManagerActionKind[]
    label?: string
    description?: string
  }>
  /** 本次调用前的预算状态（costUsd 为 null 表示费用未知） */
  budgetState: ManagerBudgetState
}

export interface ManagerModelCallResult {
  /** 模型原始输出，会被 Manager Turn Schema 校验 */
  output: unknown
  /** 本次模型调用费用（USD）；未知或省略视为 null，禁止当作 0 */
  costUsd?: number | null
  /** 本次调用按单次上限预占的额度（USD）；按量付费之外的调用省略或为 0 */
  reservedCostUsd?: number
  /**
   * AA-05：这次模型调用对应的外部请求（稳定请求 ID、预占/回执状态）。
   * 由宿主费用门禁提供；写入持久检查点后在续跑前先查回执。
   */
  externalRequest?: RunCheckpointExternalRequest
}

export type ManagerCallModel = (
  input: ManagerModelCallInput
) => Promise<ManagerModelCallResult> | ManagerModelCallResult

export interface ManagerRejectedClaim {
  claim: ManagerNumberClaim
  code: ManagerErrorCode
  reason: string
}

export interface ManagerTurnContinuation {
  reason: ManagerBudgetStopReason
  /** 已得结论 */
  conclusions: string[]
  /** 未完成问题 */
  openQuestions: string[]
  /** 继续建议 */
  nextSteps: string[]
}

export interface ManagerTurnResult {
  projectId: string
  /** 已得结论：最近一次非空模型回复；没有时为 null */
  reply: string | null
  /** 所有动作的真实回执（含被拒绝/待审批/因预算未执行的） */
  receipts: ManagerActionReceipt[]
  /** 所有只读查询的真实回执（结果在 steps 中回喂给下一轮模型） */
  readReceipts: ManagerReadReceipt[]
  /** 未完成问题（历次模型提出，去重） */
  questions: string[]
  /** 通过校验的数字声明 */
  claims: ManagerNumberClaim[]
  /** 被拒绝的不合规数字声明，绝不静默放行 */
  rejectedClaims: ManagerRejectedClaim[]
  /** 需要明确告知的告警（例如数字声明被拒绝） */
  warnings: string[]
  /** 预算耗尽时给出「已得结论 + 未完成问题 + 继续建议」；正常结束为 null */
  continuation: ManagerTurnContinuation | null
  /** 回合是否完整结束（模型不再提交动作即结束） */
  complete: boolean
  stopReason: ManagerBudgetStopReason
  stopDetail?: string
  budgetState: ManagerBudgetState
  steps: ManagerTurnStep[]
  /** AA-05：本回合发起的模型调用外部请求（供持久检查点核对，不参与业务判断）。 */
  externalRequests?: RunCheckpointExternalRequest[]
  error?: {
    code: ManagerErrorCode
    reason: string
    /** 模型调用异常带来的结构化 HTTP 状态（若有），失败分类优先于自由文案。 */
    httpStatus?: number
    /** 模型调用异常的类型名（若有），例如 UnauthorizedError / TimeoutError。 */
    errorName?: string
    /** 模型调用异常的业务错误码（若有）。 */
    errorCode?: string
  }
}

/** AA-05：每完成一个步骤后的检查点快照（宿主负责落库；错误时不会回调）。 */
export interface ManagerTurnCheckpointSnapshot {
  budgetState: ManagerBudgetState
  externalRequests: RunCheckpointExternalRequest[]
  pendingActionIds: string[]
  progressEvidence: string[]
  complete: boolean
  stopReason: ManagerBudgetStopReason
}

export interface RunManagerTurnInput {
  store: AdeStore
  projectId: string
  text: string
  callModel: ManagerCallModel
  tools: ManagerTurnTool[]
  /**
   * AA-05：步骤级检查点回调。宿主在每个步骤结束后拿到当前用量、外部请求与新增
   * 进展；进程若在此后中断，下一次可以读取最近检查点并先核对回执。
   */
  onCheckpoint?: (snapshot: ManagerTurnCheckpointSnapshot) => void
  /** 不传时按 resolveManagerPolicy 返回产品默认策略（能力解锁）；最小权限基底见 DEFAULT_MANAGER_POLICY */
  policy?: ManagerPolicy
  /** 不传时使用 DEFAULT_MANAGER_TURN_BUDGET */
  budget?: ManagerTurnBudget
  /** 时钟注入：毫秒时间戳或返回时间戳的函数；默认 Date.now */
  now?: number | (() => number)
  /** 只读查询执行器：由宿主用 management-tools 实现；不传时只读查询会被拒绝 */
  executeRead?: (call: ManagerReadCall) => Promise<ManagerReadReceipt> | ManagerReadReceipt
  /**
   * 宿主授权上下文（跨回合用量、受保护操作等）。不传时沿用本回合内的累计计数，
   * 仅适合纯循环单测；真实接线必须传入持久账本上下文。
   */
  authorizationContext?: (envelope: ManagerActionEnvelope) => ManagerAuthorizationContext
  /**
   * 幂等账本查询（INT-15）：同内容重投返回首次原回执，异内容返回冲突，均不占工具动作预算。
   * 事件重试时模型常把上一回合已生效的动作再提交一遍，不能让它们挤掉还没做的动作。
   */
  findActionRecord?: (actionId: string) => ManagerActionRecorded | null
  /** E5 群内规划：触发本回合的来源群消息 ID，只写入回执留痕，不改变动作载荷 */
  teamSourceMessageId?: string | null
}

// ==================== 辅助 ====================

const MANAGER_ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(MANAGER_ERROR_CODES))

/**
 * 异常自带的宿主 Manager 错误码（managerCode，须是 ManagerErrorCode 之一）；没有或不是则返回 null。
 * 宿主的确定性拒绝用它把自己和「能力暂时不可用」区分开。
 */
function hostErrorCode(err: unknown): ManagerErrorCode | null {
  const code = (err as { managerCode?: unknown } | null)?.managerCode
  return typeof code === 'string' && MANAGER_ERROR_CODE_SET.has(code) ? (code as ManagerErrorCode) : null
}

function mergeCost(previous: number | null, reported: number | null | undefined): number | null {
  if (previous === null) return null
  // 费用未知不得按 0 处理：一旦未知，累计费用保持未知
  if (reported === null || reported === undefined) return null
  if (!Number.isFinite(reported) || reported < 0) return null
  return previous + reported
}

function describeStop(reason: ManagerBudgetStopReason): string {
  switch (reason) {
    case 'model_calls':
      return '模型调用次数达到上限'
    case 'tool_actions':
      return '工具动作次数达到上限'
    case 'wall_clock':
      return '回合实际耗时达到上限'
    case 'cost':
      return '回合费用达到上限'
    default:
      return ''
  }
}

function continueSuggestions(
  reason: ManagerBudgetStopReason,
  pendingActionIds: string[]
): string[] {
  const suggestions: string[] = []
  switch (reason) {
    case 'model_calls':
      suggestions.push('提高 maxModelCalls，或开启新回合基于已有回执继续推理')
      break
    case 'tool_actions':
      suggestions.push('提高 maxToolActions，或在新回合继续执行剩余动作（已应用 actionId 按幂等去重）')
      break
    case 'wall_clock':
      suggestions.push('延长时间预算，或拆分为新回合继续未完成工作')
      break
    case 'cost':
      suggestions.push('请求 CEO 确认追加费用预算，或降低模型/工具调用次数后重试')
      break
    default:
      suggestions.push('开启新回合并注入已有回执，继续未完成工作')
  }
  if (pendingActionIds.length > 0) {
    suggestions.push('处理因预算耗尽未执行的动作：' + pendingActionIds.join('、'))
    suggestions.push('新回合须注入已有回执，避免重复提交已处理的 actionId')
  }
  return suggestions
}

function withCode(reason: string, code?: ManagerErrorCode): string {
  if (!code) return reason
  return reason.includes(code) ? reason : reason + '（' + code + '）'
}

// ==================== 有界 Agent Loop ====================

export async function runManagerTurn(input: RunManagerTurnInput): Promise<ManagerTurnResult> {
  const budget: ManagerTurnBudget = input.budget ?? DEFAULT_MANAGER_TURN_BUDGET
  const clock: () => number =
    typeof input.now === 'function'
      ? input.now
      : typeof input.now === 'number'
        ? () => input.now as number
        : () => Date.now()

  const state: ManagerBudgetState = {
    modelCalls: 0,
    toolActions: 0,
    costUsd: 0,
    reservedCostUsd: 0,
    startedAtMs: clock()
  }

  const steps: ManagerTurnStep[] = []
  const receipts: ManagerActionReceipt[] = []
  const readReceipts: ManagerReadReceipt[] = []
  const claims: ManagerNumberClaim[] = []
  const rejectedClaims: ManagerRejectedClaim[] = []
  const warnings: string[] = []
  const questions: string[] = []
  const pendingActionIds: string[] = []
  let reply: string | null = null
  let complete = false
  let stopReason: ManagerBudgetStopReason = null
  let stopDetail: string | undefined
  let error: ManagerTurnResult['error']
  const externalRequests: RunCheckpointExternalRequest[] = []

  const snapshotState = (): ManagerBudgetState => ({ ...state })
  /** AA-05：可用于「续跑是否带来新增进展」的凭证。只读查询成功也算新回执。 */
  const progressEvidence = (): string[] => [
    ...receipts.filter((receipt) => receipt.status === 'applied').map((receipt) => `action:${receipt.actionId}`),
    ...readReceipts.filter((receipt) => receipt.status === 'ok').map((receipt) => `read:${receipt.callId}`)
  ]
  const notifyCheckpoint = (completeNow: boolean): void => {
    input.onCheckpoint?.({
      budgetState: snapshotState(),
      externalRequests: externalRequests.map((request) => ({ ...request })),
      pendingActionIds: [...pendingActionIds],
      progressEvidence: progressEvidence(),
      complete: completeNow,
      stopReason
    })
  }

  const project = input.projectId.trim().length > 0 ? input.store.getProject(input.projectId) : null
  if (!project) {
    return {
      projectId: input.projectId,
      reply: null,
      receipts: [],
      readReceipts: [],
      questions: [],
      claims: [],
      rejectedClaims: [],
      warnings: [],
      continuation: null,
      complete: false,
      stopReason: null,
      budgetState: snapshotState(),
      steps: [],
      error: {
        code: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID,
        reason: '项目不存在或 projectId 为空：' + input.projectId
      }
    }
  }

  const policy = input.policy ?? resolveManagerPolicy(input.store, input.projectId)
  // 本回合内已用掉的自动恢复/新增任务次数（未注入 authorizationContext 时的兜底计数）
  let recoveryAttemptsUsed = 0
  let additionalTasksUsed = 0

  const toolList = input.tools ?? []
  const toolDescriptions = toolList.map((tool) => ({
    kinds: tool.kinds,
    ...(tool.label ? { label: tool.label } : {}),
    ...(tool.description ? { description: tool.description } : {})
  }))

  const addQuestion = (question: string): void => {
    const trimmed = question.trim()
    if (!trimmed) return
    if (!questions.includes(trimmed)) questions.push(trimmed)
  }

  const stopIfExhausted = (): boolean => {
    const reason = budgetStopReason(budget, state, clock())
    if (reason === null) return false
    if (stopReason === null) {
      stopReason = reason
      stopDetail = describeStop(reason)
    }
    return true
  }

  /**
   * 动作阶段预算检查：正在处理当前模型输出，不应因 maxModelCalls 达标而丢弃刚产出的动作；
   * 把 modelCalls 视为 0 以隔离「模型调用次数」维度，其余维度仍由契约 budgetStopReason() 判定。
   */
  const actionBudgetReason = (): ManagerBudgetStopReason => {
    const reason = budgetStopReason(budget, { ...state, modelCalls: 0 }, clock())
    if (reason !== null && stopReason === null) {
      stopReason = reason
      stopDetail = describeStop(reason)
    }
    return reason
  }

  while (true) {
    if (stopIfExhausted()) break

    const iteration = state.modelCalls + 1
    state.modelCalls += 1

    let modelResult: ManagerModelCallResult
    try {
      modelResult = await input.callModel({
        projectId: input.projectId,
        text: input.text,
        iteration,
        history: steps.map((step) => ({ ...step, budgetState: { ...step.budgetState } })),
        policy,
        tools: toolDescriptions,
        budgetState: snapshotState()
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // 宿主的确定性拒绝（例如费用门禁）带着自己的 Manager 错误码：原样使用，不归为「能力不可用」
      const hostCode = hostErrorCode(err)
      if (hostCode === MANAGER_ERROR_CODES.BUDGET_EXHAUSTED) {
        state.modelCalls -= 1
        stopReason = 'cost'
        stopDetail = message
        break
      }
      const facts = readManagerFailureFacts(err)
      error = {
        code: hostCode ?? MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        reason: (hostCode ? '调用被宿主拒绝：' : '模型调用失败：') + message,
        ...(facts.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
        ...(facts.errorName !== undefined ? { errorName: facts.errorName } : {}),
        ...(facts.errorCode !== undefined ? { errorCode: facts.errorCode } : {})
      }
      break
    }

    if (modelResult && typeof modelResult === 'object' && modelResult.externalRequest) {
      externalRequests.push({ ...modelResult.externalRequest })
    }

    const reportedCost =
      modelResult && typeof modelResult === 'object' ? modelResult.costUsd : null
    state.costUsd = mergeCost(state.costUsd, reportedCost)
    const reportedReserved =
      modelResult && typeof modelResult === 'object' && modelResult.reservedCostUsd != null &&
      Number.isFinite(modelResult.reservedCostUsd)
        ? Math.max(0, modelResult.reservedCostUsd)
        : 0
    state.reservedCostUsd = (state.reservedCostUsd ?? 0) + reportedReserved
    const rawOutput =
      modelResult && typeof modelResult === 'object' ? modelResult.output : undefined

    const parsed = parseManagerTurn(rawOutput)
    if (!parsed.ok) {
      error = { code: parsed.code, reason: parsed.reason }
      break
    }
    const turn = parsed.value

    // spec 5.1：格式不合格的动作只拒绝它自己；回执进本步记录，下一轮历史里让模型看到原因
    const stepReceipts: ManagerActionReceipt[] = []
    for (const rejected of parsed.rejectedActions) {
      const receipt: ManagerActionReceipt = {
        actionId: rejected.actionId,
        status: 'rejected',
        reason: withCode(rejected.reason, rejected.code)
      }
      stepReceipts.push(receipt)
      receipts.push(receipt)
      warnings.push('已拒绝不合格的动作提案「' + rejected.actionId + '」：' + rejected.reason)
    }

    // 数字声明逐条校验；不合规的拒绝并明确标注，绝不静默放行
    const rejectedBefore = rejectedClaims.length
    for (const claim of turn.claims ?? []) {
      const check = validateNumberClaim(claim)
      if (check.ok) {
        claims.push(claim)
      } else {
        rejectedClaims.push({
          claim,
          code: check.code as ManagerErrorCode,
          reason: check.reason
        })
        warnings.push('已拒绝不合规数字声明「' + (claim.label || '未命名') + '」：' + check.reason)
      }
    }

    for (const question of turn.questions ?? []) addQuestion(question)
    if (rejectedClaims.length > rejectedBefore) {
      reply = '本轮回复包含未通过校验的数字声明。请先补齐来源或依据，再确认经营结论。'
    } else if (typeof turn.reply === 'string' && turn.reply.trim().length > 0) {
      reply = turn.reply
    }

    const reads = turn.reads ?? []
    const stepReadReceipts: ManagerReadReceipt[] = []

    for (let index = 0; index < reads.length; index += 1) {
      if (actionBudgetReason() !== null) {
        for (const pending of reads.slice(index)) {
          pendingActionIds.push(pending.callId)
          const receipt: ManagerReadReceipt = {
            callId: pending.callId,
            tool: pending.tool,
            status: 'rejected',
            code: MANAGER_ERROR_CODES.BUDGET_EXHAUSTED,
            reason: withCode('预算耗尽，未执行该只读查询', MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
          }
          stepReadReceipts.push(receipt)
          readReceipts.push(receipt)
        }
        break
      }

      const call = reads[index]
      state.toolActions += 1
      let receipt: ManagerReadReceipt
      if (!input.executeRead) {
        receipt = {
          callId: call.callId,
          tool: call.tool,
          status: 'rejected',
          code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
          reason: '本回合没有可用的只读查询执行器'
        }
      } else {
        try {
          const returned = await input.executeRead(call)
          if (!returned || (returned.status !== 'ok' && returned.status !== 'rejected')) {
            receipt = {
              callId: call.callId,
              tool: call.tool,
              status: 'rejected',
              code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
              reason: '只读查询未返回有效回执'
            }
          } else {
            receipt = { ...returned, callId: call.callId, tool: call.tool }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          receipt = {
            callId: call.callId,
            tool: call.tool,
            status: 'rejected',
            code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
            reason: '只读查询执行失败：' + message
          }
        }
      }
      stepReadReceipts.push(receipt)
      readReceipts.push(receipt)
    }

    const actions = turn.actions ?? []

    for (let index = 0; index < actions.length; index += 1) {
      // 重投共用宿主判定：同内容返回首次原回执，异内容冲突；均不算工具动作、不受预算影响。
      const proposed = bindManagerActionProposal(input.projectId, actions[index])
      const replayReceipt = managerActionReplayReceipt(
        proposed,
        input.findActionRecord?.(proposed.actionId) ?? null
      )
      if (replayReceipt) {
        stepReceipts.push(replayReceipt)
        receipts.push(replayReceipt)
        continue
      }
      // 预算耗尽时剩余动作全部以拒绝回执返回，并记入继续建议，不静默丢弃
      if (actionBudgetReason() !== null) {
        for (const pending of actions.slice(index)) {
          const pendingEnvelope = bindManagerActionProposal(input.projectId, pending)
          pendingActionIds.push(pendingEnvelope.actionId)
          const receipt: ManagerActionReceipt = {
            actionId: pendingEnvelope.actionId,
            status: 'rejected',
            reason: withCode('预算耗尽，未执行该动作', MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
          }
          stepReceipts.push(receipt)
          receipts.push(receipt)
        }
        break
      }

      const envelope = bindManagerActionProposal(input.projectId, actions[index])
      const hostContext = input.authorizationContext?.(envelope) ?? {}
      const decision = authorizeManagerAction(policy, envelope, {
        ...hostContext,
        recoveryAttemptsUsed: hostContext.recoveryAttemptsUsed ?? recoveryAttemptsUsed,
        additionalTasksUsed: hostContext.additionalTasksUsed ?? additionalTasksUsed
      })
      if (!decision.allowed) {
        const receipt: ManagerActionReceipt =
          decision.outcome === 'approval_required'
            ? {
                actionId: envelope.actionId,
                status: 'approval_required',
                ...(decision.reason ? { reason: decision.reason } : {})
              }
            : {
                actionId: envelope.actionId,
                status: 'rejected',
                reason: withCode(
                  decision.reason ?? '动作未获授权',
                  decision.code ?? MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED
                )
              }
        stepReceipts.push(receipt)
        receipts.push(receipt)
        continue
      }

      const tool = toolList.find((candidate) => candidate.kinds.includes(envelope.action.kind))
      if (!tool) {
        const receipt: ManagerActionReceipt = {
          actionId: envelope.actionId,
          status: 'rejected',
          reason: withCode(
            '没有可用于 ' + envelope.action.kind + ' 的工具',
            MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE
          )
        }
        stepReceipts.push(receipt)
        receipts.push(receipt)
        continue
      }

      state.toolActions += 1
      let receipt: ManagerActionReceipt
      try {
        const returned = await tool.execute(envelope)
        if (!returned || typeof returned.status !== 'string') {
          receipt = {
            actionId: envelope.actionId,
            status: 'rejected',
            reason: '工具未返回有效回执，结果待核实',
            data: { outcome: 'unknown' }
          }
        } else if (returned.actionId !== envelope.actionId) {
          receipt = {
            actionId: envelope.actionId,
            status: 'rejected',
            reason: '工具回执未能与当前动作匹配，结果待核实',
            data: { outcome: 'unknown' }
          }
        } else {
          receipt = returned
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        receipt = {
          actionId: envelope.actionId,
          status: 'rejected',
          reason: '工具执行结果待核实：' + message,
          data: { outcome: 'unknown' }
        }
      }
      stepReceipts.push(receipt)
      receipts.push(receipt)

      // E5 动作回执留痕：applied 的 PlanPatch 已由 applyPlanPatch 写入权威版本决策，避免同一变更双记。
      if (input.store.db && !(envelope.action.kind === 'propose_plan_patch' && receipt.status === 'applied')) {
        recordActionReceiptDecisionAudit(input.store, {
          projectId: input.projectId,
          dedupeRef: envelope.actionId,
          actionId: envelope.actionId,
          actionKind: envelope.action.kind,
          receiptStatus: receipt.status,
          reason: receipt.reason ?? null,
          data: receipt.data,
          confirmedBy: 'manager',
          sourceMessageId: input.teamSourceMessageId ?? null,
          originSurface: 'manager',
          createdAt: new Date(clock()).toISOString()
        })
      }

      if (receipt.status === 'applied') {
        if (envelope.action.kind === 'resolve_blocker' && envelope.action.payload.strategy === 'retry') {
          recoveryAttemptsUsed += 1
        } else if (envelope.action.kind === 'propose_plan_patch') {
          additionalTasksUsed += envelope.action.payload.changes.filter(
            (change) => change.type === 'add_task'
          ).length
        }
      }
    }

    steps.push({
      iteration,
      turn,
      receipts: stepReceipts,
      readReceipts: stepReadReceipts,
      budgetState: snapshotState()
    })

    // 没有动作也没有只读查询才结束；有被拒的动作提案时也继续下一轮，让模型看到拒绝原因（受预算约束）
    if (actions.length === 0 && reads.length === 0 && parsed.rejectedActions.length === 0) {
      complete = true
      notifyCheckpoint(true)
      break
    }
    notifyCheckpoint(false)
  }

  let continuation: ManagerTurnContinuation | null = null
  if (!complete && stopReason !== null) {
    const conclusions: string[] = []
    if (reply && reply.trim().length > 0) conclusions.push(reply)
    const applied = receipts.filter((receipt) => receipt.status === 'applied')
    if (applied.length > 0) {
      conclusions.push(
        '已应用 ' + applied.length + ' 条管理动作：' + applied.map((r) => r.actionId).join('、')
      )
    }
    const awaiting = receipts.filter((receipt) => receipt.status === 'approval_required')
    if (awaiting.length > 0) {
      conclusions.push('待审批动作：' + awaiting.map((r) => r.actionId).join('、'))
    }
    const successfulReads = readReceipts.filter((receipt) => receipt.status === 'ok')
    if (successfulReads.length > 0) {
      conclusions.push(
        '已完成 ' + successfulReads.length + ' 次只读查询：' + successfulReads.map((r) => r.callId).join('、')
      )
    }
    if (conclusions.length === 0) {
      conclusions.push('预算耗尽前尚未形成结论')
    }
    const openQuestions =
      questions.length > 0
        ? [...questions]
        : ['模型在预算耗尽前仍在推进，尚未确认是否还有未完成问题']
    continuation = {
      reason: stopReason,
      conclusions,
      openQuestions,
      nextSteps: continueSuggestions(stopReason, pendingActionIds)
    }
  }

  return {
    projectId: input.projectId,
    reply,
    receipts,
    readReceipts,
    questions,
    claims,
    rejectedClaims,
    warnings,
    continuation,
    complete,
    stopReason,
    ...(stopDetail ? { stopDetail } : {}),
    budgetState: snapshotState(),
    steps,
    ...(externalRequests.length > 0
      ? { externalRequests: externalRequests.map((request) => ({ ...request })) }
      : {}),
    ...(error ? { error } : {})
  }
}
