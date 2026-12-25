import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ManagerManualEventView,
  ManagerRuntimeBindingView,
  ManagerSettingsState,
  ManagerSettingsView
} from '@shared/manager-contracts'
import { unconfirmedCostAuthorization } from '@shared/cost-authorization'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { managerDraftFromSettings } from '@renderer/lib/manager-settings-helpers'
import { ManagerSettingsSection } from './ManagerSettingsSection'
import { ManagerRuntimeSection } from './ManagerRuntimeSection'
import { ManagerEventsSection } from './ManagerEventsSection'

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

afterEach(() => {
  useManagerSettingsStore.getState().reset()
})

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

describe('Manager 设置区渲染（SSR）', () => {
  it('展示启用开关、全部自动动作（含自动组队）、两个上限；0 显示为不可自动增加与授权摘要', () => {
    seedStore()
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-settings-section"')
    expect(html).toContain('data-testid="manager-enabled"')
    for (const key of [
      'autoDispatchApprovedTasks',
      'autoReprioritizePendingTasks',
      'autoReviewInternalDeliveries',
      'autoRecoverFailedTasks',
      'autoTeamMemberLifecycle'
    ]) {
      expect(html).toContain(`data-testid="manager-policy-${key}"`)
    }
    expect(html).toContain('data-testid="manager-max-recovery"')
    expect(html).toContain('data-testid="manager-max-additional"')
    expect(html).toContain('value="0"')
    expect(html).toContain('不可自动增加')
    expect(html).toContain('未授权任何自动动作')
    expect(html).toContain('尚未修改')
    expect(html).toContain('设置版本 v0')
    expect(html).toContain('保存前影响预览')
    expect(html).toContain('Worker 的生产预算')
    expect(html).toContain('data-testid="manager-save"')
    expect(html).toContain('data-testid="manager-revoke"')
    expect(html).toContain('data-testid="bot-pause-button"')
    expect(html).toContain('暂停自动动作')
  })

  it('保存前影响预览列出草稿的每项变化与预算影响；冲突时展示服务器最新与草稿差异', () => {
    const current = seedStore()
    const state = useManagerSettingsStore.getState()
    state.updateManagerDraft((draft) => ({
      ...draft,
      enabled: true,
      policy: { ...draft.policy, autoDispatchApprovedTasks: true },
      maxRecoveryAttempts: '3'
    }))
    Object.assign(useManagerSettingsStore.getInitialState(), {
      managerDraft: useManagerSettingsStore.getState().managerDraft
    })
    let html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-impact-preview"')
    expect(html).toContain('自动派发已批准任务')
    expect(html).toContain('最多 3')
    expect(html).toContain('仅限已确认计划中')
    expect(html).toContain('Worker 的生产预算')
    expect(html).not.toContain('尚未修改：改动并保存后才会写入并记录审计。')
    expect(html).toContain('data-testid="manager-discard"')

    useManagerSettingsStore.setState({
      managerConflict: { ...current.settings, revision: 1, enabled: true },
      managerError: '设置已被其他窗口修改，请刷新后重试（预期版本 0，当前版本 1）'
    })
    Object.assign(useManagerSettingsStore.getInitialState(), {
      managerConflict: useManagerSettingsStore.getState().managerConflict,
      managerError: useManagerSettingsStore.getState().managerError
    })
    html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-conflict"')
    expect(html).toContain('设置已被其他窗口修改，请刷新后重试')
    expect(html).toContain('data-testid="manager-conflict-resave"')
    expect(html).toContain('data-testid="manager-conflict-discard"')
    expect(html).toContain('服务器最新版本 v')
  })

  it('暂停时用现有 resume 动作入口，不显示暂停按钮', () => {
    seedStore({ settings: settings({ enabled: true }), revision: 1 })
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: true }))
    expect(html).toContain('已暂停：不领取新事件、不执行自动动作')
    expect(html).not.toContain('data-testid="bot-pause-button"')
  })
})

describe('运行环境区与待人工恢复事件区渲染（SSR）', () => {
  it('运行环境展示 Manager/Worker 绑定、探测结果与时间、最近真实调用', () => {
    const bindingView: ManagerRuntimeBindingView = {
      binding: {
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5',
        mediaRuntimeId: null,
        enableAiMediaGen: false,
        scope: 'project',
        updatedAt: '2026-12-16T00:00:00.000Z'
      },
      probe: {
        id: 'cli_codex',
        label: 'Codex CLI (codex)',
        category: 'brain',
        available: true,
        version: '1.2.3',
        resolvedPath: 'C:/bin/codex.exe',
        supportsNativeVideo: false,
        supportsStructuredSchema: true,
        supportsMediaGen: false,
        supportsCancel: true,
        authStatus: 'ready',
        note: '可用',
        lastRealRun: { ok: true, at: '2026-12-16T01:00:00.000Z', error: null }
      },
      probedAt: '2026-12-16T02:00:00.000Z',
      lastRealRun: { ok: true, at: '2026-12-16T01:00:00.000Z', error: null }
    }
    seedStore({
      runtimeBindings: [bindingView],
      runtimes: [bindingView.probe!],
      runtimesProbedAt: '2026-12-16T02:00:00.000Z'
    })
    const html = renderToStaticMarkup(createElement(ManagerRuntimeSection))
    expect(html).toContain('data-testid="manager-runtime-section"')
    expect(html).toContain('Manager · 总控 Coordinator')
    expect(html).toContain('Codex')
    expect(html).toContain('模型 gpt-5')
    expect(html).toContain('已安装')
    expect(html).toContain('鉴权就绪')
    expect(html).toContain('探测时间')
    expect(html).toContain('最近一次真实调用：成功')
    expect(html).toContain('data-testid="runtime-redetect"')
    expect(html).toContain('重新探测运行环境')
  })

  it('待人工恢复事件展示次数、最近失败原因、下一步与恢复/前往费用授权操作', () => {
    const event: ManagerManualEventView = {
      eventId: 'ev-cost-1',
      type: 'task_failed',
      ref: 'task-9',
      attemptCount: 3,
      maxAttempts: 3,
      lastError: 'MANAGER_COST_NOT_AUTHORIZED: 调用被宿主拒绝：[COST_CAP_ZERO] 额外支出上限为零',
      occurredAt: '2026-12-16T00:00:00.000Z',
      receivedAt: '2026-12-16T00:01:00.000Z',
      nextAttemptAt: null,
      latestAttemptAt: '2026-12-16T00:04:00.000Z'
    }
    seedStore({ needsManualEvents: [event] })
    const html = renderToStaticMarkup(createElement(ManagerEventsSection))
    expect(html).toContain('data-testid="manager-events-section"')
    expect(html).toContain('data-testid="manual-event-ev-cost-1"')
    expect(html).toContain('自动尝试 3 / 3 次')
    expect(html).toContain('COST_CAP_ZERO')
    expect(html).toContain('data-testid="manual-event-retry-ev-cost-1"')
    expect(html).toContain('恢复并重试')
    expect(html).toContain('data-testid="manual-event-go-cost-ev-cost-1"')
    expect(html).toContain('前往费用授权')

    seedStore({ needsManualEvents: [] })
    const empty = renderToStaticMarkup(createElement(ManagerEventsSection))
    expect(empty).toContain('暂无待人工恢复的 Manager 事件')
  })
})
