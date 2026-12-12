import type {
  AccountStage,
  AccountTrack,
  OkrDraft,
  OkrDraftKr,
  PlanPreview
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { costPerOutputBaseline, hasAdSpendSnapshot, platformBaseline } from './baseline'
import { toDayStr } from './dates'
import {
  completionRateKr,
  costPerOutputKr,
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
// - 养号（warmup）账号：粉丝、累计播放、完播率、单条成本、任务完成率。
// - 可挂车（limited / selling / scaling）账号：自然流 GMV 日均、发布条数、护栏拦截，
//   付费 ROAS 只在已有广告花费快照时才提。
// - 混合阶段各取代表指标，KR 总数封顶 5 条；没有任何账号轨道时按养号口径兜底。

export const CYCLE_DAYS_DEFAULT = 30
export const COST_PER_OUTPUT_FALLBACK_TARGET = 0.6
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

/** 单条成本目标 = 计划里创意任务的平均估价；没有计划信息时用兜底值 */
function creativeCostTarget(preview: PlanPreview | null | undefined): number {
  const estimates = planItems(preview)
    .filter((item) => item.taskType === 'content' && item.agentRole === 'creative')
    .map((item) => item.estimatedCostUsd)
    .filter((c) => c > 0)
  if (estimates.length === 0) return COST_PER_OUTPUT_FALLBACK_TARGET
  return round(estimates.reduce((sum, c) => sum + c, 0) / estimates.length)
}

/** 发布条数目标 = 计划里的发布任务数；没有计划信息时用兜底值 */
function publishTarget(preview: PlanPreview | null | undefined): number {
  const count = planItems(preview).filter((item) => item.taskType === 'publish').length
  return count > 0 ? count : PUBLISH_COUNT_FALLBACK_TARGET
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function buildOkrDraft(
  store: AdeStore,
  projectId: string,
  prompt: string,
  preview?: PlanPreview | null,
  /** 基线计算的"今天"，可注入以便测试；缺省用真实时钟 */
  todayParam?: string
): OkrDraft {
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
  const costTarget = creativeCostTarget(preview)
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
    const costBaseline = costPerOutputBaseline(store, projectId, 'creative', 'content', today)
    keyResults.push(
      followersKr(groups.warmup, followersBaseline ?? 0),
      viewsKr(viewsBaseline ?? 0, 0.2),
      completionRateKr(completionBaseline ?? 0, 0.2),
      costPerOutputKr(costBaseline, costTarget, 0.15),
      taskCompletionRateKr(0.15)
    )
  } else {
    const gmvBaseline = platformBaseline(store, projectId, groups.selling, {
      field: 'organic_gmv_usd',
      aggregate: 'daily_avg'
    }, today)
    const costBaseline = costPerOutputBaseline(store, projectId, 'creative', 'content', today)
    // 付费 ROAS 只在已有广告花费快照时才提，避免提出一条必然无数据的 KR
    const hasAdSpend = hasAdSpendSnapshot(store, projectId, groups.selling, today)
    const roasBaseline = hasAdSpend
      ? platformBaseline(store, projectId, groups.selling, {
          field: 'paid_gmv_usd',
          aggregate: 'roas'
        }, today)
      : null
    keyResults.push(
      organicGmvKr(groups.selling, gmvBaseline ?? 0, 0.35),
      publishCountKr(publishTarget(preview), 0.2),
      guardrailKr(0.15),
      costPerOutputKr(costBaseline, costTarget, 0.15)
    )
    if (hasAdSpend) {
      keyResults.push(roasKr(roasBaseline ?? 0, 0.15))
    }
  }

  return {
    objectiveTitle: prompt.trim() || '本周期业务目标',
    cycleDays: CYCLE_DAYS_DEFAULT,
    keyResults: keyResults.slice(0, 5)
  }
}
