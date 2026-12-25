/**
 * V1.5 管家任务级运行控制 §3 E4：界面里 autoReassignTasks / autoCancelTasks 两个开关
 * 随 AUTO_POLICY_KEYS 自动出现，并随草稿、保存的 patch 与「撤销授权」走。
 *
 * - 草稿里含这两个键（缺省视为 false）；
 * - 开关出现（testid、label 与 impact 文本都在渲染结果里）；
 * - 切换后保存的 patch 只含改动的键；
 * - 撤销授权把全部自动动作开关（含这两个新键）一并关掉。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagerSettingsPatch,
  ManagerSettingsState,
  ManagerSettingsUpdateInput,
  ManagerSettingsView,
  ManagerPolicy
} from '@shared/manager-contracts'
import { defaultCostAuthorization } from '@shared/cost-authorization'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import {
  AUTO_POLICY_KEYS,
  MANAGER_ENABLE_META,
  managerDraftFromSettings
} from '@renderer/lib/manager-settings-helpers'
import { ManagerSettingsSection } from './ManagerSettingsSection'

function policy(overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return {
    autoDispatchApprovedTasks: false,
    autoReprioritizePendingTasks: false,
    autoReviewInternalDeliveries: false,
    autoRecoverFailedTasks: false,
    maxRecoveryAttempts: 0,
    maxAdditionalTasks: 0,
    autoTeamMemberLifecycle: false,
    autoConfirmPlan: false,
    autoReassignTasks: false,
    autoCancelTasks: false,
    ...overrides
  }
}

function settings(overrides: Partial<ManagerSettingsState> = {}): ManagerSettingsState {
  return {
    enabled: false,
    policy: policy(),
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

describe('E4 任务级改派 / 取消的界面开关（V1.5 任务控制 §3.E4）', () => {
  it('草稿里含这两个键；服务器缺省（旧快照 undefined）按 false 起草', () => {
    const legacy = view()
    legacy.settings.policy = {
      ...legacy.settings.policy,
      autoReassignTasks: undefined,
      autoCancelTasks: undefined
    } as ManagerSettingsState['policy']
    const draft = managerDraftFromSettings(legacy.settings)
    expect(draft.policy.autoReassignTasks).toBe(false)
    expect(draft.policy.autoCancelTasks).toBe(false)

    const opened = view({
      settings: settings({ policy: policy({ autoReassignTasks: true, autoCancelTasks: true }) })
    })
    const openedDraft = managerDraftFromSettings(opened.settings)
    expect(openedDraft.policy.autoReassignTasks).toBe(true)
    expect(openedDraft.policy.autoCancelTasks).toBe(true)
  })

  it('两个开关随 AUTO_POLICY_KEYS 自动出现：testid、label 与 impact 文本都在渲染结果里', () => {
    expect(AUTO_POLICY_KEYS).toContain('autoReassignTasks')
    expect(AUTO_POLICY_KEYS).toContain('autoCancelTasks')
    seedStore()
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-policy-autoReassignTasks"')
    expect(html).toContain('data-testid="manager-policy-autoCancelTasks"')
    expect(html).toContain('允许 Manager 改派任务')
    expect(html).toContain('允许 Manager 取消任务')
    expect(html).toContain('先登记改派、再停止原执行')
    expect(html).toContain('停止未确认时任务进入「需要你处理」')
    expect(html).toContain('取消必需质检或发布类任务时会在回复里标出')
  })

  it('切换后保存的 patch 只含改动的键', async () => {
    const manager = installWindow()
    seedStore()
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoReassignTasks: true, autoCancelTasks: true }
    }))
    const ok = await useManagerSettingsStore.getState().saveManager()
    expect(ok).toBe(true)
    expect(manager.updateSettings).toHaveBeenCalledWith({
      projectId: 'p1',
      expectedRevision: 0,
      patch: { policy: { autoReassignTasks: true, autoCancelTasks: true } }
    })

    // 反向：只改别的键时，patch 不带这两个新键
    seedStore({ revision: 1, settings: settings({ revision: 1 }) })
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoDispatchApprovedTasks: true }
    }))
    expect(await useManagerSettingsStore.getState().saveManager()).toBe(true)
    const lastPatch: ManagerSettingsPatch | undefined =
      manager.updateSettings.mock.lastCall?.[0]?.patch
    expect(lastPatch).toEqual({ policy: { autoDispatchApprovedTasks: true } })
  })

  it('「撤销授权」把全部自动动作开关（含这两个新键）一并关掉', async () => {
    const manager = installWindow()
    seedStore({
      settings: settings({ policy: policy({ autoReassignTasks: true, autoCancelTasks: true }) })
    })
    await useManagerSettingsStore.getState().load('p1')
    const ok = await useManagerSettingsStore.getState().revokeManagerAuthorizations()
    expect(ok).toBe(true)
    const lastPatch: ManagerSettingsPatch | undefined = manager.updateSettings.mock.lastCall?.[0]?.patch
    expect(lastPatch?.policy).toBeTruthy()
    for (const key of AUTO_POLICY_KEYS) {
      expect(lastPatch!.policy![key]).toBe(false)
    }
    expect(lastPatch!.policy!.autoReassignTasks).toBe(false)
    expect(lastPatch!.policy!.autoCancelTasks).toBe(false)
  })

  it('E5 启用说明列出改派与取消，且不删已有动作', () => {
    const impact = MANAGER_ENABLE_META.impact
    // 已有项不删
    for (const existing of ['派发', '重排', '复审', '恢复', '组队']) {
      expect(impact).toContain(existing)
    }
    // 本包加在末尾的两个动作
    expect(impact).toContain('改派任务')
    expect(impact).toContain('取消任务')
  })
})
