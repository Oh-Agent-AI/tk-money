import type { TaskExecution } from './execution-contract'
import {
  FEATURE_MAP_HASH_REGEX,
  FEATURE_MAP_ID_REGEX,
  isSafeFeatureMapSourcePath
} from './feature-map'

export const REVIEW_REPORT_SCHEMA = 'review-report/v1' as const
export const REVIEW_REPORT_OUTPUT_KEY = 'review_report'
export const REVIEW_EVIDENCE_OUTPUT_KEY = 'review_evidence'

export type ReviewVerdict = 'pass' | 'changes_required' | 'inconclusive'

/**
 * Explicit opt-in binding from a D5 ReviewTarget to a versioned Project Feature Map
 * under <projectDir>/verification/features/.
 * Ordinary reviewTarget.checkDefinitionId without featureMap remains completely unchanged.
 */
export interface ReviewFeatureMapBinding {
  /** Fixed feature map id; must match reviewTarget.checkDefinitionId. */
  mapId: string
  /** Pinned map definition version. */
  version: string
  /** Pinned canonical 64-char hex SHA-256 hash of the validated feature map. */
  definitionHash: string
  /** Optional relative POSIX path under verification/features/. */
  sourcePath?: string
}

export interface ReviewTarget {
  /** Plan-local reference. Persisted tasks additionally carry targetTaskId. */
  taskKey?: string
  targetTaskId?: string
  required: boolean
  independentReviewer: boolean
  checkDefinitionId?: string
  checkIds?: string[]
  /** Explicit opt-in Project Feature Map definition pin (version + hash). */
  featureMap?: ReviewFeatureMapBinding
  /** Host-issued candidate identity required when adding a review for an existing candidate. */
  candidateRef?: string
}

export interface ReviewReportCheck {
  id: string
  result: 'pass' | 'fail' | 'inconclusive'
  evidenceRefs: string[]
}

export interface ReviewReportDefinitionBinding {
  checkDefinitionId: string
  checkDefinitionVersion: string
  checkDefinitionHash: string
  sourcePath?: string
  candidateRef?: string
  commitSha?: string | null
}

export interface ReviewReportEnvironment {
  ok: boolean
  runner?: string
  browserAvailable?: boolean
  loopbackOnly?: boolean
  reason?: string
}

export interface ReviewReportPayload {
  schema: typeof REVIEW_REPORT_SCHEMA
  verdict: ReviewVerdict
  checks: ReviewReportCheck[]
  findings?: Array<{ severity: 'low' | 'medium' | 'high'; description: string; checkId?: string }>
  /** Optional traceability pin required when reviewTarget.featureMap is opted in. */
  definitionBinding?: ReviewReportDefinitionBinding
  /** Optional runtime/browser environment observation; ok=false or browserAvailable=false forbids pass. */
  environment?: ReviewReportEnvironment
}

function parseReviewFeatureMapBinding(
  raw: unknown,
  checkDefinitionId: string | undefined,
  checkIds: string[] | undefined
): ReviewFeatureMapBinding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('reviewTarget.featureMap 必须是对象')
  }
  const rec = raw as Record<string, unknown>
  const allowedKeys = new Set(['mapId', 'version', 'definitionHash', 'sourcePath'])
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`reviewTarget.featureMap 包含不支持的字段：${key}`)
    }
  }
  const mapId = typeof rec.mapId === 'string' ? rec.mapId.trim() : ''
  const version = typeof rec.version === 'string' ? rec.version.trim() : ''
  const definitionHash = typeof rec.definitionHash === 'string' ? rec.definitionHash.trim().toLowerCase() : ''
  if (!mapId || !FEATURE_MAP_ID_REGEX.test(mapId)) {
    throw new Error('reviewTarget.featureMap.mapId 必须是合法的非空标识')
  }
  if (!version) {
    throw new Error('reviewTarget.featureMap.version 必须是非空字符串')
  }
  if (!FEATURE_MAP_HASH_REGEX.test(definitionHash)) {
    throw new Error('reviewTarget.featureMap.definitionHash 必须是 64 位 SHA-256 十六进制摘要')
  }
  let sourcePath: string | undefined
  if (rec.sourcePath !== undefined) {
    if (typeof rec.sourcePath !== 'string' || !isSafeFeatureMapSourcePath(rec.sourcePath)) {
      throw new Error('reviewTarget.featureMap.sourcePath 必须是 verification/features/ 下的安全相对路径')
    }
    sourcePath = rec.sourcePath.trim()
  }
  if (!checkDefinitionId || checkDefinitionId !== mapId) {
    throw new Error('显式绑定 featureMap 时，reviewTarget.checkDefinitionId 必须等于 featureMap.mapId')
  }
  if (!checkIds || checkIds.length === 0) {
    throw new Error('显式绑定 featureMap 时，reviewTarget.checkIds 不能为空')
  }
  return {
    mapId,
    version,
    definitionHash,
    ...(sourcePath ? { sourcePath } : {})
  }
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
  const checkDefinitionId = record.checkDefinitionId ? String(record.checkDefinitionId) : undefined
  const featureMap = record.featureMap !== undefined && record.featureMap !== null
    ? parseReviewFeatureMapBinding(record.featureMap, checkDefinitionId, checkIds)
    : undefined
  return {
    ...(taskKey ? { taskKey } : {}),
    ...(targetTaskId ? { targetTaskId } : {}),
    required: record.required,
    independentReviewer: record.independentReviewer,
    ...(checkDefinitionId ? { checkDefinitionId } : {}),
    ...(checkIds ? { checkIds: [...checkIds] } : {}),
    ...(featureMap ? { featureMap } : {}),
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
