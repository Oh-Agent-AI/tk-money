import { describe, expect, it } from 'vitest'
import type { BotMessage, RuntimeInfo } from '@shared/contracts'
import type {
  ManagerRuntimeBindingView,
  ManagerSettingsState,
  ManagerSettingsView
} from '@shared/manager-contracts'
import type { CostAuthorization } from '@shared/cost-authorization'
import { defaultCostAuthorization, unconfirmedCostAuthorization } from '@shared/cost-authorization'
import {
  buildConfirmCostAuthorizationInput,
  buildCostRuntimeOptions,
  buildManagerSettingsPatch,
  costAuthorizationStatusLabel,
  costAuthorizationStatusDetail,
  costAuthorizationSummary,
  costDraftFromAuthorization,
  costSpendSummary,
  describeCostDraft,
  describeManagerDraftChanges,
  deriveManagerMode,
  findPendingResumeAction,
  formatManagerLimit,
  hasAutoManagerPermission,
  isCostDraftDirty,
  isCostRelatedManagerError,
  isManagerDraftDirty,
  managerBudgetImpactText,
  managerDraftFromSettings,
  parseManagerLimit,
  type CostAuthorizationDraft
} from '../manager-settings-helpers'

function settings(overrides: Partial<ManagerSettingsState> = {}): ManagerSettingsState {
  return {
    enabled: false,
    policy: {
      autoDispatchApprovedTasks: false,
      autoReprioritizePendingTasks: false,
      autoReviewInternalDeliveries: false,
      autoRecoverFailedTasks: false,
      maxRecoveryAttempts: 0,
      maxAdditionalTasks: 0
    },
    revision: 0,
    updatedAt: '',
    ...overrides
  }
}

function probe(id: RuntimeInfo['id'], available = true): RuntimeInfo {
  return {
    id,
    label: id,
    category: 'brain',
    available,
    version: available ? '1.0.0' : null,
    resolvedPath: available ? 'C:/bin/tool.exe' : null,
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: available ? 'ready' : 'unknown',
    note: available ? '可用' : '未安装',
    lastRealRun: null
  }
}

function auth(overrides: Partial<CostAuthorization> = {}): CostAuthorization {
  return {
    projectId: 'p1',
    status: 'active',
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0,
    currency: 'USD',
    perCallCap: null,
    subscription: null,
    authorizationId: 'costauth_1',
    origin: 'ceo',
    decidedAt: '2026-12-16T00:00:00.000Z',
    revokedAt: null,
    note: null,
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides
  }
}

function binding(
  role: ManagerRuntimeBindingView['binding']['agentRole'],
  runtimeId: RuntimeInfo['id'],
  probeValue: RuntimeInfo | null
): ManagerRuntimeBindingView {
  return {
    binding: {
      agentRole: role,
      runtimeId,
      modelOverride: null,
      mediaRuntimeId: null,
      enableAiMediaGen: false,
      scope: 'project',
      updatedAt: '2026-12-16T00:00:00.000Z'
    },
    probe: probeValue,
    probedAt: probeValue ? '2026-12-16T00:00:00.000Z' : '',
    lastRealRun: null
  }
}

function view(overrides: Partial<ManagerSettingsView> = {}): ManagerSettingsView {
  return {
    projectId: 'p1',
    settings: settings(),
    revision: 0,
    updatedAt: '',
    lastModifiedBy: null,
    costAuthorization: defaultCostAuthorization('p1'),
    costSpend: {
      committedUsd: 0,
      reservedUsd: 0,
      settledUsd: 0,
      expiredCount: 0,
      subscriptionCallsToday: 0
    },
    runtimeBindings: [],
    runtimes: [],
    runtimesProbedAt: '',
    needsManualEvents: [],
    ...overrides
  }
}

const FULL_DRAFT: CostAuthorizationDraft = {
  billingMode: 'free',
  allowedRuntimeIds: ['cli_codex'],
  freeConfirmed: true,
  extraSpendCapUsd: '5',
  perCallCapUsd: '3',
  perCallCapEvidenceRef: '硬性上限依据',
  subscriptionSource: 'ChatGPT Plus',
  subscriptionDailyCallLimit: '12',
  note: '  hello  '
}

describe('Manager 模式与草稿差异', () => {
  it('当前模式：未启用 / 已启用 / 已暂停 / 已撤销（撤销=启用但自动动作全关）', () => {
    expect(deriveManagerMode(null, false)).toBe('disabled')
    expect(deriveManagerMode(settings({ enabled: false }), true)).toBe('disabled')
    expect(deriveManagerMode(settings({ enabled: true }), false)).toBe('revoked')
    expect(deriveManagerMode(settings({ enabled: true }), true)).toBe('paused')
    const enabled = settings({
      enabled: true,
      policy: { ...settings().policy, autoDispatchApprovedTasks: true }
    })
    expect(deriveManagerMode(enabled, false)).toBe('enabled')
    expect(deriveManagerMode(enabled, true)).toBe('paused')
    expect(hasAutoManagerPermission(settings().policy)).toBe(false)
    expect(hasAutoManagerPermission(enabled.policy)).toBe(true)
  })

  it('保存前只发送变化的字段，上限 0 与正数都能读回，0 显示为不可自动增加', () => {
    const server = settings({ enabled: true, revision: 4 })
    const base = managerDraftFromSettings(server)
    expect(buildManagerSettingsPatch(server, base)).toEqual({})
    expect(isManagerDraftDirty(server, base)).toBe(false)
    expect(formatManagerLimit(parseManagerLimit('0'))).toBe('不可自动增加')
    expect(formatManagerLimit(parseManagerLimit(''))).toBe('不可自动增加')
    expect(parseManagerLimit('7')).toBe(7)
    expect(formatManagerLimit('7')).toBe('最多 7')
    expect(formatManagerLimit('abc')).toContain('无效输入')

    const edited = {
      ...base,
      policy: { ...base.policy, autoDispatchApprovedTasks: true },
      maxAdditionalTasks: '5'
    }
    expect(buildManagerSettingsPatch(server, edited)).toEqual({
      policy: { autoDispatchApprovedTasks: true, maxAdditionalTasks: 5 }
    })
    expect(isManagerDraftDirty(server, edited)).toBe(true)
    // 仅数字文本格式不同（"00" 与 0）不算修改
    expect(buildManagerSettingsPatch(server, { ...base, maxAdditionalTasks: '00' })).toEqual({})
    expect(
      buildManagerSettingsPatch(
        { ...server, policy: { ...server.policy, maxAdditionalTasks: 5 } },
        { ...base, maxAdditionalTasks: '05' }
      )
    ).toEqual({})
    // 非法值原样发送，由宿主 zod 拒绝
    expect(buildManagerSettingsPatch(server, { ...base, maxRecoveryAttempts: '1.5' })).toEqual({
      policy: { maxRecoveryAttempts: 1.5 }
    })
  })

  it('保存前影响预览列出权限范围与预算影响', () => {
    const server = settings()
    const draft = {
      ...managerDraftFromSettings(server),
      enabled: true,
      policy: { ...managerDraftFromSettings(server).policy, autoReviewInternalDeliveries: true },
      maxRecoveryAttempts: '2'
    }
    const rows = describeManagerDraftChanges(server, draft)
    expect(rows.map((row) => row.field)).toEqual([
      'enabled',
      'autoReviewInternalDeliveries',
      'maxRecoveryAttempts'
    ])
    expect(rows[0]).toMatchObject({ label: '启用 Manager', before: '关闭', after: '开启' })
    expect(rows[1]!.impact).toContain('对外发布仍需单独审批')
    expect(rows[2]).toMatchObject({ before: '不可自动增加', after: '最多 2' })
    const budget = managerBudgetImpactText(auth())
    expect(budget).toContain('费用门禁')
    expect(budget).toContain('Worker')
    expect(managerBudgetImpactText(unconfirmedCostAuthorization('p1'))).toContain('待确认')
  })
})

describe('费用授权草稿：三分支字段与草稿保留', () => {
  it('从服务器授权恢复草稿，三种状态都保留各自已有字段', () => {
    const unconfirmed = costDraftFromAuthorization(unconfirmedCostAuthorization('p1'))
    expect(unconfirmed).toMatchObject({ billingMode: 'free', freeConfirmed: false, allowedRuntimeIds: [] })

    const free = costDraftFromAuthorization(auth())
    expect(free).toMatchObject({ billingMode: 'free', freeConfirmed: true, allowedRuntimeIds: ['cli_codex'] })

    const payg = costDraftFromAuthorization(
      auth({
        billingMode: 'pay_as_you_go',
        extraSpendCapUsd: 10,
        perCallCap: { amountUsd: 3, evidenceRef: '外部硬上限' }
      })
    )
    expect(payg).toMatchObject({
      billingMode: 'pay_as_you_go',
      freeConfirmed: false,
      extraSpendCapUsd: '10',
      perCallCapUsd: '3',
      perCallCapEvidenceRef: '外部硬上限'
    })

    const subscription = costDraftFromAuthorization(
      auth({
        billingMode: 'subscription',
        subscription: { source: 'Pro 订阅', dailyCallLimit: 20 }
      })
    )
    expect(subscription).toMatchObject({
      billingMode: 'subscription',
      subscriptionSource: 'Pro 订阅',
      subscriptionDailyCallLimit: '20'
    })
    expect(
      costDraftFromAuthorization(
        auth({ billingMode: 'subscription', subscription: { source: 'Pro 订阅', dailyCallLimit: null } })
      ).subscriptionDailyCallLimit
    ).toBe('')

    const revoked = costDraftFromAuthorization(
      auth({ status: 'revoked', billingMode: 'pay_as_you_go', revokedAt: '2026-12-16T01:00:00.000Z' })
    )
    expect(revoked.billingMode).toBe('pay_as_you_go')
    expect(revoked.freeConfirmed).toBe(false)
  })

  it('切换计费模式保留其它输入；脏检查以草稿基准为准', () => {
    const base = costDraftFromAuthorization(auth())
    expect(isCostDraftDirty(base, base)).toBe(false)
    const switched: CostAuthorizationDraft = {
      ...base,
      billingMode: 'pay_as_you_go',
      extraSpendCapUsd: '5',
      perCallCapUsd: '3',
      perCallCapEvidenceRef: '依据'
    }
    expect(isCostDraftDirty(switched, base)).toBe(true)
    // 切到订阅再切回来，按量付费输入仍在
    const subscription: CostAuthorizationDraft = {
      ...switched,
      billingMode: 'subscription',
      subscriptionSource: 'Pro 订阅',
      subscriptionDailyCallLimit: '8'
    }
    const back: CostAuthorizationDraft = { ...subscription, billingMode: 'pay_as_you_go' }
    expect(back.extraSpendCapUsd).toBe('5')
    expect(back.perCallCapEvidenceRef).toBe('依据')
    // 运行时勾选顺序不影响脏检查
    const a: CostAuthorizationDraft = { ...base, allowedRuntimeIds: ['cli_codex', 'cli_claude'] }
    const b: CostAuthorizationDraft = { ...base, allowedRuntimeIds: ['cli_claude', 'cli_codex'] }
    expect(isCostDraftDirty(a, b)).toBe(false)
  })

  it('提交只发送当前计费模式有效的字段', () => {
    const free = buildConfirmCostAuthorizationInput('p1', FULL_DRAFT)
    expect(free).toEqual({
      projectId: 'p1',
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0,
      currency: 'USD',
      note: 'hello'
    })
    expect('perCallCapUsd' in free).toBe(false)
    expect('perCallCapEvidenceRef' in free).toBe(false)
    expect('subscriptionSource' in free).toBe(false)
    expect('subscriptionDailyCallLimit' in free).toBe(false)

    const subscription = buildConfirmCostAuthorizationInput('p1', {
      ...FULL_DRAFT,
      billingMode: 'subscription'
    })
    expect(subscription).toEqual({
      projectId: 'p1',
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0,
      currency: 'USD',
      subscriptionSource: 'ChatGPT Plus',
      subscriptionDailyCallLimit: 12,
      note: 'hello'
    })
    expect('perCallCapUsd' in subscription).toBe(false)
    expect('perCallCapEvidenceRef' in subscription).toBe(false)
    // 留空 = null（不按次数限制）；0 原样提交给宿主
    expect(
      buildConfirmCostAuthorizationInput('p1', {
        ...FULL_DRAFT,
        billingMode: 'subscription',
        subscriptionDailyCallLimit: ''
      }).subscriptionDailyCallLimit
    ).toBeNull()
    expect(
      buildConfirmCostAuthorizationInput('p1', {
        ...FULL_DRAFT,
        billingMode: 'subscription',
        subscriptionDailyCallLimit: '0'
      }).subscriptionDailyCallLimit
    ).toBe(0)
    // 订阅缺来源时保持缺失，由宿主返回错误文本
    expect(
      'subscriptionSource' in
        buildConfirmCostAuthorizationInput('p1', {
          ...FULL_DRAFT,
          billingMode: 'subscription',
          subscriptionSource: '   '
        })
    ).toBe(false)

    const payg = buildConfirmCostAuthorizationInput('p1', {
      ...FULL_DRAFT,
      billingMode: 'pay_as_you_go'
    })
    expect(payg).toEqual({
      projectId: 'p1',
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      currency: 'USD',
      perCallCapUsd: 3,
      perCallCapEvidenceRef: '硬性上限依据',
      note: 'hello'
    })
    expect('subscriptionSource' in payg).toBe(false)
    expect('subscriptionDailyCallLimit' in payg).toBe(false)
    const missing = buildConfirmCostAuthorizationInput('p1', {
      ...FULL_DRAFT,
      billingMode: 'pay_as_you_go',
      perCallCapUsd: '',
      perCallCapEvidenceRef: ' ',
      extraSpendCapUsd: ''
    })
    expect('perCallCapUsd' in missing).toBe(false)
    expect('perCallCapEvidenceRef' in missing).toBe(false)
    expect(Number.isNaN(missing.extraSpendCapUsd)).toBe(true)
  })

  it('运行时选项包含探测到的、绑定的、已授权但当前离线和草稿里勾选的', () => {
    const runtimeView = view({
      runtimes: [probe('cli_codex')],
      runtimeBindings: [
        binding('coordinator', 'cli_codex', probe('cli_codex')),
        binding('research', 'cli_claude', null)
      ],
      costAuthorization: auth({ allowedRuntimeIds: ['cli_codex', 'cli_gemini'] })
    })
    const options = buildCostRuntimeOptions(
      runtimeView,
      { ...FULL_DRAFT, allowedRuntimeIds: ['cli_codex', 'cli_dsh'] }
    )
    expect(options.map((option) => option.id)).toEqual([
      'cli_codex',
      'cli_claude',
      'cli_gemini',
      'cli_dsh'
    ])
    expect(options.find((option) => option.id === 'cli_codex')).toMatchObject({
      label: 'Codex',
      authorized: true,
      probe: { id: 'cli_codex' }
    })
    expect(options.find((option) => option.id === 'cli_codex')?.boundRoles).toEqual(['coordinator'])
    expect(options.find((option) => option.id === 'cli_gemini')).toMatchObject({
      authorized: true,
      probe: null
    })
    expect(options.find((option) => option.id === 'cli_claude')?.boundRoles).toEqual(['research'])
  })

  it('费用占用摘要：按量付费才有剩余金额；订阅看当日调用数；待对账来自过期预占', () => {
    const payg = costSpendSummary(
      auth({ billingMode: 'pay_as_you_go', extraSpendCapUsd: 10 }),
      { committedUsd: 4, reservedUsd: 3, settledUsd: 1, expiredCount: 2, subscriptionCallsToday: 0 }
    )
    expect(payg.remainingUsd).toBe(6)
    expect(payg.expiredCount).toBe(2)
    expect(
      costSpendSummary(auth(), {
        committedUsd: 4,
        reservedUsd: 3,
        settledUsd: 1,
        expiredCount: 0,
        subscriptionCallsToday: 0
      }).remainingUsd
    ).toBeNull()
    const sub = costSpendSummary(
      auth({ billingMode: 'subscription', subscription: { source: 'Pro', dailyCallLimit: 2 } }),
      { committedUsd: 0, reservedUsd: 0, settledUsd: 0, expiredCount: 0, subscriptionCallsToday: 1 }
    )
    expect(sub.subscriptionRemainingCalls).toBe(1)
    expect(sub.remainingUsd).toBeNull()
    const unlimited = costSpendSummary(
      auth({ billingMode: 'subscription', subscription: { source: 'Pro', dailyCallLimit: null } }),
      { committedUsd: 0, reservedUsd: 0, settledUsd: 0, expiredCount: 0, subscriptionCallsToday: 99 }
    )
    expect(unlimited.subscriptionRemainingCalls).toBeNull()
  })

  it('服务器授权摘要区分三种状态与计费方式字段；草稿摘要用于冲突对比', () => {
    expect(costAuthorizationSummary(unconfirmedCostAuthorization('p1')).map((i) => i.value)).toContain('待确认')
    const free = costAuthorizationSummary(auth())
    expect(free.map((item) => item.label)).toEqual(
      expect.arrayContaining(['状态', '计费方式', '允许的运行时', '免费确认', '授权 ID'])
    )
    expect(free.find((item) => item.label === '状态')?.value).toBe('已生效')
    const payg = costAuthorizationSummary(
      auth({
        billingMode: 'pay_as_you_go',
        extraSpendCapUsd: 10,
        perCallCap: { amountUsd: 3, evidenceRef: '硬上限' }
      })
    )
    expect(payg.find((item) => item.label === '单次调用上限')?.value).toBe('$3.00')
    expect(payg.find((item) => item.label === '单次上限依据')?.value).toBe('硬上限')
    const sub = costAuthorizationSummary(
      auth({ billingMode: 'subscription', subscription: { source: 'Pro 订阅', dailyCallLimit: null } })
    )
    expect(sub.find((item) => item.label === '每日调用上限')?.value).toContain('不按次数限制')
    const revoked = costAuthorizationSummary(
      auth({ status: 'revoked', revokedAt: '2026-12-16T01:00:00.000Z' })
    )
    expect(revoked.find((item) => item.label === '状态')?.value).toBe('已撤销')
    expect(revoked.some((item) => item.label === '撤销时间')).toBe(true)
    expect(describeCostDraft(FULL_DRAFT).find((item) => item.label === '计费方式')?.value).toBe('免费')
  })
})

describe('V1.5 费用默认放开：默认授权的界面文案', () => {
  it('F1/F4 默认授权显示「默认授权」、状态详情是规格 §2.5 原文，不再出现「待确认」口径', () => {
    const def = defaultCostAuthorization('p1')
    expect(costAuthorizationStatusLabel(def)).toBe('默认授权')
    expect(costAuthorizationStatusDetail(def)).toBe(
      '当前使用默认授权：所有已绑定的运行时都可以发起调用，按订阅方式记账（实际费用保持未知，不按次数限制，不设金额上限）。' +
      '要改成按量付费并设上限，在下方确认；要停用，点撤销。'
    )
    const impact = managerBudgetImpactText(def)
    expect(impact).toContain('当前费用授权：默认授权（不设金额上限）')
    expect(impact).toContain('每次调用仍逐次经过费用门禁')
    expect(impact).not.toContain('未确认计费方式时不会发出')
    const summary = costAuthorizationSummary(def)
    expect(summary.find((item) => item.label === '状态')?.value).toBe('默认授权')
    expect(summary.find((item) => item.label === '授权 ID')?.value).toBe('default:p1')
    expect(summary.find((item) => item.label === '授权性质')?.value).toBe('默认授权，费用保持未知')
    expect(summary.some((item) => String(item.value).includes('待确认'))).toBe(false)
  })

  it('F2 默认授权的草稿：订阅方式、额度来源为默认值、每日上限为空，草稿不脏不强制保存', () => {
    const def = defaultCostAuthorization('p1')
    const draft = costDraftFromAuthorization(def)
    expect(draft).toMatchObject({
      billingMode: 'subscription',
      subscriptionSource: '默认授权：跟随运行时自带的账号额度',
      subscriptionDailyCallLimit: '',
      freeConfirmed: false
    })
    expect(isCostDraftDirty(draft, costDraftFromAuthorization(def))).toBe(false)
  })

  it('F5 已撤销与已明确确认的文案与改动前一致（对照）', () => {
    const revoked = auth({ status: 'revoked', revokedAt: '2026-12-16T01:00:00.000Z' })
    expect(costAuthorizationStatusLabel(revoked)).toBe('已撤销')
    expect(costAuthorizationStatusDetail(revoked)).toBe(
      '费用授权已撤销：此后不再发起新的自动化调用；已产生的预占与费用保留，仍需对账。需要继续时在下方重新确认。'
    )
    const confirmed = auth()
    expect(costAuthorizationStatusLabel(confirmed)).toBe('已生效')
    expect(costAuthorizationStatusDetail(confirmed)).toBe(
      '费用授权已生效：Manager 每次模型调用前仍会逐次核验授权、运行时、上限与对账状态。'
    )
    expect(managerBudgetImpactText(confirmed)).toContain('当前计费方式已生效：免费')
  })
})

describe('暂停/事件辅助', () => {
  it('只复用尚未操作的 resume 消息动作，取最近一条', () => {
    const message = (id: string, overrides: Partial<BotMessage> = {}): BotMessage => ({
      id,
      projectId: 'p1',
      role: 'bot',
      kind: 'text',
      text: id,
      plan: null,
      preFlight: [],
      actions: [],
      taskId: null,
      runId: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      actedAt: null,
      retrospectiveId: null,
      generatedBy: null,
      ...overrides
    })
    const resume = {
      id: 'resume-1',
      label: '恢复执行',
      recommended: true,
      type: 'resume' as const,
      taskId: null,
      approvalId: null
    }
    const older = message('m1', { actions: [resume] })
    const newer = message('m2', { actions: [{ ...resume, id: 'resume-2' }] })
    expect(findPendingResumeAction([older, newer], [])).toEqual({
      messageId: 'm2',
      action: { ...resume, id: 'resume-2' }
    })
    expect(findPendingResumeAction([older, newer], ['m2'])).toEqual({
      messageId: 'm1',
      action: resume
    })
    expect(findPendingResumeAction([message('m3', { actions: [resume], actedAt: 'x' })], [])).toBeNull()
    expect(findPendingResumeAction([message('m4')], [])).toBeNull()
  })

  it('费用相关失败按稳定错误码识别，不解析自然语言', () => {
    expect(isCostRelatedManagerError('MANAGER_COST_NOT_AUTHORIZED: 调用被宿主拒绝：[COST_BILLING_UNCONFIRMED] ...')).toBe(true)
    expect(isCostRelatedManagerError('... [COST_CAP_ZERO] ...')).toBe(true)
    expect(isCostRelatedManagerError('模型调用失败：登录失效')).toBe(false)
    expect(isCostRelatedManagerError(null)).toBe(false)
  })
})
