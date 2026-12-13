import { create } from 'zustand'
import type {
  AccountTrack,
  Approval,
  Asset,
  Benchmark,
  BotProfile,
  BotStatus,
  OkrOverview,
  Project,
  Sku,
  Task
} from '@shared/contracts'

export interface ProjectPortfolioSummary {
  project: Project
  tasks: Task[]
  approvals: Approval[]
  accounts: AccountTrack[]
  skus: Sku[]
  assets: Asset[]
  benchmarks: Benchmark[]
  okrOverview: OkrOverview | null
  botStatus: BotStatus | null
  botProfile: BotProfile | null
}

export interface GlobalPortfolioState {
  byProjectId: Record<string, ProjectPortfolioSummary>
  loading: boolean
  lastLoadedAt: number | null
  error: string | null

  refreshAll: (projectsOverride?: Project[]) => Promise<void>
  refreshProject: (project: Project) => Promise<void>
}

let refreshSeq = 0

async function fetchProjectSummary(project: Project): Promise<ProjectPortfolioSummary> {
  const pid = project.id
  const [
    tasks,
    approvals,
    accounts,
    skus,
    assets,
    benchmarks,
    okrOverview,
    botStatus,
    botProfile
  ] = await Promise.all([
    window.ade.tasks.list(pid).catch(() => [] as Task[]),
    window.ade.approvals.list(pid).catch(() => [] as Approval[]),
    window.ade.accounts.list(pid).catch(() => [] as AccountTrack[]),
    window.ade.skus.list(pid).catch(() => [] as Sku[]),
    window.ade.assets.list(pid).catch(() => [] as Asset[]),
    window.ade.benchmarks.list(pid).catch(() => [] as Benchmark[]),
    window.ade.okr?.overview(pid).catch(() => null) ?? Promise.resolve(null),
    window.ade.bot?.status(pid).catch(() => null) ?? Promise.resolve(null),
    window.ade.bot?.getProfile(pid).catch(() => null) ?? Promise.resolve(null)
  ])

  return {
    project,
    tasks,
    approvals,
    accounts,
    skus,
    assets,
    benchmarks,
    okrOverview,
    botStatus,
    botProfile
  }
}

export const useGlobalPortfolioStore = create<GlobalPortfolioState>((set) => ({
  byProjectId: {},
  loading: false,
  lastLoadedAt: null,
  error: null,

  refreshAll: async (projectsOverride?: Project[]) => {
    if (typeof window === 'undefined' || !window.ade) return
    const seq = ++refreshSeq
    set({ loading: true, error: null })
    try {
      const projects =
        projectsOverride ?? (await window.ade.projects.list().catch(() => [] as Project[]))
      const summaries = await Promise.all(projects.map((p) => fetchProjectSummary(p)))
      if (seq !== refreshSeq) return

      const byProjectId: Record<string, ProjectPortfolioSummary> = {}
      for (const item of summaries) {
        byProjectId[item.project.id] = item
      }
      set({
        byProjectId,
        loading: false,
        lastLoadedAt: Date.now()
      })
    } catch (err) {
      if (seq !== refreshSeq) return
      set({
        loading: false,
        error: err instanceof Error ? err.message : '加载全局项目数据失败'
      })
    }
  },

  refreshProject: async (project: Project) => {
    if (typeof window === 'undefined' || !window.ade) return
    try {
      const summary = await fetchProjectSummary(project)
      set((s) => ({
        byProjectId: {
          ...s.byProjectId,
          [project.id]: summary
        },
        lastLoadedAt: Date.now()
      }))
    } catch {
      // Keep existing cached summary if background single-project refresh fails
    }
  }
}))
