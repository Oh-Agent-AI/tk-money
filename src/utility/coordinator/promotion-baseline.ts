import type {
  AccountTrack,
  BusinessProfile,
  PlanPreviewItem,
  PlatformProfile,
  Task,
  TaskType
} from '../../shared/contracts'
import { genericDocumentExecution, genericTextPackageExecution, humanExecution } from '../../shared/execution'
import type { AdeStore } from '../db/store'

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
      execution: platform.contentTypes.includes('text')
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
