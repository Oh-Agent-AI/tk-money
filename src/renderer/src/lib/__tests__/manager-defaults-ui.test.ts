/**
 * V1.5 Manager 能力默认解锁 §3 界面用例（A2 / E1 / E2 / E3）。
 *
 * 夹具按「默认项目」的服务端快照形状构造（enabled=true、六开关全开、上限 3/20），
 * 不需要任何「开启 Manager」的步骤；显式关闭的对照各留一条。
 * E4（宿主核对说明逐字钉死）在 src/utility/__tests__/v1.5-manager-defaults.test.ts：
 * 常量定义在 utility 侧，renderer 的 tsconfig 范围不含 src/utility，不在界面用例里重复一份字符串。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagerSettingsState, ManagerSettingsView } from '@shared/manager-contracts'
import { unconfirmedCostAuthorization } from '@shared/cost-authorization'
import {
  AUTO_POLICY_KEYS,
  MANAGER_ENABLE_META,
  MANAGER_LIMIT_META,
  MANAGER_MODE_DETAIL,
  MANAGER_POLICY_META,
  buildManagerSettingsPatch,
  deriveManagerMode,
  describeManagerDraftChanges,
  effectiveMaxConcurrentTaskRuns,
  formatManagerConcurrency,
  isManagerDraftDirty,
  managerBudgetImpactText,
  managerDraftFromSettings
} from '../manager-settings-helpers'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { ManagerSettingsSection } from '@renderer/components/settings/ManagerSettingsSection'

/** 默认项目的设置快照形状（db/manager-policy.ts defaultSettings() 的读出形状） */
function defaultSnapshot(overrides: Partial<ManagerSettingsState> = {}): ManagerSettingsState {
  return {
    enabled: true,
    policy: {
      autoDispatchApprovedTasks: true,
      autoReprioritizePendingTasks: true,
      autoReviewInternalDeliveries: true,
      autoRecoverFailedTasks: true,
      maxRecoveryAttempts: 3,
      maxAdditionalTasks: 20,
      autoTeamMemberLifecycle: true,
      autoConfirmPlan: true,
      autoReassignTasks: true,
      autoCancelTasks: true,
      autoWriteMemory: true,
      maxConcurrentTaskRuns: 2
    },
    revision: 0,
    updatedAt: '',
    ...overrides
  }
}

function explicitOffSnapshot(): ManagerSettingsState {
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
      autoConfirmPlan: false,
      autoReassignTasks: false,
      autoCancelTasks: false,
      autoWriteMemory: false
    },
    revision: 2,
    updatedAt: '2026-12-25T00:00:00.000Z'
  }
}

function view(settings: ManagerSettingsState): ManagerSettingsView {
  return {
    projectId: 'p1',
    settings,
    revision: settings.revision,
    updatedAt: settings.updatedAt,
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
    needsManualEvents: []
  }
}

function seedStore(current: ManagerSettingsView): void {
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
  // SSR（renderToStaticMarkup）下 zustand 读 getInitialState() 的服务器快照
  Object.assign(useManagerSettingsStore.getInitialState(), data)
  useManagerSettingsStore.setState(data)
}

afterEach(() => {
  useManagerSettingsStore.getState().reset()
})

describe('A2 默认项目草稿不产生写入', () => {
  it('默认快照起草后 enabled 为 true、patch 为空、不脏', () => {
    const settings = defaultSnapshot()
    const draft = managerDraftFromSettings(settings)
    expect(draft.enabled).toBe(true)
    for (const key of AUTO_POLICY_KEYS) {
      expect(draft.policy[key]).toBe(true)
    }
    expect(draft.maxRecoveryAttempts).toBe('3')
    expect(draft.maxAdditionalTasks).toBe('20')
    expect(draft.maxConcurrentTaskRuns).toBe('2')
    expect(buildManagerSettingsPatch(settings, draft)).toEqual({})
    expect(isManagerDraftDirty(settings, draft)).toBe(false)
  })
})

describe('E1 文案与新默认一致', () => {
  it('启用说明与各开关的 impact 都以「默认开启」开头，不再有「逐项授权」式表述', () => {
    expect(MANAGER_ENABLE_META.impact).toContain('默认开启。')
    expect(MANAGER_ENABLE_META.impact).toContain('可在下方逐项关闭')
    expect(MANAGER_ENABLE_META.impact).not.toContain('仍需逐项授权')
    expect(MANAGER_ENABLE_META.impact).toContain('永远不会自动执行')
    for (const key of AUTO_POLICY_KEYS) {
      expect(MANAGER_POLICY_META[key].impact).toContain('默认开启。')
    }
    expect(MANAGER_POLICY_META.autoTeamMemberLifecycle.impact).not.toMatch(/^开启后/)
    expect(MANAGER_POLICY_META.autoTeamMemberLifecycle.impact).toContain('关闭后由你手动增员')
    expect(MANAGER_MODE_DETAIL.enabled).toContain('自动动作默认开启，可逐项关闭')
    expect(MANAGER_MODE_DETAIL.enabled).not.toContain('每项自动动作仍需单独开关')
  })

  it('预算影响说明仍然强调费用门禁逐次核验（不变量文案保留）', () => {
    const text = managerBudgetImpactText(unconfirmedCostAuthorization('p1'))
    expect(text).toContain('费用门禁')
    expect(text).toContain('待确认')
  })
})

describe('E2 deriveManagerMode', () => {
  it('默认项目未改动的设置是 enabled；显式关闭 / 全关 / 暂停的对照不变', () => {
    expect(deriveManagerMode(defaultSnapshot(), false)).toBe('enabled')
    expect(deriveManagerMode(null, false)).toBe('disabled')
    expect(deriveManagerMode(explicitOffSnapshot(), false)).toBe('disabled')
    const revoked = defaultSnapshot({
      policy: {
        autoDispatchApprovedTasks: false,
        autoReprioritizePendingTasks: false,
        autoReviewInternalDeliveries: false,
        autoRecoverFailedTasks: false,
        maxRecoveryAttempts: 0,
        maxAdditionalTasks: 0,
        autoTeamMemberLifecycle: false
      }
    })
    expect(deriveManagerMode(revoked, false)).toBe('revoked')
    expect(deriveManagerMode(defaultSnapshot(), true)).toBe('paused')
  })
})

describe('E3 设置视图', () => {
  it('默认项目全部开关显示为开、上限 3 与 20；未改动时没有可保存差异（保存按钮禁用、预览提示尚未修改）', () => {
    seedStore(view(defaultSnapshot()))
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    // 启用与五个开关的复选框都是勾选态（SSR 里 checked="" 出现在 testid 与 class 之后）
    expect(html).toContain('data-testid="manager-enabled"')
    for (const key of AUTO_POLICY_KEYS) {
      expect(html).toContain(`data-testid="manager-policy-${key}"`)
    }
    expect(html.split('checked=""').length - 1).toBeGreaterThanOrEqual(6)
    // 上限默认 3 与 20，并发上限默认 2
    expect(html).toContain('value="3"')
    expect(html).toContain('value="20"')
    expect(html).toContain('最多 3')
    expect(html).toContain('最多 20')
    expect(html).toContain('data-testid="manager-max-concurrent-runs"')
    expect(html).toContain('value="2"')
    expect(html).toContain('同时执行 2 个')
    expect(html).toContain('同时执行的正式任务数；1 表示逐个执行')
    // 未改动：没有可保存的差异
    expect(html).toContain('尚未修改：改动并保存后才会写入并记录审计')
    expect(html).toContain('data-testid="manager-save"')
  })

  it('关掉「启用 Manager」后，差异说明出现「开启 → 关闭」与 impact 文本', () => {
    seedStore(view(defaultSnapshot()))
    useManagerSettingsStore.getState().updateManagerDraft((draft) => ({ ...draft, enabled: false }))
    // SSR 快照同步最新草稿后再渲染
    Object.assign(useManagerSettingsStore.getInitialState(), {
      managerDraft: useManagerSettingsStore.getState().managerDraft
    })
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('开启</span> → 关闭')
    expect(html).toContain('默认开启。开启后，本项目的对话与后台事件走 Manager 回合')
    // 纯规则断言：差异行只有 enabled 一项
    const draft = useManagerSettingsStore.getState().managerDraft!
    const rows = describeManagerDraftChanges(defaultSnapshot(), draft)
    expect(rows.map((row) => row.field)).toEqual(['enabled'])
    expect(rows[0]).toMatchObject({ label: '启用 Manager', before: '开启', after: '关闭' })
  })
})

describe('F 并发上限（蜂群调度包 B）', () => {
  it('草稿缺键按产品默认 2 显示；改 1 才产生最小 patch（只含 maxConcurrentTaskRuns）', () => {
    const legacy = defaultSnapshot()
    delete (legacy.policy as Partial<typeof legacy.policy>).maxConcurrentTaskRuns
    const legacyDraft = managerDraftFromSettings(legacy)
    expect(legacyDraft.maxConcurrentTaskRuns).toBe('2')
    expect(buildManagerSettingsPatch(legacy, legacyDraft)).toEqual({})

    const settings = defaultSnapshot()
    const draft = { ...managerDraftFromSettings(settings), maxConcurrentTaskRuns: '1' }
    expect(buildManagerSettingsPatch(settings, draft)).toEqual({
      policy: { maxConcurrentTaskRuns: 1 }
    })
    expect(isManagerDraftDirty(settings, draft)).toBe(true)
    const rows = describeManagerDraftChanges(settings, draft)
    expect(rows.map((row) => row.field)).toEqual(['maxConcurrentTaskRuns'])
    expect(rows[0]).toMatchObject({
      label: MANAGER_LIMIT_META.maxConcurrentTaskRuns.label,
      before: '同时执行 2 个',
      after: '逐个执行'
    })
  })

  it('范围按边界处理：0 → 1、10 → 8、非有限数原样交给宿主拒绝；读取规则与宿主一致', () => {
    const settings = defaultSnapshot()
    const base = managerDraftFromSettings(settings)
    expect(buildManagerSettingsPatch(settings, { ...base, maxConcurrentTaskRuns: '0' })).toEqual({
      policy: { maxConcurrentTaskRuns: 1 }
    })
    expect(buildManagerSettingsPatch(settings, { ...base, maxConcurrentTaskRuns: '10' })).toEqual({
      policy: { maxConcurrentTaskRuns: 8 }
    })
    expect(buildManagerSettingsPatch(settings, { ...base, maxConcurrentTaskRuns: '2.9' })).toEqual({})
    expect(effectiveMaxConcurrentTaskRuns(undefined)).toBe(2)
    expect(effectiveMaxConcurrentTaskRuns(0)).toBe(1)
    expect(effectiveMaxConcurrentTaskRuns(10)).toBe(8)
    expect(effectiveMaxConcurrentTaskRuns(Number.NaN)).toBe(2)
    expect(formatManagerConcurrency('0')).toBe('按边界执行：逐个执行')
    expect(formatManagerConcurrency('10')).toBe('按边界执行：同时执行 8 个')
    expect(formatManagerConcurrency('3')).toBe('同时执行 3 个')
    expect(formatManagerConcurrency('abc')).toBe('无效输入「abc」')
    // 已保存快照为 8 时输入 10：按边界口径相同，不产生 patch
    const savedAtEight = defaultSnapshot({
      policy: { ...defaultSnapshot().policy, maxConcurrentTaskRuns: 8 }
    })
    expect(
      buildManagerSettingsPatch(savedAtEight, {
        ...managerDraftFromSettings(savedAtEight),
        maxConcurrentTaskRuns: '10'
      })
    ).toEqual({})
  })

  it('设置视图显示并发上限输入项与摘要', () => {
    seedStore(view(defaultSnapshot()))
    const html = renderToStaticMarkup(createElement(ManagerSettingsSection, { paused: false }))
    expect(html).toContain('data-testid="manager-max-concurrent-runs"')
    expect(html).toContain('data-testid="manager-max-concurrent-runs-hint"')
    expect(html).toContain('并发任务上限')
    expect(html).toContain('同时执行 2 个')
  })
})
