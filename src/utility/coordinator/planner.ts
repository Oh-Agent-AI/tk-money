import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  ConfirmPlanInput,
  Objective,
  PlanPreview,
  PlanPreviewItem,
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
import { isSessionDriverRuntime } from '../agent-session/driver-factory'
import { runBotTurn, type BotTurnSessionPort } from '../bot/turn'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { savePlanTaskKeys } from '../db/manager-state'
import { usesEcommerceBaseline } from '../business/profile'
import { isExecutorSupported } from '../executor/task-executor'
import {
  EXECUTOR_IDS,
  MAX_ACTIONS_PER_TURN,
  MAX_MAX_TOOL_TURNS,
  MAX_TOOL_ACTIONS,
  OUTPUT_KEY_MAX_LENGTH,
  WORKSPACE_WRITER_ROLES,
  classifyExecution,
  executionForPlanItem,
  executionRuntimeGapReason,
  isUsableAgentRuntime,
  parseTaskExecution,
  stampPreviewItems,
  videoExecution,
  workspaceRuntimeCapability
} from '../../shared/execution'
import {
  createPromotionTasks,
  promotionAcceptanceCriteria,
  promotionAccountItems,
  promotionColdStartItem
} from './promotion-baseline'
import { channelRoleForPlatform, getPlatformProfile, requireKnownPlatform } from '../../shared/platform-registry'
import { countMemoryChars, renderMemoryPromptSection, selectMemoryForPrompt } from '../memory/prompt-memory'
import { defaultDomainSkillIds, selectDomainKnowledge } from '../knowledge/domain-catalog'
import { preflightArtifactInputs } from '../executor/artifact-input'
import { acceptedArtifactRejectionReason, isAcceptedArtifact } from '../acceptance/accepted-artifact'
import { promptContentHash } from '../executor/skill-prompt'
import {
  DEFAULT_TIMEOUT_MS,
  StructuredCliJsonError,
  checkCodexWorkspaceIsolation,
  runStructuredCli,
  type BrainCliRuntimeId,
  type StructuredCliResult
} from '../runtime/cli-runner'
import { EXECUTOR_ENTRY_TOOLS, getToolSpec } from '../tools/tool-registry'
import { createObjectiveFromDraftWithMapping } from '../okr/objective-setup'
import {
  preparePlanObjective,
  resolveGoalRefsForConfirmedTask
} from './objective-proposal'
import { PlanInputError } from './plan-errors'
export { PlanInputError } from './plan-errors'
import { BROWSER_TOOL_NAMES, normalizeBrowserOrigin } from '../../shared/browser-harness'
import {
  type ConfirmedLesson,
  LearningProposalError,
  PlanLearningProposalSchema,
  assertPlanLearningCurrent,
  confirmedLessons,
  validatePlanLearning
} from './plan-learning'
import { PlanValidationError, assertSelectionClosed, validatePlanGraph } from './plan-graph'

export interface CoordinatorPlanResult {
  reply: string
  createdTasks: Task[]
}

export interface ConfirmPlanResult {
  createdTasks: Task[]
  deduplicated: boolean
  warnings: string[]
  /** 本次确认事务内按联合提案新建的目标；未新建目标时不返回 */
  createdObjective?: Objective
}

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
        : executorId === 'video_assembly' ? [{ key: 'video', kind: 'video', required: true }]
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
            `runtimeMode=workspace 仅允许 ${WORKSPACE_WRITER_ROLES.join('/')}，且角色当前 Runtime 必须是 cli_codex`,
            '若填写 runtimeId，必须等于该角色的当前 Runtime 绑定',
            'image 仅允许在 workspace 内从显式声明的视频素材取帧，structured_data 可设 format=csv'
          ]
        : executorId === 'video_assembly' ? ['使用 builtin 模式和 local_builtin，按播放顺序引用项目视频']
        : [
            '若填写 runtimeId，必须等于该角色的当前 Runtime 绑定',
            '应用专用执行器只能声明固定交付契约中的唯一输出，且不接受 inputArtifactIds'
          ],
      acceptsInputArtifactIds: executorId === 'generic_agent' || executorId === 'video_assembly'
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
  browser_snapshot: { input: '{ leaseId, offset?, maxChars?, expectedRevision? }', output: '{ snapshot: BrowserSnapshot }' },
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

/** Test and confirm entry: store a preview without re-running the planner. */
export function rememberPlanPreview(preview: PlanPreview): void {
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

const CHANNEL_ROLES = new Set<AgentRole>([
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu'
])

function filterSkills(candidates: Array<string | null>, availableIds: Set<string>): string[] {
  const deduped = Array.from(new Set(candidates.filter((id): id is string => Boolean(id))))
  if (availableIds.size === 0) return deduped
  const matched = deduped.filter((id) => availableIds.has(id))
  return matched.length > 0 ? matched : deduped
}

export function planAcceptanceCriteria(item: PlanPreviewItem, execution: TaskExecution, warmup: boolean): string[] {
  if (item.taskType === 'publish') return promotionAcceptanceCriteria('publish')
  if (execution.executorId === 'video_research') return defaultAcceptanceCriteriaFor('research', warmup)
  if (execution.executorId === 'video_replication') return defaultAcceptanceCriteriaFor('content', warmup)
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
    case 'content':
      return isWarmup
        ? ['已生成可播放的养号成片 MP4', '确认画面无挂车元素与竞品水印']
        : ['已生成可播放成片 MP4 与剪映草稿包', '核心商品实拍槽位外观一致无畸变']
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
  scope?: PlanScope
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
            'replication-fast-clone',
            'export-jianying-draft'
          ],
          availableSkillIds
        )
        const creativeKey = `creative_${suffix}`
        const complianceKey = `compliance_${suffix}`
        const publishKey = `publish_${suffix}`

        items.push(
          {
            key: creativeKey,
            title: `[${account.name}] ${skuLabel} 带货快复刻 + 剪映草稿`,
            deliverable: `${skuLabel} 复刻成片 MP4 + 剪映草稿包`,
            description: `账号处于 ${account.stage} 阶段。响应「${prompt}」，锁骨架换血肉、优先绑定工厂实拍商品槽位，输出差异化变体成片与剪映可编辑草稿。`,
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
  cachePreview(preview)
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
        taskType: z.enum(['content', 'publish', 'research', 'compliance', 'general']),
        agentRole: z.enum([
          'coordinator',
          'research',
          'creative',
          'compliance',
          'channel_tiktok',
          'channel_youtube',
          'channel_x',
          'channel_xiaohongshu',
          'growth_analyst'
        ]),
        accountTrackId: z.string().nullable(),
        skuId: z.string().nullable(),
        skills: z.array(z.string()),
        estimatedCostUsd: z.number().min(0),
        requiresHumanConfirm: z.boolean(),
        humanConfirmNote: z.string().nullable(),
        dependsOnKey: z.string().nullable(),
        execution: z.object({
          mode: z.string(),
          executorId: z.string().nullable(),
          runtimeId: z.string().nullable(),
          runtimeMode: z.enum(['inference', 'workspace']).nullish(),
          maxToolTurns: z.number().int().min(1).max(MAX_MAX_TOOL_TURNS).optional(),
          maxActionsPerTurn: z.number().int().min(1).max(MAX_ACTIONS_PER_TURN).optional(),
          maxActionsPerRun: z.number().int().min(1).max(MAX_TOOL_ACTIONS).optional(),
          inputArtifactIds: z.array(z.string()),
          expectedOutputs: z.array(z.object({
            key: z.string(),
            kind: z.string(),
            format: z.literal('csv').nullish(),
            required: z.boolean(),
            acceptanceCriteria: z.array(z.string())
          }).strict()),
          browserResearch: z.object({ allowedOrigins: z.array(z.string()) }).strict().nullish()
        }).strict().nullish()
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
          taskType: {
            type: 'string',
            enum: ['content', 'publish', 'research', 'compliance', 'general']
          },
          agentRole: {
            type: 'string',
            enum: [
              'coordinator',
              'research',
              'creative',
              'compliance',
              'channel_tiktok',
              'channel_youtube',
              'channel_x',
              'channel_xiaohongshu',
              'growth_analyst'
            ]
          },
          accountTrackId: { type: ['string', 'null'] },
          skuId: { type: ['string', 'null'] },
          skills: { type: 'array', items: { type: 'string' } },
          estimatedCostUsd: { type: 'number', minimum: 0 },
          requiresHumanConfirm: { type: 'boolean' },
          humanConfirmNote: { type: ['string', 'null'] },
          dependsOnKey: { type: ['string', 'null'] },
          execution: {
            type: 'object',
            additionalProperties: false,
            required: ['mode', 'executorId', 'runtimeId', 'runtimeMode', 'inputArtifactIds', 'expectedOutputs'],
            properties: {
              mode: { type: 'string', enum: ['agent', 'human', 'builtin'] },
              executorId: { type: ['string', 'null'] },
              runtimeId: { type: ['string', 'null'] },
              runtimeMode: { type: ['string', 'null'], enum: ['inference', 'workspace', null] },
              maxToolTurns: { type: 'integer', minimum: 1, maximum: MAX_MAX_TOOL_TURNS },
              maxActionsPerTurn: { type: 'integer', minimum: 1, maximum: MAX_ACTIONS_PER_TURN },
              maxActionsPerRun: { type: 'integer', minimum: 1, maximum: MAX_TOOL_ACTIONS },
              inputArtifactIds: { type: 'array', items: { type: 'string' } },
              browserResearch: {
                type: ['object', 'null'],
                additionalProperties: false,
                required: ['allowedOrigins'],
                properties: { allowedOrigins: { type: 'array', items: { type: 'string' } } }
              },
              expectedOutputs: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['key', 'kind', 'format', 'required', 'acceptanceCriteria'],
                  properties: {
                    key: { type: 'string' },
                    kind: { type: 'string' },
                    format: { type: ['string', 'null'], enum: ['csv', null] },
                    required: { type: 'boolean' },
                    acceptanceCriteria: { type: 'array', items: { type: 'string' } }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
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
    const instructions = store.getBotProfile(projectId).instructions.trim()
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

interface PlanIssue {
  code: string
  severity: 'block'
  field: string
  taskKey?: string
  reason: string
  resolution: string
}

class PlanProposalError extends Error {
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
        severity: 'block',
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
      severity: 'block',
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
      severity: 'block',
      field: issue.path.join('.') || 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: `${issue.message}。按计划 JSON Schema 修正此字段。`
    }))
  }
  if (error instanceof StructuredCliJsonError) {
    return [{
      code: 'INVALID_JSON', severity: 'block', field: 'plan',
      reason: 'Agent 返回的计划格式不合法',
      resolution: '重新返回一个符合计划 JSON Schema 的完整 JSON 对象。'
    }]
  }
  if (error instanceof LearningProposalError) {
    return [{
      code: 'LEARNING_EVIDENCE_INVALID', severity: 'block', field: 'learning',
      reason: error.message, resolution: '使用本次提供的已批准经验 ID，填写待验证假设和验证方案。'
    }]
  }
  if (error instanceof PlanValidationError) {
    return [{
      code: 'INVALID_DEPENDENCY_GRAPH', severity: 'block', field: 'items',
      reason: error.message, resolution: '使用唯一的任务 key，并修正缺失、自引用或循环依赖。'
    }]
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
      code: 'INVALID_JSON', severity: 'block', field: 'plan',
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
  sessions?: BotTurnSessionPort,
  /** FIX-03.1: workspace 契约的 Codex 原生工具隔离探测；默认生产路径用真实探测，测试可注入 */
  workspaceIsolationProbe?: typeof checkCodexWorkspaceIsolation
): Promise<PlanPreview> {
  const binding = store.getRuntimeBinding('coordinator', projectId)
  // 计划只由主 Agent 制定（spec-项目Bot §6.1）：规则计划器不单独给 CEO，只作为参考基线交给 Agent
  if (!isBrainCliRuntime(binding.runtimeId)) {
    throw new Error(NO_AGENT_PLAN_MESSAGE)
  }

  // Build deterministic baseline first (validates project & scope, creates ZERO DB tasks)
  const baseline = previewPlan(store, skills, projectId, prompt, scope)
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
  const activeAccountMap = new Map(activeScopedAccounts.map((a) => [a.id, a]))

  const requestedSkuIds = (scope?.skuIds ?? []).filter(Boolean)
  const scopedSkus =
    requestedSkuIds.length > 0 ? allSkus.filter((s) => requestedSkuIds.includes(s.id)) : allSkus
  const allowedSkuMap = new Map(scopedSkus.map((s) => [s.id, s]))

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

  const skillAppliesTo = (skill: SkillMeta, account: AccountTrack | null): boolean =>
    (skill.platforms.length === 0 || Boolean(account && skill.platforms.includes(account.platform))) &&
    (skill.stages.length === 0 || Boolean(account && skill.stages.includes(account.stage)))
  const scopedSkills = skills.filter((skill) =>
    skillAppliesTo(skill, null) || activeScopedAccounts.some((account) => skillAppliesTo(skill, account))
  )
  const skillById = new Map(scopedSkills.map((skill) => [skill.id, skill]))
  const knowledgeIndex = catalog.entries.map(({ id, title, version, source }) => ({ id, title, version, source }))
  const skillIndex = scopedSkills.map(({ id, description, version, platforms, stages }) => ({
    id, description, version, platforms, stages
  }))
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
    '3. taskType="publish" 的任务 requiresHumanConfirm 必须为 true，agentRole 为该账号平台对应的渠道角色（channel_tiktok、channel_youtube、channel_x 或 channel_xiaohongshu）；',
    '执行契约：优先在 execution 声明运行方式、执行器、运行时、已有输入产物 ID 和预期交付。runtimeMode 可用 inference；已绑定 Codex 的通用 Agent 可选 workspace，在宿主授权下按输入 ID 读取并按输出键写入。通用执行器可登记多个文本、文档、结构化数据或纯文本内容包；每项输出 key 使用唯一的 ASCII 字母、数字、下划线或短横线。本地视频拼接使用 builtin / video_assembly，按顺序填项目视频素材 ID，并声明必需 video 输出。受控工作区可以从声明的视频素材取帧交付图片；结构化数据项可设 format=csv，由宿主导出。未知能力会拒绝。人工发布的 execution 使用 human，executorId、runtimeId 填 null；发布回执由运营另行登记。为每项新任务明确填写 execution，按已注册能力选择，不要从领域、角色或任务文案推测交付方式。',
    'workspace 执行可选声明预算字段：maxToolTurns（1..32，默认 8）、maxActionsPerTurn（1..32，默认 8）、maxActionsPerRun（≤ maxToolTurns × maxActionsPerTurn）；必需输出数量超过动作预算或隔离能力探测失败会被拒绝。',
    `只读浏览器研究（可选，首轮仅 research 角色）：仅当用户需求明确给出要访问的公开来源 URL 时，可在 execution.browserResearch.allowedOrigins 填写这些来源的 http(s) origin（不得写内网/环回地址，不得扩大范围）。必须同时满足 generic_agent、runtimeMode=\"workspace\"、agentRole=research，否则会被拒绝。用户未明确给出来源时不要启用浏览器研究，也不要编造网址。可用只读浏览器工具：${JSON.stringify(browserResearchCapabilities())}`,
    '4. 任务间依赖用 dependsOnKey 引用前序任务的 key（如 compliance 依赖 creative，publish 依赖 compliance）。',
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
    `可用技能索引（正文由 Worker 加载）：${JSON.stringify(skillIndex)}`,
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
        workspace: workspaceRuntimeCapability(runtimeId)
      }))
    )}`,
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
      const key = rawItem.key.trim()
      const issue = (code: string, field: string, reason: string, resolution: string): void => {
        issues.push({ code, severity: 'block', field, taskKey: key, reason, resolution })
      }
      const account = rawItem.accountTrackId == null ? null : activeAccountMap.get(rawItem.accountTrackId) ?? null
      const sku = rawItem.skuId == null ? null : allowedSkuMap.get(rawItem.skuId) ?? null
      const agentRole = rawItem.agentRole
      const isPublishTask = rawItem.taskType === 'publish'
      if (rawItem.accountTrackId !== null && !account) {
        issue('ACCOUNT_OUT_OF_SCOPE', 'accountTrackId', '账号超出所选范围或非活跃',
          '使用允许的活跃账号；不需要账号的任务可填 null。')
      }
      if (rawItem.skuId !== null && !sku) {
        issue('SKU_OUT_OF_SCOPE', 'skuId', 'SKU 超出所选范围', '选择允许的 SKU，或为无需商品的任务填 null。')
      }
      if (sku && account?.stage === 'warmup') {
        issue('WARMUP_SKU', 'skuId', 'warmup 阶段不允许绑定 SKU', '为该账号制定无需 SKU 的任务。')
      }
      if (sku && account && isPublishTask &&
          (!account.capabilities.canAttachProduct || !getPlatformProfile(account.platform)?.supportsProductAttachment)) {
        issue('PRODUCT_ATTACHMENT_UNAVAILABLE', 'skuId', '账号或平台未开放商品绑定',
          '选择有权限的目标账号，或提交无需商品绑定的发布任务。')
      }
      for (const id of rawItem.skills.filter((id) => {
        const skill = skillById.get(id)
        // 无账号任务只能使用 platforms/stages 都为空的通用技能；有账号按平台/阶段校验。
        return !skill || !skillAppliesTo(skill, account)
      })) {
        issue('SKILL_UNAVAILABLE', 'skills', `技能「${id}」未在可用范围内`,
          '从当前提供的技能索引中选择技能，或提交不依赖该技能的任务。')
      }
      if (account && (isPublishTask || CHANNEL_ROLES.has(agentRole)) && agentRole !== channelRoleFor(account.platform)) {
        issue('CHANNEL_ROLE_MISMATCH', 'agentRole', '渠道角色与账号平台不一致',
          `使用账号平台对应的角色 ${channelRoleFor(account.platform)}。`)
      }
      if (isPublishTask && !account && rawItem.accountTrackId === null) {
        issue('PUBLISH_ACCOUNT_REQUIRED', 'accountTrackId', '发布任务缺少目标账号', '选择授权范围内的活跃账号。')
      }
      if (isPublishTask && account && (!account.capabilities.canPublish || !getPlatformProfile(account.platform)?.opened)) {
        issue('PUBLISH_UNAVAILABLE', 'accountTrackId', '目标账号或平台当前未开放发布',
          '选择具备发布能力的目标账号，或将任务调整为仅准备交付。')
      }
      if (isPublishTask && !rawItem.requiresHumanConfirm) {
        issue('APPROVAL_REQUIRED', 'requiresHumanConfirm', '发布任务必须经过人工确认', '将该字段设为 true。')
      }
      const resolvedSkills = [...new Set(rawItem.skills)]
      let execution: TaskExecution | undefined
      const proposed = rawItem.execution
      if (!proposed) {
        issue('EXECUTION_REQUIRED', 'execution', '新任务缺少执行契约', '明确选择执行方式和预期交付。')
      }
      if (proposed) {
        const parsed = parseTaskExecution({
          ...proposed,
          skillIds: resolvedSkills,
          runtimeId: proposed.runtimeId ?? undefined,
          runtimeMode: proposed.runtimeMode ?? undefined
        })
        if ('error' in parsed) {
          issue('EXECUTION_CONTRACT_INVALID', 'execution', parsed.error, '选择已登记的执行能力、Runtime 和输出类型。')
        } else {
          execution = parsed.execution
          if (execution.browserResearch) {
            const userOrigins = browserOriginsInRequest(prompt)
            for (const origin of execution.browserResearch.allowedOrigins) {
              if (!userOrigins.has(origin)) {
                issue(
                  'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER',
                  'execution.browserResearch',
                  `浏览器研究来源 ${origin} 未在当前用户需求中出现，模型不能自行添加授权来源`,
                  '只填写用户明确给出的公开来源 origin；没有明确来源时不要启用浏览器研究。'
                )
              }
            }
          }
          const dispatch = classifyExecution({ execution, executionContractError: null, agentRole })
          if ((isPublishTask || CHANNEL_ROLES.has(agentRole)) && execution.mode !== 'human') {
            issue('HUMAN_CHANNEL_REQUIRED', 'execution.mode', '渠道与发布任务需要人工执行', '将执行方式设为 human。')
          }
          if (dispatch.kind === 'blocked') {
            issue('EXECUTION_UNSUPPORTED', 'execution', dispatch.reason, '选择支持该交付的执行器，或把不同交付拆成独立任务。')
          } else if (dispatch.kind === 'human') {
            if (isPublishTask && execution.expectedOutputs.length > 0) {
              issue('PUBLISH_OUTPUT_UNSUPPORTED', 'execution.expectedOutputs', '发布回执通过发布登记验收',
                '提交空输出列表，人工发布后再登记回执。')
            }
            if (execution.executorId || execution.runtimeId) {
              issue('HUMAN_EXECUTION_INVALID', 'execution', '人工任务不能同时指定自动执行器或 Runtime',
                '将 executorId 和 runtimeId 设为 null。')
            }
          } else if (dispatch.kind === 'run') {
            const tool = getToolSpec(EXECUTOR_ENTRY_TOOLS[dispatch.executorId])
            if (tool?.status !== 'implemented' || !tool.allowedRoles.includes(agentRole)) {
              issue('EXECUTOR_ROLE_NOT_AUTHORIZED', 'execution.executorId', '任务角色没有调用该执行能力的授权',
                '选择当前角色已获授权的能力，或提交符合工具授权的分工。')
            }
            const binding = store.getRuntimeBinding(agentRole, projectId)
            const runtimeGap = executionRuntimeGapReason({ execution, executionContractError: null, agentRole }, binding.runtimeId)
            if (runtimeGap) issue('RUNTIME_UNAVAILABLE', 'execution.runtimeId', runtimeGap, '选择用户已绑定的可用 Runtime，或提交人工执行方案。')
            const outputs = execution.expectedOutputs
            if (account && dispatch.executorId === 'generic_agent' &&
                outputs.some(({ kind, required }) => required && kind === 'content_package') &&
                !getPlatformProfile(account.platform)?.contentTypes.includes('text')) {
              issue('PLATFORM_OUTPUT_UNSUPPORTED', 'execution.expectedOutputs', '平台不接受纯文本内容包',
                '提交符合平台媒体能力的交付，或将任务规划为不发布的文档。')
            }
            if (!outputs.some(({ required }) => required) ||
                outputs.some(({ key }) => !/^[a-zA-Z0-9_-]+$/.test(key))) {
              issue('OUTPUT_COMBINATION_UNSUPPORTED', 'execution.expectedOutputs', '自动执行需要至少一项带有效 key 的必需产物',
                '声明必需交付，并用 ASCII 字母、数字、下划线或短横线命名输出键。')
            } else if (dispatch.executorId !== 'generic_agent' && dispatch.executorId !== 'video_assembly') {
              const [supported] = videoExecution(dispatch.executorId).expectedOutputs
              const [output] = outputs
              if (outputs.length !== 1 || output.kind !== supported.kind || output.key !== supported.key) {
                issue('OUTPUT_COMBINATION_UNSUPPORTED', 'execution.expectedOutputs', '应用专用执行器的固定交付契约',
                  `仅声明输出 ${supported.key}，类型为 ${supported.kind}。`)
              }
            }
          }

          if (execution.inputArtifactIds.length > 0 &&
              !(dispatch.kind === 'run' && (dispatch.executorId === 'generic_agent' || dispatch.executorId === 'video_assembly'))) {
            issue('INPUTS_UNSUPPORTED_BY_EXECUTOR', 'execution.inputArtifactIds',
              '只有 generic_agent 和 video_assembly 执行器接受声明输入',
              '移除 inputArtifactIds，或改用 generic_agent 执行器。')
          }
          // FIX-01.2/01.4: 规划阶段即用与执行器同一套 preflight 校验验收状态、类型、可读性、
          // 重复与 12 文件 / 64 KiB（workspace 模式另有预算）上限，附可修复的 remediation。
          const inputPreflight = preflightArtifactInputs(store, { projectId }, execution)
          for (const inputIssue of inputPreflight.issues) {
            issue(
              inputIssue.code,
              'execution.inputArtifactIds',
              inputIssue.reason,
              inputIssue.remediation ?? '仅引用当前项目中已验收的文本类产物，并遵守输入数量与大小上限。'
            )
          }
          if (execution.expectedOutputs.length > 1 &&
              new Set(execution.expectedOutputs.map(({ key }) => key)).size !== execution.expectedOutputs.length) {
            issue('OUTPUT_KEY_DUPLICATE', 'execution.expectedOutputs', '输出键重复', '为各输出使用不同的 key。')
          }
        }
      }

      const humanConfirmNote =
        rawItem.humanConfirmNote ??
        (isPublishTask
          ? '首版不自动操作平台发布：需通过发布审批后由运营人工发布并登记平台内容 ID。'
          : null)

      sanitizedItems.push({
        key,
        title: rawItem.title.trim(),
        deliverable: rawItem.deliverable.trim(),
        description: rawItem.description.trim(),
        taskType: rawItem.taskType,
        agentRole,
        accountTrackId: account?.id ?? null,
        accountName: account?.name ?? null,
        accountStage: account?.stage ?? null,
        skuId: sku?.id ?? null,
        skuCode: sku?.code ?? null,
        skills: resolvedSkills,
        estimatedCostUsd: Math.round(Math.max(0, rawItem.estimatedCostUsd) * 100) / 100,
        requiresHumanConfirm: rawItem.requiresHumanConfirm,
        humanConfirmNote,
        dependsOnKey: rawItem.dependsOnKey?.trim() || null,
        executorSupported: isExecutorSupported(agentRole),
        ...(execution ? { execution } : {})
      })
    }

    if (issues.length > 0) throw new PlanProposalError(issues)

    const plannedItems = stampPreviewItems(sanitizedItems, false)

    if (plannedItems.length === 0) {
      throw new PlanProposalError([{
        code: 'EMPTY_PLAN', severity: 'block', field: 'items',
        reason: 'Agent 未提供任何任务', resolution: '提交至少一个可核验的任务。'
      }])
    }

    validatePlanGraph(plannedItems)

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
            phase: 'plan'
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
      preview = validateProposal(cliRes)
      const workspaceItems = preview.items.filter((item) => item.execution?.runtimeMode === 'workspace')
      if (workspaceItems.length > 0) {
        // checkCodexWorkspaceIsolation 是异步的；confirmPlan 保持同步 API 兼容，
        // 因此把真实能力探测放在同样异步的规划阶段，探测失败进入一次修复（可改为 inference）。
        const probe = workspaceIsolationProbe ??
          (cliRunnerOverride ? null : checkCodexWorkspaceIsolation)
        if (probe) {
          const probeResult = await probe()
          if (!probeResult.ok) {
            const reason = probeResult.reason ??
              `Codex 原生工具隔离探测失败${probeResult.tools.length > 0 ? `：${probeResult.tools.join('、')}` : ''}`
            throw new PlanProposalError([{
              code: 'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE',
              severity: 'block',
              field: 'execution.runtimeMode',
              taskKey: workspaceItems[0].key,
              reason,
              resolution: '升级 Codex、移除自定义工具/配置，或把任务的 runtimeMode 改为 inference 后重新提交计划。'
            }])
          }
        }
      }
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
    cachePreview(preview)
    return preview
  }
  throw new Error('Agent 未能提供可用计划')
}

function browserOriginsInRequest(text: string): Set<string> {
  const origins = new Set<string>()
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s<>"'\x60，。；！？、）】]+/gi)) {
    const origin = normalizeBrowserOrigin(candidate.replace(/[),.;!?\]]+$/, ''))
    if (origin) origins.add(origin)
  }
  return origins
}

/** Check execution against current host state before preview or task creation. */
export function assertPlanTaskExecution(
  store: AdeStore,
  projectId: string,
  item: PlanPreviewItem,
  execution: TaskExecution,
  prompt: string
): void {
  if ((item.taskType === 'publish' || CHANNEL_ROLES.has(item.agentRole)) && execution.mode !== 'human') {
    throw new PlanInputError('HUMAN_CHANNEL_REQUIRED', `任务「${item.title}」需要人工执行`)
  }
  // FIX-03.6: 确认前重新跑执行契约分类，blocked（保留输出键/零输出/预算超额等）
  // 不能因为 executionRuntimeGapReason 对 blocked 返回 null 而漏过。
  const dispatch = classifyExecution({ execution, executionContractError: null, agentRole: item.agentRole })
  if (dispatch.kind === 'blocked') {
    throw new PlanInputError(
      'EXECUTION_UNSUPPORTED',
      `任务「${item.title}」的执行契约无效：${dispatch.reason}`
    )
  }
  if (execution.browserResearch) {
    const userOrigins = browserOriginsInRequest(prompt)
    for (const origin of execution.browserResearch.allowedOrigins) {
      if (!userOrigins.has(origin)) {
        throw new PlanInputError(
          'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER',
          `任务「${item.title}」的浏览器研究来源 ${origin} 未在用户需求中出现；确认前不能新增授权来源`
        )
      }
    }
  }
  if (execution.inputArtifactIds.length > 0 &&
      !(dispatch.kind === 'run' && (dispatch.executorId === 'generic_agent' || dispatch.executorId === 'video_assembly'))) {
    throw new PlanInputError(
      'INPUTS_UNSUPPORTED_BY_EXECUTOR',
      `任务「${item.title}」的执行器 ${execution.executorId ?? execution.mode} 不支持 inputArtifactIds，请重新规划`
    )
  }
  for (const artifactId of execution.inputArtifactIds) {
    const asset = store.getAsset(artifactId)
    if (!asset || !isAcceptedArtifact(store, projectId, asset)) {
      const rejection = asset
        ? acceptedArtifactRejectionReason(store, projectId, asset) ?? 'INPUT_NOT_ACCEPTED'
        : 'missing'
      throw new PlanInputError(
        'INPUT_NOT_ACCEPTED',
        `任务「${item.title}」的输入产物 ${artifactId} 不是已验收输入（${rejection}），请重新规划`
      )
    }
  }
  const inputPreflight = preflightArtifactInputs(store, { projectId }, execution)
  if (inputPreflight.issues.length > 0) {
    const first = inputPreflight.issues[0]
    throw new PlanInputError(
      first.code,
      `${first.reason}${first.remediation ? `；${first.remediation}` : ''}`
    )
  }
  // FIX-04.4: 对每个执行契约无条件重新计算 Runtime gap（不再只查 pinned/workspace）；
  // 预览后角色绑定变成 local_builtin/cli_mmx 时静态确认即拒绝，避免创建必然失败的任务。
  const binding = store.getRuntimeBinding(item.agentRole, projectId)
  const gap = executionRuntimeGapReason(
    { execution, executionContractError: null, agentRole: item.agentRole },
    binding.runtimeId
  )
  if (gap) throw new Error(gap)
}

export function confirmPlan(store: AdeStore, input: ConfirmPlanInput): ConfirmPlanResult {
  // 1. Idempotency check via SQLite plan_confirmations
  const existingConfirmation = store.getPlanConfirmation(input.previewToken)
  if (existingConfirmation) {
    const existingTasks = existingConfirmation.taskIds
      .map((id) => store.getTask(id))
      .filter((t): t is Task => Boolean(t))
    return {
      createdTasks: existingTasks,
      deduplicated: true,
      warnings: []
    }
  }

  // 2. Load cached preview
  const preview = previewCache.get(input.previewToken)
  if (!preview) {
    throw new Error(`计划预览不存在或已过期（previewToken=${input.previewToken}），请重新生成计划预览。`)
  }
  if (preview.projectId !== input.projectId) {
    throw new Error('计划预览与目标项目不匹配，请重新生成计划预览。')
  }
  const project = store.getProject(input.projectId)
  if (!project) {
    throw new Error(`项目不存在：${input.projectId}`)
  }
  const ecommerceProject = usesEcommerceBaseline(project)

  if (preview.learning) assertPlanLearningCurrent(store, input.projectId, preview.learning)

  // Illegal graphs and open selections fail before any task or confirmation row is written.
  validatePlanGraph(preview.items)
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

  for (const item of candidateItems) {
    if (item.accountTrackId) {
      const account = store.getAccountTrack(item.accountTrackId)
      if (account && account.projectId !== input.projectId) {
        throw new Error(`任务「${item.title}」的账号不属于当前项目，计划已拒绝`)
      }
    }
    if (item.skuId) {
      const sku = store.getSku(item.skuId)
      if (sku && sku.projectId !== input.projectId) {
        throw new Error(`任务「${item.title}」的 SKU 不属于当前项目，计划已拒绝`)
      }
    }
  }

  for (const item of candidateItems) {
    // Historical and manual previews may still need the original fallback.
    const execution = item.execution ?? executionForPlanItem(item, ecommerceProject)
    assertPlanTaskExecution(store, input.projectId, item, execution, preview.prompt ?? '')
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
    let isWarmupMode = false
    let skipReason: string | null = null

    if (item.accountTrackId) {
      const current = currentAccounts.get(item.accountTrackId) ?? null
      if (!current) {
        skipReason = `已跳过任务「${item.title}」：目标账号已不存在。`
      } else if (current.stage === 'setup' || current.stage === 'paused') {
        skipReason = `账号「${current.name}」当前处于 ${current.stage} 阶段，已拦截任务「${item.title}」。`
      } else {
        isWarmupMode = current.stage === 'warmup'
        if (item.skuId && isWarmupMode) {
          skipReason = item.taskType === 'publish'
            ? `账号「${current.name}」处于 warmup 阶段（禁止挂车），已拦截挂车发布任务「${item.title}」。`
            : `账号「${current.name}」处于 warmup 阶段，任务「${item.title}」的商品绑定需要重新规划。`
        } else if (item.taskType === 'publish' &&
                   (!current.capabilities.canPublish || !getPlatformProfile(current.platform)?.opened)) {
          skipReason = `账号「${current.name}」未开放发布，已拦截任务「${item.title}」。`
        } else if (item.skuId && item.taskType === 'publish' &&
                   (!current.capabilities.canAttachProduct || !getPlatformProfile(current.platform)?.supportsProductAttachment)) {
          skipReason = `账号「${current.name}」未开放商品绑定，已拦截发布任务「${item.title}」。`
        }
      }
    }

    prepared.set(item.key, {
      item,
      skipReason,
      isWarmupMode
    })
  }

  // A skipped upstream must not leave its downstream as an orphan with a null parent.
  for (const key of createOrder) {
    const row = prepared.get(key)
    if (!row || row.skipReason) continue
    const parentKey = row.item.dependsOnKey
    if (!parentKey) continue
    const parent = prepared.get(parentKey)
    if (!parent || parent.skipReason) {
      const parentTitle = itemByKey.get(parentKey)?.title ?? parentKey
      row.skipReason = `已跳过任务「${row.item.title}」：上游「${parentTitle}」未创建，不能脱离依赖单独开工。`
    }
  }
  for (const row of prepared.values()) {
    if (row.skipReason) warnings.push(row.skipReason)
  }

  return withTransaction(store, () => {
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
      const parentTaskId = row.item.dependsOnKey
        ? (createdByKey.get(row.item.dependsOnKey)?.id ?? null)
        : null
      if (row.item.dependsOnKey && !parentTaskId) {
        throw new Error(`任务「${row.item.title}」的上游未创建，已中止确认以避免孤儿任务`)
      }

      const execution = row.item.execution ?? executionForPlanItem(row.item, ecommerceProject)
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
        sprintId: targetSprintId,
        taskType: row.item.taskType,
        title: row.item.title,
        deliverable: row.item.deliverable,
        description: row.item.description,
        assignee: row.item.agentRole,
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

      createdByKey.set(row.item.key, created)
      createdTasks.push(created)
    }

    store.savePlanConfirmation(
      input.previewToken,
      input.projectId,
      createdTasks.map((t) => t.id)
    )
    savePlanTaskKeys(
      store,
      input.previewToken,
      [...createdByKey.entries()].map(([taskKey, task]) => ({ taskKey, taskId: task.id }))
    )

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
        taskIds: createdTasks.map((t) => t.id),
        sprintId: targetSprintId,
        objectiveId: createdObjective?.id ?? null
      },
      metadata: {
        previewToken: input.previewToken,
        prompt: preview.prompt,
        scope: preview.scope,
        learning: preview.learning,
        sprintId: targetSprintId,
        taskIds: createdTasks.map((t) => t.id),
        objectiveId: createdObjective?.id ?? null,
        objectiveTitle: createdObjective?.title ?? null,
        warnings,
        estimatedCostUsd: totalEstCost
      }
    })

    return {
      createdTasks,
      deduplicated: false,
      warnings,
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
          'replication-fast-clone',
          'export-jianying-draft'
        ],
        availableSkillIds
      )

      const creativeTask = store.createTask({
        projectId,
        accountTrackId: account.id,
        skuId: targetSku?.id ?? null,
        parentTaskId: researchTaskId,
        taskType: 'content',
        title: `[${account.name}] ${skuLabel} 带货快复刻 + 剪映草稿`,
        deliverable: `${skuLabel} 复刻成片 MP4 + 剪映草稿`,
        description: `账号处于 ${account.stage} 阶段。响应「${prompt}」，锁骨架换血肉、优先绑定工厂实拍商品槽位，输出差异化变体成片与剪映可编辑草稿。`,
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
