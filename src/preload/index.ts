import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AccountStage,
  AgentRole,
  AgentSessionEventRecord,
  AgentSessionPhase,
  AgentSessionStatusRecord,
  AgentSessionSurface,
  AnalyzeBenchmarkInput,
  OpenAgentSessionInput,
  AppSettings,
  BrowserBounds,
  BrowserViewState,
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
  PlanScope,
  ProjectMemoryAddInput,
  ProjectMemoryUpdateInput,
  ProjectMemoryReconfirmInput,
  RecordMetricInput,
  RegisterPublishInput,
  ReviewTaskInput,
  ContentPackageInput,
  RunReplicationInput,
  RuntimeProviderId,
  SetRuntimeBindingInput,
  StoryboardBlueprint,
  TaskStatus,
  TransitionTaskInput,
  UpdateBotProfileInput,
  UpdateKeyResultInput,
  UpdateTaskInput
} from '@shared/contracts'
import {
  IPC_CHANNELS,
  type AdeRendererApi,
  type FilePickerOptions,
  type UtilityStatusEvent,
  type WindowChromeState
} from '@shared/ipc'
import type {
  BrowserSourceApproveInput,
  BrowserSourceCandidateInput,
  BrowserSourceRejectInput,
  BrowserSourceRevokeInput
} from '@shared/browser-source-authorization'
import type {
  WorkOrderCloseRequest,
  WorkOrderConfirmRequest,
  WorkOrderLinkTaskRequest,
  WorkOrderResolveBlockerRequest,
  WorkOrderTransitionRequest
} from '@shared/work-order-action-contracts'
import type { CeoInboxMarkReadRequest } from '@shared/work-order-inbox-contracts'
import type { WorkOrderSubmitEvidenceRequest } from '@shared/work-order-evidence-contracts'
import type { WorkflowTaskActionInput } from '@shared/workflow-view-contracts'
import type { TeamChangedHint, TeamDeliveryState, TeamPublishReferenceInput, TeamSend, TaskTimelineFilter } from '@shared/team-contracts'
import type {
  ApproveLearningCandidateInput,
  CollectLearningCandidatesInput,
  RejectLearningCandidateInput,
  RevokeLearningCandidateInput,
  SetLearningPolicyVersionInput
} from '@shared/organization-learning-contracts'

const api: AdeRendererApi = {
  onUtilityStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, status: UtilityStatusEvent) => listener(status)
    ipcRenderer.on(IPC_CHANNELS.EVENT_UTILITY_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_UTILITY_STATUS, handler)
  },
  projects: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECTS_LIST),
    listCosts: (projectId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COSTS_LIST, { projectId }),
    recordCost: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COSTS_RECORD, input),
    listReservations: (projectId, filter) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COSTS_RESERVATIONS_LIST, { projectId, filter }),
    releaseReservation: (reservationId, reason, options) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE, {
        reservationId, reason, confirmNotCharged: options?.confirmNotCharged === true
      }),
    settleReservation: (reservationId, amountUsd, reason) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COSTS_RESERVATION_SETTLE, { reservationId, amountUsd, reason }),
    getNightShift: projectId=>ipcRenderer.invoke(IPC_CHANNELS.PROJECT_NIGHT_SHIFT_GET,{projectId}),
    saveNightShift: input=>ipcRenderer.invoke(IPC_CHANNELS.PROJECT_NIGHT_SHIFT_SAVE,input),
    getManagerEnabled: (projectId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_MANAGER_ENABLED_GET, { projectId }),
    setManagerEnabled: (projectId, enabled) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_MANAGER_ENABLED_SET, { projectId, enabled }),
    getOrchestratorConfig: (projectId) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_GET, { projectId }),
    updateOrchestratorConfig: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_UPDATE, input),
    resetOrchestratorConfig: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_RESET, input),
    listBlockedManagerEvents: (projectId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_BLOCKED, { projectId }),
    retryManagerEvent: (projectId, eventId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY, { projectId, eventId }),
    getCostAuthorization: (projectId) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_GET, { projectId }),
    confirmCostAuthorization: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM, input),
    revokeCostAuthorization: (projectId, reason) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_REVOKE, { projectId, reason }),
    getRuntimeFallbackChain: (projectId) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_GET, { projectId }),
    setRuntimeFallbackChain: (projectId, chain) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_SET, { projectId, chain }),
    setProductionBudget: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECTS_SET_PRODUCTION_BUDGET, input),
    create: (input: CreateProjectInput) => ipcRenderer.invoke(IPC_CHANNELS.PROJECTS_CREATE, input),
    setDirectory: (projectId: string, directory: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECTS_SET_DIRECTORY, { projectId, directory }),
    getFeatureMap: (projectId: string, query?: unknown) =>
      ipcRenderer.invoke(IPC_CHANNELS.PROJECTS_GET_FEATURE_MAP, { projectId, query })
  },

  browserSources: {
    list: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, { projectId }),
    listCandidates: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST, { projectId }),
    submitCandidate: (input: BrowserSourceCandidateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, input),
    approve: (input: BrowserSourceApproveInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, input),
    reject: (input: BrowserSourceRejectInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REJECT, input),
    revoke: (input: BrowserSourceRevokeInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE, input)
  },

  memory: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LIST, { projectId }),
    add: (input: ProjectMemoryAddInput) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_ADD, input),
    update: (input: ProjectMemoryUpdateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPDATE, input),
    remove: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_REMOVE, { id }),
    reconfirm: (input: ProjectMemoryReconfirmInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_RECONFIRM, input),
    listLearningCandidates: (input: { projectId: string; includeDecided?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_LIST, {
        projectId: input.projectId,
        ...(input.includeDecided !== undefined ? { includeDecided: input.includeDecided } : {})
      }),
    collectLearningCandidates: (input: CollectLearningCandidatesInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
        projectId: input.projectId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.reviewInstanceId !== undefined ? { reviewInstanceId: input.reviewInstanceId } : {}),
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {})
      }),
    approveLearningCandidate: (input: ApproveLearningCandidateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
        projectId: input.projectId,
        candidateId: input.candidateId,
        expectedRevision: input.expectedRevision,
        expectedInputHash: input.expectedInputHash,
        note: input.note,
        ...(input.editedLesson !== undefined ? { editedLesson: input.editedLesson } : {})
      }),
    rejectLearningCandidate: (input: RejectLearningCandidateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_REJECT, {
        projectId: input.projectId,
        candidateId: input.candidateId,
        expectedRevision: input.expectedRevision,
        expectedInputHash: input.expectedInputHash,
        reason: input.reason
      }),
    revokeLearningCandidate: (input: RevokeLearningCandidateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
        projectId: input.projectId,
        candidateId: input.candidateId,
        expectedRevision: input.expectedRevision,
        expectedInputHash: input.expectedInputHash,
        reason: input.reason
      }),
    setLearningPolicyVersion: (input: SetLearningPolicyVersionInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET, {
        projectId: input.projectId,
        policyVersion: input.policyVersion,
        expectedPolicyVersion: input.expectedPolicyVersion,
        reason: input.reason
      })
  },

  settings: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
    update: (patch: Partial<AppSettings>) =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_UPDATE, patch)
  },

  skus: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.SKUS_LIST, { projectId }),
    create: (input: CreateSkuInput) => ipcRenderer.invoke(IPC_CHANNELS.SKUS_CREATE, input)
  },

  assets: {
    list: (projectId: string, skuId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ASSETS_LIST, { projectId, skuId }),
    import: (input: ImportAssetInput) => ipcRenderer.invoke(IPC_CHANNELS.ASSETS_IMPORT, input),
    saveMessageDraft: (input: import('../shared/contracts').SaveMessageDraftInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.ASSETS_SAVE_MESSAGE_DRAFT, input)
  },

  benchmarks: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.BENCHMARKS_LIST, { projectId }),
    analyze: (input: AnalyzeBenchmarkInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BENCHMARKS_ANALYZE, input),
    updateBlueprint: (benchmarkId: string, blueprint: StoryboardBlueprint) =>
      ipcRenderer.invoke(IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT, { benchmarkId, blueprint })
  },

  replication: {
    run: (input: RunReplicationInput) => ipcRenderer.invoke(IPC_CHANNELS.REPLICATION_RUN, input)
  },

  accounts: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_LIST, { projectId }),
    create: (input: CreateAccountTrackInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_CREATE, input),
    updateStage: (accountId: string, stage: AccountStage, note?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_UPDATE_STAGE, { accountId, stage, note }),
    updateProxy: (accountId: string, proxyUrl: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY, { accountId, proxyUrl })
  },

  tasks: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_LIST, { projectId }),
    create: (input: CreateTaskInput) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_CREATE, input),
    update: (input: UpdateTaskInput) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_UPDATE, input),
    updateStatus: (taskId: string, status: TaskStatus, summary?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_UPDATE_STATUS, { taskId, status, summary }),
    transition: (input: TransitionTaskInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_TRANSITION, input),
    readContentPackage: (assetId: string) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_READ_CONTENT_PACKAGE, assetId),
    assembleContentPackage: (input: ContentPackageInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_ASSEMBLE_CONTENT_PACKAGE, input),
    assembleArticlePackage: (input: import('../shared/contracts').ArticlePackageInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_ASSEMBLE_ARTICLE_PACKAGE, input),
    review: (input: ReviewTaskInput) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_REVIEW, input),
    submitCandidate: (input: import('../shared/contracts').SubmitTaskCandidateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_SUBMIT_CANDIDATE, input),
    runExecutor: (taskId: string, options?: { retryOfRunId?: string; triggeredBy?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_RUN_EXECUTOR, {
        taskId,
        retryOfRunId: options?.retryOfRunId,
        triggeredBy: options?.triggeredBy
      }),
    cancelRun: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_CANCEL_RUN, { runId }),
    reconcileStop: (taskId: string, reason: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_RECONCILE_STOP, { taskId, reason }),
    getRunLog: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_GET_RUN_LOG, { runId }),
    listRuns: (taskId: string) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_LIST_RUNS, { taskId }),
    collaborationSummary: (taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_COLLABORATION_SUMMARY, { taskId }),
    stopSummaries: (taskIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_STOP_SUMMARIES, { taskIds }),
    candidateCheckSummaries: (taskIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_CANDIDATE_CHECK_SUMMARIES, { taskIds }),
    boardSummaries: (projectId: string, taskIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_BOARD_SUMMARIES, { projectId, taskIds }),
    workContext: (projectId: string, taskId: string, runId?: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_WORK_CONTEXT, { projectId, taskId, runId }),
    planChangeHistory: (projectId: string, options?: { taskId?: string | null; planId?: string | null }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_PLAN_CHANGE_HISTORY, { projectId, ...options }),
    timeline: (projectId: string, taskId: string, options?: { filter?: TaskTimelineFilter; cursor?: string | null; limit?: number }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_TIMELINE, { projectId, taskId, ...options }),
    handoff: (projectId: string, taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_HANDOFF, { projectId, taskId }),
    // 05D D4：工作流任务详情的只读状态视图与受控动作（宿主按任务归属再校验一遍）
    workflowStatus: (taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_WORKFLOW_STATUS, { taskId }),
    workflowAction: (input: WorkflowTaskActionInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, input)
  },

  team: {
    members: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMBERS, { projectId }),
    list: (input: {
      projectId: string
      taskId?: string | null
      cursor?: string | null
      beforeSeq?: number | null
      latest?: boolean
      limit?: number
    }) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_LIST, input),
    delegationOverview: (
      input: import('../shared/team-contracts').BoardDelegationOverviewInput
    ) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_DELEGATION_OVERVIEW, input),
    promoteDelegationToTask: (
      input: import('../shared/contracts').PromoteDelegationToTaskInput
    ) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_PROMOTE_DELEGATION_TO_TASK, input),
    send: (input: TeamSend) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_SEND, input),
    listQueuedInputs: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_QUEUE_LIST, { projectId }),
    cancelQueuedInput: (projectId: string, queueItemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_QUEUE_CANCEL, { projectId, queueItemId }),
    changes: (projectId: string, afterChangeSeq?: number, limit?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_CHANGES, { projectId, afterChangeSeq, limit }),
    incremental: (projectId: string, afterChangeSeq?: number, limit?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_INCREMENTAL, { projectId, afterChangeSeq, limit }),
    publishReference: (input: TeamPublishReferenceInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_PUBLISH_REFERENCE, input),
    deliveries: (input: { projectId: string; memberId?: string; messageId?: string; contextKey?: string; states?: TeamDeliveryState[] }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_DELIVERIES, input),
    pumpDeliveries: (projectId?: string) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_DELIVERIES_PUMP, { projectId }),
    recoverDeliveries: (projectId?: string) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_DELIVERIES_RECOVER, { projectId }),
    reconcileDelivery: (input: {
      deliveryId: string
      outcome: 'processed' | 'retry' | 'failed' | 'cancelled'
      turnRef?: string
      replyText?: string
      reasonCode?: string
      lastError?: string
    }) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_DELIVERY_RECONCILE, input),
    managerPending: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMBER_PENDING, { projectId }),
    messageMemberReceipts: (input: { projectId: string; messageId: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_MESSAGE_MEMBER_RECEIPTS, input),
    group: (input: { projectId: string }) => ipcRenderer.invoke(IPC_CHANNELS.GROUP_READ, input),
    editGroup: (input: import('../shared/team-contracts').GroupEdit) => ipcRenderer.invoke(IPC_CHANNELS.GROUP_EDIT, input),
    inviteMember: (input: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMBER_INVITE, input),
    deactivateMember: (input: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMBER_DEACTIVATE, input),
    getMemorySettings: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMORY_SETTINGS_GET, { projectId }),
    updateMemorySettings: (input: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC_CHANNELS.TEAM_MEMORY_SETTINGS_UPDATE, input),
    onChanged: (listener: (hint: TeamChangedHint) => void) => {
      const handler = (_event: IpcRendererEvent, hint: TeamChangedHint): void => listener(hint)
      ipcRenderer.on(IPC_CHANNELS.TEAM_CHANGED, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.TEAM_CHANGED, handler)
      }
    }
  },

  member: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMBER_PROFILE_LIST, { projectId }),
    getDetail: (input: { projectId: string; memberId: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMBER_PROFILE_GET, input),
    saveProfile: (input: import('../shared/member-contracts').SaveMemberProfileInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMBER_PROFILE_SAVE, input),
    saveRuntimePreference: (input: import('../shared/member-contracts').SaveMemberRuntimePreferenceInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMBER_RUNTIME_SAVE, input)
  },

  executor: {
    capabilities: () => ipcRenderer.invoke(IPC_CHANNELS.EXECUTOR_CAPABILITIES)
  },

  runtimes: {
    detect: (options?: { force?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_DETECT, options),
    getBindings: (projectId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_GET_BINDINGS, projectId ? { projectId } : undefined),
    setBinding: (input: SetRuntimeBindingInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SET_BINDING, input),
    clearProjectBinding: (projectId: string, agentRole: AgentRole) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_CLEAR_PROJECT_BINDING, { projectId, agentRole }),
    setupList: (options?: { refresh?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_LIST, options),
    getSetup: (runtimeId: RuntimeProviderId, modelOverride?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_GET, { runtimeId, ...(modelOverride ? { modelOverride } : {}) }),
    refreshSetup: (input?: { runtimeId?: RuntimeProviderId; forceShell?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_REFRESH, input),
    checkEnvReadiness: () =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_CHECK_ENV_READINESS),
    setBinaryPath: (input: { runtimeId: RuntimeProviderId; binaryPath: string | null }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_SET_BINARY_PATH, input),
    prepareInstall: (runtimeId: RuntimeProviderId) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_PREPARE_INSTALL, { runtimeId }),
    startInstall: (input: { planId: string; planHash: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_START_INSTALL, input),
    cancelInstall: (operationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_CANCEL_INSTALL, { operationId }),
    getInstallState: (operationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_STATE, { operationId }),
    getInstallLogs: (operationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_LOGS, { operationId }),
    verify: (runtimeId: RuntimeProviderId, level: 'binary' | 'auth' | 'protocol') =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_VERIFY, { runtimeId, level }),
    runRealProbe: (runtimeId: RuntimeProviderId, modelOverride?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_REAL_PROBE, { runtimeId, approved: true, ...(modelOverride !== undefined ? { modelOverride } : {}) }),
    authPrepare: (runtimeId: RuntimeProviderId) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_AUTH_PREPARE, { runtimeId }),
    authRespond: (input: { operationId: string; response: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_AUTH_RESPOND, input),
    authVerify: (runtimeId: RuntimeProviderId) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_AUTH_VERIFY, { runtimeId }),
    authCancel: (operationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_SETUP_AUTH_CANCEL, { operationId }),
    getOnboarding: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_ONBOARDING_GET),
    startOnboarding: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_ONBOARDING_START, input),
    skipOnboarding: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_ONBOARDING_SKIP, { projectId }),
    resumeOnboarding: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_ONBOARDING_RESUME, { projectId }),
    completeOnboarding: (input: { projectId: string; runtimeId: RuntimeProviderId }) =>
      ipcRenderer.invoke(IPC_CHANNELS.RUNTIMES_ONBOARDING_COMPLETE, input)
  },

  sprints: {
    list: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.SPRINTS_LIST, { projectId }),
    create: (input: CreateSprintInput) => ipcRenderer.invoke(IPC_CHANNELS.SPRINTS_CREATE, input),
    close: (input: CloseSprintInput) => ipcRenderer.invoke(IPC_CHANNELS.SPRINTS_CLOSE, input),
    snapshots: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SPRINTS_SNAPSHOTS, { projectId })
  },

  publish: {
    list: (projectId: string, taskId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_LIST, { projectId, taskId }),
    requestApproval: (taskId: string, actor?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL, { taskId, actor }),
    register: (input: RegisterPublishInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_REGISTER, input),
    configureTarget: (input: import('../shared/contracts').ConfigurePublishTargetInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_CONFIGURE_TARGET, input),
    setCredential: (accountTrackId: string, secret: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_SET_CREDENTIAL, { accountTrackId, secret }),
    hasCredential: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_HAS_CREDENTIAL, { accountTrackId }),
    getTarget: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_GET_TARGET, { accountTrackId }),
    execute: (input: import('../shared/contracts').ExecuteControlledPublishInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_EXECUTE, input),
    reconcile: (input: import('../shared/contracts').ReconcilePublishOperationInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_RECONCILE, input),
    listOperations: (taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PUBLISH_LIST_OPERATIONS, { taskId })
  },

  workbench: {
    summary: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORKBENCH_SUMMARY, { projectId })
  },

  workOrders: {
    list: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_LIST, { projectId }),
    detail: (projectId: string, orderId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_DETAIL, { projectId, orderId }),
    acceptance: (projectId: string, orderId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_ACCEPTANCE, { projectId, orderId }),
    submitEvidence: (input: WorkOrderSubmitEvidenceRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_SUBMIT_EVIDENCE, input),
    confirm: (input: WorkOrderConfirmRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_CONFIRM, input),
    close: (input: WorkOrderCloseRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_CLOSE, input),
    transition: (input: WorkOrderTransitionRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_TRANSITION, input),
    resolveBlocker: (input: WorkOrderResolveBlockerRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_RESOLVE_BLOCKER, input),
    linkTask: (input: WorkOrderLinkTaskRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_LINK_TASK, input),
    inbox: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_INBOX, { projectId }),
    markInboxRead: (input: CeoInboxMarkReadRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ, input)
  },

  needsYou: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.NEEDS_YOU_STATE_GET),
    markRead: (itemKeys: string[]) => ipcRenderer.invoke(IPC_CHANNELS.NEEDS_YOU_MARK_READ, { itemKeys }),
    setProjectMute: (projectId: string, muted: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.NEEDS_YOU_SET_PROJECT_MUTE, { projectId, muted })
  },

  memoryUpkeep: {
    preview: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPKEEP_PREVIEW, { projectId }),
    apply: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPKEEP_APPLY, { projectId }),
    undo: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPKEEP_UNDO, { projectId }),
    lookAround: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_LOOK_AROUND, { projectId })
  },

  approvals: {
    list: (projectId?: string) => ipcRenderer.invoke(IPC_CHANNELS.APPROVALS_LIST, { projectId }),
    resolve: (
      approvalId: string,
      status: 'approved' | 'rejected' | 'invalidated' | 'resolved',
      note?: string,
      action?: string
    ) =>
      ipcRenderer.invoke(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId,
        status,
        note,
        ...(action ? { action } : {})
      })
  },

  guardrails: {
    check: (input: GuardrailCheckInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.GUARDRAILS_CHECK, input)
  },

  audit: {
    list: (projectId?: string, limit?: number, taskId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIT_LIST, { projectId, limit, taskId })
  },

  skills: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST)
  },

  tools: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_LIST)
  },

  coordinator: {
    plan: (projectId: string, prompt: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.COORDINATOR_PLAN, { projectId, prompt }),
    preview: (projectId: string, prompt: string, scope?: PlanScope) =>
      ipcRenderer.invoke(IPC_CHANNELS.COORDINATOR_PREVIEW, { projectId, prompt, scope }),
    confirm: (input: ConfirmPlanInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.COORDINATOR_CONFIRM, input),
    previewState: (projectId: string, previewToken: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.COORDINATOR_PREVIEW_STATE, { projectId, previewToken }),
    retryDispatch: (projectId: string, previewToken: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.COORDINATOR_RETRY_DISPATCH, { projectId, previewToken })
  },

  bot: {
    send: (projectId: string, text: string, clientRequestId: string, quotedMessageRef?: import('../shared/chat/contracts').QuotedMessageRef | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_SEND, {
        projectId,
        text,
        clientRequestId,
        ...(quotedMessageRef ? { quotedMessageRef } : {})
      }),
    act: (projectId: string, messageId: string, actionId: string, note?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_ACT, { projectId, messageId, actionId, note }),
    regeneratePlan: (projectId: string, prompt: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_REGENERATE_PLAN, { projectId, prompt }),
    listMessages: (projectId: string, limit?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_MESSAGES_LIST, { projectId, limit }),
    status: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.BOT_STATUS, { projectId }),
    pause: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.BOT_PAUSE, { projectId }),
    getProfile: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.BOT_PROFILE_GET, { projectId }),
    updateProfile: (input: UpdateBotProfileInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_PROFILE_UPDATE, input),
    listQueuedInputs: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_QUEUE_LIST, { projectId }),
    cancelQueuedInput: (projectId: string, queueItemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BOT_QUEUE_CANCEL, { projectId, queueItemId })
  },

  manager: {
    getSettings: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MANAGER_SETTINGS_GET, { projectId }),
    updateSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.MANAGER_SETTINGS_UPDATE, input),
    listManualEvents: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MANAGER_EVENTS_LIST_MANUAL, { projectId }),
    retryEvent: (input) => ipcRenderer.invoke(IPC_CHANNELS.MANAGER_EVENT_RETRY, input)
  },

  conversation: {
    read: (input) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_READ, input)
  },

  agentSession: {
    open: (input: OpenAgentSessionInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_OPEN, input),
    openMemberContext: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT, input),
    send: (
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
        quotedMessageRef?: import('@shared/chat/contracts').QuotedMessageRef | null
        replyToId?: string | null
      }
    ) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_SEND, { sessionId, text, ...options }),
    /** 只取消这条会话当前正在运行的根回合；返回 false 表示没有活动回合或引擎不支持，不关闭会话 */
    cancelTurn: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_CANCEL_TURN, { sessionId }),
    answerPermission: (sessionId: string, requestId: number | string, optionId: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_ANSWER_PERMISSION, {
        sessionId,
        requestId,
        optionId
      }),
    close: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_CLOSE, { sessionId }),
    list: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_LIST, { projectId }),
    events: (sessionId: string, afterSeq?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_EVENTS, { sessionId, afterSeq }),
    summaries: (projectId: string, surface?: AgentSessionSurface) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_SUMMARIES, { projectId, surface }),
    resume: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_RESUME, { sessionId }),
    remove: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_REMOVE, { sessionId }),
    rename: (sessionId: string, title: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_RENAME, { sessionId, title }),
    listQueuedInputs: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_QUEUE_LIST, { sessionId }),
    cancelQueuedInput: (sessionId: string, queueItemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_QUEUE_CANCEL, { sessionId, queueItemId }),
    enqueueInput: (
      sessionId: string,
      text: string,
      options: {
        clientRequestId: string
        quotedMessageRef?: import('@shared/chat/contracts').QuotedMessageRef | null
        replyToId?: string | null
      }
    ) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_ENQUEUE_INPUT, { sessionId, text, ...options }),
    listRuntimeModels: (runtimeId: string, options?: { force?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS, {
        runtimeId,
        ...(options?.force === true ? { force: true } : {})
      }),
    listAssociations: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_ASSOCIATION_LIST, { projectId }),
    createAssociation: (input: import('../shared/session-associations').CreateSessionAssociationInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_ASSOCIATION_CREATE, input),
    revokeAssociation: (projectId: string, associationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_ASSOCIATION_REVOKE, { projectId, associationId }),
    readAssociation: (projectId: string, associationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_ASSOCIATION_READ, { projectId, associationId }),
    exportAssociations: (projectId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_ASSOCIATION_EXPORT, { projectId }),
    onEvent: (listener: (record: AgentSessionEventRecord) => void) => {
      const handler = (_event: IpcRendererEvent, record: AgentSessionEventRecord): void => {
        listener(record)
      }
      ipcRenderer.on(IPC_CHANNELS.EVENT_AGENT_SESSION, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_AGENT_SESSION, handler)
      }
    },
    onStatus: (listener: (record: AgentSessionStatusRecord) => void) => {
      const handler = (_event: IpcRendererEvent, record: AgentSessionStatusRecord): void => {
        listener(record)
      }
      ipcRenderer.on(IPC_CHANNELS.EVENT_AGENT_SESSION_STATUS, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_AGENT_SESSION_STATUS, handler)
      }
    }
  },

  okr: {
    overview: (projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.OKR_OVERVIEW, { projectId }),
    setObjective: (projectId: string, draft: OkrDraft) =>
      ipcRenderer.invoke(IPC_CHANNELS.OKR_SET_OBJECTIVE, { projectId, draft }),
    recordMetric: (input: RecordMetricInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.OKR_RECORD_METRIC, input),
    evaluate: (objectiveId: string) => ipcRenderer.invoke(IPC_CHANNELS.OKR_EVALUATE, { objectiveId }),
    updateKeyResult: (input: UpdateKeyResultInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.OKR_UPDATE_KR, input),
    closeCycle: (objectiveId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.OKR_CLOSE_CYCLE, { objectiveId })
  },

  utility: {
    health: () => ipcRenderer.invoke(IPC_CHANNELS.UTILITY_HEALTH)
  },

  browser: {
    attach: (accountTrackId: string, bounds: BrowserBounds, initialUrl?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_ATTACH, { accountTrackId, bounds, initialUrl }),
    hide: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HIDE),
    resize: (bounds: BrowserBounds) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_RESIZE, bounds),
    navigate: (accountTrackId: string, url: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_NAVIGATE, { accountTrackId, url }),
    goBack: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_GO_BACK, { accountTrackId }),
    reload: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_RELOAD, { accountTrackId }),
    getState: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_GET_STATE, { accountTrackId }),
    captureScreenshot: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CAPTURE_SCREENSHOT, { accountTrackId }),
    verifyProxy: (accountTrackId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_VERIFY_PROXY, { accountTrackId }),
    onStateChange: (listener: (state: BrowserViewState) => void) => {
      const handler = (_event: IpcRendererEvent, state: BrowserViewState): void => {
        listener(state)
      }
      ipcRenderer.on(IPC_CHANNELS.EVENT_BROWSER_STATE, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_BROWSER_STATE, handler)
      }
    }
  },

  dialog: {
    pickFiles: (options?: FilePickerOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.DIALOG_PICK_FILES, options)
  },

  shell: {
    openPath: (targetPath: string, revealInFolder?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_PATH, { targetPath, revealInFolder })
  },

  secrets: {
    set: (key: string, plaintext: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SECRETS_SET, { key, plaintext }),
    has: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.SECRETS_HAS, { key }),
    delete: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.SECRETS_DELETE, { key }),
    listKeys: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETS_LIST_KEYS)
  },

  dsh: {
    getProviderConfig: () => ipcRenderer.invoke(IPC_CHANNELS.DSH_PROVIDER_CONFIG_GET),
    updateProviderConfig: (input: Parameters<AdeRendererApi['dsh']['updateProviderConfig']>[0]) =>
      ipcRenderer.invoke(IPC_CHANNELS.DSH_PROVIDER_CONFIG_UPDATE, input)
  },

  window: {
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    toggleMaximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_GET_STATE),
    onStateChange: (listener: (state: WindowChromeState) => void) => {
      const handler = (_event: IpcRendererEvent, state: WindowChromeState): void => {
        listener(state)
      }
      ipcRenderer.on(IPC_CHANNELS.EVENT_WINDOW_STATE, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_WINDOW_STATE, handler)
      }
    }
  }
}

contextBridge.exposeInMainWorld('ade', api)
