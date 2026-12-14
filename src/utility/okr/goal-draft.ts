import type {
  AccountTrack,
  BusinessGoal,
  KrPlatformAggregate,
  KrPlatformField,
  OkrDraft,
  OkrDraftKr,
  PlanPreview,
  Project
} from '../../shared/contracts'
import { getPlatformProfile } from '../../shared/platform-registry'
import type { AdeStore } from '../db/store'
import { platformBaseline } from './baseline'
import { RATE_SCALE } from './kr-templates'

/** Suggested cycle for a new, explicit profile. Historical projects stay on 30 days. */
export const GOAL_CYCLE_DAYS = 14

const GOAL_FIELDS: Record<BusinessGoal, KrPlatformField[]> = {
  awareness: ['views', 'followers'],
  traffic: ['clicks', 'views'],
  conversion: ['clicks', 'completion_rate'],
  revenue: ['organic_gmv_usd']
}

const FIELD_LABEL: Record<KrPlatformField, { title: string; unit: string; aggregate: KrPlatformAggregate }> = {
  followers: { title: '账号粉丝总数', unit: '粉', aggregate: 'latest' },
  views: { title: '播放或曝光', unit: '次', aggregate: 'latest' },
  completion_rate: { title: '平均完播率', unit: '%', aggregate: 'avg' },
  clicks: { title: '点击', unit: '次', aggregate: 'latest' },
  organic_gmv_usd: { title: '自然流 GMV 日均', unit: 'USD/天', aggregate: 'daily_avg' },
  paid_gmv_usd: { title: '付费 GMV', unit: 'USD', aggregate: 'latest' },
  ad_spend_usd: { title: '广告花费', unit: 'USD', aggregate: 'latest' }
}

const GOAL_NAME: Record<BusinessGoal, string> = {
  awareness: '认知',
  traffic: '流量',
  conversion: '转化',
  revenue: '收入'
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function confirmationDraft(prompt: string, message: string): OkrDraft {
  return {
    objectiveTitle: prompt.trim() || '待确认的经营目标',
    cycleDays: GOAL_CYCLE_DAYS,
    keyResults: [],
    needsConfirmation: true,
    confirmationPrompt: message
  }
}

function supportedFields(accounts: AccountTrack[]): Set<string> {
  const fields = new Set<string>()
  for (const account of accounts) {
    const profile = getPlatformProfile(account.platform)
    for (const metric of profile?.supportedMetrics ?? []) {
      fields.add(metric)
    }
  }
  return fields
}

/**
 * Goal-oriented KR draft. Numeric targets are the measured baseline, or 0 when
 * there is no snapshot. They are not GMV 500 or follower 1000. The draft asks
 * for confirmation and must not be locked as the cycle objective.
 */
export function buildGoalOkrDraft(
  store: AdeStore,
  project: Project,
  prompt: string,
  preview: PlanPreview | null | undefined,
  today: string
): OkrDraft {
  const goal = project.businessProfile.goal
  if (!goal) {
    return confirmationDraft(
      prompt,
      '经营目标还没定。请先确认这轮要的是认知、流量、转化还是收入，以及具体数字。在你确认之前，不会填入 GMV 或涨粉目标。建议周期 14 天，可以再改。'
    )
  }

  const accounts = preview?.accountStageSnapshot
    ? store.listAccountTracks(project.id).filter((account) => preview.accountStageSnapshot[account.id] != null)
    : store.listAccountTracks(project.id)
  const available = supportedFields(accounts)
  const fields = GOAL_FIELDS[goal].filter((field) => available.has(field)).slice(0, 4)
  if (fields.length === 0) {
    const platformNames = accounts
      .map((account) => getPlatformProfile(account.platform)?.label ?? account.platform)
      .filter((name, index, all) => all.indexOf(name) === index)
    return confirmationDraft(
      prompt,
      `经营目标是「${GOAL_NAME[goal]}」，但${platformNames.length > 0 ? `当前平台（${platformNames.join('、')}）` : '当前没有账号'}还没有能对上的已记录指标。不会改填 GMV 或涨粉默认值。请确认目标，或改用平台已经能记录的指标。广告花费保持关闭。`
    )
  }

  const keyResults: OkrDraftKr[] = fields.map((field) => {
    const meta = FIELD_LABEL[field]
    const scale = field === 'completion_rate' ? RATE_SCALE : undefined
    const baseline = platformBaseline(
      store,
      project.id,
      accounts,
      {
        field,
        aggregate: meta.aggregate,
        scale,
        accountTrackId: accounts.length === 1 ? accounts[0].id : null
      },
      today
    )
    const measured = baseline == null ? 0 : round(baseline, field === 'completion_rate' ? 2 : 0)
    return {
      title: meta.title,
      metric: {
        kind: 'platform_metric',
        field,
        aggregate: meta.aggregate,
        accountTrackId: accounts.length === 1 ? accounts[0].id : null,
        skuId: null,
        baselineUnknown: baseline == null,
        ...(scale ? { scale } : {})
      },
      direction: 'higher' as const,
      baseline: measured,
      target: measured,
      unit: meta.unit,
      dataSource:
        baseline == null
          ? '平台后台人工录入。基线未知，等待补录或确认；目标值也需要确认。'
          : '平台后台人工录入的当前基线。目标先等于基线，等你确认数字后再锁定。没有使用涨粉 1000 或 GMV 500。',
      weight: 0
    }
  })

  const publishCount = (preview?.items ?? []).filter((item) => item.taskType === 'publish').length
  if (publishCount > 0 && keyResults.length < 5) {
    keyResults.push({
      title: '周期内发布条数',
      metric: { kind: 'publish_count' },
      direction: 'higher',
      baseline: 0,
      target: publishCount,
      unit: '条',
      dataSource: '计划里的发布任务数，不是默认条数。确认前不会锁定。',
      weight: 0
    })
  }

  const weight = round(1 / keyResults.length, 4)
  keyResults.forEach((kr, index) => {
    kr.weight = index === keyResults.length - 1 ? round(1 - weight * (keyResults.length - 1), 4) : weight
  })

  return {
    objectiveTitle: prompt.trim() || `${GOAL_NAME[goal]}目标`,
    cycleDays: GOAL_CYCLE_DAYS,
    keyResults,
    needsConfirmation: true,
    confirmationPrompt: `经营目标是「${GOAL_NAME[goal]}」。下面的数字等于当前基线（没有快照时为 0），或者是计划里的发布条数。请确认或改成你要的数字。确认计划不会锁定这些 KR，也没有填入 GMV 500 或涨粉 1000。建议周期 14 天。广告花费保持关闭。`
  }
}
