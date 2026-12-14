import type {
  AccountTrack,
  AgentRole,
  BusinessProfile,
  PlanPreviewItem,
  PlatformProfile,
  Task,
  TaskType
} from '../../shared/contracts'
import { executionForPlanItem, genericDocumentExecution, genericTextPackageExecution, humanExecution } from '../../shared/execution'
import type { AdeStore } from '../db/store'

const COMMERCE_SKILLS = new Set([
  'replication-fast-clone',
  'export-jianying-draft',
  'stage-conversion'
])

const VIDEO_EXECUTOR_ROLES = new Set<AgentRole>(['research', 'creative', 'compliance'])

const GOAL_LABEL: Record<NonNullable<BusinessProfile['goal']>, string> = {
  awareness: '认知',
  traffic: '流量',
  conversion: '转化',
  revenue: '收入'
}

export function promotionAcceptanceCriteria(taskType: TaskType): string[] {
  if (taskType === 'publish') {
    return [
      '已完成人工发布审批',
      '已由人在平台完成发布并登记平台内容 ID。系统不代发，也不花费广告预算。'
    ]
  }
  return ['交付物已人工核验，并与经营目标一致', '未要求视频复刻、商品挂车或广告花费']
}

const COMMERCE_CN = [
  '带货',
  '挂车',
  '剪映',
  '投流',
  '广告花费',
  '商品链接',
  '购买链接',
  '下单链接',
  '购物车',
  '小黄车',
  '商品卡',
  '橱窗',
  '下单',
  '购买',
  '为商品',
  '添加商品',
  '挂商品',
  '带商品',
  'TikTok Shop'
]

const COMMERCE_EN_SOURCE =
  'tiktok\\s*shop|shopping[\\s-]*carts?|\\bcarts?\\b|product[\\s-]*links?|shoppable|product\\s+attachment'

/** "复刻" is only commerce when it clones a video or a product, not a caption style. */
const CN_CLONE_KEYWORD = '复刻'
const CN_CLONE_CONTEXT = /视频|成片|短片|剪映|分镜|镜头|带货|挂车|橱窗|商品链接|购物车|小黄车/

const EN_CLONE_SIGNAL_SOURCE =
  '\\b(?:clone[sd]?|cloning|duplicate[sd]?|duplicating|replicate[sd]?|replicating|recreate[sd]?|recreating|remake[sd]?|remaking|mimic(?:s|ked|king)?|reproduce[sd]?|reproducing)\\b'
const EN_PRODUCT_SIGNAL_SOURCE = '\\bproducts?\\b'
const EN_VIDEO_SIGNAL_SOURCE = '\\b(?:videos?|clips?|reels?)\\b'

function commerceWording(item: {
  title?: string | null
  description?: string | null
  deliverable?: string | null
}): string {
  return [item.title, item.description, item.deliverable]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join('\n')
}

function sentencesOf(text: string): string[] {
  const parts = text
    .split(/[\n\r。！？!?；;.]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length > 0 ? parts : [text]
}

const CN_NEGATION_TOKENS = ['不', '无', '没', '未', '别', '勿', '禁', '避', '拒', '忌']

/**
 * Negations that do not refuse the request itself: "不用担心，加购物车" asks for
 * the cart, only "没关系" holds a negation token in a softener. "不用带货" stays a
 * real refusal because the commerce wording follows it directly.
 */
const CN_NEGATION_SOFTENER =
  /^(?:用|必|要)?(?:担心|在意|犹豫|着急|怕|客气|关系|问题|要紧|错|过|妨|忘|所谓|然)/

function cnNegationNegates(sentence: string, at: number): boolean {
  const token = sentence[at]
  // 特别 / 区别 / 告别 / 分类 … are not negations.
  if (token === '别' && /[特区告分性级类个识]/.test(sentence[at - 1] ?? '')) return false
  return !CN_NEGATION_SOFTENER.test(sentence.slice(at + 1))
}

/** 不能不 / 不得不 / 不会不 … mean "must", so neutralize them before looking for refusals. */
function normalizeCnDoubleNegation(sentence: string): string {
  return sentence
    .replace(/不能没有/g, '要有')
    .replace(/不能不/g, '要')
    .replace(/不能没/g, '要有')
    .replace(/不得不/g, '要')
    .replace(/不会不/g, '会')
    .replace(/不敢不/g, '敢')
    .replace(/不可不/g, '要')
    .replace(/不该不/g, '该')
    .replace(/不许不/g, '要')
}

const CN_CLAUSE_RESET_SOURCE =
  '[，,]\\s*(?:直接|立刻|马上|然后|再|顺手|顺便)?\\s*(?:加|添加|加上|挂|挂上|带|带上|放|放进|放上|写|发布|发|拍|做|剪|复刻|买|购买|下单|引导|展示|贴|附上|附带)'

function chineseNegationPrefix(sentence: string, at: number): string {
  const prefix = sentence.slice(0, at)
  const matches = [...prefix.matchAll(new RegExp(CN_CLAUSE_RESET_SOURCE, 'g'))]
  if (matches.length === 0) return prefix
  const last = matches[matches.length - 1]
  return prefix.slice((last.index ?? 0) + last[0].length)
}

/** A refusal earlier in the same sentence. 而是/但是 turns the rest back into a request. */
function chineseHitIsNegated(sentence: string, at: number): boolean {
  const prefix = chineseNegationPrefix(sentence, at)
  let negAt = -1
  for (let i = prefix.length - 1; i >= 0; i--) {
    if (!CN_NEGATION_TOKENS.includes(prefix[i])) continue
    if (!cnNegationNegates(prefix, i)) continue
    negAt = i
    break
  }
  if (negAt < 0) return false
  return !/而是|但是|但要|却要/.test(prefix.slice(negAt))
}

function hasUnnegatedKeyword(text: string, keyword: string): boolean {
  for (const raw of sentencesOf(text)) {
    const sentence = normalizeCnDoubleNegation(raw)
    let from = 0
    while (from < sentence.length) {
      const at = sentence.indexOf(keyword, from)
      if (at < 0) break
      if (!chineseHitIsNegated(sentence, at)) return true
      from = at + keyword.length
    }
  }
  return false
}

function hasUnnegatedChineseClone(text: string): boolean {
  for (const raw of sentencesOf(text)) {
    if (!CN_CLONE_CONTEXT.test(raw)) continue
    const sentence = normalizeCnDoubleNegation(raw)
    let from = 0
    while (from < sentence.length) {
      const at = sentence.indexOf(CN_CLONE_KEYWORD, from)
      if (at < 0) break
      if (!chineseHitIsNegated(sentence, at)) return true
      from = at + CN_CLONE_KEYWORD.length
    }
  }
  return false
}

const EN_NEGATION = /\b(?:do\s+not|don't|dont|never|without|no|not)\b/gi

/** "don't forget to add product links" / "no worries, add the cart" ask for it. */
const EN_NEGATION_SOFTENER =
  /^\s*(?:to\s+)?(?:forget|worry|worries|worried|mind|fret|hesitate|wait|only|problem|skip|omit|miss)\b/i

const EN_CLAUSE_RESET_SOURCE =
  '[,，]\\s*(?:then\\s+)?(?:add|put|show|write|use|include|create|make|post|publish|clone|duplicate|replicate|attach|drive|get|insert|share|mention|feature|promote|display|bring|set|remove|skip|avoid)\\b'

function englishNegationPrefix(sentence: string, at: number): string {
  const prefix = sentence.slice(0, at)
  const matches = [...prefix.matchAll(new RegExp(EN_CLAUSE_RESET_SOURCE, 'gi'))]
  if (matches.length === 0) return prefix
  const last = matches[matches.length - 1]
  return prefix.slice((last.index ?? 0) + last[0].length)
}

function englishHitIsNegated(sentence: string, at: number): boolean {
  const prefix = englishNegationPrefix(sentence, at)
  const matches = [...prefix.matchAll(EN_NEGATION)]
  let neg: RegExpExecArray | null = null
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i]
    if (EN_NEGATION_SOFTENER.test(prefix.slice((candidate.index ?? 0) + candidate[0].length))) {
      continue
    }
    neg = candidate
    break
  }
  if (!neg || neg.index == null) return false
  return !/\b(?:but|instead|however)\b/i.test(prefix.slice(neg.index))
}

function hasUnnegatedEnglishMatch(sentence: string, source: string): boolean {
  for (const match of sentence.matchAll(new RegExp(source, 'gi'))) {
    if (!englishHitIsNegated(sentence, match.index ?? 0)) return true
  }
  return false
}

const EN_CHECKOUT_SIGNAL_SOURCE = '\\bcheckout\\b'
const EN_CLONE_AT_END_SOURCE = EN_CLONE_SIGNAL_SOURCE + '\\s*:?$'
const EN_CLONE_OBJECT_AT_START = /^(?:(?:a|an|the|viral|original|reference|competitor)\s+)*(?:products?|videos?|clips?|reels?)\b/i

function hasUnnegatedEnglishCommerce(text: string): boolean {
  let awaitingCloneObject = false
  for (const sentence of sentencesOf(text)) {
    if (hasUnnegatedEnglishMatch(sentence, COMMERCE_EN_SOURCE)) return true

    const product = hasUnnegatedEnglishMatch(sentence, EN_PRODUCT_SIGNAL_SOURCE)
    const video = hasUnnegatedEnglishMatch(sentence, EN_VIDEO_SIGNAL_SOURCE)
    if (product && hasUnnegatedEnglishMatch(sentence, EN_CHECKOUT_SIGNAL_SOURCE)) return true

    if (product || video) {
      if (hasUnnegatedEnglishMatch(sentence, EN_CLONE_SIGNAL_SOURCE)) return true
      // A title like "Clone" may leave its object in the next field.
      if (awaitingCloneObject && EN_CLONE_OBJECT_AT_START.test(sentence)) return true
    }
    awaitingCloneObject = hasUnnegatedEnglishMatch(sentence, EN_CLONE_AT_END_SOURCE)
  }
  return false
}

/**
 * Promotion plans must not accept a commerce, product-link, shopping-cart, or
 * clone-product task. The wording can be paraphrased and can sit only in the
 * description. Ordinary promotion copy (views, engagement, follows, clicks,
 * content posts) does not match.
 */
export function looksLikeCommerceTemplate(item: {
  title: string
  description?: string | null
  deliverable?: string | null
  skills?: string[] | null
}): boolean {
  const text = commerceWording(item)
  if (COMMERCE_CN.some((keyword) => hasUnnegatedKeyword(text, keyword))) return true
  if (hasUnnegatedChineseClone(text)) return true
  if (hasUnnegatedEnglishCommerce(text)) return true
  return (item.skills ?? []).some((skill) => COMMERCE_SKILLS.has(skill))
}

/**
 * One entry for "this task attaches a product or runs a commerce template".
 * Warm-up downgrades and promotion-plan gating must use the same judgement.
 */
export function isProductAttachItem(item: {
  title: string
  description?: string | null
  deliverable?: string | null
  skills?: string[] | null
  skuId?: string | null
}): boolean {
  if (item.skuId !== null && item.skuId !== undefined) return true
  return looksLikeCommerceTemplate(item)
}

function goalPhrase(profile: BusinessProfile): string {
  return profile.goal ? GOAL_LABEL[profile.goal] : '待确认'
}

function deliverableFor(platform: PlatformProfile): string {
  if (platform.contentTypes.includes('short_video') && platform.contentTypes.length === 1) {
    return '内容草稿（不强制视频复刻，不挂商品）'
  }
  if (platform.contentTypes.includes('image_post')) {
    return '文本或图文草稿（不挂商品）'
  }
  return '内容草稿（不挂商品）'
}

export function promotionAccountItems(input: {
  account: AccountTrack
  prompt: string
  profile: BusinessProfile
  platform: PlatformProfile
  skills: string[]
}): PlanPreviewItem[] {
  const { account, prompt, profile, platform, skills } = input
  if (!platform.publishRole) return []
  const draftKey = `draft_${account.id}`
  const publishKey = `publish_${account.id}`
  const goal = goalPhrase(profile)
  return [
    {
      key: draftKey,
      title: `[${account.name}] 按经营目标起草内容`,
      deliverable: deliverableFor(platform),
      description: `领域「${profile.domain}」，目标「${goal}」，平台「${platform.label}」。围绕「${prompt}」起草内容。系统不代发、不投流，也不启动带货或视频复刻。`,
      taskType: 'general',
      agentRole: 'coordinator',
      accountTrackId: account.id,
      accountName: account.name,
      accountStage: account.stage,
      skuId: null,
      skuCode: null,
      skills,
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      executorSupported: true,
      execution: account.platform === 'x'
        ? genericTextPackageExecution(skills, promotionAcceptanceCriteria('general'))
        : genericDocumentExecution(skills, promotionAcceptanceCriteria('general'))
    },
    {
      key: publishKey,
      title: `[${account.name}] 人工发布审批与登记`,
      deliverable: '发布审批记录与人工发布登记',
      description: `系统不操作「${platform.label}」，也不花费广告预算。内容确认后由人发布，再登记平台内容 ID。`,
      taskType: 'publish',
      agentRole: platform.publishRole,
      accountTrackId: account.id,
      accountName: account.name,
      accountStage: account.stage,
      skuId: null,
      skuCode: null,
      skills,
      estimatedCostUsd: 0,
      requiresHumanConfirm: true,
      humanConfirmNote: '系统不代发，也不投流。批准后由人在平台发布并登记内容 ID。',
      dependsOnKey: draftKey,
      executorSupported: false,
      execution: humanExecution(skills)
    }
  ]
}

export function promotionColdStartItem(prompt: string, account: AccountTrack | null): PlanPreviewItem {
  return {
    key: 'goal_confirm',
    title: '确认经营目标与账号就绪',
    deliverable: '已确认的目标、平台，以及这轮不做什么',
    description: `当前没有可安排内容的活跃账号。响应「${prompt}」。请确认经营目标。这里不会生成带货或视频复刻任务。`,
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: account?.id ?? null,
    accountName: account?.name ?? null,
    accountStage: account?.stage ?? null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: false,
    execution: humanExecution([])
  }
}

export function adjustPromotionModelItems(
  items: PlanPreviewItem[],
  warnings: string[],
  accounts: ReadonlyMap<string, AccountTrack>
): PlanPreviewItem[] {
  const xDrafts = new Set(items.filter((item) => item.taskType === 'publish' && item.accountTrackId &&
    accounts.get(item.accountTrackId)?.platform === 'x' && item.dependsOnKey)
    .map((item) => JSON.stringify([item.dependsOnKey, item.accountTrackId])))
  const kept: PlanPreviewItem[] = []
  for (const item of items) {
    if (looksLikeCommerceTemplate(item)) {
      warnings.push(
        `已去掉任务「${item.title}」：推广计划不接受带货、商品链接、购物车、视频复刻或广告花费，也不会改用电商模板。`
      )
      continue
    }
    let next = item
    if (item.skuId) {
      warnings.push(`任务「${item.title}」去掉了 SKU。推广计划不默认挂商品。`)
      next = { ...next, skuId: null, skuCode: null }
    }
    const defaultExecution = executionForPlanItem(next, false)
    const execution = defaultExecution.executorId === 'generic_agent' && xDrafts.has(JSON.stringify([next.key, next.accountTrackId]))
      ? genericTextPackageExecution(next.skills, promotionAcceptanceCriteria(next.taskType))
      : defaultExecution
    if (VIDEO_EXECUTOR_ROLES.has(next.agentRole) && execution.executorId === 'generic_agent') {
      warnings.push(
        `任务「${item.title}」保留角色 ${next.agentRole}，执行方式改为通用文本。不会启动视频复刻或带货。`
      )
    }
    next = { ...next, execution, executorSupported: execution.mode === 'agent' }
    kept.push(next)
  }
  if (kept.length === 0) {
    throw new Error('Agent 没有给出可用的推广计划。制定失败，不会改用电商带货模板。')
  }
  return kept
}

export function createPromotionTasks(input: {
  store: AdeStore
  projectId: string
  projectName: string
  prompt: string
  profile: BusinessProfile
  accounts: AccountTrack[]
  resolveSkills: (candidates: Array<string | null>) => string[]
  platformOf: (platform: string) => PlatformProfile
}): { reply: string; createdTasks: Task[] } {
  const { store, projectId, projectName, prompt, profile, accounts, resolveSkills, platformOf } = input
  const createdTasks: Task[] = []
  const summaryLines: string[] = []
  const skippedNotes: string[] = []

  for (const account of accounts) {
    if (account.stage === 'setup' || account.stage === 'paused') {
      skippedNotes.push(
        `- **${account.name}**（${account.stage}）：已跳过。不会改成带货任务。`
      )
      continue
    }
    const platform = platformOf(account.platform)
    if (!platform.opened || !platform.publishRole) {
      skippedNotes.push(
        `- **${account.name}**：平台「${platform.label}」本轮未开放，已跳过。`
      )
      continue
    }
    const skills = resolveSkills([...platform.skillIds, ...profile.skillIds])
    const [draft, publish] = promotionAccountItems({
      account,
      prompt,
      profile,
      platform,
      skills
    })
    const draftTask = store.createTask({
      projectId,
      accountTrackId: account.id,
      skuId: null,
      taskType: draft.taskType,
      title: draft.title,
      deliverable: draft.deliverable,
      description: draft.description,
      agentRole: draft.agentRole,
      skills: draft.skills,
      execution: draft.execution ?? genericDocumentExecution(draft.skills),
      acceptanceCriteria: promotionAcceptanceCriteria(draft.taskType),
      estimatedCostUsd: 0
    })
    const publishTask = store.createTask({
      projectId,
      accountTrackId: account.id,
      skuId: null,
      parentTaskId: draftTask.id,
      taskType: publish.taskType,
      title: publish.title,
      deliverable: publish.deliverable,
      description: publish.description,
      agentRole: publish.agentRole,
      skills: publish.skills,
      execution: publish.execution ?? humanExecution(publish.skills),
      acceptanceCriteria: promotionAcceptanceCriteria(publish.taskType),
      estimatedCostUsd: 0
    })
    createdTasks.push(draftTask, publishTask)
    summaryLines.push(
      `- **${account.name}（${platform.label}）**：通用执行器起草文本 → 人工发布登记。不挂车，不复刻，不投流。`
    )
  }

  if (createdTasks.length === 0) {
    const cold = promotionColdStartItem(prompt, null)
    const task = store.createTask({
      projectId,
      taskType: cold.taskType,
      title: cold.title,
      deliverable: cold.deliverable,
      description: cold.description,
      agentRole: cold.agentRole,
      execution: cold.execution ?? humanExecution([]),
      acceptanceCriteria: promotionAcceptanceCriteria(cold.taskType),
      estimatedCostUsd: 0
    })
    createdTasks.push(task)
    summaryLines.push(`- **人工步骤**：${task.title}。没有生成带货任务。`)
  }

  const replyParts = [
    `已为项目「${projectName}」按经营目标创建 **${createdTasks.length}** 个任务（文本由通用执行器起草，发布仍人工；不代发、不投流、不启动视频复刻）：`,
    ...summaryLines
  ]
  if (skippedNotes.length > 0) {
    replyParts.push('', '未安排的账号：', ...skippedNotes)
  }
  return { reply: replyParts.join('\n'), createdTasks }
}
