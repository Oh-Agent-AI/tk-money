import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { AgentRun, Asset, Task } from '../../shared/contracts'
import type { TerminalLearningFeedback } from '../../shared/organization-learning-contracts'
import type { AdeStore } from '../db/store'

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024

/** Do not read arbitrary paths or contents: local project asset root, bounded regular files, SHA only. */
function verifiedReceipt(store: AdeStore, task: Task, run: AgentRun, asset: Asset | null): asset is Asset {
  if (!asset || asset.projectId !== task.projectId || asset.taskId !== task.id || asset.runId !== run.id ||
      asset.verificationStatus !== 'verified' || !/^[a-f0-9]{64}$/i.test(asset.sha256)) return false
  const project = store.getProject(task.projectId)
  if (!project) return false
  try {
    const root = realpathSync(project.assetRootDir)
    const path = realpathSync(asset.filePath)
    const rel = relative(root, path)
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return false
    const stat = statSync(path)
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_RECEIPT_BYTES) return false
    return createHash('sha256').update(readFileSync(path)).digest('hex') === asset.sha256.toLowerCase()
  } catch { return false }
}

const hardGuards = [
  { pattern: /(?:deadline|180s|180 秒).{0,45}(?:propagat|贯通|传递|未生效|budget)/i, rule: '统一传递绝对 deadline 与剩余预算；超期返回真实停止状态。', check: '注入 180s deadline，验证子调用不越界、超时不报成功。' },
  { pattern: /(?:empty screenshot|空截图|截图.{0,12}(?:空白|零字节))/i, rule: '截图证据必须通过非空、有效编码及可视验收。', check: '注入空截图与无效 PNG，验证验收拒绝并保留失败回执。' },
  { pattern: /(?:receipt[_ ]unknown|unknown receipt|回执.{0,20}(?:未知|不确定)|失败回执.{0,20}对账)/i, rule: '未知或失败的外部回执只进入对账；不盲目重发、不冒称成功。', check: '注入未知回执及重复重试，确认仅一次副作用且对账前不得成功。' },
  { pattern: /(?:无证据金额|金额.{0,20}(?:无证据|未核实)|unverified cost|cost.{0,20}unknown)/i, rule: '无凭证的费用保持未知，禁止默认写零或未经核实金额。', check: '注入缺失成本凭证与重复回执，验证账本不伪造、不重复计费。' },
  { pattern: /(?:concurrency cap|并发.{0,20}(?:上限|超限|cap))/i, rule: '宿主必须原子执行并发上限，拒绝超量领取。', check: '并发争用与重启后核验运行数不越 cap。' }
] as const

/** No model call; derive observations from the latest settled run, never from private chat or prose summary. */
export function terminalFeedbackForTask(store: AdeStore, projectId: string, task: Task): TerminalLearningFeedback | null {
  if (task.projectId !== projectId || !['done','failed'].includes(task.status)) return null
  const run = store.listAgentRuns(task.id)[0]
  if (!run || run.projectId !== projectId || run.taskId !== task.id || !run.finishedAt ||
      !Number.isFinite(Date.parse(run.finishedAt))) return null
  const outcome = task.status === 'done' ? 'succeeded' : 'failed'
  if (run.status !== outcome) return null
  const stopBlocked = Boolean(run.stopBlockedAt || run.stopBlockedReason)
  if (outcome === 'succeeded' && stopBlocked) return null
  const evidence: TerminalLearningFeedback['evidence'] = []
  if (outcome === 'succeeded') {
    // Successful lessons require a real, verified, versioned deliverable bound to this exact run.
    // If the task elected a target, that exact asset must be verified.
    const ids = task.targetArtifactId ? [task.targetArtifactId] : [...new Set(run.artifactIds)].slice(0, 5)
    if (!ids.length || ids.some(id => !run.artifactIds.includes(id))) return null
    for (const id of ids) {
      const asset = store.getAsset(id)
      if (!verifiedReceipt(store, task, run, asset)) return null
      evidence.push({ artifactId: asset.id, version: asset.versionNo, sha256: asset.sha256.toLowerCase() })
    }
  }
  const symptom = (task.errorMessage || run.errorMessage || task.blockedReason || '宿主记录失败，未记录独立归因').slice(0, 300)
  const guard = outcome === 'failed' ? hardGuards.find(g => g.pattern.test(symptom)) : undefined
  return {
    sourceRunId: run.id,
    outcome,
    finishedAt: run.finishedAt,
    stopBlocked,
    phenomenon: outcome === 'succeeded'
      ? '宿主 Task 已签收完成，最新 Run 成功结束且交付文件通过版本和哈希校验。'
      : '宿主 Task 与最新 Run 均记录失败：' + symptom,
    rootCause: outcome === 'succeeded' ? '不适用：仅确认结果，不能由成功推断成功原因。' : '待核实：宿主失败现象≠根因；需要复盘或复现证据。',
    rootCauseStatus: outcome === 'succeeded' ? 'not_applicable' : 'unverified',
    proposedFix: guard?.rule ?? (outcome === 'succeeded' ? '复用已验证交付验收步骤，保留独立证据。' : '先复现失败，核对源证据，提出并审核具体修复。'),
    verification: guard?.check ?? (outcome === 'succeeded' ? '已核验本次文件哈希及宿主签收；下一次仍需独立验收。' : '未验证修复；需新增独立回归证据后再判定。'),
    suggestedRule: guard?.rule ?? (outcome === 'succeeded' ? '同类交付完成时保留版本化验收回执和有效文件哈希。' : '同类任务先核实失败现象再决策，禁止用自述替代证据。'),
    ruleKind: guard ? 'hard_guard_proposal' : 'soft_guidance',
    riskScope: 'project',
    evidence
  }
}

/** Revalidate terminal evidence at approval/recall; a later run, lost file or changed bytes invalidates it. */
export function terminalFeedbackCurrent(store: AdeStore, projectId: string, taskId: string, feedback: TerminalLearningFeedback): boolean {
  const task = store.getTask(taskId)
  if (!task) return false
  const current = terminalFeedbackForTask(store, projectId, task)
  return current !== null && JSON.stringify(current) === JSON.stringify(feedback)
}