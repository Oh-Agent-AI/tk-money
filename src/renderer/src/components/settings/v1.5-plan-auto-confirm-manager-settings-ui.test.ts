/**
 * V1.5 计划自动确认 §3 E5：设置页里 autoConfirmPlan 开关随 AUTO_POLICY_KEYS 自动出现。
 *
 * - 草稿里含这个键（缺省视为 false，宿主读取才会补默认 true）；
 * - 开关出现（label 与 impact 文本都在渲染结果里），默认开启；
 * - 切换后保存的 patch 含 policy.autoConfirmPlan，且未切换的键不出现在 patch 里；
 * - 其它文案不把「计划必须先由你确认」当事实陈述。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagerSettingsState,
  ManagerSettingsUpdateInput,
  ManagerSettingsView
} from '@shared/manager-contracts'
import { defaultCostAuthorization } from '@shared/cost-authorization'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { managerDraftFromSettings } from '@renderer/lib/manager-settings-helpers'
import { ManagerSettingsSection } from './ManagerSettingsSection'

function settings(overrides: Partial<ManagerSettingsState> = {}): ManagerSettingsState {
  return {
    enabled: false,
    policy: {
      autoDispatchApprovedTasks: false,
      autoReprioritizePendingTasks: false,
      autoReviewInternalDeliveries: false,
      autoRecoverFailedTasks: false,
      maxRecoveryAttempts: 0,
      maxAdditionalTasks: 0,
      autoTeamMemberLifecycle: false,
      autoConfirmPlan: false
    },
    revision: 0,
    updatedAt: '',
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

function seedStore(overrides: Partial<ManagerSettingsView> = {}): ManagerSettingsView {
  const current = view(overrides)
  const data = {
    projectId: 'p1',
    view: current,
    managerDraft: managerDraftFromSettings(current.settings),
    managerConflict: null,
    managerError: null,
    managerNotice: null,
    manualEvents: current.needsManualEvents,
    eventsError: null,
    eventNotice: null,
    runtimeError: null,
    runtimeProbing: false
  }
  // SSR（renderToStaticMarkup）下 zustand 读的是 getInitialState() 的服务器快照；
  // 仅测试里把初始快照同步成夹具，真实浏览器渲染走 getState()。
  Object.assign(useManagerSettingsStore.getInitialState(), data)
  useManagerSettingsStore.setState(data)
  return current
}

function installWindow() {
  const state = { view: view() }
  const manager = {
    getSettings: vi.fn(async (): Promise<ManagerSettingsView> => state.view),
    updateSettings: vi.fn(async (input: ManagerSettingsUpdateInput): Promise<ManagerSettingsView> => {
      state.view = view({
        settings: {
          ...settings(),
          ...input.patch,
          policy: { ...settings().policy, ...(input.patch.policy ?? {}) },
          revision: input.expectedRevision + 1
        },
        revision: input.expectedRevision + 1,
        lastModifiedBy: 'ceo'
      })
      return state.view
    })
  }
  vi.stubGlobal('window', { ade: { manager } })
  return manager
}

afterEach(() => {
  useManagerSettingsStore.getState().reset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('E5 autoConfirmPlan 界面开关', () => {
  it('草稿里含这个键；服务器缺省（旧快照 undefined）按 false 起草，宿主默认开启时为 true', () => {
    const legacy = view()
    legacy.settings.policy = { ...legacy.settings.policy, autoConfirmPlan: undefined } as ManagerSettingsState['policy']
    const draft = managerDraftFromSettings(legacy.settings)
    expect(draft.policy.autoConfirmPlan).toBe(false)

    const opened = view({ settings: settings({ policy: { ...settings().policy, autoConfirmPlan: true } }) })
    expect(managerDraftFromSettings(opened.settings).policy.autoConfirmPlan).toBe(true)
  })

  it('开关随 AUTO_POLICY_KEYS 自动出现：testid、label 与 impact 文本都在渲染结果里，默认开启', () => {
    seedStore({
      settings: settings({ enabled: true, policy: { ...settings().policy, autoConfirmPlan: true } })
    })
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-policy-autoConfirmPlan"')
    expect(html).toContain('允许 Manager 自动确认计划')
    // 影响说明以「默认开启。」开头，写明立即执行与目标例外
    expect(html).toContain('默认开启。管家提交的计划立即确认并开始执行；带新周期目标的计划仍等你确认。')
  })

  it('切换后保存的 patch 含 policy.autoConfirmPlan；未切换的键不出现在 patch 里', async () => {
    const manager = installWindow()
    seedStore()
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoConfirmPlan: !draft.policy.autoConfirmPlan }
    }))
    const ok = await useManagerSettingsStore.getState().saveManager()
    expect(ok).toBe(true)
    expect(manager.updateSettings).toHaveBeenCalledWith({
      projectId: 'p1',
      expectedRevision: 0,
      patch: { policy: { autoConfirmPlan: true } }
    })

    // 反向：只改别的键时，patch 不带 autoConfirmPlan
    seedStore({ revision: 1, settings: settings({ revision: 1 }) })
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoDispatchApprovedTasks: true }
    }))
    expect(await useManagerSettingsStore.getState().saveManager()).toBe(true)
    expect(manager.updateSettings).toHaveBeenLastCalledWith({
      projectId: 'p1',
      expectedRevision: 1,
      patch: { policy: { autoDispatchApprovedTasks: true } }
    })
  })

  it('启用说明与其它文案不把「计划必须先由你确认」当事实陈述', async () => {
    const { MANAGER_ENABLE_META, MANAGER_MODE_DETAIL, MANAGER_POLICY_META } = await import(
      '@renderer/lib/manager-settings-helpers'
    )
    expect(MANAGER_POLICY_META.autoConfirmPlan.impact).toContain('默认开启。')
    for (const text of [MANAGER_ENABLE_META.impact, MANAGER_MODE_DETAIL.enabled]) {
      expect(text).not.toContain('计划必须先由你确认')
      expect(text).not.toContain('计划需要先由你确认')
    }
  })
})
