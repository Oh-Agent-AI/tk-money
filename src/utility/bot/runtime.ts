import { nightShiftOwnsAutomaticDispatch, tickNightShift, tickNightShiftAll } from '../scheduler/night-shift'
import { recordFeishuManagerResult } from '../feishu/manager-result'
import { enqueueDueInquiryFollowups } from './inquiry-followup'
import type {
  BotAction,
  BotMessage,
  BotStatus,
  BotWorkflowState,
  PlanPreview,
  PlanPreviewState,
  RuntimeBinding,
  SkillMeta,
  WorkflowScheduleReceipt
} from '../../shared/contracts'
import { PROJECT_MEMORY_LIMITS } from '../../shared/contracts'
import type { BotSendResponse } from '../../shared/chat/send-contract'
import { executeChatSendIdempotent } from '../chat/send-idempotency'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { parseQuotedMessageRef } from '../chat/chat-message-projector'
import { getBotMessageQuotedRef, saveBotMessageQuotedRef } from '../db/bot-message-quotes'
import type { QuotedMessageRef } from '../../shared/chat/contracts'
import { previewPlanWithRuntime } from '../coordinator/planner'
import { persistPlanFailureDiagnostic } from './plan-diagnostics'
import type { AdeStore } from '../db/store'
import { registerWorkflowCancelNotifier } from '../db/workflow-runs'
import {
  resumeWorkflowTaskStarts,
  startWorkflowTask,
  watchWorkflowRun,
  type WorkflowStartOutcome
} from '../executor/workflow-start'
import { cancelLocalWorkflowRuns, getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { cancelTaskRun, runTaskExecutor } from '../executor/task-executor'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { writeMemoryFile } from '../memory/memory-file'
import { countMemoryChars } from '../memory/prompt-memory'
import { createOkrRuntime, type OkrDueCheckResult, type OkrPostMessage } from '../okr/service'
import { buildOkrDraft } from '../okr/draft'
import { applyBotActionWithOutcome, type BotActionContext } from './actions'
import { getPlanPreviewState, markPlanPreviewDispatch } from '../db/plan-previews'
import {
  assertUsableInterpretation,
  buildAgentFailureMessage,
  buildPlanFailureMessage,
  createDefaultConversationInterpreter,
  runtimeDisplayName,
  type ConversationInterpreter,
  type InterpretResult
} from './conversation'
import {
  appendBotMessage,
  appendBotText,
  appendUserMessage,
  confirmPlanAction,
  resumeAction
} from './messages'
import { computePreFlightIssues } from './preflight'
import { hasOpenHumanItems } from './task-selection'
import type { BotTurnSessionPort } from './turn'
import { handleInterpreted, type GoalPlanOptions, type TurnHandlerDeps } from './turns'
import { createBotToolHandlers } from './tool-handlers'
import { emitManagerEvent, runWorkflowLoop, type BotTaskRunner } from './workflow'
import { emitProjectIdleEventIfNeeded } from './project-idle'
import { getTasksStopSummary } from '../db/stop-block-guard'
import {
  getTeamMessageById,
  isRowAllowedInProjectAudience,
  projectBotMessagesToTeam,
  touchBotMessageTeamProjection,
  type TeamBotSendOptions
} from '../db/team-collaboration'
import {
  audienceReadableInTurn,
  DEFAULT_USER_MESSAGE_AUDIENCE,
  parseMessageAudience,
  projectConversationKey,
  readableAudiences,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import {
  clearDelegatedTurn,
  currentTurnAudience,
  currentTurnId,
  rememberDelegatedTurn,
  runWithTurnAudience,
  runWithTurnId,
  runWithTurnReplyTo
} from './turn-audience'
import { resolveManagerReplyQuoteId } from './manager-reply-quote'
import { collectRecentWindowBotIds } from './context'
import { emitTeamChangedHint } from '../db/team-deliveries'
import { syncTeamMemoryTrigger } from '../db/team-memory-jobs'
import { syncWorkflowRuns } from './workflow-run-sync'
import { getManagerSettings } from '../db/manager-policy'
import { withTransaction } from '../db/store-shared'
import {
  ensureObligationForSourceMessage,
  findObligationForCeoEvent,
  recordObligationReply,
  resolveCeoRequestSourceMessageId
} from '../db/manager-obligations'
import { replayUnconfirmedMemberWorkTurns } from '../db/member-work-turns'
import {
  claimManagerEvents,
  completeManagerEvents,
  DEFAULT_MANAGER_EVENT_LEASE_MS,
  enqueueManagerEvent,
  retryManagerEvent,
  type ManagerEventRecovery
} from '../db/manager-events'
import {
  commitFailedManagerTurn,
  createManagerEventDispatcher,
  holdManagerEventLeases,
  ManagerTurnGate,
  managerTurnOutcome,
  recoverManagerEvents as recoverExpiredEventLeases,
  thrownManagerTurnOutcome,
  auditStaleManagerTurnLease,
  managerEventClaimsStillHeld,
  type ManagerEventDrainResult
} from './manager-events'
import { reviewUpstreamCancelledAfterEvents } from './upstream-cancelled'
import { createManagerTurnRunner, stripMachineReceiptText } from './manager-runtime'
import {
  detectMemberLifecycleClaim,
  MEMBER_CLAIM_HOST_NOTE,
  recordMemberClaimUnbackedAudit
} from './creation-claim'
import { resolveManagerRuntimeBinding } from '../db/orchestrator-config'
import {
  DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET,
  DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET
} from './manager-longrun'
import { admitManagerEventForDispatch } from '../scheduler/service'
import { DEFAULT_MANAGER_TURN_BUDGET } from '../../shared/manager-contracts'
import type { runStructuredCli } from '../runtime/cli-runner'
import type { NativeAgentSessionPort } from '../executor/generic-agent'

/**
 * 默认任务执行器：把 Bot 运行时的技能库（getSkills()）一并传给执行器，
 * 这样任务挂载的技能手册才会真正进入三个模型提示词，而不是只给模型看裸 id。
 */
export function createDefaultBotTaskRunner(
  getSkills: () => SkillMeta[],
  agentSessions?: NativeAgentSessionPort
): BotTaskRunner {
  return (options) =>
    runTaskExecutor({
      ...options,
      skills: getSkills(),
      ...(agentSessions ? { agentSessions } : {})
    })
}

interface ProjectWorkflowState {
  running: boolean
  waiting: boolean
  // A CLI-backed plan is still being drafted: nothing is executing yet.
  planning: boolean
  cancelRequested: boolean
  /** 循环运行期间收到新的调度请求；退出释放锁后合并消费一次。 */
  rescanRequested: boolean
  /** 停止尚未确认时用户点击恢复：等当前循环退出并确认停止后重新调度一次。 */
  resumeRequested: boolean
  /** 蜂群调度 V0.2（包 B §5.4）：窗口里正在跑的任务集合，保持启动顺序（最早开始的最先）。 */
  activeTaskIds: Set<string>
  failureCounts: Map<string, number>
  /** 05D D2：循环在跑的时候有工作流运行停靠了；这一轮结束后接着再跑一轮。 */
}

export interface BotRuntimeOptions {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  getSkills: () => SkillMeta[]
  /** 技能根目录（默认 ADE_SKILLS_DIR 或 <cwd>/skills）；仅 Manager 回合使用 */
  skillsDir?: string
  runTask?: BotTaskRunner
  /** 主 Agent 制定计划；默认实现走真实 CLI（可注入以便测试） */
  planAsync?: (projectId: string, text: string, options?: GoalPlanOptions) => Promise<PlanPreview>
  /** 传给默认 previewPlanWithRuntime 的 CLI runner（测试可注入；生产默认走真实 runStructuredCli） */
  cliRunnerOverride?: typeof runStructuredCli
  /** 主 Agent 的对话理解函数；默认实现走真实 CLI（可注入以便测试） */
  interpretConversation?: ConversationInterpreter
  /** 常驻会话服务；有会话驱动的运行时把两次模型调用改走会话回合（bot/turn.ts），不传则照旧 */
  sessions?: BotTurnSessionPort
  /** 原生 Session 任务执行（runtimeMode=native_session）；通常与 sessions 是同一个 AgentSessionService */
  agentSessions?: NativeAgentSessionPort
  /**
   * 05D D2：Workflow 宿主的装配依赖。传了才能启动已确认的工作流任务、四个 Workflow 管家工具才可用；
   * 不传时这些任务保持待办、工具如实返回未装配。循环、工具与宿主登记处共用这一个对象。
   */
  workflowHostDeps?: WorkflowHostDeps
  /** 项目从暂停恢复并允许重新推进时触发（用于唤醒队列中的定向团队投递）。 */
  onProjectResumed?: (projectId: string) => void
}

type BotPromptSendOptions = GoalPlanOptions & TeamBotSendOptions & {
  quotedMessageRef?: QuotedMessageRef | null
}

export type BotSendRequestOptions = BotPromptSendOptions & {
  clientRequestId?: string
}

interface BotSendCoreHooks {
  userRefId?: string | null
  quotedMessageRef?: QuotedMessageRef | null
  onUserMessage?: (messageId: string) => void
  beforeModelDispatch?: () => void
  onModelNotStarted?: () => void
  propagateModelErrors?: boolean
  noAutoRetryOnFailure?: boolean
}

export function createBotRuntime(options: BotRuntimeOptions) {
  const { store, guardrails, dataDir, getSkills } = options
  const runTask = options.runTask ?? createDefaultBotTaskRunner(getSkills, options.agentSessions)
  // 05D D2：工作流任务的启动路径与状态回写。依赖对象只有一个——Loop、管家工具与宿主登记处必须用同一份，
  // 否则同一个（数据库，项目）会被宿主登记处当成两套装配。
  const workflowHostDeps = options.workflowHostDeps
  function syncProjectWorkflow(projectId: string): void {
    syncWorkflowRuns({
      store,
      projectId,
      ...(workflowHostDeps ? { workflowHostDeps } : {}),
      emitManagerEvent: (event, payload) => emitManagerEvent(store, projectId, event, payload)
    })
  }
  if (workflowHostDeps) {
    registerWorkflowCancelNotifier(store, (projectId, runIds) =>
      cancelLocalWorkflowRuns(store, projectId, runIds)
    )
  }
  const interpret =
    options.interpretConversation ??
    createDefaultConversationInterpreter({
      dataDir,
      ...(options.cliRunnerOverride ? { cliRunnerOverride: options.cliRunnerOverride } : {})
    })
  const planAsync =
    options.planAsync ??
    ((projectId: string, text: string, planOptions?: GoalPlanOptions) =>
      previewPlanWithRuntime(
        store,
        getSkills(),
        projectId,
        text,
        planOptions?.learningRequired ? { learningRequired: true } : undefined,
        dataDir,
        options.cliRunnerOverride,
        options.sessions,
        undefined,
        planOptions?.source
      ))

  const workflows = new Map<string, ProjectWorkflowState>()
  const managerTurnGate = new ManagerTurnGate()

  const okrPostMessage: OkrPostMessage = (input) =>
    appendBotMessage(store, {
      projectId: input.projectId,
      kind: input.kind,
      text: input.text,
      actions: input.actions ?? [],
      retrospectiveId: input.retrospectiveId ?? null
    })
  const okr = createOkrRuntime({ store, postMessage: okrPostMessage })

  // 项目还没有进行中的目标时，把本周期 OKR 草案附在计划上；确认计划即生效。
  // 草案生成失败不能挡住计划本身：降级为不带草案的计划。
  function withOkrDraft(projectId: string, preview: PlanPreview): PlanPreview {
    // 联合提案已经自带目标与 KR；绝不能再叠加一份按模板生成的 OKR 草案。
    if (preview.objectiveProposal || store.getActiveObjective(projectId)) {
      return preview
    }
    try {
      return { ...preview, okrDraft: buildOkrDraft(store, projectId, preview.prompt, preview) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[bot] 生成 OKR 草案失败（计划不受影响）: ${msg}`)
      return preview
    }
  }

  function ensureWorkflow(projectId: string): ProjectWorkflowState {
    let wf = workflows.get(projectId)
    if (!wf) {
      wf = {
        running: false,
        waiting: false,
        planning: false,
        cancelRequested: false,
        rescanRequested: false,
        resumeRequested: false,
        activeTaskIds: new Set(),
        failureCounts: new Map()
      }
      workflows.set(projectId, wf)
    }
    return wf
  }

  /**
   * 05D D2：工作流运行停靠之后立即把状态回写到任务（循环正忙着也不等它这一轮结束），
   * 循环空闲时再唤醒它推进一轮。循环正在跑时它每一轮都按库里的现态接着推进，不重复起一轮。
   */
  function wakeWorkflow(projectId: string): void {
    try {
      syncProjectWorkflow(projectId)
    } catch (err) {
      console.error(`[workflow] 运行停靠后的状态回写失败：${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      if (nightShiftOwnsAutomaticDispatch(store, projectId)) {
        tickNightShift(store,projectId,nightShiftHost)
        return
      }
    } catch { return }
    // 后台运行停靠只回写结果；是否重新派工统一经过暂停/取消/重扫门禁。
    requestWorkflowScheduling(projectId)
  }

  /** 项目里是否仍有未核实的停止结果（任务、Run 或 Worker 租约）；恢复调度前必须保持阻塞。 */
  function projectHasUnresolvedStopBlock(projectId: string): boolean {
    const tasks = store.listTasks(projectId)
    if (tasks.length > 0 && getTasksStopSummary(store, tasks.map((task) => task.id)).some((item) => item.stopUnverified)) {
      return true
    }
    const run = store.db
      .prepare("SELECT 1 AS present FROM agent_runs WHERE project_id = ? AND stop_blocked_reason IS NOT NULL LIMIT 1")
      .get(projectId)
    if (run) return true
    const lease = store.db
      .prepare(
        "SELECT 1 AS present FROM collab_resource_leases l JOIN collab_worker_scopes s ON s.id = l.scope_id WHERE s.project_id = ? AND l.status = 'held' AND l.release_blocked_reason IS NOT NULL LIMIT 1"
      )
      .get(projectId)
    return Boolean(lease)
  }

  /** 暂停或未核实停止阻断的共用判定；只阻止新派工，不影响已发生结果的状态回写。 */
  function dispatchStopBlockReason(projectId: string): string | null {
    if (store.getBotState(projectId)?.paused) {
      return '项目已暂停，暂停期间不启动新的工作流'
    }
    if (projectHasUnresolvedStopBlock(projectId)) {
      return '项目存在未核实的停止结果，已保持阻塞；请先人工核实并完成对账后再启动'
    }
    return null
  }

  /**
   * 05D D2：工作流任务的启动入口——Project Loop、手动启动（IPC）与管家都走这一条路由。运行停靠之后
   * 回写状态并唤醒循环。宿主没有装配 Workflow 依赖时如实拒绝，不降级给通用执行器。
   */
  function startWorkflowOnHost(taskId: string, fromNightShift = false, beforeClaim?:()=>void): WorkflowStartOutcome {
    if (!workflowHostDeps) {
      return {
        kind: 'rejected',
        code: 'WORKFLOW_START_REJECTED',
        reason: '宿主没有装配 Workflow 执行依赖',
        resolution: '由宿主装配后重新执行'
      }
    }
    // 项目在启动时就定下来：运行停靠可能在很久之后（应用关库之后才会触发的等待不该再去读库）
    const projectId = store.getTask(taskId)?.projectId
    if (!projectId) {
      return {
        kind: 'rejected',
        code: 'WORKFLOW_TASK_NOT_STARTABLE',
        reason: `Task ${taskId} 不存在`,
        resolution: '刷新任务列表后重试'
      }
    }
    if (nightShiftOwnsAutomaticDispatch(store, projectId) && !fromNightShift) return { kind: 'rejected', code: 'WORKFLOW_NOT_READY', reason: '定时经营接管自动调度；请在经营设置调整模式', resolution: '等待本周期或明确恢复手动经营' }
    const dispatchBlock = dispatchStopBlockReason(projectId)
    if (dispatchBlock) {
      return {
        kind: 'rejected',
        code: 'WORKFLOW_NOT_READY',
        reason: dispatchBlock,
        resolution: '恢复项目或完成人工对账后再启动工作流'
      }
    }
    return startWorkflowTask(store, taskId, workflowHostDeps, {
      ...(beforeClaim?{beforeClaim}:{}),
      onSettled: () => wakeWorkflow(projectId)
    })
  }

  const nightShiftHost = {
    start: (taskId:string,beforeClaim?:()=>void) => startWorkflowOnHost(taskId,true,beforeClaim),
    clock:()=>Date.now(),
    health: (projectId:string) => !workflowHostDeps ? '宿主未装配工作流' : (workflows.get(projectId)?.running||workflows.get(projectId)?.planning||managerTurnGate.isBusy(projectId)) ? '项目原调度或 Manager 回合仍在运行' : dispatchStopBlockReason(projectId)
  }
  function requestWorkflowScheduling(projectId: string): WorkflowScheduleReceipt {
    if (nightShiftOwnsAutomaticDispatch(store, projectId)) return { accepted:false, alreadyRunning:false, blockedReason:'定时经营接管自动调度，等待周期唤醒' }
    const wf = ensureWorkflow(projectId)
    if (store.getBotState(projectId)?.paused) {
      return { accepted: false, alreadyRunning: wf.running, blockedReason: '项目已暂停，退回意见已保存；恢复执行后再调度' }
    }
    if (wf.cancelRequested) {
      return { accepted: false, alreadyRunning: wf.running, blockedReason: '项目正在停止当前执行，退回意见已保存；停止完成并恢复后再调度' }
    }
    if (wf.running) {
      wf.rescanRequested = true
      return { accepted: true, alreadyRunning: true, blockedReason: null }
    }
    // 停止结果未核实是持久化事实：重建 Runtime 后同样保持阻塞，人工对账解除后才允许重新调度
    if (projectHasUnresolvedStopBlock(projectId)) {
      return {
        accepted: false,
        alreadyRunning: false,
        blockedReason: '项目存在未核实的停止结果，已保持阻塞；请先人工核实并完成对账后再调度'
      }
    }
    startWorkflow(projectId)
    return { accepted: wf.running, alreadyRunning: false, blockedReason: null }
  }

  function scheduleFromManagerAction(projectId: string): void {
    const turnId = currentTurnId(projectId)
    if (turnId) rememberDelegatedTurn(projectId, turnId)
    requestWorkflowScheduling(projectId)
  }

  function startWorkflow(projectId: string): void {
    if (nightShiftOwnsAutomaticDispatch(store, projectId)) return
    const wf = ensureWorkflow(projectId)
    if (wf.running) return
    // 最终启动入口再次复核暂停与未核实停止阻断：只能回写既成结果，不能新建运行。
    try {
      if (dispatchStopBlockReason(projectId)) return
    } catch {
      return
    }
    wf.running = true
    wf.cancelRequested = false
    wf.waiting = false
    wf.rescanRequested = false
    wf.resumeRequested = false
    wf.activeTaskIds.clear()
    // 项目恢复后继续被暂停在步骤边界的 Workflow 条目：从检查点继续，不重放已成功步骤
    if (workflowHostDeps) {
      try {
        const host = getProjectWorkflowHost(store, projectId, workflowHostDeps)
        for (const runId of host.coordinator.resumePausedRuns(projectId)) {
          watchWorkflowRun(store, projectId, runId, workflowHostDeps, () => wakeWorkflow(projectId))
        }
      } catch {
        // 宿主未装配或库已关闭时由 Project Loop 照常处理
      }
    }

    void runWorkflowLoop({
      store,
      guardrails,
      dataDir,
      projectId,
      runTask,
      isCancelled: () => wf.cancelRequested,
      failureCounts: wf.failureCounts,
      onTaskStarted: (taskId) => {
        wf.activeTaskIds.add(taskId)
      },
      onTaskFinished: (taskId) => {
        wf.activeTaskIds.delete(taskId)
      },
      // 05D D2：宿主装配了 Workflow 依赖才启动工作流任务（与手动启动同一个入口）
      startWorkflow: workflowHostDeps ? startWorkflowOnHost : undefined,
      syncWorkflow: () => {
        if (workflowHostDeps) {
          resumeWorkflowTaskStarts(store, projectId, workflowHostDeps, {
            onSettled: () => wakeWorkflow(projectId)
          })
        }
        syncProjectWorkflow(projectId)
      }
    })
      .then((result) => {
        wf.running = false
        wf.waiting = result.waitingOnHuman
        wf.activeTaskIds.clear()
      })
      .catch((err) => {
        wf.running = false
        wf.waiting = true
        wf.activeTaskIds.clear()
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[workflow] 执行循环异常终止：${errMsg}`)
        try {
          appendBotText(store, projectId, `执行循环异常终止：${errMsg}`)
        } catch {
          // 库已经关了（应用退出之后才触发的唤醒）：对话里记不上，不留未处理的拒绝
        }
      })
      .finally(() => {
        if (!wf.rescanRequested && !wf.resumeRequested) clearDelegatedTurn(projectId)
        let managerEnabled = false
        try {
          managerEnabled = getManagerSettings(store, projectId).enabled
        } catch {
          // store 可能已随测试/进程退出关闭；静默结束，不让事件唤醒泄漏成未处理拒绝。
          return
        }
        try {
          emitProjectIdleEventIfNeeded(store, projectId, { waitingOnHuman: wf.waiting })
        } catch {
          // 管理增强事件失败不影响执行循环收尾。
        }
        try {
          const paused = Boolean(store.getBotState(projectId)?.paused)
          const pendingRescan = wf.rescanRequested
          const pendingResume = wf.resumeRequested
          wf.rescanRequested = false
          wf.resumeRequested = false
          if (!paused) {
            if (pendingResume) {
              // 原循环已经退出；只有确认没有未核实的停止结果才重新派工一次。
              if (!projectHasUnresolvedStopBlock(projectId)) {
                startWorkflow(projectId)
              } else {
                wf.waiting = true
                try {
                  appendBotText(store, projectId, '检测到未核实的停止结果，已保持阻塞；请先核实停止结果后再恢复执行。', [resumeAction()])
                } catch {
                  // 记录提示失败不改变保持阻塞的决定。
                }
              }
            } else if (pendingRescan && !wf.cancelRequested) {
              startWorkflow(projectId)
            }
          }
        } catch {
          // 库已关闭时不再重扫。
        }
        if (!managerEnabled) return
        // 执行循环收尾：此时若有 task_failed / task_review_ready / task_blocked 等状态迁移事件，
        // 跳过 10 分钟合并窗口立即唤醒管家（退避 next_attempt_at 与 ManagerTurnGate 串行不变），
        // 避免多任务 DAG 卡在待验收/故障唤醒上。
        void processManagerEvents(projectId, { ignoreWindowMs: true }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`[manager] 事件唤醒失败：${msg}`)
        })
      })
  }

  const managerEventDispatcher = createManagerEventDispatcher({
    store,
    gate: managerTurnGate,
    // ADE-13 / M5-E：调度检查与状态触发的工单复查在真正领取前，再按当前授权 / 预算 / 关闭状态复核一遍。
    admission: (event) => admitManagerEventForDispatch(store, event, Date.now()),
    // AA-05：原授权总额度跨回合累计（3 × 默认单回合额度），检查点持久化到 run_checkpoints。
    longRun: {
      totalBudget: DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET,
      attemptBudget: DEFAULT_MANAGER_TURN_BUDGET
    },
    runTurn: async ({ projectId: targetProjectId, text: eventText, events, turnId, longRun }) => {
      const resolvedBinding = resolveManagerRuntimeBinding(store, targetProjectId)
      if (!resolvedBinding.ok) {
        throw new Error(resolvedBinding.reason)
      }
      const binding = resolvedBinding.binding
      const runner = createManagerTurnRunner({
        store,
        dataDir,
        skillsDir: options.skillsDir,
        cliRunnerOverride: options.cliRunnerOverride,
        ...(options.sessions ? { sessions: options.sessions } : {}),
        // Manager 的计划提案与补丁和 Coordinator 用同一份技能范围校验（INT-13）
        getSkills: options.getSkills,
        startWorkflow: scheduleFromManagerAction,
        resetTaskFailures: (taskId) => {
          ensureWorkflow(targetProjectId).failureCounts.delete(taskId)
        },
        memberExecutionPorts: {
          ...(options.agentSessions ? { agentSessions: options.agentSessions } : {}),
          startWorkflow: scheduleFromManagerAction
        }
      })
      rememberDelegatedTurn(targetProjectId, turnId)
      const eventQuoteId = resolveManagerReplyQuoteId(store, targetProjectId, { events })
      const relatedTaskIds: string[] = []
      const seenTaskIds = new Set<string>()
      for (const ev of events) {
        let candidateTaskId: string | null = null
        if (
          ev.type === 'task_review_ready' ||
          ev.type === 'task_accepted' ||
          ev.type === 'task_failed' ||
          ev.type === 'task_blocked' ||
          ev.type === 'task_comment_added'
        ) {
          candidateTaskId = ev.ref
        } else if (ev.type === 'member_turn_finished' && ev.payloadJson) {
          try {
            const parsed = JSON.parse(ev.payloadJson) as { taskId?: unknown }
            if (typeof parsed.taskId === 'string' && parsed.taskId.trim()) {
              candidateTaskId = parsed.taskId.trim()
            }
          } catch {
            // ignore malformed payload
          }
        }
        if (candidateTaskId && !seenTaskIds.has(candidateTaskId)) {
          seenTaskIds.add(candidateTaskId)
          relatedTaskIds.push(candidateTaskId)
        }
      }
      return runWithTurnId(targetProjectId, turnId, () =>
        runWithTurnReplyTo(targetProjectId, eventQuoteId, () => runner.run({
        projectId: targetProjectId,
        text: eventText,
        binding,
        trigger: 'event',
        turnId,
        ...(relatedTaskIds.length > 0 ? { relatedTaskIds } : {}),
        paused: Boolean(store.getBotState(targetProjectId)?.paused),
        ...(longRun
          ? { budgetOverride: longRun.budget, onCheckpoint: longRun.onCheckpoint }
          : {})
      })))
    }
  })

  /**
   * 启动与定时检查过期租约（INT-15）：进程在处理 Manager 事件时退出，这些事件不会再有人提交。
   * 按与失败相同的规则排定重试或转为人工阻塞，并留下审计与待办卡片。
   */
  function recoverManagerEvents(nowMs?: number): ManagerEventRecovery[] {
    try {
      return recoverExpiredEventLeases(store, { nowMs })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[manager] 恢复过期的事件租约失败：${msg}`)
      return []
    }
  }

  /** 人工恢复：把一条被阻塞的 Manager 事件放回待处理并立即允许领取。 */
  function retryBlockedManagerEvent(projectId: string, eventId: string): boolean {
    return retryManagerEvent(store, projectId, eventId) !== null
  }

  async function processManagerEvents(
    projectId: string,
    drainOptions?: { force?: boolean; nowMs?: number; ignoreWindowMs?: boolean }
  ): Promise<ManagerEventDrainResult> {
    if (!store.getProject(projectId)) {
      return { status: 'empty', eventIds: [], remainingPending: 0, error: '项目不存在' }
    }
    if (!getManagerSettings(store, projectId).enabled) {
      return { status: 'empty', eventIds: [], remainingPending: 0, error: 'Manager 未开启' }
    }
    if (nightShiftOwnsAutomaticDispatch(store,projectId)) return {status:'empty',eventIds:[],remainingPending:managerEventDispatcher.pendingCount(projectId),error:'定时经营期间 Manager 自动事件暂存，避免绕过派发上限'}
    replayUnconfirmedMemberWorkTurns(store, projectId)
    if (store.getBotState(projectId)?.paused) {
      return {
        status: 'empty',
        eventIds: [],
        remainingPending: managerEventDispatcher.pendingCount(projectId),
        error: '项目已暂停，Manager 的自动处理已暂停'
      }
    }
    const result = await managerEventDispatcher.drain(projectId, drainOptions)
    // 蜂群调度 V0.2（包 A）：管家处理完 task_blocked 事件后复核——下游仍被同一个已取消的上游挡着、
    // 且没有未处理的同类卡时才给 CEO 发卡；管家已经改依赖、补任务、取消或升级的这里都不发。
    if (result.status === 'processed') {
      const processedIds = new Set(result.eventIds)
      try {
        reviewUpstreamCancelledAfterEvents(
          store,
          projectId,
          (result.events ?? []).filter((event) => processedIds.has(event.eventId))
        )
      } catch {
        // 兜底复核是管理增强，失败不影响事件处理结果。
      }
    }
    return result
  }

  async function processManagerEventsForAllProjects(): Promise<
    Array<{ projectId: string; result: ManagerEventDrainResult }>
  > {
    // 先恢复过期的处理租约，再按项目处理到期事件（INT-15）
    recoverManagerEvents()
    const results: Array<{ projectId: string; result: ManagerEventDrainResult }> = []
    for (const project of store.listProjects()) {
      if (!getManagerSettings(store, project.id).enabled) continue
      try {
        const wf = workflows.get(project.id)
        if (!wf?.running) {
          enqueueDueInquiryFollowups(store, project.id)
          emitProjectIdleEventIfNeeded(store, project.id, { waitingOnHuman: wf?.waiting ?? false })
        }
      } catch {
        // idle 评估失败不影响事件处理。
      }
      try {
        results.push({ projectId: project.id, result: await processManagerEvents(project.id) })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[manager] 项目 ${project.id} 事件检查失败：${msg}`)
      }
    }
    return results
  }

  function postPlanMessage(
    projectId: string,
    preview: PlanPreview,
    generatedBy?: string | null
  ): BotMessage {
    const issues = computePreFlightIssues(store, preview)
    const message = appendBotMessage(store, {
      projectId,
      kind: 'plan',
      text: preview.summary,
      plan: withOkrDraft(projectId, preview),
      preFlight: issues,
      actions: [confirmPlanAction()],
      generatedBy: generatedBy ?? null
    })
    store.setBotPendingPlanToken(projectId, preview.previewToken)
    return message
  }

  /** 暂停项目：取消正在跑的任务、置暂停位、发带「恢复执行」按钮的消息（spec §6.2 的 control=pause） */
  function pauseProject(projectId: string): BotMessage {
    const wf = ensureWorkflow(projectId)
    wf.resumeRequested = false
    if (wf.running) {
      wf.cancelRequested = true
      // 蜂群调度 V0.2：并发窗口里在跑的可能不止一个，全部取消（只取消属于自己的 Run）
      for (const taskId of [...wf.activeTaskIds]) {
        const activeRun = store
          .listAgentRuns(taskId)
          .find((r) => r.status === 'running')
        if (activeRun) {
          cancelTaskRun(store, activeRun.id)
        }
      }
    }
    store.setBotPaused(projectId, true)
    emitTeamChangedHint(store, projectId, 'bot:paused')
    return appendBotText(
      store,
      projectId,
      '已暂停当前执行，正在运行的任务会被安全取消。需要继续时点击「恢复执行」。',
      [resumeAction()]
    )
  }

  /**
   * 恢复执行的状态迁移：取消暂停位，停止尚未确认时保留恢复意图，停止结果未核实时保持阻塞；
   * 确认停止后才重新调度一次，不重复派工。
   */
  function resumeWorkflowAfterPause(projectId: string): 'started' | 'pending' | 'blocked' {
    store.setBotPaused(projectId, false)
    emitTeamChangedHint(store, projectId, 'bot:resume_requested')
    const wf = ensureWorkflow(projectId)
    if (wf.running && wf.cancelRequested) {
      wf.resumeRequested = true
      return 'pending'
    }
    if (wf.running) {
      wf.resumeRequested = false
      return 'started'
    }
    if (projectHasUnresolvedStopBlock(projectId)) {
      wf.resumeRequested = false
      return 'blocked'
    }
    wf.resumeRequested = false
    startWorkflow(projectId)
    options.onProjectResumed?.(projectId)
    return 'started'
  }

  /** 恢复执行：取消暂停位、发确认并启动执行循环（spec §6.2 的 control=resume） */
  function resumeProject(projectId: string): BotMessage {
    const outcome = resumeWorkflowAfterPause(projectId)
    if (outcome === 'pending') {
      return appendBotText(store, projectId, '已恢复执行，当前执行确认停止后会继续推进任务。')
    }
    if (outcome === 'blocked') {
      return appendBotText(
        store,
        projectId,
        '已恢复执行，但检测到未核实的停止结果，暂不重新派工；请先核实停止结果后再恢复执行。',
        [resumeAction()]
      )
    }
    return appendBotText(store, projectId, '已恢复执行，继续推进任务。')
  }

  /**
   * 下目标：由主 Agent 制定计划。制定要几十秒到几分钟，所以先回「正在制定计划」，
   * 计划出来后再发计划卡片。调用方已确认绑定的是可用的 Agent。
   * 制定失败不降级成模板计划：模板不是对目标的理解，如实告诉 CEO。
   */
  function planRetryAction(prompt: string): BotAction {
    return {
      id: 'retry-plan',
      label: '重试规划',
      recommended: true,
      type: 'regenerate_plan',
      taskId: null,
      approvalId: null,
      prompt
    }
  }

  function startGoalPlan(
    projectId: string,
    goalText: string,
    binding: RuntimeBinding,
    planOptions?: GoalPlanOptions
  ): BotMessage[] {
    const wf = ensureWorkflow(projectId)
    const teamOrigin = (planOptions as (GoalPlanOptions & { teamOrigin?: boolean }) | undefined)?.teamOrigin === true
    const thinking = appendBotText(store, projectId, '收到目标，正在制定计划，请稍候…')
    const planGeneratedBy = runtimeDisplayName(binding.runtimeId, binding.modelOverride)
    const startedAt = Date.now()
    wf.planning = true
    void planAsync(projectId, goalText, planOptions)
      .then((preview) => {
        const card = postPlanMessage(projectId, preview, planGeneratedBy)
        if (teamOrigin) projectBotMessagesToTeam(store, projectId, [card])
      })
      .catch((err) => {
        persistPlanFailureDiagnostic(store, { projectId, prompt: goalText, binding, startedAt, error: err }, dataDir)
        const failure = appendBotText(store, projectId, buildPlanFailureMessage(err), [planRetryAction(goalText)])
        if (teamOrigin) projectBotMessagesToTeam(store, projectId, [failure])
      })
      .finally(() => {
        wf.planning = false
      })
    return [thinking]
  }

  // 意图处理的依赖注入：具体分派逻辑在 bot/turns.ts
  const turnDeps: TurnHandlerDeps = {
    store,
    isPaused: (pid) => Boolean(store.getBotState(pid)?.paused),
    busyReason: (pid) => {
      const wf = ensureWorkflow(pid)
      if (wf.planning) return '上一个目标的计划还在制定中，请等计划出来后再下达新目标。'
      if (wf.running) return '当前已有执行中的计划，请等本轮任务完成或先暂停后再下达新目标。'
      return null
    },
    postPlanCard: postPlanMessage,
    pauseProject,
    resumeProject,
    startGoalPlan
  }

  // 管家动作化（spec §6.1）：五个管家级工具的宿主执行器，复用同一份 turnDeps；
  // 组装点在建好 Bot 运行时后经 AgentSessionService.setBotToolHandlers 登记。
  const toolHandlers = createBotToolHandlers({
    store,
    turnDeps,
    ...(workflowHostDeps ? { workflowHostDeps } : {}),
    // 05D D2：决定或重试让运行重新推进；再停靠时把状态回写到任务并唤醒循环
    onWorkflowAdvanced: workflowHostDeps
      ? (projectId, runId) =>
          watchWorkflowRun(store, projectId, runId, workflowHostDeps, () => wakeWorkflow(projectId))
      : undefined
  })

  /** 「记住：」开头的消息只认这几个前缀（全角/半角冒号），后面的内容原样存为一条 CEO 记忆 */
  const REMEMBER_PREFIXES = ['记住：', '记住:'] as const

  /**
   * 「记住：」是界面上的一条前缀命令（spec 6.4）：不调模型、不做语义判断，
   * 只存一条 ceo 记忆并回一条系统消息；不当作目标、提问或指令处理。
   * 其余任何状态（空闲、制定计划中、执行中、暂停中）都接受，不用等正在进行的回合。
   */
  async function handleRememberCommand(
    projectId: string,
    text: string
  ): Promise<BotMessage | null> {
    const trimmedStart = text.trimStart()
    const prefix = REMEMBER_PREFIXES.find((p) => trimmedStart.startsWith(p))
    if (!prefix) return null

    const content = trimmedStart.slice(prefix.length).trim()
    // 冒号后面是空的：不保存
    if (!content) {
      return appendBotText(store, projectId, '要记住的内容是空的')
    }
    // 超过 200 字（按字符数）：不保存、不截断，免得记下的是半句话
    if (countMemoryChars(content) > PROJECT_MEMORY_LIMITS.entryChars) {
      return appendBotText(store, projectId, '太长了，没有保存（一条记忆最多 200 字）')
    }
    store.createProjectMemory({ projectId, content, source: 'ceo' })
    // 存完导出 MEMORY.md；写不出来不挡保存（spec 6.2），结果先不用处理
    try {
      await writeMemoryFile(store, projectId)
    } catch {
      // 导出失败不影响记忆保存
    }
    return appendBotText(store, projectId, '已记住')
  }

  function resolveComposeTurnAudience(projectId: string, planOptions?: BotPromptSendOptions): MessageAudience {
    return planOptions?.audience ?? currentTurnAudience(projectId) ?? 'team'
  }

  function teamRowReadableInTurn(row: Record<string, unknown>, turnAudience: MessageAudience): boolean {
    const audience = parseMessageAudience(row.audience, 'team')
    if (!audienceReadableInTurn(audience, turnAudience)) return false
    if (audience === 'team') return isRowAllowedInProjectAudience(store, row)
    return (
      String(row.visibility) === 'restricted' &&
      row.task_id == null &&
      (audience === 'control' || audience === 'private')
    )
  }

  function restoreTeamRowBody(
    projectId: string,
    row: Record<string, unknown>,
    turnAudience: MessageAudience,
    recentBotIds: ReadonlySet<string>
  ): string | null {
    const sourceKind = String(row.source_kind ?? '')
    const sourceId = row.source_id == null ? null : String(row.source_id)
    if (sourceKind === 'bot_message' && sourceId) {
      if (recentBotIds.has(sourceId)) return null
      const bot = store.getBotMessage(sourceId)
      if (!bot || bot.projectId !== projectId) return null
      if (bot.conversationKey !== projectConversationKey(projectId)) return null
      if (!audienceReadableInTurn(parseMessageAudience(bot.audience, 'private'), turnAudience)) return null
      const restored = bot.text.replace(/\s+/g, ' ').trim()
      return restored || null
    }
    const body = String(row.body ?? '').replace(/\s+/g, ' ').trim()
    return body || null
  }

  function composeBotPromptWithTeamContext(
    projectId: string,
    text: string,
    planOptions?: BotPromptSendOptions
  ): string {
    if (!planOptions?.teamOrigin) return text
    const lines: string[] = []
    const turnAudience = resolveComposeTurnAudience(projectId, planOptions)
    const recentBotIds = collectRecentWindowBotIds(store, projectId, turnAudience)
    const readable = readableAudiences(turnAudience)
    const audiencePlaceholders = readable.map(() => '?').join(', ')

    // 附带最近 2~3 轮本回合可读群聊窗口（指针行还原 bot_messages 正文，并按受众过滤）
    const MAX_RECENT_GROUP_ITEMS = 6
    const MAX_RECENT_GROUP_CHARS = 1800
    const sourceMsgId = planOptions.teamSourceMessageId ?? null
    const sourceSeqRow = sourceMsgId
      ? (store.db
          .prepare('SELECT seq FROM team_messages WHERE id = ? AND project_id = ?')
          .get(sourceMsgId, projectId) as { seq?: number } | undefined)
      : undefined
    const sourceSeq = sourceSeqRow?.seq != null && Number.isFinite(Number(sourceSeqRow.seq))
      ? Number(sourceSeqRow.seq)
      : null
    const visibilitySql = `(
                (visibility = 'project' AND published_to_project_at IS NOT NULL)
                OR (visibility = 'restricted' AND task_id IS NULL AND audience IN ('control', 'private'))
              )`
    const recentCandidates = (
      sourceSeq !== null
        ? store.db
            .prepare(
              `SELECT * FROM team_messages
                WHERE project_id = ? AND ${visibilitySql}
                  AND audience IN (${audiencePlaceholders})
                  AND seq < ? AND id != ?
                ORDER BY seq DESC LIMIT 24`
            )
            .all(projectId, ...readable, sourceSeq, sourceMsgId)
        : store.db
            .prepare(
              `SELECT * FROM team_messages
                WHERE project_id = ? AND ${visibilitySql}
                  AND audience IN (${audiencePlaceholders})
                ORDER BY seq DESC LIMIT 24`
            )
            .all(projectId, ...readable)
    ) as Array<Record<string, unknown>>

    const memberNameCache = new Map<string, string>()
    const memberHintCache = new Map<string, { name: string; kind: string }>()
    const memberHintOf = (memberId: string): { name: string; kind: string } => {
      const cached = memberHintCache.get(memberId)
      if (cached) return cached
      const row = store.db
        .prepare('SELECT display_name, kind FROM team_members WHERE id = ? AND project_id = ?')
        .get(memberId, projectId) as { display_name?: string; kind?: string } | undefined
      const hint = {
        name: row?.display_name?.trim() || '成员',
        kind: row?.kind === 'manager' ? '项目管家' : row?.kind === 'agent' ? '项目成员' : '成员'
      }
      memberHintCache.set(memberId, hint)
      memberNameCache.set(memberId, hint.name)
      return hint
    }
    const memberNameOf = (memberId: string): string => {
      const cached = memberNameCache.get(memberId)
      if (cached !== undefined) return cached
      return memberHintOf(memberId).name
    }

    const recentSelected: string[] = []
    let recentChars = 0
    for (const row of recentCandidates) {
      if (recentSelected.length >= MAX_RECENT_GROUP_ITEMS) break
      const rowId = String(row.id ?? '')
      if (!rowId || rowId === planOptions.replyToId) continue
      if (!teamRowReadableInTurn(row, turnAudience)) continue
      const excerpt = restoreTeamRowBody(projectId, row, turnAudience, recentBotIds)?.slice(0, 300) ?? ''
      if (!excerpt) continue
      const snapshotName = String(row.author_name_snapshot ?? '').trim()
      const authorId = row.author_member_id == null ? null : String(row.author_member_id)
      const speaker = snapshotName || (authorId ? memberNameOf(authorId) : '系统')
      let mentionSuffix = ''
      if (row.mention_ids_json) {
        try {
          const ids = JSON.parse(String(row.mention_ids_json)) as unknown
          if (Array.isArray(ids) && ids.length > 0) {
            const names = ids
              .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
              .slice(0, 5)
              .map((id) => `@${memberNameOf(id)}`)
            if (names.length > 0) mentionSuffix = ` → ${names.join(' ')}`
          }
        } catch {
          // 忽略非法 mention_ids_json
        }
      }
      const line = `- [${speaker}${mentionSuffix}] ${excerpt}`
      if (recentChars + line.length > MAX_RECENT_GROUP_CHARS && recentSelected.length > 0) break
      recentSelected.push(line)
      recentChars += line.length
    }
    if (recentSelected.length > 0) {
      recentSelected.reverse()
      lines.push(
        '【最近群聊上下文（仅供背景参考，请勿重复执行其中历史请求）】',
        ...recentSelected
      )
    }

    if (planOptions.replyToId) {
      const parentRow = store.db
        .prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
        .get(planOptions.replyToId, projectId) as Record<string, unknown> | undefined
      if (parentRow && teamRowReadableInTurn(parentRow, turnAudience)) {
        const restored = restoreTeamRowBody(projectId, parentRow, turnAudience, new Set())
        const excerpt = (restored ?? String(getTeamMessageById(store, projectId, planOptions.replyToId)?.body ?? ''))
          .trim()
          .slice(0, 300)
        if (excerpt) {
          lines.push(`【回复群消息 ${planOptions.replyToId}】${excerpt}`)
          if (parentRow.source_kind === 'manager_delegation') {
            const work = store.db.prepare(`
              SELECT id, member_id, task_id, status FROM member_work_turns
               WHERE project_id = ? AND delegation_message_id = ? AND 'member_work_turn:' || id = ?
            `).get(projectId, planOptions.replyToId, String(parentRow.source_id))
            if (work) {
              lines.push(`【所回复的委派】${JSON.stringify(work)}。补充要求尚未传达给执行成员。请依据当前状态核实是否需要调整委派或提交计划变更，按实际回执说明进度。`)
            }
          }
        }
      }
    }
    if (planOptions.artifactRefs && planOptions.artifactRefs.length > 0) {
      const refsLabel = planOptions.artifactRefs
        .slice(0, 10)
        .map((r) => `${r.artifactId}@v${r.versionNo}${r.shareId ? `(share:${r.shareId})` : ''}`)
        .join(', ')
      lines.push(`【引用产物】${refsLabel}`)
    }
    if (sourceMsgId) {
      const sourceRow = store.db
        .prepare('SELECT mention_ids_json FROM team_messages WHERE id = ? AND project_id = ?')
        .get(sourceMsgId, projectId) as { mention_ids_json?: string | null } | undefined
      if (sourceRow?.mention_ids_json) {
        try {
          const ids = JSON.parse(String(sourceRow.mention_ids_json)) as unknown
          if (Array.isArray(ids) && ids.length > 0) {
            const designated = ids
              .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
              .slice(0, 5)
              .map((id) => {
                const hint = memberHintOf(id)
                return `- ${hint.name}（${hint.kind}，memberId: ${id}）`
              })
            if (designated.length > 0) {
              lines.push(
                '【这条消息指定的成员（用户点名，优先派给他）】',
                ...designated,
                '先查这个成员与它的引擎；它能工作就由你委派给它；确实不能工作时，在授权范围内换人、补新成员或自己处理，并在回复里说明变化，不要默默换人。'
              )
            }
          }
        } catch {
          // 忽略非法 mention_ids_json
        }
      }
    }
    if (lines.length === 0) return text
    return `${lines.join('\n')}\n\n${text}`
  }

  async function sendCore(
    projectId: string,
    text: string,
    planOptions?: BotPromptSendOptions,
    coreHooks?: BotSendCoreHooks
  ): Promise<BotMessage[]> {
    const turnAudience: MessageAudience = planOptions?.teamOrigin
      ? (planOptions.audience ?? DEFAULT_USER_MESSAGE_AUDIENCE)
      : 'private'
    return runWithTurnAudience(projectId, turnAudience, () =>
      sendCoreInTurn(projectId, text, planOptions, coreHooks, turnAudience)
    )
  }

  function sendCoreInTurn(
    projectId: string,
    text: string,
    planOptions: BotPromptSendOptions | undefined,
    coreHooks: BotSendCoreHooks | undefined,
    turnAudience: MessageAudience
  ): Promise<BotMessage[]> {
    const requestedQuoteRef =
      coreHooks?.quotedMessageRef !== undefined
        ? coreHooks.quotedMessageRef
        : (planOptions?.quotedMessageRef ?? null)
    const parsedQuoteRef = requestedQuoteRef == null ? null : parseQuotedMessageRef(requestedQuoteRef)
    if (requestedQuoteRef != null && (!parsedQuoteRef || parsedQuoteRef.projectId !== projectId)) {
      throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效或不属于当前项目')
    }
    const managerRow = store.db
      .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC LIMIT 1")
      .get(projectId) as { id?: string } | undefined
    const managerMemberId = managerRow?.id ? String(managerRow.id) : null
    const reusedUser = coreHooks?.userRefId ? store.getBotMessage(coreHooks.userRefId) : null
    const userMessage =
      reusedUser && reusedUser.projectId === projectId && reusedUser.role === 'user'
        ? reusedUser
        : appendUserMessage(store, projectId, text, turnAudience)
    if (!planOptions?.teamOrigin && userMessage.role === 'user') {
      projectBotMessagesToTeam(store, projectId, [userMessage])
    }
    if (parsedQuoteRef && !planOptions?.teamOrigin) {
      saveBotMessageQuotedRef(store, {
        botMessageId: userMessage.id,
        projectId,
        quotedMessageRef: parsedQuoteRef,
        targetMemberId: managerMemberId
      })
    }
    const storedQuote = getBotMessageQuotedRef(store, userMessage.id)
    const activeQuoteRef = storedQuote?.quotedMessageRef ?? (planOptions?.teamOrigin ? null : parsedQuoteRef)
    const quoteTargetMemberId = storedQuote?.targetMemberId ?? managerMemberId
    const reader = activeQuoteRef ? new ConversationMessageReader(store) : null
    const buildPromptText = (): string => {
      const base = composeBotPromptWithTeamContext(projectId, text, planOptions)
      if (!activeQuoteRef || !reader || !quoteTargetMemberId) return base
      const excerpt = reader.buildQuotedMessagePromptExcerpt({
        projectId,
        quotedMessageRef: activeQuoteRef,
        targetMemberId: quoteTargetMemberId,
        viewer: { memberId: null }
      })
      return excerpt ? `${base}\n\n${excerpt}` : base
    }
    const created: BotMessage[] = [userMessage]
    coreHooks?.onUserMessage?.(userMessage.id)
    store.ensureBotState(projectId)
    const replyQuoteId = resolveManagerReplyQuoteId(store, projectId, {
      teamSourceMessageId: planOptions?.teamSourceMessageId ?? null
    }) ?? resolveManagerReplyQuoteId(store, projectId, {
      events: [{ type: 'ceo_request', ref: userMessage.id }]
    })
    return runWithTurnReplyTo(projectId, replyQuoteId, () =>
      sendCoreInTurnQuoted(projectId, text, planOptions, coreHooks, created, buildPromptText)
    )
  }

  async function sendCoreInTurnQuoted(
    projectId: string,
    text: string,
    planOptions: BotPromptSendOptions | undefined,
    coreHooks: BotSendCoreHooks | undefined,
    created: BotMessage[],
    buildPromptText: () => string
  ): Promise<BotMessage[]> {
    // Bot 只经主 Agent 理解消息（spec §6.1）：没有可用的 Agent 就直说，不猜意图、不出计划
    const resolvedBinding = resolveManagerRuntimeBinding(store, projectId)
    if (!resolvedBinding.ok) {
      created.push(appendBotText(store, projectId, resolvedBinding.reason))
      return created
    }
    const binding = resolvedBinding.binding

    // 「记住：」放在绑定检查之后、调用 Agent 之前（spec 6.4）：没有可用的 Agent 时不生效
    const remembered = await handleRememberCommand(projectId, text)
    if (remembered) {
      created.push(remembered)
      return created
    }

    const promptText = buildPromptText()

    // Manager 默认启用（V1.5 能力默认解锁规格 §2.5）：这条消息走有界管理回合（SPEC V1.1 §3.3）；
    // 显式关闭的项目保持既有四意图分类路径，行为不变。
    if (getManagerSettings(store, projectId).enabled) {
      const userMessage = created[0]
      const eventId = `ceo_request:${userMessage.id}`
      const turnId = `mgr_ceo_${userMessage.id}`
      // V1.5 §5.6 写入点第 1 条：ceo_request 入队同事务建 open 义务；
      // 建义务失败不能让 CEO 的消息发不出去（记审计后照旧入队，payload 不带 obligationId）。
      const createdObligation: { id: string | null } = { id: null }
      try {
        withTransaction(store, () => {
          const sourceMessageId = resolveCeoRequestSourceMessageId(
            store,
            projectId,
            userMessage.id,
            planOptions?.teamSourceMessageId ?? null
          )
          const obligation = ensureObligationForSourceMessage(store, {
            projectId,
            sourceMessageId,
            sourceEventId: eventId,
            initialState: 'open'
          })
          createdObligation.id = obligation.id
          enqueueManagerEvent(store, projectId, {
            eventId,
            type: 'ceo_request',
            ref: userMessage.id,
            occurredAt: userMessage.createdAt,
            stateVersion: 0
          }, { text: promptText, obligationId: obligation.id })
        })
      } catch (err) {
        createdObligation.id = null
        try {
          store.recordAudit({
            projectId,
            actor: 'host',
            action: 'manager.obligation_create_failed',
            eventType: 'manager_event',
            decision: 'blocked',
            reason: `CEO 请求义务创建失败，已继续入队 ceo_request 事件：${err instanceof Error ? err.message : String(err)}`,
            metadataJson: JSON.stringify({ eventId, ref: userMessage.id })
          })
        } catch {
          // 审计失败也不挡 CEO 消息
        }
        enqueueManagerEvent(store, projectId, {
          eventId,
          type: 'ceo_request',
          ref: userMessage.id,
          occurredAt: userMessage.createdAt,
          stateVersion: 0
        }, { text: promptText })
      }
      // 与后台事件同一套领取与完成判定（INT-15）：带上租约，处理中退出后由启动检查恢复
      const [claim] = claimManagerEvents(store, projectId, [eventId], turnId)
      if (!claim) {
        created.push(appendBotText(store, projectId, '这条消息已在处理中，请稍候。'))
        return created
      }
      try {
        const runner = createManagerTurnRunner({
          store,
          dataDir,
          // Fix 3：CEO 回复回合在发送路径同步执行、不走 dispatcher 的长程续跑，
          // 放宽模型调用与工具动作上限（24 / 36）避免重度开局被 12 次截断，同时将墙钟上限
          // 保持在单回合 240s 内，严守主进程 BOT_SEND(330s)/TEAM_SEND(340s) IPC 桥超时边界。
          budget: DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET,
          skillsDir: options.skillsDir,
          cliRunnerOverride: options.cliRunnerOverride,
          ...(options.sessions ? { sessions: options.sessions } : {}),
          getSkills: options.getSkills,
          startWorkflow: scheduleFromManagerAction,
          resetTaskFailures: (taskId) => {
            ensureWorkflow(projectId).failureCounts.delete(taskId)
          },
          memberExecutionPorts: {
            ...(options.agentSessions ? { agentSessions: options.agentSessions } : {}),
            startWorkflow: scheduleFromManagerAction
          }
        })
        // 领取后立即续期，覆盖排队等待和执行。不要改成进闸门后才领取。
        const { message, result, directReply } = await holdManagerEventLeases(
          store,
          projectId,
          [claim],
          { leaseMs: DEFAULT_MANAGER_EVENT_LEASE_MS },
          () =>
            managerTurnGate.run(projectId, () => {
              if (!managerEventClaimsStillHeld(store, projectId, [claim])) {
                auditStaleManagerTurnLease(store, projectId, turnId)
                throw new Error('MANAGER_LEASE_STALE')
              }
              rememberDelegatedTurn(projectId, turnId)
              return runWithTurnId(projectId, turnId, () => runner.run({
                projectId,
                text: buildPromptText(),
                binding,
                turnId,
                paused: Boolean(store.getBotState(projectId)?.paused),
                beforeModelDispatch: () => {
                  if (!managerEventClaimsStillHeld(store, projectId, [claim])) {
                    auditStaleManagerTurnLease(store, projectId, turnId)
                    throw new Error('MANAGER_LEASE_STALE')
                  }
                  coreHooks?.beforeModelDispatch?.()
                },
                onModelNotStarted: coreHooks?.onModelNotStarted,
                ...(planOptions?.teamSourceMessageId ? { teamSourceMessageId: planOptions.teamSourceMessageId } : {})
              }))
            })
        )
        const outcome = managerTurnOutcome(result)
        if (outcome.kind === 'completed') {
          if (directReply) recordFeishuManagerResult(store, planOptions?.teamSourceMessageId, message, directReply)
          completeManagerEvents(store, projectId, [claim])
          // V1.5 §5.6 写入点第 2 条：只有 completed 收尾才写 replied_at 与状态；失败 / 重试不写
          try {
            const obligation = findObligationForCeoEvent(
              store,
              projectId,
              { ref: claim.event.ref, payloadJson: claim.event.payloadJson },
              { teamSourceMessageId: planOptions?.teamSourceMessageId ?? null }
            )
            if (obligation) {
              recordObligationReply(store, {
                obligationId: obligation.id,
                projectId,
                turnId,
                questions: result.questions
              })
            }
          } catch (err) {
            try {
              store.recordAudit({
                projectId,
                actor: 'host',
                action: 'manager.obligation_reply_update_failed',
                eventType: 'manager_event',
                decision: 'blocked',
                reason: `管家回合完成后更新 CEO 请求义务失败：${err instanceof Error ? err.message : String(err)}`,
                metadataJson: JSON.stringify({ eventId, turnId })
              })
            } catch {
              // 义务更新失败不影响回复落库
            }
          }
        } else {
          commitFailedManagerTurn(store, projectId, [claim], outcome, {
            turnId,
            ...(coreHooks?.noAutoRetryOnFailure ? { maxAttempts: 1 } : {})
          })
        }
        created.push(message)
        return created
      } catch (err) {
        if (err instanceof Error && err.message === 'MANAGER_LEASE_STALE') {
          return created
        }
        // 回合抛出（运行时未绑定、CLI 启动失败等）：按原因分类记入事件，之后由事件检查重试或交人工
        // 幂等 BOT_SEND 在已派发后不交给后台事件自动重跑，由发送账本统一标记 uncertain。
        commitFailedManagerTurn(store, projectId, [claim], thrownManagerTurnOutcome(err), {
          turnId,
          ...(coreHooks?.noAutoRetryOnFailure ? { maxAttempts: 1 } : {})
        })
        throw err
      }
    }

    // Agent 没给出可用结果（超时、报错、非合法输出）时这条消息不处理：不改用别的方式，也不重试
    let interpreted: InterpretResult
    try {
      if (options.interpretConversation) {
        coreHooks?.beforeModelDispatch?.()
      }
      interpreted = await interpret({
        store,
        projectId,
        text: buildPromptText(),
        binding,
        sessions: options.sessions,
        beforeModelDispatch: coreHooks?.beforeModelDispatch,
        onModelNotStarted: coreHooks?.onModelNotStarted
      })
      assertUsableInterpretation(interpreted)
    } catch (err) {
      if (coreHooks?.propagateModelErrors) throw err
      created.push(
        appendBotText(store, projectId, buildAgentFailureMessage(binding.runtimeId, err))
      )
      return created
    }

    // 动作模式（spec 管家动作化 §6.2）：模型只调了工具、没有再写字——工具做过的
    // 事（计划卡片、报告、暂停提示）已经在对话里了，不再贴任何东西，回合正常结束
    if (
      interpreted.intent === 'chat' &&
      !interpreted.reply?.trim() &&
      (interpreted.toolCallCount ?? 0) > 0
    ) {
      return created
    }

    // 防欺骗核对（V1.5 管家组队可见化 §2.4）：经典对话路径没有任何成员生命周期动作，
    // 回执支撑恒为空。chat 回复落库前检出创建/停用成员的宣称时，在原文后追加宿主核对
    // 说明并记同款审计；只追加不改写，审计写失败不挡消息。
    if (interpreted.intent === 'chat' && interpreted.reply) {
      const claim = detectMemberLifecycleClaim(interpreted.reply)
      if (claim.created || claim.deactivated) {
        interpreted = {
          ...interpreted,
          reply: `${interpreted.reply}\n\n${MEMBER_CLAIM_HOST_NOTE}`
        }
        try {
          recordMemberClaimUnbackedAudit(store, projectId, claim, [])
        } catch {
          // 审计失败不影响消息落库：核对说明照常追加
        }
      }
    }

    const replies = handleInterpreted(turnDeps, projectId, promptText, interpreted, binding, planOptions)
    if (interpreted.intent === 'chat' && interpreted.reply && replies.length === 1) {
      recordFeishuManagerResult(store, planOptions?.teamSourceMessageId, replies[0], stripMachineReceiptText(replies[0].text))
    }
    created.push(...replies)
    return created
  }

  function send(
    projectId: string,
    text: string,
    planOptions?: BotPromptSendOptions
  ): Promise<BotMessage[]> {
    return sendCore(projectId, text, planOptions)
  }

  async function sendIdempotent(
    projectId: string,
    text: string,
    options: Omit<BotSendRequestOptions, 'clientRequestId'> & { clientRequestId: string }
  ): Promise<BotSendResponse> {
    const clientRequestId = options.clientRequestId.trim()
    const quotedMessageRef = options.quotedMessageRef == null ? null : parseQuotedMessageRef(options.quotedMessageRef)
    if (options.quotedMessageRef != null && (!quotedMessageRef || quotedMessageRef.projectId !== projectId)) {
      throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效或不属于当前项目')
    }
    const outcome = await executeChatSendIdempotent<BotMessage[]>({
      db: store.db,
      channel: 'bot',
      scope: projectId,
      projectId,
      clientRequestId,
      payload: {
        projectId,
        text,
        teamOrigin: options.teamOrigin === true,
        replyToId: options.replyToId ?? null,
        artifactRefs: options.artifactRefs ?? null,
        quotedMessageRef
      },
      reconcileDispatched: async (record) => {
        if (managerTurnGate.isBusy(projectId) || workflows.get(projectId)?.planning) {
          return { status: 'uncertain', reason: '项目仍有在途 Manager 回合或规划，暂不收敛' }
        }
        const userMessage = record.userRefId ? store.getBotMessage(record.userRefId) : null
        if (!userMessage || userMessage.projectId !== projectId || userMessage.role !== 'user') {
          return { status: 'uncertain', reason: '未找到该请求对应的用户消息落库记录' }
        }
        const userRow = store.db
          .prepare('SELECT rowid AS rid FROM bot_messages WHERE id = ?')
          .get(userMessage.id) as { rid?: number } | undefined
        const userRid = Number(userRow?.rid ?? 0)
        if (!userRid) {
          return { status: 'uncertain', reason: '无法定位用户消息在 bot_messages 中的位置' }
        }
        const nextUserRow = store.db
          .prepare("SELECT MIN(rowid) AS rid FROM bot_messages WHERE project_id = ? AND role = 'user' AND rowid > ?")
          .get(projectId, userRid) as { rid?: number | null } | undefined
        const nextUserRid = nextUserRow?.rid != null ? Number(nextUserRow.rid) : Number.MAX_SAFE_INTEGER
        const replyRows = store.db
          .prepare(
            `SELECT id FROM bot_messages
             WHERE project_id = ? AND role = 'bot' AND rowid > ? AND rowid < ?
             ORDER BY rowid ASC`
          )
          .all(projectId, userRid, nextUserRid) as Array<{ id: string }>
        const replies = replyRows
          .map((row) => store.getBotMessage(row.id))
          .filter((message): message is BotMessage => message !== null)
        if (replies.length === 0) {
          return { status: 'uncertain', reason: '未检索到该请求之后的已落库管家回复，不自动重调模型' }
        }
        return { status: 'completed', result: [userMessage, ...replies] }
      },
      execute: (ctx) =>
        sendCore(projectId, text, options, {
          userRefId: ctx.userRefId,
          onUserMessage: (messageId) => ctx.setUserRefId(messageId),
          beforeModelDispatch: () => ctx.markDispatched(),
          onModelNotStarted: () => ctx.resetDispatched(),
          propagateModelErrors: true,
          noAutoRetryOnFailure: true
        })
    })
    if (outcome.status === 'uncertain') return outcome.receipt
    return { sendState: 'completed', messages: outcome.result }
  }

  /** 显式规划入口（供确定性代码/测试调用）：把 learningRequired 等显式选项原样交给 planner。 */
  async function planGoal(
    projectId: string,
    goalText: string,
    planOptions?: GoalPlanOptions
  ): Promise<PlanPreview> {
    const resolvedBinding = resolveManagerRuntimeBinding(store, projectId)
    if (!resolvedBinding.ok) {
      throw new Error(resolvedBinding.reason)
    }
    return planAsync(projectId, goalText, planOptions)
  }

  /**
   * FIX-04.2 显式“基于已确认复盘规划下一轮”生产入口：不经过自然语言意图识别，
   * 强制 learningRequired=true 交给默认 planner，并把计划卡片落库。
   */
  async function planFromConfirmedRetrospectives(
    projectId: string,
    goalText: string
  ): Promise<PlanPreview> {
    const resolvedBinding = resolveManagerRuntimeBinding(store, projectId)
    if (!resolvedBinding.ok) {
      throw new Error(resolvedBinding.reason)
    }
    const binding = resolvedBinding.binding
    if (store.getBotState(projectId)?.paused) {
      throw new Error('项目已暂停，请先恢复执行后再基于已确认复盘规划下一轮。')
    }
    const busyReason = turnDeps.busyReason(projectId)
    if (busyReason) throw new Error(busyReason)
    const wf = ensureWorkflow(projectId)
    wf.planning = true
    try {
      const preview = await planAsync(projectId, goalText, { learningRequired: true, source: 'goal' })
      postPlanMessage(projectId, preview, runtimeDisplayName(binding.runtimeId, binding.modelOverride))
      return preview
    } finally {
      wf.planning = false
    }
  }

  function hasProjectedPlanForPrompt(projectId: string, promptText: string): boolean {
    const rows = store.db.prepare(`
      SELECT bm.plan_json
        FROM team_messages tm
        JOIN bot_messages bm ON bm.id = tm.source_id
       WHERE tm.project_id = ? AND tm.source_kind = 'bot_message' AND bm.kind = 'plan' AND bm.plan_json IS NOT NULL
       ORDER BY tm.seq DESC
       LIMIT 20
    `).all(projectId) as Array<{ plan_json?: string }>
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.plan_json)) as { prompt?: string }
        if (parsed.prompt?.trim() === promptText) return true
      } catch {
        // 忽略非法 JSON
      }
    }
    return false
  }

  /**
   * 「基于原需求重新生成」入口（INT-14 / UX-02）：用旧卡片里的原话重新走预览，
   * 只生成新的待确认计划卡片，不自动确认，也不复用任何旧的临时授权。
   */
  function regeneratePlanFromPrompt(
    projectId: string,
    promptText: string,
    regenerateOptions?: { teamOrigin?: boolean }
  ): BotMessage[] {
    const text = promptText.trim()
    if (!text) throw new Error('原需求为空，无法重新生成计划')
    if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
    const resolvedBinding = resolveManagerRuntimeBinding(store, projectId)
    if (!resolvedBinding.ok) {
      throw new Error(resolvedBinding.reason)
    }
    const binding = resolvedBinding.binding
    if (store.getBotState(projectId)?.paused) {
      throw new Error('项目已暂停，请先恢复执行后再重新生成计划。')
    }
    const busyReason = turnDeps.busyReason(projectId)
    if (busyReason) throw new Error(busyReason)
    const shouldProjectToTeam = regenerateOptions?.teamOrigin === true || hasProjectedPlanForPrompt(projectId, text)
    const wf = ensureWorkflow(projectId)
    wf.planning = true
    const startedAt = Date.now()
    const thinking = appendBotText(
      store,
      projectId,
      '收到，基于原需求重新制定计划（仅生成新的待确认预览，不会自动确认）…'
    )
    if (shouldProjectToTeam) projectBotMessagesToTeam(store, projectId, [thinking])
    void planAsync(projectId, text)
      .then((preview) => {
        const card = postPlanMessage(projectId, preview, runtimeDisplayName(binding.runtimeId, binding.modelOverride))
        if (shouldProjectToTeam) projectBotMessagesToTeam(store, projectId, [card])
      })
      .catch((err) => {
        persistPlanFailureDiagnostic(store, { projectId, prompt: text, binding, startedAt, error: err }, dataDir)
        const failure = appendBotText(store, projectId, buildPlanFailureMessage(err), [planRetryAction(text)])
        if (shouldProjectToTeam) projectBotMessagesToTeam(store, projectId, [failure])
      })
      .finally(() => {
        wf.planning = false
      })
    return [thinking]
  }

  /**
   * 重试调度（只启动工作流）：确认已成功、任务已创建，重试不会再次调用 confirmPlan。
   * 返回最新的宿主回执（调度状态单独记录，不改变确认记录）。
   */
  function retryPlanDispatch(projectId: string, previewToken: string): PlanPreviewState {
    const confirmation = store.getPlanConfirmation(previewToken)
    if (!confirmation || confirmation.projectId !== projectId) {
      throw new Error('找不到该计划的确认记录，无法重试调度')
    }
    try {
      startWorkflow(projectId)
      markPlanPreviewDispatch(store, previewToken, {
        status: 'scheduled',
        error: null,
        updatedAt: new Date().toISOString()
      })
    } catch (err) {
      markPlanPreviewDispatch(store, previewToken, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString()
      })
    }
    return getPlanPreviewState(store, previewToken)
  }

  async function act(
    projectId: string,
    messageId: string,
    actionId: string,
    note?: string
  ): Promise<BotMessage[]> {
    const message = store.getBotMessage(messageId)
    if (!message || message.projectId !== projectId) {
      throw new Error(`消息不存在: ${messageId}`)
    }
    // 处理结果落在消息上，重启后旧卡片也不会被重复执行
    if (message.actedAt) {
      throw new Error('该消息的操作已执行过，不能重复执行')
    }
    const action = message.actions.find((a) => a.id === actionId)
    if (!action) {
      throw new Error(`消息中不存在该操作: ${actionId}`)
    }
    const projectedInTeam = Boolean(
      store.db.prepare(
        "SELECT 1 FROM team_messages WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ? LIMIT 1"
      ).get(projectId, messageId)
    )
    if (action.type === 'regenerate_plan') {
      if (!action.prompt?.trim()) throw new Error('原目标缺失，无法重试规划')
      const retried = regeneratePlanFromPrompt(
        projectId,
        action.prompt,
        projectedInTeam ? { teamOrigin: true } : undefined
      )
      store.markBotMessageActed(messageId)
      touchBotMessageTeamProjection(store, messageId)
      return retried
    }

    const ctx: BotActionContext = {
      store,
      guardrails,
      dataDir,
      runTask,
      startWorkflow,
      resumeWorkflow: resumeWorkflowAfterPause,
      configurationHealth: id=>!workflows.get(id)?.running&&!workflows.get(id)?.planning&&!managerTurnGate.isBusy(id)&&!dispatchStopBlockReason(id)&&!store.listTasks(id).some(t=>t.status==='running'),
      resetTaskFailures: (taskId) => {
        ensureWorkflow(projectId).failureCounts.delete(taskId)
      }
    }
    const outcome = await applyBotActionWithOutcome(ctx, { projectId, message, action, note })
    // 确认被校验拒绝且仍可重试时不把消息标成已执行；是否成功以确认记录/回执为准。
    if (outcome.markActed !== false) {
      store.markBotMessageActed(messageId)
      touchBotMessageTeamProjection(store, messageId)
      if (action.type === 'confirm_plan') {
        try {
          syncTeamMemoryTrigger(store, { projectId, trigger: 'formal_confirm' })
        } catch {
          // 记忆同步投影失败不回滚正式计划确认
        }
      }
    }
    if (projectedInTeam && outcome.messages.length > 0) {
      projectBotMessagesToTeam(store, projectId, outcome.messages)
    }
    return outcome.messages
  }

  function listMessages(projectId: string, limit?: number): BotMessage[] {
    return store.listBotMessages(projectId, limit)
  }

  function resolveWorkflowState(projectId: string): {
    state: BotWorkflowState
    /** 兼容字段：并发窗口里最早开始的那个在跑任务（渲染层只读单个字段）。 */
    activeTaskId: string | null
    /** 蜂群调度 V0.2（包 B §5.4）：全部在跑任务，保持启动顺序。 */
    activeTaskIds: string[]
  } {
    const state = store.ensureBotState(projectId)
    if (state.paused) {
      return { state: 'paused', activeTaskId: null, activeTaskIds: [] }
    }
    const wf = workflows.get(projectId)
    if (wf?.running) {
      const activeTaskIds = [...wf.activeTaskIds]
      return { state: 'running', activeTaskId: activeTaskIds[0] ?? null, activeTaskIds }
    }
    if (wf?.planning) {
      return { state: 'planning', activeTaskId: null, activeTaskIds: [] }
    }
    if (wf?.waiting || hasOpenHumanItems(store, projectId)) {
      return { state: 'waiting', activeTaskId: null, activeTaskIds: [] }
    }
    return { state: 'idle', activeTaskId: null, activeTaskIds: [] }
  }

  function status(projectId: string): BotStatus {
    const { state, activeTaskId, activeTaskIds } = resolveWorkflowState(projectId)
    const last = store.getLatestBotMessage(projectId)
    return {
      projectId,
      state,
      activeTaskId,
      activeTaskIds,
      pendingPlanPreviewToken: store.getBotState(projectId)?.pendingPlanToken ?? null,
      lastMessageId: last?.id ?? null
    }
  }

  async function pause(projectId: string): Promise<BotStatus> {
    pauseProject(projectId)
    return status(projectId)
  }

  function runDueChecks(projectId: string): OkrDueCheckResult {
    return okr.runDueChecks(projectId)
  }

  function runDueChecksForAllProjects(): OkrDueCheckResult[] {
    const results: OkrDueCheckResult[] = []
    for (const project of store.listProjects()) {
      // 该项目的执行循环正在推进时跳过，避免周报 / 复盘与执行互相交错
      if (workflows.get(project.id)?.running) continue
      try {
        results.push(okr.runDueChecks(project.id))
      } catch (err) {
        // 定时检查出错只记录，不抛出，更不能拖垮整个 utility 进程
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[okr] 项目 ${project.id} 周期检查失败: ${msg}`)
      }
    }
    return results
  }

  return {
    send,
    sendIdempotent,
    act,
    listMessages,
    status,
    pause,
    runDueChecks,
    runDueChecksForAllProjects,
    processManagerEvents,
    processManagerEventsForAllProjects,
    /** 启动与定时调用：恢复过期的 Manager 事件租约（INT-15） */
    recoverManagerEvents,
    /** 人工恢复一条被阻塞的 Manager 事件；不是 needs_manual 时返回 false */
    retryBlockedManagerEvent,
    planGoal,
    planFromConfirmedRetrospectives,
    regeneratePlan: regeneratePlanFromPrompt,
    retryPlanDispatch,
    /** 管家级工具的宿主执行器（spec 管家动作化 §6.1）；由组装点登记进会话服务 */
    toolHandlers,
    /** 05D D2：手动启动一项工作流任务——与 Project Loop 同一条启动路径（05D 规格 §4.2） */
    startWorkflowTask: (taskId:string) => startWorkflowOnHost(taskId),
    runNightShift: (now?:number) => tickNightShiftAll(store,now===undefined?nightShiftHost:{...nightShiftHost,clock:()=>now},now??Date.now()),
    canEnableNightShift: (projectId:string) => !workflows.get(projectId)?.running&&!workflows.get(projectId)?.planning&&!managerTurnGate.isBusy(projectId),
    /** 退回返工只在项目循环明确接收后报告排队；不直接发起模型调用。 */
    requestWorkflowScheduling
  }
}

export type BotRuntime = ReturnType<typeof createBotRuntime>
