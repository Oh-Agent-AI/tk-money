import type { DshModelCapabilities } from './dsh-model-capabilities'
import type { NightShiftView, NightShiftSaveInput } from './night-shift'
import type {
  AccountStage,
  ActualCostInput,
  CostEntry,
  ProductionBudgetInput,
  AccountTrack,  AgentRun,
  RunTaskExecutorResult,
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventRecord,
  AgentSessionPhase,
  AgentSessionStatusRecord,
  AgentSessionSummary,
  AgentSessionSurface,
  AnalyzeBenchmarkInput,
  OpenAgentSessionInput,
  AppSettings,
  Approval,
  Asset,
  AuditLog,
  Benchmark,
  AgentRole,
  BotMessage,
  BotProfile,
  BotStatus,
  BrowserBounds,
  BrowserViewState,
  CloneRunResult,
  KeyResult,
  KrEvaluation,
  MetricSnapshot,
  CloseSprintInput,
  ConfirmPlanInput,
  ConfirmPlanResult,
  CreateAccountTrackInput,
  CreateProjectInput,
  CreateSkuInput,
  CreateSprintInput,
  CreateTaskInput,
  ExecutorCapability,
  GuardrailCheckInput,
  GuardrailDecision,
  ImportAssetInput,
  Objective,
  OkrDraft,
  OkrOverview,
  PlanPreview,
  PlanPreviewState,
  PlanScope,
  ProductionReservation,
  ProductionReservationFilter,
  Project,
  ProjectMemoryAddInput,
  ProjectMemoryOverview,
  ProjectMemoryReconfirmInput,
  ProjectMemoryUpdateInput,
  PublishRecord,
  RecordMetricInput,
  RegisterPublishInput,
  Retrospective,
  ReviewTaskInput,
  ReviewTaskResult,
  TaskCandidateCheckSummaryView,
  TaskStopSummaryView,
  ContentPackageInput,
  ContentPackageManifest,
  RunReplicationInput,
  RuntimeBinding,
  RuntimeInfo,
  RuntimeProviderId,
  RuntimeTestResult,
  SetProjectDirectoryResult,
  SetRuntimeBindingInput,
  SkillMeta,
  Sku,
  Sprint,
  SprintSnapshot,
  StoryboardBlueprint,
  Task,
  TaskStatus,
  ToolSpec,
  TransitionTaskInput,
  UpdateBotProfileInput,
  UpdateKeyResultInput,
  UpdateTaskInput,
  WorkbenchSummary
} from './contracts'
import type { ConfirmCostAuthorizationInput, CostAuthorization } from './cost-authorization'
import type { ProjectFeatureMapQueryInput, ProjectFeatureMapQueryResult } from './feature-map'
import type { OpenMemberContextSessionInput } from './team-context-contracts'
import type { MemberContextSessionView } from './chat/contracts'
import type { AgentSessionSendResponse, BotSendResponse } from './chat/send-contract'
import type {
  BrowserSourceApproveInput,
  BrowserSourceAuthorization,
  BrowserSourceCandidateDiscoveryResult,
  BrowserSourceCandidateInput,
  BrowserSourceRejectInput,
  BrowserSourceRevokeInput
} from './browser-source-authorization'
import type {
  RuntimeAuthState,
  RuntimeInstallLogs,
  RuntimeInstallPlan,
  RuntimeInstallState,
  RuntimeOnboardingStartInput,
  RuntimeOnboardingState,
  RuntimeSetupView
} from './runtime-setup-contracts'
import type {
  ManagerEventRetryInput,
  ManagerEventRetryResult,
  ManagerManualEventView,
  ManagerSettingsUpdateInput,
  ManagerSettingsView
} from './manager-contracts'
import type { WorkOrderDetailView, WorkOrderOverviewItem } from './work-order-view-contracts'
import type { TaskCollaborationSummaryView } from './task-collaboration-view-contracts'
import type {
  PlanPatchHistoryEntryView,
  TaskBoardSummaryView,
  TaskWorkContextView
} from './d5d-board-contracts'
import type {
  TeamChangeView,
  TeamChangedHint,
  TeamDeliveryState,
  TeamIncrementalPage,
  TeamDeliveryView,
  TeamMemberView,
  TeamMessageView,
  TeamPage,
  TeamPublishReferenceInput,
  TeamReceipt,
  TeamSend,
  TaskTimelineFilter,
  TaskTimelinePageView
} from './team-contracts'
import type {
  MemberProfileDetail,
  MemberRouteReceipt,
  MemberSummary,
  SaveMemberProfileInput,
  SaveMemberRuntimePreferenceInput
} from './member-contracts'
import type { TeamMemorySettings } from './team-memory-contracts'
import type {
  ApproveLearningCandidateInput,
  CollectLearningCandidatesInput,
  CollectLearningCandidatesResult,
  LearningCandidateOverview,
  LearningCandidateView,
  RejectLearningCandidateInput,
  RevokeLearningCandidateInput,
  SetLearningPolicyVersionInput
} from './organization-learning-contracts'
import type {
  ConversationPageResult,
  ConversationReadOptions,
  ConversationRef,
  QuotedMessageRef
} from './chat/contracts'

export interface TeamMemorySettingsView {
  projectId: string
  workMemoryEnabled: boolean
  settings: TeamMemorySettings
}
import type { TaskHandoffResultView } from './d5d-handoff-contracts'
import type { CeoInboxMarkReadRequest, CeoInboxView } from './work-order-inbox-contracts'
import type {
  WorkOrderAcceptanceView,
  WorkOrderSubmitEvidenceRequest,
  WorkOrderSubmitEvidenceResult
} from './work-order-evidence-contracts'
import type {
  WorkOrderCloseRequest,
  WorkOrderCloseResult,
  WorkOrderConfirmRequest,
  WorkOrderConfirmResult,
  WorkOrderLinkTaskRequest,
  WorkOrderLinkTaskResult,
  WorkOrderResolveBlockerRequest,
  WorkOrderResolveBlockerResult,
  WorkOrderTransitionRequest,
  WorkOrderTransitionResult
} from './work-order-action-contracts'
import type { WorkflowTaskActionInput, WorkflowTaskStatusView } from './workflow-view-contracts'

export interface BlockedManagerEvent {
  eventId: string
  type: string
  ref: string
  lastError: string | null
  attemptCount: number
  appliedActions: Array<{ actionId: string; kind: string; reason: string | undefined }>
}

export const IPC_CHANNELS = {
  // Utility-backed domain RPCs (proxied via Main -> utilityProcess)
  PROJECTS_LIST: 'ade:projects:list',
  PROJECT_COSTS_LIST: 'ade:projects:costs:list',
  PROJECT_COSTS_RECORD: 'ade:projects:costs:record',
  PROJECT_COSTS_RESERVATIONS_LIST: 'ade:projects:costs:reservations:list',
  PROJECT_COSTS_RESERVATION_RELEASE: 'ade:projects:costs:reservations:release',
  PROJECT_COSTS_RESERVATION_SETTLE: 'ade:projects:costs:reservations:settle',
  PROJECT_ORCHESTRATOR_CONFIG_GET: 'ade:project:orchestratorConfigGet',
  PROJECT_ORCHESTRATOR_CONFIG_UPDATE: 'ade:project:orchestratorConfigUpdate',
  PROJECT_ORCHESTRATOR_CONFIG_RESET: 'ade:project:orchestratorConfigReset',
  PROJECT_NIGHT_SHIFT_GET: 'ade:projects:night-shift:get',
  PROJECT_NIGHT_SHIFT_SAVE: 'ade:projects:night-shift:save',
  PROJECT_MANAGER_ENABLED_GET: 'ade:projects:manager:enabled:get',
  PROJECT_MANAGER_ENABLED_SET: 'ade:projects:manager:enabled:set',
  PROJECT_MANAGER_EVENTS_BLOCKED: 'ade:projects:manager:events:blocked',
  PROJECT_MANAGER_EVENTS_RETRY: 'ade:projects:manager:events:retry',
  PROJECT_COST_AUTHORIZATION_GET: 'ade:projects:costs:authorization:get',
  PROJECT_COST_AUTHORIZATION_CONFIRM: 'ade:projects:costs:authorization:confirm',
  PROJECT_COST_AUTHORIZATION_REVOKE: 'ade:projects:costs:authorization:revoke',
  PROJECT_RUNTIME_FALLBACK_CHAIN_GET: 'ade:projects:runtimeFallbackChain:get',
  PROJECT_RUNTIME_FALLBACK_CHAIN_SET: 'ade:projects:runtimeFallbackChain:set',
  BROWSER_SOURCE_AUTHORIZATIONS_LIST: 'ade:browserSources:list',
  BROWSER_SOURCE_CANDIDATES_LIST: 'ade:browserSources:candidates:list',
  BROWSER_SOURCE_CANDIDATES_SUBMIT: 'ade:browserSources:candidates:submit',
  BROWSER_SOURCE_AUTHORIZATIONS_APPROVE: 'ade:browserSources:approve',
  BROWSER_SOURCE_AUTHORIZATIONS_REJECT: 'ade:browserSources:reject',
  BROWSER_SOURCE_AUTHORIZATIONS_REVOKE: 'ade:browserSources:revoke',
  MANAGER_SETTINGS_GET: 'ade:manager:settings:get',
  MANAGER_SETTINGS_UPDATE: 'ade:manager:settings:update',
  MANAGER_EVENTS_LIST_MANUAL: 'ade:manager:events:manual:list',
  MANAGER_EVENT_RETRY: 'ade:manager:event:retry',
  PROJECTS_SET_PRODUCTION_BUDGET: 'ade:projects:productionBudget:set',
  PROJECTS_CREATE: 'ade:projects:create',
  PROJECTS_SET_DIRECTORY: 'ade:projects:setDirectory',
  PROJECTS_GET_FEATURE_MAP: 'ade:projects:featureMap:get',
  SKUS_LIST: 'ade:skus:list',
  SKUS_CREATE: 'ade:skus:create',
  ASSETS_LIST: 'ade:assets:list',
  ASSETS_IMPORT: 'ade:assets:import',
  ASSETS_SAVE_MESSAGE_DRAFT: 'ade:assets:saveMessageDraft',
  BENCHMARKS_LIST: 'ade:benchmarks:list',
  BENCHMARKS_ANALYZE: 'ade:benchmarks:analyze',
  BENCHMARKS_UPDATE_BLUEPRINT: 'ade:benchmarks:updateBlueprint',
  REPLICATION_RUN: 'ade:replication:run',
  ACCOUNTS_LIST: 'ade:accounts:list',
  ACCOUNTS_CREATE: 'ade:accounts:create',
  ACCOUNTS_UPDATE_STAGE: 'ade:accounts:updateStage',
  ACCOUNTS_UPDATE_PROXY: 'ade:accounts:updateProxy',
  TASKS_LIST: 'ade:tasks:list',
  TASKS_CREATE: 'ade:tasks:create',
  TASKS_UPDATE: 'ade:tasks:update',
  TASKS_UPDATE_STATUS: 'ade:tasks:updateStatus',
  TASKS_TRANSITION: 'ade:tasks:transition',
  TASKS_REVIEW: 'ade:tasks:review',
  TASKS_SUBMIT_CANDIDATE: 'ade:tasks:submitCandidate',
  TASKS_ASSEMBLE_CONTENT_PACKAGE: 'ade:tasks:assembleContentPackage',
  TASKS_ASSEMBLE_ARTICLE_PACKAGE: 'ade:tasks:assembleArticlePackage',
  TASKS_READ_CONTENT_PACKAGE: 'ade:tasks:readContentPackage',
  TASKS_RUN_EXECUTOR: 'ade:tasks:runExecutor',
  TASKS_CANCEL_RUN: 'ade:tasks:cancelRun',
  TASKS_RECONCILE_STOP: 'ade:tasks:reconcileStop',
  TASKS_GET_RUN_LOG: 'ade:tasks:getRunLog',
  TASKS_LIST_RUNS: 'ade:tasks:listRuns',
  TASKS_COLLABORATION_SUMMARY: 'ade:tasks:collaborationSummary',
  TASKS_STOP_SUMMARIES: 'ade:tasks:stopSummaries',
  TASKS_CANDIDATE_CHECK_SUMMARIES: 'ade:tasks:candidateCheckSummaries',
  // D5-D：动态任务看板只读投影、工作上下文与计划变更历史（不创建质检实例、不写库）
  TASKS_BOARD_SUMMARIES: 'ade:tasks:boardSummaries',
  TASKS_WORK_CONTEXT: 'ade:tasks:workContext',
  TASKS_PLAN_CHANGE_HISTORY: 'ade:tasks:planChangeHistory',
  // D5-D D-C / D-D：任务时间线与工作交接（只读事实重建）
  TASKS_TIMELINE: 'ade:tasks:timeline',
  TASKS_HANDOFF: 'ade:tasks:handoff',
  // D5-D DE-Base / D5-E E1：统一项目群与任务评论入口
  TEAM_MEMBERS: 'ade:team:members',
  TEAM_LIST: 'ade:team:list',
  TEAM_DELEGATION_OVERVIEW: 'ade:team:delegationOverview',
  TEAM_PROMOTE_DELEGATION_TO_TASK: 'ade:team:promoteDelegationToTask',
  TEAM_SEND: 'ade:team:send',
  TEAM_QUEUE_LIST: 'ade:team:queue:list',
  TEAM_QUEUE_CANCEL: 'ade:team:queue:cancel',
  TEAM_CHANGES: 'ade:team:changes',
  TEAM_INCREMENTAL: 'ade:team:incremental',
  TEAM_PUBLISH_REFERENCE: 'ade:team:publishReference',
  TEAM_DELIVERIES: 'ade:team:deliveries',
  TEAM_DELIVERIES_PUMP: 'ade:team:pumpDeliveries',
  TEAM_DELIVERIES_RECOVER: 'ade:team:recoverDeliveries',
  TEAM_DELIVERY_RECONCILE: 'ade:team:reconcileDelivery',
  TEAM_MEMBER_PENDING: 'ade:team:managerPending',
  GROUP_READ: 'ade:team:groupRead',
  GROUP_EDIT: 'ade:team:groupEdit',
  TEAM_MEMBER_INVITE: 'ade:team:memberInvite',
  TEAM_MEMBER_DEACTIVATE: 'ade:team:memberDeactivate',
  MEMBER_PROFILE_LIST: 'ade:member:profileList',
  MEMBER_PROFILE_GET: 'ade:member:profileGet',
  MEMBER_PROFILE_SAVE: 'ade:member:saveProfile',
  MEMBER_RUNTIME_SAVE: 'ade:member:saveRuntimePreference',
  TEAM_MESSAGE_MEMBER_RECEIPTS: 'ade:team:messageMemberReceipts',
  TEAM_MEMORY_SETTINGS_GET: 'ade:team:memorySettings:get',
  TEAM_MEMORY_SETTINGS_UPDATE: 'ade:team:memorySettings:update',
  TEAM_CHANGED: 'ade:team:changed',
  // 05D D4：工作流任务详情的只读状态视图与受控动作（取消 / 决定 / 重试走宿主同一批校验）
  TASKS_WORKFLOW_STATUS: 'ade:tasks:workflowStatus',
  TASKS_WORKFLOW_ACTION: 'ade:tasks:workflowAction',
  BROWSER_PAGE_LEASE_CLAIM: 'ade:browser:pageLeaseClaim',
  BROWSER_PAGE_LEASE_ASSERT: 'ade:browser:pageLeaseAssert',
  BROWSER_PAGE_LEASE_RELEASE: 'ade:browser:pageLeaseRelease',
  BROWSER_WORKER_SCOPE_VERIFY: 'ade:browser:workerScopeVerify',
  EXECUTOR_CAPABILITIES: 'ade:executor:capabilities',
  RUNTIMES_DETECT: 'ade:runtimes:detect',
  RUNTIMES_GET_BINDINGS: 'ade:runtimes:getBindings',
  RUNTIMES_SET_BINDING: 'ade:runtimes:setBinding',
  RUNTIMES_SETUP_LIST: 'ade:runtimes:setup:list',
  RUNTIMES_SETUP_GET: 'ade:runtimes:setup:get',
  RUNTIMES_SETUP_REFRESH: 'ade:runtimes:setup:refresh',
  RUNTIMES_CHECK_ENV_READINESS: 'ade:runtimes:checkEnvReadiness',
  RUNTIMES_SETUP_SET_BINARY_PATH: 'ade:runtimes:setup:setBinaryPath',
  RUNTIMES_SETUP_PREPARE_INSTALL: 'ade:runtimes:setup:prepareInstall',
  RUNTIMES_SETUP_START_INSTALL: 'ade:runtimes:setup:startInstall',
  RUNTIMES_SETUP_CANCEL_INSTALL: 'ade:runtimes:setup:cancelInstall',
  RUNTIMES_SETUP_INSTALL_STATE: 'ade:runtimes:setup:installState',
  RUNTIMES_SETUP_INSTALL_LOGS: 'ade:runtimes:setup:installLogs',
  RUNTIMES_SETUP_VERIFY: 'ade:runtimes:setup:verify',
  RUNTIMES_SETUP_REAL_PROBE: 'ade:runtimes:setup:realProbe',
  RUNTIMES_SETUP_AUTH_PREPARE: 'ade:runtimes:setup:authPrepare',
  RUNTIMES_SETUP_AUTH_RESPOND: 'ade:runtimes:setup:authRespond',
  RUNTIMES_SETUP_AUTH_VERIFY: 'ade:runtimes:setup:authVerify',
  RUNTIMES_SETUP_AUTH_CANCEL: 'ade:runtimes:setup:authCancel',
  RUNTIMES_ONBOARDING_GET: 'ade:runtimes:onboarding:get',
  RUNTIMES_ONBOARDING_START: 'ade:runtimes:onboarding:start',
  RUNTIMES_ONBOARDING_SKIP: 'ade:runtimes:onboarding:skip',
  RUNTIMES_ONBOARDING_RESUME: 'ade:runtimes:onboarding:resume',
  RUNTIMES_ONBOARDING_COMPLETE: 'ade:runtimes:onboarding:complete',
  SPRINTS_LIST: 'ade:sprints:list',
  SPRINTS_CREATE: 'ade:sprints:create',
  SPRINTS_CLOSE: 'ade:sprints:close',
  SPRINTS_SNAPSHOTS: 'ade:sprints:snapshots',
  PUBLISH_LIST: 'ade:publish:list',
  PUBLISH_REQUEST_APPROVAL: 'ade:publish:requestApproval',
  PUBLISH_REGISTER: 'ade:publish:register',
  PUBLISH_CONFIGURE_TARGET: 'ade:publish:configureTarget',
  PUBLISH_SET_CREDENTIAL: 'ade:publish:setCredential',
  PUBLISH_HAS_CREDENTIAL: 'ade:publish:hasCredential',
  PUBLISH_GET_TARGET: 'ade:publish:getTarget',
  PUBLISH_EXECUTE: 'ade:publish:execute',
  PUBLISH_RECONCILE: 'ade:publish:reconcile',
  PUBLISH_LIST_OPERATIONS: 'ade:publish:listOperations',
  WORKBENCH_SUMMARY: 'ade:workbench:summary',
  WORK_ORDERS_LIST: 'ade:workOrders:list',
  WORK_ORDERS_DETAIL: 'ade:workOrders:detail',
  WORK_ORDERS_ACCEPTANCE: 'ade:workOrders:acceptance',
  WORK_ORDERS_SUBMIT_EVIDENCE: 'ade:workOrders:submitEvidence',
  WORK_ORDERS_CONFIRM: 'ade:workOrders:confirm',
  WORK_ORDERS_CLOSE: 'ade:workOrders:close',
  WORK_ORDERS_TRANSITION: 'ade:workOrders:transition',
  WORK_ORDERS_RESOLVE_BLOCKER: 'ade:workOrders:resolveBlocker',
  WORK_ORDERS_LINK_TASK: 'ade:workOrders:linkTask',
  WORK_ORDERS_INBOX: 'ade:workOrders:inbox',
  WORK_ORDERS_INBOX_MARK_READ: 'ade:workOrders:inboxMarkRead',
  NEEDS_YOU_STATE_GET: 'ade:needsYou:stateGet',
  NEEDS_YOU_MARK_READ: 'ade:needsYou:markRead',
  NEEDS_YOU_SET_PROJECT_MUTE: 'ade:needsYou:setProjectMute',
  MEMORY_UPKEEP_PREVIEW: 'ade:memory:upkeepPreview',
  MEMORY_UPKEEP_APPLY: 'ade:memory:upkeepApply',
  MEMORY_UPKEEP_UNDO: 'ade:memory:upkeepUndo',
  PROJECT_LOOK_AROUND: 'ade:projects:lookAround',
  APPROVALS_LIST: 'ade:approvals:list',
  APPROVALS_RESOLVE: 'ade:approvals:resolve',
  GUARDRAILS_CHECK: 'ade:guardrails:check',
  AUDIT_LIST: 'ade:audit:list',
  SKILLS_LIST: 'ade:skills:list',
  TOOLS_LIST: 'ade:tools:list',
  COORDINATOR_PLAN: 'ade:coordinator:plan',
  COORDINATOR_PREVIEW: 'ade:coordinator:preview',
  COORDINATOR_CONFIRM: 'ade:coordinator:confirm',
  COORDINATOR_PREVIEW_STATE: 'ade:coordinator:previewState',
  COORDINATOR_RETRY_DISPATCH: 'ade:coordinator:retryDispatch',
  BOT_SEND: 'ade:bot:send',
  BOT_ACT: 'ade:bot:act',
  BOT_REGENERATE_PLAN: 'ade:bot:regeneratePlan',
  BOT_MESSAGES_LIST: 'ade:bot:messages:list',
  BOT_STATUS: 'ade:bot:status',
  BOT_PAUSE: 'ade:bot:pause',
  BOT_PROFILE_GET: 'ade:bot:profile:get',
  BOT_PROFILE_UPDATE: 'ade:bot:profile:update',
  BOT_QUEUE_LIST: 'ade:bot:queue:list',
  BOT_QUEUE_CANCEL: 'ade:bot:queue:cancel',
  RUNTIMES_CLEAR_PROJECT_BINDING: 'ade:runtimes:clearProjectBinding',
  CONVERSATION_READ: 'ade:conversation:read',
  AGENT_SESSION_OPEN: 'ade:agentSession:open',
  AGENT_SESSION_OPEN_MEMBER_CONTEXT: 'ade:agentSession:openMemberContext',
  AGENT_SESSION_SEND: 'ade:agentSession:send',
  AGENT_SESSION_CANCEL_TURN: 'ade:agentSession:cancelTurn',
  AGENT_SESSION_ANSWER_PERMISSION: 'ade:agentSession:answerPermission',
  AGENT_SESSION_CLOSE: 'ade:agentSession:close',
  AGENT_SESSION_LIST: 'ade:agentSession:list',
  AGENT_SESSION_EVENTS: 'ade:agentSession:events',
  AGENT_SESSION_SUMMARIES: 'ade:agentSession:summaries',
  AGENT_SESSION_RESUME: 'ade:agentSession:resume',
  AGENT_SESSION_REMOVE: 'ade:agentSession:remove',
  AGENT_SESSION_RENAME: 'ade:agentSession:rename',
  AGENT_SESSION_QUEUE_LIST: 'ade:agentSession:queue:list',
  AGENT_SESSION_QUEUE_CANCEL: 'ade:agentSession:queue:cancel',
  AGENT_SESSION_ENQUEUE_INPUT: 'ade:agentSession:enqueueInput',
  AGENT_SESSION_RUNTIME_MODELS: 'ade:agentSession:runtimeModels',
  SESSION_ASSOCIATION_LIST: 'ade:sessionAssociation:list',
  SESSION_ASSOCIATION_CREATE: 'ade:sessionAssociation:create',
  SESSION_ASSOCIATION_REVOKE: 'ade:sessionAssociation:revoke',
  SESSION_ASSOCIATION_READ: 'ade:sessionAssociation:read',
  SESSION_ASSOCIATION_EXPORT: 'ade:sessionAssociation:export',
  MEMORY_LIST: 'ade:memory:list',
  MEMORY_ADD: 'ade:memory:add',
  MEMORY_UPDATE: 'ade:memory:update',
  MEMORY_REMOVE: 'ade:memory:remove',
  MEMORY_RECONFIRM: 'ade:memory:reconfirm',
  MEMORY_LEARNING_LIST: 'ade:memory:learning:list',
  MEMORY_LEARNING_COLLECT: 'ade:memory:learning:collect',
  MEMORY_LEARNING_APPROVE: 'ade:memory:learning:approve',
  MEMORY_LEARNING_REJECT: 'ade:memory:learning:reject',
  MEMORY_LEARNING_REVOKE: 'ade:memory:learning:revoke',
  MEMORY_LEARNING_POLICY_SET: 'ade:memory:learning:policy:set',
  SETTINGS_GET: 'ade:settings:get',
  SETTINGS_UPDATE: 'ade:settings:update',
  OKR_OVERVIEW: 'ade:okr:overview',
  OKR_SET_OBJECTIVE: 'ade:okr:setObjective',
  OKR_RECORD_METRIC: 'ade:okr:recordMetric',
  OKR_EVALUATE: 'ade:okr:evaluate',
  OKR_UPDATE_KR: 'ade:okr:updateKeyResult',
  OKR_CLOSE_CYCLE: 'ade:okr:closeCycle',
  UTILITY_HEALTH: 'ade:utility:health',

  // Main-owned browser sandbox controls
  BROWSER_ATTACH: 'ade:browser:attach',
  BROWSER_HIDE: 'ade:browser:hide',
  BROWSER_RESIZE: 'ade:browser:resize',
  BROWSER_NAVIGATE: 'ade:browser:navigate',
  BROWSER_GO_BACK: 'ade:browser:goBack',
  BROWSER_RELOAD: 'ade:browser:reload',
  BROWSER_GET_STATE: 'ade:browser:getState',
  BROWSER_CAPTURE_SCREENSHOT: 'ade:browser:captureScreenshot',
  /** 真正走一遍已配置代理的网络路径并记录 verified/failed（不等于配置已应用） */
  BROWSER_VERIFY_PROXY: 'ade:browser:verifyProxy',

  // Main-owned native dialogs & shell helpers
  DIALOG_PICK_FILES: 'ade:dialog:pickFiles',
  SHELL_OPEN_PATH: 'ade:shell:openPath',

  // Main-owned secrets (safeStorage - renderer never receives plaintext values)
  SECRETS_SET: 'ade:secrets:set',
  SECRETS_HAS: 'ade:secrets:has',
  SECRETS_DELETE: 'ade:secrets:delete',
  SECRETS_LIST_KEYS: 'ade:secrets:listKeys',

  // DSH DeepSeek 路由配置（Base URL 非密钥，单独读写；Key 仍走 secrets）
  DSH_PROVIDER_CONFIG_GET: 'ade:dsh:providerConfig:get',
  DSH_PROVIDER_CONFIG_UPDATE: 'ade:dsh:providerConfig:update',

  // Main-owned window chrome controls
  WINDOW_MINIMIZE: 'ade:window:minimize',
  WINDOW_TOGGLE_MAXIMIZE: 'ade:window:toggleMaximize',
  WINDOW_CLOSE: 'ade:window:close',
  WINDOW_GET_STATE: 'ade:window:getState',

  // Events pushed from Main -> Renderer
  EVENT_BROWSER_STATE: 'ade:event:browserState',
  EVENT_AGENT_SESSION: 'ade:event:agentSession',
  EVENT_AGENT_SESSION_STATUS: 'ade:event:agentSessionStatus',
  EVENT_UTILITY_STATUS: 'ade:event:utilityStatus',
  EVENT_WINDOW_STATE: 'ade:event:windowState'
} as const

export interface WindowChromeState {
  isMaximized: boolean
  platform: string
}

export interface DshProviderConfig extends DshModelCapabilities {
  /** 已保存的自定义 Base URL；空字符串表示使用官方默认地址。 */
  baseUrl: string
  /** DSH 官方默认地址，供界面提示与恢复默认使用。 */
  defaultBaseUrl: string
}

export interface UtilityRpcRequest {
  id: string
  method: string
  params?: unknown
}

export interface UtilityRpcResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface FilePickerOptions {
  title?: string
  filters?: { name: string; extensions: string[] }[]
  multiSelections?: boolean
  /** 为 true 时改为系统目录选择框（不把所选路径加进媒体允许列表） */
  directory?: boolean
}

export interface UtilityStatusEvent {
  state: 'starting' | 'running' | 'restarting' | 'stopped' | 'failed'
  pid?: number
  restartCount: number
  maxRestarts: number
  lastExitCode?: number
  error?: string
}

export interface AdeRendererApi {
  onUtilityStatus?(listener: (status: UtilityStatusEvent) => void): () => void
  projects: {
    list(): Promise<Project[]>
    listCosts(projectId: string): Promise<CostEntry[]>
    recordCost(input: ActualCostInput): Promise<CostEntry>
    /** 成本预占/待对账列表（可按状态、SKU、账号、task/run 过滤） */
    listReservations(projectId: string, filter?: ProductionReservationFilter): Promise<ProductionReservation[]>
    /**
     * 人工核销（必须原因，仅用户入口）。已绑定真实凭证的预占只能结算，不能释放。
     * 过期预占须带 confirmNotCharged：表示已向供应商核实这笔调用未执行、未扣费。
     */
    releaseReservation(
      reservationId: string,
      reason: string,
      options?: { confirmNotCharged?: boolean }
    ): Promise<ProductionReservation>
    /** 人工结算（按确认的 USD 金额入账，仅用户入口） */
    settleReservation(reservationId: string, amountUsd: number, reason: string): Promise<ProductionReservation>
    getNightShift(projectId:string):Promise<NightShiftView>
    saveNightShift(input:NightShiftSaveInput):Promise<NightShiftView>
    getManagerEnabled(projectId: string): Promise<boolean>
    setManagerEnabled(projectId: string, enabled: boolean): Promise<boolean>
    getOrchestratorConfig(projectId: string): Promise<unknown>
    updateOrchestratorConfig(input: Record<string, unknown>): Promise<unknown>
    resetOrchestratorConfig(input: { projectId: string; expectedConfigVersion: number }): Promise<unknown>
    listBlockedManagerEvents(projectId: string): Promise<BlockedManagerEvent[]>
    retryManagerEvent(projectId: string, eventId: string): Promise<boolean>
    /** 项目的自动化费用授权（INT-16）；还没有记录时返回「待确认」，不推断付费同意 */
    getCostAuthorization(projectId: string): Promise<CostAuthorization>
    /** CEO 确认计费方式与上限；每次确认都是一份新的授权 */
    confirmCostAuthorization(input: ConfirmCostAuthorizationInput): Promise<CostAuthorization>
    /** 撤销授权：此后不再发起任何自动化调用，已产生的预占与费用保留待对账 */
    revokeCostAuthorization(projectId: string, reason?: string): Promise<CostAuthorization>
    /** 项目级预批准备选引擎链；空链表示不允许自动切换 */
    getRuntimeFallbackChain(projectId: string): Promise<string[]>
    setRuntimeFallbackChain(projectId: string, chain: string[]): Promise<string[]>
    setProductionBudget(input: ProductionBudgetInput): Promise<Project>
    create(input: CreateProjectInput): Promise<Project>
    setDirectory(projectId: string, directory: string): Promise<SetProjectDirectoryResult>
    getFeatureMap(projectId: string, query?: ProjectFeatureMapQueryInput): Promise<ProjectFeatureMapQueryResult>
  }
  browserSources: {
    /** 项目范围内全部浏览器研究来源授权（候选、有效、已拒绝、已撤销、过期都在内） */
    list(projectId: string): Promise<BrowserSourceAuthorization[]>
    /** 只读待 CEO 决定且未过期的候选来源 */
    listCandidates(projectId: string): Promise<BrowserSourceAuthorization[]>
    /** 运营/CEO 提交来源候选：只创建 pending，不授予任何访问权限 */
    submitCandidate(input: BrowserSourceCandidateInput): Promise<BrowserSourceCandidateDiscoveryResult>
    /** CEO 明确批准候选；expectedRevision 防止用过期界面重复决定 */
    approve(input: BrowserSourceApproveInput): Promise<BrowserSourceAuthorization>
    reject(input: BrowserSourceRejectInput): Promise<BrowserSourceAuthorization>
    /** CEO 撤销有效授权；此后规划与执行前复核都会拒绝该来源 */
    revoke(input: BrowserSourceRevokeInput): Promise<BrowserSourceAuthorization>
  }
  manager: {
    /** 项目设置页的服务端快照：设置与版本、费用授权、运行时绑定与探测缓存、待人工恢复事件 */
    getSettings(projectId: string): Promise<ManagerSettingsView>
    /** 带 expectedRevision 的乐观并发写入；旧版本提交被拒绝且不写入 */
    updateSettings(input: ManagerSettingsUpdateInput): Promise<ManagerSettingsView>
    /** 只读取待人工恢复事件（刷新事件列表不重拉也不覆盖设置草稿） */
    listManualEvents(projectId: string): Promise<ManagerManualEventView[]>
    /** 把一条 needs_manual 事件放回待处理并立即尝试处理 */
    retryEvent(input: ManagerEventRetryInput): Promise<ManagerEventRetryResult>
  }
  memory: {
    list(projectId: string): Promise<ProjectMemoryOverview>
    add(input: ProjectMemoryAddInput): Promise<ProjectMemoryOverview>
    update(input: ProjectMemoryUpdateInput): Promise<ProjectMemoryOverview>
    remove(id: string): Promise<ProjectMemoryOverview>
    reconfirm(input: ProjectMemoryReconfirmInput): Promise<ProjectMemoryOverview>
    listLearningCandidates(input: {
      projectId: string
      includeDecided?: boolean
    }): Promise<LearningCandidateOverview>
    collectLearningCandidates(
      input: CollectLearningCandidatesInput
    ): Promise<CollectLearningCandidatesResult>
    approveLearningCandidate(input: ApproveLearningCandidateInput): Promise<LearningCandidateView>
    rejectLearningCandidate(input: RejectLearningCandidateInput): Promise<LearningCandidateView>
    revokeLearningCandidate(input: RevokeLearningCandidateInput): Promise<LearningCandidateView>
    setLearningPolicyVersion(
      input: SetLearningPolicyVersionInput
    ): Promise<{ policyVersion: string; expiredCandidateIds: string[] }>
  }
  settings: {
    get(): Promise<AppSettings>
    update(patch: Partial<AppSettings>): Promise<AppSettings>
  }
  skus: {
    list(projectId: string): Promise<Sku[]>
    create(input: CreateSkuInput): Promise<Sku>
  }
  assets: {
    list(projectId: string, skuId?: string): Promise<Asset[]>
    import(input: ImportAssetInput): Promise<Asset>
    saveMessageDraft(
      input: import('./contracts').SaveMessageDraftInput
    ): Promise<import('./contracts').SaveMessageDraftResult>
  }
  benchmarks: {
    list(projectId: string): Promise<Benchmark[]>
    analyze(input: AnalyzeBenchmarkInput): Promise<{ benchmark: Benchmark; blueprint: StoryboardBlueprint }>
    updateBlueprint(benchmarkId: string, blueprint: StoryboardBlueprint): Promise<Benchmark>
  }
  replication: {
    run(input: RunReplicationInput): Promise<CloneRunResult>
  }
  accounts: {
    list(projectId: string): Promise<AccountTrack[]>
    create(input: CreateAccountTrackInput): Promise<AccountTrack>
    updateStage(accountId: string, stage: AccountStage, note?: string): Promise<AccountTrack>
    updateProxy(accountId: string, proxyUrl: string | null): Promise<AccountTrack>
  }
  tasks: {
    list(projectId: string): Promise<Task[]>
    create(input: CreateTaskInput): Promise<Task>
    update(input: UpdateTaskInput): Promise<Task>
    updateStatus(taskId: string, status: TaskStatus, summary?: string): Promise<Task>
    transition(input: TransitionTaskInput): Promise<Task>
    review(input: ReviewTaskInput): Promise<ReviewTaskResult>
    submitCandidate(input: import('./contracts').SubmitTaskCandidateInput): Promise<import('./contracts').SubmitTaskCandidateResult>
    assembleContentPackage(input: ContentPackageInput): Promise<Asset>
    assembleArticlePackage(input: import('./contracts').ArticlePackageInput): Promise<Asset>
    readContentPackage(assetId: string): Promise<ContentPackageManifest>
    /** 普通任务返回 {task, run}；工作流任务走启动路径，登记后立即返回（05D D2）。 */
    runExecutor(taskId: string, options?: { retryOfRunId?: string; triggeredBy?: string }): Promise<RunTaskExecutorResult>
    cancelRun(runId: string): Promise<{ cancelled: boolean; run: AgentRun | null }>
    /**
     * REL-10：人工核实"停止未确认/在途未结算"的任务确实已停止后，释放被阻断的资源租约并解除重新派工的阻断。
     * reason 必填并写入审计；不自动重新执行任务。
     */
    reconcileStop(taskId: string, reason: string): Promise<Task>
    getRunLog(runId: string): Promise<{ runId: string; log: string; logPath: string | null }>
    listRuns(taskId: string): Promise<AgentRun[]>
    /**
     * V1.5-02：任务协作只读摘要（主责人 / 实际 Runtime / 活跃协作者数与授权范围内证据）。
     * 宿主按任务读取 scope、run 与任务内消息并过滤授权，渲染层不自行拼接 Worker 数据。
     */
    collaborationSummary(taskId: string): Promise<TaskCollaborationSummaryView>
    /** 审查 FIX-05：批量返回一组任务的未解决停止风险摘要（项目与全局看板共用，避免逐卡请求）。 */
    stopSummaries(taskIds: string[]): Promise<TaskStopSummaryView[]>
    /** 宿主按当前候选及其 Run 产物清单批量计算检查状态，看板不依赖详情页 Run 缓存。 */
    candidateCheckSummaries(taskIds: string[]): Promise<TaskCandidateCheckSummaryView[]>
    /** D5-D：批量只读看板摘要（依赖计数、首要原因、输入端口、质检计数；不写库）。 */
    boardSummaries(projectId: string, taskIds: string[]): Promise<TaskBoardSummaryView[]>
    /** D5-D：任务工作上下文（上下游、输入版本、质检与可用动作）。 */
    workContext(projectId: string, taskId: string, runId?: string | null): Promise<TaskWorkContextView | null>
    /** D5-D：只从成功回执投影的计划变更历史；旧记录标「历史未记录」。 */
    planChangeHistory(projectId: string, options?: { taskId?: string | null; planId?: string | null }): Promise<PlanPatchHistoryEntryView[]>
    /** D5-D：任务时间线（消息 + 系统记录，按时间与 sourceKey 稳定排序）。 */
    timeline(projectId: string, taskId: string, options?: { filter?: TaskTimelineFilter; cursor?: string | null; limit?: number }): Promise<TaskTimelinePageView>
    /** D5-D：当前工作交接与历史；只读事实重建，零模型调用。 */
    handoff(projectId: string, taskId: string): Promise<TaskHandoffResultView>
    /**
     * 05D D4：工作流任务详情的只读状态视图（当前修订、分母、成功 / 阻塞、回执未知数、
     * 候选与版本、当前可执行动作）。任务不是工作流任务或还没有运行时返回 null。
     */
    workflowStatus(taskId: string): Promise<WorkflowTaskStatusView | null>
    /**
     * 05D D4：工作流任务详情上的受控动作。宿主按任务归属取项目身份并按同一批规则
     * 再校验一遍；宿主拒绝时返回原样原因（界面如实提示），不抛裸异常。
     */
    workflowAction(input: WorkflowTaskActionInput): Promise<Record<string, unknown>>
  }
  team: {
    members(projectId: string): Promise<TeamMemberView[]>
    list(input: {
      projectId: string
      taskId?: string | null
      cursor?: string | null
      beforeSeq?: number | null
      latest?: boolean
      limit?: number
    }): Promise<TeamPage>
    delegationOverview(
      input: import('./team-contracts').BoardDelegationOverviewInput
    ): Promise<import('./team-contracts').BoardDelegationOverviewResult>
    promoteDelegationToTask(
      input: import('./contracts').PromoteDelegationToTaskInput
    ): Promise<import('./contracts').PromoteDelegationToTaskResult>
    send(input: TeamSend): Promise<import('./team-contracts').TeamSendResponse>
    /** 项目群用户输入队列（宿主权威，不持久化） */
    listQueuedInputs(projectId: string): Promise<import('./chat/input-queue').InputQueueView>
    /** 取消一项仍在排队的输入；已经在途的项取消不了 */
    cancelQueuedInput(projectId: string, queueItemId: string): Promise<boolean>
    changes(projectId: string, afterChangeSeq?: number, limit?: number): Promise<TeamChangeView[]>
    incremental(projectId: string, afterChangeSeq?: number, limit?: number): Promise<TeamIncrementalPage>
    publishReference(input: TeamPublishReferenceInput): Promise<TeamReceipt>
    deliveries(input: {
      projectId: string
      memberId?: string
      messageId?: string
      contextKey?: string
      states?: TeamDeliveryState[]
    }): Promise<TeamDeliveryView[]>
    pumpDeliveries(projectId?: string): Promise<{
      processedIds: string[]
      deferredIds: string[]
      blockedIds: string[]
      cancelledIds: string[]
      uncertainIds: string[]
      skippedCount: number
    }>
    recoverDeliveries(projectId?: string): Promise<{
      requeuedIds: string[]
      uncertainIds: string[]
      finalizedIds: string[]
    }>
    reconcileDelivery(input: {
      deliveryId: string
      outcome: 'processed' | 'retry' | 'failed' | 'cancelled'
      turnRef?: string
      replyText?: string
      reasonCode?: string
      lastError?: string
    }): Promise<TeamDeliveryView>
    managerPending(projectId: string): Promise<TeamMessageView[]>
    messageMemberReceipts(input: { projectId: string; messageId: string }): Promise<MemberRouteReceipt[]>
    group(input: { projectId: string }): Promise<import('./team-contracts').ProjectGroup>
    editGroup(input: import('./team-contracts').GroupEdit): Promise<import('./team-contracts').ProjectGroup>
    inviteMember(input: Record<string, unknown>): Promise<Record<string, unknown>>
    deactivateMember(input: Record<string, unknown>): Promise<Record<string, unknown>>
    getMemorySettings(projectId: string): Promise<TeamMemorySettingsView>
    updateMemorySettings(input: {
      projectId: string
      workMemoryEnabled?: boolean
      settings?: Partial<TeamMemorySettings>
    }): Promise<TeamMemorySettingsView>
    onChanged(listener: (hint: TeamChangedHint) => void): () => void
  }
  member: {
    list(projectId: string): Promise<MemberSummary[]>
    getDetail(input: { projectId: string; memberId: string }): Promise<MemberProfileDetail | null>
    saveProfile(input: SaveMemberProfileInput): Promise<MemberProfileDetail>
    saveRuntimePreference(input: SaveMemberRuntimePreferenceInput): Promise<MemberProfileDetail>
  }
  executor: {
    capabilities(): Promise<ExecutorCapability[]>
  }
  runtimes: {
    /** 不传或 force 为 false 时可用缓存；force: true 重新探测 */
    detect(options?: { force?: boolean }): Promise<RuntimeInfo[]>
    /** 不带项目：全局默认。带项目：该项目实际生效的绑定，每份带来源标记 */
    getBindings(projectId?: string): Promise<RuntimeBinding[]>
    /** 入参带 projectId 时写入该项目的覆盖，否则改全局默认 */
    setBinding(input: SetRuntimeBindingInput): Promise<RuntimeBinding>
    /** 删除某项目的覆盖，回到沿用全局默认，返回删除后生效的绑定 */
    clearProjectBinding(projectId: string, agentRole: AgentRole): Promise<RuntimeBinding>
    setupList(options?: { refresh?: boolean }): Promise<RuntimeSetupView[]>
    getSetup(runtimeId: RuntimeProviderId, modelOverride?: string): Promise<RuntimeSetupView>
    refreshSetup(input?: { runtimeId?: RuntimeProviderId; forceShell?: boolean }): Promise<RuntimeSetupView[]>
    setBinaryPath(input: { runtimeId: RuntimeProviderId; binaryPath: string | null }): Promise<RuntimeSetupView>
    prepareInstall(runtimeId: RuntimeProviderId): Promise<RuntimeInstallPlan>
    startInstall(input: { planId: string; planHash: string }): Promise<RuntimeInstallState>
    cancelInstall(operationId: string): Promise<RuntimeInstallState>
    getInstallState(operationId: string): Promise<RuntimeInstallState>
    getInstallLogs(operationId: string): Promise<RuntimeInstallLogs>
    verify(runtimeId: RuntimeProviderId, level: 'binary' | 'auth' | 'protocol'): Promise<RuntimeSetupView>
    runRealProbe(runtimeId: RuntimeProviderId, modelOverride?: string): Promise<RuntimeSetupView>
    authPrepare(runtimeId: RuntimeProviderId): Promise<RuntimeAuthState>
    authRespond(input: { operationId: string; response: string }): Promise<RuntimeAuthState>
    authVerify(runtimeId: RuntimeProviderId): Promise<RuntimeAuthState>
    authCancel(operationId: string): Promise<RuntimeAuthState>
    getOnboarding(): Promise<RuntimeOnboardingState>
    startOnboarding(input: RuntimeOnboardingStartInput): Promise<RuntimeOnboardingState>
    skipOnboarding(projectId: string): Promise<RuntimeOnboardingState>
    resumeOnboarding(projectId: string): Promise<RuntimeOnboardingState>
    completeOnboarding(input: { projectId: string; runtimeId: RuntimeProviderId }): Promise<RuntimeOnboardingState>
    checkEnvReadiness(): Promise<import('./env-readiness').EnvReadinessReport>
  }
  sprints: {
    list(projectId: string): Promise<Sprint[]>
    create(input: CreateSprintInput): Promise<Sprint>
    close(input: CloseSprintInput): Promise<{ snapshot: SprintSnapshot; nextSprint: Sprint | null }>
    snapshots(projectId: string): Promise<SprintSnapshot[]>
  }
  publish: {
    list(projectId: string, taskId?: string): Promise<PublishRecord[]>
    requestApproval(taskId: string, actor?: string): Promise<Approval>
    register(input: RegisterPublishInput): Promise<{ record: PublishRecord; deduplicated: boolean }>
    configureTarget(input: import('./contracts').ConfigurePublishTargetInput): Promise<import('./contracts').PublishTargetConfig>
    setCredential(accountTrackId: string, secret: string): Promise<{ configured: boolean }>
    hasCredential(accountTrackId: string): Promise<boolean>
    getTarget(accountTrackId: string): Promise<import('./contracts').PublishTargetConfig | null>
    execute(input: import('./contracts').ExecuteControlledPublishInput): Promise<{
      operation: import('./contracts').ExternalEffectOperation
      record: PublishRecord | null
    }>
    reconcile(input: import('./contracts').ReconcilePublishOperationInput): Promise<{
      operation: import('./contracts').ExternalEffectOperation
      record: PublishRecord | null
    }>
    listOperations(taskId: string): Promise<import('./contracts').ExternalEffectOperation[]>
  }
  workbench: {
    summary(projectId: string): Promise<WorkbenchSummary>
  }
  /** R4 M6-A 工单总览 / 详情（只读）；只按 projectId / orderId 归属读取，不跨项目。 */
  workOrders: {
    /** 项目内工单总览（生命周期、评估结果、覆盖缺口、待决策/风险线索）。 */
    list(projectId: string): Promise<WorkOrderOverviewItem[]>
    /** 同一张工单的详情：原始承诺、版本、逐条件状态、证据来源、任务链接、覆盖与验收状态。 */
    detail(projectId: string, orderId: string): Promise<WorkOrderDetailView>
    /** R4 M6-D：逐条件评估结果 + 证据列表 + 签收 / 争议状态的验收读取（只读）。 */
    acceptance(projectId: string, orderId: string): Promise<WorkOrderAcceptanceView>
    /** R4 M6-D：按当前基线提交 / 更新一条证据（宿主校验基线、修订、归属并重新评估）。 */
    submitEvidence(input: WorkOrderSubmitEvidenceRequest): Promise<WorkOrderSubmitEvidenceResult>
    /** R4 M6-B CEO 写操作：确认待确认提案（requestId 幂等；需 expectedRevision）。 */
    confirm(input: WorkOrderConfirmRequest): Promise<WorkOrderConfirmResult>
    /** R4 M6-B CEO 写操作：签收结案（achieved 需权限/成本核对；按实际结果需 reason）。 */
    close(input: WorkOrderCloseRequest): Promise<WorkOrderCloseResult>
    /** R4 M6-B CEO 写操作：生命周期（发起验收 / 暂停 / 恢复 / 取消 / 重新开启 / 退回补做）。 */
    transition(input: WorkOrderTransitionRequest): Promise<WorkOrderTransitionResult>
    /** R4 M6-B：解除 open 阻塞（引用处理证据 / 任务 / 覆盖，由宿主重算验证）。 */
    resolveBlocker(input: WorkOrderResolveBlockerRequest): Promise<WorkOrderResolveBlockerResult>
    /** 将任务显式关联到已确认工单当前基线，并补建符合条件的正式产物共享授权。 */
    linkTask(input: WorkOrderLinkTaskRequest): Promise<WorkOrderLinkTaskResult>
    /** R4 M6-C：CEO 统一收件箱（只读聚合，按最晚介入时间排序）。 */
    inbox(projectId: string): Promise<CeoInboxView>
    /** R4 M6-C：只写 app_settings 的已读时间，不改变 unresolved。 */
    markInboxRead(input: CeoInboxMarkReadRequest): Promise<CeoInboxView>
  }
  needsYou: {
    getState(): Promise<{ readMap: Record<string, string>; mutedProjectIds: string[] }>
    markRead(itemKeys: string[]): Promise<{ readMap: Record<string, string>; mutedProjectIds: string[] }>
    setProjectMute(projectId: string, muted: boolean): Promise<{ readMap: Record<string, string>; mutedProjectIds: string[] }>
  }
  memoryUpkeep: {
    preview(projectId: string): Promise<unknown>
    apply(projectId: string): Promise<unknown>
    undo(projectId: string): Promise<unknown>
    lookAround(projectId: string): Promise<unknown>
  }
  approvals: {
    list(projectId?: string): Promise<Approval[]>
    resolve(
      approvalId: string,
      status: 'approved' | 'rejected' | 'invalidated' | 'resolved',
      note?: string,
      /** 05D D4：工作流审批卡上人选的动作（停靠点给出的动作之一）；其它种类的审批卡不传。 */
      action?: string
    ): Promise<Approval>
  }
  guardrails: {
    check(input: GuardrailCheckInput): Promise<GuardrailDecision>
  }
  audit: {
    list(projectId?: string, limit?: number, taskId?: string): Promise<AuditLog[]>
  }
  skills: {
    list(): Promise<SkillMeta[]>
  }
  tools: {
    list(): Promise<ToolSpec[]>
  }
  coordinator: {
    plan(projectId: string, prompt: string): Promise<{ reply: string; createdTasks: Task[] }>
    preview(projectId: string, prompt: string, scope?: PlanScope): Promise<PlanPreview>
    confirm(input: ConfirmPlanInput): Promise<ConfirmPlanResult>
    /** 计划卡片的宿主真值：确认记录 / 未确认快照 / 过期替代 / 缺失快照（旧卡） */
    previewState(projectId: string, previewToken: string): Promise<PlanPreviewState | null>
    /** 确认已成功但调度失败时只重试启动工作流，不重复创建任务 */
    retryDispatch(projectId: string, previewToken: string): Promise<PlanPreviewState>
  }
  bot: {
    send(
      projectId: string,
      text: string,
      clientRequestId: string,
      quotedMessageRef?: QuotedMessageRef | null
    ): Promise<BotSendResponse>
    act(projectId: string, messageId: string, actionId: string, note?: string): Promise<BotMessage[]>
    /** 「基于原需求重新生成」：用卡片里的原话重新走预览，不自动确认 */
    regeneratePlan(projectId: string, prompt: string): Promise<BotMessage[]>
    listMessages(projectId: string, limit?: number): Promise<BotMessage[]>
    status(projectId: string): Promise<BotStatus>
    pause(projectId: string): Promise<BotStatus>
    /** 项目 Bot 的介绍；第一次读取时写入默认值 */
    getProfile(projectId: string): Promise<BotProfile>
    updateProfile(input: UpdateBotProfileInput): Promise<BotProfile>
    /** 群聊用户输入队列（宿主权威，不持久化） */
    listQueuedInputs(projectId: string): Promise<import('./chat/input-queue').InputQueueView>
    /** 取消一项仍在排队的输入；已经在途的项取消不了 */
    cancelQueuedInput(projectId: string, queueItemId: string): Promise<boolean>
  }
  conversation: {
    read(input: {
      conversation: ConversationRef
      options?: ConversationReadOptions
    }): Promise<ConversationPageResult>
  }
  agentSession: {
    open(input: OpenAgentSessionInput): Promise<AgentSession>
    openMemberContext(input: OpenMemberContextSessionInput): Promise<MemberContextSessionView>
    send(
      sessionId: string,
      text: string,
      options: {
        clientRequestId: string
        expectedProjectId?: string
        expectedMemberId?: string | null
        direct?: boolean
        timeoutMs?: number
        outputSchema?: Record<string, unknown>
        phase?: AgentSessionPhase
        quotedMessageRef?: QuotedMessageRef | null
      }
    ): Promise<AgentSessionSendResponse>
    /** 取消这条会话当前正在运行的根回合；没有活动回合或驱动不支持（zcode）时返回 false；不关闭会话 */
    cancelTurn(sessionId: string): Promise<boolean>
    answerPermission(
      sessionId: string,
      requestId: number | string,
      optionId: string | null
    ): Promise<{ answered: boolean }>
    close(sessionId: string): Promise<void>
    list(projectId: string): Promise<AgentSession[]>
    events(sessionId: string, afterSeq?: number): Promise<AgentSessionEvent[]>
    /** 会话列表（带标题、消息条数）；surface 默认 panel，面板不看 Bot 的对话回合 */
    summaries(projectId: string, surface?: AgentSessionSurface): Promise<AgentSessionSummary[]>
    /** 续接一个已结束的会话：记录改回 active，并按原生会话 id 把进程拉起来 */
    resume(sessionId: string): Promise<AgentSession>
    /** 删除一条会话和它的对话记录；回合进行中的会话拒绝删除 */
    remove(sessionId: string): Promise<void>
    /** CEO 修改会话标题，titleSource 记为 user */
    rename(sessionId: string, title: string): Promise<AgentSession>
    /** 面板输入队列（宿主权威，不持久化）：会话当前仍在排队的用户输入 */
    listQueuedInputs(sessionId: string): Promise<import('./chat/input-queue').InputQueueView>
    /** 取消一项仍在排队的输入；已经在途的回合走 cancelTurn */
    cancelQueuedInput(sessionId: string, queueItemId: string): Promise<boolean>
    /** 非阻塞入队：立即返回排队回执，这条回合的结果与失败由事件流与队列视图体现 */
    enqueueInput(
      sessionId: string,
      text: string,
      options: { clientRequestId: string; quotedMessageRef?: QuotedMessageRef | null; replyToId?: string | null }
    ): Promise<import('./chat/input-queue').QueuedInputReceipt>
    /** 运行时当前可选的模型：能自己列出模型的运行时给实测列表，否则回退静态目录 */
    listRuntimeModels(
      runtimeId: import('./contracts').RuntimeProviderId,
      options?: { force?: boolean }
    ): Promise<import('./runtime-models').RuntimeModelListView>
    /** 订阅会话事件；返回取消订阅函数 */
    onEvent(listener: (record: AgentSessionEventRecord) => void): () => void
    /** 订阅驱动报告的阶段变化（不落库）；返回取消订阅函数 */
    onStatus(listener: (record: AgentSessionStatusRecord) => void): () => void
    listAssociations(projectId: string): Promise<import('./session-associations').SessionAssociationView[]>
    createAssociation(input: import('./session-associations').CreateSessionAssociationInput): Promise<import('./session-associations').SessionAssociationView>
    revokeAssociation(projectId: string, associationId: string): Promise<import('./session-associations').SessionAssociationView>
    readAssociation(projectId: string, associationId: string): Promise<import('./session-associations').SessionAssociationReadView | null>
    exportAssociations(projectId: string): Promise<string>
  }
  okr: {
    overview(projectId: string): Promise<OkrOverview>
    /** 用一份草案直接开启新周期（CEO 自己写 OKR，或采用复盘里的下一周期草案） */
    setObjective(projectId: string, draft: OkrDraft): Promise<Objective>
    recordMetric(input: RecordMetricInput): Promise<MetricSnapshot>
    /** 立即按当前数据重新评分，返回本次每条 KR 的评分 */
    evaluate(objectiveId: string): Promise<KrEvaluation[]>
    updateKeyResult(input: UpdateKeyResultInput): Promise<KeyResult>
    /** 结束周期：出期末评分和复盘，Bot 会在对话里发出复盘卡片 */
    closeCycle(objectiveId: string): Promise<Retrospective>
  }
  utility: {
    health(): Promise<{ ok: boolean; pid: number; dbPath: string; skillsCount: number }>
  }
  browser: {
    attach(accountTrackId: string, bounds: BrowserBounds, initialUrl?: string): Promise<BrowserViewState>
    hide(): Promise<void>
    resize(bounds: BrowserBounds): Promise<void>
    navigate(accountTrackId: string, url: string): Promise<BrowserViewState>
    goBack(accountTrackId: string): Promise<void>
    reload(accountTrackId: string): Promise<void>
    getState(accountTrackId: string): Promise<BrowserViewState | null>
    captureScreenshot(accountTrackId: string): Promise<string | null>
    verifyProxy(accountTrackId: string): Promise<BrowserViewState | null>
    onStateChange(listener: (state: BrowserViewState) => void): () => void
  }
  dialog: {
    pickFiles(options?: FilePickerOptions): Promise<string[]>
  }
  shell: {
    openPath(targetPath: string, revealInFolder?: boolean): Promise<void>
  }
  secrets: {
    set(key: string, plaintext: string): Promise<void>
    has(key: string): Promise<boolean>
    delete(key: string): Promise<void>
    listKeys(): Promise<string[]>
  }
  dsh: {
    getProviderConfig(): Promise<DshProviderConfig>
    updateProviderConfig(input: { baseUrl: string; capabilities?: DshModelCapabilities }): Promise<DshProviderConfig>
  }
  window?: {
    minimize(): Promise<void>
    toggleMaximize(): Promise<WindowChromeState>
    close(): Promise<void>
    getState(): Promise<WindowChromeState>
    onStateChange(listener: (state: WindowChromeState) => void): () => void
  }
}
