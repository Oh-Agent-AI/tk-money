import type { TaskExecution } from './execution-contract'

export const REVIEW_REPORT_SCHEMA = 'review-report/v1' as const
export const REVIEW_REPORT_OUTPUT_KEY = 'review_report'
export const REVIEW_EVIDENCE_OUTPUT_KEY = 'review_evidence'

export type ReviewVerdict = 'pass' | 'changes_required' | 'inconclusive'

export interface ReviewTarget {
  /** Plan-local reference. Persisted tasks additionally carry targetTaskId. */
  taskKey?: string
  targetTaskId?: string
  required: boolean
  independentReviewer: boolean
  checkDefinitionId?: string
  checkIds?: string[]
  /** Host-issued candidate identity required when adding a review for an existing candidate. */
  candidateRef?: string
}

export interface ReviewReportCheck {
  id: string
  result: 'pass' | 'fail' | 'inconclusive'
  evidenceRefs: string[]
}

export interface ReviewReportPayload {
  schema: typeof REVIEW_REPORT_SCHEMA
  verdict: ReviewVerdict
  checks: ReviewReportCheck[]
  findings?: Array<{ severity: 'low' | 'medium' | 'high'; description: string; checkId?: string }>
}

export function parseReviewTarget(value: unknown): ReviewTarget | null {
  if (value == null) return null
  const raw = typeof value === 'string' ? JSON.parse(value) as unknown : value
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('reviewTarget 必须是对象')
  const record = raw as Record<string, unknown>
  if (typeof record.required !== 'boolean' || typeof record.independentReviewer !== 'boolean') {
    throw new Error('reviewTarget.required 和 independentReviewer 必须是布尔值')
  }
  const targetTaskId = record.targetTaskId == null ? undefined : String(record.targetTaskId)
  const taskKey = record.taskKey == null ? undefined : String(record.taskKey)
  if (!targetTaskId && !taskKey) throw new Error('reviewTarget 必须声明目标任务')
  if (record.checkDefinitionId !== undefined && typeof record.checkDefinitionId !== 'string') {
    throw new Error('reviewTarget.checkDefinitionId 必须是字符串')
  }
  if (record.checkIds !== undefined && (!Array.isArray(record.checkIds) || record.checkIds.some((id) => typeof id !== 'string' || !id.trim()))) {
    throw new Error('reviewTarget.checkIds 必须是非空字符串数组')
  }
  const checkIds = record.checkIds as string[] | undefined
  if (checkIds && new Set(checkIds).size !== checkIds.length) throw new Error('reviewTarget.checkIds 不能重复')
  return {
    ...(taskKey ? { taskKey } : {}),
    ...(targetTaskId ? { targetTaskId } : {}),
    required: record.required,
    independentReviewer: record.independentReviewer,
    ...(record.checkDefinitionId ? { checkDefinitionId: String(record.checkDefinitionId) } : {}),
    ...(checkIds ? { checkIds: [...checkIds] } : {}),
    ...(record.candidateRef ? { candidateRef: String(record.candidateRef) } : {})
  }
}


export function withReviewReportExecution(execution: TaskExecution): TaskExecution {
  const expectedOutputs = [...execution.expectedOutputs]
  if (!expectedOutputs.some((output) => output.key === REVIEW_EVIDENCE_OUTPUT_KEY)) {
    expectedOutputs.push({
      key: REVIEW_EVIDENCE_OUTPUT_KEY,
      kind: 'document',
      required: true,
      acceptanceCriteria: ['记录实际检查观察，不得仅复述候选或结论']
    })
  }
  if (!expectedOutputs.some((output) => output.key === REVIEW_REPORT_OUTPUT_KEY)) {
    expectedOutputs.push({
      key: REVIEW_REPORT_OUTPUT_KEY,
      kind: 'structured_data',
      required: true,
      acceptanceCriteria: ['使用 review-report/v1，覆盖宿主声明的全部检查项并引用本次交付证据键']
    })
  }
  return { ...execution, expectedOutputs }
}
