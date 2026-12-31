export interface NightShiftPlan {
  revision: number
  enabled: boolean
  /** Host-computed ownership; saving a never-armed disabled draft changes no existing dispatch. */
  holdAutomatic?: boolean
  mode: 'manual' | 'scheduled'
  timezone: string
  startLocal: string
  endLocal: string
  reportLocal: string
  objectiveId: string
  targetAcceptedTasks: number
  maxTasks: number
  maxConcurrent: number
  maxAttemptsPerTask: 1
  /** Hard admission cutoff, not a process-kill deadline or a USD budget. */
  maxAdmissionMinutes: number
  taskIds: string[]
}
export interface NightShiftSaveInput {
  projectId: string
  expectedRevision: number
  plan: Omit<NightShiftPlan, 'revision'>
}
export interface NightShiftWindow {
  cycleId: string
  startAt: string
  endAt: string
  reportAt: string
}
export interface NightShiftReport {
  cycleId: string
  phase: 'running' | 'closed' | 'stopped'
  startAt: string
  cutoffAt: string
  reportAt: string
  generatedAt: string | null
  reason: string | null
  reserved: number
  accepted: number
  pending: number
  failed: number
  unknown: number
  published: number
  /** Actual financial usage is not measured by Night Shift. */
  measuredCostUsd: null
}
export interface NightShiftView {
  projectId: string
  plan: NightShiftPlan
  window: NightShiftWindow
  candidates: { id: string; title: string; objectiveId: string }[]
  objectives: { id: string; title: string }[]
  eligible: number
  status: string
  report: NightShiftReport | null
}
export const DEFAULT_NIGHT_SHIFT: NightShiftPlan = {
  revision: 0, enabled: false, holdAutomatic: false, mode: 'manual', timezone: 'Asia/Shanghai',
  startLocal: '22:30', endLocal: '06:30', reportLocal: '07:00', objectiveId: '',
  targetAcceptedTasks: 5, maxTasks: 5, maxConcurrent: 1, maxAttemptsPerTask: 1,
  maxAdmissionMinutes: 480, taskIds: []
}
