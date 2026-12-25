import { create } from 'zustand'
import type {
  ManagerManualEventView,
  ManagerPolicy,
  ManagerSettingsPatch,
  ManagerSettingsState,
  ManagerSettingsView
} from '@shared/manager-contracts'
import type { CostAuthorization } from '@shared/cost-authorization'
import {
  AUTO_POLICY_KEYS,
  COST_AUTHORIZATION_STATUS_LABEL,
  COST_BILLING_MODE_LABEL,
  buildConfirmCostAuthorizationInput,
  buildManagerSettingsPatch,
  costDraftFromAuthorization,
  formatManagerTime,
  isCostDraftDirty,
  isManagerDraftDirty,
  managerDraftFromSettings,
  type CostAuthorizationDraft,
  type ManagerSettingsDraft
} from '../lib/manager-settings-helpers'

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface CostConflictState {
  latest: CostAuthorization
  message: string
}

interface ManagerSettingsStoreData {
  projectId: string | null
  view: ManagerSettingsView | null
  loading: boolean
  loadError: string | null

  managerDraft: ManagerSettingsDraft | null
  managerSaving: boolean
  managerError: string | null
  managerNotice: string | null
  /** 冲突时读回的最新服务器设置快照；界面用它和草稿做差异对比 */
  managerConflict: ManagerSettingsState | null

  costDraft: CostAuthorizationDraft | null
  /** 上次同步/保存的草稿基准；用来判断是否有未保存输入 */
  costBase: CostAuthorizationDraft | null
  costBaseAuthorizationId: string | null
  costBaseUpdatedAt: string | null
  costSaving: boolean
  costError: string | null
  costNotice: string | null
  costConflict: CostConflictState | null

  manualEvents: ManagerManualEventView[]
  eventsLoading: boolean
  eventsError: string | null
  retryingEventId: string | null
  eventNotice: string | null

  runtimeProbing: boolean
  runtimeError: string | null

  pendingProjectSwitch: { from: string; to: string } | null
}

interface ManagerSettingsStoreActions {
  openProject: (projectId: string) => Promise<void>
  load: (projectId: string) => Promise<void>
  refresh: (projectId: string) => Promise<void>
  refreshManualEvents: (projectId: string) => Promise<void>
  updateManagerDraft: (mutator: (draft: ManagerSettingsDraft) => ManagerSettingsDraft) => void
  discardManagerDraft: () => void
  saveManager: () => Promise<boolean>
  revokeManagerAuthorizations: () => Promise<boolean>
  /** 切换项目前保存所有未保存草稿（Manager 设置在前、费用授权在后）；任一失败返回 false */
  saveDraftsForSwitch: () => Promise<boolean>
  updateCostDraft: (mutator: (draft: CostAuthorizationDraft) => CostAuthorizationDraft) => void
  discardCostDraft: () => void
  saveCost: (options?: { force?: boolean }) => Promise<boolean>
  revokeCost: () => Promise<boolean>
  retryManualEvent: (eventId: string) => Promise<boolean>
  probeRuntimes: () => Promise<void>
  isManagerDirty: () => boolean
  isCostDirty: () => boolean
  hasUnsavedDraft: () => boolean
  /** 返回 true 表示已经弹出待确认的切换（调用方应停在当前项目） */
  requestProjectSwitch: (from: string, to: string) => boolean
  cancelProjectSwitch: () => void
  /** 保存/放弃完成后清空当前项目状态，再由调用方加载目标项目 */
  clearAfterSwitch: () => void
  reset: () => void
}

export type ManagerSettingsStore = ManagerSettingsStoreData & ManagerSettingsStoreActions

function emptyData(): ManagerSettingsStoreData {
  return {
    projectId: null,
    view: null,
    loading: false,
    loadError: null,
    managerDraft: null,
    managerSaving: false,
    managerError: null,
    managerNotice: null,
    managerConflict: null,
    costDraft: null,
    costBase: null,
    costBaseAuthorizationId: null,
    costBaseUpdatedAt: null,
    costSaving: false,
    costError: null,
    costNotice: null,
    costConflict: null,
    manualEvents: [],
    eventsLoading: false,
    eventsError: null,
    retryingEventId: null,
    eventNotice: null,
    runtimeProbing: false,
    runtimeError: null,
    pendingProjectSwitch: null
  }
}

let loadSeq = 0

export const useManagerSettingsStore = create<ManagerSettingsStore>((set, get) => {
  /**
   * 合并新的服务器快照：
   * - 有未保存草稿时只更新服务器快照，绝不覆盖用户输入（UX-07 的刷新隔离）；
   * - 草稿是干净的才跟随服务器更新到新基准；
   * - 只有显式 resetManager/resetCost 才强制重置对应草稿（例如保存成功后）。
   */
  const syncView = (
    view: ManagerSettingsView,
    options: { resetManager?: boolean; resetCost?: boolean } = {}
  ): void => {
    set((state) => {
      if (state.projectId !== view.projectId) return {}
      const previous = state.view
      const managerDirty =
        !options.resetManager && previous && state.managerDraft
          ? isManagerDraftDirty(previous.settings, state.managerDraft)
          : false
      const costDirty =
        !options.resetCost && state.costDraft && state.costBase
          ? isCostDraftDirty(state.costDraft, state.costBase)
          : false
      const next: Partial<ManagerSettingsStore> = {
        view,
        manualEvents: view.needsManualEvents,
        eventsLoading: false,
        loadError: null
      }
      if (!managerDirty) {
        next.managerDraft = managerDraftFromSettings(view.settings)
        next.managerConflict = null
      }
      if (!costDirty) {
        const base = costDraftFromAuthorization(view.costAuthorization)
        next.costDraft = base
        next.costBase = base
        next.costBaseAuthorizationId = view.costAuthorization.authorizationId
        next.costBaseUpdatedAt = view.costAuthorization.updatedAt
      }
      return next
    })
  }

  const saveManagerPatch = async (patch: ManagerSettingsPatch, successText?: string): Promise<boolean> => {
    const snapshot = get()
    const view = snapshot.view
    const projectId = snapshot.projectId
    if (!view || !projectId || snapshot.managerSaving) return false
    const baseRevision = view.revision
    set({ managerSaving: true, managerError: null, managerNotice: null })
    try {
      const updated = await window.ade.manager.updateSettings({
        projectId,
        expectedRevision: baseRevision,
        patch
      })
      if (get().projectId !== projectId) return false
      syncView(updated, { resetManager: true })
      set({
        managerSaving: false,
        managerConflict: null,
        managerNotice:
          `${successText ?? '已保存 Manager 设置'} · 版本 v${updated.revision}` +
          ` · 修改人 ${updated.lastModifiedBy ?? 'ceo'} · ${formatManagerTime(updated.updatedAt)}`
      })
      return true
    } catch (err) {
      if (get().projectId !== projectId) return false
      const message = errorMessage(err)
      let latest: ManagerSettingsView | null = null
      try {
        latest = await window.ade.manager.getSettings(projectId)
      } catch {
        latest = null
      }
      if (get().projectId !== projectId) return false
      if (latest) {
        // 只更新服务器快照与干净草稿；未保存的草稿保留，用于差异展示与刷新后重试。
        syncView(latest)
        set({
          managerConflict:
            latest.revision !== baseRevision || message.includes('设置已被其他窗口修改')
              ? latest.settings
              : null
        })
      }
      set({ managerSaving: false, managerError: message })
      return false
    }
  }

  return {
    ...emptyData(),

    isManagerDirty: () => {
      const state = get()
      return Boolean(state.view && state.managerDraft && isManagerDraftDirty(state.view.settings, state.managerDraft))
    },
    isCostDirty: () => {
      const state = get()
      return Boolean(state.costDraft && state.costBase && isCostDraftDirty(state.costDraft, state.costBase))
    },
    hasUnsavedDraft: () => get().isManagerDirty() || get().isCostDirty(),

    load: async (projectId) => {
      const seq = ++loadSeq
      set({
        ...emptyData(),
        projectId,
        loading: true,
        eventsLoading: true
      })
      try {
        const view = await window.ade.manager.getSettings(projectId)
        if (seq !== loadSeq || get().projectId !== projectId) return
        set({ loading: false })
        syncView(view)
        set({ loading: false })
      } catch (err) {
        if (seq !== loadSeq || get().projectId !== projectId) return
        set({ loading: false, eventsLoading: false, loadError: errorMessage(err) })
      }
    },

    openProject: async (projectId) => {
      const state = get()
      if (state.projectId === projectId && state.view) {
        await get().refresh(projectId)
        return
      }
      await get().load(projectId)
    },

    refresh: async (projectId) => {
      if (get().projectId !== projectId) return
      try {
        const view = await window.ade.manager.getSettings(projectId)
        if (get().projectId !== projectId) return
        syncView(view)
      } catch (err) {
        if (get().projectId === projectId) set({ loadError: errorMessage(err) })
      }
    },

    refreshManualEvents: async (projectId) => {
      if (get().projectId !== projectId) return
      set({ eventsLoading: true })
      try {
        // 只更新事件列表：不重拉设置，不触碰任何草稿或服务器快照。
        const events = await window.ade.manager.listManualEvents(projectId)
        if (get().projectId !== projectId) return
        set({ manualEvents: events, eventsLoading: false, eventsError: null })
      } catch (err) {
        if (get().projectId !== projectId) return
        set({ eventsLoading: false, eventsError: errorMessage(err) })
      }
    },

    updateManagerDraft: (mutator) =>
      set((state) => {
        if (!state.managerDraft) return {}
        return {
          managerDraft: mutator(state.managerDraft),
          managerError: null,
          managerNotice: null
        }
      }),

    discardManagerDraft: () =>
      set((state) => {
        if (!state.view) return {}
        return {
          managerDraft: managerDraftFromSettings(state.view.settings),
          managerConflict: null,
          managerError: null,
          managerNotice: null
        }
      }),

    saveManager: async () => {
      const state = get()
      if (!state.view || !state.managerDraft) return false
      const patch = buildManagerSettingsPatch(state.view.settings, state.managerDraft)
      if (Object.keys(patch).length === 0) return true
      return saveManagerPatch(patch)
    },

    revokeManagerAuthorizations: async () => {
      const state = get()
      if (!state.view || state.managerSaving) return false
      const policy: Partial<ManagerPolicy> = {}
      for (const key of AUTO_POLICY_KEYS) policy[key] = false
      return saveManagerPatch({ policy }, '已撤销自动管理权限（全部自动动作开关已关闭）')
    },

    saveDraftsForSwitch: async () => {
      if (get().isManagerDirty()) {
        const saved = await get().saveManager()
        if (!saved) return false
      }
      if (get().isCostDirty()) {
        const saved = await get().saveCost()
        if (!saved) return false
      }
      return true
    },

    updateCostDraft: (mutator) =>
      set((state) => {
        if (!state.costDraft) return {}
        return {
          costDraft: mutator(state.costDraft),
          costError: null,
          costNotice: null
        }
      }),

    discardCostDraft: () =>
      set((state) => {
        if (!state.view) return {}
        const base = costDraftFromAuthorization(state.view.costAuthorization)
        return {
          costDraft: base,
          costBase: base,
          costBaseAuthorizationId: state.view.costAuthorization.authorizationId,
          costBaseUpdatedAt: state.view.costAuthorization.updatedAt,
          costConflict: null,
          costError: null,
          costNotice: null
        }
      }),

    saveCost: async (options) => {
      const state = get()
      const view = state.view
      const projectId = state.projectId
      const draft = state.costDraft
      const base = state.costBase
      if (!view || !projectId || !draft || !base || state.costSaving) return false
      // 已生效且没有任何改动：不重复生成新的授权 ID
      if (view.costAuthorization.status === 'active' && !isCostDraftDirty(draft, base)) return true
      if (draft.billingMode === 'free' && !draft.freeConfirmed) {
        set({ costError: '免费模式需要明确确认：所选运行时不产生外部扣费（请勾选确认项）。', costNotice: null })
        return false
      }
      const force = options?.force === true
      set({ costSaving: true, costError: null, costNotice: null })
      try {
        if (!force) {
          // 保存前读一次最新授权，检测另一窗口的修改/撤销；通过不覆盖别人刚做的变更。
          const latest = await window.ade.projects.getCostAuthorization(projectId)
          if (get().projectId !== projectId) return false
          const changed =
            latest.authorizationId !== state.costBaseAuthorizationId ||
            latest.updatedAt !== state.costBaseUpdatedAt
          if (changed) {
            let latestView: ManagerSettingsView | null = null
            try {
              latestView = await window.ade.manager.getSettings(projectId)
            } catch {
              latestView = null
            }
            if (get().projectId !== projectId) return false
            if (latestView) syncView(latestView)
            else {
              const current = get().view
              if (current) syncView({ ...current, costAuthorization: latest })
            }
            set({
              costSaving: false,
              costConflict: {
                latest,
                message:
                  latest.status === 'revoked'
                    ? '费用授权已被另一窗口撤销，未覆盖。请核对最新授权后，决定是否用当前草稿重新确认。'
                    : '费用授权已被其他窗口修改，未覆盖。请核对差异后，决定是否用当前草稿重新确认。'
              }
            })
            return false
          }
        }
        const input = buildConfirmCostAuthorizationInput(projectId, draft)
        const auth = await window.ade.projects.confirmCostAuthorization(input)
        if (get().projectId !== projectId) return false
        let nextView: ManagerSettingsView | null = null
        try {
          nextView = await window.ade.manager.getSettings(projectId)
        } catch {
          nextView = null
        }
        if (get().projectId !== projectId) return false
        if (nextView) {
          syncView(nextView, { resetCost: true })
        } else {
          const current = get().view
          if (current) syncView({ ...current, costAuthorization: auth }, { resetCost: true })
        }
        set({
          costSaving: false,
          costConflict: null,
          costError: null,
          costNotice:
            `已保存费用授权：${COST_AUTHORIZATION_STATUS_LABEL[auth.status]}` +
            `${auth.billingMode ? ` · ${COST_BILLING_MODE_LABEL[auth.billingMode]}` : ''}` +
            ` · 授权 ID ${auth.authorizationId}`
        })
        return true
      } catch (err) {
        if (get().projectId === projectId) {
          // 宿主返回的错误原文直接展示；草稿保留。
          set({ costSaving: false, costError: errorMessage(err), costNotice: null })
        }
        return false
      }
    },

    revokeCost: async () => {
      const state = get()
      const projectId = state.projectId
      if (!projectId || state.costSaving) return false
      set({ costSaving: true, costError: null, costNotice: null })
      try {
        const auth = await window.ade.projects.revokeCostAuthorization(projectId, '')
        if (get().projectId !== projectId) return false
        let latestView: ManagerSettingsView | null = null
        try {
          latestView = await window.ade.manager.getSettings(projectId)
        } catch {
          latestView = null
        }
        if (get().projectId !== projectId) return false
        if (latestView) {
          syncView(latestView)
        } else {
          const current = get().view
          if (current) syncView({ ...current, costAuthorization: auth })
        }
        set({
          costSaving: false,
          costConflict: null,
          costNotice:
            '已撤销费用授权：此后不再发起新的自动化调用；已产生的预占与费用保留，需继续对账。'
        })
        return true
      } catch (err) {
        if (get().projectId === projectId) {
          set({ costSaving: false, costError: errorMessage(err), costNotice: null })
        }
        return false
      }
    },

    retryManualEvent: async (eventId) => {
      const state = get()
      const projectId = state.projectId
      if (!projectId || state.retryingEventId !== null) return false
      set({ retryingEventId: eventId, eventsError: null, eventNotice: null })
      try {
        const result = await window.ade.manager.retryEvent({ projectId, eventId })
        if (get().projectId !== projectId) return false
        // 恢复事件后只刷新事件列表（不覆盖任何设置草稿）
        await get().refreshManualEvents(projectId)
        if (get().projectId !== projectId) return false
        if (!result.retried) {
          set({ eventsError: result.error ?? '事件不存在、不属于当前项目，或不在待人工恢复状态。' })
          return false
        }
        if (result.error) {
          set({ eventsError: `已重新排队，但尚未处理：${result.error}` })
        } else if (result.drainStatus === 'processed') {
          set({ eventNotice: `事件 ${eventId} 已处理。` })
        } else if (result.drainStatus === 'failed') {
          set({ eventNotice: `事件 ${eventId} 已重新排队，但本次处理仍失败；请查看最新原因。` })
        } else {
          set({ eventNotice: `事件 ${eventId} 已重新排队，等待下一次处理。` })
        }
        return true
      } catch (err) {
        if (get().projectId === projectId) {
          set({ eventsError: errorMessage(err) })
        }
        return false
      } finally {
        if (get().projectId === projectId && get().retryingEventId === eventId) {
          set({ retryingEventId: null })
        }
      }
    },

    probeRuntimes: async () => {
      const state = get()
      const projectId = state.projectId
      if (!projectId || state.runtimeProbing) return
      set({ runtimeProbing: true, runtimeError: null })
      try {
        await window.ade.runtimes.detect({ force: true })
        if (get().projectId !== projectId) return
        await get().refresh(projectId)
      } catch (err) {
        if (get().projectId === projectId) {
          // 探测失败不影响已有授权：保留当前 view，旧授权仍可查看与撤销。
          set({ runtimeError: errorMessage(err) })
        }
      } finally {
        if (get().projectId === projectId) set({ runtimeProbing: false })
      }
    },

    requestProjectSwitch: (from, to) => {
      if (from === to) return false
      const state = get()
      if (state.projectId !== from || !state.view) return false
      if (!state.hasUnsavedDraft()) return false
      set({ pendingProjectSwitch: { from, to } })
      return true
    },

    cancelProjectSwitch: () => set({ pendingProjectSwitch: null }),

    clearAfterSwitch: () => set({ ...emptyData() }),

    reset: () => set({ ...emptyData() })
  }
})
