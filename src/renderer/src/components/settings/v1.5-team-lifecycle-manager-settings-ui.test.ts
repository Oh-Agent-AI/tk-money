/**
 * V1.5 管家组队能力可见化 §3 B6：界面里 autoTeamMemberLifecycle 开关随 AUTO_POLICY_KEYS 自动出现，
 * 并随草稿、保存前影响预览与保存的 patch 走。
 *
 * - 草稿里含这个键（缺省视为 false）；
 * - 开关出现（label 与 impact 文本都在渲染结果里）；
 * - 切换后保存的 patch 含 policy.autoTeamMemberLifecycle，且未切换的键不出现在 patch 里。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagerSettingsState,
  ManagerSettingsUpdateInput,
  ManagerSettingsView
} from '@shared/manager-contracts'
import { unconfirmedCostAuthorization } from '@shared/cost-authorization'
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
      autoTeamMemberLifecycle: false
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
    costAuthorization: unconfirmedCostAuthorization('p1'),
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

describe('B6 autoTeamMemberLifecycle 界面开关', () => {
  it('草稿里含这个键；服务器缺省（旧快照 undefined）按 false 起草', () => {
    const legacy = view()
    legacy.settings.policy = { ...legacy.settings.policy, autoTeamMemberLifecycle: undefined } as ManagerSettingsState['policy']
    const draft = managerDraftFromSettings(legacy.settings)
    expect(draft.policy.autoTeamMemberLifecycle).toBe(false)

    const opened = view({ settings: settings({ policy: { ...settings().policy, autoTeamMemberLifecycle: true } }) })
    expect(managerDraftFromSettings(opened.settings).policy.autoTeamMemberLifecycle).toBe(true)
  })

  it('开关随 AUTO_POLICY_KEYS 自动出现：testid、label 与 impact 文本都在渲染结果里', () => {
    seedStore()
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-policy-autoTeamMemberLifecycle"')
    expect(html).toContain('允许 Manager 自动组队')
    expect(html).toContain('team_member_invite')
    expect(html).toContain('team_member_deactivate')
    expect(html).toContain('不会自动启动推理、不分配浏览器')
  })

  it('切换后保存的 patch 含 policy.autoTeamMemberLifecycle；未切换的键不出现在 patch 里', async () => {
    const manager = installWindow()
    seedStore()
    await useManagerSettingsStore.getState().load('p1')
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoTeamMemberLifecycle: !draft.policy.autoTeamMemberLifecycle }
    }))
    const ok = await useManagerSettingsStore.getState().saveManager()
    expect(ok).toBe(true)
    expect(manager.updateSettings).toHaveBeenCalledWith({
      projectId: 'p1',
      expectedRevision: 0,
      patch: { policy: { autoTeamMemberLifecycle: true } }
    })

    // 反向：只改别的键时，patch 不带 autoTeamMemberLifecycle（重新播种回干净的 v1 快照）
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

  it('保存前影响预览给出这个键的差异行与 impact 说明', () => {
    seedStore()
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({
      ...draft,
      policy: { ...draft.policy, autoTeamMemberLifecycle: true }
    }))
    // SSR 快照要同步成最新草稿后再渲染
    Object.assign(useManagerSettingsStore.getInitialState(), {
      managerDraft: useManagerSettingsStore.getState().managerDraft
    })
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('保存前影响预览')
    expect(html).toContain('允许 Manager 自动组队')
    expect(html).toContain('关闭</span> → 开启')
  })
})
