import { getNightShiftView, saveNightShiftPlan } from './scheduler/night-shift'
import type { NightShiftSaveInput } from '../shared/night-shift'
import { startDesktopFeishu } from './feishu/desktop'
import { modelReadiness } from './runtime/model-readiness'
import { resolveZcodeModelSelectionFromEnv } from './runtime/zcode-provider-runtime'
import { listManagerEventsNeedingManual, listManagerEventTurnIds } from './db/manager-events'
import { listBoardDelegationOverview } from './db/board-delegations'
import { saveMessageDraft } from './db/message-drafts'
import { promoteDelegationToTask } from './db/lightweight-tasks'
import { submitTaskCandidateForReview } from './db/task-review-submission'
import { queryProjectFeatureMap } from './verification/feature-map'
import type { ProjectFeatureMapQueryInput } from '../shared/feature-map'
import { isMessageAudience } from '../shared/orchestrator-audience'
import { listManagerActionsByTurns } from './db/manager-state'
import { getManagerSettings, updateManagerSettings } from './db/manager-policy'
import { replayUnconfirmedMemberWorkTurns, setMemberWorkDriver, setMemberTurnFinishedWake } from './db/member-work-turns'
import { wakeManagerForTaskComment } from './bot/task-comment-wake'
import {
  listActualCosts,
  listProductionReservations,
  recordActualCost,
  releaseReservation,
  setProductionBudget,
  settleReservation
} from './db/actual-costs'
import {
  confirmCostAuthorization,
  getCostAuthorization,
  revokeCostAuthorization
} from './db/cost-authorization'
import {
  getRuntimeFallbackChain,
  setRuntimeFallbackChain
} from './runtime/runtime-fallback'
import {
  browserSourceApproveSchema,
  browserSourceCandidateSchema,
  browserSourceProjectSchema,
  browserSourceRejectSchema,
  browserSourceRevokeSchema,
  decideBrowserSourceAuthorization,
  listBrowserSourceAuthorizations,
  listBrowserSourceCandidates,
  revokeBrowserSourceAuthorization,
  submitBrowserSourceCandidate
} from './db/browser-source-authorizations'
import { countPendingManagerEvents } from './db/manager-events'
import {
  createSessionAssociation,
  exportActiveSessionAssociations,
  listSessionAssociations,
  readSessionAssociation,
  revokeSessionAssociation
} from './db/session-associations'
import {
  listManagerManualEvents,
  managerEventRetrySchema,
  managerSettingsUpdateSchema,
  readManagerSettingsView,
  updateManagerSettingsChecked
} from './bot/manager-settings-service'
import { readContentPackage } from './acceptance/content-package'
import { deliveryRejectionReason } from './acceptance/content-acceptance'
import { assembleContentPackage } from './acceptance/assemble-content-package'
import { assembleArticlePackage } from './acceptance/assemble-article-package'
import { configurePublishTarget, getPublishTarget } from './publish/publish-targets'
import { discourseCredentialRef, hasPublishCredential, setPublishCredential } from './publish/credential-store'
import {
  executeControlledPublish,
  listExternalEffectOperations,
  reconcilePublishOperation
} from './publish/external-effect-service'
import { projectPackCandidateRequest, readPackCandidateStatus } from './workflow/pack-candidate-status'
import { ApprovedPublishDispatcher } from './publish/approved-dispatch'
import { ScopeInputQueue } from './chat/input-queue'
import { listRuntimeModels } from './runtime/model-list'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import type {
  AccountStage,
  AgentRole,
  AgentSessionEventRecord,
  AgentSessionStatusRecord,
  AnalyzeBenchmarkInput,
  AppSettings,
  CloseSprintInput,
  ConfirmPlanInput,
  CreateAccountTrackInput,
  CreateProjectInput,
  CreateSkuInput,
  CreateSprintInput,
  CreateTaskInput,
  GuardrailCheckInput,
  ImportAssetInput,
  OkrDraft,
  OpenAgentSessionInput,
  PlanScope,
  ProductionReservationFilter,
  ProjectMemoryAddInput,
  ProjectMemoryReconfirmInput,
  ProjectMemoryUpdateInput,
  RecordMetricInput,
  ExecuteControlledPublishInput,
  ReconcilePublishOperationInput,
  RegisterPublishInput,
  ReviewTaskInput,
  RunReplicationInput,
  RuntimeProviderId,
  SetRuntimeBindingInput,
  SkillMeta,
  StoryboardBlueprint,
  TaskStatus,
  TransitionTaskInput,
  UpdateBotProfileInput,
  UpdateKeyResultInput,
  UpdateTaskInput,
  WorkflowAcceptedResult
} from '../shared/contracts'
import { IPC_CHANNELS, type UtilityRpcRequest, type UtilityRpcResponse } from '../shared/ipc'
import type { OpenMemberContextSessionInput } from '../shared/team-context-contracts'
import {
  confirmPlan,
  planTasksFromPrompt,
  previewPlan,
  previewPlanWithRuntime
} from './coordinator/planner'
import { createManualTask } from './coordinator/manual-task'
import { getPlanPreviewState } from './db/plan-previews'
import {
  getOrchestratorConfig,
  resetOrchestratorConfig,
  updateOrchestratorConfig
} from './db/orchestrator-config'
import {
    assertBrowserPageResourceLease,
    claimBrowserPageResourceLease,
    releaseBrowserPageResourceLease,
    verifyBrowserWorkerScopePolicy
} from './db/browser-page-resource-lease'
import {
  getWorkOrderDetailView,
  listWorkOrderOverviews,
  requireWorkOrderViewId
} from './db/work-order-views'
import { getTaskCollaborationSummary } from './db/task-collaboration-views'
import { getTasksStopSummary } from './db/stop-block-guard'
import { getTasksCandidateCheckSummary } from './db/candidate-check-summary'
import { getTasksBoardSummaries, getTaskWorkContext } from './db/task-board-views'
import { getPlanPatchHistory } from './db/plan-change-history'
import {
  authorizeTeamDeliveryCall,
  recordTeamDeliveryCallResult,
  type ManagerCallSpend
} from './bot/manager-cost-gate'
import { isTeamWorkMemoryEnabled, setTeamWorkMemoryEnabled } from './db/team-contexts'
import { getTeamMemorySettings, setTeamMemorySettings } from './db/team-memory-settings'
import { syncTeamMemoryTrigger } from './db/team-memory-jobs'
import { respondToTeamPlanningText } from './db/team-decisions'
import { inspectTeamTextForExecution } from './bot/messages'
import {
  readProjectGroup, editProjectGroup, shortIdOf,
  deactivateTeamMember,
  evaluateTeamMemberBudgetAvailability,
  evaluateTeamMemberRuntimeAvailability,
  inviteTeamMember
} from './db/team-member-lifecycle'
import { listWorkerScopes } from './db/worker-collaboration'
import { createMemberProfileRepository } from './members/member-profile-repository'
import { ConversationMessageReader } from './chat/conversation-message-reader'
import { parseConversationReadIpcInput } from './chat/conversation-ipc'
import { parseQuotedMessageRef } from './chat/chat-message-projector'
import { listMemberRouteReceipts } from './members/group-receipts'
import { resolveMemberRuntimeForMember } from './members/runtime-resolver'
import type {
  SaveMemberProfileInput,
  SaveMemberRuntimePreferenceInput
} from '../shared/member-contracts'
import { getTaskTimeline } from './db/task-timeline'
import { getTaskHandoff } from './db/task-handoffs'
import {
  getTeamMessageById,
  getTeamWelcome,
  listProjectMessages,
  listTaskMessages,
  listTeamChanges,
  listTeamIncrementalMessages,
  listTeamMembers,
  publishTeamMessageReference,
  routeTeamSend
} from './db/team-collaboration'
import {
  TeamDeliveryEngine,
  createSessionTeamDeliveryDriver,
  listTeamDeliveries,
  subscribeTeamChangedHints,
  type TeamDeliveryReconcileInput
} from './db/team-deliveries'
import {
  closeWorkOrderAction,
  confirmWorkOrderAction,
  linkWorkOrderTaskAction,
  resolveWorkOrderBlockerAction,
  transitionWorkOrderAction
} from './db/work-order-actions'
import { getCeoInbox, markCeoInboxRead } from './db/work-order-inbox'
import {
  getWorkOrderAcceptanceView,
  submitWorkOrderEvidenceAction
} from './db/work-order-evidence'
import { isBrainCliRuntime } from './bot/conversation'
import { AgentSessionService } from './agent-session/service'
import { productionSidecarOptions } from './agent-interaction/process-manager'
import { agentInteractionPolicyFromEnv } from './agent-interaction/lazy-handle'
import { predictBotTurnMode } from './bot/turn-mode'
import { createBotRuntime } from './bot/runtime'
import { runSchedulerTickForAllProjects } from './scheduler/service'
import { appendBotMessage } from './bot/messages'
import { createOkrRuntime } from './okr/service'
import { AdeStore } from './db/store'
import {
  getExecutorCapabilities,
  runTaskExecutor,
  stopTaskRun
} from './executor/task-executor'
import { getProjectWorkflowHost, type WorkflowHostDeps } from './executor/workflow-host'
import { composeRestrictedPacks, type RestrictedPackHostConfig } from './workflow/restricted-pack-composition'
import { workflowAuthorityFor } from './executor/workflow-start'
import {
  auditWorkflowActionRefusal,
  buildWorkflowTaskStatusView,
  workflowActionTargetRefusal
} from './executor/workflow-task-view'
import { resolveApprovalRequest } from './bot/workflow-decision-approval'
import { declaresWorkflowExecution } from './db/task-lifecycle'
import { ExecutorRegistry } from '../shared/workflow/executor-registry'
import { reconcileStopBlockedTask } from './db/worker-collaboration-wiring'
import { GuardrailEngine } from './guardrails/guardrail-engine'
import { applyReviewDecision } from './review/apply-review'
import { importAssetWithOptionalCopy } from './assets/import-copy'
import { regenerateMemoryFiles, writeMemoryFile } from './memory/memory-file'
import { memoryOverview } from './memory/memory-overview'
import {
  OrganizationLearningError,
  approveLearningCandidate,
  authorizeHostHumanLearningAction,
  collectLearningCandidates,
  getProjectLearningPolicyVersion,
  desktopLearningAuthorizationVersion,
  learningApproveIpcSchema,
  learningCollectIpcSchema,
  learningListIpcSchema,
  learningPolicySetIpcSchema,
  learningRejectIpcSchema,
  learningRevokeIpcSchema,
  listLearningCandidates,
  rejectLearningCandidate,
  resolveProjectHumanMemberId,
  revokeLearningCandidate,
  setProjectLearningPolicyVersion
} from './memory/organization-learning'
import { analyzeCompetitorVideo } from './replication/fast-clone-analyzer'
import { runFastCloneReplication } from './replication/four-a-bridge'
import {
  configureRuntimeCliResolver,
  detectInstalledRuntimes,
  refreshRuntimeSearchEnvironment
} from './runtime/cli-detector'
import { getRuntimeCliOverrides } from './db/runtime-setup'
import { readRunLogTail } from './runtime/cli-runner'
import { RuntimeSetupService } from './runtime/runtime-setup-service'
import {
  registerInquiryProtocolProbe,
  reverifyStaleProtocolsOnStartup,
  shouldAutoReverifyProtocolsOnStartup
} from './runtime/protocol-reverify'
import { verifyAndRecordSessionAdapter } from './agent-session/session-adapter-verification'
import { loadSkillsFromDir } from './skills/skill-loader'
import { getToolSpec, listBuiltinTools } from './tools/tool-registry'
import { attachMainRpcClient, callMainRpc, isMainRpcAvailable } from './browser/main-rpc'
import { BROWSER_MAIN_RPC_METHODS } from '../shared/browser-harness'

interface ParentPortLike {
  on(event: 'message', listener: (event: { data?: unknown } | unknown) => void): void
  postMessage(message: unknown): void
}

function closeBrowserContextForTerminalWorkOrder(order: {
  projectId: string
  id: string
  state: string
}): void {
  if (order.state !== 'closed' && order.state !== 'cancelled') return
  if (!isMainRpcAvailable()) return
  void callMainRpc(BROWSER_MAIN_RPC_METHODS.CLOSE_CONTEXT, {
    projectId: order.projectId,
    contextScopeId: `work_order:${order.id}`,
    reason: `work_order_${order.state}`
  }, 5_000).catch(() => undefined)
}

function asRecord(params: unknown): Record<string, unknown> {
  return params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function unwrapSingle<T>(params: unknown): T {
  return (Array.isArray(params) ? params[0] : params) as T
}

function resolveProjectIdParam(params: unknown): string {
  if (typeof params === 'string') return params
  if (Array.isArray(params)) return String(params[0] ?? '')
  const rec = asRecord(params)
  return String(rec.projectId ?? '')
}

function resolveTaskIdParam(params: unknown): string {
  if (typeof params === 'string') return params
  if (Array.isArray(params)) return String(params[0] ?? '')
  const rec = asRecord(params)
  return String(rec.taskId ?? '')
}

function resolveRunIdParam(params: unknown): string {
  if (typeof params === 'string') return params
  if (Array.isArray(params)) return String(params[0] ?? '')
  const rec = asRecord(params)
  return String(rec.runId ?? '')
}

function resolveObjectiveIdParam(params: unknown): string {
  if (typeof params === 'string') return params
  if (Array.isArray(params)) return String(params[0] ?? '')
  const rec = asRecord(params)
  return String(rec.objectiveId ?? '')
}

function resolveRuntimeIdParam(params: unknown): RuntimeProviderId {
  if (typeof params === 'string') return params as RuntimeProviderId
  if (Array.isArray(params)) return String(params[0] ?? '') as RuntimeProviderId
  const rec = asRecord(params)
  return String(rec.runtimeId ?? '') as RuntimeProviderId
}

/** 检查项目目录是否已不存在或不再是目录；未配置目录（如内存库）返回 false */
function isProjectDirectoryMissing(projectDir: string): boolean {
  if (!projectDir) return false
  try {
    return !statSync(projectDir).isDirectory()
  } catch {
    return true
  }
}

function safeLoadSkills(skillsDir: string): SkillMeta[] {
  try {
    return loadSkillsFromDir(skillsDir)
  } catch (err) {
    // loadSkillsFromDir only throws for directory-level problems now; keep the
    // runtime alive but leave an actionable trace instead of failing silently.
    console.error(
      `[skills] Failed to load skill library from ${skillsDir}: ${err instanceof Error ? err.message : String(err)}`
    )
    return []
  }
}

export function createUtilityRuntime(options?: {
  dataDir?: string
  dbPath?: string
  skillsDir?: string
  // Trusted embedding only. The desktop entry point supplies no Pack approval provider.
  packExecutionFor?: WorkflowHostDeps['packExecutionFor']
  restrictedPacks?: RestrictedPackHostConfig
  createAgentSessions?: (store: AdeStore, dataDir: string) => AgentSessionService
  onAgentSessionEvent?: (record: AgentSessionEventRecord) => void
  onAgentSessionStatus?: (record: AgentSessionStatusRecord) => void
  onTeamChanged?: (hint: import('../shared/team-contracts').TeamChangedHint) => void
}) {
  const dataDir = options?.dataDir ?? process.env.ADE_DATA_DIR ?? join(process.cwd(), '.ade-data')
  const dbPath = options?.dbPath ?? process.env.ADE_DB_PATH ?? join(dataDir, 'ade.sqlite')
  const skillsDir = options?.skillsDir ?? process.env.ADE_SKILLS_DIR ?? join(process.cwd(), 'skills')

  const store = new AdeStore(dbPath, dataDir)
  configureRuntimeCliResolver({
    overrides: getRuntimeCliOverrides(store),
    includeDefaultDirs:
      Boolean(process.versions.electron) || process.env.ADE_RUNTIME_DEFAULT_DIRS === '1'
  })
  void refreshRuntimeSearchEnvironment().catch(() => undefined)
  const seedDemoOnStart =
    process.env.ADE_SEED_DEMO === '1' ||
    (process.env.ADE_SEED_DEMO !== '0' &&
      (!process.versions.electron || process.env.NODE_ENV === 'development'))
  if (seedDemoOnStart) store.seedDemoProjectIfEmpty()

  // 启动时按记忆列表重写所有活跃的非演示项目 MEMORY.md（内容未变时不写盘；升级后首次启动会替换旧模板）
  void regenerateMemoryFiles(store).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[memory] 启动时更新项目记忆文件失败: ${msg}`)
  })

  let skills = safeLoadSkills(skillsDir)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  // 会话服务要先于 Bot 建立：主 Agent 的运行时有常驻驱动时，Bot 的两次模型调用走它（设计 §4.5）
  // REL-04: 宿主生成并注入 ADE MCP 配置；ADE_DISABLE_ADE_MCP=1 为显式回退开关
  // （移除条件：真实 DSH 根/子代理与第二 Runtime 验收通过且无回归；责任人：发布负责人）。
  const agentInteractionPolicy = agentInteractionPolicyFromEnv()
  const zcodeModelSelection = resolveZcodeModelSelectionFromEnv(process.env)
  const agentSessions = options?.createAgentSessions?.(store, dataDir) ?? new AgentSessionService(store, {
    dataDir,
    mcpEnabled: process.env.ADE_DISABLE_ADE_MCP !== '1',
    ...(zcodeModelSelection ? { zcodeModelSelection } : {}),
    agentInteraction: {
      ...agentInteractionPolicy,
      processManagerOptions: productionSidecarOptions()
    }
  })
  if (options?.onAgentSessionEvent) {
    agentSessions.onEvent(options.onAgentSessionEvent)
  }
  if (options?.onAgentSessionStatus) {
    agentSessions.onStatus(options.onAgentSessionStatus)
  }
  // 05D D2：Workflow 宿主的真实依赖——Project Loop 的工作流启动路径、四个 Workflow 管家工具与宿主登记处
  // 共用这一个对象。注册表里现在没有任何已登记的执行器：内置 Kit 只有 agent 步骤（经真实委派端口执行），
  // 带工具步骤的 Kit 在目录层就判为不可用。授权清单取自项目里已确认的工作流任务：用户确认计划就是
  // 对相应能力的批准，任务取消后随之收回；启动本身还要宿主开关 ADE_WORKFLOW_KIT_START=1。
  const restrictedPacks = options?.restrictedPacks
    ? composeRestrictedPacks(store, dataDir, options.restrictedPacks)
    : undefined
  const workflowHostDeps: WorkflowHostDeps = {
    registry: new ExecutorRegistry(),
    sessions: agentSessions,
    dataDir,
    packExecutionFor: options?.packExecutionFor,
    ...restrictedPacks,
    authorityFor: (projectId) => workflowAuthorityFor(store, projectId)
  }
  const memberProfileRepository = createMemberProfileRepository(store, {
    sessionPresence: (sessionId) => agentSessions.sessionPresence(sessionId)
  })
  const conversationReader = new ConversationMessageReader(store)
  const runtimeSetup = new RuntimeSetupService({
    store,
    dataDir,
    verifyProtocol: async (runtimeId) => {
      const verification = await verifyAndRecordSessionAdapter(
        agentSessions,
        store,
        runtimeId
      )
      return {
        ok: verification.result === 'verified',
        detail:
          verification.result === 'verified'
            ? '零提示词协议握手通过。'
            : verification.reason ?? '协议握手未通过。'
      }
    }
  })
  // V1.5 管家自主运营 §5.2：启动后对「被角色绑定或 active 成员使用」且过期 / 未验证的引擎
  // 自动重握手（零提示词、不花 token）；单飞、不阻塞启动。默认开，ADE_DISABLE_PROTOCOL_REVERIFY=1 关闭。
  if (shouldAutoReverifyProtocolsOnStartup()) {
    registerInquiryProtocolProbe(store, async id => (await runtimeSetup.verify(id, 'protocol')).protocol.status === 'verified')
    void reverifyStaleProtocolsOnStartup({ store, runtimeSetup }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[runtime] 启动自动重握手失败: ${message}`)
    })
  }
  const autoPumpTeamDeliveries = process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY !== '1'
  let teamDeliveryEngineRef: TeamDeliveryEngine | null = null
  function triggerAutoTeamPump(projectId: string): void {
    if (!autoPumpTeamDeliveries || !teamDeliveryEngineRef) return
    void teamDeliveryEngineRef.pump(projectId).catch(() => undefined)
  }

  const bot = createBotRuntime({
    store,
    guardrails,
    dataDir,
    sessions: agentSessions,
    agentSessions,
    workflowHostDeps,
    onProjectResumed: (projectId) => {
      triggerAutoTeamPump(projectId)
    },
    getSkills: () => {
      skills = safeLoadSkills(skillsDir)
      return skills
    }
  })
  // 管家动作化（spec §7.1）：Bot 运行时建在会话服务之后，这里把五个管家级工具的执行器登记进宿主
  agentSessions.setBotToolHandlers(bot.toolHandlers)

  // D5-E E4：团队投递引擎（真实 driver 走 E2 openMemberContext + send，装配 Runtime/预算/Scope 门禁）
  const teamDeliveryDriver = createSessionTeamDeliveryDriver(agentSessions)
  setMemberWorkDriver(teamDeliveryDriver)

  // 问询委派 wakeWorkflow=false 不走工作流收尾回调：成员回合终态入队 member_turn_finished 后需主动唤醒管家
  // 消费这批新事件（ignoreWindowMs 仅跳过 10 分钟合并窗口，退避 next_attempt_at 与 ManagerTurnGate 串行不变）。
  setMemberTurnFinishedWake((projectId) => {
    void bot.processManagerEvents(projectId, { ignoreWindowMs: true }).catch(() => undefined)
  })
  const teamDeliveryEngine = new TeamDeliveryEngine(store, {
    driver: teamDeliveryDriver,
    runtimeCheck: ({ projectId, runtimeId }) => {
      if (!runtimeId) {
        return { ok: false, reasonCode: 'RUNTIME_UNAVAILABLE', reason: '成员尚未配置可用 Runtime', retryable: true }
      }
      const avail = evaluateTeamMemberRuntimeAvailability(store, runtimeId, projectId)
      return avail.available
        ? { ok: true }
        : { ok: false, reasonCode: 'RUNTIME_UNAVAILABLE', ...(avail.reason ? { reason: avail.reason } : {}), retryable: true }
    },
    budgetCheck: ({ projectId, memberId }) => {
      const runtimeId = resolveMemberRuntimeForMember(store, {
        projectId,
        memberId,
        isRuntimeAvailable: () => true
      }).runtimeId || 'builtin_mock'
      const budget = evaluateTeamMemberBudgetAvailability(store, projectId, runtimeId, 0)
      if (budget.status === 'ok') return { ok: true }
      return {
        ok: false,
        reasonCode: budget.reasonCode ?? 'BUDGET_DENIED',
        ...(budget.reason ? { reason: budget.reason } : {}),
        retryable: false
      }
    },
    authorizeSpend: ({ projectId, deliveryId, attempt, memberId, runtimeId, taskId, runId }) => {
      const auth = authorizeTeamDeliveryCall(store, {
        projectId,
        deliveryId,
        attempt,
        memberId,
        runtimeId,
        taskId,
        runId
      })
      if (!auth.ok) {
        return {
          ok: false,
          reasonCode: auth.reasonCode,
          reason: `${auth.reason}；${auth.resolution}`,
          retryable: false
        }
      }
      return { ok: true, handle: auth.spend }
    },
    settleSpend: (handle, outcome, error) => {
      recordTeamDeliveryCallResult(store, handle as ManagerCallSpend, {
        outcome,
        ...(error ? { error } : {})
      })
    },
    scopeCheck: ({ projectId, memberId, taskId, runId }) => {
      if (!taskId && !runId) return { ok: true }
      const activeScopes = listWorkerScopes(store, { projectId, status: 'active' }).filter(
        (s) => s.workerId === memberId
      )
      if (activeScopes.length === 0) return { ok: true }
      const matches = activeScopes.some(
        (s) => (taskId ? s.taskId === taskId : true) && (runId && s.runId ? s.runId === runId : true)
      )
      return matches ? { ok: true } : { ok: false, reasonCode: 'SCOPE_DENIED' }
    }
  })
  teamDeliveryEngineRef = teamDeliveryEngine
  const unsubscribeTeamHints = options?.onTeamChanged
    ? subscribeTeamChangedHints(options.onTeamChanged)
    : null
  void unsubscribeTeamHints

  function scheduleAfterTaskCompletion(taskId: string): void {
    const task = store.getTask(taskId)
    if (task?.status === 'done') bot.requestWorkflowScheduling(task.projectId)
  }

  const approvedPublishDispatcher = new ApprovedPublishDispatcher(store, { dataDir }, scheduleAfterTaskCompletion)
  const wakeApprovedPublish = (projectId?: string) => {
    void approvedPublishDispatcher.wake(projectId).catch(() => undefined)
  }

  /**
   * 05D D2：手动启动工作流任务与 Project Loop 走同一条路由（规格 §4.2）。声明了工作流执行的任务经启动路径
   * 登记后立即返回——不是 {task, run}，不伪造 AgentRun；被拒的原因与处理办法原样抛给调用方。
   * 普通任务返回 null，交给通用执行器。
   */
  async function startWorkflowManually(params: unknown): Promise<WorkflowAcceptedResult | null> {
    const rec = asRecord(params)
    const taskId = Array.isArray(params)
      ? String(params[0] ?? '')
      : typeof params === 'string'
        ? params
        : String(rec.taskId ?? '')
    const task = taskId ? store.getTask(taskId) : null
    if (!task || !declaresWorkflowExecution(store, task)) return null
    const outcome = await bot.startWorkflowTask(task.id)
    if (outcome.kind === 'rejected') throw new Error(`${outcome.reason}。${outcome.resolution}`)
    return outcome
  }

  // 启动时先恢复上一次运行留下的 Manager 事件租约、团队投递未决行与团队记忆未决意图（INT-15 / T16 / E7）。
  // 之后的定时检查在 processManagerEventsForAllProjects 里每次先做同样的事。
  bot.recoverManagerEvents()
  void teamDeliveryEngine.recover().catch(() => undefined)
  try {
    for (const p of store.listProjects()) {
      syncTeamMemoryTrigger(store, { projectId: p.id, trigger: 'restart' })
    }
  } catch {
    // 记忆恢复失败不影响主进程启动
  }

  // 定时唤醒（调整文档 §4.1 的缺口）：每 10 分钟做一次周报 / 周期结束检查，
  // 启动约 30 秒后先跑一次。执行循环占用中的项目会被跳过；出错只记录不抛出。
  const OKR_CHECK_INTERVAL_MS = 10 * 60 * 1000
  const OKR_CHECK_STARTUP_DELAY_MS = 30_000
  let okrChecksStopped = false
  let okrCheckInFlight: Promise<void> | null = null
  function runOkrDueChecksSafely(): void {
    if (okrChecksStopped || okrCheckInFlight) return
    okrCheckInFlight = Promise.resolve()
      .then(async () => {
        bot.runDueChecksForAllProjects()
        try {
          // ADE-13：复用现有 10 分钟检查定时器物化到期调度并过门禁入队（不调用模型）。
          runSchedulerTickForAllProjects(store)
          bot.runNightShift()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`[scheduler] 定时调度检查失败: ${msg}`)
        }
        await bot.processManagerEventsForAllProjects()
        wakeApprovedPublish()
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[okr] 定时周期检查失败: ${msg}`)
      })
      .finally(() => {
        okrCheckInFlight = null
      })
  }
  const okrStartupTimer = setTimeout(runOkrDueChecksSafely, OKR_CHECK_STARTUP_DELAY_MS)
  okrStartupTimer.unref?.()
  const okrIntervalTimer = setInterval(runOkrDueChecksSafely, OKR_CHECK_INTERVAL_MS)
  okrIntervalTimer.unref?.()

  // Embedded hosts/tests own their store lifetime. Stop periodic work and wait
  // for a running check before closing the store; an unref timer alone is not cleanup.
  async function stopPeriodicChecks(): Promise<void> {
    okrChecksStopped = true
    clearTimeout(okrStartupTimer)
    clearInterval(okrIntervalTimer)
    await okrCheckInFlight
  }

  // OKR 面板的 RPC 入口：复盘卡片等消息走同一条 Bot 对话流
  const okr = createOkrRuntime({
    store,
    postMessage: (input) =>
      appendBotMessage(store, {
        projectId: input.projectId,
        kind: input.kind,
        text: input.text,
        actions: input.actions ?? [],
        retrospectiveId: input.retrospectiveId ?? null
      })
  })

  type QueuedSendPayload = {
    scopeId: string
    method: string
    params: unknown
    clientRequestId: string
    text: string
    quotedMessageRef: import('../shared/chat/contracts').QuotedMessageRef | null
  }

  // 用户输入队列（宿主权威，不持久化）：群聊按 bot:<projectId>、项目群按 team:<projectId> 各自串行，
  // 两个面互不阻塞。排队项在真正派发前不落库、不归属到任何回合。
  const userInputQueue = new ScopeInputQueue<QueuedSendPayload>({
    scopeOf: (payload) => payload.scopeId,
    dispatch: (payload) => dispatchNow(payload.method, payload.params)
  })

  /**
   * 用户输入的入队判定：只有群聊（bot.send）与项目群普通发言（team.send）走输入队列。
   * 空闲时照常立即派发（调用方照样等结果、拿错误）；有在途回合时只入队并立即返回回执。
   */
  async function submitQueuedInput(
    method: string,
    params: unknown
  ): Promise<{ handled: true; result: unknown } | { handled: false }> {
    if (method !== IPC_CHANNELS.BOT_SEND && method !== IPC_CHANNELS.TEAM_SEND) return { handled: false }
    const rec = asRecord(params)
    const projectId = String(rec.projectId ?? '').trim()
    const clientRequestId = String(rec.clientRequestId ?? '').trim()
    const text = String(rec.text ?? '')
    if (!projectId || !clientRequestId || !text.trim()) return { handled: false }
    if (method === IPC_CHANNELS.TEAM_SEND && (rec.operationKind !== 'message' || rec.taskId)) {
      // 任务评论有自己的会话与回执，不进项目群输入队列
      return { handled: false }
    }
    let quotedMessageRef: import('../shared/chat/contracts').QuotedMessageRef | null = null
    if (rec.quotedMessageRef != null) {
      const ref = parseQuotedMessageRef(rec.quotedMessageRef)
      if (!ref || ref.projectId !== projectId) {
        throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效或不属于当前项目')
      }
      quotedMessageRef = ref
    }
    const surface = method === IPC_CHANNELS.BOT_SEND ? 'bot' : 'team'
    const submitted = userInputQueue.submit(
      { scopeId: `${surface}:${projectId}`, method, params, clientRequestId, text, quotedMessageRef },
      { text, clientRequestId, quotedMessageRef }
    )
    if (submitted.queued) {
      return {
        handled: true,
        result: { sendState: 'queued', clientRequestId, queued: submitted.receipt }
      }
    }
    return { handled: true, result: await submitted.promise }
  }
  async function handleRequest(req: UtilityRpcRequest): Promise<UtilityRpcResponse> {
    try {
      const result = await dispatch(req.method, req.params)
      return { id: req.id, ok: true, result }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { id: req.id, ok: false, error: message }
    }
  }

  async function dispatch(method: string, params: unknown): Promise<unknown> {
    const queuedInput = await submitQueuedInput(method, params)
    if (queuedInput.handled) return queuedInput.result
    return dispatchNow(method, params)
  }

  async function sendTeamInput(params: unknown, externalInput = false): Promise<import('../shared/team-contracts').TeamReceipt> {
    // 宿主派生作者与身份；TeamSend 严格拒绝作者、角色、系统署名等额外字段。
    // 群普通发言由 routeTeamSend 经 bot.send 适配器路由一次；任务评论仍走原 sendTeamMessage。
    // 任务卡评论的管家唤醒也在接口处理函数里做（routeTeamSend 自身保持零管家调用），见下方 wake。
    const receipt = await routeTeamSend(store, bot, params, {
      beforeBotSend: (messageId, send) => {
        const inspection = inspectTeamTextForExecution(send.text)
        if (inspection.kind === 'suggestion_or_discussion') return null
        if (externalInput) return { intercepted: true, reasonCode: 'DESKTOP_CONFIRMATION_REQUIRED' }
        const outcome = respondToTeamPlanningText(store, { projectId: send.projectId, messageId })
        return {
          intercepted: true,
          reasonCode: outcome.outcome.toUpperCase(),
          guidance: outcome.guidance
        }
      }
    })
    const projectId = String(asRecord(params).projectId ?? '').trim()
    if (projectId && receipt.status !== 'blocked' && receipt.displaySurface === 'task_and_project') {
      try {
        syncTeamMemoryTrigger(store, { projectId, trigger: 'chat_threshold', audienceRef: 'project' })
      } catch {
        // 记忆同步投影失败不回滚群发送
      }
    }
    // 任务卡上的用户评论唤醒管家：接口不等管家回合结束，回执照旧立即返回；
    // wakeManagerForTaskComment 里的判断是第二道防线（作者、来源面与受众）。
    const commentTaskId = String(asRecord(params).taskId ?? '').trim()
    if (projectId && commentTaskId && receipt.status !== 'blocked') {
      void wakeManagerForTaskComment(store, bot, projectId, receipt.messageId).catch(() => undefined)
    }
    if (projectId && receipt.status !== 'blocked') {
      triggerAutoTeamPump(projectId)
    }
    return receipt
  }

  async function dispatchNow(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case IPC_CHANNELS.PROJECTS_PACK_CANDIDATE_STATUS: {
        const request = projectPackCandidateRequest.safeParse(params)
        if (!request.success) throw new Error('PACK_CANDIDATE_REQUEST_INVALID')
        const { projectId, ...selection } = request.data
        return readPackCandidateStatus(store, projectId, selection)
      }

      case IPC_CHANNELS.PROJECTS_LIST:
        return store.listProjects().map((project) => ({
          ...project,
          directoryMissing: isProjectDirectoryMissing(project.projectDir)
        }))

      case IPC_CHANNELS.PROJECT_COSTS_LIST:
        return listActualCosts(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.PROJECT_COSTS_RECORD:
        return recordActualCost(store, unwrapSingle<unknown>(params))

      case IPC_CHANNELS.PROJECT_COSTS_RESERVATIONS_LIST: {
        const record = asRecord(params)
        const projectId = resolveProjectIdParam(params)
        const filter = record.filter && typeof record.filter === 'object' && !Array.isArray(record.filter)
          ? record.filter as ProductionReservationFilter
          : {}
        return listProductionReservations(store, projectId, filter)
      }

      case IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE: {
        const record = asRecord(params)
        // 只有明确的 true 才算「已向供应商核实未扣费」的确认；缺省、字符串等一律按未确认处理
        return releaseReservation(
          store,
          String(record.reservationId ?? ''),
          String(record.reason ?? ''),
          'user',
          { confirmNotCharged: record.confirmNotCharged === true }
        )
      }

      case IPC_CHANNELS.PROJECT_COSTS_RESERVATION_SETTLE: {
        const record = asRecord(params)
        return settleReservation(store, String(record.reservationId ?? ''), {
          amountUsd: Number(record.amountUsd),
          reason: String(record.reason ?? ''),
          actor: 'user'
        })
      }

      case IPC_CHANNELS.PROJECT_NIGHT_SHIFT_GET:
        return getNightShiftView(store,resolveProjectIdParam(params))
      case IPC_CHANNELS.PROJECT_NIGHT_SHIFT_SAVE: {
        const input=unwrapSingle<NightShiftSaveInput>(params)
        if(input.plan?.enabled&&!bot.canEnableNightShift(input.projectId))throw new Error('项目仍有原调度，请先等待结算')
        return saveNightShiftPlan(store,input)
      }
      case IPC_CHANNELS.PROJECT_MANAGER_ENABLED_GET:
        return getManagerSettings(store, resolveProjectIdParam(params)).enabled

      case IPC_CHANNELS.PROJECT_MANAGER_ENABLED_SET: {
        const { enabled } = asRecord(params)
        if (typeof enabled !== 'boolean') throw new Error('Manager 启用状态必须是布尔值')
        const projectId = resolveProjectIdParam(params)
        const nextEnabled = updateManagerSettings(store, projectId, { enabled }).enabled
        if (nextEnabled) {
          replayUnconfirmedMemberWorkTurns(store, projectId)
          void bot.processManagerEvents(projectId).catch(() => undefined)
        }
        return nextEnabled
      }

      case IPC_CHANNELS.PROJECT_MANAGER_EVENTS_BLOCKED: {
        const projectId = resolveProjectIdParam(params)
        return listManagerEventsNeedingManual(store, projectId).map((event) => ({
          eventId: event.eventId,
          type: event.type,
          ref: event.ref,
          lastError: event.lastError,
          attemptCount: event.attemptCount,
          appliedActions: listManagerActionsByTurns(store, projectId, listManagerEventTurnIds(store, event.eventId))
            .map(({ actionId, actionKind, receipt }) => ({ actionId, kind: actionKind, reason: receipt.reason }))
        }))
      }

      case IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY: {
        const projectId = resolveProjectIdParam(params)
        const { eventId } = asRecord(params)
        if (typeof eventId !== 'string' || !eventId.trim()) throw new Error('缺少 Manager 事件 ID')
        if (!getManagerSettings(store, projectId).enabled) throw new Error('请先启用 Manager')
        const queued = bot.retryBlockedManagerEvent(projectId, eventId)
        if (queued) {
          void bot.processManagerEvents(projectId).catch((err: unknown) => {
            console.error('[manager] 人工恢复后的事件调度失败', err)
          })
        }
        return queued
      }

      case IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_GET:
        return getCostAuthorization(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM:
        return confirmCostAuthorization(store, unwrapSingle<unknown>(params))

      case IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_REVOKE: {
        const record = asRecord(params)
        return revokeCostAuthorization(
          store,
          resolveProjectIdParam(params),
          typeof record.reason === 'string' ? record.reason : ''
        )
      }

      case IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_GET:
        return getRuntimeFallbackChain(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_SET: {
        const record = asRecord(params)
        const chain = Array.isArray(record.chain) ? record.chain.map((item) => String(item)) : []
        return setRuntimeFallbackChain(store, resolveProjectIdParam(params), chain)
      }

      case IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST: {
        const { projectId } = browserSourceProjectSchema.parse(unwrapSingle<unknown>(params))
        if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
        return listBrowserSourceAuthorizations(store, projectId)
      }

      case IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST: {
        const { projectId } = browserSourceProjectSchema.parse(unwrapSingle<unknown>(params))
        if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
        return listBrowserSourceCandidates(store, projectId)
      }

      case IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT: {
        const input = browserSourceCandidateSchema.parse(unwrapSingle<unknown>(params))
        return submitBrowserSourceCandidate(store, input)
      }

      case IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE: {
        const input = browserSourceApproveSchema.parse(unwrapSingle<unknown>(params))
        return decideBrowserSourceAuthorization(store, {
          authorizationId: input.authorizationId,
          projectId: input.projectId,
          decision: 'approve',
          decidedBy: 'ceo',
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {})
        })
      }

      case IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REJECT: {
        const input = browserSourceRejectSchema.parse(unwrapSingle<unknown>(params))
        return decideBrowserSourceAuthorization(store, {
          authorizationId: input.authorizationId,
          projectId: input.projectId,
          decision: 'reject',
          decidedBy: 'ceo',
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {})
        })
      }

      case IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE: {
        const input = browserSourceRevokeSchema.parse(unwrapSingle<unknown>(params))
        return revokeBrowserSourceAuthorization(store, {
          authorizationId: input.authorizationId,
          projectId: input.projectId,
          revokedBy: 'ceo',
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {})
        })
      }

      case IPC_CHANNELS.MANAGER_SETTINGS_GET:
        return readManagerSettingsView(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.MANAGER_SETTINGS_UPDATE: {
        const input = managerSettingsUpdateSchema.parse(unwrapSingle<unknown>(params))
        return updateManagerSettingsChecked(store, input.projectId, input.patch, {
          expectedRevision: input.expectedRevision,
          actor: 'ceo'
        })
      }

      case IPC_CHANNELS.MANAGER_EVENTS_LIST_MANUAL:
        return listManagerManualEvents(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.MANAGER_EVENT_RETRY: {
        const input = managerEventRetrySchema.parse(unwrapSingle<unknown>(params))
        if (!store.getProject(input.projectId)) throw new Error(`项目不存在: ${input.projectId}`)
        const retried = bot.retryBlockedManagerEvent(input.projectId, input.eventId)
        if (!retried) {
          return {
            retried: false,
            eventId: input.eventId,
            drainStatus: null,
            error: '事件不存在、不属于当前项目，或不在待人工恢复状态',
            remainingPending: countPendingManagerEvents(store, input.projectId)
          }
        }
        const drained = await bot.processManagerEvents(input.projectId, { force: true })
        return {
          retried: true,
          eventId: input.eventId,
          drainStatus: drained.status,
          error: drained.error ?? null,
          remainingPending: drained.remainingPending
        }
      }

      case IPC_CHANNELS.PROJECTS_SET_PRODUCTION_BUDGET:
        return setProductionBudget(store, unwrapSingle<unknown>(params))

      case IPC_CHANNELS.PROJECTS_CREATE:
        return store.createProject(unwrapSingle<CreateProjectInput>(params))

      case IPC_CHANNELS.PROJECTS_SET_DIRECTORY: {
        const rec = asRecord(params)
        const projectId = Array.isArray(params)
          ? String(params[0] ?? '')
          : String(rec.projectId ?? '')
        const directory = Array.isArray(params)
          ? String(params[1] ?? '')
          : String(rec.directory ?? '')
        const project = store.setProjectDirectory(projectId, directory)
        const writeResult = await writeMemoryFile(store, project.id)
        return {
          project,
          memoryFileError: writeResult.error
        }
      }

      case IPC_CHANNELS.PROJECTS_GET_FEATURE_MAP: {
        const rec = asRecord(params)
        const projectId = Array.isArray(params)
          ? String(params[0] ?? '')
          : String(rec.projectId ?? '')
        const query = (Array.isArray(params) ? params[1] : rec.query) as ProjectFeatureMapQueryInput | undefined
        return queryProjectFeatureMap(store, projectId, query ?? {})
      }

      case IPC_CHANNELS.SKUS_LIST:
        return store.listSkus(resolveProjectIdParam(params))

      case IPC_CHANNELS.SKUS_CREATE:
        return store.createSku(unwrapSingle<CreateSkuInput>(params))

      case IPC_CHANNELS.ASSETS_LIST: {
        if (typeof params === 'string') return store.listAssets(params)
        if (Array.isArray(params)) {
          return store.listAssets(
            String(params[0] ?? ''),
            params[1] ? String(params[1]) : undefined
          )
        }
        const rec = asRecord(params)
        return store.listAssets(
          String(rec.projectId ?? ''),
          rec.skuId ? String(rec.skuId) : undefined
        )
      }

      case IPC_CHANNELS.ASSETS_IMPORT: {
        const input = unwrapSingle<ImportAssetInput>(params)
        return await importAssetWithOptionalCopy(store, input)
      }

      case IPC_CHANNELS.ASSETS_SAVE_MESSAGE_DRAFT: {
        const input = unwrapSingle<import('../shared/contracts').SaveMessageDraftInput>(params)
        return saveMessageDraft(store, dataDir, input)
      }

      case IPC_CHANNELS.BENCHMARKS_LIST:
        return store.listBenchmarks(resolveProjectIdParam(params))

      case IPC_CHANNELS.BENCHMARKS_ANALYZE: {
        const input = unwrapSingle<AnalyzeBenchmarkInput>(params)
        if (!input?.sourceVideoPath || !existsSync(input.sourceVideoPath)) {
          throw new Error(`Source video not found: ${input?.sourceVideoPath ?? '(empty)'}`)
        }
        const benchmarkId = `bm_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const cloneMode = input.cloneMode ?? 'fast'
        const workDir = join(dataDir, 'benchmarks', benchmarkId)
        const blueprint = await analyzeCompetitorVideo({
          benchmarkId,
          videoPath: input.sourceVideoPath,
          cloneMode,
          workDir
        })
        const title =
          input.title?.trim() ||
          basename(input.sourceVideoPath, extname(input.sourceVideoPath)) ||
          '未命名竞品视频拆解'

        const benchmark = store.createBenchmark({
          id: benchmarkId,
          projectId: input.projectId,
          platform: input.platform,
          sourceUrl: input.sourceVideoPath,
          accountHandle: input.accountHandle ?? null,
          title,
          cloneMode,
          blueprintJson: JSON.stringify(blueprint),
          visualLockJson: JSON.stringify(blueprint.visualLock)
        })

        return { benchmark, blueprint }
      }

      case IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT: {
        if (Array.isArray(params)) {
          return store.updateBenchmarkBlueprint(
            String(params[0]),
            params[1] as StoryboardBlueprint
          )
        }
        const rec = asRecord(params)
        return store.updateBenchmarkBlueprint(
          String(rec.benchmarkId),
          rec.blueprint as StoryboardBlueprint
        )
      }

      case IPC_CHANNELS.REPLICATION_RUN: {
        const input = unwrapSingle<RunReplicationInput>(params)
        return await runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input
        })
      }

      case IPC_CHANNELS.ACCOUNTS_LIST:
        return store.listAccountTracks(resolveProjectIdParam(params))

      case IPC_CHANNELS.ACCOUNTS_CREATE:
        return store.createAccountTrack(unwrapSingle<CreateAccountTrackInput>(params))

      case IPC_CHANNELS.ACCOUNTS_UPDATE_STAGE: {
        if (Array.isArray(params)) {
          return store.updateAccountStage(
            String(params[0]),
            params[1] as AccountStage,
            params[2] as string | undefined
          )
        }
        const rec = asRecord(params)
        return store.updateAccountStage(
          String(rec.accountId),
          rec.stage as AccountStage,
          rec.note as string | undefined
        )
      }

      case IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY: {
        if (Array.isArray(params)) {
          return store.updateAccountProxy(String(params[0]), (params[1] ?? null) as string | null)
        }
        const rec = asRecord(params)
        return store.updateAccountProxy(
          String(rec.accountId),
          (rec.proxyUrl ?? null) as string | null
        )
      }

      case IPC_CHANNELS.TASKS_LIST:
        return store.listTasks(resolveProjectIdParam(params))

      case IPC_CHANNELS.TASKS_CREATE:
        // 手工创建与模型提案走同一份校验（INT-13）：新任务必须显式声明 execution，不通过时不写入
        return createManualTask(store, unwrapSingle<CreateTaskInput>(params), {
          skills: safeLoadSkills(skillsDir)
        })

      case IPC_CHANNELS.TASKS_UPDATE:
        return store.updateTask(unwrapSingle<UpdateTaskInput>(params))

      case IPC_CHANNELS.TASKS_UPDATE_STATUS: {
        if (Array.isArray(params)) {
          const task = store.updateTaskStatus(
            String(params[0]),
            params[1] as TaskStatus,
            params[2] as string | undefined
          )
          scheduleAfterTaskCompletion(task.id)
          return task
        }
        const rec = asRecord(params)
        const task = store.updateTaskStatus(
          String(rec.taskId),
          rec.status as TaskStatus,
          rec.summary as string | undefined
        )
        scheduleAfterTaskCompletion(task.id)
        return task
      }

      case IPC_CHANNELS.TASKS_TRANSITION: {
        const task = store.transitionTask(unwrapSingle<TransitionTaskInput>(params))
        scheduleAfterTaskCompletion(task.id)
        return task
      }

      case IPC_CHANNELS.TASKS_ASSEMBLE_CONTENT_PACKAGE:
        return await assembleContentPackage(store, dataDir, unwrapSingle<unknown>(params))

      case IPC_CHANNELS.TASKS_ASSEMBLE_ARTICLE_PACKAGE:
        return await assembleArticlePackage(store, dataDir, unwrapSingle<unknown>(params))

      case IPC_CHANNELS.TASKS_READ_CONTENT_PACKAGE: {
        const asset = store.getAsset(unwrapSingle<string>(params))
        if (!asset || asset.kind !== 'content_package') throw new Error('找不到内容包')
        const issue = deliveryRejectionReason(asset, asset, (id) => store.getAsset(id))
        if (issue) throw new Error(issue)
        return readContentPackage(asset)
      }

      case IPC_CHANNELS.TASKS_SUBMIT_CANDIDATE:
        return submitTaskCandidateForReview(store, unwrapSingle<import('../shared/contracts').SubmitTaskCandidateInput>(params))

      case IPC_CHANNELS.TASKS_REVIEW:
        return await applyReviewDecision(
          {
            store,
            guardrails,
            dataDir,
            skills: safeLoadSkills(skillsDir),
            agentSessions,
            requestWorkflowScheduling: bot.requestWorkflowScheduling
          },
          unwrapSingle<ReviewTaskInput>(params)
        )

      case IPC_CHANNELS.TASKS_RUN_EXECUTOR: {
        // 技能库随执行器调用一起传入：任务挂载的技能手册才能进模型提示词
        const executorSkills = safeLoadSkills(skillsDir)
        // 05D D2：工作流任务走启动路径（登记后立即返回）；普通任务照旧交给通用执行器
        const workflowStarted = await startWorkflowManually(params)
        if (workflowStarted) return workflowStarted
        if (typeof params === 'string') {
          return await runTaskExecutor({
            store,
            guardrails,
            dataDir,
            taskId: params,
            skills: executorSkills,
            agentSessions
          })
        }
        if (Array.isArray(params)) {
          const opts = asRecord(params[1])
          return await runTaskExecutor({
            store,
            guardrails,
            dataDir,
            taskId: String(params[0] ?? ''),
            retryOfRunId: opts.retryOfRunId ? String(opts.retryOfRunId) : undefined,
            triggeredBy: opts.triggeredBy ? String(opts.triggeredBy) : undefined,
            skills: executorSkills,
            agentSessions
          })
        }
        const rec = asRecord(params)
        const nestedOpts = asRecord(rec.options)
        const retryOfRunId = rec.retryOfRunId ?? nestedOpts.retryOfRunId
        const triggeredBy = rec.triggeredBy ?? nestedOpts.triggeredBy
        return await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: String(rec.taskId ?? ''),
          retryOfRunId: retryOfRunId ? String(retryOfRunId) : undefined,
          triggeredBy: triggeredBy ? String(triggeredBy) : undefined,
          skills: executorSkills,
          agentSessions
        })
      }

      case IPC_CHANNELS.TASKS_CANCEL_RUN:
        return await stopTaskRun(store, resolveRunIdParam(params), { agentSessions })

      // REL-10：人工核实停止后的对账入口（任务卡"确认已停止"）。释放被阻断的租约、解除重新派工的阻断；
      // 不自动重新执行任务。actor 与其它界面操作一致记为 user，reason 写入审计。
      case IPC_CHANNELS.TASKS_RECONCILE_STOP: {
        const rec = asRecord(params)
        return reconcileStopBlockedTask(store, {
          taskId: String(rec.taskId ?? '').trim(),
          actor: 'user',
          reason: String(rec.reason ?? '').trim()
        })
      }

      case IPC_CHANNELS.TASKS_GET_RUN_LOG: {
        const runId = resolveRunIdParam(params)
        const run = store.getAgentRun(runId)
        const logPath = run?.logPath ?? null
        return {
          runId,
          log: readRunLogTail(logPath),
          logPath
        }
      }

      case IPC_CHANNELS.TASKS_LIST_RUNS:
        return store.listAgentRuns(resolveTaskIdParam(params))

      // V1.5-02：任务协作只读摘要（AT44）。宿主组装并过滤授权，渲染层不拉取原始日志。
      case IPC_CHANNELS.TASKS_COLLABORATION_SUMMARY:
        return getTaskCollaborationSummary(store, resolveTaskIdParam(params))

      // 审查 FIX-05：批量未解决停止风险摘要（只读；一次 SQL 组内分片，不按卡片逐个查询）
      case IPC_CHANNELS.TASKS_STOP_SUMMARIES: {
        const rec = asRecord(params)
        const rawIds = Array.isArray(rec.taskIds) ? rec.taskIds : Array.isArray(params) ? params : []
        const ids = rawIds.filter((id): id is string => typeof id === 'string').slice(0, 5000)
        return getTasksStopSummary(store, ids)
      }

      case IPC_CHANNELS.TASKS_CANDIDATE_CHECK_SUMMARIES: {
        const rec = asRecord(params)
        const rawIds = Array.isArray(rec.taskIds) ? rec.taskIds : Array.isArray(params) ? params : []
        const ids = rawIds.filter((id): id is string => typeof id === 'string').slice(0, 5000)
        return getTasksCandidateCheckSummary(store, ids)
      }

      // D5-D：看板只读投影、工作上下文与计划变更历史（查询只读，不创建质检实例、不写审计）
      case IPC_CHANNELS.TASKS_BOARD_SUMMARIES: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        const rawIds = Array.isArray(rec.taskIds) ? rec.taskIds : []
        const ids = rawIds.filter((id): id is string => typeof id === 'string').slice(0, 500)
        return getTasksBoardSummaries(store, projectId, ids)
      }

      case IPC_CHANNELS.TASKS_WORK_CONTEXT: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        const taskId = String(rec.taskId ?? '').trim()
        const runId = typeof rec.runId === 'string' && rec.runId.trim() ? rec.runId.trim() : null
        return getTaskWorkContext(store, projectId, taskId, runId)
      }

      case IPC_CHANNELS.TASKS_PLAN_CHANGE_HISTORY: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        return getPlanPatchHistory(store, projectId, {
          taskId: typeof rec.taskId === 'string' ? rec.taskId : null,
          planId: typeof rec.planId === 'string' ? rec.planId : null
        })
      }

      case IPC_CHANNELS.TASKS_TIMELINE: {
        const rec = asRecord(params)
        return getTaskTimeline(
          store,
          String(rec.projectId ?? '').trim(),
          String(rec.taskId ?? '').trim(),
          {
            filter: typeof rec.filter === 'string' ? rec.filter as never : 'all',
            cursor: typeof rec.cursor === 'string' ? rec.cursor : null,
            limit: typeof rec.limit === 'number' ? rec.limit : undefined
          }
        )
      }

      case IPC_CHANNELS.TASKS_HANDOFF: {
        const rec = asRecord(params)
        return getTaskHandoff(store, String(rec.projectId ?? '').trim(), String(rec.taskId ?? '').trim())
      }

      case IPC_CHANNELS.TEAM_MEMBERS: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        return listTeamMembers(store, projectId).map(m => ({ ...m, shortId: shortIdOf(store, projectId, m) }))
      }

      case IPC_CHANNELS.TEAM_LIST: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        const taskId = typeof rec.taskId === 'string' && rec.taskId.trim() ? rec.taskId.trim() : null
        const cursor = typeof rec.cursor === 'string' ? rec.cursor : null
        const beforeSeq = typeof rec.beforeSeq === 'number' ? rec.beforeSeq : null
        const latest = rec.latest === true
        const limit = typeof rec.limit === 'number' ? rec.limit : undefined
        if (taskId) return listTaskMessages(store, projectId, taskId, { cursor, limit })
        const page = listProjectMessages(store, projectId, { cursor, beforeSeq, latest, limit })
        const welcome = getTeamWelcome(store, projectId)
        const isBackward = latest || beforeSeq !== null || (cursor !== null && cursor.startsWith('before:'))
        const includeWelcome = isBackward
          ? !page.hasMore
          : !cursor || Number(cursor) <= 0
        return {
          ...page,
          ...(includeWelcome ? { items: [welcome, ...page.items] } : {}),
          welcome
        }
      }

      case IPC_CHANNELS.TEAM_DELEGATION_OVERVIEW: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        const includeClosed = rec.includeClosed === true
        const limit = typeof rec.limit === 'number' ? rec.limit : undefined
        const maxAudience = isMessageAudience(rec.maxAudience) ? rec.maxAudience : undefined
        return listBoardDelegationOverview(store, {
          projectId,
          includeClosed,
          limit,
          maxAudience
        })
      }

      case IPC_CHANNELS.TEAM_PROMOTE_DELEGATION_TO_TASK: {
        const input = unwrapSingle<import('../shared/contracts').PromoteDelegationToTaskInput>(params)
        return promoteDelegationToTask(store, dataDir, input)
      }

      case IPC_CHANNELS.TEAM_SEND:
        return sendTeamInput(params)

      case IPC_CHANNELS.TEAM_CHANGES: {
        const rec = asRecord(params)
        return listTeamChanges(
          store,
          String(rec.projectId ?? '').trim(),
          typeof rec.afterChangeSeq === 'number' ? rec.afterChangeSeq : 0,
          typeof rec.limit === 'number' ? rec.limit : 100
        )
      }

      case IPC_CHANNELS.TEAM_INCREMENTAL: {
        const rec = asRecord(params)
        return listTeamIncrementalMessages(store, {
          projectId: String(rec.projectId ?? '').trim(),
          afterChangeSeq: typeof rec.afterChangeSeq === 'number' ? rec.afterChangeSeq : 0,
          limit: typeof rec.limit === 'number' ? rec.limit : 100
        })
      }

      case IPC_CHANNELS.TEAM_PUBLISH_REFERENCE: {
        const rec = asRecord(params)
        return publishTeamMessageReference(store, {
          projectId: String(rec.projectId ?? '').trim(),
          taskId: String(rec.taskId ?? '').trim(),
          messageId: String(rec.messageId ?? '').trim(),
          clientRequestId: String(rec.clientRequestId ?? '').trim(),
          operationKind: 'publish'
        })
      }

      case IPC_CHANNELS.TEAM_DELIVERIES: {
        const rec = asRecord(params)
        const states = Array.isArray(rec.states)
          ? (rec.states.filter((s): s is import('../shared/team-contracts').TeamDeliveryState => typeof s === 'string') as import('../shared/team-contracts').TeamDeliveryState[])
          : undefined
        return listTeamDeliveries(store, {
          projectId: String(rec.projectId ?? '').trim(),
          ...(typeof rec.memberId === 'string' && rec.memberId ? { recipientMemberId: rec.memberId } : {}),
          ...(typeof rec.messageId === 'string' && rec.messageId ? { messageId: rec.messageId } : {}),
          ...(typeof rec.contextKey === 'string' && rec.contextKey ? { contextKey: rec.contextKey } : {}),
          ...(states ? { states } : {})
        })
      }

      case IPC_CHANNELS.TEAM_DELIVERIES_PUMP: {
        const rec = asRecord(params)
        const pid = typeof rec.projectId === 'string' && rec.projectId.trim() ? rec.projectId.trim() : undefined
        return await teamDeliveryEngine.pump(pid)
      }

      case IPC_CHANNELS.TEAM_DELIVERIES_RECOVER: {
        const rec = asRecord(params)
        const pid = typeof rec.projectId === 'string' && rec.projectId.trim() ? rec.projectId.trim() : undefined
        return await teamDeliveryEngine.recover(pid)
      }

      case IPC_CHANNELS.TEAM_DELIVERY_RECONCILE: {
        const rec = asRecord(params)
        const deliveryId = String(rec.deliveryId ?? '').trim()
        const outcome = String(rec.outcome ?? '') as TeamDeliveryReconcileInput['outcome']
        if (!deliveryId || !['processed', 'retry', 'failed', 'cancelled'].includes(outcome)) {
          throw new Error('reconcileDelivery 需要合法 deliveryId 与 outcome（processed/retry/failed/cancelled）')
        }
        return await teamDeliveryEngine.reconcile(deliveryId, {
          outcome,
          ...(typeof rec.turnRef === 'string' ? { turnRef: rec.turnRef } : {}),
          ...(typeof rec.replyText === 'string' ? { replyText: rec.replyText } : {}),
          ...(typeof rec.reasonCode === 'string' ? { reasonCode: rec.reasonCode } : {}),
          ...(typeof rec.lastError === 'string' ? { lastError: rec.lastError } : {}),
          actor: 'user'
        })
      }

      case IPC_CHANNELS.TEAM_MEMBER_PENDING: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        const rows = store.db.prepare(`
          SELECT id FROM team_messages
           WHERE project_id = ? AND manager_pending_reason IS NOT NULL
           ORDER BY seq ASC
        `).all(projectId) as Array<{ id: string }>
        return rows
          .map((r) => getTeamMessageById(store, projectId, r.id))
          .filter((m): m is NonNullable<typeof m> => m !== null)
      }

      case IPC_CHANNELS.TEAM_MEMORY_SETTINGS_GET: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        return {
          projectId,
          workMemoryEnabled: isTeamWorkMemoryEnabled(store, projectId),
          settings: getTeamMemorySettings(store, projectId)
        }
      }

      case IPC_CHANNELS.TEAM_MEMORY_SETTINGS_UPDATE: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '').trim()
        if (typeof rec.workMemoryEnabled === 'boolean') {
          setTeamWorkMemoryEnabled(store, projectId, rec.workMemoryEnabled)
        }
        const patch = rec.settings && typeof rec.settings === 'object' && !Array.isArray(rec.settings)
          ? (rec.settings as Partial<import('../shared/team-memory-contracts').TeamMemorySettings>)
          : null
        const settings = patch
          ? setTeamMemorySettings(store, projectId, patch)
          : getTeamMemorySettings(store, projectId)
        return {
          projectId,
          workMemoryEnabled: isTeamWorkMemoryEnabled(store, projectId),
          settings
        }
      }

      // 05D D4：工作流任务详情的只读状态视图。数据全部由宿主从运行行、条目投影与运行
      // 交付表组装；本进程在推进时附带协调器实时细节。不是工作流任务 / 没有运行返回 null。
      case IPC_CHANNELS.MEMBER_PROFILE_LIST:
        return memberProfileRepository.listSummaries(String(asRecord(params).projectId ?? '').trim())

      case IPC_CHANNELS.MEMBER_PROFILE_GET: {
        const rec = asRecord(params)
        return memberProfileRepository.getDetail(
          String(rec.projectId ?? '').trim(),
          String(rec.memberId ?? '').trim()
        )
      }

      case IPC_CHANNELS.MEMBER_PROFILE_SAVE:
        return memberProfileRepository.saveProfile(unwrapSingle<SaveMemberProfileInput>(params))

      case IPC_CHANNELS.MEMBER_RUNTIME_SAVE:
        return memberProfileRepository.saveRuntimePreference(unwrapSingle<SaveMemberRuntimePreferenceInput>(params))

      case IPC_CHANNELS.TEAM_MESSAGE_MEMBER_RECEIPTS: {
        const rec = asRecord(params)
        return listMemberRouteReceipts(
          store,
          String(rec.projectId ?? '').trim(),
          String(rec.messageId ?? '').trim()
        )
      }

      case IPC_CHANNELS.GROUP_READ:
        return readProjectGroup(store, String(asRecord(params).projectId ?? ''), id => agentSessions.sessionPresence(id))
      case IPC_CHANNELS.GROUP_EDIT:
        return editProjectGroup(store, unwrapSingle<import('../shared/team-contracts').GroupEdit>(params), id => agentSessions.sessionPresence(id))

      case IPC_CHANNELS.TEAM_MEMBER_INVITE: {
        const rec = asRecord(params)
        return inviteTeamMember(store, {
          projectId: String(rec.projectId ?? '').trim(),
          displayName: String(rec.displayName ?? '').trim(),
          ...(typeof rec.role === 'string' ? { role: rec.role } : {}),
          ...(typeof rec.systemPrompt === 'string' ? { systemPrompt: rec.systemPrompt } : {}),
          ...(typeof rec.responsibility === 'string' ? { responsibility: rec.responsibility } : {}),
          ...(typeof rec.runtimeId === 'string' ? { runtimeId: rec.runtimeId } : {}),
          ...(typeof rec.scope === 'string' ? { scope: rec.scope } : {}),
          ...(typeof rec.reason === 'string' ? { reason: rec.reason } : {}),
          ...(typeof rec.mode === 'string' ? { mode: rec.mode as never } : {}),
          ...(rec.discussOnly === true ? { discussOnly: true } : {}),
          ...(rec.reuseExisting === false ? { reuseExisting: false } : {}),
          ...(rec.separateIdentity === true ? { separateIdentity: true } : {}),
          ...(typeof rec.parallelReason === 'string' ? { parallelReason: rec.parallelReason } : {}),
          ...(typeof rec.requestId === 'string' ? { requestId: rec.requestId } : {}),
          ...(Array.isArray(rec.tools) ? { tools: rec.tools.filter((t): t is string => typeof t === 'string') } : {}),
          ...(typeof rec.estimatedCostUsd === 'number' ? { estimatedCostUsd: rec.estimatedCostUsd } : {})
        }, { actor: 'user', origin: 'manual' })
      }

      case IPC_CHANNELS.TEAM_MEMBER_DEACTIVATE: {
        const rec = asRecord(params)
        return deactivateTeamMember(store, {
          projectId: String(rec.projectId ?? '').trim(),
          memberId: String(rec.memberId ?? '').trim(),
          strategy: String(rec.strategy ?? 'wait') as never,
          ...(typeof rec.handoffToMemberId === 'string' ? { handoffToMemberId: rec.handoffToMemberId } : {}),
          ...(typeof rec.reason === 'string' ? { reason: rec.reason } : {}),
          ...(typeof rec.requestId === 'string' ? { requestId: rec.requestId } : {})
        }, { actor: 'user' })
      }

      case IPC_CHANNELS.TASKS_WORKFLOW_STATUS:
        return buildWorkflowTaskStatusView(store, resolveTaskIdParam(params), workflowHostDeps)

      // 05D D4：任务详情上的受控动作（取消 / 决定 / 重试）。项目身份从任务行取——
      // 界面传来的字段不是项目身份；校验、审计与幂等语义全部复用管家工具的宿主执行器，
      // 界面上能点出来的动作宿主还会再核对一遍（归属、候选摘要、取消与对账规则不变）。
      // 05D D4 复审修正 D4-02：入口先核对运行登记在这个任务名下、修订一致、条目在清单里——
      // 同项目里别的任务的运行不算；拒绝不碰目标运行，留审计。决定只转达确认卡上人的决定
      // （复审修正 D4-01）：界面给的是 approvalId，不是动作与候选摘要。
      case IPC_CHANNELS.TASKS_WORKFLOW_ACTION: {
        const rec = asRecord(params)
        const actionTaskId = String(rec.taskId ?? '').trim()
        const actionTask = actionTaskId ? store.getTask(actionTaskId) : null
        if (!actionTask) throw new Error(`任务不存在：${actionTaskId}`)
        const actionProjectId = actionTask.projectId
        const kind = String(rec.kind ?? '')
        if (kind !== 'cancel' && kind !== 'retry' && kind !== 'decision') {
          throw new Error(`未知的工作流动作：${kind}`)
        }
        const actionTarget = {
          kind,
          runId: String(rec.runId ?? '').trim(),
          itemId: kind === 'retry' || kind === 'decision' ? String(rec.itemId ?? '').trim() : null,
          revision: rec.revision
        }
        const refusal = workflowActionTargetRefusal(store, actionTask, actionTarget)
        if (refusal) {
          auditWorkflowActionRefusal(store, actionTask, actionTarget, refusal)
          throw new Error(refusal)
        }
        if (kind === 'cancel') {
          return await bot.toolHandlers.workflowCancel(actionProjectId, { runId: actionTarget.runId })
        }
        if (kind === 'retry') {
          return await bot.toolHandlers.workflowRetry(actionProjectId, {
            runId: actionTarget.runId,
            itemId: actionTarget.itemId!
          })
        }
        if (kind === 'decision') {
          return await bot.toolHandlers.workflowDecision(actionProjectId, {
            runId: actionTarget.runId,
            itemId: actionTarget.itemId!,
            approvalId: String(rec.approvalId ?? '').trim()
          })
        }
        throw new Error(`未知的工作流动作：${kind}`)
      }

      case IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM: {
        const rec = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
        return claimBrowserPageResourceLease(store, {
          scopeId: String(rec.scopeId ?? '').trim(),
          workerId: String(rec.workerId ?? '').trim(),
          contextScopeId: String(rec.contextScopeId ?? '').trim(),
          tabId: String(rec.tabId ?? '').trim()
        })
      }

      case IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT: {
        const rec = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
        return assertBrowserPageResourceLease(store, {
          resourceLeaseId: String(rec.resourceLeaseId ?? '').trim(),
          leaseToken: String(rec.leaseToken ?? '').trim()
        })
      }

      case IPC_CHANNELS.BROWSER_PAGE_LEASE_RELEASE: {
        const rec = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
        return releaseBrowserPageResourceLease(store, {
          resourceLeaseId: String(rec.resourceLeaseId ?? '').trim(),
          leaseToken: String(rec.leaseToken ?? '').trim()
        })
      }

      case IPC_CHANNELS.BROWSER_WORKER_SCOPE_VERIFY: {
        const rec = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
        return verifyBrowserWorkerScopePolicy(store, {
          scopeId: String(rec.scopeId ?? '').trim(),
          workerId: String(rec.workerId ?? '').trim(),
          contextScopeId: String(rec.contextScopeId ?? '').trim(),
          taskId: String(rec.taskId ?? '').trim(),
          runId: String(rec.runId ?? '').trim(),
          projectId: String(rec.projectId ?? '').trim(),
          allowPrivateOrigins: rec.allowPrivateOrigins === true
        })
      }

      case IPC_CHANNELS.EXECUTOR_CAPABILITIES:
        return getExecutorCapabilities()

      case IPC_CHANNELS.RUNTIMES_DETECT: {
        // 不带参数时 params 是 undefined：可以用缓存；手动「重新探测」带 { force: true }
        const force = params != null && asRecord(params).force === true
        // 管家回合模式是宿主给出的事实（spec 6.5）：探测只管「装没装」，
        // 模式按会话服务对宿主工具通道的支持在这里预测，界面只显示、不推断
        const runtimes = await detectInstalledRuntimes({ force })
        return runtimes.map((info) => ({
          ...info,
          botTurnMode: predictBotTurnMode(info.id, agentSessions.hostToolsSupported(info.id))
        }))
      }

      case IPC_CHANNELS.RUNTIMES_GET_BINDINGS: {
        // preload 无项目时传 undefined（取全局默认），有项目时传 { projectId }（取实际生效）
        if (params == null) {
          return store.listRuntimeBindings()
        }
        const rec = asRecord(params)
        const projectId = rec.projectId != null && String(rec.projectId) ? String(rec.projectId) : undefined
        return store.listRuntimeBindings(projectId)
      }

      case IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_GET: {
        const rec = asRecord(params)
        return getOrchestratorConfig(store, String(rec.projectId ?? '').trim())
      }
      case IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_UPDATE: {
        const rec = asRecord(unwrapSingle(params) ?? params)
        return updateOrchestratorConfig(store, {
          projectId: String(rec.projectId ?? '').trim(),
          expectedConfigVersion: Number(rec.expectedConfigVersion),
          ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
          ...(typeof rec.tagline === 'string' ? { tagline: rec.tagline } : {}),
          ...(typeof rec.instructions === 'string' ? { instructions: rec.instructions } : {}),
          ...(rec.runtimeId !== undefined ? { runtimeId: rec.runtimeId as never } : {}),
          ...(rec.modelOverride !== undefined ? { modelOverride: rec.modelOverride as string | null } : {}),
          ...(rec.effort !== undefined ? { effort: rec.effort as string | null } : {}),
          ...(rec.endpointId !== undefined ? { endpointId: rec.endpointId as string | null } : {}),
          ...(rec.clearProjectRuntime === true ? { clearProjectRuntime: true } : {})
        })
      }
      case IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_RESET: {
        const rec = asRecord(unwrapSingle(params) ?? params)
        return resetOrchestratorConfig(
          store,
          String(rec.projectId ?? '').trim(),
          Number(rec.expectedConfigVersion)
        )
      }

      case IPC_CHANNELS.RUNTIMES_SET_BINDING:
        return store.setRuntimeBinding(unwrapSingle<SetRuntimeBindingInput>(params))

      case IPC_CHANNELS.RUNTIMES_CLEAR_PROJECT_BINDING: {
        const rec = asRecord(params)
        return store.clearProjectRuntimeBinding(
          String(rec.projectId ?? ''),
          String(rec.agentRole ?? '') as AgentRole
        )
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_LIST: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return await runtimeSetup.listStates({ refresh: input.refresh !== false })
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_GET: {
        const runtimeId = resolveRuntimeIdParam(params)
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        const view = await runtimeSetup.getState(runtimeId)
        if (typeof input.modelOverride !== 'string' || !input.modelOverride.trim()) return view
        return { ...view, modelReadiness: modelReadiness(store, { runtimeId, modelOverride: input.modelOverride }) }
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_REFRESH: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        const runtimeId = input.runtimeId != null ? resolveRuntimeIdParam(input) : undefined
        return await runtimeSetup.refresh({
          ...(runtimeId ? { runtimeId } : {}),
          forceShell: input.forceShell === true
        })
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_SET_BINARY_PATH: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return await runtimeSetup.setBinaryPath({
          runtimeId: resolveRuntimeIdParam(input),
          binaryPath: typeof input.binaryPath === 'string' ? input.binaryPath : null
        })
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_PREPARE_INSTALL:
        return runtimeSetup.prepareInstall(resolveRuntimeIdParam(params))

      case IPC_CHANNELS.RUNTIMES_SETUP_START_INSTALL: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return await runtimeSetup.startInstall({
          planId: String(input.planId ?? ''),
          planHash: String(input.planHash ?? '')
        })
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_CANCEL_INSTALL: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.cancelInstall(String(input.operationId ?? ''))
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_STATE: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.getInstallState(String(input.operationId ?? ''))
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_LOGS: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.getInstallLogs(String(input.operationId ?? ''))
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_VERIFY: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        const level = String(input.level ?? '')
        if (level !== 'binary' && level !== 'auth' && level !== 'protocol') {
          throw new Error('验证级别无效。')
        }
        return await runtimeSetup.verify(resolveRuntimeIdParam(input), level)
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_REAL_PROBE: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        if (input.approved !== true) throw new Error('真实调用需要用户明确确认。')
        if (input.modelOverride !== undefined && typeof input.modelOverride !== 'string') throw new Error('模型 ID 无效')
        return await runtimeSetup.runRealProbe(resolveRuntimeIdParam(input), true, input.modelOverride)
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_AUTH_PREPARE:
        return runtimeSetup.prepareAuth(resolveRuntimeIdParam(params))

      case IPC_CHANNELS.RUNTIMES_SETUP_AUTH_RESPOND: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.respondAuth({
          operationId: String(input.operationId ?? ''),
          response: String(input.response ?? '')
        })
      }

      case IPC_CHANNELS.RUNTIMES_SETUP_AUTH_VERIFY:
        return await runtimeSetup.verifyAuthResult(resolveRuntimeIdParam(params))

      case IPC_CHANNELS.RUNTIMES_SETUP_AUTH_CANCEL: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.cancelAuth(String(input.operationId ?? ''))
      }

      case IPC_CHANNELS.RUNTIMES_ONBOARDING_GET:
        return runtimeSetup.getOnboarding()

      case IPC_CHANNELS.RUNTIMES_ONBOARDING_START: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return runtimeSetup.startOnboarding(
          String(input.projectId ?? ''),
          input.origin as import('../shared/runtime-setup-contracts').RuntimeOnboardingOrigin
        )
      }

      case IPC_CHANNELS.RUNTIMES_ONBOARDING_SKIP:
        return runtimeSetup.skipOnboarding(resolveProjectIdParam(params))

      case IPC_CHANNELS.RUNTIMES_ONBOARDING_RESUME:
        return runtimeSetup.resumeOnboarding(resolveProjectIdParam(params))

      case IPC_CHANNELS.RUNTIMES_ONBOARDING_COMPLETE: {
        const input = asRecord(Array.isArray(params) ? params[0] : params)
        return await runtimeSetup.completeOnboarding(
          String(input.projectId ?? ''),
          resolveRuntimeIdParam(input)
        )
      }

      case IPC_CHANNELS.CONVERSATION_READ: {
        const { conversation, options } = parseConversationReadIpcInput(
          Array.isArray(params) ? params[0] : params
        )
        return conversationReader.read(conversation, options)
      }

      case IPC_CHANNELS.AGENT_SESSION_OPEN:
        return await agentSessions.open(unwrapSingle<OpenAgentSessionInput>(params))

      case IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT: {
        const input = unwrapSingle<OpenMemberContextSessionInput>(params)
        return await agentSessions.openMemberContext({
          ...input,
          projectId: String(input?.projectId ?? ''),
          memberId: String(input?.memberId ?? '')
        })
      }

      case IPC_CHANNELS.AGENT_SESSION_SEND: {
        const rec = asRecord(params)
        const clientRequestId = String(rec.clientRequestId ?? '').trim()
        if (!clientRequestId) throw new Error('CHAT_SEND_REQUEST_ID_REQUIRED: clientRequestId 不能为空')
        if (rec.quotedMessageRef != null && !parseQuotedMessageRef(rec.quotedMessageRef)) {
          throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效')
        }
        return await agentSessions.send(String(rec.sessionId ?? ''), String(rec.text ?? ''), {
          clientRequestId,
          ...(rec.quotedMessageRef != null ? { quotedMessageRef: parseQuotedMessageRef(rec.quotedMessageRef) } : {}),
          ...(typeof rec.replyToId === 'string' && rec.replyToId.trim() ? { replyToId: rec.replyToId.trim() } : {}),
          ...(rec.expectedProjectId != null ? { expectedProjectId: String(rec.expectedProjectId) } : {}),
          ...(rec.expectedMemberId !== undefined
            ? { expectedMemberId: rec.expectedMemberId == null ? null : String(rec.expectedMemberId) }
            : {}),
          ...(typeof rec.direct === 'boolean' ? { direct: rec.direct } : {}),
          ...(typeof rec.timeoutMs === 'number' ? { timeoutMs: rec.timeoutMs } : {}),
          // 结构化输出约定（JSON Schema 对象）；只有支持它的驱动会真正下发
          ...(isPlainObject(rec.outputSchema) ? { outputSchema: rec.outputSchema } : {}),
          ...(rec.phase === 'interpret' || rec.phase === 'plan' || rec.phase === 'summarize'
            ? { phase: rec.phase }
            : {})
        })
      }

      case IPC_CHANNELS.AGENT_SESSION_CANCEL_TURN: {
        const rec = asRecord(params)
        return agentSessions.cancelTurn(String(rec.sessionId ?? ''))
      }

      case IPC_CHANNELS.AGENT_SESSION_ANSWER_PERMISSION: {
        const rec = asRecord(params)
        return {
          answered: agentSessions.answerPermission(
            String(rec.sessionId ?? ''),
            rec.requestId as number | string,
            rec.optionId == null ? null : String(rec.optionId)
          )
        }
      }

      case IPC_CHANNELS.AGENT_SESSION_CLOSE: {
        const stop = await agentSessions.closeSession(String(asRecord(params).sessionId ?? ''))
        return { closed: stop.outcome === 'stopped', stop }
      }

      case IPC_CHANNELS.AGENT_SESSION_LIST:
        return agentSessions.listSessions(resolveProjectIdParam(params))

      case IPC_CHANNELS.AGENT_SESSION_EVENTS: {
        const rec = asRecord(params)
        return agentSessions.listEvents(
          String(rec.sessionId ?? ''),
          typeof rec.afterSeq === 'number' ? rec.afterSeq : 0
        )
      }

      case IPC_CHANNELS.AGENT_SESSION_SUMMARIES:
        return agentSessions.listSessionSummaries(
          resolveProjectIdParam(params),
          asRecord(params).surface === 'bot' ? 'bot' : 'panel'
        )

      case IPC_CHANNELS.AGENT_SESSION_RESUME:
        return agentSessions.resume(String(asRecord(params).sessionId ?? ''))

      case IPC_CHANNELS.AGENT_SESSION_REMOVE:
        return agentSessions.remove(String(asRecord(params).sessionId ?? '')).then(() => ({ ok: true }))

      case IPC_CHANNELS.AGENT_SESSION_RENAME: {
        if (Array.isArray(params)) {
          return await agentSessions.rename(String(params[0] ?? ''), String(params[1] ?? ''))
        }
        const rec = asRecord(params)
        return await agentSessions.rename(String(rec.sessionId ?? ''), String(rec.title ?? ''))
      }

      case IPC_CHANNELS.SESSION_ASSOCIATION_LIST:
        return listSessionAssociations(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.SESSION_ASSOCIATION_CREATE: {
        const input = unwrapSingle<Record<string, unknown>>(params)
        return createSessionAssociation(store, {
          projectId: String(input?.projectId ?? '').trim(),
          sessionId: String(input?.sessionId ?? '').trim(),
          mode: String(input?.mode ?? '').trim()
        })
      }

      case IPC_CHANNELS.SESSION_ASSOCIATION_REVOKE: {
        const rec = asRecord(params)
        return revokeSessionAssociation(
          store,
          String(rec.projectId ?? '').trim(),
          String(rec.associationId ?? '').trim()
        )
      }

      case IPC_CHANNELS.SESSION_ASSOCIATION_READ: {
        const rec = asRecord(params)
        return readSessionAssociation(
          store,
          String(rec.projectId ?? '').trim(),
          String(rec.associationId ?? '').trim()
        )
      }

      case IPC_CHANNELS.SESSION_ASSOCIATION_EXPORT:
        return exportActiveSessionAssociations(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.MEMORY_LIST:
        return memoryOverview(store, resolveProjectIdParam(params))

      case IPC_CHANNELS.MEMORY_ADD: {
        const input = unwrapSingle<ProjectMemoryAddInput>(params)
        const projectId = String(input?.projectId ?? '')
        const content = String(input?.content ?? '')
        store.createProjectMemory({
          projectId,
          content,
          source: 'ceo'
        })
        await writeMemoryFile(store, projectId)
        return memoryOverview(store, projectId)
      }

      case IPC_CHANNELS.MEMORY_UPDATE: {
        const input = unwrapSingle<ProjectMemoryUpdateInput>(params)
        const id = String(input?.id ?? '')
        const content = String(input?.content ?? '')
        const updated = store.updateProjectMemoryContent(id, content)
        await writeMemoryFile(store, updated.projectId)
        return memoryOverview(store, updated.projectId)
      }

      case IPC_CHANNELS.MEMORY_REMOVE: {
        const id =
          typeof params === 'string'
            ? params
            : Array.isArray(params)
              ? String(params[0] ?? '')
              : String(asRecord(params).id ?? '')
        const removed = store.deleteProjectMemory(id)
        if (!removed) {
          throw new Error(`项目记忆不存在: ${id}`)
        }
        await writeMemoryFile(store, removed.projectId)
        return memoryOverview(store, removed.projectId)
      }

      case IPC_CHANNELS.MEMORY_RECONFIRM: {
        const input = unwrapSingle<ProjectMemoryReconfirmInput>(params)
        const id = String(input?.id ?? '')
        const note = String(input?.note ?? '')
        const updated = store.reconfirmProjectMemoryContent(id, { note, actor: 'user' })
        return memoryOverview(store, updated.projectId)
      }

      case IPC_CHANNELS.MEMORY_LEARNING_LIST: {
        const input = learningListIpcSchema.parse(unwrapSingle<unknown>(params))
        if (!store.getProject(input.projectId)) {
          throw new OrganizationLearningError('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)
        }
        const policyVersion = getProjectLearningPolicyVersion(store, input.projectId)
        const principalId = resolveProjectHumanMemberId(store, input.projectId)
        if (!principalId) {
          return {
            projectId: input.projectId,
            policyVersion,
            asOf: new Date().toISOString(),
            items: [],
            deniedReason: 'principal_not_active',
            withheldCount: 0,
            counts: { proposed: 0, approved: 0, stale: 0, rejected: 0, revoked: 0 },
            approvedKnowledgeCount: 0,
            governanceTaskCount: 0
          }
        }
        return listLearningCandidates(store, {
          projectId: input.projectId,
          viewer: {
            principalId,
            authorizationVersion: desktopLearningAuthorizationVersion(principalId, policyVersion)
          },
          includeDecided: input.includeDecided === true
        })
      }

      case IPC_CHANNELS.MEMORY_LEARNING_COLLECT: {
        const input = learningCollectIpcSchema.parse(unwrapSingle<unknown>(params))
        const hostAction = authorizeHostHumanLearningAction(store, {
          projectId: input.projectId,
          trustSource: 'trusted_desktop_ipc',
          action: 'collect_learning_candidates'
        })
        return collectLearningCandidates(
          store,
          {
            projectId: input.projectId,
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            ...(input.reviewInstanceId !== undefined ? { reviewInstanceId: input.reviewInstanceId } : {}),
            ...(input.turnId !== undefined ? { turnId: input.turnId } : {})
          },
          {
            triggerSource: 'manual',
            authorizationVersion: hostAction.authorizationVersion,
            now: hostAction.issuedAt
          }
        )
      }

      case IPC_CHANNELS.MEMORY_LEARNING_APPROVE: {
        const input = learningApproveIpcSchema.parse(unwrapSingle<unknown>(params))
        const hostAction = authorizeHostHumanLearningAction(store, {
          projectId: input.projectId,
          trustSource: 'trusted_desktop_ipc',
          action: 'approve_learning_candidate',
          candidateId: input.candidateId
        })
        return approveLearningCandidate(
          store,
          {
            projectId: input.projectId,
            candidateId: input.candidateId,
            expectedRevision: input.expectedRevision,
            expectedInputHash: input.expectedInputHash,
            note: input.note,
            ...(input.editedLesson !== undefined ? { editedLesson: input.editedLesson } : {})
          },
          { hostAction }
        )
      }

      case IPC_CHANNELS.MEMORY_LEARNING_REJECT: {
        const input = learningRejectIpcSchema.parse(unwrapSingle<unknown>(params))
        const hostAction = authorizeHostHumanLearningAction(store, {
          projectId: input.projectId,
          trustSource: 'trusted_desktop_ipc',
          action: 'reject_learning_candidate',
          candidateId: input.candidateId
        })
        return rejectLearningCandidate(
          store,
          {
            projectId: input.projectId,
            candidateId: input.candidateId,
            expectedRevision: input.expectedRevision,
            expectedInputHash: input.expectedInputHash,
            reason: input.reason
          },
          { hostAction }
        )
      }

      case IPC_CHANNELS.MEMORY_LEARNING_REVOKE: {
        const input = learningRevokeIpcSchema.parse(unwrapSingle<unknown>(params))
        const hostAction = authorizeHostHumanLearningAction(store, {
          projectId: input.projectId,
          trustSource: 'trusted_desktop_ipc',
          action: 'revoke_learning_candidate',
          candidateId: input.candidateId
        })
        return revokeLearningCandidate(
          store,
          {
            projectId: input.projectId,
            candidateId: input.candidateId,
            expectedRevision: input.expectedRevision,
            expectedInputHash: input.expectedInputHash,
            reason: input.reason
          },
          { hostAction }
        )
      }

      case IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET: {
        const input = learningPolicySetIpcSchema.parse(unwrapSingle<unknown>(params))
        const hostAction = authorizeHostHumanLearningAction(store, {
          projectId: input.projectId,
          trustSource: 'trusted_desktop_ipc',
          action: 'set_learning_policy_version'
        })
        return setProjectLearningPolicyVersion(
          store,
          {
            projectId: input.projectId,
            policyVersion: input.policyVersion,
            expectedPolicyVersion: input.expectedPolicyVersion,
            reason: input.reason
          },
          { hostAction }
        )
      }

      case IPC_CHANNELS.SETTINGS_GET:
        return store.getAppSettings()

      case IPC_CHANNELS.SETTINGS_UPDATE: {
        const rec = asRecord(params)
        const patch: Partial<AppSettings> = {}
        if (typeof rec.agentAutoName === 'boolean') {
          patch.agentAutoName = rec.agentAutoName
        }
        return store.updateAppSettings(patch)
      }

      case IPC_CHANNELS.SPRINTS_LIST:
        return store.listSprints(resolveProjectIdParam(params))

      case IPC_CHANNELS.SPRINTS_CREATE:
        return store.createSprint(unwrapSingle<CreateSprintInput>(params))

      case IPC_CHANNELS.SPRINTS_CLOSE:
        return store.closeSprint(unwrapSingle<CloseSprintInput>(params))

      case IPC_CHANNELS.SPRINTS_SNAPSHOTS:
        return store.listSprintSnapshots(resolveProjectIdParam(params))

      case IPC_CHANNELS.PUBLISH_LIST: {
        if (typeof params === 'string') return store.listPublishRecords(params)
        if (Array.isArray(params)) {
          return store.listPublishRecords(
            String(params[0] ?? ''),
            params[1] ? String(params[1]) : undefined
          )
        }
        const rec = asRecord(params)
        return store.listPublishRecords(
          String(rec.projectId ?? ''),
          rec.taskId ? String(rec.taskId) : undefined
        )
      }

      case IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL: {
        if (typeof params === 'string') return store.requestPublishApproval(params)
        if (Array.isArray(params)) {
          return store.requestPublishApproval(
            String(params[0] ?? ''),
            params[1] ? String(params[1]) : undefined
          )
        }
        const rec = asRecord(params)
        return store.requestPublishApproval(
          String(rec.taskId ?? ''),
          rec.actor ? String(rec.actor) : undefined
        )
      }

      case IPC_CHANNELS.PUBLISH_REGISTER: {
        const input = unwrapSingle<RegisterPublishInput>(params)
        const registered = store.registerPublish(input)
        scheduleAfterTaskCompletion(input.taskId)
        return registered
      }

      case IPC_CHANNELS.PUBLISH_CONFIGURE_TARGET:
        return configurePublishTarget(store, unwrapSingle(params))

      case IPC_CHANNELS.PUBLISH_SET_CREDENTIAL: {
        const rec = asRecord(params)
        const accountTrackId = String(rec.accountTrackId ?? '')
        const secret = String(rec.secret ?? '')
        if (!accountTrackId) throw new Error('缺少账号')
        setPublishCredential(dataDir, discourseCredentialRef(accountTrackId), secret)
        return { configured: true }
      }

      case IPC_CHANNELS.PUBLISH_HAS_CREDENTIAL: {
        const rec = asRecord(params)
        return hasPublishCredential(dataDir, discourseCredentialRef(String(rec.accountTrackId ?? '')))
      }

      case IPC_CHANNELS.PUBLISH_GET_TARGET: {
        const rec = asRecord(params)
        return getPublishTarget(store, String(rec.accountTrackId ?? ''))
      }

      case IPC_CHANNELS.PUBLISH_EXECUTE: {
        const incoming = unwrapSingle<ExecuteControlledPublishInput>(params)
        const result = await executeControlledPublish(store, { dataDir }, { ...incoming, actor: 'user' })
        if (result.record) scheduleAfterTaskCompletion(result.record.taskId)
        return result
      }

      case IPC_CHANNELS.PUBLISH_RECONCILE: {
        const incoming = unwrapSingle<ReconcilePublishOperationInput>(params)
        const result = await reconcilePublishOperation(store, { dataDir }, { ...incoming, actor: 'user' })
        if (result.record) scheduleAfterTaskCompletion(result.record.taskId)
        return result
      }

      case IPC_CHANNELS.PUBLISH_LIST_OPERATIONS: {
        const rec = asRecord(params)
        return listExternalEffectOperations(store, String(rec.taskId ?? ''))
      }

      case IPC_CHANNELS.WORKBENCH_SUMMARY:
        return store.getWorkbenchSummary(resolveProjectIdParam(params))

      case IPC_CHANNELS.WORK_ORDERS_LIST: {
        const rec = asRecord(params)
        return listWorkOrderOverviews(store, requireWorkOrderViewId(rec.projectId, 'projectId'))
      }

      case IPC_CHANNELS.WORK_ORDERS_DETAIL: {
        const rec = asRecord(params)
        return getWorkOrderDetailView(
          store,
          requireWorkOrderViewId(rec.projectId, 'projectId'),
          requireWorkOrderViewId(rec.orderId, 'orderId')
        )
      }

      case IPC_CHANNELS.WORK_ORDERS_ACCEPTANCE: {
        const rec = asRecord(params)
        return getWorkOrderAcceptanceView(
          store,
          requireWorkOrderViewId(rec.projectId, 'projectId'),
          requireWorkOrderViewId(rec.orderId, 'orderId')
        )
      }

      case IPC_CHANNELS.WORK_ORDERS_SUBMIT_EVIDENCE:
        return submitWorkOrderEvidenceAction(store, params)

      case IPC_CHANNELS.WORK_ORDERS_CONFIRM:
        return confirmWorkOrderAction(store, params)

      case IPC_CHANNELS.WORK_ORDERS_CLOSE:
        {
          const result = closeWorkOrderAction(store, params)
          closeBrowserContextForTerminalWorkOrder(result.order)
          return result
        }

      case IPC_CHANNELS.WORK_ORDERS_TRANSITION:
        {
          const result = transitionWorkOrderAction(store, params)
          closeBrowserContextForTerminalWorkOrder(result.order)
          return result
        }

      case IPC_CHANNELS.WORK_ORDERS_RESOLVE_BLOCKER:
        return resolveWorkOrderBlockerAction(store, params)

      case IPC_CHANNELS.WORK_ORDERS_LINK_TASK: {
        const result = linkWorkOrderTaskAction(store, params, { dataDir })
        bot.requestWorkflowScheduling(result.detail.summary.order.projectId)
        return result
      }

      case IPC_CHANNELS.WORK_ORDERS_INBOX: {
        const rec = asRecord(params)
        return getCeoInbox(store, requireWorkOrderViewId(rec.projectId, 'projectId'))
      }

      case IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ:
        return markCeoInboxRead(store, params)

      case IPC_CHANNELS.APPROVALS_LIST: {
        if (params == null) return store.listApprovals()
        if (typeof params === 'string') return store.listApprovals(params)
        if (Array.isArray(params)) {
          return store.listApprovals(params[0] ? String(params[0]) : undefined)
        }
        const rec = asRecord(params)
        return store.listApprovals(rec.projectId ? String(rec.projectId) : undefined)
      }

      case IPC_CHANNELS.APPROVALS_RESOLVE: {
        // Runtime-validate the decision value; a bare cast would let any
        // string (e.g. 'pending') corrupt the approval timeline.
        const resolveStatus = Array.isArray(params) ? params[1] : asRecord(params)?.status
        if (
          resolveStatus !== 'approved' &&
          resolveStatus !== 'rejected' &&
          resolveStatus !== 'invalidated' &&
          resolveStatus !== 'resolved'
        ) {
          throw new Error(
            `非法审批裁决: ${String(resolveStatus)}，仅允许 approved/rejected/invalidated/resolved`
          )
        }
        if (Array.isArray(params)) {
          const target = store.getApproval(String(params[0]))
          if (target?.kind === 'manager_decision') {
            throw new Error('管家决策必须指定选项（action），不能直接改审批状态')
          }
          if(target?.kind==='workflow_decision'){
            return await resolveApprovalRequest({store,workflowHandlers:workflowHostDeps?bot.toolHandlers:null},{
              approvalId:String(params[0]),status:resolveStatus,note:params[2] as string|undefined
            })
          }
          const resolved = store.resolveApproval(
            String(params[0]),
            resolveStatus,
            params[2] as string | undefined
          )
          if (resolved.kind === 'publish_confirm' && resolved.status === 'approved') wakeApprovedPublish(resolved.projectId)
          return resolved
        }
        const rec = asRecord(params)
        // 05D D4 复审修正 D4-01：工作流审批卡（kind = workflow_decision）裁决后立刻把人的决定应用到运行；
        // 管家决策卡（kind = manager_decision）按选项执行并投递 decision_resolved 事件；
        // 其它种类走原路径。动作与候选摘要由宿主从卡上取，界面只给 approvalId、裁决与可选的动作。
        const resolved = await resolveApprovalRequest(
          { store, workflowHandlers: workflowHostDeps ? bot.toolHandlers : null },
          {
            approvalId: String(rec.approvalId),
            status: resolveStatus,
            note: rec.note as string | undefined,
            ...(typeof rec.action === 'string' && rec.action.trim() ? { action: rec.action.trim() } : {})
          }
        )
        if (resolved.kind === 'publish_confirm' && resolved.status === 'approved') wakeApprovedPublish(resolved.projectId)
        if (resolved.kind === 'manager_decision') {
          try {
            const parsed = JSON.parse(resolved.payloadJson) as { response?: { effect?: { kind?: string } } }
            if (parsed?.response?.effect?.kind === 'confirm_lightweight_task') {
              bot.requestWorkflowScheduling(resolved.projectId)
            }
          } catch {
            // ignore malformed payload
          }
          void bot.processManagerEvents(resolved.projectId, { force: true }).catch((err: unknown) => {
            console.error('[manager] 决策裁决后的唤醒失败', err)
          })
        }
        return resolved
      }

      case IPC_CHANNELS.GUARDRAILS_CHECK:
        return guardrails.check(unwrapSingle<GuardrailCheckInput>(params))

      case IPC_CHANNELS.AUDIT_LIST: {
        if (params == null) return store.listAuditLogs()
        if (typeof params === 'string') return store.listAuditLogs(params)
        if (Array.isArray(params)) {
          return store.listAuditLogs(
            params[0] ? String(params[0]) : undefined,
            params[1] != null ? Number(params[1]) : undefined,
            params[2] ? String(params[2]) : undefined
          )
        }
        const rec = asRecord(params)
        return store.listAuditLogs(
          rec.projectId ? String(rec.projectId) : undefined,
          rec.limit != null ? Number(rec.limit) : undefined,
          rec.taskId ? String(rec.taskId) : undefined
        )
      }

      case IPC_CHANNELS.SKILLS_LIST: {
        skills = safeLoadSkills(skillsDir)
        return skills
      }

      case IPC_CHANNELS.TOOLS_LIST:
        return listBuiltinTools()

      case IPC_CHANNELS.COORDINATOR_PLAN: {
        skills = safeLoadSkills(skillsDir)
        if (Array.isArray(params)) {
          return planTasksFromPrompt(store, skills, String(params[0]), String(params[1]))
        }
        const rec = asRecord(params)
        return planTasksFromPrompt(store, skills, String(rec.projectId), String(rec.prompt))
      }

      case IPC_CHANNELS.COORDINATOR_PREVIEW: {
        skills = safeLoadSkills(skillsDir)
        // 旧的计划预览接口（界面已不调用）：主 Agent 没绑外部 CLI 时仍用规则计划器。
        // 项目 Bot 不走这里：它没有可用的 Agent 时不会出计划。
        const previewForIpc = (projectId: string, prompt: string, scope?: PlanScope) => {
          const binding = store.getRuntimeBinding('coordinator', projectId)
          return isBrainCliRuntime(binding.runtimeId)
            ? previewPlanWithRuntime(
                store,
                skills,
                projectId,
                prompt,
                scope,
                dataDir,
                undefined,
                agentSessions
              )
            : previewPlan(store, skills, projectId, prompt, scope)
        }
        if (Array.isArray(params)) {
          return await previewForIpc(
            String(params[0] ?? ''),
            String(params[1] ?? ''),
            params[2] as PlanScope | undefined
          )
        }
        const rec = asRecord(params)
        return await previewForIpc(
          String(rec.projectId ?? ''),
          String(rec.prompt ?? ''),
          rec.scope as PlanScope | undefined
        )
      }

      case IPC_CHANNELS.COORDINATOR_CONFIRM:
        return confirmPlan(store, unwrapSingle<ConfirmPlanInput>(params))

      case IPC_CHANNELS.COORDINATOR_PREVIEW_STATE: {
        const rec = asRecord(params)
        const previewToken = String(rec.previewToken ?? '')
        const projectId = String(rec.projectId ?? '')
        if (!previewToken) return null
        const state = getPlanPreviewState(store, previewToken)
        // 跨项目读取一律当作没有记录（不泄露别的项目预览状态）
        if (projectId && state.projectId !== null && state.projectId !== projectId) return null
        return state
      }

      case IPC_CHANNELS.COORDINATOR_RETRY_DISPATCH: {
        const rec = asRecord(params)
        return bot.retryPlanDispatch(
          String(rec.projectId ?? ''),
          String(rec.previewToken ?? '')
        )
      }

      case IPC_CHANNELS.BOT_QUEUE_LIST:
        return userInputQueue.list(`bot:${String(asRecord(params).projectId ?? '')}`)

      case IPC_CHANNELS.BOT_QUEUE_CANCEL: {
        const rec = asRecord(params)
        return userInputQueue.cancel(
          `bot:${String(rec.projectId ?? '')}`,
          String(rec.queueItemId ?? '')
        )
      }

      case IPC_CHANNELS.TEAM_QUEUE_LIST:
        return userInputQueue.list(`team:${String(asRecord(params).projectId ?? '')}`)

      case IPC_CHANNELS.TEAM_QUEUE_CANCEL: {
        const rec = asRecord(params)
        return userInputQueue.cancel(
          `team:${String(rec.projectId ?? '')}`,
          String(rec.queueItemId ?? '')
        )
      }

      case IPC_CHANNELS.AGENT_SESSION_QUEUE_LIST:
        return agentSessions.listQueuedInputs(String(asRecord(params).sessionId ?? ''))

      case IPC_CHANNELS.AGENT_SESSION_QUEUE_CANCEL: {
        const rec = asRecord(params)
        return agentSessions.cancelQueuedInput(
          String(rec.sessionId ?? ''),
          String(rec.queueItemId ?? '')
        )
      }

      case IPC_CHANNELS.AGENT_SESSION_ENQUEUE_INPUT: {
        const rec = asRecord(params)
        const clientRequestId = String(rec.clientRequestId ?? '').trim()
        if (!clientRequestId) throw new Error('CHAT_SEND_REQUEST_ID_REQUIRED: clientRequestId 不能为空')
        return agentSessions.enqueueInput(String(rec.sessionId ?? ''), String(rec.text ?? ''), {
          clientRequestId,
          ...(rec.quotedMessageRef != null ? { quotedMessageRef: parseQuotedMessageRef(rec.quotedMessageRef) } : {}),
          ...(typeof rec.replyToId === 'string' && rec.replyToId.trim() ? { replyToId: rec.replyToId.trim() } : {})
        })
      }

      case IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS: {
        const view = await listRuntimeModels(
          String(asRecord(params).runtimeId ?? '') as import('../shared/contracts').RuntimeProviderId,
          asRecord(params).force === true ? { force: true } : undefined
        )
        return { ...view, models: view.models.map(model => ({
          ...model, readiness: modelReadiness(store, { runtimeId: view.runtimeId, modelOverride: model.id })
        })) }
      }
      case IPC_CHANNELS.BOT_SEND: {
        const rec = asRecord(params)
        if (rec.quotedMessageRef != null) {
          const ref = parseQuotedMessageRef(rec.quotedMessageRef)
          if (!ref || ref.projectId !== String(rec.projectId ?? '')) {
            throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效或不属于当前项目')
          }
        }
        return await bot.sendIdempotent(String(rec.projectId ?? ''), String(rec.text ?? ''), {
          clientRequestId: String(rec.clientRequestId ?? '').trim(),
          ...(rec.quotedMessageRef != null ? { quotedMessageRef: parseQuotedMessageRef(rec.quotedMessageRef)! } : {})
        })
      }

      case IPC_CHANNELS.BOT_ACT: {
        const rec = asRecord(params)
        const projectId = String(rec.projectId ?? '')
        const messageId = String(rec.messageId ?? '')
        const actionId = String(rec.actionId ?? '')
        const targetAction = store.getBotMessage(messageId)?.actions.find((item) => item.id === actionId)
        const created = await bot.act(
          projectId,
          messageId,
          actionId,
          rec.note != null ? String(rec.note) : undefined
        )
        // 决策卡选完后把结果交还管家：立即唤醒（与 CEO 消息同一人工触发口径），不阻塞本次返回。
        if (targetAction?.type === 'choose_decision') {
          const approvalId = targetAction.approvalId?.trim()
          const resolvedApproval = approvalId ? store.getApproval(approvalId) : null
          if (resolvedApproval) {
            try {
              const parsed = JSON.parse(resolvedApproval.payloadJson) as { response?: { effect?: { kind?: string } } }
              if (parsed?.response?.effect?.kind === 'confirm_lightweight_task') {
                bot.requestWorkflowScheduling(projectId)
              }
            } catch {
              // ignore malformed payload
            }
          }
          void bot.processManagerEvents(projectId, { force: true }).catch((err: unknown) => {
            console.error('[manager] 决策裁决后的唤醒失败', err)
          })
        }
        return created
      }

      case IPC_CHANNELS.BOT_REGENERATE_PLAN: {
        const rec = asRecord(params)
        return bot.regeneratePlan(String(rec.projectId ?? ''), String(rec.prompt ?? ''))
      }

      case IPC_CHANNELS.BOT_MESSAGES_LIST: {
        if (Array.isArray(params)) {
          const limit = params[1] != null ? Number(params[1]) : undefined
          return bot.listMessages(String(params[0] ?? ''), limit)
        }
        const rec = asRecord(params)
        return bot.listMessages(
          String(rec.projectId ?? ''),
          rec.limit != null ? Number(rec.limit) : undefined
        )
      }

      case IPC_CHANNELS.BOT_STATUS:
        return bot.status(resolveProjectIdParam(params))

      case IPC_CHANNELS.BOT_PAUSE:
        return await bot.pause(resolveProjectIdParam(params))

      case IPC_CHANNELS.BOT_PROFILE_GET:
        return store.getBotProfile(resolveProjectIdParam(params))

      case IPC_CHANNELS.BOT_PROFILE_UPDATE:
        return store.updateBotProfile(unwrapSingle<UpdateBotProfileInput>(params))

      case IPC_CHANNELS.OKR_OVERVIEW:
        return okr.getOverview(resolveProjectIdParam(params))

      case IPC_CHANNELS.OKR_SET_OBJECTIVE: {
        const rec = asRecord(params)
        // preload 按 { projectId, draft } 传参；CEO 直接采用面板里的草案（含复盘的下一周期草案）
        return okr.setObjective(
          String(rec.projectId ?? ''),
          rec.draft as OkrDraft,
          'ceo'
        )
      }

      case IPC_CHANNELS.OKR_RECORD_METRIC: {
        const input = unwrapSingle<RecordMetricInput>(params)
        const { source: _ignoredSource, ...safeInput } = input
        return okr.recordMetric(safeInput, 'manual')
      }

      case IPC_CHANNELS.OKR_EVALUATE: {
        const kind = asRecord(params)?.kind
        return okr.evaluate(
          resolveObjectiveIdParam(params),
          kind === 'weekly' || kind === 'cycle_end' || kind === 'manual' ? kind : undefined
        )
      }

      case IPC_CHANNELS.OKR_UPDATE_KR:
        return okr.updateKeyResult(unwrapSingle<UpdateKeyResultInput>(params))

      case IPC_CHANNELS.OKR_CLOSE_CYCLE:
        return okr.closeCycle(resolveObjectiveIdParam(params))

      case IPC_CHANNELS.UTILITY_HEALTH: {
        skills = safeLoadSkills(skillsDir)
        return {
          ok: true,
          pid: process.pid,
          dbPath,
          skillsCount: skills.length
        }
      }

      default:
        throw new Error(`Unknown utility RPC method: ${method}`)
    }
  }

  return {
    workflowHostFor: (projectId: string) => getProjectWorkflowHost(store, projectId, workflowHostDeps),
    store, guardrails, bot, teamDeliveries: teamDeliveryEngine, handleRequest, stopPeriodicChecks,
    sendFeishuTeamInput: (send: import('../shared/team-contracts').TeamSend) => sendTeamInput(send, true)
  }
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort

if (parentPort) {
  attachMainRpcClient(parentPort)
  const runtime = createUtilityRuntime({
    onAgentSessionEvent: (record) =>
      parentPort.postMessage({ type: 'agent-session-event', record }),
    onAgentSessionStatus: (record) =>
      parentPort.postMessage({ type: 'agent-session-status', record }),
    onTeamChanged: (hint) => parentPort.postMessage({ type: 'team-changed', hint })
  })

  parentPort.on('message', (event) => {
    const payload =
      event && typeof event === 'object' && 'data' in event
        ? (event as { data: unknown }).data
        : event

    if (!payload || typeof payload !== 'object' || !('id' in payload) || !('method' in payload)) {
      return
    }

    const req = payload as UtilityRpcRequest
    void runtime.handleRequest(req).then((res) => {
      parentPort.postMessage(res)
    })
  })

  if (process.versions.electron && process.env.ADE_DATA_DIR) {
    void startDesktopFeishu(runtime.store, process.env.ADE_DATA_DIR, runtime.sendFeishuTeamInput)
      .catch((error: unknown) => {
        const code = error instanceof Error && /^FEISHU_[A-Z_]+$/.test(error.message)
          ? error.message : 'startup_failed'
        console.error('[feishu]', code)
      })
  }

  // Notify main process that utility worker is ready
  parentPort.postMessage({ type: 'ready', pid: process.pid })
}
