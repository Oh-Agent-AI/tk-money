import { create } from 'zustand'
import { useUiShellStore } from './useUiShellStore'
import { useGlobalPortfolioStore } from './useGlobalPortfolioStore'
import { useManagerSettingsStore } from './useManagerSettingsStore'
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  AgentRun,
  RunTaskExecutorResult,
  AnalyzeBenchmarkInput,
  Approval,
  Asset,
  AuditLog,
  Benchmark,
  BrowserViewState,
  CloneRunResult,
  CreateAccountTrackInput,
  CreateProjectInput,
  CreateSkuInput,
  ExecutorCapability,
  ImportAssetInput,
  Project,
  PublishRecord,
  RegisterPublishInput,
  ReviewTaskInput,
  ReviewTaskResult,
  TaskCandidateCheckSummaryView,
  TaskStopSummaryView,
  RunReplicationInput,
  RuntimeBinding,
  RuntimeInfo,
  RuntimeProviderId,
  RuntimeTestResult,
  SetRuntimeBindingInput,
  SkillMeta,
  Sku,
  StoryboardBlueprint,
  Task,
  ToolSpec,
  TransitionTaskInput,
  UpdateTaskInput,
  WorkbenchSummary
} from '@shared/contracts'
import { REVIEW_CANDIDATE_CHANGED_PREFIX, isWorkflowAcceptedResult } from '@shared/contracts'
import type { TaskCollaborationSummaryView } from '@shared/task-collaboration-view-contracts'
import type {
  PlanPatchHistoryEntryView,
  TaskBoardSummaryView,
  TaskWorkContextView
} from '@shared/d5d-board-contracts'
import { workflowDecisionRelayNote } from '../lib/workflow-decision'
import type {
  WorkflowTaskActionInput,
  WorkflowTaskStatusView
} from '@shared/workflow-view-contracts'

// 中栏视图：对话（默认）、看板 或 待你处理
export type CenterView = 'chat' | 'agent-session' | 'board' | 'needs-you'

// 右栏面板内容：素材工坊、账号浏览器、目标与考核（OKR）或 Bot 设置；null 表示右栏收起
export type RightPanelView = 'studio' | 'browser' | 'okr' | 'bot'

// 设置弹窗的页签（与 components/SettingsModal.tsx 保持一致，由它 re-export）
export type SettingsTab = 'engine' | 'secrets' | 'diagnostics'

export interface UtilityHealth {
  ok: boolean
  pid: number
  dbPath: string
  skillsCount: number
}

interface AdeState {
  // Shell navigation & overlays
  centerView: CenterView
  rightPanel: RightPanelView | null
  settingsOpen: boolean
  settingsTab: SettingsTab
  selectedTaskId: string | null

  // Domain entities
  projects: Project[]
  selectedProjectId: string | null
  skus: Sku[]
  assets: Asset[]
  benchmarks: Benchmark[]
  selectedBenchmarkId: string | null
  lastCloneResult: CloneRunResult | null
  replicationBusy: boolean
  analyzingBusy: boolean
  accounts: AccountTrack[]
  selectedAccountId: string | null
  tasks: Task[]
  publishRecords: PublishRecord[]
  approvals: Approval[]
  workbench: WorkbenchSummary | null
  executorCapabilities: ExecutorCapability[]
  runtimes: RuntimeInfo[]
  /** 所选项目实际生效的绑定（项目自设 > 全局默认）；未选项目时等于全局默认 */
  runtimeBindings: RuntimeBinding[]
  /** 设置 → 执行引擎 读写与展示的全局默认绑定（不随项目变化） */
  globalRuntimeBindings: RuntimeBinding[]
  detectingRuntimes: boolean
  /** 最近一次成功探测本机 CLI 的时间戳；切换器用它判断列表是否过期（探测只跑 --version，不触发模型调用） */
  runtimesDetectedAt: number | null
  testingRuntimeId: RuntimeProviderId | null
  runtimeTestResults: Record<string, RuntimeTestResult>
  skills: SkillMeta[]
  tools: ToolSpec[]
  auditLogs: AuditLog[]
  browserState: BrowserViewState | null
  utilityHealth: UtilityHealth | null

  // Task execution
  taskRunsByTaskId: Record<string, AgentRun[]>
  runningTaskIds: Record<string, boolean>
  /** V1.5-02：任务协作只读摘要缓存（按 taskId 去重拉取，避免每张卡重复请求） */
  taskCollaborationByTaskId: Record<string, TaskCollaborationSummaryView>
  /** 审查 FIX-05：宿主批量未解决停止风险摘要缓存（taskId → 摘要） */
  taskStopSummaryByTaskId: Record<string, TaskStopSummaryView>
  /** 宿主按当前候选 Run 产物清单计算的检查摘要，看板不依赖本地 Run 缓存 */
  taskCandidateCheckByTaskId: Record<string, TaskCandidateCheckSummaryView>
  /** D5-D：看板只读摘要、任务工作上下文与计划变更历史缓存 */
  boardReadFailed: Record<string, boolean>
  contextReadFailed: Record<string, boolean>
  historyReadFailed: Record<string, boolean>
  taskBoardSummaryByTaskId: Record<string, TaskBoardSummaryView>
  taskWorkContextByTaskId: Record<string, TaskWorkContextView>
  taskPlanChangeHistoryByTaskId: Record<string, PlanPatchHistoryEntryView[]>
  /** 05D D4：工作流任务详情的只读状态视图缓存（taskId → 视图；null 表示没有运行） */
  workflowStatusByTaskId: Record<string, WorkflowTaskStatusView | null>

  // UI feedback
  loading: boolean
  error: string | null
  notice: string | null

  // Core lifecycle actions
  bootstrap: () => Promise<void>
  loadProjectData: (projectId: string) => Promise<void>
  selectProject: (id: string) => Promise<void>
  createProject: (input: CreateProjectInput) => Promise<Project | null>
  createSku: (input: CreateSkuInput) => Promise<Sku | null>
  importAsset: (input: ImportAssetInput) => Promise<Asset | null>
  analyzeBenchmark: (
    input: AnalyzeBenchmarkInput
  ) => Promise<{ benchmark: Benchmark; blueprint: StoryboardBlueprint } | null>
  selectBenchmark: (id: string | null) => void
  updateBlueprint: (
    benchmarkId: string,
    blueprint: StoryboardBlueprint
  ) => Promise<Benchmark | null>
  runReplication: (input: RunReplicationInput) => Promise<CloneRunResult | null>
  createAccount: (input: CreateAccountTrackInput) => Promise<AccountTrack | null>
  selectAccount: (id: string) => Promise<void>
  updateAccountStage: (id: string, stage: AccountStage, note?: string) => Promise<void>
  updateAccountProxy: (id: string, proxyUrl: string | null) => Promise<void>

  // Navigation & overlay actions
  setCenterView: (view: CenterView) => void
  setPrimaryView: (view: RightPanelView) => void
  closeRightPanel: () => void
  setSettingsOpen: (open: boolean) => void
  /** 打开设置弹窗；传页签时直接停在那一页（如「执行引擎」） */
  openSettings: (tab?: SettingsTab) => void
  setSettingsTab: (tab: SettingsTab) => void
  selectTask: (taskId: string | null) => void

  // Task, execution & review actions
  updateTask: (input: UpdateTaskInput) => Promise<Task | null>
  transitionTask: (input: TransitionTaskInput) => Promise<Task | null>
  reviewTask: (input: ReviewTaskInput) => Promise<ReviewTaskResult | null>
  runTaskExecutor: (
    taskId: string,
    options?: { retryOfRunId?: string; triggeredBy?: string }
  ) => Promise<RunTaskExecutorResult | null>
  cancelTaskRun: (
    runId: string,
    taskId: string
  ) => Promise<{ cancelled: boolean; run: AgentRun | null } | null>
  /** REL-10：人工核实任务已停止后解除停止阻断；返回更新后的任务，失败时为 null */
  reconcileStoppedTask: (taskId: string, reason: string) => Promise<Task | null>
  getRunLog: (
    runId: string
  ) => Promise<{ runId: string; log: string; logPath: string | null }>
  loadTaskRuns: (taskId: string) => Promise<AgentRun[]>
  /**
   * 05D D4：拉取工作流任务详情的只读状态视图并写缓存；不是工作流任务 / 没有运行时缓存 null。
   * 失败返回 null 不打断详情渲染。
   */
  loadWorkflowStatus: (taskId: string) => Promise<WorkflowTaskStatusView | null>
  /**
   * 05D D4：工作流任务详情上的受控动作（取消 / 决定 / 重试）。宿主拒绝时返回 null
   * 并把原因写进 error，由界面如实提示。
   */
  runWorkflowAction: (input: WorkflowTaskActionInput) => Promise<Record<string, unknown> | null>
  /**
   * 05D D4 复审修正 D4-01：审批停靠点上的决定——裁决那张确认卡。宿主核对动作是停靠点给出的
   * 动作之一，记录人的裁决并把它应用到运行；被拒时返回 null 并把原因写进 error。
   */
  resolveWorkflowDecision: (
    approvalId: string,
    action: string,
    note?: string
  ) => Promise<Approval | null>
  /**
   * V1.5-02：拉取任务协作摘要并写缓存；失败返回 null 不打断看板渲染。
   * onLoaded 在写缓存之前调用，调用方据此记下这次读取对应的运行证据。
   */
  loadTaskCollaboration: (
    taskId: string,
    onLoaded?: (summary: TaskCollaborationSummaryView) => void
  ) => Promise<TaskCollaborationSummaryView | null>
  /** 审查 FIX-05：一次 IPC 批量读取一组任务的停止风险摘要并合并进缓存；失败静默返回缓存值 */
  loadTaskStopSummaries: (taskIds: string[], options?: { force?: boolean }) => Promise<TaskStopSummaryView[]>
  loadTaskCandidateChecks: (taskIds: string[]) => Promise<TaskCandidateCheckSummaryView[]>
  loadTaskBoardSummaries: (projectId: string, taskIds: string[]) => Promise<TaskBoardSummaryView[]>
  loadTaskWorkContext: (projectId: string, taskId: string, runId?: string | null) => Promise<TaskWorkContextView | null>
  loadTaskPlanChangeHistory: (projectId: string, taskId: string) => Promise<PlanPatchHistoryEntryView[]>

  // Runtime detection & binding actions
  /**
   * 刷新本机 CLI 探测结果。默认可以用后端缓存（有效期 10 分钟），切换器打开时的自动刷新走这条；
   * 手动点「重新探测」传 force，真的再跑一遍。
   */
  detectRuntimes: (options?: { force?: boolean }) => Promise<RuntimeInfo[]>
  /** 加载「实际生效」的绑定：带项目取该项目生效值，不带取全局默认 */
  loadRuntimeBindings: (projectId?: string) => Promise<RuntimeBinding[]>
  /** 加载设置页用的全局默认绑定（等价于不带参数的 getBindings） */
  loadGlobalRuntimeBindings: () => Promise<RuntimeBinding[]>
  /**
   * 保存绑定：input.projectId 传入时写该项目自设，不传改全局默认。
   * options.quiet 为 true 时不弹全局提示条（对话内的切换器用它，面板自己给反馈）。
   */
  setRuntimeBinding: (
    input: SetRuntimeBindingInput,
    options?: { quiet?: boolean }
  ) => Promise<RuntimeBinding | null>
  /** 删除某项目的自设绑定，回到沿用全局默认；成功后重新加载生效绑定 */
  clearProjectRuntimeBinding: (
    projectId: string,
    agentRole: AgentRole
  ) => Promise<RuntimeBinding | null>
  testRuntime: (runtimeId: RuntimeProviderId) => Promise<RuntimeTestResult | null>

  // Publish & approval actions
  requestPublishApproval: (taskId: string, actor?: string) => Promise<Approval | null>
  registerPublish: (
    input: RegisterPublishInput
  ) => Promise<{ record: PublishRecord; deduplicated: boolean } | null>
  resolveApproval: (
    id: string,
    status: 'approved' | 'rejected' | 'invalidated',
    note?: string
  ) => Promise<void>

  // Refresh & feedback actions
  refreshWorkbench: () => Promise<void>
  refreshAudit: (taskId?: string) => Promise<void>
  clearError: () => void
  clearNotice: () => void
}

let browserStateUnsubscribe: (() => void) | null = null
let projectLoadSeq = 0
// 绑定加载的序号：项目快速切换时只让最后一次加载落地，避免旧项目的生效绑定回写
let bindingLoadSeq = 0
// 在途的本机 CLI 探测计数：启动时的后台预热与手动「重新探测」共用，
// 任一方在途都保持 detectingRuntimes 为 true，避免先完成的一方把标记提前翻回 false
let runtimeDetectInFlight = 0

// 在途的协作摘要请求：同一任务只发一次，多个看板/详情同时需要时共用同一个响应
const collaborationInFlight = new Map<string, Promise<TaskCollaborationSummaryView | null>>()
const stopSummariesInFlight = new Map<string, Promise<TaskStopSummaryView[]>>()
const stopSummaryRequestByKey = new Map<string, number>()
const stopSummaryRequestByTaskId = new Map<string, number>()
let stopSummaryRequestSeq = 0
const candidateChecksInFlight = new Map<string, Promise<TaskCandidateCheckSummaryView[]>>()
const candidateCheckRequestByKey = new Map<string, number>()
const candidateCheckRequestByTaskId = new Map<string, number>()
let candidateCheckRequestSeq = 0
const boardSummariesInFlight = new Map<string, Promise<TaskBoardSummaryView[]>>()
const boardSummaryRequestByKey = new Map<string, number>()
const boardSummaryRequestByTaskId = new Map<string, number>()
let boardSummaryRequestSeq = 0
const workContextRequests = new Map<string, number>()
let workContextRequestSeq = 0
const planChangeHistoryRequests = new Map<string, number>()
let planChangeHistoryRequestSeq = 0

/** D5-D：批量卡片摘要每批最多 100 张，随看板可见卡片增长按批请求。 */
export function chunkTaskIds(taskIds: readonly string[], size = 100): string[][] {
  const unique = [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))].sort()
  const chunks: string[][] = []
  for (let start = 0; start < unique.length; start += Math.max(1, size)) {
    chunks.push(unique.slice(start, start + Math.max(1, size)))
  }
  return chunks
}

// 05D D4 复审修正 D4-03：工作流状态视图的请求序号。同一个任务先后多次拉取（挂载、自动刷新、
// 手动刷新、动作之后）时只让最后一次的结果落地——慢的旧请求回来得晚也不覆盖新状态。
const workflowStatusRequests = new Map<string, number>()

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return '发生未知错误'
}

export const useAdeStore = create<AdeState>((set, get) => {
  // Monotonic sequence for full project refreshes: only the most recently
  // invoked sync may land. Without this, an out-of-order response from a
  // superseded call permanently overwrites fresher tasks/approvals state.
  let projectSyncSeq = 0

  const syncProjectOperationalData = async (projectId: string) => {
    const seq = ++projectSyncSeq
    const [tasks, publishRecords, approvals, workbench, accounts, assets, auditLogs] =
      await Promise.all([
        window.ade.tasks.list(projectId),
        window.ade.publish.list(projectId),
        window.ade.approvals.list(projectId),
        window.ade.workbench.summary(projectId),
        window.ade.accounts.list(projectId),
        window.ade.assets.list(projectId),
        window.ade.audit.list(projectId, 80)
      ])

    // Race-safe guards: never overwrite state if user switched to another
    // project, and never let a stale response from a superseded sync land.
    if (get().selectedProjectId !== projectId) return
    if (seq !== projectSyncSeq) return

      set({
        tasks,
        publishRecords,
        approvals,
        workbench,
        accounts,
        assets,
        auditLogs
      })
      const currentProj = get().projects.find((p) => p.id === projectId)
      if (currentProj) {
        void useGlobalPortfolioStore.getState().refreshProject(currentProj)
      }
    }

  return {
    centerView: 'chat',
    rightPanel: null,
    settingsOpen: false,
    settingsTab: 'engine',
    selectedTaskId: null,

    projects: [],
    selectedProjectId: null,
    skus: [],
    assets: [],
    benchmarks: [],
    selectedBenchmarkId: null,
    lastCloneResult: null,
    replicationBusy: false,
    analyzingBusy: false,
    accounts: [],
    selectedAccountId: null,
    tasks: [],
    publishRecords: [],
    approvals: [],
    workbench: null,
    executorCapabilities: [],
    runtimes: [],
    runtimeBindings: [],
    globalRuntimeBindings: [],
    detectingRuntimes: false,
    runtimesDetectedAt: null,
    testingRuntimeId: null,
    runtimeTestResults: {},
    skills: [],
    tools: [],
    auditLogs: [],
    browserState: null,
    utilityHealth: null,

    taskRunsByTaskId: {},
    runningTaskIds: {},
    taskCollaborationByTaskId: {},
    taskStopSummaryByTaskId: {},
    taskCandidateCheckByTaskId: {},
    boardReadFailed: {},
    contextReadFailed: {},
    historyReadFailed: {},
    taskBoardSummaryByTaskId: {},
    taskWorkContextByTaskId: {},
    taskPlanChangeHistoryByTaskId: {},
    workflowStatusByTaskId: {},

    loading: false,
    error: null,
    notice: null,

    bootstrap: async () => {
      set({ loading: true, error: null })
      try {
        if (!browserStateUnsubscribe) {
          browserStateUnsubscribe = window.ade.browser.onStateChange((nextState) => {
            const currentAccountId = get().selectedAccountId
            if (currentAccountId && nextState.accountTrackId === currentAccountId) {
              set({ browserState: nextState })
            }
          })
        }

        const [
          health,
          projects,
          skills,
          tools,
          executorCapabilities,
          globalRuntimeBindings
        ] = await Promise.all([
          window.ade.utility.health().catch(() => null),
          window.ade.projects.list(),
          window.ade.skills.list(),
          window.ade.tools.list(),
          window.ade.executor.capabilities().catch(() => []),
          window.ade.runtimes?.getBindings().catch(() => [] as RuntimeBinding[]) ??
            Promise.resolve([] as RuntimeBinding[])
        ])

        const activeProjectId = get().selectedProjectId ?? projects[0]?.id ?? null

        set({
          utilityHealth: health,
          projects,
          skills,
          tools,
          executorCapabilities,
          globalRuntimeBindings,
          // 还没选中项目时，生效绑定就是全局默认；选中项目后由 loadProjectData 重新加载
          runtimeBindings: globalRuntimeBindings,
          selectedProjectId: activeProjectId
        })

        // 启动不再等本机 CLI 探测：主状态落地后放到后台预热（可用缓存），
        // 不阻塞 loading，失败也不写 error —— 启动探测失败不该在界面上弹成错误。
        // 探测结果稍后补进 runtimes / runtimesDetectedAt，探测期间 detectingRuntimes 为 true。
        runtimeDetectInFlight += 1
        if (runtimeDetectInFlight === 1) set({ detectingRuntimes: true })
        const backgroundDetect =
          window.ade.runtimes?.detect().catch(() => [] as RuntimeInfo[]) ??
          Promise.resolve([] as RuntimeInfo[])
        void backgroundDetect
          .then((runtimes) => {
            if (runtimes.length > 0) set({ runtimes, runtimesDetectedAt: Date.now() })
          })
          .finally(() => {
            runtimeDetectInFlight = Math.max(0, runtimeDetectInFlight - 1)
            if (runtimeDetectInFlight === 0) set({ detectingRuntimes: false })
          })

        if (activeProjectId) {
          await get().loadProjectData(activeProjectId)
        } else {
          const auditLogs = await window.ade.audit.list(undefined, 80)
          set({ auditLogs, loading: false })
        }
        void useGlobalPortfolioStore.getState().refreshAll(projects)
      } catch (err) {
        set({ error: extractErrorMessage(err), loading: false })
      }
    },

    loadProjectData: async (projectId: string) => {
      const seq = ++projectLoadSeq
      const isProjectSwitch = get().selectedProjectId !== projectId
      // 换项目之后，上一个项目里还没回来的工作流状态请求不再落地
      if (isProjectSwitch) workflowStatusRequests.clear()

      set({
        selectedProjectId: projectId,
        loading: true,
        error: null,
        ...(isProjectSwitch
          ? {
              selectedTaskId: null,
              skus: [],
              assets: [],
              benchmarks: [],
              selectedBenchmarkId: null,
              lastCloneResult: null,
              accounts: [],
              selectedAccountId: null,
              tasks: [],
              publishRecords: [],
              approvals: [],
              workbench: null,
              auditLogs: [],
              browserState: null,
              taskRunsByTaskId: {},
              taskCollaborationByTaskId: {},
              taskStopSummaryByTaskId: {},
    taskCandidateCheckByTaskId: {},
              boardReadFailed: {},
              contextReadFailed: {},
              historyReadFailed: {},
              taskBoardSummaryByTaskId: {},
              taskWorkContextByTaskId: {},
              taskPlanChangeHistoryByTaskId: {},
              workflowStatusByTaskId: {}
            }
          : {})
      })

      try {
        // 执行引擎绑定跟随所选项目重新加载：应用启动与项目切换都会走到这里。
        // 内部有序号防乱序，失败只报错不阻塞项目数据加载，所以先行发出。
        void get().loadRuntimeBindings(projectId)

        const [
          skus,
          assets,
          benchmarks,
          accounts,
          tasks,
          publishRecords,
          approvals,
          workbench,
          auditLogs
        ] = await Promise.all([
          window.ade.skus.list(projectId),
          window.ade.assets.list(projectId),
          window.ade.benchmarks.list(projectId),
          window.ade.accounts.list(projectId),
          window.ade.tasks.list(projectId),
          window.ade.publish.list(projectId),
          window.ade.approvals.list(projectId),
          window.ade.workbench.summary(projectId),
          window.ade.audit.list(projectId, 80)
        ])

        // Discard stale responses if another project switch occurred
        if (seq !== projectLoadSeq || get().selectedProjectId !== projectId) {
          return
        }

        const prevSelectedAccount = get().selectedAccountId
        const nextAccountId =
          accounts.find((a) => a.id === prevSelectedAccount)?.id ?? accounts[0]?.id ?? null

        const prevSelectedBenchmark = get().selectedBenchmarkId
        const nextBenchmarkId =
          benchmarks.find((b) => b.id === prevSelectedBenchmark)?.id ??
          benchmarks[0]?.id ??
          null

        const prevCloneResult = get().lastCloneResult
        const nextCloneResult =
          prevCloneResult && benchmarks.some((b) => b.id === prevCloneResult.benchmarkId)
            ? prevCloneResult
            : null

        const prevSelectedTaskId = get().selectedTaskId
        const nextSelectedTaskId =
          prevSelectedTaskId && tasks.some((t) => t.id === prevSelectedTaskId)
            ? prevSelectedTaskId
            : null

        let browserState: BrowserViewState | null = null
        if (nextAccountId) {
          browserState = await window.ade.browser.getState(nextAccountId).catch(() => null)
        } else {
          await window.ade.browser.hide().catch(() => undefined)
        }

        if (seq !== projectLoadSeq || get().selectedProjectId !== projectId) {
          return
        }

        set({
          skus,
          assets,
          benchmarks,
          selectedBenchmarkId: nextBenchmarkId,
          lastCloneResult: nextCloneResult,
          accounts,
          selectedAccountId: nextAccountId,
          tasks,
          publishRecords,
          approvals,
          workbench,
          auditLogs,
          selectedTaskId: nextSelectedTaskId,
          browserState
        })
      } catch (err) {
        if (seq === projectLoadSeq) {
          set({ error: extractErrorMessage(err) })
        }
      } finally {
        if (seq === projectLoadSeq) {
          set({ loading: false })
        }
      }
    },

    selectProject: async (id: string) => {
      const from = get().selectedProjectId
      if (from && from !== id) {
        // 当前项目有未保存的 Manager 设置或费用授权草稿：先停下，由守卫弹窗让用户选择保存/放弃/返回。
        if (useManagerSettingsStore.getState().requestProjectSwitch(from, id)) return
      }
      await get().loadProjectData(id)
    },

    createProject: async (input: CreateProjectInput) => {
      set({ error: null })
      try {
        const created = await window.ade.projects.create(input)
        const projects = await window.ade.projects.list()
        set({ projects })
        await get().selectProject(created.id)
        void useGlobalPortfolioStore.getState().refreshAll(projects)
        return created
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    createSku: async (input: CreateSkuInput) => {
      set({ error: null })
      try {
        const created = await window.ade.skus.create(input)
        const skus = await window.ade.skus.list(input.projectId)
        if (get().selectedProjectId === input.projectId) {
          set({ skus })
        }
        return created
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    importAsset: async (input: ImportAssetInput) => {
      set({ error: null })
      try {
        const created = await window.ade.assets.import(input)
        const assets = await window.ade.assets.list(input.projectId)
        if (get().selectedProjectId === input.projectId) {
          set({ assets })
        }
        return created
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    analyzeBenchmark: async (input: AnalyzeBenchmarkInput) => {
      set({ analyzingBusy: true, error: null })
      try {
        const result = await window.ade.benchmarks.analyze(input)
        const benchmarks = await window.ade.benchmarks.list(input.projectId)
        if (get().selectedProjectId === input.projectId) {
          const nextBenchmarks = benchmarks.some((b) => b.id === result.benchmark.id)
            ? benchmarks
            : [result.benchmark, ...benchmarks]
          set({
            benchmarks: nextBenchmarks,
            selectedBenchmarkId: result.benchmark.id,
            rightPanel: 'studio'
          })
          useUiShellStore.getState().openRightPanel('blueprint')
          await get().refreshAudit()
          const proj = get().projects.find((p) => p.id === input.projectId)
          if (proj) {
            void useGlobalPortfolioStore.getState().refreshProject(proj)
          }
        }
        return result
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ analyzingBusy: false })
      }
    },

    selectBenchmark: (id: string | null) => set({ selectedBenchmarkId: id }),

    updateBlueprint: async (benchmarkId: string, blueprint: StoryboardBlueprint) => {
      set({ error: null })
      try {
        const updated = await window.ade.benchmarks.updateBlueprint(benchmarkId, blueprint)
        set((s) => ({
          benchmarks: s.benchmarks.map((b) => (b.id === benchmarkId ? updated : b))
        }))
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    runReplication: async (input: RunReplicationInput) => {
      set({ replicationBusy: true, error: null })
      try {
        const result = await window.ade.replication.run(input)
        if (get().selectedProjectId === input.projectId) {
          set({ lastCloneResult: result })
          await syncProjectOperationalData(input.projectId)
          if (input.taskId) {
            await get().loadTaskRuns(input.taskId)
          }
        }
        return result
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ replicationBusy: false })
      }
    },

    createAccount: async (input: CreateAccountTrackInput) => {
      set({ error: null })
      try {
        const created = await window.ade.accounts.create(input)
        const accounts = await window.ade.accounts.list(input.projectId)
        if (get().selectedProjectId === input.projectId) {
          set({
            accounts,
            selectedAccountId: created.id
          })
          const state = await window.ade.browser.getState(created.id).catch(() => null)
          if (get().selectedAccountId === created.id) {
            set({ browserState: state })
          }
          await get().refreshAudit()
        }
        return created
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    selectAccount: async (id: string) => {
      set({ selectedAccountId: id, browserState: null, error: null })
      try {
        const state = await window.ade.browser.getState(id).catch(() => null)
        if (get().selectedAccountId === id) {
          set({ browserState: state })
        }
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    updateAccountStage: async (id: string, stage: AccountStage, note?: string) => {
      set({ error: null })
      try {
        const updated = await window.ade.accounts.updateStage(id, stage, note)
        set((s) => ({
          accounts: s.accounts.map((a) => (a.id === id ? updated : a))
        }))
        const projectId = get().selectedProjectId
        if (projectId) {
          await syncProjectOperationalData(projectId)
        }
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    updateAccountProxy: async (id: string, proxyUrl: string | null) => {
      set({ error: null })
      try {
        const updated = await window.ade.accounts.updateProxy(id, proxyUrl)
        set((s) => ({
          accounts: s.accounts.map((a) => (a.id === id ? updated : a))
        }))
        const state = await window.ade.browser.getState(id).catch(() => null)
        if (get().selectedAccountId === id && state) {
          set({ browserState: state })
        }
        await get().refreshAudit()
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    setCenterView: (view: CenterView) => {
      set({ centerView: view })
      const shell = useUiShellStore.getState()
      if (view === 'chat') {
        shell.setMainView('chat')
      } else if (view === 'agent-session') {
        shell.setMainView('agent-session')
      } else if (view === 'board') {
        shell.setMainView(get().selectedProjectId ? 'project-board' : 'global-board')
      } else if (view === 'needs-you') {
        shell.setNeedsYouOpen(true)
      }
    },

    setPrimaryView: (view: RightPanelView) => {
      set({ rightPanel: view })
      const shell = useUiShellStore.getState()
      if (view === 'studio') {
        const pid = get().selectedProjectId
        if (pid) {
          shell.setAssetLibraryProjectFilter(pid)
        }
        shell.setMainView('asset-library')
        if (get().selectedBenchmarkId) {
          shell.openRightPanel('blueprint')
        }
      } else if (view === 'okr') {
        // 目标与考核并进了项目看板：旧入口落到看板的「目标与考核」页签
        shell.openProjectBoard('okr')
      } else if (view === 'browser') {
        shell.openRightPanel('browser')
      } else if (view === 'bot') {
        shell.openRightPanel('bot')
      }
    },

    closeRightPanel: () => {
      set({ rightPanel: null })
      useUiShellStore.getState().closeRightPanel()
    },

    setSettingsOpen: (open: boolean) => set({ settingsOpen: open }),

    openSettings: (tab?: SettingsTab) =>
      set(tab ? { settingsOpen: true, settingsTab: tab } : { settingsOpen: true }),

    setSettingsTab: (tab: SettingsTab) => set({ settingsTab: tab }),

    selectTask: (taskId: string | null) => {
      set({ selectedTaskId: taskId })
      if (taskId) {
        void get().loadTaskRuns(taskId)
      }
    },

    updateTask: async (input: UpdateTaskInput) => {
      set({ error: null })
      try {
        const updated = await window.ade.tasks.update(input)
        await syncProjectOperationalData(updated.projectId)
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    transitionTask: async (input: TransitionTaskInput) => {
      set({ error: null })
      try {
        const updated = await window.ade.tasks.transition(input)
        await syncProjectOperationalData(updated.projectId)
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    reviewTask: async (input: ReviewTaskInput) => {
      set({ error: null })
      try {
        const result = await window.ade.tasks.review(input)
        await syncProjectOperationalData(result.task.projectId)
        return result
      } catch (err) {
        const message = extractErrorMessage(err)
        set({ error: message })
        // V1.5-02 AT43 / FIX-01：签收或退回因候选版本变化被拒时，界面显示的是旧候选——
        // 刷新数据让用户看到当前版本，操作说明（error）保留
        if (message.includes(REVIEW_CANDIDATE_CHANGED_PREFIX)) {
          const origin = get().tasks.find((t) => t.id === input.taskId)
          if (origin) await syncProjectOperationalData(origin.projectId)
        }
        return null
      }
    },

    runTaskExecutor: async (
      taskId: string,
      options?: { retryOfRunId?: string; triggeredBy?: string }
    ) => {
      const originTask = get().tasks.find((t) => t.id === taskId)
      const originProjectId = originTask?.projectId ?? get().selectedProjectId
      const originProjectName =
        get().projects.find((p) => p.id === originProjectId)?.name ?? '当前项目'

      set((s) => ({
        error: null,
        runningTaskIds: { ...s.runningTaskIds, [taskId]: true }
      }))

      try {
        const result = await window.ade.tasks.runExecutor(taskId, options)
        // 05D D2：工作流任务经启动路径登记后立即返回，运行在后台推进；没有 AgentRun 可列
        if (isWorkflowAcceptedResult(result)) {
          if (originProjectId && get().selectedProjectId === originProjectId) {
            await syncProjectOperationalData(originProjectId).catch(() => undefined)
          }
          set({
            notice: `「${originProjectName}」任务的工作流${result.deduplicated ? '已在推进' : '已启动'}，在后台运行；停靠之后任务状态会自动更新。`
          })
          return result
        }
        const runs = await window.ade.tasks.listRuns(taskId).catch(() => [result.run])
        const targetProjectId = result.task.projectId

        if (get().selectedProjectId === targetProjectId) {
          set((s) => ({
            taskRunsByTaskId: { ...s.taskRunsByTaskId, [taskId]: runs }
          }))
          await syncProjectOperationalData(targetProjectId)
        }

        const statusLabel =
          result.run.status === 'succeeded'
            ? '执行完成'
            : result.run.status === 'failed'
              ? '执行失败'
              : '运行已结束'

        set({
          notice: `「${originProjectName}」任务「${result.task.title}」${statusLabel}，产物与记录已归属原任务。`
        })
        return result
      } catch (err) {
        const message = extractErrorMessage(err)
        if (originProjectId && get().selectedProjectId === originProjectId) {
          const runs = await window.ade.tasks.listRuns(taskId).catch(() => null)
          if (runs) {
            set((s) => ({
              taskRunsByTaskId: { ...s.taskRunsByTaskId, [taskId]: runs }
            }))
          }
          await syncProjectOperationalData(originProjectId).catch(() => undefined)
        }
        set({ error: message })
        return null
      } finally {
        set((s) => {
          const next = { ...s.runningTaskIds }
          delete next[taskId]
          return { runningTaskIds: next }
        })
      }
    },

    cancelTaskRun: async (runId: string, taskId: string) => {
      set({ error: null })
      try {
        const result = await window.ade.tasks.cancelRun(runId)
        await get().loadTaskRuns(taskId)
        const projectId = get().selectedProjectId
        if (projectId) {
          await syncProjectOperationalData(projectId)
        }
        if (result.cancelled) {
          set((s) => {
            const next = { ...s.runningTaskIds }
            delete next[taskId]
            return {
              runningTaskIds: next,
              notice: '已取消 Agent 运行任务'
            }
          })
        } else {
          set({ notice: '该运行已结束或不支持取消' })
        }
        return result
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    // REL-10：人工核实"停止未确认/在途未结算"的任务确实已停止后解除阻断；不自动重新执行
    reconcileStoppedTask: async (taskId: string, reason: string) => {
      set({ error: null })
      try {
        const task = await window.ade.tasks.reconcileStop(taskId, reason)
        await get().loadTaskRuns(taskId)
        await get().loadTaskStopSummaries([taskId], { force: true })
        const projectId = get().selectedProjectId
        if (projectId) {
          await syncProjectOperationalData(projectId)
        }
        return task
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    getRunLog: async (runId: string) => {
      try {
        return await window.ade.tasks.getRunLog(runId)
      } catch (err) {
        const message = extractErrorMessage(err)
        set({ error: message })
        return { runId, log: '', logPath: null }
      }
    },

    loadTaskRuns: async (taskId: string) => {
      try {
        const runs = await window.ade.tasks.listRuns(taskId)
        set((s) => ({
          taskRunsByTaskId: { ...s.taskRunsByTaskId, [taskId]: runs }
        }))
        return runs
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return []
      }
    },

    // 05D D4：工作流状态视图按需拉取并缓存；失败静默返回 null（详情如实显示「查不到」，不弹全局错误）
    // 05D D4 复审修正 D4-03：同一个任务只让最后一次请求的结果落地，旧请求回来得晚不覆盖新状态
    loadWorkflowStatus: async (taskId: string) => {
      const seq = (workflowStatusRequests.get(taskId) ?? 0) + 1
      workflowStatusRequests.set(taskId, seq)
      const superseded = (): boolean => workflowStatusRequests.get(taskId) !== seq
      try {
        const view = await window.ade.tasks.workflowStatus(taskId)
        if (!superseded()) {
          set((s) => ({
            workflowStatusByTaskId: { ...s.workflowStatusByTaskId, [taskId]: view }
          }))
        }
        return view
      } catch (err) {
        if (!superseded()) {
          set((s) => ({
            workflowStatusByTaskId: { ...s.workflowStatusByTaskId, [taskId]: null }
          }))
          set({ error: extractErrorMessage(err) })
        }
        return null
      }
    },

    // 05D D4 复审修正 D4-01：决定在确认卡上做。宿主核对动作、记录人的裁决并应用到运行；
    // 提示里如实说有没有应用，不把「没应用」说成「已放行」
    resolveWorkflowDecision: async (approvalId, action, note) => {
      set({ error: null })
      try {
        const updated = await window.ade.approvals.resolve(
          approvalId,
          action === 'approve' ? 'approved' : 'rejected',
          note,
          action
        )
        await syncProjectOperationalData(updated.projectId)
        set({
          notice:
            workflowDecisionRelayNote(updated)?.text ??
            `决定已记录（${action}）；运行还没有应用它，稍后会由宿主或管家转达`
        })
        if (updated.taskId) await get().loadWorkflowStatus(updated.taskId)
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    // 05D D4：受控动作经宿主再校验；宿主拒绝的原因写进 error 由界面如实提示，不改写成成功
    runWorkflowAction: async (input: WorkflowTaskActionInput) => {
      try {
        const outcome = (await window.ade.tasks.workflowAction(input)) as Record<string, unknown>
        return outcome
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        // 动作之后状态可能已经变化：重拉一次视图（失败不影响动作结果的返回）
        await get()
          .loadWorkflowStatus(input.taskId)
          .catch(() => undefined)
      }
    },

    // V1.5-02：协作摘要按需拉取并缓存；失败静默返回 null（看板卡片显示未确认即可，不弹全局错误）
    loadTaskCollaboration: async (taskId, onLoaded) => {
      const inFlight = collaborationInFlight.get(taskId)
      if (inFlight) return inFlight
      const request = (async () => {
        try {
          const summary = await window.ade.tasks.collaborationSummary(taskId)
          onLoaded?.(summary)
          set((s) => ({
            taskCollaborationByTaskId: { ...s.taskCollaborationByTaskId, [taskId]: summary }
          }))
          return summary
        } catch {
          return null
        } finally {
          collaborationInFlight.delete(taskId)
        }
      })()
      collaborationInFlight.set(taskId, request)
      return request
    },

    loadTaskStopSummaries: async (taskIds: string[], options?: { force?: boolean }) => {
      const uniqueIds = [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))].sort()
      if (uniqueIds.length === 0 || typeof window === 'undefined' || !window.ade) return []
      const key = uniqueIds.join(',')
      const inFlight = stopSummariesInFlight.get(key)
      if (inFlight && !options?.force) return inFlight

      const requestSeq = ++stopSummaryRequestSeq
      stopSummaryRequestByKey.set(key, requestSeq)
      for (const taskId of uniqueIds) stopSummaryRequestByTaskId.set(taskId, requestSeq)
      const request: Promise<TaskStopSummaryView[]> = (async () => {
        try {
          const summaries = await window.ade.tasks.stopSummaries(uniqueIds)
          set((s) => {
            const next = { ...s.taskStopSummaryByTaskId }
            for (const summary of summaries) {
              if (stopSummaryRequestByTaskId.get(summary.taskId) === requestSeq) {
                next[summary.taskId] = summary
              }
            }
            return { taskStopSummaryByTaskId: next }
          })
          return summaries
        } catch {
          const current = get().taskStopSummaryByTaskId
          return uniqueIds.flatMap((id) => (current[id] ? [current[id]] : []))
        } finally {
          if (stopSummaryRequestByKey.get(key) === requestSeq) {
            stopSummariesInFlight.delete(key)
            stopSummaryRequestByKey.delete(key)
          }
        }
      })()
      stopSummariesInFlight.set(key, request)
      return request
    },

    loadTaskCandidateChecks: async (taskIds: string[]) => {
      const uniqueIds = [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))].sort()
      if (uniqueIds.length === 0 || typeof window === 'undefined' || !window.ade) return []
      const key = uniqueIds.join(',')
      const inFlight = candidateChecksInFlight.get(key)
      if (inFlight) return inFlight

      const requestSeq = ++candidateCheckRequestSeq
      candidateCheckRequestByKey.set(key, requestSeq)
      for (const taskId of uniqueIds) candidateCheckRequestByTaskId.set(taskId, requestSeq)
      const request: Promise<TaskCandidateCheckSummaryView[]> = (async () => {
        try {
          const summaries = await window.ade.tasks.candidateCheckSummaries(uniqueIds)
          set((s) => {
            const next = { ...s.taskCandidateCheckByTaskId }
            for (const summary of summaries) {
              if (candidateCheckRequestByTaskId.get(summary.taskId) === requestSeq) {
                next[summary.taskId] = summary
              }
            }
            return { taskCandidateCheckByTaskId: next }
          })
          return summaries
        } catch {
          const current = get().taskCandidateCheckByTaskId
          return uniqueIds.flatMap((id) => (current[id] ? [current[id]] : []))
        } finally {
          if (candidateCheckRequestByKey.get(key) === requestSeq) {
            candidateChecksInFlight.delete(key)
            candidateCheckRequestByKey.delete(key)
          }
        }
      })()
      candidateChecksInFlight.set(key, request)
      return request
    },

    loadTaskBoardSummaries: async (projectId: string, taskIds: string[]) => {
      const chunks = chunkTaskIds(taskIds, 100)
      const uniqueIds = chunks.flat()
      if (!projectId || uniqueIds.length === 0 || typeof window === 'undefined' || !window.ade) return []
      const key = `${projectId}:${uniqueIds.join(',')}`
      const inFlight = boardSummariesInFlight.get(key)
      if (inFlight) return inFlight
      const requestSeq = ++boardSummaryRequestSeq
      boardSummaryRequestByKey.set(key, requestSeq)
      for (const taskId of uniqueIds) boardSummaryRequestByTaskId.set(taskId, requestSeq)
      const request = (async (): Promise<TaskBoardSummaryView[]> => {
        try {
          const responses = await Promise.all(
            chunks.map((chunk) => window.ade.tasks.boardSummaries(projectId, chunk))
          )
          const summaries = responses.flat()
          set((s) => {
            const next = { ...s.taskBoardSummaryByTaskId }
            const boardReadFailed = { ...s.boardReadFailed }
            const received = new Set(summaries.map((item) => item.taskId))
            for (const id of uniqueIds) {
              if (boardSummaryRequestByTaskId.get(id) === requestSeq) boardReadFailed[id] = !received.has(id)
            }
            for (const summary of summaries) {
              if (boardSummaryRequestByTaskId.get(summary.taskId) === requestSeq) {
                next[summary.taskId] = summary
              }
            }
            return { taskBoardSummaryByTaskId: next, boardReadFailed }
          })
          return summaries
        } catch {
          set((s) => {
            const boardReadFailed = { ...s.boardReadFailed }
            for (const id of uniqueIds) {
              if (boardSummaryRequestByTaskId.get(id) === requestSeq) boardReadFailed[id] = true
            }
            return { boardReadFailed }
          })
          const current = get().taskBoardSummaryByTaskId
          return uniqueIds.flatMap((id) => (current[id] ? [current[id]] : []))
        } finally {
          if (boardSummaryRequestByKey.get(key) === requestSeq) {
            boardSummariesInFlight.delete(key)
            boardSummaryRequestByKey.delete(key)
          }
        }
      })()
      boardSummariesInFlight.set(key, request)
      return request
    },

    loadTaskWorkContext: async (projectId: string, taskId: string, runId?: string | null) => {
      if (!projectId || !taskId || typeof window === 'undefined' || !window.ade) return null
      const key = `${projectId}:${taskId}`
      const requestSeq = ++workContextRequestSeq
      workContextRequests.set(key, requestSeq)
      try {
        const context = await window.ade.tasks.workContext(projectId, taskId, runId)
        if (!context) throw new Error("任务上下文不可用")
        if (workContextRequests.get(key) === requestSeq && context) {
          set((s) => ({
            contextReadFailed: { ...s.contextReadFailed, [taskId]: false },
            taskWorkContextByTaskId: {
              ...s.taskWorkContextByTaskId,
              [taskId]: context
            }
          }))
        }
        return context
      } catch {
        if (workContextRequests.get(key) === requestSeq) {
          set((s) => ({ contextReadFailed: { ...s.contextReadFailed, [taskId]: true } }))
        }
        return null
      }
    },

    loadTaskPlanChangeHistory: async (projectId: string, taskId: string) => {
      if (!projectId || !taskId || typeof window === 'undefined' || !window.ade) return []
      const key = `${projectId}:${taskId}`
      const requestSeq = ++planChangeHistoryRequestSeq
      planChangeHistoryRequests.set(key, requestSeq)
      try {
        const history = await window.ade.tasks.planChangeHistory(projectId, { taskId })
        if (planChangeHistoryRequests.get(key) === requestSeq) {
          set((s) => ({
            historyReadFailed: { ...s.historyReadFailed, [taskId]: false },
            taskPlanChangeHistoryByTaskId: {
              ...s.taskPlanChangeHistoryByTaskId,
              [taskId]: history
            }
          }))
        }
        return history
      } catch {
        if (planChangeHistoryRequests.get(key) === requestSeq) {
          set((s) => ({ historyReadFailed: { ...s.historyReadFailed, [taskId]: true } }))
        }
        return []
      }
    },

    detectRuntimes: async (options) => {
      // 与启动时的后台预热共用在途计数，两者同时在途时 detectingRuntimes 不会提前翻回 false
      runtimeDetectInFlight += 1
      set({ detectingRuntimes: true, error: null })
      try {
        const runtimes = await window.ade.runtimes.detect({ force: options?.force === true })
        const executorCapabilities = await window.ade.executor
          .capabilities()
          .catch(() => null)
        set((s) => ({
          runtimes,
          runtimesDetectedAt: runtimes.length > 0 ? Date.now() : s.runtimesDetectedAt,
          ...(executorCapabilities ? { executorCapabilities } : {}),
          notice: `本机 CLI 探测完成（共检测 ${runtimes.length} 项）`
        }))
        return runtimes
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return []
      } finally {
        runtimeDetectInFlight = Math.max(0, runtimeDetectInFlight - 1)
        if (runtimeDetectInFlight === 0) set({ detectingRuntimes: false })
      }
    },

    loadRuntimeBindings: async (projectId?: string) => {
      const seq = ++bindingLoadSeq
      set({ error: null })
      try {
        const runtimeBindings = await window.ade.runtimes.getBindings(projectId)
        // 项目快速切换时只让最后一次加载落地
        if (seq !== bindingLoadSeq) return get().runtimeBindings
        set({ runtimeBindings })
        return runtimeBindings
      } catch (err) {
        if (seq === bindingLoadSeq) {
          set({ error: extractErrorMessage(err) })
        }
        return []
      }
    },

    loadGlobalRuntimeBindings: async () => {
      set({ error: null })
      try {
        const globalRuntimeBindings = await window.ade.runtimes.getBindings()
        set({ globalRuntimeBindings })
        return globalRuntimeBindings
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return []
      }
    },

    setRuntimeBinding: async (input: SetRuntimeBindingInput, options?: { quiet?: boolean }) => {
      set({ error: null })
      try {
        const updated = await window.ade.runtimes.setBinding(input)
        const executorCapabilities = await window.ade.executor
          .capabilities()
          .catch(() => null)

        if (input.projectId) {
          // 项目自设：切换器 / Bot 面板只会保存当前所选项目
          if (input.projectId === get().selectedProjectId) {
            set((s) => {
              const exists = s.runtimeBindings.some((b) => b.agentRole === updated.agentRole)
              const runtimeBindings = exists
                ? s.runtimeBindings.map((b) =>
                    b.agentRole === updated.agentRole ? updated : b
                  )
                : [...s.runtimeBindings, updated]
              return { runtimeBindings }
            })
          }
        } else {
          // 全局默认：更新设置页的全局列表；若选中了项目，生效值可能随之变化，重新加载
          set((s) => {
            const exists = s.globalRuntimeBindings.some(
              (b) => b.agentRole === updated.agentRole
            )
            const globalRuntimeBindings = exists
              ? s.globalRuntimeBindings.map((b) =>
                  b.agentRole === updated.agentRole ? updated : b
                )
              : [...s.globalRuntimeBindings, updated]
            return { globalRuntimeBindings }
          })
          await get().loadRuntimeBindings(get().selectedProjectId ?? undefined)
        }

        set((s) => ({
          ...(executorCapabilities ? { executorCapabilities } : {}),
          ...(options?.quiet ? {} : { notice: '已更新执行引擎绑定' })
        }))
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    clearProjectRuntimeBinding: async (projectId: string, agentRole: AgentRole) => {
      set({ error: null })
      try {
        const binding = await window.ade.runtimes.clearProjectBinding(projectId, agentRole)
        // 回到沿用全局后重新加载生效绑定；项目已切换时有序号保护
        if (projectId === get().selectedProjectId) {
          await get().loadRuntimeBindings(projectId)
        }
        return binding
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    testRuntime: async (runtimeId: RuntimeProviderId) => {
      set({ testingRuntimeId: runtimeId, error: null })
      try {
        const result = await window.ade.runtimes.test(runtimeId)
        set((s) => ({
          runtimeTestResults: {
            ...s.runtimeTestResults,
            [runtimeId]: result
          }
        }))
        return result
      } catch (err) {
        const message = extractErrorMessage(err)
        const failedResult: RuntimeTestResult = {
          runtimeId,
          ok: false,
          durationMs: 0,
          version: null,
          output: '',
          error: message
        }
        set((s) => ({
          error: message,
          runtimeTestResults: {
            ...s.runtimeTestResults,
            [runtimeId]: failedResult
          }
        }))
        return failedResult
      } finally {
        if (get().testingRuntimeId === runtimeId) {
          set({ testingRuntimeId: null })
        }
      }
    },

    requestPublishApproval: async (taskId: string, actor?: string) => {
      set({ error: null })
      try {
        const approval = await window.ade.publish.requestApproval(taskId, actor)
        await syncProjectOperationalData(approval.projectId)
        set({ notice: `已提交发布审批：${approval.title}` })
        return approval
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    registerPublish: async (input: RegisterPublishInput) => {
      set({ error: null })
      try {
        const result = await window.ade.publish.register(input)
        await syncProjectOperationalData(result.record.projectId)
        set({
          notice: result.deduplicated
            ? `平台内容 ID「${result.record.platformContentId}」已登记过，已自动去重，不重复计入发布数。`
            : `已登记真实平台发布记录（${result.record.platformContentId}），任务已更新。`
        })
        return result
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      }
    },

    resolveApproval: async (
      id: string,
      status: 'approved' | 'rejected' | 'invalidated',
      note?: string
    ) => {
      set({ error: null })
      try {
        const updated = await window.ade.approvals.resolve(id, status, note)
        await syncProjectOperationalData(updated.projectId)
        // 05D D4 复审修正 D4-01：工作流审批卡裁决后宿主立刻把人的决定应用到运行，提示里如实说应用结果
        const relayNote = workflowDecisionRelayNote(updated)
        set({
          notice:
            (updated.kind === 'workflow_decision' && relayNote
              ? `审批「${updated.title}」：${relayNote.text}`
              : status === 'approved'
                ? `审批「${updated.title}」已批准放行`
                : status === 'invalidated' ? `审批「${updated.title}」已撤销` : `审批「${updated.title}」已驳回`)
        })
        if (updated.kind === 'workflow_decision' && updated.taskId) {
          await get().loadWorkflowStatus(updated.taskId)
        }
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    refreshWorkbench: async () => {
      const projectId = get().selectedProjectId
      if (!projectId) return
      try {
        const workbench = await window.ade.workbench.summary(projectId)
        if (get().selectedProjectId === projectId) {
          set({ workbench })
        }
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    refreshAudit: async (taskId?: string) => {
      try {
        const projectId = get().selectedProjectId ?? undefined
        const auditLogs = await window.ade.audit.list(projectId, 80, taskId)
        if (!projectId || get().selectedProjectId === projectId) {
          set({ auditLogs })
        }
      } catch (err) {
        set({ error: extractErrorMessage(err) })
      }
    },

    clearError: () => set({ error: null }),
    clearNotice: () => set({ notice: null })
  }
})
