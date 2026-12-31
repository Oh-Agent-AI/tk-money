import { getManagerAuthorityBotProfile } from '../members/identity'
import { GOVUK_SOURCE_PROFILES } from '../executor/govuk-source-profiles'
import { resolveRuntimeForTaskLike } from '../members/task-runtime'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  ConfirmPlanResult,
  ConfirmPlanInput,
  Objective,
  PlanConfirmAttempt,
  PlanConfirmIssue,
  PlanPreview,
  PlanPreviewItem,
  PlanPreviewSkippedItem,
  PlanPreviewSource,
  PlanScope,
  Platform,
  PromptReferenceTrace,
  RuntimeProviderId,
  SkillMeta,
  Sku,
  Task,
  TaskExecution,
  TaskType
} from '../../shared/contracts'
import { AGENT_ROLES, TASK_TYPES } from '../../shared/contracts'
import { contractJsonSchema, contractShapeTypeText, PROPOSED_EXECUTION_SHAPE } from '../../shared/execution-contract'
import {
  artifactBindingDependencyKeys,
  mergedDependencyKeys,
  normalizeDependencyKeys,
  workflowInputDependencyKeys
} from '../../shared/dependency-keys'
import { ensureArtifactBindingShares, resolvePlanArtifactBindingsForConfirmation } from '../executor/artifact-binding-resolution'
import { linkTask } from '../db/work-orders'
import { workflowTaskPlanBindings } from '../../shared/artifact-bindings'
import { isSessionDriverRuntime } from '../agent-session/driver-factory'
import { currentTurnAudience } from '../bot/turn-audience'
import {
  ensureSessionAdapterVerified,
  type SessionAdapterVerifiable
} from '../agent-session/session-adapter-verification'
import { executionRequiresNativeSession } from '../../shared/execution-routing'
import { runBotTurn, type BotTurnSessionPort } from '../bot/turn'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { savePlanTaskKeys } from '../db/manager-state'
import {
  TASK_DEPENDENCY_SOURCE_EXPLICIT,
  TASK_DEPENDENCY_SOURCE_INPUT
} from '../db/task-dependencies'
import {
  checkPlanPreviewInputVersions,
  getPlanPreview,
  getPlanPreviewState,
  markPlanPreviewConfirmed,
  PLAN_PREVIEW_ISSUE_CODES,
  savePlanPreview
} from '../db/plan-previews'
import { getCostAuthorization } from '../db/cost-authorization'
import { recordPlanConfirmationDecisionAudit } from '../db/plan-change-history'
import { hostRuntimeAdapterCapabilityOptions, latestRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { usesEcommerceBaseline } from '../business/profile'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import { workflowKitCatalogListing, type WorkflowKitListing } from '../executor/workflow-kit-service'
import { isExecutorSupported } from '../executor/task-executor'
import {
  CHANNEL_ROLES,
  EXECUTOR_IDS,
  OUTPUT_KEY_MAX_LENGTH,
  executionForPlanItem,
  isUsableAgentRuntime,
  stampPreviewItems,
  videoExecution,
  workspaceRuntimeCapability
} from '../../shared/execution'
import { proposedExecutionZod } from '../contract-zod'
import {
  createPromotionTasks,
  promotionAcceptanceCriteria,
  promotionAccountItems,
  promotionColdStartItem
} from './promotion-baseline'
import { channelRoleForPlatform, getPlatformProfile, requireKnownPlatform } from '../../shared/platform-registry'
import { countMemoryChars, renderMemoryPromptSection, selectMemoryForPrompt } from '../memory/prompt-memory'
import { defaultDomainSkillIds, selectDomainKnowledge } from '../knowledge/domain-catalog'
import { acceptedArtifactRejectionReason, isAcceptedArtifact } from '../acceptance/accepted-artifact'
import { promptContentHash } from '../executor/skill-prompt'
import { resolveSkillApplicability, SKILL_APPLICABILITY_ACCOUNTLESS_NOTE } from '../../shared/skill-applicability'
import {
  DEFAULT_TIMEOUT_MS,
  StructuredCliJsonError,
  checkCodexWorkspaceIsolation,
  runStructuredCli,
  type BrainCliRuntimeId,
  type StructuredCliResult
} from '../runtime/cli-runner'
import {
  probeCodexWorkspaceAdapter,
  verifyAndRecordCodexWorkspaceAdapter
} from '../runtime/codex-workspace-adapter-probe'
import { EXECUTOR_ENTRY_TOOLS, getToolSpec } from '../tools/tool-registry'
import { createObjectiveFromDraftWithMapping } from '../okr/objective-setup'
import {
  preparePlanObjective,
  resolveGoalRefsForConfirmedTask
} from './objective-proposal'
import { PlanConfirmError } from './plan-errors'
export { PlanInputError } from './plan-errors'
import { BROWSER_TOOL_NAMES } from '../../shared/browser-harness'
import {
  type ConfirmedLesson,
  LearningProposalError,
  PlanLearningProposalSchema,
  assertPlanLearningCurrent,
  confirmedLessons,
  validatePlanLearning
} from './plan-learning'
import { PlanValidationError, assertSelectionClosed, validatePlanGraph } from './plan-graph'
import {
  CONFIRM_SKIPPABLE_ISSUE_CODES,
  PLAN_ISSUE_CODES,
  type PlanIssue,
  type PlanValidationScope,
  validateArtifactTaskBindings,
  validatePlanItem,
  validateWorkflowTaskBindings
} from './plan-validation'
import { listActiveBrowserSourceAuthorizations } from '../db/browser-source-authorizations'
import { proposeBrowserSourceCandidatesFromPlan } from './browser-source-discovery'
import { isWarmupSkuExternalPromotion } from '../../shared/warmup-policy'

export interface CoordinatorPlanResult {
  reply: string
  createdTasks: Task[]
}

export type { ConfirmPlanResult }

const RESEARCH_KEYWORD_RE = /竞品|爆款|拆解|对标|选品|teardown|benchmark/i
/** Bot 没有可用的主 Agent 时，制定计划抛出的说明 */
const NO_AGENT_PLAN_MESSAGE =
  'Bot 没有接入可用的 Agent，无法制定计划。请先在对话上方的 Agent 选择器里选一个已安装的 Agent。'
const MAX_CACHED_PREVIEWS = 200
const previewCache = new Map<string, PlanPreview>()

/** FIX-04.1: 写入审计并喂回修复提示的提案/原始输出字符上限 */
export const PROPOSAL_SNAPSHOT_LIMIT = 12_000

/** FIX-04.3: 已批准复盘经验进入规划提示的独立预算（不与普通项目记忆窗口共享） */
export const PLANNER_LESSON_PROMPT_LIMITS = {
  maxCount: 20,
  maxChars: 8_000
} as const

/** 结构化前置条件错误（例如 learningRequired 但无可用已批准经验）。 */
export class PlanPreconditionError extends Error {
  constructor(
    readonly code: 'LEARNING_UNAVAILABLE',
    message: string,
    readonly reason: string,
    readonly actions: readonly string[]
  ) {
    super(`${code}: ${message}`)
    this.name = 'PlanPreconditionError'
  }
}

export interface PlannerLessonSelection {
  included: ConfirmedLesson[]
  total: number
  omitted: number
  truncated: boolean
  maxCount: number
  maxChars: number
  sentChars: number
}

/**
 * 选取要进入规划提示的已批准经验：按调用方给出的顺序（store.listProjectMemory 为最新优先），
 * 整条纳入；达到条数或字符上限即停止，并如实报告被截断数量。
 */
export function selectPlannerLessons(
  lessons: readonly ConfirmedLesson[],
  limits: { maxCount: number; maxChars: number } = PLANNER_LESSON_PROMPT_LIMITS
): PlannerLessonSelection {
  const maxCount = Math.max(1, Math.floor(limits.maxCount))
  const maxChars = Math.max(1, Math.floor(limits.maxChars))
  const included: ConfirmedLesson[] = []
  let sentChars = 0
  for (const lesson of lessons) {
    if (included.length >= maxCount) break
    const chars = countMemoryChars(JSON.stringify({
      id: lesson.memory.id,
      retrospectiveId: lesson.retrospectiveId,
      contentHash: lesson.contentHash,
      content: lesson.memory.content
    }))
    // 至少纳入最新一条，避免有经验却因单条预算被误报为“没有可用经验”。
    if (included.length > 0 && sentChars + chars > maxChars) break
    included.push(lesson)
    sentChars += chars
  }
  return {
    included,
    total: lessons.length,
    omitted: lessons.length - included.length,
    truncated: included.length < lessons.length,
    maxCount,
    maxChars,
    sentChars
  }
}

const GENERIC_DELIVERABLE_KINDS = ['document', 'text', 'structured_data', 'content_package', 'image']

export interface PlannerExecutionCapability {
  executorId: string
  entryTool: string
  entryToolStatus: string
  allowedRoles: string[]
  deliverableOutputs: Array<Record<string, unknown>>
  runtimeConstraints: string[]
  acceptsInputArtifactIds: boolean
  /** 仅 workflow_kit：工作流 Kit 目录摘要（宿主开关关闭时 enabled=false 且不列 Kit） */
  workflowKits?: {
    readonly enabled: boolean
    readonly kits: readonly WorkflowKitListing[]
  }
}

/**
 * 规划提示展示的执行能力索引：来自已登记的入口 ToolSpec.allowedRoles 与
 * shared/execution 的执行器/输出/Runtime 约束，不再使用按角色写的旧能力表。
 */
export function plannerExecutionCapabilities(): PlannerExecutionCapability[] {
  return [...EXECUTOR_IDS].map((executorId) => {
    const entryTool = EXECUTOR_ENTRY_TOOLS[executorId]
    const tool = getToolSpec(entryTool)
    const deliverableOutputs: Array<Record<string, unknown>> =
      executorId === 'generic_agent'
          ? [{
            kinds: [...GENERIC_DELIVERABLE_KINDS],
            note: `可声明多项输出，至少一项为必需；每项 key 为 1-${OUTPUT_KEY_MAX_LENGTH} 个 ASCII 字母、数字、下划线或短横线，大小写不敏感唯一，禁止 schema/output/stage/turn-*/.host 与 Windows 设备名`
          }]
        : executorId === 'govuk_source_capture' ? [{key:'sourceMaterial',kind:'text',required:true},{key:'sourceEvidence',kind:'text',required:true}]
        : executorId === 'video_assembly' ? [{ key: 'video', kind: 'video', required: true }]
          : executorId === WORKFLOW_KIT_EXECUTOR_ID
            ? [{ note: '输出键、必需性与种类必须与所选 Kit 的必需输出一致：string 端口对应 text，不声明 Kit 没有的输出' }]
            : videoExecution(executorId).expectedOutputs.map(({ key, kind, required }) => ({ key, kind, required }))
    return {
      executorId,
      entryTool,
      entryToolStatus: tool?.status ?? 'missing',
      allowedRoles: tool ? [...tool.allowedRoles] : [],
      deliverableOutputs,
      runtimeConstraints: executorId === 'generic_agent'
        ? [
            '角色必须绑定可用的 Agent Runtime（local_builtin、cli_mmx 不是 Agent）',
            'runtimeMode=workspace 由任务契约授权（generic_agent + runtimeMode=workspace + 声明的输出/输入/动作额度）；角色不是权限来源',
            '实际 Runtime 必须具备宿主记录的 Runtime 适配器观测指纹（runtime、adapterVersion、os、configDigest 与已验证记录精确匹配，结果 verified 且 nativeToolIsolation=allowlist）；缺少观测或指纹失配时保持关闭',
            '若填写 runtimeId，必须等于该角色的当前 Runtime 绑定',
            'image 仅允许在 workspace 内从显式声明的视频素材取帧，structured_data 可设 format=csv'
          ]
        : executorId === 'govuk_source_capture' ? ['固定 GOV.UK 来源目录（仅允许已由 CEO 对具体任务授权的准确 URL 与 OGL 事实用途）；builtin/local_builtin，不接受任意 URL 或输入/浏览器/模型。', ...Object.values(GOVUK_SOURCE_PROFILES).map(source => source.url)]
        : executorId === 'video_assembly' ? ['使用 builtin 模式和 local_builtin，按播放顺序引用项目视频']
          : executorId === WORKFLOW_KIT_EXECUTOR_ID
            ? [
                '使用 builtin 模式并提供 workflow：method 写目录中可用的精确版本 Kit，bindings 按 Kit 输入端口名给出 literal、asset 或计划期 task 引用，selectionReason 写选择依据；from=task 只参与 A1 建图，执行交接仍关闭',
                '不使用角色的 Runtime 绑定；不填写 runtimeId、runtimeMode、工作区预算或 browserResearch',
                '宿主未启用工作流 Kit 规划时不要选择它；用户明确要求普通任务时不要选 Kit，用户明确指定 Kit 而它不可用时如实说明，不要自行换成普通任务'
              ]
            : [
                '若填写 runtimeId，必须等于该角色的当前 Runtime 绑定',
                '应用专用执行器只能声明固定交付契约中的唯一输出，且不接受 inputArtifactIds'
              ],
      acceptsInputArtifactIds: executorId === 'generic_agent' || executorId === 'video_assembly',
      ...(executorId === WORKFLOW_KIT_EXECUTOR_ID
        ? { workflowKits: workflowKitCatalogListing() }
        : {})
    }
  })
}

export interface PlannerBrowserResearchTool {
  name: string
  description: string
  riskLevel: string
  allowedRoles: string[]
  input: string
  output: string
}

const BROWSER_TOOL_IO: Record<string, { input: string; output: string }> = {
  browser_open: { input: '{}', output: '{ lease: BrowserLease }' },
  browser_navigate: { input: '{ leaseId, url }', output: '{ receipt: NavigationReceipt }' },
  browser_snapshot: { input: '{ leaseId, offset?, maxChars?, expectedRevision? }', output: '{ snapshot: BrowserSnapshot, semantic?: { ariaTree, elements, truncated } }' },
  browser_screenshot: { input: '{ leaseId, expectedRevision? }', output: '{ receipt: BrowserScreenshotReceipt }' },
  browser_close: { input: '{ leaseId, reason? }', output: '{ receipt: BrowserCloseReceipt }' }
}

/** Implemented read-only browser research tools, derived from the real ToolSpec registry. */
export function browserResearchCapabilities(): PlannerBrowserResearchTool[] {
  const result: PlannerBrowserResearchTool[] = []
  for (const name of BROWSER_TOOL_NAMES) {
    const spec = getToolSpec(name)
    if (!spec || spec.status !== 'implemented') continue
    result.push({
      name,
      description: spec.description,
      riskLevel: spec.riskLevel,
      allowedRoles: [...spec.allowedRoles],
      input: BROWSER_TOOL_IO[name]?.input ?? '{}',
      output: BROWSER_TOOL_IO[name]?.output ?? '{}'
    })
  }
  return result
}

/**
 * Test and confirm entry: store a preview without re-running the planner.
 * 有 store 时同时落库（并原子 supersede 同项目旧 pending 预览）；不传 store 的旧调用方
 * 只写内存缓存（仅测试夹具使用，生产路径都必须传入 store）。
 */
export function rememberPlanPreview(
  preview: PlanPreview,
  store?: AdeStore,
  source?: PlanPreviewSource
): void {
  if (store) {
    savePlanPreview(store, { preview, ...(source ? { source } : {}) })
  }
  cachePreview(preview)
}

function cachePreview(preview: PlanPreview): void {
  if (previewCache.size >= MAX_CACHED_PREVIEWS) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey) {
      previewCache.delete(oldestKey)
    }
  }
  previewCache.set(preview.previewToken, preview)
}

function pickCategorySkill(category: string, availableIds: Set<string>): string | null {
  const lower = category.toLowerCase()
  if (/玩具|解压|潮玩|toy|fidget/.test(lower)) {
    return availableIds.size === 0 || availableIds.has('category-toy') ? 'category-toy' : null
  }
  if (/鞋|服|穿搭|apparel|footwear|shoe|fashion/.test(lower)) {
    return availableIds.size === 0 || availableIds.has('category-apparel-footwear')
      ? 'category-apparel-footwear'
      : null
  }
  return null
}

function platformSkillFor(platform: Platform): string {
  const profile = requireKnownPlatform(platform)
  return profile.skillIds[0] ?? ''
}

function channelRoleFor(platform: Platform): AgentRole {
  return channelRoleForPlatform(platform)
}

function filterSkills(candidates: Array<string | null>, availableIds: Set<string>): string[] {
  const deduped = Array.from(new Set(candidates.filter((id): id is string => Boolean(id))))
  if (availableIds.size === 0) return deduped
  const matched = deduped.filter((id) => availableIds.has(id))
  return matched.length > 0 ? matched : deduped
}

export function planAcceptanceCriteria(item: PlanPreviewItem, execution: TaskExecution, warmup: boolean): string[] {
  if (item.taskType === 'publish') return promotionAcceptanceCriteria('publish')
  if (execution.executorId === 'video_research') return defaultAcceptanceCriteriaFor('research', warmup)
  if (execution.executorId === 'video_replication') {
    // HC-04：视频复刻的专业验收只来自显式交付契约（required expectedOutputs 的
    // acceptanceCriteria），不再按角色/执行器自动附带商品外观或剪映草稿标准。
    const declared = execution.expectedOutputs.filter(({ required }) => required)
      .flatMap(({ acceptanceCriteria }) => acceptanceCriteria)
    if (warmup) {
      return [...new Set(['已生成可播放的养号成片 MP4', '确认画面无挂车元素与竞品水印', ...declared])]
    }
    return [...new Set(['交付物已核验并满足任务目标', ...declared])]
  }
  if (execution.executorId === 'video_compliance') return defaultAcceptanceCriteriaFor('compliance', warmup)
  if (execution.executorId === 'video_assembly') {
    return ['成片按指定素材顺序拼接', '成片可解码，画面和内容符合任务要求']
  }
  const declared = execution.expectedOutputs.filter(({ required }) => required)
    .flatMap(({ acceptanceCriteria }) => acceptanceCriteria)
  return [...new Set(['交付物已核验并满足任务目标', ...declared])]
}

function defaultAcceptanceCriteriaFor(taskType: TaskType, isWarmup: boolean): string[] {
  switch (taskType) {
    case 'research':
      return ['已完成本地竞品视频抽帧', '分镜骨架已保存，且已由模型改写或标记为模板待人工完成']
    case 'compliance':
      return ['已完成产物磁盘存在性与可读性校验', '已完成跨账号 SHA-256 防同质查重与平台规则初审']
    case 'publish':
      return isWarmup
        ? ['已完成人工发布审批（不挂车）', '已在平台完成人工发布并登记平台内容 ID']
        : ['已完成绑定成片、文案与账号的发布审批', '已在平台完成人工发布并登记平台内容 ID']
    default:
      return ['交付物已核验并满足任务目标']
  }
}

export function previewPlan(
  store: AdeStore,
  skills: SkillMeta[],
  projectId: string,
  prompt: string,
  scope?: PlanScope,
  /** 内部使用：previewPlanWithRuntime 的基线预览不落库（最终 CLI 预览才落库） */
  persist = true
): PlanPreview {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`Project not found: ${projectId}`)
  }

  const allSkus = store.listSkus(projectId)
  const allAccounts = store.listAccountTracks(projectId)
  const availableSkillIds = new Set(skills.map((s) => s.id))
  const categorySkill = pickCategorySkill(project.category, availableSkillIds)
  const warnings: string[] = []

  // Strictly apply account scope when non-empty
  const requestedAccountIds = (scope?.accountTrackIds ?? []).filter(Boolean)
  let scopedAccounts: AccountTrack[]
  if (requestedAccountIds.length > 0) {
    const accountById = new Map(allAccounts.map((a) => [a.id, a]))
    scopedAccounts = []
    for (const id of requestedAccountIds) {
      const found = accountById.get(id)
      if (found) {
        if (!scopedAccounts.some((a) => a.id === found.id)) {
          scopedAccounts.push(found)
        }
      } else {
        warnings.push(`所选账号轨道 ${id} 不存在或不属于当前项目，已忽略。`)
      }
    }
  } else {
    scopedAccounts = allAccounts
  }

  // Strictly apply SKU scope when non-empty
  const requestedSkuIds = (scope?.skuIds ?? []).filter(Boolean)
  let scopedSkus: Sku[]
  if (requestedSkuIds.length > 0) {
    const skuById = new Map(allSkus.map((s) => [s.id, s]))
    scopedSkus = []
    for (const id of requestedSkuIds) {
      const found = skuById.get(id)
      if (found) {
        if (!scopedSkus.some((s) => s.id === found.id)) {
          scopedSkus.push(found)
        }
      } else {
        warnings.push(`所选 SKU ${id} 不存在或不属于当前项目，已忽略。`)
      }
    }
  } else {
    scopedSkus = allSkus
  }

  const primarySku =
    scopedSkus.find((s) => s.tier === 'S') ??
    scopedSkus.find((s) => s.tier === 'A') ??
    scopedSkus[0] ??
    null

  const targetSkus: Array<Sku | null> =
    requestedSkuIds.length > 0 ? (scopedSkus.length > 0 ? scopedSkus : [null]) : [primarySku]

  // Capture stage snapshot at preview time for re-validation on confirm
  const accountStageSnapshot: Record<string, AccountStage> = {}
  for (const acct of scopedAccounts) {
    accountStageSnapshot[acct.id] = acct.stage
  }

  const items: PlanPreviewItem[] = []
  const singleScopedAccount =
    requestedAccountIds.length > 0 && scopedAccounts.length === 1 ? scopedAccounts[0] : null

  const ecommerceProject = usesEcommerceBaseline(project)

  // 1. Optional Research task when prompt asks for competitor/viral teardown.
  // Promotion projects do not get a video-teardown task from the local baseline.
  let researchKey: string | null = null
  if (ecommerceProject && RESEARCH_KEYWORD_RE.test(prompt)) {
    const researchSkills = filterSkills(
      ['research-competitor-teardown', categorySkill],
      availableSkillIds
    )
    researchKey = 'research_teardown'
    items.push({
      key: researchKey,
      title: `竞品爆款拆解与分镜蓝图提取（${primarySku ? primarySku.code : project.category}）`,
      deliverable: '分镜蓝图（存入项目的竞品记录）与抽帧证据',
      description: `响应指令「${prompt}」：对竞品视频做真实抽帧，按片长套用分镜骨架模板；绑定模型时由模型根据关键帧改写镜头描述与口播，否则保存模板草稿并转人工在素材工坊完成。`,
      taskType: 'research',
      agentRole: 'research',
      accountTrackId: singleScopedAccount?.id ?? null,
      accountName: singleScopedAccount?.name ?? null,
      accountStage: singleScopedAccount?.stage ?? null,
      skuId: primarySku?.id ?? null,
      skuCode: primarySku?.code ?? null,
      skills: researchSkills,
      estimatedCostUsd: 0.4,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      executorSupported: isExecutorSupported('research')
    })
  }

  // 2. Stage-aware preview items per scoped AccountTrack
  for (const account of scopedAccounts) {
    if (account.stage === 'setup' || account.stage === 'paused') {
      warnings.push(
        `账号「${account.name}」当前处于 ${account.stage} 阶段，已跳过生产与发布任务（${
          account.stage === 'setup' ? '尚未完成登录与代理就绪' : '账号处于暂停/风控排查状态'
        }）。`
      )
      continue
    }

    const platformProfile = requireKnownPlatform(account.platform)
    const commerceAccount =
      ecommerceProject && (account.platform === 'tiktok' || account.platform === 'youtube_shorts')
    if (!commerceAccount) {
      if (!platformProfile.opened || !platformProfile.publishRole) {
        warnings.push(
          `账号「${account.name}」的平台「${platformProfile.label}」本轮未开放，已跳过，不会改成带货任务。`
        )
        continue
      }
      const promoSkills = filterSkills(
        [...platformProfile.skillIds, ...defaultDomainSkillIds(project, 'coordinator'), ...project.businessProfile.skillIds],
        availableSkillIds
      )
      if (availableSkillIds.size > 0) {
        for (const skillId of platformProfile.skillIds) {
          if (!availableSkillIds.has(skillId)) {
            warnings.push(
              `平台「${platformProfile.label}」登记的技能 ${skillId} 当前没有加载。计划仍按推广起草，不会改成带货技能。`
            )
          }
        }
      }
      items.push(
        ...promotionAccountItems({
          account,
          prompt,
          profile: project.businessProfile,
          platform: platformProfile,
          skills: promoSkills
        })
      )
      continue
    }

    const platSkill = platformSkillFor(account.platform)
    const chRole = channelRoleFor(account.platform)

    if (account.stage === 'warmup') {
      const creativeSkills = filterSkills(
        [platSkill, categorySkill, 'stage-warmup'],
        availableSkillIds
      )
      const creativeKey = `creative_${account.id}`
      const complianceKey = `compliance_${account.id}`
      const publishKey = `publish_${account.id}`

      items.push(
        {
          key: creativeKey,
          title: `[${account.name}] 养号涨粉短视频创作（不挂车）`,
          deliverable: '养号涨粉成片 MP4（不挂车）',
          description: `账号处于 warmup 阶段，严格禁止挂车。围绕「${prompt}」制作泛兴趣/高完播涨粉短片，不附带商品链接。`,
          taskType: 'content',
          agentRole: 'creative',
          accountTrackId: account.id,
          accountName: account.name,
          accountStage: account.stage,
          skuId: null,
          skuCode: null,
          skills: creativeSkills,
          estimatedCostUsd: 0.6,
          requiresHumanConfirm: false,
          humanConfirmNote: null,
          dependsOnKey: researchKey,
          executorSupported: isExecutorSupported('creative')
        },
        {
          key: complianceKey,
          title: `[${account.name}] 发布前合规复核（养号，绑定模型时加 AI 审片）`,
          deliverable: '合规初审报告（可读性 + SHA-256 查重 + 平台规则）',
          description: `复核产物文件可读性、SHA-256 跨账号防同质与平台基础规则，检查养号文案不得包含挂车导购引导${
            account.platform === 'youtube_shorts' ? '，并核验 YouTube 非儿童向标记' : ''
          }；绑定模型时附加 AI 审片。`,
          taskType: 'compliance',
          agentRole: 'compliance',
          accountTrackId: account.id,
          accountName: account.name,
          accountStage: account.stage,
          skuId: null,
          skuCode: null,
          skills: filterSkills([platSkill, 'stage-warmup'], availableSkillIds),
          estimatedCostUsd: 0.15,
          requiresHumanConfirm: false,
          humanConfirmNote: null,
          dependsOnKey: creativeKey,
          executorSupported: isExecutorSupported('compliance')
        },
        {
          key: publishKey,
          title: `[${account.name}] 发布审批与人工发布登记（养号不挂车）`,
          deliverable: '发布审批记录与人工发布登记凭证（不挂车）',
          description: `系统不操作平台。合规通过后提交发布审批，由你批准后在账号「${account.name}」的隔离浏览器里手动发布，再回来登记平台内容 ID；不挂载商品。`,
          taskType: 'publish',
          agentRole: chRole,
          accountTrackId: account.id,
          accountName: account.name,
          accountStage: account.stage,
          skuId: null,
          skuCode: null,
          skills: filterSkills([platSkill], availableSkillIds),
          estimatedCostUsd: 0,
          requiresHumanConfirm: true,
          humanConfirmNote:
            '首版不自动操作平台发布：需在工作台通过发布审批后，由运营人工在平台发布并登记平台内容 ID。',
          dependsOnKey: complianceKey,
          executorSupported: isExecutorSupported(chRole)
        }
      )
    } else {
      // limited / selling / scaling -> conversion + fast clone + jianying draft
      for (const targetSku of targetSkus) {
        const suffix = targetSkus.length > 1 && targetSku ? `${account.id}_${targetSku.id}` : account.id
        const skuLabel = targetSku ? `${targetSku.code} ${targetSku.name}` : project.category
        const creativeSkills = filterSkills(
          [
            platSkill,
            categorySkill,
            'stage-conversion',
            'replication-fast-clone'
          ],
          availableSkillIds
        )
        const creativeKey = `creative_${suffix}`
        const complianceKey = `compliance_${suffix}`
        const publishKey = `publish_${suffix}`

        items.push(
          {
            key: creativeKey,
            title: `[${account.name}] ${skuLabel} 带货快复刻成片`,
            deliverable: `${skuLabel} 复刻成片 MP4`,
            description: `账号处于 ${account.stage} 阶段。响应「${prompt}」，锁骨架换血肉，按显式交付契约输出差异化变体成片。`,
            taskType: 'content',
            agentRole: 'creative',
            accountTrackId: account.id,
            accountName: account.name,
            accountStage: account.stage,
            skuId: targetSku?.id ?? null,
            skuCode: targetSku?.code ?? null,
            skills: creativeSkills,
            estimatedCostUsd: 1.5,
            requiresHumanConfirm: false,
            humanConfirmNote: null,
            dependsOnKey: researchKey,
            executorSupported: isExecutorSupported('creative')
          },
          {
            key: complianceKey,
            title: `[${account.name}] 发布前合规复核（文件与查重校验，绑定模型时加 AI 审片）`,
            deliverable: '挂车片合规复核报告（完整性 + SHA-256 防同质 + 平台规则）',
            description: `复核产物文件可读性、SHA-256 跨账号防同质与平台基础规则${
              account.platform === 'youtube_shorts' ? '，并核验 YouTube 非儿童向标记' : ''
            }；绑定模型时附加 AI 审片（竞品水印、实物一致性与前 3 秒钩子质量）。`,
            taskType: 'compliance',
            agentRole: 'compliance',
            accountTrackId: account.id,
            accountName: account.name,
            accountStage: account.stage,
            skuId: targetSku?.id ?? null,
            skuCode: targetSku?.code ?? null,
            skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds),
            estimatedCostUsd: 0.2,
            requiresHumanConfirm: false,
            humanConfirmNote: null,
            dependsOnKey: creativeKey,
            executorSupported: isExecutorSupported('compliance')
          },
          {
            key: publishKey,
            title: `[${account.name}] 挂车发布审批与人工发布登记`,
            deliverable: `${skuLabel} 挂车发布审批单与平台内容 ID 登记记录`,
            description: `系统不操作平台。合规通过后提交发布审批，由你批准后在账号「${account.name}」的隔离浏览器里手动发布并挂载 ${skuLabel}，再回来登记平台内容 ID。`,
            taskType: 'publish',
            agentRole: chRole,
            accountTrackId: account.id,
            accountName: account.name,
            accountStage: account.stage,
            skuId: targetSku?.id ?? null,
            skuCode: targetSku?.code ?? null,
            skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds),
            estimatedCostUsd: 0,
            requiresHumanConfirm: true,
            humanConfirmNote:
              '挂车发布须人工审批（publish_confirm）并绑定具体成片与文案；人工完成平台发布后登记内容 ID。',
            dependsOnKey: complianceKey,
            executorSupported: isExecutorSupported(chRole)
          }
        )
      }
    }
  }

  // Fallback only when no active accounts were planned at all.
  // Promotion projects get a confirmation step, not an ecommerce SKU template.
  if (items.length === 0) {
    if (!ecommerceProject) {
      items.push(promotionColdStartItem(prompt, singleScopedAccount))
    } else {
      items.push({
        key: 'cold_start_prep',
        title: '项目冷启动准备：梳理 SKU 分级与账号就绪清单',
        deliverable: 'SKU 优先级清单与账号阶段推进计划',
        description: `当前所选范围内暂无处于活跃执行阶段的账号轨道。响应「${prompt}」，先完成 SKU 优先级确认并推动目标账号进入 warmup/selling 阶段。`,
        taskType: 'research',
        agentRole: 'research',
        accountTrackId: singleScopedAccount?.id ?? null,
        accountName: singleScopedAccount?.name ?? null,
        accountStage: singleScopedAccount?.stage ?? null,
        skuId: primarySku?.id ?? null,
        skuCode: primarySku?.code ?? null,
        skills: filterSkills([categorySkill], availableSkillIds),
        estimatedCostUsd: 0.1,
        requiresHumanConfirm: false,
        humanConfirmNote: null,
        dependsOnKey: null,
        executorSupported: isExecutorSupported('research')
      })
    }
  }

  const stamped = stampPreviewItems(items, ecommerceProject)
  items.splice(0, items.length, ...stamped)
  if (persist && items.some((item) => item.skills.length > 0)) {
    warnings.push(
      '模板假设：内置规则模板按平台、领域和角色预选了可选方法（Skill）与草案执行方式；这些只是候选，不是强制要求，也不改变权限或验收条件。可改选、替换或跳过方法，确认前请核对执行契约。'
    )
  }

  const totalEstimatedCostUsd =
    Math.round(items.reduce((sum, item) => sum + item.estimatedCostUsd, 0) * 100) / 100
  const humanSteps = items.filter((item) => item.requiresHumanConfirm).length
  const executableSteps = items.filter((item) => item.executorSupported).length

  const scopeDesc =
    requestedAccountIds.length > 0
      ? `限定账号 ${scopedAccounts.map((a) => a.name).join('、') || '（无匹配活跃账号）'}`
      : `全部账号（${scopedAccounts.length} 个）`

  const summary = ecommerceProject
    ? [
        `【计划预览 · 尚未创建任务，未启动任何 Agent 执行】`,
        `项目「${project.name}」（作用范围：${scopeDesc}）预计生成 ${items.length} 项任务，预估总费用 $${totalEstimatedCostUsd.toFixed(2)}。`,
        `其中 ${executableSteps} 项已接入真实执行器（Research / Creative / Compliance），${humanSteps} 项需要人工确认审批与人工发布登记。确认后才会创建任务，由 Bot 开始派发执行。`
      ].join('\n')
    : [
        `【计划预览 · 尚未创建任务，未启动任何 Agent 执行】`,
        `项目「${project.name}」（作用范围：${scopeDesc}）预计生成 ${items.length} 项任务，其中 ${executableSteps} 项由通用执行器起草文本或文档，其余需要人工发布或人工确认。`,
        `不代发、不投流、不启动视频复刻或商品挂车。`
      ].join('\n')

  const preview: PlanPreview = {
    previewToken: `plan_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    projectId,
    source: 'coordinator',
    prompt,
    scope: {
      accountTrackIds: requestedAccountIds.length > 0 ? [...requestedAccountIds] : undefined,
      skuIds: requestedSkuIds.length > 0 ? [...requestedSkuIds] : undefined,
      sprintId: scope?.sprintId ?? null,
      ...(scope?.learningRequired ? { learningRequired: true } : {})
    },
    summary,
    items,
    totalEstimatedCostUsd,
    accountStageSnapshot,
    warnings,
    // 计划器不懂 OKR：草案由 Bot 层在发计划消息时按项目当前状态附加
    okrDraft: null,
    createdAt: new Date().toISOString()
  }

  validatePlanGraph(preview.items)
  if (persist) rememberPlanPreview(preview, store)
  else cachePreview(preview)
  return preview
}

export const CoordinatorPlanCliSchema = z.object({
  summary: z.string().min(1),
  learning: PlanLearningProposalSchema.nullish(),
  items: z
    .array(
      z.object({
        key: z.string().min(1),
        title: z.string().min(1),
        deliverable: z.string().min(1),
        description: z.string().min(1),
        taskType: z.enum(TASK_TYPES),
        agentRole: z.enum(AGENT_ROLES),
        assigneeMemberId: z.string().trim().min(1).nullish(),
        accountTrackId: z.string().nullable(),
        skuId: z.string().nullable(),
        skills: z.array(z.string()),
        estimatedCostUsd: z.number().min(0),
        requiresHumanConfirm: z.boolean(),
        humanConfirmNote: z.string().nullable(),
        dependsOnKey: z.string().nullable(),
        dependsOnKeys: z.array(z.string()).optional(),
        artifactBindings: z.record(
          z.string(),
          z.object({
            from: z.literal('task'),
            taskKey: z.string().min(1),
            outputKey: z.string().min(1)
          }).strict()
        ).optional(),
        // 与 Manager 共用同一份 execution 形状（INT-12），不再各自手写
        execution: proposedExecutionZod().nullish()
      })
    )
    .min(1)
})

const COORDINATOR_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'items', 'learning'],
  properties: {
    summary: { type: 'string' },
    learning: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['evidenceRefs', 'hypotheses', 'verificationPlan'],
      properties: {
        evidenceRefs: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'string' } },
        hypotheses: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' } },
        verificationPlan: { type: 'string' }
      }
    },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'key',
          'title',
          'deliverable',
          'description',
          'taskType',
          'agentRole',
          'accountTrackId',
          'skuId',
          'skills',
          'estimatedCostUsd',
          'requiresHumanConfirm',
          'humanConfirmNote',
          'dependsOnKey',
          'execution'
        ],
        properties: {
          key: { type: 'string' },
          title: { type: 'string' },
          deliverable: { type: 'string' },
          description: { type: 'string' },
          taskType: { type: 'string', enum: [...TASK_TYPES] },
          agentRole: { type: 'string', enum: [...AGENT_ROLES] },
          assigneeMemberId: { type: ['string', 'null'] },
          accountTrackId: { type: ['string', 'null'] },
          skuId: { type: ['string', 'null'] },
          skills: { type: 'array', items: { type: 'string' } },
          estimatedCostUsd: { type: 'number', minimum: 0 },
          requiresHumanConfirm: { type: 'boolean' },
          humanConfirmNote: { type: ['string', 'null'] },
          dependsOnKey: { type: ['string', 'null'] },
          dependsOnKeys: { type: 'array', items: { type: 'string' } },
          artifactBindings: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              additionalProperties: false,
              required: ['from', 'taskKey', 'outputKey'],
              properties: {
                from: { type: 'string', enum: ['task'] },
                taskKey: { type: 'string' },
                outputKey: { type: 'string' }
              }
            }
          },
          // execution 的输出 Schema 由 execution-contract.ts 生成，与 Zod、宿主校验同源（INT-12）
          execution: contractJsonSchema(PROPOSED_EXECUTION_SHAPE, { nullable: true })
        }
      }
    }
  }
}

function resolvePlanItemTargetRuntimeId(
  store: AdeStore,
  projectId: string,
  item: { agentRole: PlanProposal['items'][number]['agentRole']; execution?: PlanProposal['items'][number]['execution'] }
): string {
  const memberFields = item as typeof item & {
    assigneeMemberId?: string | null
    assignee?: string | null
  }
  return resolveRuntimeForTaskLike(store, {
    projectId,
    agentRole: item.agentRole,
    execution: item.execution ?? null,
    assigneeMemberId: memberFields.assigneeMemberId,
    assignee: memberFields.assignee
  }).runtimeId
}

function isBrainCliRuntime(runtimeId: RuntimeProviderId): runtimeId is BrainCliRuntimeId {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

/**
 * 项目 Bot 的工作方式说明段：放在【硬约束】之后。
 * 与硬约束冲突时以硬约束为准；说明为空或读取失败时不加这一段，
 * 规则计划器（内置）完全不受介绍影响。
 */
function buildPlannerWorkingStyleSection(store: AdeStore, projectId: string): string[] {
  try {
    const instructions = getManagerAuthorityBotProfile(store, projectId).instructions.trim()
    if (!instructions) {
      return []
    }
    return [
      '【项目经理的工作方式】（与上述硬约束冲突时以硬约束为准）',
      instructions
    ]
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[planner] 读取 Bot 介绍失败（计划不受影响）: ${msg}`)
    return []
  }
}

type PlanProposal = z.infer<typeof CoordinatorPlanCliSchema>

/** Coordinator 提案被宿主校验拒绝；issues 与 Manager、Plan Patch 入口同一种结构（INT-13）。 */
export class PlanProposalError extends Error {
  constructor(readonly issues: PlanIssue[]) {
    super(issues.map(({ code, taskKey, field, reason }) =>
      `[${code}] ${taskKey ? `任务「${taskKey}」` : ''}${field}：${reason}`).join('；'))
    this.name = 'PlanProposalError'
  }
}

function errorProperty(error: unknown, key: string): unknown {
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      return (error as Record<string, unknown>)[key]
    }
  } catch {
    // 不可读取的属性按缺失处理（结构化错误可能来自外部/代理对象）
  }
  return undefined
}

export function errorRawOutput(error: unknown): string | undefined {
  const rawOutput = errorProperty(error, 'rawOutput')
  return typeof rawOutput === 'string' ? rawOutput : undefined
}

function errorRawIssues(error: unknown): unknown {
  return errorProperty(error, 'issues')
}

function issuesFromErrorPayload(raw: unknown): PlanIssue[] | null {
  if (!Array.isArray(raw)) return null
  const mapped: PlanIssue[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawCode = typeof rec.code === 'string' ? rec.code : ''
    const message = typeof rec.message === 'string'
      ? rec.message
      : typeof rec.reason === 'string'
        ? rec.reason
        : ''
    const field = Array.isArray(rec.path)
      ? rec.path.map(String).join('.')
      : typeof rec.field === 'string'
        ? rec.field
        : typeof rec.path === 'string'
          ? rec.path
          : 'plan'
    if (rawCode === 'invalid_json' || rawCode === 'INVALID_JSON') {
      mapped.push({
        code: 'INVALID_JSON',
        severity: 'block', retryable: false,
        field: 'plan',
        reason: 'Agent 返回的计划格式不合法',
        resolution: message
          ? `${message}。重新返回一个符合计划 JSON Schema 的完整 JSON 对象。`
          : '重新返回一个符合计划 JSON Schema 的完整 JSON 对象。'
      })
      continue
    }
    mapped.push({
      code: 'INVALID_SCHEMA',
      severity: 'block', retryable: false,
      field: field || 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: `${message || '不符合计划 JSON Schema'}。按计划 JSON Schema 修正此字段。`
    })
  }
  return mapped.length > 0 ? mapped : null
}

function proposalIssues(error: unknown): PlanIssue[] | null {
  if (error instanceof PlanProposalError) return error.issues
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => ({
      code: 'INVALID_SCHEMA',
      severity: 'block', retryable: false,
      field: issue.path.join('.') || 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: `${issue.message}。按计划 JSON Schema 修正此字段。`
    }))
  }
  if (error instanceof StructuredCliJsonError) {
    return [{
      code: 'INVALID_JSON', severity: 'block', retryable: false, field: 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: '重新返回一个符合计划 JSON Schema 的完整 JSON 对象。'
    }]
  }
  if (error instanceof LearningProposalError) {
    return [{
      code: 'LEARNING_EVIDENCE_INVALID', severity: 'block', retryable: false, field: 'learning',
      reason: error.message, resolution: '使用本次提供的已批准经验 ID，填写待验证假设和验证方案。'
    }]
  }
  if (error instanceof PlanValidationError) {
    // 依赖图问题由 plan-graph 带出结构化字段（任务键、字段路径），与 Manager、Plan Patch 入口同一份
    return [...error.issues]
  }
  // 结构化解析/校验错误可能只是原始 Error（或 ZOD 错误）挂了 rawOutput/issues，
  // 不依赖具体包装类，按属性安全读取。
  const rawIssues = errorRawIssues(error)
  const parsedIssues = rawIssues instanceof z.ZodError
    ? null
    : issuesFromErrorPayload(rawIssues)
  if (parsedIssues) return parsedIssues
  if (errorRawOutput(error) !== undefined) {
    return [{
      code: 'INVALID_JSON', severity: 'block', retryable: false, field: 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: '重新返回一个符合计划 JSON Schema 的完整 JSON 对象。'
    }]
  }
  return null
}

export async function previewPlanWithRuntime(
  store: AdeStore,
  skills: SkillMeta[],
  projectId: string,
  prompt: string,
  scope?: PlanScope,
  dataDir?: string,
  cliRunnerOverride?: typeof runStructuredCli,
  /** 常驻会话服务；有会话驱动的运行时改走会话回合（bot/turn.ts），其余照旧一次性调用 */
  /** 传入真实 AgentSessionService 时同时具备会话适配器验证能力（REL-06 预检）；测试可只给 Bot 回合面 */
  sessions?: BotTurnSessionPort & Partial<SessionAdapterVerifiable>,
  /** FIX-03.1: workspace 契约的 Codex 原生工具隔离探测；默认生产路径用真实探测，测试可注入 */
  workspaceIsolationProbe?: typeof checkCodexWorkspaceIsolation,
  /** 预览来源（INT-14）：缺省 coordinator；基于已确认复盘的目标入口为 goal */
  source: PlanPreviewSource = 'coordinator'
): Promise<PlanPreview> {
  const binding = resolveRuntimeForTaskLike(store, { projectId, agentRole: 'coordinator' }).roleBinding
  // 计划只由主 Agent 制定（spec-项目Bot §6.1）：规则计划器不单独给 CEO，只作为参考基线交给 Agent
  if (!isBrainCliRuntime(binding.runtimeId)) {
    throw new Error(NO_AGENT_PLAN_MESSAGE)
  }

  // Build deterministic baseline first (validates project & scope, creates ZERO DB tasks)
  // 基线只用于装配提示与范围，不是会给 CEO 确认的那份预览：不落库，避免占用版本号
  const baseline = previewPlan(store, skills, projectId, prompt, scope, false)
  const project = store.getProject(projectId)!
  const allAccounts = store.listAccountTracks(projectId)
  const allSkus = store.listSkus(projectId)

  const requestedAccountIds = (scope?.accountTrackIds ?? []).filter(Boolean)
  const scopedAccounts =
    requestedAccountIds.length > 0
      ? allAccounts.filter((a) => requestedAccountIds.includes(a.id))
      : allAccounts
  const activeScopedAccounts = scopedAccounts.filter(
    (a) => a.stage !== 'setup' && a.stage !== 'paused'
  )

  const requestedSkuIds = (scope?.skuIds ?? []).filter(Boolean)
  const scopedSkus =
    requestedSkuIds.length > 0 ? allSkus.filter((s) => requestedSkuIds.includes(s.id)) : allSkus

  const effectiveDataDir = dataDir ?? store.dataDir ?? join(tmpdir(), 'tk-money-coordinator')
  const cliPreviewToken = `plan_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const runWorkDir = join(effectiveDataDir, 'runs', `coord_${cliPreviewToken}`)
  const logPath = join(runWorkDir, 'run.log')
  const cliRunner = cliRunnerOverride ?? runStructuredCli

  const catalog = selectDomainKnowledge(project)
  const allMemories = store.listProjectMemory(projectId)
  // FIX-04.3: 已批准经验从项目全部记忆严格判定，不经过 selectMemoryForPrompt 的截断窗口。
  const lessons = confirmedLessons(store, projectId, allMemories)
  const learningRequired = scope?.learningRequired === true
  if (learningRequired && lessons.length === 0) {
    throw new PlanPreconditionError(
      'LEARNING_UNAVAILABLE',
      '本轮明确要求基于已确认复盘规划，但项目没有可引用的已批准复盘经验。请先在复盘中批准至少一条经验，或取消复盘驱动后重新规划。',
      '项目没有已批准且内容哈希仍有效的复盘经验',
      ['approve_retrospective_lesson', 'plan_without_learning_required']
    )
  }
  const lessonSelection = selectPlannerLessons(lessons)
  const lessonPayloads = lessonSelection.included.map(({ memory, retrospectiveId, contentHash }) => ({
    id: memory.id,
    retrospectiveId,
    contentHash,
    content: memory.content
  }))
  const lessonPromptNotice = lessonSelection.truncated
    ? `（已批准经验提示已截断：共 ${lessonSelection.total} 条，按最新优先整条纳入，最多 ${lessonSelection.maxCount} 条 / ${lessonSelection.maxChars} 字符；本轮发送 ${lessonSelection.included.length} 条，其余 ${lessonSelection.omitted} 条未发送，请勿声称已看到未列出的经验。）`
    : ''
  const lessonTruncationWarning = lessonSelection.truncated
    ? `可引用的已批准经验共 ${lessonSelection.total} 条，规划提示按独立上限（最多 ${lessonSelection.maxCount} 条 / ${lessonSelection.maxChars} 字符，最新优先）只发送 ${lessonSelection.included.length} 条，已截断 ${lessonSelection.omitted} 条；可在复盘中查看未纳入的经验。`
    : null
  // 普通项目记忆窗口只承载未被严格判定为“已批准经验”的条目，与批准经验分别计量，
  // 普通 CEO 记忆无法占满窗口后把已批准经验挤出提示词。
  const lessonMemoryIds = new Set(lessons.map((lesson) => lesson.memory.id))
  const planMemories = selectMemoryForPrompt(allMemories.filter((entry) => !lessonMemoryIds.has(entry.id)))
  const activeObjective = store.getActiveObjective(projectId)
  const activeSprint = store.getActiveSprint(projectId)

  // SK-02：与 Worker / 宿主校验共用同一个适用性解析。没有活跃账号时，平台/阶段范围只是
  // 公开指南的适用场景说明，不构成账号访问权限；有账号时按平台/阶段匹配，不匹配原因随索引展示。
  const scopedSkills = skills
  const skillCandidateRank = (skill: SkillMeta): number => {
    let rank = 10
    if (project.businessProfile.skillIds.includes(skill.id)) rank -= 4
    if (defaultDomainSkillIds(project, 'coordinator').includes(skill.id)) rank -= 3
    if (activeScopedAccounts.some((account) => getPlatformProfile(account.platform)?.skillIds.includes(skill.id))) rank -= 2
    if (activeScopedAccounts.some((account) => resolveSkillApplicability(skill, account).applicable)) rank -= 1
    return rank
  }
  const orderedSkills = [...scopedSkills].sort((a, b) =>
    skillCandidateRank(a) - skillCandidateRank(b) || a.id.localeCompare(b.id)
  )
  // 统一校验的范围（INT-13）：只认本次规划的活跃账号、SKU 与技能；浏览器来源还要命中
  // 已登记的有效结构化授权。CEO 的自由文本只用于候选发现，不构成授权。
  const validationScope: PlanValidationScope = {
    accountIds: new Set(activeScopedAccounts.map((account) => account.id)),
    skuIds: new Set(scopedSkus.map((sku) => sku.id)),
    skills: scopedSkills
  }
  const knowledgeIndex = catalog.entries.map(({ id, title, version, source }) => ({ id, title, version, source }))
  const skillIndex = orderedSkills.map((skill) => {
    const applicability: {
      candidateRank: number
      accountlessReference?: boolean
      note?: string
      applicableAccountIds?: string[]
      mismatchReasons?: Record<string, string | null>
    } = { candidateRank: skillCandidateRank(skill) }
    if (activeScopedAccounts.length === 0) {
      applicability.accountlessReference = true
      applicability.note = SKILL_APPLICABILITY_ACCOUNTLESS_NOTE
    } else {
      applicability.applicableAccountIds = []
      applicability.mismatchReasons = {}
      for (const account of activeScopedAccounts) {
        const result = resolveSkillApplicability(skill, account)
        if (result.applicable) applicability.applicableAccountIds.push(account.id)
        else applicability.mismatchReasons[account.id] = result.reason
      }
    }
    return {
      id: skill.id, description: skill.description, version: skill.version,
      platforms: skill.platforms, stages: skill.stages, applicability
    }
  })
  const includedLessonIds = new Set(lessonSelection.included.map((lesson) => lesson.memory.id))
  const lessonReferences: PromptReferenceTrace[] = [
    ...lessonPayloads.map((payload): PromptReferenceTrace => {
      const sent = JSON.stringify(payload)
      return {
        kind: 'memory', id: payload.id, source: 'retro', status: 'included',
        contentHash: payload.contentHash,
        sentHash: promptContentHash(sent), sentChars: countMemoryChars(sent)
      }
    }),
    ...lessons.filter((lesson) => !includedLessonIds.has(lesson.memory.id))
      .map((lesson): PromptReferenceTrace => ({
        kind: 'memory', id: lesson.memory.id, source: 'retro', status: 'omitted',
        contentHash: lesson.contentHash
      }))
  ]
  const planReferences: PromptReferenceTrace[] = [
    ...knowledgeIndex.map((entry): PromptReferenceTrace => ({
      kind: 'knowledge', id: entry.id, version: entry.version, source: entry.source,
      status: 'indexed', sentHash: promptContentHash(JSON.stringify(entry))
    })),
    ...skillIndex.map((entry): PromptReferenceTrace => ({
      kind: 'skill', id: entry.id, version: entry.version,
      status: 'indexed', sentHash: promptContentHash(JSON.stringify(entry))
    })),
    ...catalog.unavailable.map((id): PromptReferenceTrace => ({ kind: 'knowledge', id, status: 'missing' })),
    ...planMemories.filter((entry) => entry.inPrompt).map((entry): PromptReferenceTrace => ({
      kind: 'memory', id: entry.id, source: entry.source, status: 'included',
      sentHash: promptContentHash(entry.content), sentChars: entry.content.length
    })),
    ...lessonReferences
  ]
  const executionCapabilities = plannerExecutionCapabilities()
  const roleCapabilityIndex: Record<string, string[]> = {}
  for (const capability of executionCapabilities) {
    for (const role of capability.allowedRoles) {
      ;(roleCapabilityIndex[role] ??= []).push(capability.executorId)
    }
  }
  const assetIndex = store.listAssets(projectId).map((asset) => {
    const producer = asset.taskId ? store.getTask(asset.taskId) : null
    const accepted = isAcceptedArtifact(store, projectId, asset)
    return {
      id: asset.id,
      kind: asset.kind,
      versionNo: asset.versionNo,
      verificationStatus: asset.verificationStatus,
      taskId: asset.taskId,
      taskStatus: producer?.status ?? null,
      isAccepted: accepted,
      ...(asset.taskId === null ? { origin: 'imported_asset' } : { origin: 'task_output' }),
      ...(accepted ? {} : { rejectionReason: acceptedArtifactRejectionReason(store, projectId, asset) })
    }
  })
  const referenceableAssets = assetIndex.filter((entry) => entry.isAccepted)
  const nonReferenceableAssets = assetIndex.filter((entry) => !entry.isAccepted)
  const plannerPrompt = [
    '你是经营项目的 Coordinator Agent。根据用户目标、经营配置和现有能力提出结构化任务计划。规划阶段不执行任务或外部操作。',
    `项目：${project.name}（市场：${project.market}，类目：${project.category}，日预算：$${project.budgetDailyUsd}，月预算：$${project.budgetMonthlyUsd}）`,
    `经营配置：${JSON.stringify({
      legacy: project.businessProfileLegacy,
      domain: project.businessProfile.domain,
      goal: project.businessProfile.goal,
      purpose: project.businessProfile.purpose,
      skillIds: project.businessProfile.skillIds,
      knowledgeRefs: project.businessProfile.knowledgeRefs,
      singleAccount: project.singleAccount
    })}`,
    `适用领域知识索引（正文由 Worker 按任务加载；不改变预算、审批或执行权限）：${JSON.stringify(knowledgeIndex)}`,
    `用户需求：${prompt}`,
    '【硬约束】',
    '1. accountTrackId 只能为 null 或下列允许的活跃账号 ID，绝不能引用范围外或 setup/paused 账号；',
    '2. skuId 只能为 null 或下列允许的 SKU ID；若账号处于 warmup 阶段，skuId 必须为 null（严格禁止挂车）；推广项目可以没有 SKU；',
    '3. taskType="publish" 的任务 requiresHumanConfirm 必须为 true，agentRole 为该账号平台对应的渠道角色（channel_tiktok、channel_youtube、channel_x、channel_xiaohongshu 或 channel_discourse）；',
    '执行契约：每项新任务必须在 execution 明确声明运行方式、执行器、运行时、已有输入产物 ID 和预期交付。runtimeMode 可用 inference；已绑定 Codex 的通用 Agent 可选 workspace，在宿主授权下按输入 ID 读取并按输出键写入。通用执行器可登记多个文本、文档、结构化数据或纯文本内容包；每项输出 key 使用唯一的 ASCII 字母、数字、下划线或短横线。本地视频拼接使用 builtin / video_assembly，按顺序填项目视频素材 ID，并声明必需 video 输出。受控工作区可以从声明的视频素材取帧交付图片；结构化数据项可设 format=csv，由宿主导出。未知字段与未知能力会按字段路径拒绝。人工发布的 execution 使用 human，executorId、runtimeId 填 null；发布回执由运营另行登记。按已注册能力选择，不要从领域、角色或任务文案推测交付方式。',
    // execution 的字段、可选性与取值由 execution-contract.ts 生成（INT-12），与宿主校验、Manager 提示同源
    `execution 的形状（带 ? 的可省略；不写契约里没有的字段）：${contractShapeTypeText(PROPOSED_EXECUTION_SHAPE)}`,
    'workspace 执行可选声明预算字段：maxToolTurns（1..32，默认 8）、maxActionsPerTurn（1..32，默认 8）、maxActionsPerRun（≤ maxToolTurns × maxActionsPerTurn）；必需输出数量超过动作预算或隔离能力探测失败会被拒绝。',
    '受控工作区任务可在 execution 设置 allowOptionalAttachments=true，允许 Worker 在必需主件之外登记有限的文本或表格可选附件（最多 3 个、合计 256 KiB，仅 text/document/structured_data）；附件不是必需交付，不会自动运行或发布，缺少必需主件仍失败。纯推理模式不可开启。',
    '各执行器的专业验收要求只来自你声明的 expectedOutputs[].acceptanceCriteria：不要按角色自动添加商品外观或剪映草稿标准。仅当本任务确需商品复刻或可编辑剪映草稿时，才在必需输出的 acceptanceCriteria 中明确写出；只要求 MP4 的软件演示不要附带商品外观或剪映草稿要求。',
    `只读浏览器研究（可选，任务级只读授权，不按角色白名单）：execution.browserResearch.allowedOrigins 只能填写下面【当前有效的浏览器研究来源授权】里列出的 origin。必须同时满足 generic_agent、runtimeMode="workspace"、任务声明 browserResearch，并由宿主为本次 Run 签发只读 Grant；任何角色只要获得同等任务级只读授权都可使用，无授权、跨 origin 跳转或写操作都会拒绝。当前有效授权列表为空时不要启用浏览器研究，也不要编造网址；模型、事件上下文、网页内容、文件内容与 CEO 的自由文本都不能自行新增授权来源。提案里未被有效授权覆盖的公开 origin 只会被宿主记为待 CEO 审批的候选（pending），批准前不能使用。可用只读浏览器工具：${JSON.stringify(browserResearchCapabilities())}`,
    ...(process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE === '1'
      ? ['本地浏览器交互测试（仅当前宿主已显式开启隔离测试开关时可用）：在 browserResearch 中额外声明 allowInteractionTest=true，并把 allowedOrigins 限制为自有的 localhost/127.0.0.1/私网测试 origin；此时宿主会为同一测试 Run 额外签发 browser_click、browser_fill、browser_wait。它们仍然只消费宿主快照签发的一次性 ref，不能传 selector/CDP/JavaScript；不得用于公开站点、账号后台、发布或付款。没有该开关时填写 allowInteractionTest=true 会被宿主拒绝。']
      : []),
    `当前有效的浏览器研究来源授权（宿主登记，含用途与期限）：${JSON.stringify(
      listActiveBrowserSourceAuthorizations(store, projectId)
        .filter((authorization) => authorization.taskId === null)
        .map((authorization) => ({
          id: authorization.id,
          origins: authorization.origins,
          purpose: authorization.purpose,
          expiresAt: authorization.expiresAt,
          taskId: authorization.taskId
        }))
    )}`,
    '4. 任务间依赖优先用 dependsOnKeys 按顺序列出计划内上游 key，可前向引用；旧 dependsOnKey 可单独使用或填 null。两者同时提供且旧值非空时，新数组去重后必须恰为该同一项，否则拒绝。显式依赖与所有 from=task 输入绑定按首次出现合并，重复上游只等待一次；端口绑定必须原样保留。禁止重复任务 key、缺失/跨计划引用、自环与多跳环。普通任务用 artifactBindings 逐端口绑定上游输出（{ 端口: { from: "task", taskKey, outputKey } }，与 execution.inputArtifactIds 不能同时声明）；Workflow 任务使用 execution.workflow.bindings，不能同时写 artifactBindings。端口顺序按声明保留，上游输出键与类型必须兼容；执行交接会按签收的确切版本快照解析，上游换版后需要重新确认。',
    // 项目 Bot 的工作方式说明：排在硬约束之后，与硬约束冲突时以硬约束为准（spec §4.5）
    ...buildPlannerWorkingStyleSection(store, projectId),
    // 项目记忆显式进计划提示词（2026-12-14 审查 P1）：与对话提示词同一段渲染。
    // 计划是另一次模型调用，常驻会话的上下文在换会话、切 Agent、一次性 CLI 之后都保证不了，
    // CEO 交代的事必须每次明确带上。
    renderMemoryPromptSection(planMemories, { store }),
    `当前周期状态：${JSON.stringify({
      objective: activeObjective && { id: activeObjective.id, title: activeObjective.title, status: activeObjective.status },
      sprint: activeSprint && { id: activeSprint.id, status: activeSprint.status },
      learningRequired
    })}`,
    '根据用户反馈和项目状态判断是否需要学习计划。若计划基于首轮结果或复盘进行调整，在 learning 中提交 evidenceRefs、hypotheses、verificationPlan。假设应可验证，验证方案需说明指标、比较条件和观察窗口。普通计划可填 null；无可用经验时不要声称已有复盘证据。',
    learningRequired ? '当前明确要求制定经验驱动的计划，learning 不得为空。' : '',
    `可引用的已批准经验：${JSON.stringify(lessonPayloads)}`,
    lessonPromptNotice,

    `允许的活跃账号列表：${JSON.stringify(
      activeScopedAccounts.map((a) => ({
        id: a.id,
        name: a.name,
        platform: a.platform,
        stage: a.stage,
        canAttachProduct: a.capabilities.canAttachProduct
      }))
    )}`,
    `允许的 SKU 列表：${JSON.stringify(
      scopedSkus.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        tier: s.tier,
        sellingPoints: s.sellingPoints
      }))
    )}`,
    `可用技能索引（摘要；candidateRank 只是候选排序，不代表必须采用或已获授权；方法可替换或跳过；正文由 Worker 按需读取）：${JSON.stringify(skillIndex)}`,
    `平台能力：${JSON.stringify(
      scopedAccounts.map((account) => {
        const profile = getPlatformProfile(account.platform)
        return profile
          ? {
              accountTrackId: account.id,
              id: profile.id,
              label: profile.label,
              opened: profile.opened,
              contentTypes: profile.contentTypes,
              supportedMetrics: profile.supportedMetrics,
              supportsProductAttachment: profile.supportsProductAttachment,
              adsSpendEnabled: profile.adsSpendEnabled,
              defaultLandingUrl: profile.defaultLandingUrl,
              landingUrlOverride: account.landingUrlOverride,
              publishRole: profile.publishRole
            }
          : { accountTrackId: account.id, id: account.platform, unknown: true }
      })
    )}`,
    `执行能力：${JSON.stringify(executionCapabilities)}`,
    '执行能力说明：allowedRoles/entryToolStatus/deliverableOutputs/runtimeConstraints 来自真实 ToolSpec、执行器契约与 Runtime 约束。',
    `按角色可用的自动执行器（只来自 ToolSpec.allowedRoles）：${JSON.stringify(roleCapabilityIndex)}`,
    `已登记执行器 ID：${JSON.stringify([...EXECUTOR_IDS])}`,
    `当前角色生效的 Runtime：${JSON.stringify(
      store.listRuntimeBindings(projectId).map(({ agentRole, runtimeId }) => ({
        agentRole,
        runtimeId,
        usableAgentRuntime: isUsableAgentRuntime(runtimeId),
        workspace: workspaceRuntimeCapability(
          runtimeId,
          hostRuntimeAdapterCapabilityOptions(store, runtimeId)
        )
      }))
    )}`,
    'Runtime 观测说明：绑定 cli_codex 且 workspace.status=observation_missing 时，如任务适合受控工作区，仍可提交 execution.runtimeMode="workspace"；宿主会在校验前运行真实 Codex 隔离探测并把观测写入宿主记录，通过后才放行，失败时请改为 inference。适配器指纹只能由宿主探测产生。',
    `可引用输入产物：${JSON.stringify(referenceableAssets)}`,
    '输入产物说明：只有 isAccepted=true 的 ID 可写入 execution.inputArtifactIds；origin=imported_asset 表示导入素材、未绑定任务，不是已验收上游；isAccepted=false 的产物仅用于识别，不得引用。',
    `不可选的项目产物：${JSON.stringify(nonReferenceableAssets)}`,
    `项目参考样例：${JSON.stringify(
      baseline.items.map((item) => ({
        key: item.key,
        title: item.title,
        taskType: item.taskType,
        agentRole: item.agentRole,
        accountTrackId: item.accountTrackId,
        skuId: item.skuId,
        dependsOnKey: item.dependsOnKey,
        dependsOnKeys: item.dependsOnKeys,
        executionMode: item.execution?.mode ?? null,
        executorId: item.execution?.executorId ?? null
      }))
    )}`
  ].join('\n')

  const validateProposal = (cliRes: StructuredCliResult<PlanProposal>): PlanPreview => {
    const sanitizeWarnings: string[] = catalog.unavailable.map((id) =>
      `知识引用 ${id} 未在当前领域的内置目录中找到，本轮未加载。`
    )
    const issues: PlanIssue[] = []
    const sanitizedItems: PlanPreviewItem[] = []

    for (const rawItem of cliRes.data.items) {
      // 与 Manager / Plan Patch / 手工创建共用同一份规则（INT-13）；范围是本次规划的活跃账号、
      // SKU 与技能；浏览器来源只命中已登记且有效的结构化授权。
      const validated = validatePlanItem(
        { store, projectId, stage: 'proposal', scope: validationScope, allowTaskBindings: true },
        { ...rawItem, execution: rawItem.execution ?? undefined }
      )
      issues.push(...validated.issues)
      if (!validated.item) continue
      const isPublishTask = rawItem.taskType === 'publish'
      const humanConfirmNote =
        rawItem.humanConfirmNote ??
        (isPublishTask
          ? '首版不自动操作平台发布：需通过发布审批后由运营人工发布并登记平台内容 ID。'
          : null)
      sanitizedItems.push({
        ...validated.item,
        deliverable: rawItem.deliverable.trim(),
        description: rawItem.description.trim(),
        humanConfirmNote,
        dependsOnKey: rawItem.dependsOnKey?.trim() || null,
        ...(rawItem.dependsOnKeys !== undefined ? { dependsOnKeys: [...rawItem.dependsOnKeys] } : {}),
        executorSupported: isExecutorSupported(validated.item.agentRole)
      })
    }

    if (issues.length > 0) {
      // HC-08：未授权的来源先记为待 CEO 审批的候选（pending）；本轮提案仍然被拒绝，
      // 直到 CEO 在项目设置里明确批准后，下一次规划才能命中有效授权。
      if (issues.some((issue) => issue.code === 'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')) {
        proposeBrowserSourceCandidatesFromPlan({
          store,
          projectId,
          items: cliRes.data.items,
          summary: cliRes.data.summary,
          requestedByKind: 'model',
          requestedById: 'coordinator',
          evidenceText: JSON.stringify(cliRes.data)
        })
      }
      throw new PlanProposalError(issues)
    }

    const stampedItems = stampPreviewItems(sanitizedItems, false)

    if (stampedItems.length === 0) {
      throw new PlanProposalError([{
        code: 'EMPTY_PLAN', severity: 'block', retryable: false, field: 'items',
        reason: 'Agent 未提供任何任务', resolution: '提交至少一个可核验的任务。'
      }])
    }

    validatePlanGraph(stampedItems)
    const bindingIssues = [
      ...validateWorkflowTaskBindings(stampedItems),
      ...validateArtifactTaskBindings(stampedItems)
    ]
    if (bindingIssues.length > 0) throw new PlanProposalError(bindingIssues)
    const plannedItems = stampedItems.map((item) => ({
      ...item,
      dependsOnKey: item.dependsOnKey?.trim() || null,
      ...(item.dependsOnKeys !== undefined ? { dependsOnKeys: normalizeDependencyKeys(item) } : {})
    }))

    const totalEstimatedCostUsd =
      Math.round(plannedItems.reduce((sum, item) => sum + item.estimatedCostUsd, 0) * 100) / 100
    const engineLabel = `${binding.runtimeId}${cliRes.modelUsed ? ` / ${cliRes.modelUsed}` : ''}`
    if (learningRequired && !cliRes.data.learning) {
      throw new LearningProposalError('本轮明确要求基于已确认复盘的结构化学习计划，learning 不能为 null')
    }
    const learning = cliRes.data.learning ? validatePlanLearning(cliRes.data.learning, lessons) : undefined
    const summary = [
      `【计划预览 · 尚未创建任务，未启动任何 Agent 执行】（智能规划引擎：${engineLabel}）`,
      cliRes.data.summary.trim(),
      ...(learning ? [
        `经验引用：${learning.evidence.map(({ memoryId }) => memoryId).join('、')}`,
        ...learning.hypotheses.map((hypothesis) => `待验证假设：${hypothesis}`),
        `验证方式：${learning.verificationPlan}`
      ] : [])
    ].join('\n')

    const cliPreview: PlanPreview = {
      previewToken: cliPreviewToken,
      projectId,
      source,
      prompt,
      scope: baseline.scope,
      summary,
      items: plannedItems,
      totalEstimatedCostUsd,
      accountStageSnapshot: baseline.accountStageSnapshot,
      warnings: [
        ...baseline.warnings,
        ...sanitizeWarnings,
        ...(lessonTruncationWarning ? [lessonTruncationWarning] : [])
      ],
      learning,
      // 计划器不懂 OKR：草案由 Bot 层在发计划消息时按项目当前状态附加
      okrDraft: null,
      createdAt: new Date().toISOString()
    }

    return cliPreview
  }

  store.recordActivity({
    projectId,
    actor: 'coordinator',
    action: 'plan.prompt_references',
    eventType: 'plan_prompt_references',
    decision: 'allowed',
    reason: '向规划执行器提交知识与技能索引及选中的项目记忆',
    metadata: {
      previewToken: cliPreviewToken,
      runtimeId: binding.runtimeId,
      references: planReferences,
      learningRequired,
      lessonPrompt: {
        total: lessonSelection.total,
        included: lessonSelection.included.length,
        omitted: lessonSelection.omitted,
        truncated: lessonSelection.truncated,
        maxCount: lessonSelection.maxCount,
        maxChars: lessonSelection.maxChars,
        rule: 'newest_first_whole_entry'
      }
    }
  })

  let attemptPrompt = plannerPrompt
  for (const attempt of [1, 2]) {
    let cliRes: StructuredCliResult<PlanProposal> | undefined
    let preview: PlanPreview
    try {
      cliRes = sessions && !cliRunnerOverride && isSessionDriverRuntime(binding.runtimeId)
        ? await runBotTurn({
            store,
            sessions,
            projectId,
            binding,
            prompt: attemptPrompt,
            jsonSchema: COORDINATOR_PLAN_JSON_SCHEMA,
            zodSchema: CoordinatorPlanCliSchema,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            phase: 'plan',
            turnAudience: currentTurnAudience(projectId) ?? 'team'
          })
        : await cliRunner({
            runtimeId: binding.runtimeId,
            prompt: attemptPrompt,
            jsonSchema: COORDINATOR_PLAN_JSON_SCHEMA,
            zodSchema: CoordinatorPlanCliSchema,
            workDir: attempt === 1 ? runWorkDir : join(runWorkDir, 'repair'),
            modelOverride: binding.modelOverride,
            effort: binding.effort ?? null,
            logPath: attempt === 1 ? logPath : join(runWorkDir, 'repair', 'run.log')
          })
      // HC-16：宿主观测是 workspace 校验的前提（validatePlanItem 读取 hostObservations）。
      // 因此在 validateProposal 之前就跑真实 Codex 探测并落库观测，否则空库会永远
      // observation_missing；探测失败记录 failed/unverified 后仍走既有一次修复（可改 inference）。
      const workspaceItems = cliRes.data.items.filter((item) =>
        item.execution?.runtimeMode === 'workspace')
      const codexWorkspaceItems = workspaceItems.filter((item) =>
        resolvePlanItemTargetRuntimeId(store, projectId, item) === 'cli_codex')
      if (codexWorkspaceItems.length > 0) {
        const probe = workspaceIsolationProbe ??
          (cliRunnerOverride ? null : probeCodexWorkspaceAdapter)
        if (probe) {
          const probeResult = await probe()
          const verification = await verifyAndRecordCodexWorkspaceAdapter(store, { probeOutcome: probeResult })
          if (!verification.ok) {
            const reason = verification.reason ?? probeResult.reason ??
              `Codex 原生工具隔离探测失败${probeResult.tools.length > 0 ? `：${probeResult.tools.join('、')}` : ''}`
            throw new PlanProposalError([{
              code: 'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE',
              // 用户升级 Codex 或清理自定义工具后，同一份提案原样重试即可通过
              severity: 'block', retryable: true,
              field: 'execution.runtimeMode',
              taskKey: codexWorkspaceItems[0]!.key,
              reason,
              resolution: '升级 Codex、移除自定义工具/配置，或把任务的 runtimeMode 改为 inference 后重新提交计划。'
            }])
          }
        }
      }
      // REL-06：native_session 准入只读宿主的会话适配器验证记录。记录缺失或过期时在这里做一次
      // 真实握手探测并落库，否则空库永远 observation_missing。只对提案里确实需要原生会话的任务
      // 所绑定的、有可验证适配器的 Runtime 探测：常驻会话驱动的握手不发 prompt、不调用模型；
      // resumable CLI（如 cli_zcode）没有可握手的常驻会话，它的探测要发两条只读 prompt，
      // 消耗该 Runtime 的额度（24 小时内同一指纹只探一次，失败后 5 分钟内不重试）。
      // 策略开关关闭、传入的会话端口没有验证能力时都是空操作。
      if (sessions) {
        const runtimesToVerify = new Set<string>()
        for (const item of cliRes.data.items) {
          if (!executionRequiresNativeSession(item.execution)) continue
          const runtimeId = resolvePlanItemTargetRuntimeId(store, projectId, item)
          if (isSessionDriverRuntime(runtimeId)) runtimesToVerify.add(runtimeId)
        }
        for (const runtimeId of runtimesToVerify) {
          try {
            await ensureSessionAdapterVerified({ service: sessions, store, runtimeId })
          } catch (error) {
            // 落库等宿主错误不吞掉计划：随后的计划校验按"没有验证记录"给出 RUNTIME_UNAVAILABLE
            console.error(
              `[rel-06] 会话适配器验证未完成：${error instanceof Error ? error.message : String(error)}`
            )
          }
        }
      }
      preview = validateProposal(cliRes)
    } catch (error) {
      const issues = proposalIssues(error)
      if (!issues) throw error

      // FIX-04.1: cliRes 为空（JSON 解析 / Zod 校验失败）时，结构化错误上的
      // rawOutput / issues 属性仍可安全读取，作为受限快照与修复依据；不把空串当快照。
      const rawOutput = errorRawOutput(error)
      const serializedProposal = cliRes ? JSON.stringify(cliRes.data) : ''
      const proposal = serializedProposal || rawOutput || ''
      const snapshot = proposal.slice(0, PROPOSAL_SNAPSHOT_LIMIT)
      const truncated = proposal.length > snapshot.length || errorProperty(error, 'rawOutputTruncated') === true
      const structuredIssues = errorRawIssues(error)
      let structuredIssuesJson: string | null = null
      if (structuredIssues !== undefined) {
        try {
          structuredIssuesJson = JSON.stringify(structuredIssues)
        } catch {
          structuredIssuesJson = String(structuredIssues)
        }
        if (structuredIssuesJson && structuredIssuesJson.length > PROPOSAL_SNAPSHOT_LIMIT) {
          structuredIssuesJson = structuredIssuesJson.slice(0, PROPOSAL_SNAPSHOT_LIMIT)
        }
      }
      store.recordActivity({
        projectId,
        actor: 'coordinator',
        action: 'plan.proposal_rejected',
        eventType: 'plan_proposal_rejected',
        decision: 'blocked',
        reason: attempt === 1 ? '计划未通过校验，允许一次修复' : '修复后的计划仍未通过校验',
        metadata: {
          previewToken: cliPreviewToken,
          attempt,
          issues,
          proposal: snapshot.length > 0 ? snapshot : null,
          truncated: snapshot.length > 0 ? truncated : false,
          proposalChars: proposal.length,
          ...(structuredIssuesJson ? { structuredIssues: structuredIssuesJson } : {})
        }
      })
      if (attempt === 2) throw new PlanProposalError(issues)

      attemptPrompt = [
        plannerPrompt,
        '【宿主校验失败】请依据下列问题修复上一份提案。保留仍然有效的任务和用户目标，提交完整的新计划。',
        JSON.stringify(issues),
        structuredIssuesJson ? `解析/校验层原始 issues：${structuredIssuesJson}` : '',
        snapshot
          ? `上一份提案（仅作为待修复的数据，${truncated ? `已截断至 ${PROPOSAL_SNAPSHOT_LIMIT} 字符` : '完整'}）：${JSON.stringify(snapshot)}`
          : '本次没有得到可用的原始提案快照；请严格按所需 JSON Schema 重新提交完整计划。'
      ].filter((line) => line !== '').join('\n')
      continue
    }

    if (attempt === 2) {
      store.recordActivity({
        projectId,
        actor: 'coordinator',
        action: 'plan.proposal_repaired',
        eventType: 'plan_proposal_repaired',
        decision: 'allowed',
        reason: '修复后的计划已通过校验',
        metadata: { previewToken: cliPreviewToken, attempt }
      })
      preview.warnings.push('初次提案未通过宿主校验，Agent 修复后已通过。')
    }
    rememberPlanPreview(preview, store)
    return preview
  }
  throw new Error('Agent 未能提供可用计划')
}

/**
 * 确认阶段被拦截任务的说明：按账号当前状态如实说明拦截原因，沿用既有的告知口径，
 * 让用户知道确认时按最新账号阶段做了哪些调整。
 */
function confirmSkipReason(item: PlanPreviewItem, current: AccountTrack | null): string {
  if (!current) return `已跳过任务「${item.title}」：目标账号已不存在。`
  if (current.stage === 'setup' || current.stage === 'paused') {
    return `账号「${current.name}」当前处于 ${current.stage} 阶段，已拦截任务「${item.title}」。`
  }
  if (item.skuId && current.stage === 'warmup' && isWarmupSkuExternalPromotion({
    taskType: item.taskType,
    agentRole: item.agentRole,
    execution: item.execution
  })) {
    return item.taskType === 'publish'
      ? `账号「${current.name}」处于 warmup 阶段（禁止挂车），已拦截挂车发布任务「${item.title}」。`
      : `账号「${current.name}」处于 warmup 阶段，已拦截引用 SKU 的对外推广任务「${item.title}」。`
  }
  if (item.taskType === 'publish' &&
      (!current.capabilities.canPublish || !getPlatformProfile(current.platform)?.opened)) {
    return `账号「${current.name}」未开放发布，已拦截任务「${item.title}」。`
  }
  return `账号「${current.name}」当前未开放这项任务所需的能力，已拦截任务「${item.title}」。`
}

function toPlanConfirmIssue(issue: PlanIssue): PlanConfirmIssue {
  return {
    code: issue.code,
    field: issue.field,
    ...(issue.taskKey ? { taskKey: issue.taskKey } : {}),
    reason: issue.reason,
    resolution: issue.resolution,
    retryable: issue.retryable
  }
}

function planPreviewRejection(
  code: string,
  reason: string,
  resolution: string,
  field = 'previewToken'
): PlanConfirmError {
  return new PlanConfirmError([{
    code,
    severity: 'block',
    field,
    reason,
    resolution,
    retryable: false
  }])
}

/** 已提交确认记录的幂等回执：重复确认返回同一组任务 ID 与当时保存的业务结果。 */
function confirmationResult(
  store: AdeStore,
  confirmation: NonNullable<ReturnType<AdeStore['getPlanConfirmation']>>
): ConfirmPlanResult {
  const createdTasks = confirmation.taskIds
    .map((id) => store.getTask(id))
    .filter((task): task is Task => Boolean(task))
  const receipt = getPlanPreviewState(store, confirmation.previewToken).confirmation
  const skipped = receipt?.skipped ?? []
  const outcome: 'confirmed' | 'partial' | 'empty' =
    receipt?.outcome === 'confirmed' || receipt?.outcome === 'partial' || receipt?.outcome === 'empty'
      ? receipt.outcome
      : createdTasks.length === 0
        ? 'empty'
        : skipped.length > 0
          ? 'partial'
          : 'confirmed'
  const objectiveId =
    receipt?.objectiveId ??
    createdTasks.map((task) => task.objectiveId).find((id): id is string => Boolean(id)) ??
    null
  return {
    createdTasks,
    createdTaskIds: [...confirmation.taskIds],
    deduplicated: true,
    warnings: receipt?.warnings ?? [],
    projectId: confirmation.projectId,
    previewToken: confirmation.previewToken,
    version: confirmation.version,
    outcome,
    skipped,
    objectiveId,
    issues: receipt?.issues ?? []
  }
}

type ConfirmPlanHostOptions = ConfirmPlanInput & { now?: Date; sourceMessageId?: string | null }

function ensurePlanConfirmationDecisionTrace(
  store: AdeStore,
  confirmation: NonNullable<ReturnType<AdeStore['getPlanConfirmation']>>,
  input: ConfirmPlanHostOptions,
  createdAt: string
): void {
  let stored: ReturnType<typeof getPlanPreview> = null
  try {
    stored = getPlanPreview(store, confirmation.previewToken, input.now ? { now: input.now } : {})
  } catch {
    stored = null
  }
  recordPlanConfirmationDecisionAudit(store, {
    projectId: confirmation.projectId,
    previewToken: confirmation.previewToken,
    previewVersion: stored?.version ?? null,
    version: confirmation.version,
    taskIds: confirmation.taskIds,
    actor: input.actor ?? 'user',
    sourceMessageId: input.sourceMessageId ?? null,
    sprintId: stored?.preview.scope?.sprintId ?? null,
    summary: stored?.preview.summary ?? null,
    estimatedCostUsd: stored?.preview.totalEstimatedCostUsd ?? null,
    outcome: stored?.lastAttempt?.outcome,
    createdAt
  })
}

export function confirmPlan(store: AdeStore, input: ConfirmPlanHostOptions): ConfirmPlanResult {
  const controlledAt = (input.now ?? new Date()).toISOString()
  // 1. Idempotency check via SQLite plan_confirmations (preview_token 仍是唯一幂等键)
  const existingConfirmation = store.getPlanConfirmation(input.previewToken)
  if (existingConfirmation) {
    if (existingConfirmation.projectId !== input.projectId) {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.PROJECT_MISMATCH,
        '计划预览与目标项目不匹配，请重新生成计划预览。',
        '在当前项目重新生成计划预览后再确认。'
      )
    }
    ensurePlanConfirmationDecisionTrace(store, existingConfirmation, input, existingConfirmation.createdAt)
    return confirmationResult(store, existingConfirmation)
  }

  // 2. 真值来源是 SQLite plan_previews：缓存未命中（例如重启后）时回读持久化快照。
  // 旧测试夹具用不传 store 的 rememberPlanPreview 只写缓存，这里仍兼容。
  let stored: ReturnType<typeof getPlanPreview> = null
  try {
    stored = getPlanPreview(store, input.previewToken, input.now ? { now: input.now } : {})
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw planPreviewRejection(
      PLAN_PREVIEW_ISSUE_CODES.CONTENT_HASH_MISMATCH,
      detail,
      '快照损坏或被篡改，请基于原需求重新生成计划预览。'
    )
  }
  const preview = stored?.preview ?? previewCache.get(input.previewToken)
  if (!preview) {
    throw planPreviewRejection(
      PLAN_PREVIEW_ISSUE_CODES.NOT_FOUND,
      `计划预览不存在或已过期（previewToken=${input.previewToken}），请重新生成计划预览。`,
      '这张卡片没有可验证的预览快照，请基于原需求重新生成计划后再确认。'
    )
  }
  if (preview.projectId !== input.projectId || (stored && stored.projectId !== input.projectId)) {
    throw planPreviewRejection(
      PLAN_PREVIEW_ISSUE_CODES.PROJECT_MISMATCH,
      '计划预览与目标项目不匹配，请重新生成计划预览。',
      '在当前项目重新生成计划预览后再确认。'
    )
  }
  if (stored) {
    if (stored.status === 'expired') {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.EXPIRED,
        `计划预览已过期（到期时间 ${stored.expiresAt}），旧计划不能确认，请基于原需求重新生成。`,
        '基于原需求重新生成新的计划预览后再确认。'
      )
    }
    if (stored.status === 'cancelled') {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.CANCELLED,
        '计划预览已被取消，不能确认；如需继续请基于原需求重新生成计划。',
        '基于原需求重新生成新的计划预览后再确认。'
      )
    }
    if (stored.status === 'superseded') {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.SUPERSEDED,
        `计划预览已被新版本替代${stored.supersededBy ? `（新令牌 ${stored.supersededBy}）` : ''}，旧令牌不能确认，请打开新版或基于原需求重新生成。`,
        stored.supersededBy ? '打开被替代后的新版计划卡片再确认。' : '基于原需求重新生成计划预览。'
      )
    }
    if (stored.status === 'confirmed') {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.ALREADY_CONFIRMED,
        `计划预览已标记为已确认，但找不到对应的确认记录（previewToken=${input.previewToken}），请重新生成计划预览。`,
        '重新生成计划预览，或用确认记录查询实际创建结果。'
      )
    }
    if (!stored.contentHashValid) {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.CONTENT_HASH_MISMATCH,
        `计划预览快照的内容哈希校验失败（previewToken=${input.previewToken}），快照不可信，已拒绝确认。`,
        '基于原需求重新生成计划预览后再确认。'
      )
    }
    if (getCostAuthorization(store, input.projectId).status === 'revoked') {
      throw planPreviewRejection(
        PLAN_PREVIEW_ISSUE_CODES.AUTHORIZATION_REVOKED,
        '预览后项目的费用授权已被撤销，旧计划不能继续确认；请重新授权后再基于原需求重新生成计划。',
        '先到项目设置重新确认费用授权，再重新生成计划并确认。',
        'authorization'
      )
    }
  }
  const project = store.getProject(input.projectId)
  if (!project) {
    throw new Error(`项目不存在：${input.projectId}`)
  }
  const ecommerceProject = usesEcommerceBaseline(project)

  if (preview.learning) assertPlanLearningCurrent(store, input.projectId, preview.learning)

  // Illegal graphs and open selections fail before any task or confirmation row is written.
  validatePlanGraph(preview.items)
  const previewBindingIssues = [
    ...validateWorkflowTaskBindings(preview.items),
    ...validateArtifactTaskBindings(preview.items)
  ]
  if (previewBindingIssues.length > 0) throw new PlanConfirmError(previewBindingIssues)
  assertSelectionClosed(preview.items, input.selectedKeys)

  const selectedSet =
    input.selectedKeys && input.selectedKeys.length > 0 ? new Set(input.selectedKeys) : null
  const candidateItems = selectedSet
    ? preview.items.filter((item) => selectedSet.has(item.key))
    : preview.items
  // 目标 / KR / 任务的联合提案：必须先在写入前完成引用校验；目标未确认直接拒绝确认。
  const preparedObjective = preparePlanObjective({
    store,
    projectId: input.projectId,
    preview,
    items: candidateItems
  })

  const warnings: string[] = []
  const currentAccounts = new Map<string, AccountTrack | null>()

  // 3. Re-validate account stages against accountStageSnapshot
  const allAccountIds = new Set<string>(Object.keys(preview.accountStageSnapshot))
  for (const item of candidateItems) {
    if (item.accountTrackId) {
      allAccountIds.add(item.accountTrackId)
    }
  }

  for (const accountId of allAccountIds) {
    const current = store.getAccountTrack(accountId)
    currentAccounts.set(accountId, current)
    const snapshotStage = preview.accountStageSnapshot[accountId]
    if (!current) {
      warnings.push(`账号 ${accountId} 在预览后已被删除，相关任务已跳过。`)
    } else if (snapshotStage && current.stage !== snapshotStage) {
      warnings.push(
        `账号「${current.name}」阶段已从 ${snapshotStage} 变更为 ${current.stage}，确认前已按最新阶段规则重新校验。`
      )
    }
  }

  // 确认前重读当前状态，用与提案相同的规则逐项复核（INT-13）：账号与 SKU 归属、阶段与平台能力、
  // 执行契约、浏览器来源授权、输入验收与 Runtime 绑定。历史预览没有显式契约时沿用角色兜底。
  // 账号阶段或平台能力在预览后变化的任务被拦截并如实告警，其余照常创建；
  // 别的问题整单拒绝，不留部分目标，也不创建必然失败的任务。
  const confirmScope: PlanValidationScope = {
    accountIds: null,
    skuIds: null
  }
  const rejected: PlanIssue[] = []
  const skippedIssues = new Map<string, PlanIssue[]>()
  for (const item of candidateItems) {
    // native_session is a host-only stamp. The hash-verified persisted preview
    // already passed the strict model parser at proposal time. Reconstruct its
    // model-facing lane here, then re-run the host selection against CURRENT
    // passport, browser source authorization and policy. Never allow a model
    // proposal or a legacy cache-only preview to supply native_session directly.
    const hostNativeStamp = Boolean(stored?.contentHashValid &&
      item.execution?.runtimeMode === 'native_session')
    const confirmExecution = hostNativeStamp && item.execution
      ? { ...item.execution, runtimeMode: 'inference' as const }
      : item.execution ?? executionForPlanItem(item, ecommerceProject)
    const validated = validatePlanItem(
      { store, projectId: input.projectId, stage: 'confirm', scope: confirmScope, allowTaskBindings: true },
      {
        key: item.key,
        title: item.title,
        taskType: item.taskType,
        agentRole: item.agentRole,
        assigneeMemberId: item.assigneeMemberId,
        accountTrackId: item.accountTrackId,
        skuId: item.skuId,
        skills: item.skills,
        estimatedCostUsd: item.estimatedCostUsd,
        requiresHumanConfirm: item.requiresHumanConfirm,
        ...(item.artifactBindings ? { artifactBindings: item.artifactBindings } : {}),
        execution: confirmExecution
      }
    )
    if (hostNativeStamp && validated.item) {
      const runtime = resolveRuntimeForTaskLike(store, {
        projectId: input.projectId,
        agentRole: item.agentRole,
        execution: validated.item.execution,
        assigneeMemberId: item.assigneeMemberId
      })
      const observation = latestRuntimeAdapterObservation(
        store, runtime.runtimeId, HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
      )
      const createdAt = Date.parse(stored!.createdAt)
      // A fresh verification can be valid for a new plan, not an older
      // confirmed preview. Legacy previews have no separate passport hash;
      // conservatively require the current observation to predate the preview.
      const sameObservedAuthority = observation?.result === 'verified' &&
        Number.isFinite(createdAt) &&
        Date.parse(observation.recordedAt ?? '') <= createdAt &&
        Date.parse(observation.verifiedAt) <= createdAt &&
        (item.execution?.runtimeId !== undefined ||
          Date.parse(runtime.roleBinding.updatedAt) <= createdAt)
      if (validated.item.execution?.runtimeMode !== 'native_session' || !sameObservedAuthority) {
        rejected.push({
          code: PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE,
          severity: 'block',
          field: 'execution.runtimeMode',
          taskKey: item.key,
          reason: '已冻结的宿主原生会话执行方式或适配器观测已变化/无法重新验证；拒绝降级或沿用旧授权。',
          resolution: '重新核验 Runtime 能力和来源授权，基于原需求重新规划。',
          retryable: true
        })
      }
    }
    const blocking = validated.issues.filter((issue) => !CONFIRM_SKIPPABLE_ISSUE_CODES.has(issue.code))
    const skippable = validated.issues.filter((issue) => CONFIRM_SKIPPABLE_ISSUE_CODES.has(issue.code))
    rejected.push(...blocking)
    if (blocking.length === 0 && skippable.length > 0) skippedIssues.set(item.key, skippable)
  }
  if (rejected.length > 0) throw new PlanConfirmError(rejected)

  // 输入版本比对放在逐项校验之后、任何写入之前：先把结构/权限/契约问题按原有规则报出来，
  // 再核对「预览时的输入产物版本」——任一条不一致整单拒绝、不创建任何任务。
  if (stored) {
    const drift = checkPlanPreviewInputVersions(store, stored.inputVersions)
    if (drift.length > 0) {
      throw new PlanConfirmError(drift.map((entry) => ({
        code: PLAN_PREVIEW_ISSUE_CODES.INPUT_CHANGED,
        severity: 'block' as const,
        field: 'execution.inputArtifactIds',
        ...(entry.taskKeys[0] ? { taskKey: entry.taskKeys[0] } : {}),
        reason: entry.reason,
        resolution: '输入产物在预览后发生了变化；整单拒绝，未创建任务。请基于原需求重新生成计划，确认新的输入版本后再确认。',
        retryable: false
      })))
    }
  }

  const targetSprintId =
    input.sprintId !== undefined ? input.sprintId : (preview.scope.sprintId ?? null)
  const createOrder = validatePlanGraph(candidateItems)
  const itemByKey = new Map(candidateItems.map((item) => [item.key, item]))

  interface PreparedTask {
    item: PlanPreviewItem
    skipReason: string | null
    isWarmupMode: boolean
  }

  const prepared = new Map<string, PreparedTask>()
  for (const item of candidateItems) {
    const current = item.accountTrackId ? currentAccounts.get(item.accountTrackId) ?? null : null
    prepared.set(item.key, {
      item,
      skipReason: skippedIssues.has(item.key) ? confirmSkipReason(item, current) : null,
      isWarmupMode: current?.stage === 'warmup'
    })
  }

  // 任一上游未创建都阻止下游；拓扑遍历会把跳过状态传播到所有后续节点。
  for (const key of createOrder) {
    const row = prepared.get(key)
    if (!row || row.skipReason) continue
    const dependencyKeys = mergedDependencyKeys(row.item, row.item.execution)
    const skippedUpstream = dependencyKeys.filter((upstreamKey) => {
      const upstream = prepared.get(upstreamKey)
      return !upstream || Boolean(upstream.skipReason)
    })
    if (skippedUpstream.length === 0) continue
    const upstreamTitles = skippedUpstream.map((upstreamKey) => itemByKey.get(upstreamKey)?.title ?? upstreamKey)
    row.skipReason = `已跳过任务「${row.item.title}」：上游「${upstreamTitles.join('」、「')}」未创建，不能脱离依赖单独开工。`
    const downstreamIssues = skippedUpstream.map((upstreamKey): PlanIssue => ({
      code: 'UPSTREAM_SKIPPED',
      severity: 'block',
      field: row.item.dependsOnKeys !== undefined ? 'dependsOnKeys' : 'dependsOnKey',
      taskKey: key,
      reason: `上游「${itemByKey.get(upstreamKey)?.title ?? upstreamKey}」未创建。`,
      resolution: '先修复全部上游任务，再重新确认计划。',
      retryable: true
    }))
    skippedIssues.set(key, [...(skippedIssues.get(key) ?? []), ...downstreamIssues])
  }
  for (const row of prepared.values()) {
    if (row.skipReason) warnings.push(row.skipReason)
  }
  const skipped: PlanPreviewSkippedItem[] = []
  for (const key of createOrder) {
    const row = prepared.get(key)
    if (!row || !row.skipReason) continue
    skipped.push({
      key,
      title: row.item.title,
      reason: row.skipReason,
      issues: (skippedIssues.get(key) ?? []).map(toPlanConfirmIssue)
    })
  }
  const skippedIssueViews: PlanConfirmIssue[] = []
  for (const key of createOrder) {
    for (const issue of skippedIssues.get(key) ?? []) skippedIssueViews.push(toPlanConfirmIssue(issue))
  }

  return withTransaction(store, () => {
    // 同一事务内再查一次确认记录：不同窗口/并发请求在进入事务前若已经有人提交，
    // 后到者直接拿到已生效的确认结果，不进入创建流程。
    const raced = store.getPlanConfirmation(input.previewToken)
    if (raced) {
      ensurePlanConfirmationDecisionTrace(store, raced, input, raced.createdAt)
      return confirmationResult(store, raced)
    }
    const createdByKey = new Map<string, Task>()
    const createdTasks: Task[] = []
    let createdObjective: Objective | undefined
    let keyResultIdByKey = new Map<string, string>()

    // 确认事务顺序（SPEC V1.1 §7.3）：Objective → KR（key → 真实 ID）→ Task。
    if (preparedObjective.draft) {
      const outcome = createObjectiveFromDraftWithMapping(
        store,
        input.projectId,
        preparedObjective.draft,
        'bot_draft'
      )
      createdObjective = outcome.objective
      keyResultIdByKey = outcome.keyResultIdByKey
    }

    for (const key of createOrder) {
      const row = prepared.get(key)
      if (!row || row.skipReason) continue
      const explicitDependencyKeys = normalizeDependencyKeys(row.item)
      const inputDependencyKeys = [
        ...workflowInputDependencyKeys(row.item.execution),
        ...artifactBindingDependencyKeys(row.item.artifactBindings, row.item.execution)
      ]
      const createdTaskId = (upstreamKey: string): string => {
        const upstream = createdByKey.get(upstreamKey)
        if (!upstream) throw new Error(`任务「${row.item.title}」的上游「${upstreamKey}」未创建，已中止确认以避免孤儿任务`)
        return upstream.id
      }
      const explicitTaskIds = explicitDependencyKeys.map(createdTaskId)
      const inputTaskIds = [...new Set(inputDependencyKeys)].map(createdTaskId)
      const dependsOnTaskIds = [...new Set([...explicitTaskIds, ...inputTaskIds])]
      const parentTaskId = dependsOnTaskIds.length === 1 ? dependsOnTaskIds[0]! : null

      let execution = row.item.execution ?? executionForPlanItem(row.item, ecommerceProject)
      const confirmationPlanBindings = row.item.artifactBindings ??
        workflowTaskPlanBindings(row.item.execution?.workflow?.bindings)
      if (confirmationPlanBindings && Object.keys(confirmationPlanBindings).length > 0) {
        const resolved = resolvePlanArtifactBindingsForConfirmation(
          store,
          input.projectId,
          confirmationPlanBindings,
          new Map([...createdByKey.entries()].map(([key, task]) => [key, task.id]))
        )
        if (!resolved.ok) {
          throw new PlanConfirmError([{
            code: resolved.code,
            severity: 'block',
            field: 'artifactBindings',
            taskKey: row.item.key,
            reason: resolved.reason,
            resolution: '修正输入端口绑定，或先签收上游任务后再确认。',
            retryable: false
          }])
        }
        execution = { ...execution, artifactBindings: resolved.bindings }
      }
      const contributesTo = resolveGoalRefsForConfirmedTask(
        row.item.contributesTo,
        keyResultIdByKey
      )
      const objectiveId = createdObjective
        ? createdObjective.id
        : contributesTo && contributesTo.length > 0
          ? preparedObjective.activeObjectiveId
          : undefined
      const created = store.createTask({
        projectId: input.projectId,
        accountTrackId: row.item.accountTrackId,
        skuId: row.item.skuId,
        parentTaskId,
        dependsOnTaskIds,
        sprintId: targetSprintId,
        taskType: row.item.taskType,
        title: row.item.title,
        ...(row.item.reviewTarget ? {
          reviewTarget: {
            ...row.item.reviewTarget,
            targetTaskId: createdTaskId(row.item.reviewTarget.taskKey!)
          }
        } : {}),
        deliverable: row.item.deliverable,
        description: row.item.description,
        assignee: row.item.assigneeMemberId ?? row.item.agentRole,
        ...(row.item.assigneeMemberId ? { assigneeMemberId: row.item.assigneeMemberId } : {}),
        priority: row.item.priority,
        acceptanceCriteria: planAcceptanceCriteria(row.item, execution, row.isWarmupMode),
        agentRole: row.item.agentRole,
        skills: row.item.skills,
        execution,
        objectiveId,
        contributesTo,
        inputRefs: row.item.inputRefs,
        estimatedCostUsd: row.item.estimatedCostUsd
      })
      store.replaceTaskDependencies({
        projectId: input.projectId,
        taskId: created.id,
        dependencies: [
          ...explicitTaskIds.map((upstreamTaskId) => ({
            upstreamTaskId,
            sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
          })),
          ...inputTaskIds.map((upstreamTaskId) => ({
            upstreamTaskId,
            sourceMask: TASK_DEPENDENCY_SOURCE_INPUT
          }))
        ]
      })

      createdByKey.set(row.item.key, created)
      createdTasks.push(created)
    }
    for (const row of prepared.values()) {
      const woLink = row.item.workOrderLink
      if (!woLink) continue
      const created = createdByKey.get(row.item.key)
      if (!created) continue
      const supports = woLink.supportsKeys?.map((ref: string) => createdByKey.get(ref)?.id ?? ref)
      linkTask(store, {
        taskId: created.id,
        orderId: woLink.orderId,
        purpose: woLink.purpose,
        ...(woLink.criterionIds !== undefined ? { criterionIds: woLink.criterionIds } : {}),
        ...(supports !== undefined ? { supports } : {}),
        ...(woLink.purposeNote !== undefined ? { purposeNote: woLink.purposeNote } : {}),
        question: woLink.question ?? null,
        stopCondition: woLink.stopCondition ?? null,
        reviewAt: woLink.reviewAt ?? null,
        resourceLimit: woLink.resourceLimit ?? null
      })
    }
    for (const createdTask of createdTasks) ensureArtifactBindingShares(store, createdTask.id)

    const createdTaskIds = createdTasks.map((t) => t.id)
    const objectiveId = createdObjective?.id ?? preparedObjective.activeObjectiveId ?? null
    const outcome: 'confirmed' | 'partial' | 'empty' =
      createdTasks.length === 0 ? 'empty' : skipped.length > 0 ? 'partial' : 'confirmed'
    store.savePlanConfirmation(
      input.previewToken,
      input.projectId,
      createdTaskIds
    )
    savePlanTaskKeys(
      store,
      input.previewToken,
      [...createdByKey.entries()].map(([taskKey, task]) => ({ taskKey, taskId: task.id }))
    )
    // 预览状态与回执在同一事务里提交：任一步失败（包括这里的条件更新）全部回滚。
    if (stored) {
      const attempt: PlanConfirmAttempt = {
        outcome,
        createdTaskIds,
        skipped,
        objectiveId,
        issues: skippedIssueViews,
        warnings: [...warnings],
        deduplicated: false,
        at: controlledAt,
        dispatch: null,
        // 确认人：manager 表示管家提交时的宿主自动确认（V1.5 计划自动确认 §2.3）
        confirmedBy: input.actor ?? 'user'
      }
      if (!markPlanPreviewConfirmed(store, input.previewToken, attempt)) {
        throw planPreviewRejection(
          PLAN_PREVIEW_ISSUE_CODES.CONFLICT,
          '计划预览状态在确认过程中已变化（可能已被其他窗口确认、取消或替代），本次确认已整体回滚，请刷新查看已生效的结果。',
          '刷新计划卡片，先读取已提交的确认记录或新的预览版本。'
        )
      }
    }

    const totalEstCost = createdTasks.reduce((sum, t) => sum + t.estimatedCostUsd, 0)
    store.recordActivity({
      projectId: input.projectId,
      actor: input.actor ?? 'user',
      action: 'coordinator.plan_confirm',
      eventType: 'plan_confirmed',
      decision: 'allowed',
      reason: `确认计划预览（${input.previewToken}），创建 ${createdTasks.length} 个任务（预估成本 $${totalEstCost.toFixed(2)}）`,
      after: {
        previewToken: input.previewToken,
        taskIds: createdTaskIds,
        sprintId: targetSprintId,
        objectiveId: createdObjective?.id ?? null,
        effectiveObjectiveId: objectiveId,
        outcome
      },
      metadata: {
        previewToken: input.previewToken,
        prompt: preview.prompt,
        scope: preview.scope,
        learning: preview.learning,
        sprintId: targetSprintId,
        taskIds: createdTaskIds,
        objectiveId: createdObjective?.id ?? null,
        effectiveObjectiveId: objectiveId,
        objectiveTitle: createdObjective?.title ?? null,
        warnings,
        estimatedCostUsd: totalEstCost,
        outcome,
        skipped: skipped.map((entry) => ({
          key: entry.key,
          title: entry.title,
          reason: entry.reason,
          codes: entry.issues.map((issue) => issue.code)
        })),
        issues: skippedIssueViews
      }
    })

    const confirmedVersion = store.getPlanConfirmation(input.previewToken)?.version ?? 1
    ensurePlanConfirmationDecisionTrace(
      store,
      { ...store.getPlanConfirmation(input.previewToken)!, version: confirmedVersion },
      input,
      controlledAt
    )

    return {
      createdTasks,
      createdTaskIds,
      deduplicated: false,
      warnings,
      projectId: input.projectId,
      previewToken: input.previewToken,
      version: confirmedVersion,
      outcome,
      skipped,
      objectiveId,
      issues: skippedIssueViews,
      ...(createdObjective ? { createdObjective } : {})
    }
  })
}

export function planTasksFromPrompt(
  store: AdeStore,
  skills: SkillMeta[],
  projectId: string,
  prompt: string
): CoordinatorPlanResult {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`Project not found: ${projectId}`)
  }

  if (!usesEcommerceBaseline(project)) {
    const accounts = store.listAccountTracks(projectId)
    const planned = createPromotionTasks({
      store,
      projectId,
      projectName: project.name,
      prompt,
      profile: project.businessProfile,
      accounts,
      resolveSkills: (candidates) => filterSkills(candidates, new Set(skills.map((skill) => skill.id))),
      platformOf: (platform) => requireKnownPlatform(platform)
    })
    store.recordAudit({
      projectId,
      actor: 'coordinator',
      action: 'coordinator.plan',
      decision: 'allowed',
      reason: `按经营目标整理 ${planned.createdTasks.length} 个任务（文本起草与人工发布分开，不代发、不投流）`,
      metadataJson: JSON.stringify({
        prompt,
        taskIds: planned.createdTasks.map((task) => task.id),
        domain: project.businessProfile.domain,
        goal: project.businessProfile.goal
      })
    })
    return planned
  }

  const skus = store.listSkus(projectId)
  const accounts = store.listAccountTracks(projectId)
  const availableSkillIds = new Set(skills.map((s) => s.id))
  const categorySkill = pickCategorySkill(project.category, availableSkillIds)

  const primarySku =
    skus.find((s) => s.tier === 'S') ?? skus.find((s) => s.tier === 'A') ?? skus[0] ?? null

  const createdTasks: Task[] = []
  const summaryLines: string[] = []
  const skippedNotes: string[] = []

  // 1. Optional Research task when prompt asks for competitor / viral teardown
  let researchTaskId: string | null = null
  if (RESEARCH_KEYWORD_RE.test(prompt)) {
    const researchSkills = filterSkills(
      ['research-competitor-teardown', categorySkill],
      availableSkillIds
    )
    const researchTask = store.createTask({
      projectId,
      skuId: primarySku?.id ?? null,
      taskType: 'research',
      title: `竞品爆款拆解与分镜蓝图提取（${primarySku ? primarySku.code : project.category}）`,
      deliverable: '分镜蓝图（存入项目的竞品记录）与抽帧证据',
      description: `响应指令「${prompt}」：对竞品视频做真实抽帧，按片长套用分镜骨架模板；绑定模型时由模型根据关键帧改写镜头描述与口播，否则保存模板草稿并转人工在素材工坊完成。`,
      agentRole: 'research',
      skills: researchSkills,
      execution: executionForPlanItem(
        { agentRole: 'research', taskType: 'research', skills: researchSkills },
        true
      ),
      estimatedCostUsd: 0.4
    })
    createdTasks.push(researchTask)
    researchTaskId = researchTask.id
    summaryLines.push(
      `- **Research**：创建「${researchTask.title}」（挂载 \`${researchSkills.join('`, `')}\`），产出分镜蓝图与视觉锁定契约。`
    )
  }

  // 2. Stage-aware planning per AccountTrack
  for (const account of accounts) {
    if (account.stage === 'setup' || account.stage === 'paused') {
      skippedNotes.push(
        `- **${account.name}**（${account.stage} 阶段）：已跳过生产与发布任务（${
          account.stage === 'setup' ? '尚未完成登录与代理就绪' : '账号处于暂停/风控排查状态'
        }）。`
      )
      continue
    }

    requireKnownPlatform(account.platform)
    if (account.platform !== 'tiktok' && account.platform !== 'youtube_shorts') {
      skippedNotes.push(
        `- **${account.name}**：这个账号不走电商短视频派工，已跳过，不会生成带货任务。`
      )
      continue
    }

    const platSkill = platformSkillFor(account.platform)
    const chRole = channelRoleFor(account.platform)

    if (account.stage === 'warmup') {
      const creativeSkills = filterSkills(
        [platSkill, categorySkill, 'stage-warmup'],
        availableSkillIds
      )
      const creativeTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: null,
        parentTaskId: researchTaskId,
        taskType: 'content',
        title: `[${account.name}] 养号涨粉短视频创作（不挂车）`,
        deliverable: '养号涨粉成片 MP4（不挂车）',
        description: `账号处于 warmup 阶段，严格禁止挂车。围绕「${prompt}」制作泛兴趣/高完播涨粉短片，不附带商品链接。`,
        agentRole: 'creative',
        skills: creativeSkills,
        execution: executionForPlanItem(
          { agentRole: 'creative', taskType: 'content', skills: creativeSkills },
          true
        ),
        estimatedCostUsd: 0.6
      })

      const complianceTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: null,
        parentTaskId: creativeTask.id,
        taskType: 'compliance',
        title: `[${account.name}] 发布前合规复核（养号，绑定模型时加 AI 审片）`,
        deliverable: '合规初审报告（不挂车）',
        description: `复核产物文件可读性、SHA-256 跨账号防同质与平台基础规则，检查养号文案不得包含挂车导购引导${
          account.platform === 'youtube_shorts' ? '，并核验 YouTube 非儿童向标记' : ''
        }；绑定模型时附加 AI 审片。`,
        agentRole: 'compliance',
        skills: filterSkills([platSkill, 'stage-warmup'], availableSkillIds),
        execution: executionForPlanItem(
          {
            agentRole: 'compliance',
            taskType: 'compliance',
            skills: filterSkills([platSkill, 'stage-warmup'], availableSkillIds)
          },
          true
        ),
        estimatedCostUsd: 0.15
      })

      const channelTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: null,
        parentTaskId: complianceTask.id,
        taskType: 'publish',
        title: `[${account.name}] 发布审批与人工发布登记（养号不挂车）`,
        deliverable: '发布审批单与人工发布登记记录',
        description: `系统不操作平台。合规通过后提交发布审批，由你批准后在账号「${account.name}」的隔离浏览器里手动发布，再回来登记平台内容 ID；不挂载商品。`,
        agentRole: chRole,
        skills: filterSkills([platSkill], availableSkillIds),
        execution: executionForPlanItem(
          { agentRole: chRole, taskType: 'publish', skills: filterSkills([platSkill], availableSkillIds) },
          true
        ),
        estimatedCostUsd: 0
      })

      createdTasks.push(creativeTask, complianceTask, channelTask)
      summaryLines.push(
        `- **${account.name}（${account.stage} 养号阶段）**：派发 Creative → Compliance → ${chRole} 共 3 项任务，挂载 \`${creativeSkills.join('`, `')}\`，严格不挂车。`
      )
    } else {
      // limited / selling / scaling -> conversion + fast clone + jianying draft
      const targetSku: typeof primarySku = primarySku
      const skuLabel = targetSku ? `${targetSku.code} ${targetSku.name}` : project.category
      const creativeSkills = filterSkills(
        [
          platSkill,
          categorySkill,
          'stage-conversion',
          'replication-fast-clone'
        ],
        availableSkillIds
      )

      const creativeTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: targetSku?.id ?? null,
        parentTaskId: researchTaskId,
        taskType: 'content',
        title: `[${account.name}] ${skuLabel} 带货快复刻成片`,
        deliverable: `${skuLabel} 复刻成片 MP4`,
        description: `账号处于 ${account.stage} 阶段。响应「${prompt}」，锁骨架换血肉，按显式交付契约输出差异化变体成片。`,
        agentRole: 'creative',
        skills: creativeSkills,
        execution: executionForPlanItem(
          { agentRole: 'creative', taskType: 'content', skills: creativeSkills },
          true
        ),
        estimatedCostUsd: 1.5
      })

      const complianceTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: targetSku?.id ?? null,
        parentTaskId: creativeTask.id,
        taskType: 'compliance',
        title: `[${account.name}] 发布前合规复核（文件与查重校验，绑定模型时加 AI 审片）`,
        deliverable: '挂车片合规复核报告',
        description: `复核产物文件可读性、SHA-256 跨账号防同质与平台基础规则${
          account.platform === 'youtube_shorts' ? '，并核验 YouTube 非儿童向标记' : ''
        }；绑定模型时附加 AI 审片（竞品水印、实物一致性与前 3 秒钩子质量）。`,
        agentRole: 'compliance',
        skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds),
        execution: executionForPlanItem(
          {
            agentRole: 'compliance',
            taskType: 'compliance',
            skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds)
          },
          true
        ),
        estimatedCostUsd: 0.2
      })

      const channelTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: targetSku?.id ?? null,
        parentTaskId: complianceTask.id,
        taskType: 'publish',
        title: `[${account.name}] 挂车发布审批与人工发布登记`,
        deliverable: `${skuLabel} 发布审批与人工发布登记`,
        description: `系统不操作平台。合规通过后提交发布审批，由你批准后在账号「${account.name}」的隔离浏览器里手动发布并挂载 ${skuLabel}，再回来登记平台内容 ID。`,
        agentRole: chRole,
        skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds),
        execution: executionForPlanItem(
          {
            agentRole: chRole,
            taskType: 'publish',
            skills: filterSkills([platSkill, 'stage-conversion'], availableSkillIds)
          },
          true
        ),
        estimatedCostUsd: 0
      })

      createdTasks.push(creativeTask, complianceTask, channelTask)
      summaryLines.push(
        `- **${account.name}（${account.stage} 带货阶段）**：围绕主推款 ${skuLabel} 派发 Creative → Compliance → ${chRole} 共 3 项任务，挂载 \`${creativeSkills.join('`, `')}\`。`
      )
    }
  }

  // Fallback when no tasks were created at all
  if (createdTasks.length === 0) {
    const fallbackTask = store.createTask({
      projectId,
      skuId: primarySku?.id ?? null,
      taskType: 'research',
      title: `项目冷启动准备：梳理 SKU 分级与账号就绪清单`,
      deliverable: 'SKU 分级与账号冷启动就绪清单',
      description: `当前项目暂无处于活跃执行阶段的账号轨道。响应「${prompt}」，先完成 SKU 优先级确认并推动至少一个账号进入 warmup/selling 阶段。`,
      agentRole: 'research',
      skills: filterSkills([categorySkill], availableSkillIds),
      execution: executionForPlanItem(
        {
          agentRole: 'research',
          taskType: 'research',
          skills: filterSkills([categorySkill], availableSkillIds)
        },
        true
      ),
      estimatedCostUsd: 0.1
    })
    createdTasks.push(fallbackTask)
    summaryLines.push(
      `- **Research**：当前无活跃账号轨道，已创建冷启动准备任务「${fallbackTask.title}」。`
    )
  }

  const totalEstCost = createdTasks.reduce((sum, t) => sum + t.estimatedCostUsd, 0)

  store.recordAudit({
    projectId,
    actor: 'coordinator',
    action: 'coordinator.plan',
    decision: 'allowed',
    reason: `按账号阶段拆解并派发 ${createdTasks.length} 个任务（预估成本 $${totalEstCost.toFixed(2)}）`,
    metadataJson: JSON.stringify({
      prompt,
      taskIds: createdTasks.map((t) => t.id),
      estimatedCostUsd: totalEstCost
    })
  })

  const replyParts: string[] = [
    `已为项目「${project.name}」按各账号当前阶段拆解并创建 **${createdTasks.length}** 个待执行任务（预估总成本 **$${totalEstCost.toFixed(2)}**，尚未启动 Agent 执行）：`,
    ...summaryLines
  ]

  if (skippedNotes.length > 0) {
    replyParts.push('', '未派发账号说明：', ...skippedNotes)
  }

  replyParts.push('', '所有对外发布动作均需通过 Compliance 审片并由你在「Needs you」确认后才会执行。')

  return {
    reply: replyParts.join('\n'),
    createdTasks
  }
}

export function describeAccountTrackStage(account: AccountTrack): string {
  return `${account.name} (${account.platform} / ${account.stage})`
}
