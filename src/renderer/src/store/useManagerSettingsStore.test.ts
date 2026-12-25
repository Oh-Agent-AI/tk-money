import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagerEventRetryInput,
  ManagerEventRetryResult,
  ManagerManualEventView,
  ManagerSettingsState,
  ManagerSettingsUpdateInput,
  ManagerSettingsView
} from '@shared/manager-contracts'
import type { CostAuthorization } from '@shared/cost-authorization'
import { defaultCostAuthorization } from '@shared/cost-authorization'
import { useAdeStore } from './useAdeStore'
import { useManagerSettingsStore } from './useManagerSettingsStore'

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

function manualEvent(overrides: Partial<ManagerManualEventView> = {}): ManagerManualEventView {
  return {
    eventId: 'ev-1',
    type: 'task_failed',
    ref: 'task-1',
    attemptCount: 3,
    maxAttempts: 3,
    lastError: '模型调用失败：额度用完',
    occurredAt: '2026-12-16T00:00:00.000Z',
    receivedAt: '2026-12-16T00:00:00.000Z',
    nextAttemptAt: null,
    latestAttemptAt: '2026-12-16T00:02:00.000Z',
    ...overrides
  }
}

function installWindow(initialView: ManagerSettingsView) {
  const state = { view: initialView }
  const manager = {
    getSettings: vi.fn(async (): Promise<ManagerSettingsView> => state.view),
    updateSettings: vi.fn(async (input: ManagerSettingsUpdateInput): Promise<ManagerSettingsView> => {
      void input
      return state.view
    }),
    listManualEvents: vi.fn(async (): Promise<ManagerManualEventView[]> => state.view.needsManualEvents),
    retryEvent: vi.fn(async (input: ManagerEventRetryInput): Promise<ManagerEventRetryResult> => ({
      retried: true,
      eventId: input.eventId,
      drainStatus: 'processed',
      error: null,
      remainingPending: 0
    }))
  }
  const projects = {
    getCostAuthorization: vi.fn(async (): Promise<CostAuthorization> => state.view.costAuthorization),
    confirmCostAuthorization: vi.fn(async (input: unknown): Promise<CostAuthorization> => {
      void input
      return state.view.costAuthorization
    }),
    revokeCostAuthorization: vi.fn(async (): Promise<CostAuthorization> => state.view.costAuthorization)
  }
  const runtimes = {
    detect: vi.fn(async () => [] as unknown[])
  }
  vi.stubGlobal('window', { ade: { manager, projects, runtimes } })
  return { state, manager, projects, runtimes }
}

let api: ReturnType<typeof installWindow>

beforeEach(() => {
  useManagerSettingsStore.getState().reset()
  useAdeStore.setState({ selectedProjectId: null, projects: [] })
})

afterEach(() => {
  useManagerSettingsStore.getState().reset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useManagerSettingsStore：Manager 设置保存与冲突', () => {
  it('load 读取快照和草稿；saveManager 带 expectedRevision 只发送变化字段并更新版本摘要', async () => {
    const initial = view({
      settings: settings({ enabled: false, revision: 2, updatedAt: '2026-12-16T01:00:00.000Z' }),
      revision: 2,
      updatedAt: '2026-12-16T01:00:00.000Z',
      lastModifiedBy: 'ceo'
    })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    let state = useManagerSettingsStore.getState()
    expect(state.view).toEqual(initial)
    expect(state.managerDraft).toMatchObject({ enabled: false, maxRecoveryAttempts: '0' })
    expect(state.loading).toBe(false)

    state.updateManagerDraft((draft) => ({
      ...draft,
      enabled: true,
      policy: { ...draft.policy, autoDispatchApprovedTasks: true },
      maxRecoveryAttempts: '2',
      maxAdditionalTasks: '5'
    }))
    expect(useManagerSettingsStore.getState().isManagerDirty()).toBe(true)

    const updated = view({
      settings: settings({
        enabled: true,
        revision: 3,
        updatedAt: '2026-12-16T02:00:00.000Z',
        policy: {
          autoDispatchApprovedTasks: true,
          autoReprioritizePendingTasks: false,
          autoReviewInternalDeliveries: false,
          autoRecoverFailedTasks: false,
          maxRecoveryAttempts: 2,
          maxAdditionalTasks: 5
        }
      }),
      revision: 3,
      updatedAt: '2026-12-16T02:00:00.000Z',
      lastModifiedBy: 'ceo'
    })
    api.manager.updateSettings.mockResolvedValueOnce(updated)
    const ok = await useManagerSettingsStore.getState().saveManager()
    expect(ok).toBe(true)
    expect(api.manager.updateSettings).toHaveBeenCalledWith({
      projectId: 'p1',
      expectedRevision: 2,
      patch: {
        enabled: true,
        policy: { autoDispatchApprovedTasks: true, maxRecoveryAttempts: 2, maxAdditionalTasks: 5 }
      }
    })
    state = useManagerSettingsStore.getState()
    expect(state.view).toEqual(updated)
    expect(state.managerDraft?.enabled).toBe(true)
    expect(state.managerNotice).toContain('版本 v3')
    expect(state.managerNotice).toContain('ceo')
    expect(state.managerError).toBeNull()
    expect(state.isManagerDirty()).toBe(false)
  })

  it('旧 revision 冲突：保留草稿并读回最新快照，展示差异后可基于新版本重新保存', async () => {
    const initial = view({
      settings: settings({ enabled: true, revision: 1, updatedAt: '2026-12-16T01:00:00.000Z' }),
      revision: 1,
      updatedAt: '2026-12-16T01:00:00.000Z'
    })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      enabled: false,
      maxAdditionalTasks: '4'
    }))
    const latest = view({
      settings: settings({
        enabled: true,
        revision: 2,
        updatedAt: '2026-12-16T03:00:00.000Z',
        policy: {
          ...settings().policy,
          autoReviewInternalDeliveries: true
        }
      }),
      revision: 2,
      updatedAt: '2026-12-16T03:00:00.000Z',
      lastModifiedBy: 'other-window'
    })
    api.manager.updateSettings.mockRejectedValueOnce(
      new Error('设置已被其他窗口修改，请刷新后重试（预期版本 1，当前版本 2）')
    )
    api.manager.getSettings.mockResolvedValueOnce(latest)

    const ok = await useManagerSettingsStore.getState().saveManager()
    expect(ok).toBe(false)
    let state = useManagerSettingsStore.getState()
    expect(state.managerError).toContain('设置已被其他窗口修改，请刷新后重试')
    expect(state.managerDraft).toMatchObject({ enabled: false, maxAdditionalTasks: '4' })
    expect(state.view).toEqual(latest)
    expect(state.managerConflict).toEqual(latest.settings)
    expect(state.managerSaving).toBe(false)

    const fixed = view({
      ...latest,
      settings: {
        ...latest.settings,
        enabled: false,
        revision: 3,
        policy: { ...latest.settings.policy, autoReviewInternalDeliveries: false, maxAdditionalTasks: 4 }
      },
      revision: 3,
      updatedAt: '2026-12-16T04:00:00.000Z',
      lastModifiedBy: 'ceo'
    })
    api.manager.updateSettings.mockResolvedValueOnce(fixed)
    const retried = await useManagerSettingsStore.getState().saveManager()
    expect(retried).toBe(true)
    expect(api.manager.updateSettings).toHaveBeenLastCalledWith({
      projectId: 'p1',
      expectedRevision: 2,
      patch: { enabled: false, policy: { autoReviewInternalDeliveries: false, maxAdditionalTasks: 4 } }
    })
    state = useManagerSettingsStore.getState()
    expect(state.managerConflict).toBeNull()
    expect(state.view?.revision).toBe(3)
    expect(state.managerDraft?.enabled).toBe(false)
    expect(state.managerNotice).toContain('版本 v3')
  })

  it('撤销自动管理权限走同一版本检查，把全部自动动作开关（含自动组队）关闭', async () => {
    const initial = view({
      settings: settings({
        enabled: true,
        revision: 1,
        policy: { ...settings().policy, autoDispatchApprovedTasks: true, autoRecoverFailedTasks: true }
      }),
      revision: 1
    })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    const revoked = view({
      settings: settings({ enabled: true, revision: 2 }),
      revision: 2,
      updatedAt: '2026-12-16T05:00:00.000Z',
      lastModifiedBy: 'ceo'
    })
    api.manager.updateSettings.mockResolvedValueOnce(revoked)
    const ok = await useManagerSettingsStore.getState().revokeManagerAuthorizations()
    expect(ok).toBe(true)
    expect(api.manager.updateSettings).toHaveBeenCalledWith({
      projectId: 'p1',
      expectedRevision: 1,
      patch: {
        policy: {
          autoDispatchApprovedTasks: false,
          autoReprioritizePendingTasks: false,
          autoReviewInternalDeliveries: false,
          autoRecoverFailedTasks: false,
          autoTeamMemberLifecycle: false,
          autoConfirmPlan: false,
          autoReassignTasks: false,
          autoCancelTasks: false,
          autoWriteMemory: false
        }
      }
    })
    expect(useManagerSettingsStore.getState().managerNotice).toContain('已撤销自动管理权限')
    expect(useManagerSettingsStore.getState().view?.settings.policy).toMatchObject({
      autoDispatchApprovedTasks: false,
      autoRecoverFailedTasks: false
    })
  })
})

describe('useManagerSettingsStore：费用草稿、刷新隔离与冲突', () => {
  it('免费需明确确认；宿主校验失败原文显示且保留草稿；成功后摘要与基准更新', async () => {
    api = installWindow(view())
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex']
    }))
    expect(await useManagerSettingsStore.getState().saveCost()).toBe(false)
    expect(useManagerSettingsStore.getState().costError).toContain('免费模式需要明确确认')
    expect(api.projects.confirmCostAuthorization).not.toHaveBeenCalled()

    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      billingMode: 'pay_as_you_go',
      extraSpendCapUsd: '5',
      perCallCapUsd: ''
    }))
    const hostMessage = '按量付费需要可信的单次调用上限及其依据（外部强制额度，或单次用量 × 单价）'
    api.projects.confirmCostAuthorization.mockRejectedValueOnce(new Error(hostMessage))
    expect(await useManagerSettingsStore.getState().saveCost()).toBe(false)
    let state = useManagerSettingsStore.getState()
    expect(state.costError).toBe(hostMessage)
    expect(state.costDraft).toMatchObject({
      billingMode: 'pay_as_you_go',
      extraSpendCapUsd: '5',
      perCallCapUsd: ''
    })
    expect(api.projects.confirmCostAuthorization).toHaveBeenLastCalledWith({
      projectId: 'p1',
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      currency: 'USD'
    })

    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      perCallCapUsd: '3',
      perCallCapEvidenceRef: '外部强制额度'
    }))
    const active = auth({
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      perCallCap: { amountUsd: 3, evidenceRef: '外部强制额度' },
      authorizationId: 'costauth_2',
      updatedAt: '2026-12-16T06:00:00.000Z'
    })
    api.projects.confirmCostAuthorization.mockResolvedValueOnce(active)
    api.manager.getSettings.mockResolvedValueOnce(
      view({
        costAuthorization: active,
        costSpend: { committedUsd: 0, reservedUsd: 0, settledUsd: 0, expiredCount: 0, subscriptionCallsToday: 0 }
      })
    )
    const ok = await useManagerSettingsStore.getState().saveCost()
    expect(ok).toBe(true)
    state = useManagerSettingsStore.getState()
    expect(state.view?.costAuthorization).toEqual(active)
    expect(state.costNotice).toContain('已生效')
    expect(state.costNotice).toContain('costauth_2')
    expect(state.costError).toBeNull()
    expect(state.costDraft).toMatchObject({ billingMode: 'pay_as_you_go', perCallCapUsd: '3' })
    expect(state.isCostDirty()).toBe(false)
    expect(state.costBaseAuthorizationId).toBe('costauth_2')
  })

  it('后台刷新只更新服务器快照与事件，不覆盖 Manager 与费用草稿', async () => {
    const initial = view({ revision: 0 })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({ ...draft, enabled: true }))
    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      billingMode: 'subscription',
      subscriptionSource: 'Pro 订阅',
      subscriptionDailyCallLimit: '8'
    }))
    const event = manualEvent()
    const refreshed = view({
      settings: settings({
        enabled: false,
        revision: 1,
        updatedAt: '2026-12-16T07:00:00.000Z',
        policy: { ...settings().policy, autoReviewInternalDeliveries: true }
      }),
      revision: 1,
      updatedAt: '2026-12-16T07:00:00.000Z',
      lastModifiedBy: 'other-window',
      costAuthorization: auth(),
      needsManualEvents: [event]
    })
    api.manager.getSettings.mockResolvedValueOnce(refreshed)
    await useManagerSettingsStore.getState().refresh('p1')
    let state = useManagerSettingsStore.getState()
    expect(state.view).toEqual(refreshed)
    expect(state.managerDraft).toMatchObject({ enabled: true })
    expect(state.costDraft).toMatchObject({
      billingMode: 'subscription',
      subscriptionSource: 'Pro 订阅',
      subscriptionDailyCallLimit: '8'
    })
    expect(state.managerConflict).toBeNull()
    expect(state.manualEvents).toEqual([event])

    const nextEvent = manualEvent({ eventId: 'ev-2', lastError: '仍待人工' })
    api.manager.listManualEvents.mockResolvedValueOnce([nextEvent])
    await useManagerSettingsStore.getState().refreshManualEvents('p1')
    state = useManagerSettingsStore.getState()
    expect(state.manualEvents).toEqual([nextEvent])
    expect(state.costDraft?.subscriptionSource).toBe('Pro 订阅')
    expect(state.managerDraft?.enabled).toBe(true)
    expect(state.view).toBe(refreshed)
    expect(api.manager.getSettings).toHaveBeenCalledTimes(2)
  })

  it('另一窗口撤销费用授权：保存先检测冲突且不调用确认；草稿保留，可显式覆盖', async () => {
    const active = auth({ authorizationId: 'costauth_1', updatedAt: '2026-12-16T01:00:00.000Z' })
    const initial = view({ costAuthorization: active })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      billingMode: 'subscription',
      subscriptionSource: 'Pro 订阅'
    }))
    const revoked = auth({
      status: 'revoked',
      revokedAt: '2026-12-16T02:00:00.000Z',
      updatedAt: '2026-12-16T02:00:00.000Z'
    })
    const latestView = view({ ...initial, costAuthorization: revoked })
    api.projects.getCostAuthorization.mockResolvedValueOnce(revoked)
    api.manager.getSettings.mockResolvedValueOnce(latestView)
    expect(await useManagerSettingsStore.getState().saveCost()).toBe(false)
    expect(api.projects.confirmCostAuthorization).not.toHaveBeenCalled()
    let state = useManagerSettingsStore.getState()
    expect(state.costConflict?.latest.status).toBe('revoked')
    expect(state.costConflict?.message).toContain('撤销')
    expect(state.costDraft?.subscriptionSource).toBe('Pro 订阅')
    expect(state.view?.costAuthorization.status).toBe('revoked')
    expect(state.costSaving).toBe(false)

    const renewed = auth({
      billingMode: 'subscription',
      subscription: { source: 'Pro 订阅', dailyCallLimit: null },
      authorizationId: 'costauth_2',
      updatedAt: '2026-12-16T03:00:00.000Z'
    })
    api.projects.confirmCostAuthorization.mockResolvedValueOnce(renewed)
    api.manager.getSettings.mockResolvedValueOnce(view({ costAuthorization: renewed }))
    expect(await useManagerSettingsStore.getState().saveCost({ force: true })).toBe(true)
    expect(api.projects.confirmCostAuthorization).toHaveBeenCalledWith({
      projectId: 'p1',
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0,
      currency: 'USD',
      subscriptionSource: 'Pro 订阅',
      subscriptionDailyCallLimit: null
    })
    state = useManagerSettingsStore.getState()
    expect(state.costConflict).toBeNull()
    expect(state.view?.costAuthorization.status).toBe('active')
    expect(state.costDraft?.subscriptionSource).toBe('Pro 订阅')
  })

  it('运行时探测失败仍保留旧授权并可撤销', async () => {
    const active = auth()
    api = installWindow(view({ costAuthorization: active }))
    await useManagerSettingsStore.getState().load('p1')
    api.runtimes.detect.mockRejectedValueOnce(new Error('探测进程失败'))
    await useManagerSettingsStore.getState().probeRuntimes()
    let state = useManagerSettingsStore.getState()
    expect(state.runtimeError).toContain('探测进程失败')
    expect(state.view?.costAuthorization).toEqual(active)
    expect(state.runtimeProbing).toBe(false)

    const revoked = auth({
      status: 'revoked',
      revokedAt: '2026-12-16T02:00:00.000Z',
      updatedAt: '2026-12-16T02:00:00.000Z'
    })
    api.projects.revokeCostAuthorization.mockResolvedValueOnce(revoked)
    api.manager.getSettings.mockResolvedValueOnce(view({ costAuthorization: revoked }))
    const ok = await useManagerSettingsStore.getState().revokeCost()
    expect(ok).toBe(true)
    state = useManagerSettingsStore.getState()
    expect(state.view?.costAuthorization.status).toBe('revoked')
    expect(state.costNotice).toContain('已撤销费用授权')
    expect(state.costDraft?.billingMode).toBe('free')
    expect(state.costDraft?.freeConfirmed).toBe(false)
  })

  it('人工恢复事件只刷新事件区并依回执给出结果，不把列表消失当成功', async () => {
    const event = manualEvent()
    api = installWindow(view({ needsManualEvents: [event] }))
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      billingMode: 'free',
      freeConfirmed: true,
      allowedRuntimeIds: ['cli_codex']
    }))
    api.manager.retryEvent.mockResolvedValueOnce({
      retried: true,
      eventId: 'ev-1',
      drainStatus: 'failed',
      error: null,
      remainingPending: 1
    })
    api.manager.listManualEvents.mockResolvedValueOnce([event])
    expect(await useManagerSettingsStore.getState().retryManualEvent('ev-1')).toBe(true)
    let state = useManagerSettingsStore.getState()
    expect(state.eventNotice).toContain('本次处理仍失败')
    expect(state.eventsError).toBeNull()
    expect(state.costDraft?.freeConfirmed).toBe(true)
    expect(state.retryingEventId).toBeNull()
    expect(state.manualEvents).toEqual([event])

    api.manager.retryEvent.mockResolvedValueOnce({
      retried: false,
      eventId: 'ev-1',
      drainStatus: null,
      error: '事件不存在、不属于当前项目，或不在待人工恢复状态',
      remainingPending: 0
    })
    api.manager.listManualEvents.mockResolvedValueOnce([])
    expect(await useManagerSettingsStore.getState().retryManualEvent('ev-1')).toBe(false)
    state = useManagerSettingsStore.getState()
    expect(state.eventsError).toContain('不在待人工恢复状态')
    expect(state.costDraft?.freeConfirmed).toBe(true)
  })
})

describe('切换项目守卫', () => {
  it('有未保存草稿时 selectProject 停下并弹出保存/放弃/返回，丢弃后才真正切换', async () => {
    const initial = view({ settings: settings({ enabled: true, revision: 1 }), revision: 1 })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    useAdeStore.setState({ selectedProjectId: 'p1', projects: [] })
    expect(useManagerSettingsStore.getState().requestProjectSwitch('p1', 'p2')).toBe(false)

    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({ ...draft, enabled: false }))
    expect(useManagerSettingsStore.getState().hasUnsavedDraft()).toBe(true)
    await useAdeStore.getState().selectProject('p2')
    expect(useAdeStore.getState().selectedProjectId).toBe('p1')
    expect(useManagerSettingsStore.getState().pendingProjectSwitch).toEqual({ from: 'p1', to: 'p2' })

    useManagerSettingsStore.getState().cancelProjectSwitch()
    expect(useManagerSettingsStore.getState().pendingProjectSwitch).toBeNull()
    expect(useManagerSettingsStore.getState().managerDraft?.enabled).toBe(false)

    await useAdeStore.getState().selectProject('p2')
    useManagerSettingsStore.getState().clearAfterSwitch()
    const cleared = useManagerSettingsStore.getState()
    expect(cleared.projectId).toBeNull()
    expect(cleared.pendingProjectSwitch).toBeNull()
    expect(cleared.managerDraft).toBeNull()
    expect(cleared.view).toBeNull()
  })

  it('saveDraftsForSwitch 先保存 Manager 设置再保存费用授权；两项都成功后清空草稿', async () => {
    const initial = view({ settings: settings({ enabled: false, revision: 0 }), revision: 0 })
    api = installWindow(initial)
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({ ...draft, enabled: true }))
    useManagerSettingsStore.getState().updateCostDraft((draft) => ({
      ...draft,
      allowedRuntimeIds: ['cli_codex'],
      freeConfirmed: true
    }))
    expect(useManagerSettingsStore.getState().requestProjectSwitch('p1', 'p2')).toBe(true)
    const afterManager = view({
      settings: settings({ enabled: true, revision: 1, updatedAt: '2026-12-16T01:00:00.000Z' }),
      revision: 1,
      updatedAt: '2026-12-16T01:00:00.000Z',
      lastModifiedBy: 'ceo'
    })
    const activeFree = auth({
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      authorizationId: 'costauth_switch',
      updatedAt: '2026-12-16T02:00:00.000Z'
    })
    api.manager.updateSettings.mockResolvedValueOnce(afterManager)
    api.projects.getCostAuthorization.mockResolvedValueOnce(initial.costAuthorization)
    api.projects.confirmCostAuthorization.mockResolvedValueOnce(activeFree)
    api.manager.getSettings.mockResolvedValueOnce(view({ ...afterManager, costAuthorization: activeFree }))

    expect(await useManagerSettingsStore.getState().saveDraftsForSwitch()).toBe(true)
    expect(api.manager.updateSettings).toHaveBeenCalledTimes(1)
    expect(api.projects.confirmCostAuthorization).toHaveBeenCalledTimes(1)
    const state = useManagerSettingsStore.getState()
    expect(state.isManagerDirty()).toBe(false)
    expect(state.isCostDirty()).toBe(false)
    expect(state.view?.costAuthorization.status).toBe('active')
    expect(state.pendingProjectSwitch).toEqual({ from: 'p1', to: 'p2' })
    expect(state.managerError).toBeNull()
    expect(state.costError).toBeNull()
  })
})
