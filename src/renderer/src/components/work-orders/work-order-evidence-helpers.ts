/**
 * TK-Money V1.4 R4 M6-D：工单验收证据录入的纯函数 helper。
 *
 * - 逐条件验收行：复用既有 evaluation 结果 + 当前基线证据，生成「缺什么」；
 *   不从任务状态（done）推导 passed。
 * - 表单草稿：默认沿用条件定义的口径 / 来源 / 单位 / 窗口；可录入四类条件的实际值。
 * - 提交前校验 / 警告、请求体构造、错误归类与提交后的评估文案。
 * 不访问 window / DOM，可直接在 node 下单测。
 */
import type {
  WorkOrderCriterion,
  WorkOrderCriterionKind,
  WorkOrderCriterionResult,
  WorkOrderCriterionResultCode,
  WorkOrderCriterionWindow,
  WorkOrderEvidence,
  WorkOrderEvidenceStatus
} from '@shared/work-order-contracts'
import type {
  WorkOrderSubmitEvidenceRequest,
  WorkOrderSubmitEvidenceResult
} from '@shared/work-order-evidence-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  WORK_ORDER_OUTCOME_LABEL,
  WORK_ORDER_RESULT_STATUS_LABEL,
  formatWorkOrderTarget,
  formatWorkOrderTime,
  formatWorkOrderValue
} from './work-order-helpers'

export interface WorkOrderAcceptanceRow {
  criterionId: string
  statement: string
  required: boolean
  kind: WorkOrderCriterionKind
  criterion: WorkOrderCriterion | null
  result: WorkOrderCriterionResult
  statusLabel: string
  targetLabel: string
  actualValueLabel: string
  sourceLabel: string
  scopeLabel: string
  verifierLabel: string
  methodLabel: string
  windowLabel: string | null
  evidenceObservedAt: string | null
  evidenceVersion: number | null
  evidenceHash: string | null
  evidenceId: string | null
  evidenceStatus: WorkOrderEvidenceStatus | null
  activeEvidence: WorkOrderEvidence | null
  evidenceHistory: WorkOrderEvidence[]
  nextVersion: number
  canSubmit: boolean
  missing: string[]
  code: WorkOrderCriterionResultCode | null
  reason: string | null
  action: string | null
}

export function formatWorkOrderCriterionWindow(window: WorkOrderCriterionWindow): string {
  return (
    formatWorkOrderTime(window.start) +
    ' → ' +
    formatWorkOrderTime(window.end) +
    '（' +
    window.timezone +
    '）'
  )
}

function requirementLine(result: WorkOrderCriterionResult, criterion: WorkOrderCriterion | null): string {
  const parts: string[] = ['需要满足 ' + formatWorkOrderTarget(result.target)]
  if (!criterion) return parts[0]
  parts.push('口径「' + (criterion.scope || '—') + '」')
  parts.push('来源「' + (criterion.source || '—') + '」')
  if (criterion.target.kind === 'number') parts.push('单位「' + criterion.target.unit + '」')
  if (criterion.window) parts.push('核验窗口 ' + formatWorkOrderCriterionWindow(criterion.window))
  if (criterion.target.kind === 'artifact') parts.push('交付物「' + criterion.target.deliverable + '」')
  if (criterion.target.kind === 'manual') parts.push('须由 verifier「' + (criterion.verifier || '—') + '」签收')
  return parts.join('；')
}

/** 说明该条件为什么还没通过、缺什么；passed 返回空数组。缺证据不写成 0 或通过。 */
export function describeWorkOrderCriterionGaps(
  result: WorkOrderCriterionResult,
  criterion: WorkOrderCriterion | null
): string[] {
  if (result.status === 'passed') return []
  const reason = result.reason?.trim() ?? ''
  if (result.status === 'failed') return ['未达目标：' + (reason || '实际值未满足目标')]
  const requirement = requirementLine(result, criterion)
  if (result.status === 'pending') {
    return ['未到核验时点：' + (reason || '等待核验窗口到达') + '。' + requirement + '。']
  }
  switch (result.code) {
    case 'SCOPE_MISMATCH':
      return ['证据口径不符：' + (reason || '证据的 scope / source / unit / window 与条件定义不一致') + '。' + requirement + '。']
    case 'EVIDENCE_REVOKED':
      return ['证据已被撤销：' + (reason || '该条件没有当前有效证据') + '。' + requirement + '。']
    case 'MANUAL_VERIFIER_MISMATCH':
      return ['人工签收人不符：' + (reason || '签收人不是条件约定的 verifier') + '。' + requirement + '。']
    case 'ARTIFACT_NOT_VERIFIED':
      return ['产物未通过宿主核验：' + (reason || '交付物未验证或哈希不一致') + '。' + requirement + '。']
    case 'EVIDENCE_INVALID':
      return ['证据无效：' + (reason || '证据内容与条件类型不符') + '。' + requirement + '。']
    case 'EVIDENCE_MISSING':
      return ['缺少有效证据。' + requirement + '。']
    case 'TARGET_NOT_MET':
      return ['未达目标：' + (reason || '实际值未满足目标') + '。']
    default:
      return ['尚未通过：' + (reason || '缺少有效证据') + '。' + requirement + '。']
  }
}

/** 逐条件验收行：必需在前（稳定），逐行绑定当前 baseline evaluation 结果与证据历史。 */
export function buildWorkOrderAcceptanceRows(detail: WorkOrderDetailView): WorkOrderAcceptanceRow[] {
  const progress = detail.summary.progress
  if (!progress) return []
  const criteria = new Map(detail.summary.criteria.map((criterion) => [criterion.id, criterion]))
  const historyByCriterion = new Map<string, WorkOrderEvidence[]>()
  for (const item of detail.evidence) {
    if (item.orderId !== detail.orderId || item.projectId !== detail.projectId) continue
    if (item.baselineVersion !== detail.summary.baselineVersion) continue
    const list = historyByCriterion.get(item.criterionId) ?? []
    list.push(item)
    historyByCriterion.set(item.criterionId, list)
  }
  for (const list of historyByCriterion.values()) list.sort((a, b) => b.version - a.version)
  const rows = progress.results.map((result) => {
    const criterion = criteria.get(result.criterionId) ?? null
    const history = (historyByCriterion.get(result.criterionId) ?? []).slice()
    const active = history.find((item) => item.status === 'active') ?? null
    const evidence = result.evidenceId ? (history.find((item) => item.id === result.evidenceId) ?? null) : null
    return {
      criterionId: result.criterionId,
      statement: result.statement,
      required: result.required,
      kind: criterion?.target.kind ?? result.target.kind,
      criterion,
      result,
      statusLabel: WORK_ORDER_RESULT_STATUS_LABEL[result.status],
      targetLabel: formatWorkOrderTarget(result.target),
      actualValueLabel: formatWorkOrderValue(result.actualValue, result.unit),
      sourceLabel: evidence?.source || criterion?.source || '—',
      scopeLabel: criterion?.scope || '—',
      verifierLabel: criterion?.verifier || '—',
      methodLabel: criterion?.method || '—',
      windowLabel: criterion?.window ? formatWorkOrderCriterionWindow(criterion.window) : null,
      evidenceObservedAt: result.observedAt ?? evidence?.observedAt ?? null,
      evidenceVersion: result.evidenceVersion ?? null,
      evidenceHash: result.evidenceHash ?? null,
      evidenceId: result.evidenceId ?? null,
      evidenceStatus: evidence?.status ?? null,
      activeEvidence: active,
      evidenceHistory: history,
      nextVersion: history.reduce((max, item) => Math.max(max, item.version), 0) + 1,
      canSubmit: detail.summary.baselineVersion >= 1 && criterion !== null,
      missing: describeWorkOrderCriterionGaps(result, criterion),
      code: result.code,
      reason: result.reason,
      action: result.action
    }
  })
  return rows.sort((a, b) => Number(b.required) - Number(a.required))
}

export interface WorkOrderEvidenceDraft {
  criterionId: string
  /** 打开表单 / 读取详情时的基线与修订；与当前不一致时阻止提交，要求刷新后重开。 */
  baselineVersion: number
  revision: number
  /** number: 数字文本；boolean: 'true'/'false'；manual: 'passed'/'failed'；artifact 忽略（用 artifactId）。 */
  actualValue: string
  submittedBy: string
  /** 可被 Date.parse 解析的时间；界面用 datetime-local 输入转成 ISO。 */
  observedAt: string
  sourceEventKey: string
  scope: string
  source: string
  unit: string
  windowStart: string
  windowEnd: string
  windowTimezone: string
  artifactId: string
  evidenceHash: string
  note: string
}

export interface WorkOrderEvidenceDraftOptions {
  now?: string
  sourceEventKey?: string
}

export function createWorkOrderEvidenceSourceEventKey(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return 'wo-evidence-' + cryptoApi.randomUUID()
  }
  return 'wo-evidence-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
}

/** 从当前详情与条件定义生成默认草稿：口径 / 来源 / 窗口沿用条件，实际值留空等待 CEO 填。 */
export function createWorkOrderEvidenceDraft(
  detail: WorkOrderDetailView,
  criterionId: string,
  options: WorkOrderEvidenceDraftOptions = {}
): WorkOrderEvidenceDraft {
  const criterion = detail.summary.criteria.find((entry) => entry.id === criterionId)
  if (!criterion || !detail.summary.progress) {
    throw new Error('当前基线中不存在验收条件: ' + criterionId)
  }
  return {
    criterionId: criterion.id,
    baselineVersion: detail.summary.baselineVersion,
    revision: detail.summary.revision,
    actualValue: '',
    submittedBy: 'user',
    observedAt: options.now ?? new Date().toISOString(),
    sourceEventKey: options.sourceEventKey ?? createWorkOrderEvidenceSourceEventKey(),
    scope: criterion.scope,
    source: criterion.source,
    unit: criterion.target.kind === 'number' ? criterion.target.unit : '',
    windowStart: criterion.window?.start ?? '',
    windowEnd: criterion.window?.end ?? '',
    windowTimezone: criterion.window?.timezone ?? '',
    artifactId: '',
    evidenceHash: '',
    note: ''
  }
}

function draftWindow(draft: WorkOrderEvidenceDraft): WorkOrderCriterionWindow | null {
  const start = draft.windowStart.trim()
  const end = draft.windowEnd.trim()
  const timezone = draft.windowTimezone.trim()
  if (start === '' && end === '' && timezone === '') return null
  return { start, end, timezone }
}

/** 提交前的本地结构校验；返回空数组才可提交。宿主仍会按当前版本 / 基线重新判定。 */
export function validateWorkOrderEvidenceDraft(
  detail: WorkOrderDetailView,
  draft: WorkOrderEvidenceDraft
): string[] {
  const summary = detail.summary
  const errors: string[] = []
  if (!summary.progress || summary.baselineVersion < 1) {
    return ['尚未确认基线，不能提交验收证据。']
  }
  const criterion = summary.criteria.find((entry) => entry.id === draft.criterionId) ?? null
  if (!criterion) errors.push('当前基线中不存在该条件，请刷新后重新选择。')
  if (draft.baselineVersion !== summary.baselineVersion) {
    errors.push('基线已从 v' + draft.baselineVersion + ' 变为 v' + summary.baselineVersion + '，请重新打开证据表单。')
  }
  if (draft.revision !== summary.revision) {
    errors.push('工单修订已从 r' + draft.revision + ' 变为 r' + summary.revision + '，请重新打开证据表单。')
  }
  if (draft.submittedBy.trim() === '') errors.push('提交人不能为空。')
  if (!Number.isFinite(Date.parse(draft.observedAt))) errors.push('观察时间必须是可解析的时间。')
  if (draft.sourceEventKey.trim() === '') errors.push('来源事件标识不能为空。')
  if (draft.scope.trim() === '') errors.push('scope 不能为空。')
  if (draft.source.trim() === '') errors.push('source 不能为空。')
  if (!criterion) return errors
  if (criterion.target.kind === 'number') {
    if (draft.actualValue.trim() === '' || !Number.isFinite(Number(draft.actualValue))) {
      errors.push('数值条件的实际值必须是有限数字。')
    }
  } else if (criterion.target.kind === 'boolean') {
    if (draft.actualValue !== 'true' && draft.actualValue !== 'false') {
      errors.push('布尔条件请选择 是 / 否。')
    }
  } else if (criterion.target.kind === 'manual') {
    if (!['passed', 'failed', 'true', 'false'].includes(draft.actualValue)) {
      errors.push('人工条件请选择 通过 / 未通过。')
    }
  } else if (criterion.target.kind === 'artifact') {
    if (draft.artifactId.trim() === '') errors.push('产物条件必须填写同项目的产物 ID。')
  }
  const windowParts = [draft.windowStart.trim(), draft.windowEnd.trim(), draft.windowTimezone.trim()]
  const filled = windowParts.filter((part) => part !== '').length
  if (filled > 0 && filled < 3) {
    errors.push('核验窗口需同时填写起点、终点与时区，或全部留空。')
  }
  if (filled === 3) {
    const startMs = Date.parse(draft.windowStart)
    const endMs = Date.parse(draft.windowEnd)
    if (!Number.isFinite(startMs)) errors.push('核验窗口起点必须是可解析的时间。')
    if (!Number.isFinite(endMs)) errors.push('核验窗口终点必须是可解析的时间。')
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs >= endMs) {
      errors.push('核验窗口起点必须早于终点。')
    }
  }
  return errors
}

function sameDraftWindow(criterion: WorkOrderCriterion, draft: WorkOrderEvidenceDraft): boolean {
  if (!criterion.window) {
    return draft.windowStart.trim() === '' && draft.windowEnd.trim() === '' && draft.windowTimezone.trim() === ''
  }
  return (
    Date.parse(criterion.window.start) === Date.parse(draft.windowStart) &&
    Date.parse(criterion.window.end) === Date.parse(draft.windowEnd) &&
    criterion.window.timezone.trim() === draft.windowTimezone.trim()
  )
}

/** 不阻止提交、但会明确告诉 CEO 这次证据将被判 SCOPE_MISMATCH 等的结果提醒。 */
export function getWorkOrderEvidenceDraftWarnings(
  detail: WorkOrderDetailView,
  draft: WorkOrderEvidenceDraft
): string[] {
  const criterion = detail.summary.criteria.find((entry) => entry.id === draft.criterionId)
  if (!criterion) return []
  const warnings: string[] = []
  if (draft.scope.trim() !== criterion.scope.trim()) {
    warnings.push('scope 与条件口径不一致：提交后该证据会被判 SCOPE_MISMATCH，条件仍为未知。')
  }
  if (draft.source.trim() !== criterion.source.trim()) {
    warnings.push('source 与条件来源不一致：提交后该证据会被判 SCOPE_MISMATCH，条件仍为未知。')
  }
  if (criterion.target.kind === 'number' && draft.unit.trim() !== criterion.target.unit) {
    warnings.push('单位与条件定义不一致：提交后该证据会被判 SCOPE_MISMATCH，条件仍为未知。')
  }
  if (!sameDraftWindow(criterion, draft)) {
    warnings.push('核验窗口与条件定义不一致：提交后该证据会被判 SCOPE_MISMATCH，条件仍为未知。')
  }
  if (criterion.target.kind === 'manual' && draft.submittedBy.trim() !== criterion.verifier.trim()) {
    warnings.push('人工条件须由约定 verifier「' + criterion.verifier + '」签收，否则会被判 MANUAL_VERIFIER_MISMATCH。')
  }
  if (detail.summary.state === 'closed' && detail.summary.acceptance?.acceptance) {
    warnings.push('工单已结案：提交新证据版本会让已签收快照进入待复核；旧快照与哈希保留。')
  }
  return warnings
}

/** 按当前详情 + 草稿构造提交请求（基线 / 修订取当前读数，验证由宿主重新做）。 */
export function buildWorkOrderSubmitEvidenceRequest(
  detail: WorkOrderDetailView,
  draft: WorkOrderEvidenceDraft
): WorkOrderSubmitEvidenceRequest {
  const criterion = detail.summary.criteria.find((entry) => entry.id === draft.criterionId)
  if (!criterion) throw new Error('当前基线中不存在验收条件: ' + draft.criterionId)
  const observedMs = Date.parse(draft.observedAt)
  if (!Number.isFinite(observedMs)) throw new Error('观察时间无效: ' + draft.observedAt)
  const request: WorkOrderSubmitEvidenceRequest = {
    projectId: detail.projectId,
    orderId: detail.orderId,
    baselineVersion: detail.summary.baselineVersion,
    expectedRevision: detail.summary.revision,
    criterionId: draft.criterionId,
    sourceEventKey: draft.sourceEventKey.trim(),
    observedAt: new Date(observedMs).toISOString(),
    submittedBy: draft.submittedBy.trim(),
    scope: draft.scope.trim(),
    source: draft.source.trim(),
    window: draftWindow(draft)
  }
  if (criterion.target.kind === 'number') {
    request.actualValue = Number(draft.actualValue)
    const unit = draft.unit.trim()
    if (unit !== '') request.unit = unit
  } else if (criterion.target.kind === 'boolean') {
    request.actualValue = draft.actualValue === 'true'
  } else if (criterion.target.kind === 'manual') {
    request.actualValue = draft.actualValue === 'passed' || draft.actualValue === 'true'
  } else {
    request.artifactId = draft.artifactId.trim()
  }
  const evidenceHash = draft.evidenceHash.trim()
  if (evidenceHash !== '') request.evidenceHash = evidenceHash
  const note = draft.note.trim()
  if (note !== '') request.note = note
  return request
}

export function toWorkOrderDateTimeLocalValue(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    'T' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes()) +
    ':' +
    pad(date.getSeconds())
  )
}

export function fromWorkOrderDateTimeLocalValue(value: string): string | null {
  if (value.trim() === '') return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

export type WorkOrderEvidenceErrorKind =
  | 'version_conflict'
  | 'baseline_conflict'
  | 'evidence_conflict'
  | 'evidence_invalid'
  | 'criterion_not_found'
  | 'no_baseline'
  | 'cross_project'
  | 'invalid_input'
  | 'not_found'
  | 'scope_mismatch'
  | 'evidence_missing'
  | 'evidence_rejected'
  | 'permission'
  | 'unknown'

export interface WorkOrderEvidenceErrorInfo {
  kind: WorkOrderEvidenceErrorKind
  code: string | null
  title: string
  message: string
  nextStep: string
  requiresRefresh: boolean
  retryable: boolean
}

function evidenceError(
  kind: WorkOrderEvidenceErrorKind,
  code: string | null,
  title: string,
  message: string,
  nextStep: string,
  requiresRefresh: boolean,
  retryable: boolean
): WorkOrderEvidenceErrorInfo {
  return { kind, code, title, message, nextStep, requiresRefresh, retryable }
}

function cleanEvidenceErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
    .replace(/^Error:\s*/, '')
    .trim()
}

function extractEvidenceErrorCode(message: string): string | null {
  const match = message.match(/^([A-Z][A-Z0-9_]{3,})\s*:/)
  return match ? match[1] : null
}

/** 把宿主 / IPC 错误映射为明确原因与下一步；失败时绝不当成功。 */
export function classifyWorkOrderEvidenceError(error: unknown): WorkOrderEvidenceErrorInfo {
  const message = cleanEvidenceErrorText(error)
  const code = extractEvidenceErrorCode(message)
  const fallback = evidenceError(
    'unknown',
    code,
    '提交证据失败，未确认成功',
    message,
    '请刷新详情确认证据列表与逐条件结果；以刷新后的宿主状态为准，不要重复提交。',
    true,
    true
  )
  switch (code) {
    case 'VERSION_CONFLICT':
      return evidenceError(
        'version_conflict',
        code,
        '工单版本已变化，证据未提交',
        message,
        '请刷新详情读取最新修订与状态，核对条件后重新打开证据表单。',
        true,
        true
      )
    case 'WORK_ORDER_BASELINE_VERSION_CONFLICT':
      return evidenceError(
        'baseline_conflict',
        code,
        '基线已更新，证据未提交',
        message,
        '请刷新详情读取当前基线版本与条件定义后重新提交证据。',
        true,
        true
      )
    case 'WORK_ORDER_EVIDENCE_CONFLICT':
      return evidenceError(
        'evidence_conflict',
        code,
        '证据版本或来源事件冲突，未提交',
        message,
        '已有相同来源事件但内容不同，或显式版本不大于当前版本。请刷新后换用新的来源事件标识，并让宿主自动递增版本。',
        true,
        true
      )
    case 'WORK_ORDER_EVIDENCE_INVALID':
      return evidenceError(
        'evidence_invalid',
        code,
        '证据内容无效',
        message,
        '核对实际值类型、产物引用与证据哈希后重试。',
        false,
        true
      )
    case 'WORK_ORDER_CRITERION_NOT_FOUND':
      return evidenceError(
        'criterion_not_found',
        code,
        '当前基线中没有这个条件',
        message,
        '请刷新详情，确认当前基线的条件列表后重新选择。',
        true,
        true
      )
    case 'WORK_ORDER_NO_BASELINE':
      return evidenceError(
        'no_baseline',
        code,
        '尚未确认基线，不能提交证据',
        message,
        '请先确认基线提案，再按条件录入证据。',
        true,
        false
      )
    case 'CROSS_PROJECT_REFERENCE':
      return evidenceError(
        'cross_project',
        code,
        '引用不属于当前工单项目',
        message,
        '产物的 artifactId 必须属于当前项目；请改选本项目的产物后重试。',
        false,
        true
      )
    case 'WORK_ORDER_INVALID_INPUT':
      return evidenceError(
        'invalid_input',
        code,
        '证据请求参数无效',
        message,
        '请检查填写内容（必填项、数字、时间）并重新提交。',
        false,
        false
      )
    case 'WORK_ORDER_NOT_FOUND':
    case 'WORK_ORDER_EVIDENCE_NOT_FOUND':
      return evidenceError(
        'not_found',
        code,
        '工单或证据不存在',
        message,
        '请刷新列表确认工单仍在当前项目中。',
        true,
        false
      )
    case 'SCOPE_MISMATCH':
      return evidenceError(
        'scope_mismatch',
        code,
        '证据口径不符，条件仍未通过',
        message,
        '请按条件约定的范围、来源、单位与核验窗口重新提交证据。',
        true,
        true
      )
    case 'EVIDENCE_MISSING':
      return evidenceError(
        'evidence_missing',
        code,
        '缺少有效证据，不能视为达成',
        message,
        '请按条件口径补齐证据并重新评估。',
        true,
        true
      )
    case 'MANUAL_VERIFIER_MISMATCH':
    case 'ARTIFACT_NOT_VERIFIED':
    case 'EVIDENCE_INVALID':
    case 'EVIDENCE_REVOKED':
      return evidenceError(
        'evidence_rejected',
        code,
        '证据未通过核验，条件仍未通过',
        message,
        '查看逐条件缺口，补齐或更正证据后重新评估。',
        true,
        true
      )
  }
  if (/权限|无权|access denied|forbidden|unauthori[sz]ed/i.test(message)) {
    return evidenceError(
      'permission',
      code,
      '无权限提交证据',
      message,
      '请向项目负责人申请操作权限后再试。',
      true,
      false
    )
  }
  return fallback
}

/** 提交成功后的文案：说清写入了哪个证据版本以及重新评估后的逐条件结果，不把写入当签收。 */
export function describeWorkOrderEvidenceSubmitSuccess(
  result: WorkOrderSubmitEvidenceResult
): string {
  const evidence = result.evidence
  const progress = result.detail.summary.progress
  const row = progress?.results.find((item) => item.criterionId === evidence.criterionId) ?? null
  const parts: string[] = []
  if (result.inserted) {
    parts.push('已提交证据 v' + evidence.version + '（条件 ' + evidence.criterionId + '）')
    if (result.supersededEvidenceId) parts.push('旧证据已标记为已被替代')
  } else {
    parts.push('相同来源事件的证据已存在（v' + evidence.version + '），未重复写入')
  }
  if (row) {
    let line = '重新评估：' + WORK_ORDER_RESULT_STATUS_LABEL[row.status]
    if (row.status !== 'passed' && row.code) line += '（' + row.code + '）'
    if (row.reason) line += ' · ' + row.reason
    parts.push(line)
  }
  if (progress) {
    parts.push(
      '当前评估：' +
        WORK_ORDER_OUTCOME_LABEL[progress.outcome] +
        '；必需通过 ' +
        progress.requiredPassedCount +
        '/' +
        progress.criteriaRequired
    )
  }
  if (result.detail.summary.acceptance?.needsReview) {
    parts.push('旧签收快照待复核，当前结论不沿用')
  }
  parts.push('评估不是签收结论')
  return parts.join('；') + '。'
}

