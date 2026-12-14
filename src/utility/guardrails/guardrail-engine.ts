import type {
  GuardrailCheckInput,
  GuardrailDecision,
  ToolSpec
} from '../../shared/contracts'
import { hasUnreconciledProductionCost, pendingProductionUsd } from '../db/actual-costs'
import type { AdeStore } from '../db/store'
import { newId, nowIso, withTransaction } from '../db/store-shared'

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
    charge: { provider: string; operationKey: string; capEvidenceRef?: string; runId?: string | null }
  ): GuardrailDecision & { reservationId?: string } {
    return withTransaction(this.store, () => {
      const decision = this.check(input)
      const maxUsd = input.productionCharge.maxUsd
      if (!decision.allowed || maxUsd == null) return decision
      const provider = charge.provider.trim()
      const operationKey = charge.operationKey.trim()
      const capEvidenceRef = charge.capEvidenceRef?.trim()
      if (!provider || !operationKey || !capEvidenceRef) {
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
      const existing = this.store.db.prepare(`
        SELECT id FROM production_cost_reservations WHERE project_id = ? AND provider = ? AND operation_key = ?
      `).get(input.projectId, provider, operationKey)
      if (existing) {
        return this.finalize(input, {
          allowed: false, requiresApproval: false, reason: '该供应商操作已预占，禁止重复提交'
        }, { reservationId: existing.id })
      }
      const reservationId = newId('reserve')
      this.store.db.prepare(`
        INSERT INTO production_cost_reservations (
          id, project_id, task_id, run_id, account_track_id, sku_id, tool_name,
          provider, operation_key, max_usd, estimate_usd, cap_evidence_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reservationId, input.projectId, input.taskId ?? null, charge.runId ?? null,
        input.accountTrackId ?? null, input.skuId ?? null, input.toolName, provider, operationKey,
        maxUsd, input.estimatedCostUsd ?? null, capEvidenceRef, nowIso()
      )
      this.store.recordActivity({
        projectId: input.projectId, taskId: input.taskId ?? null, accountTrackId: input.accountTrackId ?? null,
        actor: input.agentRole, action: 'cost.reserve', eventType: 'production_cost_reserved', decision: 'allowed',
        metadata: { reservationId, provider, operationKey, maxUsd, estimatedCostUsd: input.estimatedCostUsd, capEvidenceRef }
      })
      return { ...decision, reservationId }
    })
  }

  check(input: GuardrailCheckInput): GuardrailDecision {
    const tool = this.getToolSpec(input.toolName)
    if (!tool) {
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason: `工具未注册，禁止调用: ${input.toolName}`
      })
    }

    // 1. Agent role permission check
    if (!tool.allowedRoles.includes(input.agentRole)) {
      return this.finalize(input, {
        allowed: false,
        requiresApproval: false,
        reason: `角色 ${input.agentRole} 无权调用工具 ${tool.name}（仅允许: ${tool.allowedRoles.join(', ')}）`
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
        blocked = '生产预算为 0，禁止新付费操作'
      } else if (charge && !project.productionBudgetConfirmed) {
        blocked = '生产预算未授权，历史预算仅保留估价口径，请先明确设置日/月额度'
      } else if (charge && (charge.maxUsd == null || !Number.isFinite(charge.maxUsd) || charge.maxUsd <= 0)) {
        blocked = '供应商未提供可核验的费用上限，暂停付费执行'
      } else if (charge && tool.status !== 'implemented') {
        blocked = '工具尚未接入可核验的付费执行'
      } else if (charge && (sku?.budgetDailyUsd === 0 || account?.dailyBudgetUsd === 0)) {
        blocked = 'SKU 或账号的生产预算为 0，禁止新付费操作'
      } else if (charge && hasUnreconciledProductionCost(this.store, project.id)) {
        blocked = '有未知费用或未折算的生产成本，须先对账'
      }
      if (blocked) return this.finalize(input, { allowed: false, requiresApproval: false, reason: blocked })
    }

    // Estimates still provide planning warnings for historical projects.
    const scopes: BudgetScopeResult[] = []
    const reserved = (dimensions: { accountTrackId?: string; skuId?: string } = {}): number =>
      charge ? pendingProductionUsd(this.store, { projectId: input.projectId, ...dimensions }) : 0
    const projectReservations = reserved()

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
      const spent = this.store.getMonthlySpend({ projectId: project.id }) + projectReservations
      scopes.push({
        label: `项目月度(${project.name})`,
        period: 'monthly',
        spentUsd: spent,
        limitUsd: project.budgetMonthlyUsd,
        utilizationPct: ((spent + estimatedCost) / project.budgetMonthlyUsd) * 100
      })
    }

    if (sku && sku.budgetDailyUsd > 0) {
      const spent = this.store.getDailySpend({ projectId: input.projectId, skuId: sku.id })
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
      })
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
        reason: `生产预算余额不足（${maxScope.label}，已发生和预占合计 $${maxScope.spentUsd.toFixed(2)}，本次上限 $${estimatedCost.toFixed(2)}）`,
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
