/**
 * 自动化费用授权（TK-Money V1.3 INT-16）。
 *
 * Manager 或 Worker 发起任何可能扣费的调用之前，宿主先按这里的规则判断能不能发。
 * 规则是纯函数，不碰存储；读写在 utility/db/cost-authorization.ts，
 * Manager 模型调用的门禁与预占在 utility/bot/manager-cost-gate.ts。
 *
 * 三条不变量：
 * - 没有 CEO 明确决定过计费方式的项目（无记录，或只有迁移留下的待确认标记），读取时得到一份默认授权：
 *   已生效、按订阅语义记账（费用保持未知）、允许所有运行时、不按次数限制；默认授权只在读取时计算，不落库。
 *   CEO 的确认、撤销、重新确认优先，行为不变；从默认状态撤销会写入一份撤销记录（V1.5 费用授权默认放开）。
 * - 按量付费：先原子预占可信的单次上限，再调用；额外支出上限为零就不发。
 * - 估算只用于计划。实际费用拿不到时保持未知并进入待对账，不记零。
 */

export const COST_BILLING_MODES = ['free', 'subscription', 'pay_as_you_go'] as const
export type CostBillingMode = (typeof COST_BILLING_MODES)[number]

export const COST_AUTHORIZATION_STATUSES = ['unconfirmed', 'active', 'revoked'] as const
export type CostAuthorizationStatus = (typeof COST_AUTHORIZATION_STATUSES)[number]

/** 费用来源：这笔记录是哪种计费方式下产生的。 */
export const COST_SOURCES = ['pay_as_you_go', 'subscription', 'free'] as const
export type CostSource = (typeof COST_SOURCES)[number]

/**
 * 授权由谁定下：CEO 明确确认、迁移时打的待确认标记、还没有任何记录、
 * 默认放开后读取时计算的默认授权（default 只在读取时出现，不落库）。
 */
export const COST_AUTHORIZATION_ORIGINS = ['ceo', 'migration', 'none', 'default'] as const
export type CostAuthorizationOrigin = (typeof COST_AUTHORIZATION_ORIGINS)[number]

export interface CostAuthorization {
  projectId: string
  status: CostAuthorizationStatus
  /** 待确认或已撤销时为 null */
  billingMode: CostBillingMode | null
  /** 允许发起自动化调用的运行时；不在名单里的运行时一律不发 */
  allowedRuntimeIds: string[]
  /**
   * 额外支出上限（USD）。按量付费时已结算的实际费用加未核销的预占不能超过它；0 表示禁止新增扣费。
   * 免费与订阅模式下没有按量支出，固定为 0。
   */
  extraSpendCapUsd: number
  /**
   * 上限的币种。按量付费目前只支持 USD：没有可信汇率时不同币种的金额不能相加，
   * 其他币种的请求会被明确拒绝，而不是按某个汇率悄悄折算。
   */
  currency: string
  /** 按量付费：CEO 确认的单次调用可信上限及其依据（外部强制额度或单次用量 × 单价的算法） */
  perCallCap: { amountUsd: number; evidenceRef: string } | null
  /** 订阅：CEO 明确绑定的额度来源；dailyCallLimit 为 null 表示不按次数限制 */
  subscription: { source: string; dailyCallLimit: number | null } | null
  /** 授权 ID，记在每一笔预占与费用上 */
  authorizationId: string
  origin: CostAuthorizationOrigin
  /** 当前状态定下的时间 */
  decidedAt: string
  revokedAt: string | null
  note: string | null
  updatedAt: string
}

export const COST_GATE_CODES = {
  BILLING_UNCONFIRMED: 'COST_BILLING_UNCONFIRMED',
  AUTHORIZATION_REVOKED: 'COST_AUTHORIZATION_REVOKED',
  RUNTIME_NOT_AUTHORIZED: 'COST_RUNTIME_NOT_AUTHORIZED',
  CAP_ZERO: 'COST_CAP_ZERO',
  CAP_UNTRUSTED: 'COST_CAP_UNTRUSTED',
  CAP_EXCEEDED: 'COST_CAP_EXCEEDED',
  CURRENCY_UNSUPPORTED: 'COST_CURRENCY_UNSUPPORTED',
  SUBSCRIPTION_QUOTA_EXHAUSTED: 'COST_SUBSCRIPTION_QUOTA_EXHAUSTED',
  NEEDS_RECONCILIATION: 'COST_NEEDS_RECONCILIATION'
} as const

export type CostGateCode = (typeof COST_GATE_CODES)[keyof typeof COST_GATE_CODES]

/** 运行时名单通配符：名单含它时不按运行时限制（默认授权用；调用仍只发生在已绑定的运行时上）。 */
export const COST_RUNTIME_WILDCARD = '*'

/**
 * 一个运行时是否被授权名单放行：名单含通配符即放行任一运行时，否则按名单。
 * 判定、记忆任务、工作上下文与能力复用共用这一个口径，避免各处对通配的理解不一致。
 */
export function isRuntimeAllowedByList(allowedRuntimeIds: string[], runtimeId: string): boolean {
  return allowedRuntimeIds.includes(COST_RUNTIME_WILDCARD) || allowedRuntimeIds.includes(runtimeId)
}

/** CEO 确认一份授权时提交的内容。字段随计费方式而定：按量付费带单次上限，订阅带额度来源。 */
export interface ConfirmCostAuthorizationInput {
  projectId: string
  billingMode: CostBillingMode
  /** 允许发起自动化调用的运行时；名单外的运行时一律不发 */
  allowedRuntimeIds: string[]
  /** 额外支出上限（USD）。免费与订阅模式下必须为 0；按量付费下 0 表示禁止新增扣费 */
  extraSpendCapUsd: number
  /** 目前按量付费只支持 USD */
  currency?: string
  /** 按量付费必填：CEO 确认的单次调用可信上限及其依据 */
  perCallCapUsd?: number
  perCallCapEvidenceRef?: string
  /** 订阅必填：额度的来源；每日调用上限省略或为 null 表示不按次数限制 */
  subscriptionSource?: string
  subscriptionDailyCallLimit?: number | null
  note?: string
}

export interface CostGateRequest {
  authorization: CostAuthorization
  /** 本次调用用的运行时 */
  runtimeId: string
  /** 本次调用金额的币种（目前只有 USD 能参与上限判断） */
  currency: string
  /** 本项目在此授权下已经占用的金额（USD）：已结算的实际费用 + 未核销预占的上限 */
  committedUsd: number
  /** 有超过有效期仍没对账的自动化预占 */
  needsReconciliation: boolean
  /** 订阅模式：今天已经发起的调用次数 */
  subscriptionCallsToday: number
}

export type CostGateDecision =
  | {
      allowed: true
      mode: CostBillingMode
      authorizationId: string
      /** 按量付费：调用前要原子预占的金额；其他模式为 0 */
      reserveUsd: number
    }
  | {
      allowed: false
      code: CostGateCode
      reason: string
      /** 告诉用户补上什么条件就能继续 */
      resolution: string
    }

const money = (usd: number): string => `$${usd.toFixed(2)}`

/** 还没有任何授权记录的项目：待确认，不发。读取层回落默认授权后，这里只在防御性判断里用到。 */
export function unconfirmedCostAuthorization(projectId: string): CostAuthorization {
  return {
    projectId,
    status: 'unconfirmed',
    billingMode: null,
    allowedRuntimeIds: [],
    extraSpendCapUsd: 0,
    currency: 'USD',
    perCallCap: null,
    subscription: null,
    authorizationId: `unconfirmed:${projectId}`,
    origin: 'none',
    decidedAt: '',
    revokedAt: null,
    note: null,
    updatedAt: ''
  }
}

/**
 * 默认授权（V1.5 费用授权默认放开）：没有 CEO 明确决定过的项目读取时得到这份授权。
 * 按订阅语义记账是三者里唯一诚实的选择——宿主不知道运行时是订阅制还是按 token 计费，
 * 订阅语义下费用保持未知、不预占、不算待对账；按 token 计费的运行时因此没有金额上限，
 * CEO 想限额时可在设置里改成按量付费。默认授权只在读取时计算，不落库。
 */
export function defaultCostAuthorization(projectId: string): CostAuthorization {
  return {
    projectId,
    status: 'active',
    billingMode: 'subscription',
    allowedRuntimeIds: [COST_RUNTIME_WILDCARD],
    extraSpendCapUsd: 0,
    currency: 'USD',
    perCallCap: null,
    subscription: { source: '默认授权：跟随运行时自带的账号额度', dailyCallLimit: null },
    authorizationId: `default:${projectId}`,
    origin: 'default',
    decidedAt: '',
    revokedAt: null,
    note: null,
    updatedAt: ''
  }
}

/**
 * 一次自动化调用能不能发。规则按顺序判断，先命中先返回；每条拒绝都带可操作的补救说明。
 */
export function decideAutomationCost(request: CostGateRequest): CostGateDecision {
  const { authorization } = request
  if (authorization.status === 'unconfirmed') {
    return {
      allowed: false,
      code: COST_GATE_CODES.BILLING_UNCONFIRMED,
      reason: '项目的计费方式待确认，未发起调用（旧版的金额零不代表付费同意）',
      resolution: '在项目设置里确认这个运行时的计费方式：免费、订阅，或按量付费并给出上限'
    }
  }
  if (authorization.status === 'revoked') {
    return {
      allowed: false,
      code: COST_GATE_CODES.AUTHORIZATION_REVOKED,
      reason: '项目的自动化费用授权已撤销，未发起调用',
      resolution: '需要继续时重新确认计费方式与上限'
    }
  }
  if (authorization.billingMode === null) {
    return {
      allowed: false,
      code: COST_GATE_CODES.BILLING_UNCONFIRMED,
      reason: '授权记录没有计费方式，未发起调用',
      resolution: '在项目设置里重新确认计费方式'
    }
  }
  if (!isRuntimeAllowedByList(authorization.allowedRuntimeIds, request.runtimeId)) {
    return {
      allowed: false,
      code: COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED,
      reason: `运行时 ${request.runtimeId} 不在项目的自动化授权范围内，未发起调用`,
      resolution: `在项目设置里把 ${request.runtimeId} 加进允许的运行时，或换用已授权的运行时`
    }
  }
  if (authorization.billingMode === 'free') {
    return { allowed: true, mode: 'free', authorizationId: authorization.authorizationId, reserveUsd: 0 }
  }
  if (authorization.billingMode === 'subscription') {
    const limit = authorization.subscription?.dailyCallLimit ?? null
    if (limit !== null && request.subscriptionCallsToday >= limit) {
      return {
        allowed: false,
        code: COST_GATE_CODES.SUBSCRIPTION_QUOTA_EXHAUSTED,
        reason: `订阅额度今日已用完（${request.subscriptionCallsToday}/${limit} 次调用），未发起调用`,
        resolution: '明天再试，或在项目设置里调整订阅的每日调用上限'
      }
    }
    return { allowed: true, mode: 'subscription', authorizationId: authorization.authorizationId, reserveUsd: 0 }
  }
  if (request.currency.toUpperCase() !== authorization.currency.toUpperCase()) {
    return {
      allowed: false,
      code: COST_GATE_CODES.CURRENCY_UNSUPPORTED,
      reason: `调用金额是 ${request.currency}，授权上限是 ${authorization.currency}；没有可信汇率不能比较，未发起调用`,
      resolution: '把授权上限与单次上限改成同一币种（目前按量付费只支持 USD）'
    }
  }
  if (authorization.extraSpendCapUsd <= 0) {
    return {
      allowed: false,
      code: COST_GATE_CODES.CAP_ZERO,
      reason: '项目的额外支出上限为零，禁止新增扣费，未发起调用',
      resolution: '在项目设置里给出大于零的额外支出上限，或改用免费 / 订阅的运行时'
    }
  }
  if (request.needsReconciliation) {
    return {
      allowed: false,
      code: COST_GATE_CODES.NEEDS_RECONCILIATION,
      reason: '有超过有效期仍未对账的自动化费用预占，须先对账再发起付费调用',
      resolution: '在生产费用预占里登记这些调用的实际费用（或确认未扣费）'
    }
  }
  const perCallCap = authorization.perCallCap
  if (!perCallCap || !Number.isFinite(perCallCap.amountUsd) || perCallCap.amountUsd <= 0) {
    return {
      allowed: false,
      code: COST_GATE_CODES.CAP_UNTRUSTED,
      reason: '按量付费需要可信的单次调用上限，授权里没有，未发起调用',
      resolution: '在项目设置里填写单次调用上限及其依据（外部强制额度，或单次用量 × 单价）'
    }
  }
  if (request.committedUsd + perCallCap.amountUsd > authorization.extraSpendCapUsd) {
    return {
      allowed: false,
      code: COST_GATE_CODES.CAP_EXCEEDED,
      reason:
        `额外支出上限不足：已占用 ${money(request.committedUsd)}，本次上限 ${money(perCallCap.amountUsd)}，` +
        `上限 ${money(authorization.extraSpendCapUsd)}，未发起调用`,
      resolution: '在项目设置里提高额外支出上限，或先对账释放未核销的预占'
    }
  }
  return {
    allowed: true,
    mode: 'pay_as_you_go',
    authorizationId: authorization.authorizationId,
    reserveUsd: perCallCap.amountUsd
  }
}
