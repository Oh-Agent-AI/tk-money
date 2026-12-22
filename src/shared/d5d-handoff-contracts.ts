import type { WorkerMessageArtifactRef } from './worker-collaboration-contracts'

/** D5-D §4 交接工作包：只从已提交记录投影，区分事实、未知与建议。 */
export interface TaskHandoffCompletedItem {
  kind: 'artifact' | 'run' | 'checkpoint'
  id: string
  label: string
  versionNo?: number | null
  artifactRef?: WorkerMessageArtifactRef | null
}

export interface TaskHandoffUnknownItem {
  kind: 'stop' | 'external_request' | 'reconciliation' | 'reservation' | 'lease'
  id: string
  label: string
  reason: string
}

export interface TaskHandoffRemainingItem {
  kind: 'review_feedback' | 'open_question' | 'review_gap' | 'decision'
  id: string
  label: string
  sourceRef: string
}

export interface TaskHandoffNextStep {
  kind: 'formal' | 'suggestion'
  label: string
  sourceRef: string
}

export interface TaskHandoffView {
  taskId: string
  projectId: string
  assignmentVersion: number
  planVersion: number | null
  previousAssignee: string
  previousRunId: string | null
  candidateArtifactId: string | null
  candidateVersionNo: number | null
  status: 'current' | 'stale'
  invalidReason: string | null
  stopBlocked: boolean
  generatedAt: string
  dedupKey: string
  completed: TaskHandoffCompletedItem[]
  unknownInFlight: TaskHandoffUnknownItem[]
  remaining: TaskHandoffRemainingItem[]
  nextSteps: TaskHandoffNextStep[]
  sourceRefs: string[]
  /** 刷新/重建交接只读事实，不调用模型。 */
  zeroLlm: true
}

export interface TaskHandoffRecordView extends TaskHandoffView {
  id: string
  eventId: string
  storedStatus: 'current' | 'superseded'
  storedInvalidReason: string | null
  createdAt: string
}

export interface TaskHandoffResultView {
  current: TaskHandoffView
  history: TaskHandoffRecordView[]
}
