/**
 * 自动化费用授权的读写（TK-Money V1.3 INT-16）。规则在 shared/cost-authorization.ts，这里是存储与输入校验。
 */
import { z } from 'zod'
import {
  COST_BILLING_MODES,
  defaultCostAuthorization,
  type CostAuthorization
} from '../../shared/cost-authorization'
import type { AdeStore } from './store'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'

/** 确认授权的输入校验；币种省略时为 USD。字段含义见共享契约 ConfirmCostAuthorizationInput。 */
export const confirmCostAuthorizationSchema = z
  .object({
    projectId: z.string().min(1),
    billingMode: z.enum(COST_BILLING_MODES),
    /** 允许发起自动化调用的运行时；名单外的运行时一律不发 */
    allowedRuntimeIds: z.array(z.string().trim().min(1).max(80)).min(1).max(16),
    /** 额外支出上限（USD）。免费与订阅模式下必须为 0；按量付费下 0 表示禁止新增扣费 */
    extraSpendCapUsd: z.number().finite().nonnegative(),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('USD'),
    /** 按量付费必填：CEO 确认的单次调用可信上限及其依据 */
    perCallCapUsd: z.number().finite().positive().optional(),
    perCallCapEvidenceRef: z.string().trim().min(1).max(500).optional(),
    /** 订阅必填：额度的来源；每日调用上限为 null 表示不按次数限制 */
    subscriptionSource: z.string().trim().min(1).max(120).optional(),
    subscriptionDailyCallLimit: z.number().int().nonnegative().nullable().optional(),
    note: z.string().trim().max(500).optional()
  })
  .strict()

function parseRuntimeIds(raw: unknown): string[] {
  let parsed: unknown = []
  try {
    parsed = JSON.parse(String(raw ?? '[]'))
  } catch {
    return []
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
}

function rowToCostAuthorization(row: SqlRow): CostAuthorization {
  const status = String(row.status) as CostAuthorization['status']
  const mode = row.billing_mode == null ? null : (String(row.billing_mode) as CostAuthorization['billingMode'])
  return {
    projectId: String(row.project_id),
    status,
    billingMode: mode,
    allowedRuntimeIds: parseRuntimeIds(row.allowed_runtimes_json),
    extraSpendCapUsd: Number(row.extra_spend_cap_usd ?? 0),
    currency: String(row.currency ?? 'USD'),
    perCallCap:
      row.per_call_cap_usd == null
        ? null
        : { amountUsd: Number(row.per_call_cap_usd), evidenceRef: String(row.per_call_cap_evidence_ref ?? '') },
    subscription:
      row.subscription_source == null
        ? null
        : {
            source: String(row.subscription_source),
            dailyCallLimit:
              row.subscription_daily_call_limit == null ? null : Number(row.subscription_daily_call_limit)
          },
    authorizationId: String(row.authorization_id),
    origin: String(row.origin ?? 'none') as CostAuthorization['origin'],
    decidedAt: String(row.decided_at ?? ''),
    revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
    note: row.note == null ? null : String(row.note),
    updatedAt: String(row.updated_at ?? '')
  }
}

/**
 * 项目当前的费用授权。没有 CEO 明确决定过的项目——没有记录，或只有迁移留下的「待确认」行——
 * 读取时得到默认授权（V1.5 费用授权默认放开）；默认授权只在读取时计算，不落库。
 * CEO 确认过的（active）与撤销过的（revoked）按存值返回。
 */
export function getCostAuthorization(store: AdeStore, projectId: string): CostAuthorization {
  if (!store.getProject(projectId)) throw new Error('项目不存在')
  const row = store.db
    .prepare('SELECT * FROM project_cost_authorizations WHERE project_id = ?')
    .get(projectId) as SqlRow | undefined
  if (!row) return defaultCostAuthorization(projectId)
  // 「待确认」行（迁移打的标记）表达的是「CEO 还没有做过决定」，不是「CEO 决定不授权」
  if (String(row.status) === 'unconfirmed') return defaultCostAuthorization(projectId)
  return rowToCostAuthorization(row)
}

function assertModeConditions(input: z.infer<typeof confirmCostAuthorizationSchema>): void {
  const forPayAsYouGo = input.billingMode === 'pay_as_you_go'
  if (forPayAsYouGo && (input.perCallCapUsd === undefined || input.perCallCapEvidenceRef === undefined)) {
    throw new Error('按量付费需要可信的单次调用上限及其依据（外部强制额度，或单次用量 × 单价）')
  }
  if (!forPayAsYouGo && (input.perCallCapUsd !== undefined || input.perCallCapEvidenceRef !== undefined)) {
    throw new Error('单次调用上限只适用于按量付费')
  }
  if (input.billingMode === 'subscription' && input.subscriptionSource === undefined) {
    throw new Error('订阅模式需要说明额度的来源')
  }
  if (input.billingMode !== 'subscription' && (input.subscriptionSource !== undefined || input.subscriptionDailyCallLimit !== undefined)) {
    throw new Error('订阅额度只适用于订阅模式')
  }
  if (!forPayAsYouGo && input.extraSpendCapUsd !== 0) {
    throw new Error('免费与订阅模式下没有按量支出，额外支出上限须为 0')
  }
  if (forPayAsYouGo && input.currency !== 'USD') {
    // 没有可信汇率时不同币种的金额不能相加；宁可明确拒绝，也不按某个汇率悄悄折算
    throw new Error('按量付费目前只支持 USD 上限（缺少可信汇率，不能比较其他币种）')
  }
  if (forPayAsYouGo && input.extraSpendCapUsd > 0 && input.perCallCapUsd! > input.extraSpendCapUsd) {
    throw new Error('单次调用上限不能高于额外支出上限，否则任何调用都发不出去')
  }
  if (new Set(input.allowedRuntimeIds).size !== input.allowedRuntimeIds.length) {
    throw new Error('允许的运行时不能重复')
  }
}

function persist(store: AdeStore, row: Record<string, string | number | null>): void {
  store.db
    .prepare(
      `INSERT INTO project_cost_authorizations (
         project_id, status, billing_mode, allowed_runtimes_json, extra_spend_cap_usd, currency,
         per_call_cap_usd, per_call_cap_evidence_ref, subscription_source, subscription_daily_call_limit,
         authorization_id, origin, decided_at, revoked_at, note, updated_at
       ) VALUES (
         @project_id, @status, @billing_mode, @allowed_runtimes_json, @extra_spend_cap_usd, @currency,
         @per_call_cap_usd, @per_call_cap_evidence_ref, @subscription_source, @subscription_daily_call_limit,
         @authorization_id, @origin, @decided_at, @revoked_at, @note, @updated_at
       )
       ON CONFLICT (project_id) DO UPDATE SET
         status = excluded.status, billing_mode = excluded.billing_mode,
         allowed_runtimes_json = excluded.allowed_runtimes_json,
         extra_spend_cap_usd = excluded.extra_spend_cap_usd, currency = excluded.currency,
         per_call_cap_usd = excluded.per_call_cap_usd,
         per_call_cap_evidence_ref = excluded.per_call_cap_evidence_ref,
         subscription_source = excluded.subscription_source,
         subscription_daily_call_limit = excluded.subscription_daily_call_limit,
         authorization_id = excluded.authorization_id, origin = excluded.origin,
         decided_at = excluded.decided_at, revoked_at = excluded.revoked_at,
         note = excluded.note, updated_at = excluded.updated_at`
    )
    .run(row)
}

/**
 * CEO 确认项目的计费方式与上限。每次确认都是一份新的授权（新的授权 ID），
 * 之后每笔预占与费用都记在它名下；确认时已有的未对账预占原样保留，继续占着额度。
 */
export function confirmCostAuthorization(store: AdeStore, raw: unknown): CostAuthorization {
  const input = confirmCostAuthorizationSchema.parse(raw)
  assertModeConditions(input)
  if (!store.getProject(input.projectId)) throw new Error('项目不存在')
  const at = nowIso()
  return withTransaction(store, () => {
    const before = getCostAuthorization(store, input.projectId)
    persist(store, {
      project_id: input.projectId,
      status: 'active',
      billing_mode: input.billingMode,
      allowed_runtimes_json: JSON.stringify(input.allowedRuntimeIds),
      extra_spend_cap_usd: input.extraSpendCapUsd,
      currency: input.currency,
      per_call_cap_usd: input.perCallCapUsd ?? null,
      per_call_cap_evidence_ref: input.perCallCapEvidenceRef ?? null,
      subscription_source: input.subscriptionSource ?? null,
      subscription_daily_call_limit: input.subscriptionDailyCallLimit ?? null,
      authorization_id: newId('costauth'),
      origin: 'ceo',
      decided_at: at,
      revoked_at: null,
      note: input.note?.trim() || null,
      updated_at: at
    })
    store.recordActivity({
      projectId: input.projectId,
      actor: 'ceo',
      action: 'cost.authorization_confirm',
      eventType: 'cost_authorization_confirmed',
      decision: 'allowed',
      reason: input.note?.trim() || `确认计费方式：${input.billingMode}`,
      before: { status: before.status, billingMode: before.billingMode, authorizationId: before.authorizationId },
      after: {
        billingMode: input.billingMode,
        allowedRuntimeIds: input.allowedRuntimeIds,
        extraSpendCapUsd: input.extraSpendCapUsd,
        currency: input.currency,
        perCallCapUsd: input.perCallCapUsd ?? null,
        subscriptionSource: input.subscriptionSource ?? null,
        subscriptionDailyCallLimit: input.subscriptionDailyCallLimit ?? null
      }
    })
    return getCostAuthorization(store, input.projectId)
  })
}

/** 撤销授权：此后不再发起任何自动化调用。已产生的预占与费用保留，等待对账。 */
export function revokeCostAuthorization(store: AdeStore, projectId: string, reason = ''): CostAuthorization {
  if (!store.getProject(projectId)) throw new Error('项目不存在')
  const trimmed = reason.trim()
  const at = nowIso()
  return withTransaction(store, () => {
    const before = getCostAuthorization(store, projectId)
    if (before.origin === 'none' || before.origin === 'default') {
      // 还没有任何记录的项目，以及读取时回落默认授权的项目（无记录或迁移留下的「待确认」行）：
      // 库里没有可更新为已撤销的活跃行，撤销就是第一份记录（或覆盖迁移标记），明确写着「已撤销」。
      // 条件必须与读取回落同步：默认授权读出来是「已生效 + origin default」，若只走 UPDATE
      // 会影响 0 行并静默失败——界面显示已撤销，调用照发。
      persist(store, {
        project_id: projectId,
        status: 'revoked',
        billing_mode: null,
        allowed_runtimes_json: '[]',
        extra_spend_cap_usd: 0,
        currency: 'USD',
        per_call_cap_usd: null,
        per_call_cap_evidence_ref: null,
        subscription_source: null,
        subscription_daily_call_limit: null,
        authorization_id: `revoked:${projectId}`,
        origin: 'ceo',
        decided_at: at,
        revoked_at: at,
        note: null,
        updated_at: at
      })
    } else {
      const changed = store.db
        .prepare(
          `UPDATE project_cost_authorizations
              SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE project_id = ? AND status <> 'revoked'`
        )
        .run(at, at, projectId).changes
      // 重复撤销什么都不变，也就不再写审计
      if (Number(changed) === 0) return before
    }
    store.recordActivity({
      projectId,
      actor: 'ceo',
      action: 'cost.authorization_revoke',
      eventType: 'cost_authorization_revoked',
      decision: 'allowed',
      reason: trimmed || '撤销自动化费用授权',
      before: { status: before.status, authorizationId: before.authorizationId },
      after: { status: 'revoked', revokedAt: at }
    })
    return getCostAuthorization(store, projectId)
  })
}
