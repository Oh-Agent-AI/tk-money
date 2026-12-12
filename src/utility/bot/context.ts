import type {
  AccountTrack,
  Approval,
  BotMessage,
  BotProfile,
  KeyResult,
  KrEvaluation,
  Objective,
  ObjectiveScore,
  Project,
  Sku,
  Task
} from '../../shared/contracts'
import { BOT_FALLBACK_NOTICE_PREFIX } from '../../shared/bot-profile'
import type { AdeStore } from '../db/store'
import { scoreKeyResults } from '../okr/scoring'

// ==================== 对话上下文装配（spec §6.4） ====================
//
// 每回合一次性、只读地装配结构化上下文，交给模型。
// 没有差量机制：每次都是一次独立调用。第 1 波不含项目记忆。

/** 单条对话文本进入上下文前的截断长度 */
const RECENT_MESSAGE_TEXT_LIMIT = 300
const RECENT_MESSAGE_COUNT = 20

export interface ConversationContext {
  project: Pick<Project, 'name' | 'market' | 'category' | 'budgetDailyUsd' | 'budgetMonthlyUsd'>
  profile: Pick<BotProfile, 'name' | 'tagline' | 'instructions'>
  accounts: Array<
    Pick<
      AccountTrack,
      'name' | 'platform' | 'stage' | 'objectiveTitle' | 'objectiveTarget' | 'objectiveCurrent' | 'objectiveUnit'
    >
  >
  skus: Array<Pick<Sku, 'code' | 'name' | 'tier' | 'budgetDailyUsd'>>
  objective: Objective | null
  keyResults: KeyResult[]
  latestEvaluations: KrEvaluation[]
  score: ObjectiveScore | null
  needsYouTasks: Task[]
  runningTasks: Task[]
  pendingApprovals: Approval[]
  recentMessages: Array<{ role: BotMessage['role']; text: string }>
}

function truncateText(text: string, limit: number): string {
  const normalized = text.trim()
  if (normalized.length <= limit) {
    return normalized
  }
  return `${normalized.slice(0, limit)}…`
}

export function buildConversationContext(store: AdeStore, projectId: string): ConversationContext {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`Project not found: ${projectId}`)
  }

  const profile = store.getBotProfile(projectId)
  const objective = store.getActiveObjective(projectId)
  const keyResults = objective ? store.listKeyResults(objective.id) : []
  const latestEvaluations = objective ? store.getLatestKrEvaluations(objective.id) : []
  const score =
    latestEvaluations.length > 0
      ? scoreKeyResults(
          keyResults,
          new Map(latestEvaluations.map((evaluation) => [evaluation.keyResultId, evaluation.score]))
        )
      : null

  const tasks = store.listTasks(projectId)
  const needsYouTasks = tasks.filter(
    (t) => t.status === 'needs_you' || t.status === 'failed' || t.status === 'review'
  )
  const runningTasks = tasks.filter((t) => t.status === 'running')

  // 回退说明（「外部 Agent 未响应…」）是系统提示，不是对话内容：不带给模型，免得它照着学舌
  const recentMessages = store
    .listBotMessages(projectId, RECENT_MESSAGE_COUNT)
    .filter((message) => !message.text.startsWith(BOT_FALLBACK_NOTICE_PREFIX))
    .map((message) => ({
      role: message.role,
      text: truncateText(message.text, RECENT_MESSAGE_TEXT_LIMIT)
    }))

  return {
    project: {
      name: project.name,
      market: project.market,
      category: project.category,
      budgetDailyUsd: project.budgetDailyUsd,
      budgetMonthlyUsd: project.budgetMonthlyUsd
    },
    profile: {
      name: profile.name,
      tagline: profile.tagline,
      instructions: profile.instructions
    },
    accounts: store.listAccountTracks(projectId).map((account) => ({
      name: account.name,
      platform: account.platform,
      stage: account.stage,
      objectiveTitle: account.objectiveTitle,
      objectiveTarget: account.objectiveTarget,
      objectiveCurrent: account.objectiveCurrent,
      objectiveUnit: account.objectiveUnit
    })),
    skus: store.listSkus(projectId).map((sku) => ({
      code: sku.code,
      name: sku.name,
      tier: sku.tier,
      budgetDailyUsd: sku.budgetDailyUsd
    })),
    objective,
    keyResults,
    latestEvaluations,
    score,
    needsYouTasks,
    runningTasks,
    pendingApprovals: store.listApprovals(projectId).filter((a) => a.status === 'pending'),
    recentMessages
  }
}

function describeKr(kr: KeyResult, evaluation: KrEvaluation | undefined): string {
  const actual =
    evaluation?.actual != null ? `${evaluation.actual}${kr.unit ? ` ${kr.unit}` : ''}` : '暂无数据'
  const scoreText = evaluation?.score != null ? `评分 ${evaluation.score.toFixed(2)}` : '未评分'
  return `- ${kr.title}：目标 ${kr.target}${kr.unit ? ` ${kr.unit}` : ''}，当前 ${actual}，${scoreText}`
}

/** 把上下文渲染成放进提示词的中文文本 */
export function renderContextAsText(ctx: ConversationContext): string {
  const lines: string[] = []

  lines.push(
    `【项目】${ctx.project.name}（市场：${ctx.project.market}，品类：${ctx.project.category}，日预算 $${ctx.project.budgetDailyUsd}，月预算 $${ctx.project.budgetMonthlyUsd}）`
  )

  lines.push(
    `【账号与阶段目标】${
      ctx.accounts.length > 0
        ? ctx.accounts
            .map(
              (a) =>
                `${a.name}（${a.platform}，阶段 ${a.stage}，阶段目标：${a.objectiveTitle} ${a.objectiveCurrent}/${a.objectiveTarget}${a.objectiveUnit ? ` ${a.objectiveUnit}` : ''}）`
            )
            .join('；')
        : '暂无账号'
    }`
  )

  lines.push(
    `【SKU】${
      ctx.skus.length > 0
        ? ctx.skus
            .map((s) => `${s.code} ${s.name}（${s.tier} 级，日预算 $${s.budgetDailyUsd}）`)
            .join('；')
        : '暂无 SKU'
    }`
  )

  if (ctx.objective) {
    lines.push(`【当前周期】${ctx.objective.cycleStart} 至 ${ctx.objective.cycleEnd}：${ctx.objective.title}`)
    if (ctx.keyResults.length > 0) {
      lines.push('【关键结果】')
      const evaluationByKr = new Map(ctx.latestEvaluations.map((e) => [e.keyResultId, e]))
      for (const kr of ctx.keyResults) {
        lines.push(describeKr(kr, evaluationByKr.get(kr.id)))
      }
      if (ctx.score) {
        lines.push(
          `【目标当前得分】${
            ctx.score.score != null ? ctx.score.score.toFixed(2) : '无数据'
          }（${ctx.score.verdict}）`
        )
      }
    }
  } else {
    lines.push('【当前周期】还没有进行中的周期目标。')
  }

  const needsYou = ctx.needsYouTasks
  if (needsYou.length > 0) {
    lines.push('【等着 CEO 处理的任务】')
    for (const task of needsYou) {
      const reason = task.blockedReason ?? task.errorMessage ?? ''
      lines.push(`- [${task.status}] ${task.title}${reason ? `：${reason}` : ''}`)
    }
  } else {
    lines.push('【等着 CEO 处理的任务】无')
  }

  if (ctx.pendingApprovals.length > 0) {
    lines.push(
      `【待审批】${ctx.pendingApprovals.map((a) => `${a.title}（${a.kind}）`).join('；')}`
    )
  } else {
    lines.push('【待审批】无')
  }

  lines.push(
    `【正在执行的任务】${
      ctx.runningTasks.length > 0
        ? ctx.runningTasks.map((t) => t.title).join('；')
        : '当前没有正在执行的任务'
    }`
  )

  lines.push('【最近对话】')
  if (ctx.recentMessages.length > 0) {
    for (const message of ctx.recentMessages) {
      lines.push(`- ${message.role === 'user' ? 'CEO' : 'Bot'}：${message.text}`)
    }
  } else {
    lines.push('- （还没有对话）')
  }

  return lines.join('\n')
}
