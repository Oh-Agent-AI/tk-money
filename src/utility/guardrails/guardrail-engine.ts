import type {
  GuardrailCheckInput,
  GuardrailDecision,
  ToolSpec
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'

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

    // 3. 3-level daily + project monthly budget circuit breaker (Project daily/monthly, SKU, Account)
    const estimatedCost = input.estimatedCostUsd ?? tool.estimatedCostUsd ?? 0
    const scopes: BudgetScopeResult[] = []

    const project = this.store.getProject(input.projectId)
    if (project && project.budgetDailyUsd > 0) {
      const spent = this.store.getDailySpend({ projectId: project.id })
      scopes.push({
        label: `项目(${project.name})`,
        period: 'daily',
        spentUsd: spent,
        limitUsd: project.budgetDailyUsd,
        utilizationPct: ((spent + estimatedCost) / project.budgetDailyUsd) * 100
      })
    }

    if (project && project.budgetMonthlyUsd > 0) {
      const spent = this.store.getMonthlySpend({ projectId: project.id })
      scopes.push({
        label: `项目月度(${project.name})`,
        period: 'monthly',
        spentUsd: spent,
        limitUsd: project.budgetMonthlyUsd,
        utilizationPct: ((spent + estimatedCost) / project.budgetMonthlyUsd) * 100
      })
    }

    if (input.skuId) {
      const sku = this.store.getSku(input.skuId)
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
    if (isPaidCall && maxScope && maxScope.utilizationPct >= 100) {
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
        ...extraMeta
      })
    })

    return decision
  }
}
