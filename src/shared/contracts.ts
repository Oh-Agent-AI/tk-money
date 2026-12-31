import type { GoalRef, ManagerKeyResultProposal, ObjectiveProposal } from './manager-contracts'
import type { CostSource } from './cost-authorization'
import type { BrowserProxyStatus, NavigationReceipt } from './browser-harness'
import type { BotTurnMode } from './bot-turn-copy'
import type { ReviewTarget } from './review-quality'
import type { SanitizedWorkBriefSelfReport } from './work-brief'

export type MarketRegion = 'SEA' | 'US' | 'OTHER'

export type Platform = 'tiktok' | 'youtube_shorts' | 'x' | 'xiaohongshu' | 'discourse' | 'owned_site'

export type AccountKind =
  | 'tiktok_official'
  | 'tiktok_marketing'
  | 'tiktok_affiliate'
  | 'youtube_channel'
  | 'x_profile'
  | 'xiaohongshu_profile'
  | 'discourse_site'
  | 'owned_site_account'

/** Content forms a platform can carry. Not an agent role. */
export type ContentType = 'text' | 'image_post' | 'short_video' | 'article'

export type BusinessDomain = 'ecommerce' | 'saas_growth' | 'website_monetization' | 'creator'

export type BusinessGoal = 'awareness' | 'traffic' | 'conversion' | 'revenue'

/** Usage label only. Planner and KR decisions use domain and goal, not this field alone. */
export type ProjectPurpose = 'commerce' | 'promotion'

export interface BusinessProfile {
  domain: BusinessDomain
  /** null: the commercial goal is not confirmed. KR drafts must ask, not invent numbers. */
  goal: BusinessGoal | null
  skillIds: string[]
  knowledgeRefs: string[]
  purpose: ProjectPurpose
}

export interface PlatformProfile {
  id: Platform
  label: string
  /**
   * null until a landing URL is actually checked.
   * Account-level landingUrlOverride wins. TikTok and YouTube browser defaults stay
   * at their existing call sites and are not copied here as verified URLs.
   */
  defaultLandingUrl: string | null
  contentTypes: ContentType[]
  supportedMetrics: string[]
  skillIds: string[]
  accountKinds: AccountKind[]
  /** Channel role for human publish. null while the platform is not opened. */
  publishRole: AgentRole | null
  supportsProductAttachment: boolean
  /** This round does not spend on ads. */
  adsSpendEnabled: false
  /** false: registered, but account creation and planning stay closed. */
  opened: boolean
}

export const ACCOUNT_STAGES = ['setup', 'warmup', 'limited', 'selling', 'scaling', 'paused'] as const
export type AccountStage = (typeof ACCOUNT_STAGES)[number]

export type SkuTier = 'S' | 'A' | 'B'

export type TaskStatus =
  | 'todo'
  | 'running'
  | 'needs_you'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled'

export const AGENT_ROLES = [
  'coordinator',
  'research',
  'creative',
  'compliance',
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu',
  'channel_discourse',
  'growth_analyst'
] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

export type ToolRiskLevel = 'read' | 'write' | 'publish' | 'spend'

export type ApprovalKind =
  | 'publish_confirm'
  | 'stage_transition'
  | 'budget_override'
  | 'captcha_or_2fa'
  | 'first_spend'
  /** 05D D4 复审修正 D4-01：工作流审批停靠点的人工确认卡（负载绑定运行、条目、停靠点与候选摘要）。 */
  | 'workflow_decision'
  /** 管家决策卡：一问多选的 pending interaction，负载见 shared/manager-decision-contracts。 */
  | 'manager_decision'

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'invalidated' | 'resolved'

export const TASK_TYPES = ['content', 'publish', 'research', 'compliance', 'general'] as const
export type TaskType = (typeof TASK_TYPES)[number]

/**
 * How a task is carried out. Role stays a responsibility and a runtime binding.
 * New tasks store this explicitly. Null on a task means a historical row that
 * still follows the old role path.
 * 执行契约的取值与形状统一声明在 execution-contract.ts（INT-12），这里只转出类型。
 */
export type {
  ExecutionMode,
  ExecutorId,
  OutputFormat,
  OutputKind,
  OutputSpec,
  RuntimeMode,
  RuntimeProviderId,
  TaskRuntimeMode,
  TaskExecution
} from './execution-contract'
import type { RuntimeProviderId, TaskExecution } from './execution-contract'

export const TASK_PRIORITIES = ['P0', 'P1', 'P2'] as const
export type TaskPriority = (typeof TASK_PRIORITIES)[number]

export type SprintStatus = 'active' | 'closed'

export type SprintDisposition = 'move_to_backlog' | 'carry_over' | 'cancel'

export type AgentRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export type AssetVerificationStatus =
  | 'verified'
  | 'pending_verification'
  | 'missing_source'
  | 'unplayable'

/**
 * 运行时来源（目前仅 cli_dsh 填写）：
 * - bundled：TK-Money 自带、固定版本的 DSH；
 * - external：本机已安装的外部 DSH（桌面版 / PATH / npm）。
 * 其他运行时与旧 fixture 可省略此字段。
 */
export type RuntimeSource = 'bundled' | 'external'

export interface RuntimeInfo {
  id: RuntimeProviderId
  label: string
  category: 'brain' | 'media' | 'builtin'
  available: boolean
  version: string | null
  resolvedPath: string | null
  supportsNativeVideo: boolean
  supportsStructuredSchema: boolean
  supportsMediaGen: boolean
  supportsCancel: boolean
  authStatus: 'ready' | 'missing_auth' | 'unknown'
  note: string
  /** 来源（可选，兼容旧 fixture）；cli_dsh 会尽量填写，其他运行时通常缺省。 */
  source?: RuntimeSource
  /**
   * 内置引擎打包内容哈希（V1.5 引擎身份 §5.2）：只对随包分发的内置引擎填写
   * （manifest + 入口文件内容哈希）；不含应用包绝对路径。
   */
  engineContentHash?: string
  /**
   * 最近一次真实调用（完整跑了一次推理或生成）的结果；从没跑过为 null 或缺省。
   * 探测到已安装只说明命令存在，不等于能用，所以和 available 分开记录。
   */
  lastRealRun?: { ok: boolean; at: string; error: string | null } | null
  /**
   * 管家回合在这条运行时上预计走的模式（spec 管家动作化 §6.4/§8.4，宿主预测的事实，
   * 见 utility/bot/turn-mode.ts）。缺省 = 旧探测记录没带，界面不显示模式徽标。
   */
  botTurnMode?: BotTurnMode
}

export interface RuntimeBinding {
  agentRole: AgentRole
  runtimeId: RuntimeProviderId
  modelOverride: string | null
  /**
   * 推理强度（该 Agent 支持的 effort 档位，如 codex 的 medium / claude 的 high）。
   * null = 交给 Agent 自己的默认；不支持 effort 的运行时始终为 null。
   */
  effort?: string | null
  endpointId?: string | null
  mediaRuntimeId: RuntimeProviderId | null
  enableAiMediaGen: boolean
  /** 这份绑定从哪来：项目自己的覆盖，还是全局默认 */
  scope: 'project' | 'global'
  updatedAt: string
}

export interface SetRuntimeBindingInput {
  agentRole: AgentRole
  runtimeId: RuntimeProviderId
  modelOverride?: string | null
  /** 不传 = 保留现有值（切换运行时时会清空）；传 null/'' = 显式用默认 */
  effort?: string | null
  endpointId?: string | null
  mediaRuntimeId?: RuntimeProviderId | null
  enableAiMediaGen?: boolean
  /** 传入则写入该项目的覆盖；不传则改全局默认 */
  projectId?: string
}

export interface RuntimeTestResult {
  runtimeId: RuntimeProviderId
  ok: boolean
  durationMs: number
  version: string | null
  output: string
  error: string | null
}

export interface ExecutorCapability {
  agentRole: AgentRole
  supported: boolean
  supportsPause: boolean
  supportsCancel: boolean
  supportsRetry: boolean
  summary: string
}

export type CloneMode = 'fast' | 'pro'

export type ShotNarrativeRole = 'hook' | 'pain_point' | 'product_demo' | 'social_proof' | 'cta'

export type ShotSlotType = 'ai_generated' | 'factory_footage_slot' | 'image_to_video'

export interface StoryboardShot {
  shotId: string
  index: number
  startSec: number
  endSec: number
  durationSec: number
  role: ShotNarrativeRole
  slotType: ShotSlotType
  visualDesc: string
  scriptLine: string
  camera: string
  transition: string
  keyframePath: string | null
  boundAssetId: string | null
  boundAssetPath: string | null
  annotationNote: string | null
}

export interface VisualLock {
  mustKeep: string[]
  mustNot: string[]
  postOnly: string[]
}

export interface VideoProbeMeta {
  durationSec: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
}

export interface StoryboardBlueprint {
  benchmarkId: string
  mode: CloneMode
  videoMeta: VideoProbeMeta
  shots: StoryboardShot[]
  visualLock: VisualLock
  hookSummary: string
  pacingNotes: string
  /**
   * 分镜骨架的来源，必须如实：
   * - template：只按片长套了骨架模板，没有分析视频内容，口播词也是模板自带的；
   * - model_enriched：骨架仍是模板，镜头描述与口播由模型根据关键帧改写。
   * 旧数据没有这个字段，一律当作 template。
   */
  analysisSource?: 'template' | 'model_enriched'
}

export interface ImportAssetInput {
  projectId: string
  skuId?: string | null
  kind: Asset['kind']
  filePath: string
  /** 是否同时拷贝一份到项目目录的 assets/ 下 */
  copyToProject?: boolean
}

export interface AnalyzeBenchmarkInput {
  projectId: string
  platform: Platform
  sourceVideoPath: string
  title?: string
  accountHandle?: string | null
  cloneMode?: CloneMode
}

export interface RunReplicationInput {
  projectId: string
  benchmarkId: string
  taskId?: string | null
  runId?: string | null
  skuId?: string | null
  accountTrackId?: string | null
  targetShotId?: string | null
  exportTarget?: 'both' | 'ffmpeg' | 'jianying'
  enableAiMediaGen?: boolean
  mediaRuntimeId?: RuntimeProviderId | null
  /** Frozen blueprint JSON for this run. When set, export does not re-read a later edit. */
  blueprintJson?: string | null
}

export interface CloneRunResult {
  benchmarkId: string
  versionNo: number
  outputDir: string
  mp4Path: string | null
  jianyingDraftDir: string | null
  jianyingVerified: boolean
  outputLabel: string
  storyboardPath: string
  shotsRendered: number
  engine: '4a_capcut_script' | 'builtin_ffmpeg'
  warnings: string[]
  assetIds: string[]
  /**
   * 没有真实画面、被渲染成占位片的镜头（没绑定实拍素材，也没由模型生成）。
   * 非空时这份成片不是真实产出，调用方不能把它记成已生成的成片。
   */
  placeholderShotIds: string[]
}

export interface AccountCapabilities {
  canBrowse: boolean
  canPublish: boolean
  canAttachProduct: boolean
  canAutoPublish: boolean
  canSpendAds: boolean
}

export interface Project {
  id: string
  name: string
  market: MarketRegion
  category: string
  budgetDailyUsd: number
  budgetMonthlyUsd: number
  productionBudgetConfirmed?: boolean
  assetRootDir: string
  memoryPath: string
  /** 项目目录（memoryPath 所在目录，由 rowToProject 算出，不单独建列） */
  projectDir: string
  /** 项目目录是否已不存在（只在 projects.list 返回时由工具进程填充） */
  directoryMissing?: boolean
  status: 'active' | 'archived'
  isDemo: boolean
  /**
   * Stored profile. When businessProfileLegacy is true, this is the historical
   * ecommerce reading of a row that has no saved profile.
   */
  businessProfile: BusinessProfile
  /** True when the database row has no business_profile_json. */
  businessProfileLegacy: boolean
  /**
   * Creation policy: one account on this project. Historical rows are false,
   * so existing multi-account projects keep working.
   */
  singleAccount: boolean
  createdAt: string
  updatedAt: string
}

export interface CreateProjectInput {
  name: string
  market?: MarketRegion
  category: string
  budgetDailyUsd?: number
  budgetMonthlyUsd?: number
  assetRootDir?: string
  /** 可选项目目录；不传时使用应用数据目录下的默认位置 */
  projectDir?: string
  /**
   * Omit to keep the historical ecommerce reading (no stored profile).
   * Passing this object stores a profile, including an explicit null goal.
   */
  businessProfile?: {
    domain: BusinessDomain
    goal?: BusinessGoal | null
    skillIds?: string[]
    knowledgeRefs?: string[]
    purpose?: ProjectPurpose
  }
  /** Default false so existing callers can still add more than one account. */
  singleAccount?: boolean
  /** Optional first account. A promotion project does not need a SKU. */
  initialAccount?: Omit<CreateAccountTrackInput, 'projectId'>
}

export interface SetProjectDirectoryResult {
  project: Project
  memoryFileError: string | null
}

export interface Sku {
  id: string
  projectId: string
  code: string
  name: string
  category: string
  tier: SkuTier
  grossMarginRate: number // 0.0 ~ 1.0 (after COGS, logistics, platform fee, return rate)
  sellingPoints: string[]
  budgetDailyUsd: number
  createdAt: string
  updatedAt: string
}

export interface CreateSkuInput {
  projectId: string
  code: string
  name: string
  category?: string
  tier?: SkuTier
  grossMarginRate?: number
  sellingPoints?: string[]
  budgetDailyUsd?: number
}

export type ContentPackageType = 'text' | 'image_post' | 'short_video'

export interface ContentPackageInput {
  taskId: string
  type: ContentPackageType
  body: string
  assetIds: string[]
  destinationUrl?: string
  hashtags?: string[]
  videoRequirements?: { width: number; height: number; minDurationMs: number; maxDurationMs: number }
}

export interface LegacyContentPackageManifest {
  schemaVersion: 1
  type: ContentPackageType
  title: string
  body: string
  destinationUrl?: string
  hashtags: string[]
  videoRequirements?: ContentPackageInput['videoRequirements']
  media: Array<{ assetId: string; version: number; sha256: string }>
  contentHash: string
}

export type SourceEvidencePermission = 'public_authorized' | 'licensed' | 'own' | 'unknown'

export interface SourceEvidence {
  sourceId: string
  canonicalUrl: string
  retrievedAt: string
  evidenceHash: string
  /** SHA-256 of the precise derived material delivered to a reviewer (v2 quality gate). */
  materialSha256?: string
  jurisdiction?: string
  locator?: string
  permission: SourceEvidencePermission
  freshness?: string
}

export interface ArticleCandidateManifest {
  schemaVersion: 2
  type: 'article'
  title: string
  summary: string
  bodyMarkdown: string
  categoryKey: string
  tags: string[]
  locale: string
  jurisdictions: string[]
  sources: SourceEvidence[]
  checkedAt: string
  attribution: { authorId: string; editorialDisclosure: string }
  contentHash: string
}

export type ContentPackageManifest = LegacyContentPackageManifest | ArticleCandidateManifest

export interface ArticlePackageInput {
  taskId: string
  title?: string
  summary: string
  bodyMarkdown: string
  categoryKey: string
  tags?: string[]
  locale?: string
  jurisdictions?: string[]
  sources: SourceEvidence[]
  checkedAt?: string
  attribution: { authorId: string; editorialDisclosure: string }
}

export type PublishPolicyMode = 'target_review' | 'review_then_publish' | 'auto_publish'

export interface PublishTargetConfig {
  id: string
  projectId: string
  accountTrackId: string
  connectorId: string
  connectorVersion: string
  siteId: string
  siteUrl: string
  categoryId: string
  apiUsername: string
  credentialRef: string
  mode: PublishPolicyMode
  autoPublishEnabled: boolean
  /** User opted in to dispatch after exact publish approval; not preauthorization. */
  dispatchAfterApproval: boolean
  targetReviewCapability: 'unavailable' | 'verified'
  policyVersion: string
  createdAt: string
  updatedAt: string
}

export interface ConfigurePublishTargetInput {
  accountTrackId: string
  connectorId: string
  connectorVersion?: string
  siteId: string
  siteUrl: string
  categoryId: string
  apiUsername: string
  mode?: PublishPolicyMode
  dispatchAfterApproval?: boolean
  /** Optimistic edit fence: null means expect no target, string means exact current policy version. */
  expectedPolicyVersion?: string | null
}

export interface ExternalEffectOperation {
  id: string
  operationKey: string
  projectId: string
  taskId: string
  accountTrackId: string
  artifactId: string
  artifactVersion: number
  contentHash: string
  connectorId: string
  siteId: string
  categoryId: string
  action: string
  requestHash: string
  attempt: number
  leaseOwner: string | null
  leaseExpiresAt: string | null
  status: string
  receiptJson: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export interface ExecuteControlledPublishInput {
  taskId: string
  actor?: string
}

export interface ReconcilePublishOperationInput {
  operationKey: string
  actor?: string
}

export interface Asset {
  id: string
  projectId: string
  skuId: string | null
  taskId: string | null
  runId: string | null
  versionNo: number
  inputHash: string | null
  outputLabel: string | null
  /** 文件技术核验状态；人工业务认可由任务验收记录表达，当前交付版本由 task.targetArtifactId 表达。 */
  verificationStatus: AssetVerificationStatus
  kind:
    | 'raw_footage'
    | 'product_image'
    | 'generated_video'
    | 'jianying_draft'
    | 'audio'
    | 'document'
    | 'text'
    | 'image'
    | 'structured_data'
    | 'content_package'
  filePath: string
  sha256: string
  durationMs: number | null
  metadataJson: string
  createdAt: string
}

export interface Benchmark {
  id: string
  projectId: string
  platform: Platform
  sourceUrl: string
  accountHandle: string | null
  title: string
  cloneMode: CloneMode
  blueprintJson: string | null
  visualLockJson: string | null
  createdAt: string
}

export interface AccountTrack {
  id: string
  projectId: string
  name: string
  platform: Platform
  accountKind: AccountKind
  partitionId: string
  proxyUrl: string | null
  /** Secrets Store key when this account has encrypted proxy credentials; never the plaintext. */
  proxyCredentialRef?: string | null
  stage: AccountStage
  objectiveTitle: string
  objectiveTarget: number
  objectiveCurrent: number
  objectiveUnit: string
  dailyPublishLimit: number
  minPublishIntervalMin: number
  dailyBudgetUsd: number
  capabilities: AccountCapabilities
  statusLight: 'idle' | 'running' | 'needs_you' | 'error' | 'done'
  /** Account-level landing page. Null means no override; unverified defaults are not invented. */
  landingUrlOverride: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateAccountTrackInput {
  projectId: string
  name: string
  platform: Platform
  accountKind: AccountKind
  proxyUrl?: string | null
  stage?: AccountStage
  objectiveTitle?: string
  objectiveTarget?: number
  objectiveUnit?: string
  dailyPublishLimit?: number
  minPublishIntervalMin?: number
  dailyBudgetUsd?: number
  landingUrlOverride?: string | null
}

export type TaskOriginKind =
  | 'plan'
  | 'lightweight_delegation'
  | 'manual'
  | 'chat_promotion'

export interface SaveMessageDraftInput {
  projectId: string
  messageId: string
  taskId?: string | null
  title: string
  format?: 'md' | 'txt'
}

export interface SaveMessageDraftResult {
  asset: Asset
  deduplicated: boolean
}

export interface PromoteDelegationToTaskInput {
  projectId: string
  sourceMessageId: string
  title: string
  deliverable: string
  acceptanceCriteria: string[]
  assigneeMemberId?: string | null
  requestId?: string | null
  /** 若提供，则在建单后调用解耦的 saveMessageDraft 登记草稿（不改变任务状态或 targetArtifactId）。 */
  saveReplyMessageId?: string | null
  draftFormat?: 'md' | 'txt'
}

export interface SubmitTaskCandidateInput {
  projectId: string
  taskId: string
  assetId: string
  actor?: string
  summary?: string
}

export interface SubmitTaskCandidateResult {
  task: Task
  asset: Asset
}

export interface PromoteDelegationToTaskResult {
  task: Task
  asset: Asset | null
  obligationId: string
  followupCreated: boolean
  deduplicated: boolean
}

export interface Task {
  id: string
  projectId: string
  accountTrackId: string | null
  skuId: string | null
  benchmarkId: string | null
  parentTaskId: string | null
  sprintId: string | null
  addedInSprint: boolean
  taskType: TaskType
  title: string
  deliverable: string
  description: string
  assignee: string
  /** v52 稳定任务归属成员 ID（权威）；assignee 保留为兼容显示文本。 */
  assigneeMemberId?: string | null
  priority: TaskPriority
  blockedReason: string | null
  acceptanceCriteria: string[]
  reviewFeedback: string | null
  publishCopy: string | null
  targetArtifactId: string | null
  reviewTarget?: ReviewTarget | null
  agentRole: AgentRole
  skills: string[]
  /** Null on historical tasks: dispatch still follows the role. */
  execution: TaskExecution | null
  /** Set when execution JSON is present but illegal. Never treated as a historical task. */
  executionContractError: string | null
  /** 任务为什么存在（经营型 Manager，SPEC V1.1 §7.3）；NULL 表示历史任务。 */
  objectiveId?: string | null
  /** 贡献的 KR / 目标引用；NULL 表示历史任务或未声明。 */
  contributesTo?: GoalRef[] | null
  /** 任务引用的输入（已有资料与上游交付）；NULL 表示未声明。 */
  inputRefs?: string[] | null
  status: TaskStatus
  stepCursor: string | null
  estimatedCostUsd: number
  actualCostUsd: number
  actualCostRecorded?: boolean
  retryCount: number
  outputSummary: string | null
  errorMessage: string | null
  isDemo: boolean
  originKind?: TaskOriginKind
  sourceMessageId?: string | null
  obligationId?: string | null
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateTaskInput {
  projectId: string
  accountTrackId?: string | null
  skuId?: string | null
  benchmarkId?: string | null
  parentTaskId?: string | null
  /** 内部创建参数：由 DB Agent 在同一事务写入全部任务依赖关系。 */
  dependsOnTaskIds?: string[]
  sprintId?: string | null
  taskType?: TaskType
  title: string
  deliverable?: string
  description?: string
  assignee?: string
  assigneeMemberId?: string | null
  priority?: TaskPriority
  blockedReason?: string | null
  acceptanceCriteria?: string[]
  publishCopy?: string | null
  targetArtifactId?: string | null
  reviewTarget?: ReviewTarget | null
  agentRole: AgentRole
  skills?: string[]
  /** Omit for historical-style rows. New plans pass an explicit contract. */
  execution?: TaskExecution | null
  objectiveId?: string | null
  contributesTo?: GoalRef[] | null
  inputRefs?: string[] | null
  estimatedCostUsd?: number
  isDemo?: boolean
  originKind?: TaskOriginKind
  sourceMessageId?: string | null
  obligationId?: string | null
}

export interface UpdateTaskInput {
  taskId: string
  title?: string
  deliverable?: string
  description?: string
  assignee?: string
  assigneeMemberId?: string | null
  priority?: TaskPriority
  accountTrackId?: string | null
  skuId?: string | null
  benchmarkId?: string | null
  sprintId?: string | null
  blockedReason?: string | null
  acceptanceCriteria?: string[]
  publishCopy?: string | null
  targetArtifactId?: string | null
  objectiveId?: string | null
  contributesTo?: GoalRef[] | null
  inputRefs?: string[] | null
  actor?: string
}

export interface TransitionTaskInput {
  taskId: string
  toStatus: TaskStatus
  actor?: string
  reason?: string
  summary?: string
  bypassReason?: string
  /**
   * V1.5 工作简报：成员本轮的自述（已经宿主清洗），与 summary 同生同灭——执行器登记交付的
   * 同一次流转带进来，经 noteTaskMemberWork 传给回合收口落进 brief_json。简报永远不影响交付：
   * 不传、传 null 或清洗后为空都只影响自述状态，任务照常流转。
   */
  memberBrief?: SanitizedWorkBriefSelfReport | null
}

export interface ReviewTaskInput {
  taskId: string
  decision: 'approve' | 'reject'
  feedback?: string
  actor?: string
  /**
   * V1.5-02 AT43 / 审查 FIX-01：审批人所审阅的候选版本，取卡片或详情上显示的任务 targetArtifactId；
   * null 表示审批时任务没有绑定候选。验收通过与退回都由宿主核对它仍是当前候选——返工换了
   * 候选，旧窗口的决定不能作用于新产物。
   * 验收通过在省略时沿用原有核验（兼容历史内部调用）；退回在任务已有绑定候选（targetArtifactId
   * 非空）时必须携带非空 candidateArtifactId，只有历史无候选任务允许省略或传 null。
   */
  candidateArtifactId?: string | null
  /** 调用方看到的候选产物版本号（asset.versionNo）；提供时宿主一并核对。 */
  candidateVersionNo?: number
}

/**
 * V1.5-02 AT43：宿主因「审批针对的候选已不是当前候选」拒绝验收时的原因前缀。
 * 渲染层据此识别这类冲突：刷新数据让卡片显示当前候选，同时保留操作说明。
 */
export const REVIEW_CANDIDATE_CHANGED_PREFIX = '候选版本已变化：'

/**
 * 审查 FIX-03：退回后的真实执行结果，不把一个 todo 状态描述成已重新执行。
 * - not_applicable：本次不是退回（验收通过）；
 * - pending_manual：已退回待修改，未自动启动（人工任务、不可自动执行、缺可用 Runtime、或工作流自动启动未开启）；
 * - queued：Project Loop 已明确接收调度，等待启动（尚未登记新运行）；
 * - started：已启动或登记返工，有真实运行回执（AgentRun 的 runId 或 Workflow 的 workflowRunId 非空）；
 * - start_failed：退回已生效，但返工未能启动或该次运行失败。
 */
export type ReviewReworkState =
  | 'not_applicable'
  | 'pending_manual'
  | 'queued'
  | 'started'
  | 'start_failed'

export interface WorkflowScheduleReceipt {
  readonly accepted: boolean
  readonly alreadyRunning: boolean
  readonly blockedReason: string | null
}

export interface ReviewTaskReceipt {
  readonly decision: 'approve' | 'reject'
  readonly taskStatus: TaskStatus
  readonly candidateArtifactId: string | null
  readonly candidateVersionNo: number | null
  readonly rework: ReviewReworkState
  /** 面向用户的如实说明：含未启动原因、排队状态、运行标识或失败原因 */
  readonly message: string
  /** 本次返工相关的 AgentRun id（有真实运行记录才非空） */
  readonly runId: string | null
  readonly runStatus: AgentRunStatus | null
  /** Workflow 返工登记的运行 ID；与 AgentRun 分开，避免界面误打开普通运行历史 */
  readonly workflowRunId: string | null
}

export interface ReviewTaskResult {
  readonly task: Task
  readonly receipt: ReviewTaskReceipt
}

export interface Sprint {
  id: string
  projectId: string
  name: string
  goal: string
  startDate: string
  endDate: string
  status: SprintStatus
  createdAt: string
  closedAt: string | null
}

export interface CreateSprintInput {
  projectId: string
  name: string
  goal: string
  startDate: string
  endDate: string
  taskIds?: string[]
}

export interface CloseSprintInput {
  sprintId: string
  dispositions: Record<string, SprintDisposition>
  nextSprint?: {
    name: string
    goal: string
    startDate: string
    endDate: string
  } | null
  actor?: string
}

export interface SprintSnapshot {
  id: string
  sprintId: string
  projectId: string
  name: string
  goal: string
  startDate: string
  endDate: string
  deliveredArtifactCount: number
  registeredPublishCount: number
  completedTaskCount: number
  carriedOverCount: number
  returnedToBacklogCount: number
  cancelledCount: number
  snapshotJson: string
  createdAt: string
}

export interface PromptReferenceTrace {
  kind: 'skill' | 'knowledge' | 'memory' | 'artifact'
  id: string
  status: 'included' | 'truncated' | 'missing' | 'omitted' | 'indexed'
  version?: string
  source?: string
  contentHash?: string
  sentHash?: string
  sentChars?: number
  /** Whether the input was sent, actually read, indexed or omitted. */
  delivery?: 'sent' | 'read' | 'indexed' | 'omitted'
  byteLength?: number
  readRanges?: Array<{ offset: number; size: number; sha256: string; chunkSha256: string }>
  readBytes?: number
  readComplete?: boolean
  /** V1.4 R4 SK-01/02：技能是任务显式选择，还是平台/领域/通用候选。 */
  selectedBy?: 'chosen' | 'platform_suggested' | 'domain_suggested' | 'candidate'
  /** 未发送正文或不适用时的具体原因，便于区分 missing / omitted / truncated。 */
  omissionReason?: string
  /** truncated 或分段发送时，下一段正文的起始字符偏移（与 sentChars 同口径）。 */
  nextOffset?: number
}

/**
 * 05D D2：启动一项工作流任务的返回值（05D 规格 §4.2「手动启动和 Manager 自动推进必须走同一路由」）。
 * 登记之后立即返回，运行在后台推进；不是 {task, run}，不为兼容伪造 AgentRun。Project Loop、
 * 管家入口与 IPC 用同一个形状。
 */
export interface WorkflowAcceptedResult {
  kind: 'workflow_accepted'
  taskId: string
  runId: string
  revision: number
  /** 同一次启动之前已经登记过：拿回的是原运行的关联，没有新建运行。 */
  deduplicated: boolean
}

/** 手动启动任务的返回值：普通任务带 AgentRun，工作流任务只有启动关联。 */
export type RunTaskExecutorResult = { task: Task; run: AgentRun } | WorkflowAcceptedResult

/** 05D D2：区分「工作流已登记」与「通用执行器跑完」。 */
export function isWorkflowAcceptedResult(result: RunTaskExecutorResult): result is WorkflowAcceptedResult {
  return 'kind' in result && result.kind === 'workflow_accepted'
}

/**
 * 审查 FIX-05：宿主批量返回的单任务未解决停止风险摘要（看板与对账入口共用）。
 * stopUnverified 覆盖宿主任务/运行停止门禁与 Worker 租约停止阻断；界面据此提示对账并禁用重试/转交。
 */
export interface CandidateCheckState {
  readonly pending: boolean
  readonly failed: boolean
  readonly verified: boolean
}

export interface TaskQualityCheckView {
  readonly reviewTaskId: string
  readonly title: string
  readonly required: boolean
  readonly status: TaskStatus
  readonly verdict: 'pass' | 'changes_required' | 'inconclusive' | null
  readonly reportArtifactId: string | null
  readonly reason: string | null
  /** D5-D：当前质检实例绑定的候选版本、尝试次数与报告是否已登记（只读投影）。 */
  readonly candidateVersionNo?: number | null
  readonly attempt?: number | null
  readonly reportRegistered?: boolean
}

export interface TaskQualitySummaryView {
  readonly requiredTotal: number
  readonly requiredPassed: number
  readonly checks: readonly TaskQualityCheckView[]
  readonly blockers: readonly { reviewTaskId: string; code: string; reason: string }[]
}

export interface TaskCandidateCheckSummaryView extends CandidateCheckState {
  readonly taskId: string
  readonly projectId: string
  readonly targetArtifactId: string | null
  readonly candidateRunId: string | null
  readonly candidateArtifactIds: readonly string[]
  readonly quality?: TaskQualitySummaryView
}

export interface TaskStopSummaryView {
  readonly taskId: string
  readonly projectId: string
  readonly stopUnverified: boolean
  readonly reason: string | null
}

export interface AgentRun {
  id: string
  taskId: string
  projectId: string
  agentRole: AgentRole
  runtimeId: RuntimeProviderId
  modelUsed: string | null
  logPath: string | null
  triggeredBy: string
  status: AgentRunStatus
  inputVersion: string | null
  promptReferences?: PromptReferenceTrace[]
  summary: string | null
  artifactIds: string[]
  errorMessage: string | null
  /** 实际成本（USD）；null 表示成本未知，不能按 0 处理（SPEC V1.1 §9.3）。 */
  costUsd: number | null
  actualCostRecorded?: boolean
  retryOfRunId: string | null
  startedAt: string
  finishedAt: string | null
  /** 停止结果未核实/停止请求处理中：持久化在 Run 上，不随 Task 状态或 blockedReason 被改写而消失。 */
  stopBlockedReason?: string | null
  stopBlockedAt?: string | null
  launchRequested?: import('./aie-host-observation').LaunchSide | null
  launchEffective?: import('./aie-host-observation').LaunchSide | null
}

// ==================== Agent Sessions（常驻会话） ====================

export type AgentSessionStatus = 'active' | 'closed' | 'failed' | 'retired_legacy'

export type AgentSessionEventType =
  | 'text'
  | 'thought'
  | 'tool'
  | 'plan'
  | 'usage'
  | 'permission'
  | 'permission-answer'
  | 'turn-end'
  | 'error'
  /** 用户自己发的消息；由会话服务在每回合开始前落库 */
  | 'user'
  /** 会话级系统提示（例如原生会话续接失败后在新会话中继续） */
  | 'notice'

/** notice 事件的载荷类型 */
export type AgentSessionNotice = {
  kind: 'native_session_replaced'
}

/** 会话标题来源：model = Agent 起名，user = CEO 手动改名 */
export type AgentSessionTitleSource = 'model' | 'user'

/** 会话给哪个界面用：bot = 项目 Bot 的对话回合，panel = Agent 会话面板 */
export type AgentSessionSurface = 'bot' | 'panel'

/**
 * 会话用途（与 surface 分开）：interactive = 面板/Bot 的交互聊天；
 * task_run = 业务 Run 的根执行会话，只由 Run 归属与复用规则管理，不进聊天列表、不被 open() 复用。
 */
export type AgentSessionPurpose = 'interactive' | 'task_run'

/** Bot 回合所处的阶段（含换会话前整理摘要）；面板会话为 null */
export type AgentSessionPhase = 'interpret' | 'plan' | 'summarize'

/** 驱动在回合里报告的阶段：已提交、思考中、输出中。只推给界面，不落库 */
export type AgentSessionStage = 'submitted' | 'thinking' | 'writing'

/**
 * 用量来源：
 * - host_request：宿主发起一次原生执行/推理请求（请求次数，不等同底层模型调用次数）；
 * - root_turn：驱动报告的根回合用量；
 * - tree：覆盖整棵子代理执行树的树级用量（当前 DSH ACP 明确不支持）。
 */
export type AgentUsageSource = 'host_request' | 'root_turn' | 'tree'

/** 用量覆盖范围；unknown 表示没有可信测量，字段缺失或 null 时不得按 0 解释。 */
export type AgentUsageCoverage = 'complete' | 'partial' | 'unknown'

/** 成本可知性；unknown 时 costUsd 必须为 null，不得按 0 计。 */
export type AgentCostStatus = 'known' | 'unknown'

/** 驱动在回合结束时带回的用量；字段都是可选的，不同驱动能给到的不同 */
export interface AgentTurnUsage {
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  reasoningOutputTokens?: number
  totalTokens?: number
  /** 模型的上下文窗口大小（token） */
  contextWindow?: number
  /** REL-07：这份用量覆盖的来源；缺省由归一化按 root_turn 处理 */
  source?: AgentUsageSource
  /** REL-07：覆盖范围；complete / partial / unknown */
  coverage?: AgentUsageCoverage
  /** REL-07：成本（USD）；未知为 null，不能按 0 计 */
  costUsd?: number | null
  /** REL-07：成本可知性 */
  costStatus?: AgentCostStatus
  /**
   * REL-07：ACP `usage_update {used,size}` 之类的上下文占用量。
   * 它不是 token 消耗，不得映射到 inputTokens/outputTokens/totalTokens。
   */
  contextOccupancy?: { used: number; size: number }
}

export interface AgentSession {
  id: string
  projectId: string
  agentRole: AgentRole
  runtimeId: RuntimeProviderId
  /** Agent 自己的 session id（DSH 的 sessionId），用于 session/resume */
  nativeSessionId: string | null
  modelOverride: string | null
  effort: string | null
  endpointId?: string | null
  status: AgentSessionStatus
  /** 会话保存的标题（为空时在列表里按首条用户消息现算） */
  title: string | null
  /** 标题来源：model 或 user；未保存标题时为 null */
  titleSource: AgentSessionTitleSource | null
  /** 启动 Agent 时的工作目录；为空表示沿用升级前默认目录 */
  workDir: string | null
  createdAt: string
  updatedAt: string
  lastActiveAt: string
  /** 这个会话给哪个界面用（v11 起必填；v10 的旧记录在迁移里补成 panel） */
  surface: AgentSessionSurface
  /** 这个会话用来做什么（v37 起必填；旧记录在迁移里补成 interactive） */
  purpose: AgentSessionPurpose
  /** v55 起宿主维护的会话归属；旧调用方可不传，读取时由迁移与绑定写入补齐 */
  ownerKind?: AgentSessionOwnerKind
  ownerRef?: string
  /** 成员工作上下文会话归属；普通 Bot/面板会话为 null */
  memberId?: string | null
  contextKey?: string | null
}

export type AgentSessionOwnerKind = 'manager' | 'member' | 'run' | 'legacy'

export interface CreateAgentSessionInput {
  projectId: string
  agentRole: AgentRole
  runtimeId: RuntimeProviderId
  nativeSessionId?: string | null
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  status?: AgentSessionStatus
  surface?: AgentSessionSurface
  /** 默认 interactive */
  purpose?: AgentSessionPurpose
  ownerKind?: AgentSessionOwnerKind
  ownerRef?: string
}

export interface UpdateAgentSessionInput {
  nativeSessionId?: string | null
  modelOverride?: string | null
  effort?: string | null
  status?: AgentSessionStatus
  lastActiveAt?: string
}

export interface AgentSessionEvent {
  id: string
  sessionId: string
  seq: number
  type: AgentSessionEventType
  payload: unknown
  createdAt: string
}

export interface OpenAgentSessionInput {
  projectId: string
  agentRole: AgentRole
  runtimeId?: RuntimeProviderId
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  /** 默认 panel */
  surface?: AgentSessionSurface
  /** 新建：同一个引擎已经有在线会话也先把它结束、另开一个（旧会话仍在列表里，可以续接） */
  fresh?: boolean
  /** D5-E E2：宿主验证过的团队成员 ID；提供后按 memberId + contextKey 隔离会话与缓存 */
  memberId?: string
  /** D5-E E2：成员内工作线键；默认 TEAM_DEFAULT_CONTEXT_KEY */
  contextKey?: string
  taskId?: string | null
  runId?: string | null
}

/** 业务 Run 的原生根会话入口：runId 指向宿主已登记的 AgentRun，归属由 Run/Task 推导 */
export interface OpenRunAgentSessionInput {
  runId: string
  /**
   * 显式续接已有 task_run 会话（新 Run 复用旧 Session），必须与旧链接的
   * inputVersion / configurationFingerprint / workDir 完全一致；不传则新 Run 新建自己的根会话。
   */
  sessionId?: string
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  inputVersion?: string | null
  configurationFingerprint?: string | null
  workDir?: string | null
  /** D5-E E2：宿主验证过的团队成员 ID 与上下文键 */
  memberId?: string
  contextKey?: string
  /** 阶段 D：宿主声明父子归属；二选一，来源不能由模型自报 */
  parentSessionId?: string | null
  parentTurnId?: string | null
}

/** Run ↔ Session 的显式归属：一个 Run 一条根会话链接；同一 Session 可被多个 Run 顺序复用（须校验快照） */
export interface AgentSessionRunLink {
  runId: string
  sessionId: string
  taskId: string
  projectId: string
  inputVersion: string | null
  configurationFingerprint: string | null
  workDir: string | null
  createdAt: string
}

export interface AgentSessionSendResult {
  stopReason: string
  text: string
  /** 驱动能给到时的本回合用量 */
  usage?: AgentTurnUsage | null
  modelUsed?: string | null
  /** Present only when the engine reported a rateLimit observation. Missing stays unknown. */
  rateLimit?: import('./aie-host-observation').RateLimitObservation | null
}

/** Agent 会话列表里的一行：会话记录，加上给人看的标题 */
export interface AgentSessionSummary extends AgentSession {
  /** 显示用的标题：优先使用保存的标题，没有则由第一条用户消息推出来 */
  title: string
  /** 保存标题的来源（使用首条消息推导时为 null） */
  titleSource: AgentSessionTitleSource | null
  /** 用户在这个会话里发过的消息条数 */
  messageCount: number
  /** 最后一条用户或 Agent 正文，列表副标题用；可能为空 */
  lastMessagePreview?: string
  /** 常驻进程此刻在本应用里；为 false 时（例如重启之后）发消息会按原生会话 id 续接 */
  resident: boolean
}

/** 事件/状态的回合归属：known=驱动模式或宿主标识可核对；unknown=协议无法核对 */
export type AgentTurnAttribution = 'known' | 'unknown'

export type AgentTurnState = 'queued' | 'running'

/** 宿主活动/排队回合记录的可读快照；可信 runId 只由宿主绑定，交互式会话为 null */
export interface AgentSessionTurnSnapshot {
  sessionId: string
  runId: string | null
  turnId: string
  attemptId: string
  state: AgentTurnState
  attribution: AgentTurnAttribution
  cancellable: boolean
  /** 协议提供的原生 turn id（例如 Codex）；协议不提供或未收到时为 null */
  driverTurnId: string | null
  startedAt: number | null
}

export interface AgentSessionEventRecord {
  sessionId: string
  event: AgentSessionEvent
  /** 以下三项由会话服务填，给界面按项目和用途过滤用 */
  projectId: string
  surface: AgentSessionSurface
  phase: AgentSessionPhase | null
  /** 回合归属元数据（可选；历史/旧记录缺省按 unknown 容错读取） */
  turnId?: string | null
  attemptId?: string | null
  runId?: string | null
  attribution?: AgentTurnAttribution
}

/** 驱动报告的阶段变化；只推给界面，不落库 */
export interface AgentSessionStatusRecord {
  sessionId: string
  projectId: string
  surface: AgentSessionSurface
  phase: AgentSessionPhase | null
  stage: AgentSessionStage
  at: number
  /** 回合归属元数据（可选；协议无法核实时为 null / unknown） */
  turnId?: string | null
  attemptId?: string | null
  runId?: string | null
  attribution?: AgentTurnAttribution
  /** 这是同一条会话上对前一次不合格输出的格式修复回合（spec 5.3）；普通回合不写这个字段 */
  repair?: boolean
}

export interface ManualPublishReceipt {
  approvalId: string
  evidenceRef: string
  artifactVersion: number
  contentHash: string
}

export interface PublishRecord {
  id: string
  projectId: string
  taskId: string
  accountTrackId: string
  artifactId: string | null
  platform: Platform
  platformContentId: string
  publishedUrl: string | null
  source: 'manual_registration' | 'platform_api'
  registeredBy: string
  publishedAt: string
  manualReceipt?: ManualPublishReceipt | null
  connectorId?: string | null
  siteNamespace?: string | null
  postId?: string | null
  operationKey?: string | null
  outcome?: string | null
  artifactVersion?: number | null
  contentHash?: string | null
  createdAt: string
}

export interface RegisterPublishInput {
  taskId: string
  accountTrackId: string
  artifactId?: string | null
  platformContentId: string
  publishedUrl?: string | null
  registeredBy?: string
  evidenceRef?: string
  publishedAt?: string
}

export interface PlanScope {
  accountTrackIds?: string[]
  skuIds?: string[]
  sprintId?: string | null
  learningRequired?: boolean
}

export interface PlanWorkOrderLink {
  orderId: string
  purpose: 'direct' | 'support' | 'exploration'
  criterionIds?: string[]
  /** 计划内支撑的下游任务 key 或已存在任务 ID（仅 purpose="support" 时使用）。 */
  supportsKeys?: string[]
  purposeNote?: string
  question?: string | null
  stopCondition?: string | null
  reviewAt?: string | null
  resourceLimit?: string | null
}

export interface PlanPreviewItem {
  assigneeMemberId?: string | null
  key: string
  title: string
  deliverable: string
  description: string
  taskType: TaskType
  agentRole: AgentRole
  accountTrackId: string | null
  accountName: string | null
  accountStage: AccountStage | null
  skuId: string | null
  skuCode: string | null
  skills: string[]
  estimatedCostUsd: number
  requiresHumanConfirm: boolean
  humanConfirmNote: string | null
  dependsOnKey: string | null
  /** 计划内全部显式上游 key；与 dependsOnKey 同传时去重后必须恰为同一项。 */
  dependsOnKeys?: string[]
  /** D5 A2：普通任务按输入端口声明的上游输出绑定（workflow_kit 使用 execution.workflow.bindings）。 */
  artifactBindings?: Readonly<Record<string, { from: 'task'; taskKey: string; outputKey: string }>>
  /** 显式关联已确认工单基线（确认计划或补丁时在同事务写入 work_order_task_links，不伪造未声明归属）。 */
  workOrderLink?: PlanWorkOrderLink
  reviewTarget?: ReviewTarget
  executorSupported: boolean
  /** Verified by the host, optionally proposed by the planner. */
  execution?: TaskExecution
  /** 这项任务为什么存在（经营型 Manager 联合规划，可选） */
  objective?: string
  /** 贡献的 KR / 目标引用（可为提案内局部 key，确认时映射为真实 ID） */
  contributesTo?: GoalRef[]
  priority?: TaskPriority
  /** 已有资料与上游交付引用 */
  inputRefs?: string[]
  /** 规划时声明的执行能力要求（须在 plannerExecutionCapabilities 能力表中） */
  requiredCapabilities?: string[]
  /** 工作流 Kit 任务的静态试算结果（05D D1）；由宿主计算并盖章，模型提交的同名一律丢弃 */
  workflowTrial?: WorkflowTrialSummary
}

/**
 * 工作流 Kit 任务的静态试算摘要：只用 Kit 原文、绑定与宿主登记记录推导，不调用任何执行器。
 * planHash 与运行确认摘要同源，启动时按当前状态重算比对；输出检查列出宿主会执行的检查名。
 */
export interface WorkflowTrialSummary {
  readonly kitId: string
  readonly version: string
  /** Kit 规范化内容的摘要，与试算的模板段一致 */
  readonly contentHash: string
  readonly planHash: string
  /** 本次运行的条目数（05 一个输入一个条目） */
  readonly maxExpansion: number
  /** 条目标识由输入身份派生：重试不重排，输入换了就是另一个条目 */
  readonly items: ReadonlyArray<{
    readonly itemId: string
    readonly inputs: ReadonlyArray<{ readonly port: string; readonly from: 'literal' | 'asset' }>
  }>
  readonly requiredCapabilities: readonly string[]
  /** 调用前必须落意图、写回执的步骤（agent 委派与计量工具） */
  readonly meteredOps: readonly string[]
  readonly humanDocks: ReadonlyArray<{ readonly stepId: string; readonly actions: readonly string[] }>
  readonly unknowns: readonly string[]
  readonly outputChecks: ReadonlyArray<{ readonly output: string; readonly checks: readonly string[] }>
  /** 现在能否启动；不能时列出原因。静态试算不要求有真实 Runtime，执行则必须就绪 */
  readonly execution: { readonly ready: boolean; readonly reasons: readonly string[] }
}

export interface PlanLearning {
  evidence: Array<{ memoryId: string; retrospectiveId: string; contentHash: string }>
  hypotheses: string[]
  verificationPlan: string
}

export interface PlanPreview {
  previewToken: string
  projectId: string
  /** 预览来源（INT-14）：由哪个入口生成；旧预览缺省按 coordinator。 */
  source?: PlanPreviewSource
  prompt: string
  scope: PlanScope
  summary: string
  items: PlanPreviewItem[]
  totalEstimatedCostUsd: number
  accountStageSnapshot: Record<string, AccountStage>
  warnings: string[]
  createdAt: string
  // 项目还没有进行中的目标时，Bot 随计划一起提出的本周期 OKR 草案；确认计划即生效
  learning?: PlanLearning
  okrDraft: OkrDraft | null
  /** 经营型 Manager 联合提案：目标、KR、策略与假设（均为可选，缺省时保持既有计划行为） */
  objectiveProposal?: ObjectiveProposal
  keyResultProposals?: ManagerKeyResultProposal[]
  strategy?: string
  hypotheses?: string[]
  assumptions?: string[]
}

export interface ConfirmPlanInput {
  previewToken: string
  projectId: string
  sprintId?: string | null
  selectedKeys?: string[]
  actor?: string
}

export interface WorkbenchSummary {
  projectId: string
  pendingApprovals: Approval[]
  blockedTasks: Task[]
  failedTasks: Task[]
  reviewTasks: Task[]
  totalActionCount: number
}

export interface Approval {
  id: string
  projectId: string
  accountTrackId: string | null
  taskId: string | null
  artifactId: string | null
  copyHash: string | null
  kind: ApprovalKind
  title: string
  detail: string
  screenshotPath: string | null
  payloadJson: string
  status: ApprovalStatus
  decisionNote: string | null
  invalidatedReason: string | null
  createdAt: string
  resolvedAt: string | null
}

export type ActualCostCategory = 'production' | 'advertising' | 'human_time' | 'income'

export type ProductionReservationStatus = 'reserved' | 'settled' | 'released' | 'expired'

export interface ProductionReservationReceipt {
  id: string
  amountUsd: number | null
  amount: number | null
  currency: string | null
  evidenceRef: string | null
  occurredAt: string
  createdAt: string
}

export interface ProductionReservation {
  id: string
  projectId: string
  taskId: string | null
  runId: string | null
  accountTrackId: string | null
  skuId: string | null
  toolName: string
  provider: string
  operationKey: string
  maxUsd: number
  estimateUsd: number | null
  capEvidenceRef: string
  receiptId: string | null
  status: ProductionReservationStatus
  expiresAt: string
  resolvedAt: string | null
  releaseReason: string | null
  createdAt: string
  updatedAt: string
  /** 已绑定 receipt 的金额摘要（待对账时 amountUsd 为空） */
  receipt: ProductionReservationReceipt | null
  /** 这笔预占对应的自动化授权（INT-16）；Worker 的工具预占为 null */
  authorizationId?: string | null
}

export interface ProductionReservationFilter {
  status?: ProductionReservationStatus | ProductionReservationStatus[]
  accountTrackId?: string | null
  skuId?: string | null
  taskId?: string | null
  runId?: string | null
  scope?: {
    accountTrackId?: string | null
    skuId?: string | null
  }
}

export interface ActualCostInput {
  projectId: string
  taskId?: string
  runId?: string
  /** 可选的归属校验；带 reservationId 时必须与预占维度一致，否则拒绝 */
  accountTrackId?: string
  skuId?: string
  provider: string
  model?: string
  category: ActualCostCategory
  occurredAt: string
  /** automation：宿主在自动化调用（Manager 模型调用等）前自动登记 */
  source: 'manual' | 'csv' | 'automation'
  evidenceRef: string
  reservationId?: string
  amount: number | null
  currency?: string
  /** 非 USD 凭证的美元折算；只在补录已知币种凭证的预算口径时填写 */
  amountUsd?: number
  minutes?: number
  reason?: string
  /** 自动化凭证的费用来源与授权 ID（INT-16）；人工与 CSV 登记不带 */
  costSource?: CostSource
  authorizationId?: string
}

export interface ProductionBudgetInput {
  projectId: string
  dailyUsd: number | null
  monthlyUsd: number | null
}

export interface CostEntry {
  id: string
  projectId: string
  skuId: string | null
  accountTrackId: string | null
  taskId: string | null
  provider: string
  model: string
  amountUsd: number | null
  amount: number | null
  currency: string | null
  category: ActualCostCategory
  source: ActualCostInput['source'] | 'legacy_unknown'
  evidenceRef: string | null
  taskRunId: string | null
  reservationId?: string
  reservedCostUsd?: number
  reconciliationStatus?: 'pending' | 'reconciled'
  /** 自动化凭证的费用来源（按量付费 / 订阅 / 免费）；人工登记与旧数据为 null */
  costSource?: CostSource | null
  /** 产生这笔费用的自动化授权；人工登记与旧数据为 null */
  authorizationId?: string | null
  occurredAt: string
  minutes: number | null
  reason: string | null
  createdAt: string
}

export type MetricScope = 'account' | 'content' | 'sku'
export type MetricValueType = 'period_total' | 'cumulative' | 'point_in_time'
export type MetricSource = 'manual' | 'csv' | 'api' | 'legacy_unknown'
export type SnapshotMetricKey =
  | 'followers' | 'views' | 'completionRate' | 'completedViews' | 'completionViews'
  | 'clicks' | 'organicGmvUsd' | 'paidGmvUsd' | 'adSpendUsd'

export interface MetricObservationOptions {
  valueType?: MetricValueType
  periodStart?: string
  periodEnd?: string
  observedDate?: string
  timezone?: string
  source?: Exclude<MetricSource, 'legacy_unknown'>
  evidenceRef?: string
  currency?: 'USD'
  completedViews?: number | null
  completionViews?: number | null
  clearFields?: SnapshotMetricKey[]
  clearReason?: string
}

export interface MetricSnapshot {
  id: string
  accountTrackId: string
  skuId: string | null
  platformVideoId: string | null
  followers: number | null
  views: number | null
  completionRate: number | null
  clicks: number | null
  organicGmvUsd: number | null
  paidGmvUsd: number | null
  adSpendUsd: number | null
  capturedAt: string
  completedViews: number | null
  completionViews: number | null
  scope: MetricScope
  valueType: MetricValueType
  periodStart: string | null
  periodEnd: string | null
  observedDate: string
  timezone: string
  source: MetricSource
  currency: 'USD' | null
  evidenceRef: string | null
}

export interface AuditLog {
  id: string
  projectId: string | null
  accountTrackId: string | null
  taskId: string | null
  actor: string
  action: string
  eventType: string
  decision: 'allowed' | 'blocked' | 'needs_you'
  reason: string | null
  beforeJson: string | null
  afterJson: string | null
  metadataJson: string
  createdAt: string
}

export interface SkillMeta {
  id: string
  name: string
  description: string
  scope: 'platform' | 'category' | 'research' | 'replication' | 'stage' | 'export' | 'custom'
  version?: string
  filePath: string
  platforms: Platform[]
  stages: AccountStage[]
  content: string
}

export interface ToolSpec {
  name: string
  description: string
  riskLevel: ToolRiskLevel
  allowedRoles: AgentRole[]
  requiredCapability?: keyof AccountCapabilities
  estimatedCostUsd?: number
  source: 'builtin' | '4a_bridge' | 'browser_cdp' | 'browser_harness' | 'platform_api'
  /**
   * 这条工具有没有实现。登记表里每一条都必须写明：
   * implemented = 执行器真的会调用；planned = 只有名字和描述，没有任何代码执行它。
   * 没写的（例如测试里临时定义的工具）在界面上按 planned 显示。
   */
  status?: 'implemented' | 'planned'
}

export interface GuardrailCheckInput {
  projectId: string
  accountTrackId?: string | null
  skuId?: string | null
  taskId?: string | null
  agentRole: AgentRole
  toolName: string
  estimatedCostUsd?: number
  /** Estimate used for planning only, with no production charge authorization. */
  forecastOnly?: boolean
  /** Explicitly marks a provider operation that can charge money. */
  productionCharge?: { maxUsd: number | null }
  isPublishAction?: boolean
}

export interface GuardrailDecision {
  allowed: boolean
  requiresApproval: boolean
  approvalKind?: ApprovalKind
  reason: string
  budgetUtilizationPct?: number
  reservationId?: string
  reservationStatus?: ProductionReservationStatus
  /** 同一 (project, provider, operationKey) 的幂等命中 */
  reservationReused?: boolean
  /** 同一业务键参数不一致时的结构化冲突 */
  reservationConflict?: boolean
}

export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserViewState {
  accountTrackId: string
  partitionId: string
  url: string
  title: string
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  proxyApplied: string | null
  webrtcPolicy: 'disable_non_proxied_udp' | 'default'
  cdpAttached: boolean
  /** Last main-frame navigation outcome; distinguishes loaded/failed/cancelled/blocked. */
  navigation?: NavigationReceipt | null
  /** Configured vs applied vs actually verified proxy state. */
  proxyStatus?: BrowserProxyStatus
}

export const DEFAULT_STAGE_CAPABILITIES: Record<AccountStage, AccountCapabilities> = {
  setup: {
    canBrowse: true,
    canPublish: false,
    canAttachProduct: false,
    canAutoPublish: false,
    canSpendAds: false
  },
  warmup: {
    canBrowse: true,
    canPublish: true,
    canAttachProduct: false,
    canAutoPublish: false,
    canSpendAds: false
  },
  limited: {
    canBrowse: true,
    canPublish: true,
    canAttachProduct: true,
    canAutoPublish: false,
    canSpendAds: false
  },
  selling: {
    canBrowse: true,
    canPublish: true,
    canAttachProduct: true,
    canAutoPublish: false,
    canSpendAds: false
  },
  scaling: {
    canBrowse: true,
    canPublish: true,
    canAttachProduct: true,
    canAutoPublish: false,
    canSpendAds: false // MVP: suggestions only, no auto spend
  },
  paused: {
    canBrowse: true,
    canPublish: false,
    canAttachProduct: false,
    canAutoPublish: false,
    canSpendAds: false
  }
}

export type BotMessageRole = 'user' | 'bot'

export type BotMessageKind =
  | 'text'
  | 'plan'
  | 'progress'
  | 'needs_you'
  | 'report'
  | 'retro'
  | 'summary'
  | 'work_order'

export type BotWorkflowState = 'idle' | 'planning' | 'running' | 'waiting' | 'paused'

export type BotPreFlightKind = 'material' | 'account' | 'runtime' | 'budget'

export interface BotPreFlightIssue {
  kind: BotPreFlightKind
  message: string
  blocking: boolean
}

export type BotActionType =
  | 'confirm_plan'
  | 'rerun_task'
  | 'cancel_task'
  | 'approve_publish'
  | 'reject_publish'
  | 'resume'
  | 'open_task'
  | 'approve_retro'
  | 'reject_retro'
  | 'regenerate_plan'
  | 'confirm_work_order'
  | 'choose_decision'

export interface BotAction {
  id: string
  label: string
  recommended: boolean
  type: BotActionType
  taskId: string | null
  approvalId: string | null
  /** regenerate_plan 使用：保存原目标，重试时走显式规划入口而非猜测最近消息 */
  prompt?: string
  /** confirm_work_order 指向待确认工单；其它动作省略。 */
  orderId?: string | null
  /** choose_decision：选择的是决策卡上的哪个选项（key）与选项说明；其它动作省略。 */
  decisionKey?: string | null
  decisionDetail?: string | null
}

export interface BotMessage {
  id: string
  projectId: string
  role: BotMessageRole
  kind: BotMessageKind
  text: string
  plan: PlanPreview | null
  preFlight: BotPreFlightIssue[]
  actions: BotAction[]
  taskId: string | null
  runId: string | null
  createdAt: string
  // 卡片上的操作只允许执行一次；非空表示已经处理
  actedAt: string | null
  // kind === 'retro' 时指向对应的复盘报告
  retrospectiveId: string | null
  // 由外部 Agent 生成时记下“Agent · 模型”；内置规则生成的消息为 null
  generatedBy: string | null
  /** 项目聊天会话键；NULL 表示旧私聊归档，模型不读。读库时总会填上。 */
  conversationKey?: string | null
  audience?: import('./orchestrator-audience').MessageAudience
}

export interface BotStatus {
  projectId: string
  state: BotWorkflowState
  /** 兼容字段：并发窗口里最早开始的那个在跑任务；完整集合看 activeTaskIds。 */
  activeTaskId: string | null
  /** 蜂群调度 V0.2（包 B §5.4）：当前在跑的全部任务（保持启动顺序）；不在运行时为空数组。 */
  activeTaskIds: string[]
  pendingPlanPreviewToken: string | null
  lastMessageId: string | null
}

// ==================== OKR：目标、关键结果、评分与复盘 ====================
//
// 分工：Bot 提 OKR 草案、读评分、写复盘；CEO 确认草案、审阅复盘、可改 KR（必须写原因）。
// 分数只由系统按公式计算并保存证据，Bot 和人都不能直接填分数。

export type ObjectiveStatus = 'active' | 'closed'

export interface Objective {
  id: string
  projectId: string
  title: string
  /** ISO 日期 YYYY-MM-DD，含当天 */
  cycleStart: string
  cycleEnd: string
  status: ObjectiveStatus
  source: 'bot_draft' | 'ceo'
  createdAt: string
  closedAt: string | null
}

/** KR 的数值从哪里来。除 manual 外都由系统按固定口径计算。 */
export type KrMetricKind =
  /** 周期内 metric_snapshots 的聚合值（平台后台数据，人工录入） */
  | 'platform_metric'
  /** 周期内 cost_entries 合计 ÷ 周期内完成的任务数 */
  | 'cost_per_output'
  /** 周期内 publish_records 条数 */
  | 'publish_count'
  /** 周期内创建且未取消的任务中，done 的占比 */
  | 'task_completion_rate'
  /** 周期内护栏拦截次数（audit_logs 中 decision 为 blocked） */
  | 'guardrail_blocks'

export type KrPlatformField =
  | 'followers'
  | 'views'
  | 'completion_rate'
  | 'clicks'
  | 'organic_gmv_usd'
  | 'paid_gmv_usd'
  | 'ad_spend_usd'

/** 快照是平台后台的累计值。组 =（账号, SKU, 平台视频 ID）。 */
export type KrPlatformAggregate =
  /** 各组窗口内最新值之和（粉丝、播放、GMV、花费） */
  | 'latest'
  /** 各组窗口内最新值的平均（完播率等比率） */
  | 'avg'
  /** latest ÷ 周期已过天数（含首日，至少 1） */
  | 'daily_avg'
  /** Σ 组最新 paid_gmv_usd ÷ Σ 组最新 ad_spend_usd；花费为 0 视为无数据 */
  | 'roas'

export interface KrMetricSpec {
  kind: KrMetricKind
  /** 基线尚无可用观测，历史数据库中的数值占位不可用于评分。 */
  baselineUnknown?: boolean
  field?: KrPlatformField
  aggregate?: KrPlatformAggregate
  /** platform_metric 可按账号 / SKU 过滤 */
  accountTrackId?: string | null
  skuId?: string | null
  /** cost_per_output 按任务角色过滤成本；task_completion_rate 限定任务类型 */
  agentRole?: AgentRole
  taskType?: TaskType
  /** 比率类指标按此倍数换算后再评分和展示；完播率、完成率用 100，单位写 % */
  scale?: number
}

/** higher：实际值越高越好；lower：越低越好 */
export type KrDirection = 'higher' | 'lower'

export interface KeyResult {
  id: string
  objectiveId: string
  projectId: string
  title: string
  metric: KrMetricSpec
  direction: KrDirection
  /** 周期开始时的值；周期开始后修改必须由 CEO 操作并留痕 */
  baseline: number
  target: number
  unit: string
  /** 给人看的数据来源和口径，例如「平台创作者后台 → 人工录入 → 最新值求和」 */
  dataSource: string
  weight: number
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export type KrEvaluationKind = 'weekly' | 'cycle_end' | 'manual'

export interface KrEvidence {
  /** 证据齐全，可按 inputs 重新算出 actual */
  recomputable: boolean
  /** 计算用到的中间量，例如 { groups: 4, sum: 1250, days: 12 } */
  inputs: Record<string, number>
  note: string
}

export interface KrEvaluation {
  id: string
  keyResultId: string
  objectiveId: string
  projectId: string
  kind: KrEvaluationKind
  /** null 表示周期内没有数据 */
  actual: number | null
  /** 0–1；无数据时为 null */
  score: number | null
  evidence: KrEvidence
  evaluatedAt: string
}

/** achieved ≥ 0.7；partial ≥ 0.4；其余 missed；一条 KR 都没有数据时为 no_data */
export type ObjectiveVerdict = 'achieved' | 'partial' | 'missed' | 'no_data'

export interface ObjectiveScore {
  /** 有数据的 KR 按权重平均；全部无数据时为 null */
  score: number | null
  verdict: ObjectiveVerdict
  evaluatedCount: number
  missingDataCount: number
}

export interface OkrDraftKr {
  title: string
  metric: KrMetricSpec
  direction: KrDirection
  baseline: number
  target: number
  unit: string
  dataSource: string
  weight: number
}

export interface OkrDraft {
  objectiveTitle: string
  cycleDays: number
  keyResults: OkrDraftKr[]
  /**
   * True when the goal or the numeric targets are not confirmed.
   * Confirming a plan must not lock these KR rows.
   */
  needsConfirmation?: boolean
  confirmationPrompt?: string | null
}

export interface RetroSection {
  heading: string
  lines: string[]
}

export type RetroReviewStatus = 'pending' | 'approved' | 'rejected'

export interface RetroKeyResultLine {
  keyResultId: string
  title: string
  actual: number | null
  target: number
  unit: string
  score: number | null
}

export interface RetroReport {
  score: ObjectiveScore
  keyResults: RetroKeyResultLine[]
  /** 结果归因：哪个账号 / SKU 带来了结果 */
  attribution: RetroSection
  /** 工作流设计：哪个阶段返工多、耗时长、成本高 */
  workflow: RetroSection
  /** 目标设定：KR 是否定得过易、过难或口径有问题 */
  goalSetting: RetroSection
  /**
   * 工作简报（V1.5 第二包 §2.4）：周期内任务的成员自述问题统计，确定性生成、不调模型。
   * 可选：第一包及更早落库的旧报告没有这个字段，界面照常渲染；问题计数出自成员自述，不是宿主事实。
   */
  workBriefs?: RetroSection
  /** 经验沉淀：CEO 确认复盘后写入项目记忆 */
  lessons: string[]
  /** Skill 修订建议：只是建议，需 CEO 批准后由人合入技能文件 */
  skillRevisionProposals: string[]
  nextCycleDraft: OkrDraft | null
}

export interface Retrospective {
  id: string
  objectiveId: string
  projectId: string
  report: RetroReport
  reviewStatus: RetroReviewStatus
  createdAt: string
  reviewedAt: string | null
  reviewNote: string | null
}

/** 项目记忆来源：ceo = CEO 交代，retro = 复盘确认写入，manager = 管家自动写入（V1.5 管家写记忆） */
export type ProjectMemorySource = 'ceo' | 'retro' | 'manager'

/** 项目记忆的条数与字数上限（spec §6.1 / §6.2） */
export const PROJECT_MEMORY_LIMITS = {
  entryChars: 200,
  count: 30,
  totalChars: 2000
} as const

export interface ProjectMemoryEntry {
  id: string
  projectId: string
  content: string
  source: ProjectMemorySource
  sourceRetrospectiveId: string | null
  approvedContentHash?: string | null
  createdAt: string
  /** 是否被带进管家提示词（由 selectMemoryForPrompt 计算；列表接口填充） */
  inPrompt?: boolean
}

/** 带进提示词计算结果的一条项目记忆 */
export interface PromptMemoryEntry extends ProjectMemoryEntry {
  inPrompt: boolean
}

/** Bot 设置面板「记忆」一节的汇总返回 */
export interface ProjectMemoryOverview {
  entries: PromptMemoryEntry[]
  carriedCount: number
  carriedChars: number
  omittedCount: number
  limitCount: number
  limitChars: number
  memoryFileError: string | null
}

export interface ProjectMemoryAddInput {
  projectId: string
  content: string
}

export interface ProjectMemoryUpdateInput {
  id: string
  content: string
}

export interface ProjectMemoryReconfirmInput {
  id: string
  note: string
}

/** 「目标」面板一次取齐的数据 */
export interface OkrOverview {
  /** 进行中的周期；没有则取最近一个已结束的周期；都没有为 null */
  objective: Objective | null
  keyResults: KeyResult[]
  /** 每条 KR 最近的一次评分 */
  latestEvaluations: KrEvaluation[]
  /** 按每条 KR 最近一次评分算出的目标当前得分；还没有任何评分时为 null */
  score: ObjectiveScore | null
  /** 按创建时间倒序 */
  retrospectives: Retrospective[]
  memory: ProjectMemoryEntry[]
}

export interface RecordMetricInput extends MetricObservationOptions {
  projectId: string
  accountTrackId: string
  skuId?: string | null
  platformVideoId?: string | null
  followers?: number | null
  views?: number | null
  /** 0–1 */
  completionRate?: number | null
  clicks?: number | null
  organicGmvUsd?: number | null
  paidGmvUsd?: number | null
  adSpendUsd?: number | null
  /**
   * 采集时间（ISO）。缺省为现在。按日历日录入时传该日的 UTC 零点：
   * 评分用时间戳里的 UTC 日期判断是否落在周期窗口内，传本地零点在东八区会算到前一天。
   */
  capturedAt?: string
}

export interface UpdateKeyResultInput {
  keyResultId: string
  target?: number
  baseline?: number
  weight?: number
  /** CEO 修改已锁定的 KR 必须写原因，写入审计日志 */
  note: string
}

// ==================== 项目 Bot：身份与配置 ====================
//
// 一个项目一个 Bot。介绍决定它“怎么想、怎么说”，不决定它“能做什么”：
// 发布、花钱、改目标仍由审批和护栏把关。默认值与模板见 bot-profile.ts。

export interface BotProfile {
  projectId: string
  /** 名字，长度上限 BOT_NAME_MAX_LENGTH */
  name: string
  /** 一句话定位，长度上限 BOT_TAGLINE_MAX_LENGTH */
  tagline: string
  /** 工作方式说明，长度上限 BOT_INSTRUCTIONS_MAX_LENGTH；绑定外部 Agent 时进入提示词 */
  instructions: string
  updatedAt: string
}

export interface UpdateBotProfileInput {
  projectId: string
  name?: string
  tagline?: string
  instructions?: string
  expectedConfigVersion?: number
}

// ==================== 应用设置 ====================

export interface AppSettings {
  /** 是否让 Agent 自动为新会话起标题 */
  agentAutoName: boolean
}

export const DEFAULT_APP_SETTINGS: Readonly<AppSettings> = {
  agentAutoName: true
}

// ==================== 计划预览持久化与确认回执（INT-14 / UX-01） ====================

/** 预览来源：coordinator 规划器 / manager 联合提案 / goal 基于已确认复盘的目标入口。 */
export type PlanPreviewSource = 'coordinator' | 'manager' | 'goal'

/** 持久化预览的生命周期状态（plan_previews.status）。 */
export type PlanPreviewStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'superseded'

/** 卡片可见状态：缺少可验证快照的历史卡为 missing。 */
export type PlanPreviewDisplayStatus = PlanPreviewStatus | 'missing'

/** 一次确认尝试的业务结果：有创建且有跳过＝partial；全部跳过或没有创建＝empty。 */
export type PlanConfirmOutcome = 'confirmed' | 'partial' | 'empty' | 'failed'

export interface PlanConfirmIssue {
  code: string
  field: string
  taskKey?: string
  reason: string
  resolution: string
  retryable: boolean
}

export interface PlanPreviewSkippedItem {
  key: string
  title: string
  reason: string
  issues: PlanConfirmIssue[]
}

/** 预览时记下的输入产物版本；确认时逐项比对，任一改变整单拒绝。 */
export interface PlanPreviewInputVersion {
  artifactId: string
  /** 预览时产物的登记 sha256（assets.sha256） */
  sha256: string
  /** 预览时实际文件内容的 sha256；文件不可读时缺省，仅比对登记哈希 */
  fileSha256?: string
  /** 引用该输入的任务局部 key */
  taskKeys: string[]
}

/** 确认成功后的调度结果；与「任务是否已创建」分开显示。 */
export interface PlanConfirmDispatch {
  status: 'pending' | 'scheduled' | 'failed'
  error: string | null
  updatedAt: string
}

/** 一次确认尝试的类型化回执（持久化在 plan_previews.confirm_result_json）。 */
export interface PlanConfirmAttempt {
  outcome: PlanConfirmOutcome
  createdTaskIds: string[]
  skipped: PlanPreviewSkippedItem[]
  objectiveId: string | null
  issues: PlanConfirmIssue[]
  warnings: string[]
  deduplicated: boolean
  at: string
  dispatch: PlanConfirmDispatch | null
  /**
   * 确认人（V1.5 计划自动确认）：manager 表示管家提交时的宿主自动确认，
   * user / ceo / 成员 id 表示 CEO 确认。旧记录没有这个字段，界面按「未记录」处理，不猜。
   */
  confirmedBy?: string | null
}

/** 计划确认的返回结果：既有字段保持兼容，新增字段来自实际写入与确认记录。 */
export interface ConfirmPlanResult {
  createdTasks: Task[]
  createdTaskIds: string[]
  deduplicated: boolean
  warnings: string[]
  /** 本次确认事务内按联合提案新建的目标；未新建目标时不返回 */
  createdObjective?: Objective
  projectId: string
  previewToken: string
  /** plan_confirmations.version（已确认计划版本；Plan Patch 后递增） */
  version: number
  outcome: 'confirmed' | 'partial' | 'empty'
  skipped: PlanPreviewSkippedItem[]
  objectiveId: string | null
  issues: PlanConfirmIssue[]
}

/** 计划卡片查询到的确认状态（宿主真值，不依赖消息 actedAt）。 */
export interface PlanPreviewState {
  previewToken: string
  projectId: string | null
  status: PlanPreviewDisplayStatus
  /** 预览快照版本（plan_previews.version） */
  version: number | null
  createdAt: string | null
  expiresAt: string | null
  supersededBy: string | null
  /** 已提交的确认记录（plan_confirmations）及其回执 */
  confirmation: (PlanConfirmAttempt & { version: number }) | null
  /** 最近一次失败的确认尝试；确认成功后为 null */
  lastFailure: PlanConfirmAttempt | null
}
