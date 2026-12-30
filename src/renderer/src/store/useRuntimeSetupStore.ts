import { create } from 'zustand'
import type { RuntimeProviderId } from '@shared/runtime-descriptors'
import type {
  RuntimeAuthState,
  RuntimeInstallLogs,
  RuntimeInstallPlan,
  RuntimeInstallState,
  RuntimeOnboardingOrigin,
  RuntimeOnboardingState,
  RuntimeSetupView
} from '@shared/runtime-setup-contracts'
import { useAdeStore } from './useAdeStore'

function cleanError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

interface RuntimeSetupStoreState {
  views: RuntimeSetupView[]
  onboarding: RuntimeOnboardingState | null
  loading: boolean
  refreshing: boolean
  error: string | null
  wizardOpen: boolean
  selectedRuntimeId: RuntimeProviderId | null
  authStates: Partial<Record<RuntimeProviderId, RuntimeAuthState>>
  setError: (error: string | null) => void
  load: (options?: { refresh?: boolean }) => Promise<RuntimeSetupView[]>
  refresh: (input?: { runtimeId?: RuntimeProviderId; forceShell?: boolean }) => Promise<void>
  setBinaryPath: (runtimeId: RuntimeProviderId, binaryPath: string | null) => Promise<RuntimeSetupView | null>
  prepareInstall: (runtimeId: RuntimeProviderId) => Promise<RuntimeInstallPlan | null>
  startInstall: (plan: RuntimeInstallPlan) => Promise<RuntimeInstallState | null>
  cancelInstall: (operationId: string) => Promise<void>
  getInstallState: (operationId: string) => Promise<RuntimeInstallState | null>
  getInstallLogs: (operationId: string) => Promise<RuntimeInstallLogs | null>
  verify: (runtimeId: RuntimeProviderId, level: 'binary' | 'auth' | 'protocol') => Promise<RuntimeSetupView | null>
  runRealProbe: (runtimeId: RuntimeProviderId) => Promise<RuntimeSetupView | null>
  prepareAuth: (runtimeId: RuntimeProviderId) => Promise<RuntimeAuthState | null>
  verifyAuth: (runtimeId: RuntimeProviderId) => Promise<RuntimeAuthState | null>
  cancelAuth: (operationId: string) => Promise<void>
  loadOnboarding: () => Promise<RuntimeOnboardingState | null>
  startOnboarding: (projectId: string, origin: RuntimeOnboardingOrigin) => Promise<RuntimeOnboardingState | null>
  skipOnboarding: (projectId: string) => Promise<RuntimeOnboardingState | null>
  resumeOnboarding: (projectId: string) => Promise<RuntimeOnboardingState | null>
  completeOnboarding: (projectId: string, runtimeId: RuntimeProviderId) => Promise<RuntimeOnboardingState | null>
  setWizardOpen: (open: boolean) => void
  selectRuntime: (runtimeId: RuntimeProviderId | null) => void
}

export const useRuntimeSetupStore = create<RuntimeSetupStoreState>((set, get) => ({
  views: [],
  onboarding: null,
  loading: false,
  refreshing: false,
  error: null,
  wizardOpen: false,
  selectedRuntimeId: null,
  authStates: {},

  setError: (error) => set({ error }),

  load: async (options) => {
    if (!window.ade?.runtimes?.setupList) return []
    set({ loading: get().views.length === 0, error: null })
    try {
      const views = await window.ade.runtimes.setupList({ refresh: options?.refresh })
      set({ views, loading: false })
      return views
    } catch (error) {
      set({ error: cleanError(error), loading: false })
      return []
    }
  },

  refresh: async (input) => {
    if (!window.ade?.runtimes?.refreshSetup) return
    set({ refreshing: true, error: null })
    try {
      const changed = await window.ade.runtimes.refreshSetup(input)
      set({ refreshing: false })
      await get().load({ refresh: false })
      const ade = useAdeStore.getState()
      if (ade.detectRuntimes) await ade.detectRuntimes({ force: true })
      if (input?.runtimeId && changed[0]) get().selectRuntime(input.runtimeId)
    } catch (error) {
      set({ error: cleanError(error), refreshing: false })
    }
  },

  setBinaryPath: async (runtimeId, binaryPath) => {
    set({ error: null })
    try {
      const view = await window.ade.runtimes.setBinaryPath({ runtimeId, binaryPath })
      await get().load({ refresh: false })
      const ade = useAdeStore.getState()
      if (ade.detectRuntimes) await ade.detectRuntimes({ force: true })
      return view
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  prepareInstall: async (runtimeId) => {
    set({ error: null })
    try {
      return await window.ade.runtimes.prepareInstall(runtimeId)
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  startInstall: async (plan) => {
    set({ error: null })
    try {
      const operation = await window.ade.runtimes.startInstall({
        planId: plan.planId,
        planHash: plan.planHash
      })
      await get().load({ refresh: false })
      return operation
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  cancelInstall: async (operationId) => {
    set({ error: null })
    try {
      await window.ade.runtimes.cancelInstall(operationId)
    } catch (error) {
      set({ error: cleanError(error) })
    }
  },

  getInstallState: async (operationId) => {
    try {
      return await window.ade.runtimes.getInstallState(operationId)
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  getInstallLogs: async (operationId) => {
    try {
      return await window.ade.runtimes.getInstallLogs(operationId)
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  verify: async (runtimeId, level) => {
    set({ error: null })
    try {
      const view = await window.ade.runtimes.verify(runtimeId, level)
      set((state) => ({ views: state.views.map((item) => item.runtimeId === view.runtimeId ? view : item) }))
      return view
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  runRealProbe: async (runtimeId) => {
    set({ error: null })
    try {
      const view = await window.ade.runtimes.runRealProbe(runtimeId)
      await get().load({ refresh: false })
      return view
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  prepareAuth: async (runtimeId) => {
    set({ error: null })
    try {
      const state = await window.ade.runtimes.authPrepare(runtimeId)
      set({ authStates: { ...get().authStates, [runtimeId]: state } })
      return state
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  verifyAuth: async (runtimeId) => {
    set({ error: null })
    try {
      const state = await window.ade.runtimes.authVerify(runtimeId)
      set({ authStates: { ...get().authStates, [runtimeId]: state } })
      await get().load({ refresh: false })
      return state
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  cancelAuth: async (operationId) => {
    set({ error: null })
    try {
      const state = await window.ade.runtimes.authCancel(operationId)
      if (state?.runtimeId) {
        set({ authStates: { ...get().authStates, [state.runtimeId]: state } })
      }
    } catch (error) {
      set({ error: cleanError(error) })
    }
  },

  loadOnboarding: async () => {
    if (!window.ade?.runtimes?.getOnboarding) return null
    try {
      const onboarding = await window.ade.runtimes.getOnboarding()
      set({ onboarding })
      return onboarding
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  startOnboarding: async (projectId, origin) => {
    set({ error: null })
    try {
      const onboarding = await window.ade.runtimes.startOnboarding({ projectId, origin })
      set({ onboarding, wizardOpen: onboarding.status === 'in_progress' })
      return onboarding
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  skipOnboarding: async (projectId) => {
    set({ error: null })
    try {
      const onboarding = await window.ade.runtimes.skipOnboarding(projectId)
      set({ onboarding, wizardOpen: false })
      return onboarding
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  resumeOnboarding: async (projectId) => {
    set({ error: null })
    try {
      const onboarding = await window.ade.runtimes.resumeOnboarding(projectId)
      set({ onboarding, wizardOpen: onboarding.status === 'in_progress' })
      await get().load({ refresh: true })
      return onboarding
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  completeOnboarding: async (projectId, runtimeId) => {
    set({ error: null })
    try {
      const onboarding = await window.ade.runtimes.completeOnboarding({ projectId, runtimeId })
      set({ onboarding, wizardOpen: false })
      return onboarding
    } catch (error) {
      set({ error: cleanError(error) })
      return null
    }
  },

  setWizardOpen: (wizardOpen) => set({ wizardOpen }),
  selectRuntime: (selectedRuntimeId) => set({ selectedRuntimeId })
}))
