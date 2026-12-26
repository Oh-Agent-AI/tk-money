import type {
  GuardrailCheckInput,
  GuardrailDecision,
  ProductionReservationStatus,
  ToolSpec
} from '../../shared/contracts'
import {
  expireStaleReservations,
  hasUnreconciledProductionCost,
  pendingProductionUsd
} from '../db/actual-costs'
import type { AdeStore } from '../db/store'
import { newId, withTransaction } from '../db/store-shared'
import type { WorkspaceTaskAuthorization } from '../../shared/workspace-task-authorization'
import { decideGuardrailToolAuthorization } from './execution-authorization-context'

export const DEFAULT_PRODUCTION_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000

/**
 * 费用闸的预算类拒绝（蜂群调度包 B §5.6）：挡下的是整个项目接下来的付费与预占，执行循环据此停止派发新任务。
 * 文案只在这里定义一次；判定同时认这几条文案与 approvalKind='budget_override'（日/月预算熔断）。
 */
export const GUARDRAIL_BUDGET_REASONS = {
  zero: '生产预算为 0，禁止新付费操作',
  unauthorized: '生产预算未授权，历史预算仅保留估价口径，请先明确设置日/月额度',
  insufficientPrefix: '生产预算余额不足（',
  unreconciled: '有未知费用或未折算的生产成本，须先对账'
} as const

/** 一条费用闸拒绝是否属于预算类（有 approvalKind 时先看它）。 */
export function isBudgetClassGuardrailBlock(input: {
  reason?: string | null
  approvalKind?: string | null
}): boolean {
  if (input.approvalKind === 'budget_override') return true
  const reason = input.reason ?? ''
  return (
    reason.includes(GUARDRAIL_BUDGET_REASONS.zero) ||
    reason.includes(GUARDRAIL_BUDGET_REASONS.unauthorized) ||
    reason.includes(GUARDRAIL_BUDGET_REASONS.insufficientPrefix) ||
    reason.includes(GUARDRAIL_BUDGET_REASONS.unreconciled)
  )
}

interface ReservationRecord {
  id: string
  project_id: string
  task_id: string | null
  run_id: string | null
  account_track_id: string | null
  sku_id: string | null
  tool_name: string
  provider: string
  operation_key: string
  max_usd: number
  estimate_usd: number | null
  cap_evidence_ref: string
  receipt_id: string | null
  created_at: string
  status: ProductionReservationStatus
  expires_at: string
  updated_at: string
}

function sameReservationParams(
  row: ReservationRecord,
  input: GuardrailCheckInput,
  provider: string,
  capEvidenceRef: string,
  maxUsd: number
): boolean {
  return row.task_id === (input.taskId ?? null) &&
    row.account_track_id === (input.accountTrackId ?? null) &&
    row.sku_id === (input.skuId ?? null) &&
    row.tool_name === input.toolName &&
    row.provider === provider &&
    row.max_usd === maxUsd &&
    row.cap_evidence_ref === capEvidenceRef &&
    (row.estimate_usd ?? null) === (input.estimatedCostUsd ?? null)
}

export type ToolSpecLookup = (toolName: string) => ToolSpec | undefined

interface BudgetScopeResult {
  label: string
  period: 'daily' | 'monthly'
  spentUsd: number
  limitUsd: number
  utilizationPct: number
}

export class GuardrailEngine {
  constructor(
    private readonly store: AdeStore,
    private readonly getToolSpec: ToolSpecLookup
  ) {}

  reserveProduction(
    input: GuardrailCheckInput & { productionCharge: NonNullable<GuardrailCheckInput['productionCharge']> },
    charge: {
      provider: string
      operationKey: string
      capEvidenceRef?: string
      runId?: string | null
      /** 可配置 TTL，默认 24 小时 */
      ttlMs?: number
      /**
       * 这笔预占所依据的费用授权 ID。自动化费用闸门（automationSpendSummary）统计已占用金额时
       * 只算带授权 ID 的预占；按项目授权发起的调用必须带上，否则它的占用对上限检查不可见。
       */
      authorizationId?: string
    }
  ): GuardrailDecision & { reservationId?: string } {
    return withTransaction(this.store, () => {
      // 先把到期的 reserved 转成 expired。过期只说明过了有效期仍未结算，不说明供应商没有执行：
      // 过期的预占仍在待对账，同一业务键不能据此重新预占（见下方 expired 分支）。
      expireStaleReservations(this.store)
      const maxUsd = input.productionCharge.maxUsd
      if (maxUsd == null || !Number.isFinite(maxUsd) || maxUsd <= 0) {
        return this.check(input)
      }
      const provider = charge.provider.trim()
      const operationKey = charge.operationKey.trim()
      const capEvidenceRef = charge.capEvidenceRef?.trim() ?? ''
      if (!provider || !operationKey) {
        return this.finalize(input, {
          allowed: false, requiresApproval: false, reason: '费用预占需要供应商、操作标识及可信上限凭证'
        })
      }

      const keyRows = this.store.db.prepare(`
        SELECT * FROM production_cost_reservations
         WHERE project_id = ? AND provider = ? AND operation_key = ?
         ORDER BY CASE status WHEN 'reserved' THEN 0 WHEN 'settled' THEN 1 ELSE 2 END,
                  created_at DESC, rowid DESC
      `).all(input.projectId, provider, operationKey) as unknown as ReservationRecord[]
      const active = keyRows.find((row) => row.status === 'reserved' || row.status === 'settled')
      if (active) {
        const same = sameReservationParams(active, input, provider, capEvidenceRef, maxUsd)
        if (!same) {
          return this.finalize(input, {
            allowed: false,
            requiresApproval: false,
            reason: '该供应商操作已存在不同参数的预占，禁止重复提交（预占冲突）',
            reservationId: active.id,
            reservationStatus: active.status,
            reservationReused: false,
            reservationConflict: true
          }, { reservationId: active.id, reservationConflict: true })
        }
        if (active.status === 'settled') {
          return this.finalize(input, {
            allowed: false,
            requiresApproval: false,
            reason: '该供应商操作已结算，禁止重复提交',
            reservationId: active.id,
            reservationStatus: 'settled',
            reservationReused: true
          }, { reservationId: active.id, reservationReused: true })
        }
        // 同一业务键、参数一致：幂等命中，返回同一个 reservationId，不再插入新行。
        this.store.recordActivity({
          projectId: input.projectId, taskId: input.taskId ?? null,
          accountTrackId: input.accountTrackId ?? null, actor: input.agentRole,
          action: 'cost.reservation_reuse', eventType: 'production_cost_reservation_reused',
          decision: 'allowed', reason: '同一业务键与参数一致，复用已有活跃预占',
          metadata: {
            reservationId: active.id, provider, operationKey, maxUsd,
            requestedRunId: charge.runId ?? null, reservedRunId: active.run_id,
            reservationStatus: active.status
          }
        })
        return this.finalize(input, {
          allowed: true,
          requiresApproval: false,
          reason: '该供应商操作已有活跃预占，复用同一预占（不重复计入预算）',
          reservationId: active.id,
          reservationStatus: 'reserved',
          reservationReused: true
        }, { reservationId: active.id, reservationReused: true })
      }

      // 过期不等于没执行：同一业务键的上一笔预占过期后结果未知，先对账再决定，不得重复提交。
      // 已绑定凭证的只能按实际金额结算；没有凭证的可以登记真实凭证，或人工核实未扣费后释放。
      const expired = keyRows.find((row) => row.status === 'expired')
      if (expired) {
        return this.finalize(input, {
          allowed: false,
          requiresApproval: false,
          reason: expired.receipt_id
            ? '该供应商操作的上一笔预占已过期且凭证金额未知，禁止重复提交；先按实际金额结算，需要新候选请用新的操作标识'
            : '该供应商操作的上一笔预占已过期且结果未知，禁止重复提交；先对账（登记真实凭证结算，或核实供应商未扣费后释放），需要新候选请用新的操作标识',
          reservationId: expired.id,
          reservationStatus: 'expired',
          reservationReused: false
        }, { reservationId: expired.id, reservationStatus: 'expired' })
      }

      // 已释放不等于没执行：人工确认未扣费并释放之后，供应商迟到的凭证仍会挂回这笔预占。
      // 同一业务键下只要有一笔已绑定凭证而未结算的预占，无论它现在是什么状态，都不得重新预占。
      // 正常情况下这类预占已被上面两条拦下；这里兜住修复之前留下的「已释放却绑定了凭证」的旧记录。
      const bound = keyRows.find((row) => row.receipt_id != null && row.status !== 'settled')
      if (bound) {
        return this.finalize(input, {
          allowed: false,
          requiresApproval: false,
          reason: '该供应商操作的上一笔预占已绑定凭证但尚未结算，禁止重复提交；先按实际金额结算，需要新候选请用新的操作标识',
          reservationId: bound.id,
          reservationStatus: bound.status,
          reservationReused: false
        }, { reservationId: bound.id, reservationStatus: bound.status })
      }

      const decision = this.check(input)
      if (!decision.allowed) return decision
      if (!capEvidenceRef) {
        return this.finalize(input, {
          allowed: false, requiresApproval: false, reason: '费用预占需要供应商、操作标识及可信上限凭证'
        })
      }
      const task = input.taskId ? this.store.getTask(input.taskId) : null
      const run = charge.runId ? this.store.getAgentRun(charge.runId) : null
      if ((input.taskId && (task?.projectId !== input.projectId || task.agentRole !== input.agentRole ||
          task.accountTrackId !== (input.accountTrackId ?? null) || task.skuId !== (input.skuId ?? null))) ||
          (charge.runId && (!task || run?.taskId !== task.id || run.status !== 'running'))) {
        return this.finalize(input, {
          allowed: false, requiresApproval: false, reason: '费用预占与当前任务或运行的授权范围不一致'
        })
      }
      const ttlMs = charge.ttlMs ?? DEFAULT_PRODUCTION_RESERVATION_TTL_MS
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return this.finalize(input, {
          allowed: false, requiresApproval: false, reason: '费用预占 TTL 必须是正数毫秒'
        })
      }
      const nowMs = Date.now()
      const createdAt = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + ttlMs).toISOString()
      const reservationId = newId('reserve')
      try {
        this.store.db.prepare(`
          INSERT INTO production_cost_reservations (
            id, project_id, task_id, run_id, account_track_id, sku_id, tool_name,
            provider, operation_key, max_usd, estimate_usd, cap_evidence_ref, created_at,
            status, expires_at, updated_at, authorization_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)
        `).run(
          reservationId, input.projectId, input.taskId ?? null, charge.runId ?? null,
          input.accountTrackId ?? null, input.skuId ?? null, input.toolName, provider, operationKey,
          maxUsd, input.estimatedCostUsd ?? null, capEvidenceRef, createdAt, expiresAt, createdAt,
          charge.authorizationId ?? null
        )
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        return this.finalize(input, {
          allowed: false, requiresApproval: false,
          reason: `费用预占写入冲突，禁止重复提交：${detail}`
        }, { provider, operationKey, maxUsd })
      }
      const previous = keyRows[0]
      this.store.recordActivity({
        projectId: input.projectId, taskId: input.taskId ?? null, accountTrackId: input.accountTrackId ?? null,
        actor: input.agentRole, action: 'cost.reserve', eventType: 'production_cost_reserved', decision: 'allowed',
        metadata: {
          reservationId, provider, operationKey, maxUsd, estimatedCostUsd: input.estimatedCostUsd,
          capEvidenceRef, expiresAt, skuId: input.skuId ?? null,
          ...(charge.authorizationId ? { authorizationId: charge.authorizationId } : {}),
          ...(previous ? { previousReservationId: previous.id, previousStatus: previous.status } : {})
        }
      })
      return { ...decision, reservationId, reservationStatus: 'reserved' as const, reservationReused: false }
    })
  }

  check(input: GuardrailCheckInput, taskAuthorization?: WorkspaceTaskAuthorization): GuardrailDecision {
    const tool = this.getToolSpec(input.toolName)
    if (!tool) {
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason: `工具未注册，禁止调用: ${input.toolName}`
      })
    }

    // 1. Authorization. All tool admission goes through the single unified
    // execution-authorization entry (REL-03 / CLEANUP-01). Task-scoped
    // workspace/browser host tools (HC-06/HC-07) use the host-built task
    // authorization; legacy tools keep the role policy as a compatibility
    // branch until CLEANUP-04/REL-07 retires implicit role dispatch.
    const authDecision = decideGuardrailToolAuthorization({
      check: input,
      tool,
      ...(taskAuthorization ? { taskAuthorization } : {})
    })
    if (!authDecision.allowed) {
      const reason =
        authDecision.code === 'legacy_role_denied'
          ? authDecision.reason
          : `任务级授权拒绝工具 ${tool.name}：${authDecision.reason}`
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason
      })
    }

    // 2. Account stage capability check
    const account = input.accountTrackId ? this.store.getAccountTrack(input.accountTrackId) : null
    if (input.accountTrackId && !account) {
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason: `账号轨道不存在: ${input.accountTrackId}`
      })
    }

    if (account && tool.requiredCapability && !account.capabilities[tool.requiredCapability]) {
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason: `账号 "${account.name}" 当前处于 ${account.stage} 阶段，能力开关 ${tool.requiredCapability} 已锁定，禁止执行 ${tool.name}`
      })
    }

    const project = this.store.getProject(input.projectId)
    if (!project || (account && account.projectId !== project.id)) {
      return this.finalize(input, { allowed: false, requiresApproval: false, reason: '项目或账号归属无效' })
    }
    const sku = input.skuId ? this.store.getSku(input.skuId) : null
    if (input.skuId && (!sku || sku.projectId !== project.id)) {
      return this.finalize(input, { allowed: false, requiresApproval: false, reason: 'SKU 不属于当前项目' })
    }
    const charge = input.productionCharge
    const planned = input.estimatedCostUsd ?? tool.estimatedCostUsd ?? 0
    const estimatedCost = charge?.maxUsd ?? (input.forecastOnly ? 0 : planned)
    if (charge || estimatedCost > 0) {
      let blocked: string | undefined
      if (project.productionBudgetConfirmed && (project.budgetDailyUsd === 0 || project.budgetMonthlyUsd === 0)) {
        blocked = GUARDRAIL_BUDGET_REASONS.zero
      } else if (charge && !project.productionBudgetConfirmed) {
        blocked = GUARDRAIL_BUDGET_REASONS.unauthorized
      } else if (charge && (charge.maxUsd == null || !Number.isFinite(charge.maxUsd) || charge.maxUsd <= 0)) {
        blocked = '供应商未提供可核验的费用上限，暂停付费执行'
      } else if (charge && tool.status !== 'implemented') {
        blocked = '工具尚未接入可核验的付费执行'
      } else if (charge && (sku?.budgetDailyUsd === 0 || account?.dailyBudgetUsd === 0)) {
        blocked = 'SKU 或账号的生产预算为 0，禁止新付费操作'
      } else if (charge && hasUnreconciledProductionCost(this.store, project.id)) {
        blocked = GUARDRAIL_BUDGET_REASONS.unreconciled
      }
      if (blocked) return this.finalize(input, { allowed: false, requiresApproval: false, reason: blocked })
    }

    // Estimates still provide planning warnings for historical projects.
    // 预占按同一 UTC 日/月窗口与对应维度计入所有预算 scope（SKU 日、账号日、项目日/月）。
    const scopes: BudgetScopeResult[] = []
    const projectReservations = pendingProductionUsd(this.store, { projectId: input.projectId }, 'day')

    if (project.budgetDailyUsd > 0) {
      const spent = this.store.getDailySpend({ projectId: project.id }) + projectReservations
      scopes.push({
        label: `项目(${project.name})`,
        period: 'daily',
        spentUsd: spent,
        limitUsd: project.budgetDailyUsd,
        utilizationPct: ((spent + estimatedCost) / project.budgetDailyUsd) * 100
      })
    }

    if (project.budgetMonthlyUsd > 0) {
      const spent = this.store.getMonthlySpend({ projectId: project.id }) +
        pendingProductionUsd(this.store, { projectId: input.projectId }, 'month')
      scopes.push({
        label: `项目月度(${project.name})`,
        period: 'monthly',
        spentUsd: spent,
        limitUsd: project.budgetMonthlyUsd,
        utilizationPct: ((spent + estimatedCost) / project.budgetMonthlyUsd) * 100
      })
    }

    if (sku && sku.budgetDailyUsd > 0) {
      const spent = this.store.getDailySpend({ projectId: input.projectId, skuId: sku.id }) +
        pendingProductionUsd(this.store, { projectId: input.projectId, skuId: sku.id }, 'day')
      scopes.push({
        label: `SKU(${sku.code})`,
        period: 'daily',
        spentUsd: spent,
        limitUsd: sku.budgetDailyUsd,
        utilizationPct: ((spent + estimatedCost) / sku.budgetDailyUsd) * 100
      })
    }

    if (account && account.dailyBudgetUsd > 0) {
      const spent = this.store.getDailySpend({
        projectId: input.projectId,
        accountTrackId: account.id
      }) + pendingProductionUsd(this.store, {
        projectId: input.projectId,
        accountTrackId: account.id
      }, 'day')
      scopes.push({
        label: `账号(${account.name})`,
        period: 'daily',
        spentUsd: spent,
        limitUsd: account.dailyBudgetUsd,
        utilizationPct: ((spent + estimatedCost) / account.dailyBudgetUsd) * 100
      })
    }

    const maxScope = scopes.reduce<BudgetScopeResult | null>(
      (max, cur) => (!max || cur.utilizationPct > max.utilizationPct ? cur : max),
      null
    )
    const budgetUtilizationPct = maxScope ? Math.round(maxScope.utilizationPct * 10) / 10 : undefined

    const isPaidCall = estimatedCost > 0 || tool.riskLevel === 'spend'
    if (charge && maxScope && maxScope.spentUsd + estimatedCost > maxScope.limitUsd) {
      return this.finalize(input, {
        allowed: false, requiresApproval: false,
        reason: `${GUARDRAIL_BUDGET_REASONS.insufficientPrefix}${maxScope.label}，已发生和预占合计 $${maxScope.spentUsd.toFixed(2)}，本次上限 $${estimatedCost.toFixed(2)}）`,
        budgetUtilizationPct
      }, { reservedUsd: projectReservations })
    }
    if (!charge && isPaidCall && maxScope && maxScope.utilizationPct >= 100) {
      const periodLabel = maxScope.period === 'monthly' ? '月' : '日'
      return this.finalize(
        input,
        {
          allowed: false,
          requiresApproval: true,
          approvalKind: 'budget_override',
          reason: `触发${periodLabel}预算熔断：${maxScope.label} 预计${periodLabel}消耗达 ${budgetUtilizationPct}%（已花 $${maxScope.spentUsd.toFixed(2)} + 预估 $${estimatedCost.toFixed(2)} / 上限 $${maxScope.limitUsd.toFixed(2)}），需人工审批恢复`,
          budgetUtilizationPct
        },
        { estimatedCostUsd: estimatedCost, isPublishAction: false }
      )
    }

    const warnings = scopes
      .filter((s) => s.utilizationPct >= 80 && s.utilizationPct < 100)
      .map(
        (s) => `${s.label}${s.period === 'monthly' ? '月' : '日'}预算已用 ${s.utilizationPct.toFixed(1)}%`
      )

    // 4. Daily publish limit & minimum publish interval check (sourced strictly from publish_records)
    const isPublish = Boolean(input.isPublishAction || tool.riskLevel === 'publish')
    let dailyPublishes: number | undefined
    if (isPublish && account) {
      dailyPublishes = this.store.getDailyPublishCount(account.id)
      if (dailyPublishes >= account.dailyPublishLimit) {
        return this.finalize(
          input,
          {
            allowed: false,
            requiresApproval: false,
            reason: `账号 "${account.name}" 今日发布频次已达上限（${dailyPublishes}/${account.dailyPublishLimit}），护栏拦截本次发布`,
            budgetUtilizationPct
          },
          {
            estimatedCostUsd: estimatedCost,
            isPublishAction: true,
            dailyPublishCount: dailyPublishes
          }
        )
      }

      if (account.minPublishIntervalMin > 0) {
        const lastAt = this.store.getLastPublishTimestamp(account.id)
        if (lastAt) {
          const lastMs = Date.parse(lastAt)
          if (!Number.isNaN(lastMs)) {
            const elapsedMs = Date.now() - lastMs
            const requiredMs = account.minPublishIntervalMin * 60_000
            if (elapsedMs < requiredMs) {
              const elapsedMin = Math.max(0, Math.floor(elapsedMs / 60_000))
              return this.finalize(
                input,
                {
                  allowed: false,
                  requiresApproval: false,
                  reason: `账号 "${account.name}" 距上次发布仅间隔 ${elapsedMin} 分钟，未达到最小发布间隔要求（${account.minPublishIntervalMin} 分钟），护栏拦截本次发布`,
                  budgetUtilizationPct
                },
                {
                  estimatedCostUsd: estimatedCost,
                  isPublishAction: true,
                  dailyPublishCount: dailyPublishes,
                  lastPublishedAt: lastAt,
                  elapsedMin,
                  minPublishIntervalMin: account.minPublishIntervalMin
                }
              )
            }
          }
        }
      }
    }

    // 5. Publish confirmation gate
    if (tool.riskLevel === 'publish' || input.isPublishAction) {
      if (!account || !account.capabilities.canAutoPublish) {
        const warningSuffix = warnings.length > 0 ? `；预算预警：${warnings.join('，')}` : ''
        return this.finalize(
          input,
          {
            allowed: false,
            requiresApproval: true,
            approvalKind: 'publish_confirm',
            reason: `对外发布默认需人工确认（账号未开启护栏内自动发布）${warningSuffix}`,
            budgetUtilizationPct
          },
          { estimatedCostUsd: estimatedCost, isPublishAction: true }
        )
      }
    }

    // 6. Spend confirmation gate
    if (tool.name === 'ads_spend_execute') {
      return this.finalize(input, { allowed: false, requiresApproval: false, reason: '自动广告投放关闭；只支持登记已发生花费' })
    }
    if (tool.riskLevel === 'spend') {
      const warningSuffix = warnings.length > 0 ? `；预算预警：${warnings.join('，')}` : ''
      return this.finalize(
        input,
        {
          allowed: false,
          requiresApproval: true,
          approvalKind: 'first_spend',
          reason: `涉及花钱/投流工具 ${tool.name}，MVP 阶段必须经人工确认审批${warningSuffix}`,
          budgetUtilizationPct
        },
        { estimatedCostUsd: estimatedCost, isPublishAction: false }
      )
    }

    // 7. Allowed
    const reason =
      warnings.length > 0
        ? `护栏校验通过（80% 预算预警：${warnings.join('，')}）`
        : '护栏校验通过'

    return this.finalize(
      input,
      {
        allowed: true,
        requiresApproval: false,
        reason,
        budgetUtilizationPct
      },
      { estimatedCostUsd: estimatedCost, isPublishAction: isPublish }
    )
  }

  private finalize(
    input: GuardrailCheckInput,
    decision: GuardrailDecision,
    extraMeta?: Record<string, unknown>
  ): GuardrailDecision {
    const auditDecision = decision.allowed
      ? 'allowed'
      : decision.requiresApproval
        ? 'needs_you'
        : 'blocked'

    this.store.recordAudit({
      projectId: input.projectId,
      accountTrackId: input.accountTrackId ?? null,
      taskId: input.taskId ?? null,
      actor: input.agentRole,
      action: `guardrail:${input.toolName}`,
      eventType: 'guardrail_check',
      decision: auditDecision,
      reason: decision.reason,
      metadataJson: JSON.stringify({
        toolName: input.toolName,
        approvalKind: decision.approvalKind ?? null,
        budgetUtilizationPct: decision.budgetUtilizationPct ?? null,
        ...extraMeta,
        ...(input.productionCharge || input.forecastOnly ? {
          estimatedCostUsd: input.estimatedCostUsd ?? null,
          maxCostUsd: input.productionCharge?.maxUsd ?? null
        } : {})
      })
    })

    return decision
  }
}
