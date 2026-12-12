import { create } from 'zustand'
import type {
  KeyResult,
  KrEvaluation,
  MetricSnapshot,
  Objective,
  OkrDraft,
  OkrOverview,
  RecordMetricInput,
  Retrospective,
  UpdateKeyResultInput
} from '@shared/contracts'

// 本 store 只对接 window.ade.okr，不 import 其他 store，避免模块之间互相 import 形成环；
// 跨 store 的刷新（例如对话出现新消息时重拉 overview）放在组件 effect 里做。

interface OkrStoreState {
  /** 当前已加载 overview 的项目；null 表示未加载 */
  projectId: string | null
  overview: OkrOverview | null
  /** 首次加载 overview 中 */
  loading: boolean
  /** 任一写操作（录入 / 改 KR / 评分 / 结束周期 / 开新周期）进行中 */
  saving: boolean
  error: string | null

  /** 跟随所选项目加载；切换项目时清掉上一个项目的数据 */
  load: (projectId: string) => Promise<void>
  /** 静默重拉当前项目的 overview：保留旧数据避免面板闪烁 */
  refresh: () => Promise<void>
  reset: () => void

  /** 用一份草案直接开启新周期（采用复盘里的下一周期草案，或 CEO 自己写） */
  setObjective: (projectId: string, draft: OkrDraft) => Promise<Objective | null>
  recordMetric: (input: RecordMetricInput) => Promise<MetricSnapshot | null>
  evaluate: (objectiveId: string) => Promise<KrEvaluation[] | null>
  updateKeyResult: (input: UpdateKeyResultInput) => Promise<KeyResult | null>
  closeCycle: (objectiveId: string) => Promise<Retrospective | null>
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return '发生未知错误'
}

// load / refresh 共用：只有最近一次请求允许落库
let loadSeq = 0

export const useOkrStore = create<OkrStoreState>((set, get) => {
  const refreshCurrent = async (): Promise<void> => {
    const projectId = get().projectId
    if (!projectId) return
    const seq = ++loadSeq
    try {
      const overview = await window.ade.okr.overview(projectId)
      if (seq !== loadSeq || get().projectId !== projectId) return
      set({ overview, error: null })
    } catch (err) {
      if (seq === loadSeq) set({ error: extractErrorMessage(err) })
    }
  }

  return {
    projectId: null,
    overview: null,
    loading: false,
    saving: false,
    error: null,

    load: async (projectId) => {
      const seq = ++loadSeq
      const isSwitch = get().projectId !== projectId
      set({
        projectId,
        loading: true,
        error: null,
        ...(isSwitch ? { overview: null } : {})
      })
      try {
        const overview = await window.ade.okr.overview(projectId)
        if (seq !== loadSeq || get().projectId !== projectId) return
        set({ overview, loading: false })
      } catch (err) {
        if (seq === loadSeq) set({ error: extractErrorMessage(err), loading: false })
      }
    },

    refresh: async () => {
      await refreshCurrent()
    },

    reset: () => {
      ++loadSeq
      set({
        projectId: null,
        overview: null,
        loading: false,
        saving: false,
        error: null
      })
    },

    setObjective: async (projectId, draft) => {
      set({ saving: true, error: null })
      try {
        const objective = await window.ade.okr.setObjective(projectId, draft)
        await refreshCurrent()
        return objective
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ saving: false })
      }
    },

    recordMetric: async (input) => {
      set({ saving: true, error: null })
      try {
        const snapshot = await window.ade.okr.recordMetric(input)
        await refreshCurrent()
        // 关键结果卡片只读评分结果，录入后立刻重评一次，不然会一直停在「暂无数据」
        const objective = get().overview?.objective
        if (objective && objective.status === 'active') {
          await window.ade.okr.evaluate(objective.id)
          await refreshCurrent()
        }
        return snapshot
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ saving: false })
      }
    },

    evaluate: async (objectiveId) => {
      set({ saving: true, error: null })
      try {
        const evaluations = await window.ade.okr.evaluate(objectiveId)
        await refreshCurrent()
        return evaluations
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ saving: false })
      }
    },

    updateKeyResult: async (input) => {
      set({ saving: true, error: null })
      try {
        const updated = await window.ade.okr.updateKeyResult(input)
        await refreshCurrent()
        return updated
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ saving: false })
      }
    },

    closeCycle: async (objectiveId) => {
      set({ saving: true, error: null })
      try {
        const retrospective = await window.ade.okr.closeCycle(objectiveId)
        await refreshCurrent()
        return retrospective
      } catch (err) {
        set({ error: extractErrorMessage(err) })
        return null
      } finally {
        set({ saving: false })
      }
    }
  }
})
