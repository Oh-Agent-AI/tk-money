import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  ConfirmPlanInput,
  PlanPreview,
  PlanPreviewItem,
  PlanScope,
  Platform,
  PromptReferenceTrace,
  RuntimeProviderId,
  SkillMeta,
  Sku,
  Task,
  TaskType
} from '../../shared/contracts'
import { isSessionDriverRuntime } from '../agent-session/driver-factory'
import { runBotTurn, type BotTurnSessionPort } from '../bot/turn'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { usesEcommerceBaseline } from '../business/profile'
import { getExecutorCapabilities, isExecutorSupported } from '../executor/task-executor'
import { executionForPlanItem, stampPreviewItems } from '../../shared/execution'
import {
  adjustPromotionModelItems,
  createPromotionTasks,
  isProductAttachItem,
  looksLikeCommerceTemplate,
  promotionAcceptanceCriteria,
  promotionAccountItems,
  promotionColdStartItem
} from './promotion-baseline'
import { channelRoleForPlatform, getPlatformProfile, requireKnownPlatform } from '../../shared/platform-registry'
import { renderMemoryPromptSection, selectMemoryForPrompt } from '../memory/prompt-memory'
import { defaultDomainSkillIds, selectDomainKnowledge } from '../knowledge/domain-catalog'
import { promptContentHash } from '../executor/skill-prompt'
import { DEFAULT_TIMEOUT_MS, runStructuredCli, type BrainCliRuntimeId } from '../runtime/cli-runner'
import { assertPlanLearningCurrent, confirmedLessons, parsePlanLearning } from './plan-learning'
import { assertSelectionClosed, validatePlanGraph } from './plan-graph'

export interface CoordinatorPlanResult {
  reply: string
  createdTasks: Task[]
}

export interface ConfirmPlanResult {
  createdTasks: Task[]
  deduplicated: boolean
  warnings: string[]
}

const RESEARCH_KEYWORD_RE = /竞品|爆款|拆解|对标|选品|teardown|benchmark/i
/** Bot 没有可用的主 Agent 时，制定计划抛出的说明 */
const NO_AGENT_PLAN_MESSAGE =
  'Bot 没有接入可用的 Agent，无法制定计划。请先在对话上方的 Agent 选择器里选一个已安装的 Agent。'
const MAX_CACHED_PREVIEWS = 200
const previewCache = new Map<string, PlanPreview>()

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
      sprintId: scope?.sprintId ?? null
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
        dependsOnKey: z.string().nullable()
      })
    )
    .min(1)
})

const COORDINATOR_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'items'],
  properties: {
    summary: { type: 'string' },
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
          'dependsOnKey'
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
          dependsOnKey: { type: ['string', 'null'] }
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

export async function previewPlanWithRuntime(
  store: AdeStore,
  skills: SkillMeta[],
  projectId: string,
  prompt: string,
  scope?: PlanScope,
  dataDir?: string,
  cliRunnerOverride?: typeof runStructuredCli,
  /** 常驻会话服务；有会话驱动的运行时改走会话回合（bot/turn.ts），其余照旧一次性调用 */
  sessions?: BotTurnSessionPort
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

  const ecommerceProject = usesEcommerceBaseline(project)
  const catalog = selectDomainKnowledge(project)
  const planMemories = selectMemoryForPrompt(store.listProjectMemory(projectId))
  const lessons = confirmedLessons(store, projectId, planMemories.filter((entry) => entry.inPrompt))
  const isNextRound = /第二轮|下一轮|下一周期|根据复盘|next (?:round|cycle)/i.test(prompt)
  const useLearning = isNextRound && lessons.length > 0

  const scopedSkills = skills.filter((skill) =>
    (ecommerceProject || (skill.scope !== 'replication' && skill.scope !== 'export' && skill.id !== 'stage-conversion')) &&
    (skill.platforms.length === 0 && skill.stages.length === 0 || activeScopedAccounts.some((account) =>
      (skill.platforms.length === 0 || skill.platforms.includes(account.platform)) &&
      (skill.stages.length === 0 || skill.stages.includes(account.stage))))
  )
  const availableSkillIds = new Set(scopedSkills.map((skill) => skill.id))
  const knowledgeIndex = catalog.entries.map(({ id, title, version, source }) => ({ id, title, version, source }))
  const skillIndex = scopedSkills.map(({ id, description, version, platforms, stages }) => ({
    id, description, version, platforms, stages
  }))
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
    }))
  ]
  const plannerPrompt = [
    ecommerceProject
      ? '你是经营项目的 Coordinator Agent。这个项目沿用电商短视频经营。请根据经营配置、真实数据与用户需求，输出结构化的任务计划预览 JSON（仅预览，绝不执行，不代发，不投流）。'
      : '你是经营项目的 Coordinator Agent。请根据经营配置、平台能力、真实数据和用户目标，输出结构化的任务计划预览 JSON（仅预览，绝不执行）。不要套用电商带货、挂车或视频复刻模板。广告花费保持关闭。X 的人工发布应直接依赖同账号的内容起草任务。如果无法给出合法计划，直接说明，不要改用带货模板。',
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
    '4. 任务间依赖用 dependsOnKey 引用前序任务的 key（如 compliance 依赖 creative，publish 依赖 compliance）。',
    ...(ecommerceProject
      ? []
      : [
          '5. 不要安排带货、挂车、商品链接、购物车、视频复刻、剪映或广告花费。换一种说法也不行。',
          '6. 内容起草由宿主指定执行方式 agent、执行器 generic_agent，只交付文本或文档。可以保留 research、creative、compliance 作为责任角色，但不要安排视频复刻、视频拆解或带货。发布保持人工。'
        ]),
    // 项目 Bot 的工作方式说明：排在硬约束之后，与硬约束冲突时以硬约束为准（spec §4.5）
    ...buildPlannerWorkingStyleSection(store, projectId),
    // 项目记忆显式进计划提示词（2026-12-14 审查 P1）：与对话提示词同一段渲染。
    // 计划是另一次模型调用，常驻会话的上下文在换会话、切 Agent、一次性 CLI 之后都保证不了，
    // CEO 交代的事必须每次明确带上。
    renderMemoryPromptSection(planMemories),
    useLearning
      ? `下一轮假设须以已确认经验为依据。summary 单独列三行，格式为「经验引用：mem_...」「待验证假设：具体假设」「验证方式：指标、比较条件和观察窗口」。只能引用这些已确认条目：${JSON.stringify(
          lessons.map(({ memory, retrospectiveId }) => ({ id: memory.id, retrospectiveId, content: memory.content }))
        )}`
      : '',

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
    `执行能力：${JSON.stringify(
      getExecutorCapabilities().map((cap) => ({
        role: cap.agentRole,
        supported: cap.supported,
        summary: cap.summary
      }))
    )}`,
    `本地规则参考基线（${ecommerceProject ? '电商短视频' : '推广文本与人工发布，不是带货模板'}）：${JSON.stringify(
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

  try {
    store.recordActivity({
      projectId,
      actor: 'coordinator',
      action: 'plan.prompt_references',
      eventType: 'plan_prompt_references',
      decision: 'allowed',
      reason: '向规划执行器提交知识与技能索引及选中的项目记忆',
      metadata: { previewToken: cliPreviewToken, runtimeId: binding.runtimeId, references: planReferences }
    })
    // 有常驻驱动 + 拿到了会话服务 + 没有注入一次性调用时，改走会话服务的一个回合（设计 §4.5）；
    // 超时沿用一次性调用的默认 180 秒，其余情况照旧 runStructuredCli
    const cliRes =
      sessions && !cliRunnerOverride && isSessionDriverRuntime(binding.runtimeId)
        ? await runBotTurn({
            store,
            sessions,
            projectId,
            binding,
            prompt: plannerPrompt,
            jsonSchema: COORDINATOR_PLAN_JSON_SCHEMA,
            zodSchema: CoordinatorPlanCliSchema,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            phase: 'plan'
          })
        : await cliRunner({
            runtimeId: binding.runtimeId,
            prompt: plannerPrompt,
            jsonSchema: COORDINATOR_PLAN_JSON_SCHEMA,
            zodSchema: CoordinatorPlanCliSchema,
            workDir: runWorkDir,
            modelOverride: binding.modelOverride,
            effort: binding.effort ?? null,
            logPath
          })

    const sanitizeWarnings: string[] = catalog.unavailable.map((id) =>
      `知识引用 ${id} 未在当前领域的内置目录中找到，本轮未加载。`
    )
    if (isNextRound && !useLearning) {
      sanitizeWarnings.push('本轮未加载可引用的已确认复盘经验，不能作为已验证经验驱动的第二轮计划。')
    }
    const usedKeys = new Set<string>()
    const sanitizedItems: PlanPreviewItem[] = []

    for (const rawItem of cliRes.data.items) {
      let account: AccountTrack | null = null
      if (rawItem.accountTrackId) {
        account = activeAccountMap.get(rawItem.accountTrackId) ?? null
        if (!account) {
          sanitizeWarnings.push(
            `已忽略超出所选范围或非活跃账号的任务「${rawItem.title}」（accountTrackId=${rawItem.accountTrackId}）。`
          )
          continue
        }
      }

      let sku: Sku | null = null
      if (rawItem.skuId) {
        sku = allowedSkuMap.get(rawItem.skuId) ?? null
        if (!sku) {
          sanitizeWarnings.push(
            `任务「${rawItem.title}」引用了范围外 SKU（${rawItem.skuId}），已自动清除 SKU 绑定。`
          )
        }
      }

      let resolvedSkills = [...new Set(rawItem.skills.filter((id) => availableSkillIds.has(id)))]
      for (const id of rawItem.skills.filter((id) => !availableSkillIds.has(id))) {
        sanitizeWarnings.push(`任务「${rawItem.title}」引用的技能 ${id} 未在可用范围内，未加载正文。`)
      }
      if (!ecommerceProject) {
        resolvedSkills = [...new Set([
          ...resolvedSkills,
          ...defaultDomainSkillIds(project, rawItem.agentRole).filter((id) => availableSkillIds.has(id))
        ])]
      }
      if (account?.stage === 'warmup' && sku) {
        sku = null
        resolvedSkills = Array.from(
          new Set(resolvedSkills.filter((s) => s !== 'stage-conversion').concat(['stage-warmup']))
        )
        sanitizeWarnings.push(
          `账号「${account.name}」处于 warmup 阶段，已自动剥离任务「${rawItem.title}」的挂车 SKU 绑定。`
        )
      }

      const key = rawItem.key.trim()
      if (!key || usedKeys.has(key)) {
        throw new Error(
          `任务「${rawItem.title}」的 key「${rawItem.key}」为空或重复，计划已拒绝，不会改写成另一个任务`
        )
      }
      usedKeys.add(key)

      let agentRole = rawItem.agentRole
      if (account && CHANNEL_ROLES.has(agentRole)) {
        const expectedRole = channelRoleFor(account.platform)
        if (agentRole !== expectedRole) {
          sanitizeWarnings.push(
            `任务「${rawItem.title}」的渠道角色已改为 ${expectedRole}，与账号平台一致。`
          )
          agentRole = expectedRole
        }
      }

      const isPublishTask = rawItem.taskType === 'publish'
      const requiresHumanConfirm = isPublishTask ? true : rawItem.requiresHumanConfirm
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
        requiresHumanConfirm,
        humanConfirmNote,
        dependsOnKey: rawItem.dependsOnKey?.trim() || null,
        executorSupported: isExecutorSupported(agentRole)
      })
    }

    const plannedItems = stampPreviewItems(
      ecommerceProject ? sanitizedItems : adjustPromotionModelItems(sanitizedItems, sanitizeWarnings, activeAccountMap),
      ecommerceProject
    )

    if (plannedItems.length === 0) {
      throw new Error(
        ecommerceProject
          ? 'CLI 返回的任务列表在范围与阶段护栏校验后为空'
          : 'Agent 没有给出可用的推广计划。制定失败，不会改用电商带货模板。'
      )
    }

    // 被范围过滤掉的上游会让下游依赖悬空：拒绝整份计划，而不是把依赖清成 null。
    validatePlanGraph(plannedItems)

    const totalEstimatedCostUsd =
      Math.round(plannedItems.reduce((sum, item) => sum + item.estimatedCostUsd, 0) * 100) / 100
    const engineLabel = `${binding.runtimeId}${cliRes.modelUsed ? ` / ${cliRes.modelUsed}` : ''}`
    const summary = [
      `【计划预览 · 尚未创建任务，未启动任何 Agent 执行】（智能规划引擎：${engineLabel}）`,
      cliRes.data.summary.trim()
    ].join('\n')

    const claimsLearning = /(?:经验引用|待验证假设|验证方式)\s*[：:]/.test(cliRes.data.summary)
    const learning = useLearning || (claimsLearning && lessons.length > 0)
      ? parsePlanLearning(cliRes.data.summary, lessons)
      : undefined
    const cliPreview: PlanPreview = {
      previewToken: cliPreviewToken,
      projectId,
      prompt,
      scope: baseline.scope,
      summary,
      items: plannedItems,
      totalEstimatedCostUsd,
      accountStageSnapshot: baseline.accountStageSnapshot,
      warnings: [...baseline.warnings, ...sanitizeWarnings],
      learning,
      // 计划器不懂 OKR：草案由 Bot 层在发计划消息时按项目当前状态附加
      okrDraft: null,
      createdAt: new Date().toISOString()
    }

    cachePreview(cliPreview)
    return cliPreview
  } catch (err) {
    // 制定失败不降级成模板计划：模板不是对目标的理解，原样抛给调用方如实告诉 CEO。
    // zod 的报错是一大段 JSON，换成人话
    if (err instanceof z.ZodError) {
      throw new Error('Agent 返回的计划格式不合法')
    }
    throw err
  }
}

function toWarmupTitle(title: string): string {
  return title
    .replace(/不挂车/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/(?:挂车|带货)+/g, '养号不挂车')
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

  if (!ecommerceProject) {
    const commerceItems = candidateItems.filter((item) => looksLikeCommerceTemplate(item))
    if (commerceItems.length > 0 && commerceItems.length === candidateItems.length) {
      throw new Error(
        '推广计划里全是带货、商品链接、购物车或复刻商品任务。不会创建这些任务，也不会改用电商带货模板。'
      )
    }
  }

  const targetSprintId =
    input.sprintId !== undefined ? input.sprintId : (preview.scope.sprintId ?? null)
  const createOrder = validatePlanGraph(candidateItems)
  const itemByKey = new Map(candidateItems.map((item) => [item.key, item]))

  interface PreparedTask {
    item: PlanPreviewItem
    skipReason: string | null
    resolvedSkuId: string | null
    resolvedSkills: string[]
    resolvedDescription: string
    resolvedTitle: string
    isWarmupMode: boolean
  }

  const prepared = new Map<string, PreparedTask>()
  for (const item of candidateItems) {
    let resolvedSkuId = item.skuId
    let resolvedSkills = [...item.skills]
    let resolvedDescription = item.description
    let resolvedTitle = item.title
    let isWarmupMode = item.accountStage === 'warmup'
    let skipReason: string | null = null

    if (!ecommerceProject && looksLikeCommerceTemplate(item)) {
      skipReason = `已拒绝任务「${item.title}」：推广计划不接受带货、商品链接、购物车或复刻商品，不会创建该任务。`
    } else if (item.accountTrackId) {
      const current = currentAccounts.get(item.accountTrackId) ?? null
      if (!current) {
        skipReason = `已跳过任务「${item.title}」：目标账号已不存在。`
      } else if (current.stage === 'setup' || current.stage === 'paused') {
        skipReason = `账号「${current.name}」当前处于 ${current.stage} 阶段，已拦截任务「${item.title}」。`
      } else if (current.stage === 'warmup') {
        isWarmupMode = true
        const isProductAttachTask = isProductAttachItem(item)
        if (item.taskType === 'publish' && isProductAttachTask) {
          skipReason = `账号「${current.name}」已变更为 warmup 阶段（禁止挂车），已拦截挂车发布任务「${item.title}」。`
        } else if (isProductAttachTask) {
          resolvedSkuId = null
          resolvedSkills = Array.from(
            new Set(resolvedSkills.filter((s) => s !== 'stage-conversion').concat(['stage-warmup']))
          )
          resolvedTitle = toWarmupTitle(item.title)
          resolvedDescription = `${item.description}\n（确认时账号已转为 warmup 阶段，已自动切换为不挂车模式）`
          warnings.push(
            `账号「${current.name}」已变更为 warmup 阶段，任务「${item.title}」已自动剥离挂车 SKU 并降级为养号模式。`
          )
        }
      }
    }

    prepared.set(item.key, {
      item,
      skipReason,
      resolvedSkuId,
      resolvedSkills,
      resolvedDescription,
      resolvedTitle,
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

    for (const key of createOrder) {
      const row = prepared.get(key)
      if (!row || row.skipReason) continue
      const parentTaskId = row.item.dependsOnKey
        ? (createdByKey.get(row.item.dependsOnKey)?.id ?? null)
        : null
      if (row.item.dependsOnKey && !parentTaskId) {
        throw new Error(`任务「${row.item.title}」的上游未创建，已中止确认以避免孤儿任务`)
      }

      const created = store.createTask({
        projectId: input.projectId,
        accountTrackId: row.item.accountTrackId,
        skuId: row.resolvedSkuId,
        parentTaskId,
        sprintId: targetSprintId,
        taskType: row.item.taskType,
        title: row.resolvedTitle,
        deliverable: row.item.deliverable,
        description: row.resolvedDescription,
        assignee: row.item.agentRole,
        acceptanceCriteria: ecommerceProject
          ? defaultAcceptanceCriteriaFor(row.item.taskType, row.isWarmupMode)
          : promotionAcceptanceCriteria(row.item.taskType),
        agentRole: row.item.agentRole,
        skills: row.resolvedSkills,
        execution:
          row.item.execution ?? executionForPlanItem(row.item, ecommerceProject),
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
        sprintId: targetSprintId
      },
      metadata: {
        previewToken: input.previewToken,
        prompt: preview.prompt,
        scope: preview.scope,
        learning: preview.learning,
        sprintId: targetSprintId,
        taskIds: createdTasks.map((t) => t.id),
        warnings,
        estimatedCostUsd: totalEstCost
      }
    })

    return {
      createdTasks,
      deduplicated: false,
      warnings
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
