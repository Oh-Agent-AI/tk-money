import type {
  AccountStage,
  AccountTrack,
  OkrDraft,
  OkrDraftKr,
  PlanPreview
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { hasAdSpendSnapshot, platformBaseline } from './baseline'
import { toDayStr } from './dates'
import { buildGoalOkrDraft } from './goal-draft'
import {
  completionRateKr,
  RATE_SCALE,
  followersKr,
  guardrailKr,
  organicGmvKr,
  publishCountKr,
  roasKr,
  taskCompletionRateKr,
  viewsKr
} from './kr-templates'

// ==================== OKR 草案（Bot 随计划提出） ====================
//
// 按计划涉及的账号阶段决定口径：
// - 养号（warmup）账号：粉丝、累计播放、完播率、任务完成率。
// - 可挂车（limited / selling / scaling）账号：自然流 GMV 日均、发布条数、护栏拦截，
//   付费 ROAS 只在已有广告花费快照时才提。
// - 混合阶段各取代表指标，KR 总数封顶 5 条；没有任何账号轨道时按养号口径兜底。
//
// 不再提出「单条成本」KR：系统不把计划估价记成花费，cost_entries 没有真实数据来源，
// 提出来必然无数据（既有周期里已存在的成本 KR 仍按原口径评估，模板见 kr-templates.ts）。
//
// 权重规则（相对权重，评分时会归一化，但各模式仍配成合计 1）：
// 把成本 KR 原有的 0.15 分还给同模式剩下的 KR，保持「主指标 > 执行计数 > 护栏」的次序：
// - warmup：粉丝 0.3、播放 0.25、完播率 0.25、任务完成率 0.2。
// - selling：有付费 ROAS 时 GMV 0.4 / 发布 0.25 / 护栏 0.15 / ROAS 0.2；
//   没有 ROAS 时 GMV 0.5 / 发布 0.3 / 护栏 0.2。
// - mixed：本来就没有成本 KR，权重不变。

export const CYCLE_DAYS_DEFAULT = 30
export const PUBLISH_COUNT_FALLBACK_TARGET = 12

const WARMUP_STAGES: AccountStage[] = ['warmup']
const SELLING_STAGES: AccountStage[] = ['limited', 'selling', 'scaling']

interface StageGroups {
  warmup: AccountTrack[]
  selling: AccountTrack[]
}

function groupByStage(accounts: AccountTrack[], snapshot?: Record<string, AccountStage>): StageGroups {
  const stageOf = (a: AccountTrack): AccountStage => snapshot?.[a.id] ?? a.stage
  const warmup = accounts.filter((a) => WARMUP_STAGES.includes(stageOf(a)))
  const selling = accounts.filter((a) => SELLING_STAGES.includes(stageOf(a)))
  return { warmup, selling }
}

function planItems(preview: PlanPreview | null | undefined): PlanPreview['items'] {
  return preview?.items ?? []
}

/** 发布条数目标 = 计划里的发布任务数；没有计划信息时用兜底值 */
function publishTarget(preview: PlanPreview | null | undefined): number {
  const count = planItems(preview).filter((item) => item.taskType === 'publish').length
  return count > 0 ? count : PUBLISH_COUNT_FALLBACK_TARGET
}

export function buildOkrDraft(
  store: AdeStore,
  projectId: string,
  prompt: string,
  preview?: PlanPreview | null,
  /** 基线计算的"今天"，可注入以便测试；缺省用真实时钟 */
  todayParam?: string
): OkrDraft {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`项目不存在：${projectId}`)
  }
  const todayForGoal = todayParam ?? toDayStr(new Date())
  // Historical rows keep the stage-based ecommerce draft. An explicit profile
  // follows the goal, and an unset goal asks for confirmation instead of inventing numbers.
  if (!project.businessProfileLegacy) {
    return buildGoalOkrDraft(store, project, prompt, preview, todayForGoal)
  }

  const allAccounts = store.listAccountTracks(projectId)
  const involved = preview?.accountStageSnapshot
  const accounts = involved
    ? allAccounts.filter((a) => involved[a.id] != null)
    : allAccounts
  const effectiveAccounts = accounts.length > 0 ? accounts : allAccounts

  // 没有任何账号轨道时按最保守的养号口径起草（早期项目的默认路径）
  const groups: StageGroups = groupByStage(effectiveAccounts, involved)
  const mode: 'mixed' | 'warmup' | 'selling' =
    groups.warmup.length > 0 && groups.selling.length > 0
      ? 'mixed'
      : groups.warmup.length > 0 || effectiveAccounts.length === 0
        ? 'warmup'
        : 'selling'

  const today = todayParam ?? toDayStr(new Date())
  const keyResults: OkrDraftKr[] = []

  if (mode === 'mixed') {
    // 混合阶段：养号与可挂车口径各取代表指标，总数封顶 5 条
    const followersBaseline = platformBaseline(store, projectId, groups.warmup, {
      field: 'followers',
      aggregate: 'latest',
      accountTrackId: groups.warmup.length === 1 ? groups.warmup[0].id : null
    }, today)
    const completionBaseline = platformBaseline(store, projectId, groups.warmup, {
      field: 'completion_rate',
      aggregate: 'avg',
      scale: RATE_SCALE
    }, today)
    const gmvBaseline = platformBaseline(store, projectId, groups.selling, {
      field: 'organic_gmv_usd',
      aggregate: 'daily_avg'
    }, today)
    keyResults.push(
      followersKr(groups.warmup, followersBaseline ?? 0, 0.2),
      completionRateKr(completionBaseline ?? 0, 0.15),
      organicGmvKr(groups.selling, gmvBaseline ?? 0, 0.3),
      publishCountKr(publishTarget(preview), 0.2),
      guardrailKr(0.15)
    )
  } else if (mode === 'warmup') {
    const followersBaseline = platformBaseline(store, projectId, groups.warmup, {
      field: 'followers',
      aggregate: 'latest',
      accountTrackId: groups.warmup.length === 1 ? groups.warmup[0].id : null
    }, today)
    const viewsBaseline = platformBaseline(store, projectId, groups.warmup, {
      field: 'views',
      aggregate: 'latest'
    }, today)
    const completionBaseline = platformBaseline(store, projectId, groups.warmup, {
      field: 'completion_rate',
      aggregate: 'avg',
      scale: RATE_SCALE
    }, today)
    keyResults.push(
      followersKr(groups.warmup, followersBaseline ?? 0),
      viewsKr(viewsBaseline ?? 0, 0.25),
      completionRateKr(completionBaseline ?? 0, 0.25),
      taskCompletionRateKr(0.2)
    )
  } else {
    const gmvBaseline = platformBaseline(store, projectId, groups.selling, {
      field: 'organic_gmv_usd',
      aggregate: 'daily_avg'
    }, today)
    // 付费 ROAS 只在已有广告花费快照时才提，避免提出一条必然无数据的 KR
    const hasAdSpend = hasAdSpendSnapshot(store, projectId, groups.selling, today)
    const roasBaseline = hasAdSpend
      ? platformBaseline(store, projectId, groups.selling, {
          field: 'paid_gmv_usd',
          aggregate: 'roas'
        }, today)
      : null
    // 有没有 ROAS，各条权重都配成合计 1（见文件头权重规则）
    keyResults.push(
      organicGmvKr(groups.selling, gmvBaseline ?? 0, hasAdSpend ? 0.4 : 0.5),
      publishCountKr(publishTarget(preview), hasAdSpend ? 0.25 : 0.3),
      guardrailKr(hasAdSpend ? 0.15 : 0.2)
    )
    if (hasAdSpend) {
      keyResults.push(roasKr(roasBaseline ?? 0, 0.2))
    }
  }

  return {
    objectiveTitle: prompt.trim() || '本周期业务目标',
    cycleDays: CYCLE_DAYS_DEFAULT,
    keyResults: keyResults.slice(0, 5)
  }
}
