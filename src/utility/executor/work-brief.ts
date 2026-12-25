/**
 * 成员工作简报的自述清洗（规格 §2.2）。
 *
 * 纯函数、不读库：产物归属由调用方传入本轮真实登记的产物清单。两个执行器（推理模式与
 * 工作区模式）共用。铁律：清洗绝不抛错到交付层——成员没填、填错、填了无效内容，交付照常；
 * 形状不对就丢弃或截断并打标。
 *
 * 状态判定：
 * - 成员没填 brief（undefined）→ missing；
 * - brief 不是对象（字符串、数组、null 等）→ invalid；
 * - brief 是对象但识别字段的值类型不对（乱写）→ 丢掉字段；若清洗后一个字段都没剩下，
 *   只要存在过「类型不对的值」就记 invalid，全是空白/空数组则视为没填（missing）。
 */
import {
  WORK_BRIEF_ISSUE_TYPES,
  WORK_BRIEF_SELF_REPORT_LIMITS,
  type SanitizedWorkBriefSelfReport,
  type WorkBriefIssueType,
  type WorkBriefSelfReport
} from '../../shared/work-brief'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanTextField(
  value: unknown,
  limit: number,
  sawGarbage: { value: boolean },
  truncated: { value: boolean }
): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    sawGarbage.value = true
    return null
  }
  const text = value.trim()
  if (!text) return null
  if (text.length > limit) {
    truncated.value = true
    return text.slice(0, limit)
  }
  return text
}

function cleanIssues(value: unknown, truncated: { value: boolean }, sawGarbage: { value: boolean }): WorkBriefSelfReport['issues'] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    sawGarbage.value = true
    return []
  }
  const issues: WorkBriefSelfReport['issues'] = []
  for (const entry of value) {
    if (!isPlainObject(entry) || typeof entry.text !== 'string' || !entry.text.trim()) {
      sawGarbage.value = true
      continue
    }
    const type = WORK_BRIEF_ISSUE_TYPES.includes(entry.type as WorkBriefIssueType)
      ? (entry.type as WorkBriefIssueType)
      : 'other'
    const text = entry.text.trim()
    if (text.length > WORK_BRIEF_SELF_REPORT_LIMITS.issueText) {
      truncated.value = true
      issues.push({ type, text: text.slice(0, WORK_BRIEF_SELF_REPORT_LIMITS.issueText) })
    } else {
      issues.push({ type, text })
    }
    if (issues.length >= WORK_BRIEF_SELF_REPORT_LIMITS.issues) break
  }
  if (Array.isArray(value) && value.length > WORK_BRIEF_SELF_REPORT_LIMITS.issues) {
    truncated.value = true
  }
  return issues
}

function cleanOutputs(
  value: unknown,
  validOutputs: ReadonlyArray<{ artifactId: string; versionNo: number }>,
  outputsDropped: { value: number },
  sawGarbage: { value: boolean }
): WorkBriefSelfReport['outputs'] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    sawGarbage.value = true
    return []
  }
  const valid = new Set(validOutputs.map((output) => `${output.artifactId}#${output.versionNo}`))
  const outputs: WorkBriefSelfReport['outputs'] = []
  for (const entry of value) {
    const artifactId = isPlainObject(entry) && typeof entry.artifactId === 'string' ? entry.artifactId : null
    const versionNo = isPlainObject(entry) && typeof entry.versionNo === 'number' && Number.isFinite(entry.versionNo)
      ? entry.versionNo
      : null
    if (!artifactId || versionNo === null || !valid.has(`${artifactId}#${versionNo}`)) {
      outputsDropped.value += 1
      continue
    }
    if (outputs.length >= WORK_BRIEF_SELF_REPORT_LIMITS.outputs) {
      outputsDropped.value += 1
      continue
    }
    outputs.push({ artifactId, versionNo })
  }
  return outputs
}

/**
 * 清洗成员自述。brief 缺省（undefined）或显式 null 都按没填处理（JSON Schema 允许 null，
 * 意思是「没有就留空」）；形状不对绝不抛错，只降级并打标。
 * validOutputs 是本任务名下真实存在的产物版本（artifactId + versionNo）；
 * 自述里引用的产物必须在这个清单里才保留，其余剔除并计入 outputsDropped。
 */
export function sanitizeWorkBriefSelfReport(input: {
  brief: unknown
  validOutputs: ReadonlyArray<{ artifactId: string; versionNo: number }>
}): SanitizedWorkBriefSelfReport {
  const { brief, validOutputs } = input
  if (brief === undefined || brief === null) return { selfReport: null, status: 'missing' }
  if (!isPlainObject(brief)) return { selfReport: null, status: 'invalid' }

  const sawGarbage = { value: false }
  const truncated = { value: false }
  const outputsDropped = { value: 0 }

  const done = cleanTextField(brief.done, WORK_BRIEF_SELF_REPORT_LIMITS.done, sawGarbage, truncated)
  const remaining = cleanTextField(brief.remaining, WORK_BRIEF_SELF_REPORT_LIMITS.remaining, sawGarbage, truncated)
  const needsDecision = cleanTextField(brief.needsDecision, WORK_BRIEF_SELF_REPORT_LIMITS.needsDecision, sawGarbage, truncated)
  const nextStep = cleanTextField(brief.nextStep, WORK_BRIEF_SELF_REPORT_LIMITS.nextStep, sawGarbage, truncated)
  const issues = cleanIssues(brief.issues, truncated, sawGarbage)
  const outputs = cleanOutputs(brief.outputs, validOutputs, outputsDropped, sawGarbage)

  const hasContent = Boolean(done || remaining || needsDecision || nextStep || issues.length > 0 || outputs.length > 0)
  if (!hasContent) {
    // 全是空白或没填 → 没有自述；出现过类型不对的值 → 成员填了但乱写，记 invalid。
    return { selfReport: null, status: sawGarbage.value || outputsDropped.value > 0 ? 'invalid' : 'missing' }
  }
  const selfReport: WorkBriefSelfReport = {
    done: done ?? '',
    remaining,
    issues,
    needsDecision,
    nextStep,
    outputs,
    truncated: truncated.value,
    outputsDropped: outputsDropped.value
  }
  return { selfReport, status: 'provided' }
}
