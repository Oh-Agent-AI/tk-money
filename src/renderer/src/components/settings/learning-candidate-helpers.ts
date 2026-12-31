import type {
  LearningCandidateGovernanceStatus,
  LearningCandidateOverview,
  LearningCandidateTargetType,
  LearningCandidateView
} from '@shared/organization-learning-contracts'
import type { TeamDigestOrigin, TeamSourceRef } from '@shared/team-memory-contracts'

export function learningTargetTypeLabel(targetType: LearningCandidateTargetType): string {
  switch (targetType) {
    case 'knowledge':
      return '知识经验'
    case 'skill_change':
      return '技能修订提案'
    case 'regression_check':
      return '回归检查提案'
  }
}

export function learningGovernanceStatusLabel(status: LearningCandidateGovernanceStatus): string {
  switch (status) {
    case 'proposed':
      return '待审阅'
    case 'approved':
      return '已批准'
    case 'stale':
      return '已过期/失效'
    case 'superseded':
      return '已被替代'
    case 'rejected':
      return '已拒绝'
    case 'revoked':
      return '已撤回'
  }
}

export function learningOriginLabel(origin: TeamDigestOrigin): string {
  switch (origin) {
    case 'host':
      return '宿主核实'
    case 'model':
      return '模型推断（待核实）'
    case 'user':
      return '人工记录'
  }
}

export function shortCandidateHash(hash: string): string {
  const clean = hash.trim()
  return clean.length > 10 ? clean.slice(0, 10) : clean
}

export function formatSourceRefLabel(ref: TeamSourceRef): string {
  return `${ref.kind}:${ref.id} (v${ref.version})`
}

export function learningSummaryLine(overview: LearningCandidateOverview): string {
  return `政策 ${overview.policyVersion} · 待审阅 ${overview.counts.proposed} · 已批准 ${overview.counts.approved}（可复用经验 ${overview.approvedKnowledgeCount} / 治理任务 ${overview.governanceTaskCount}） · 过期 ${overview.counts.stale}`
}

export function candidatePromotionNote(item: LearningCandidateView): string | null {
  if (!item.approval) return null
  if (item.targetType === 'knowledge' && item.approval.memoryId) {
    return item.isCurrentForRecall
      ? `已晋升为已批准经验（${item.approval.memoryId}，hash ${shortCandidateHash(item.approval.memoryContentHash ?? '')}），下一轮规划可引用`
      : `原已晋升经验（${item.approval.memoryId}），当前不可继续召回`
  }
  if (item.approval.governanceTaskId) {
    return `已生成治理任务（${item.approval.governanceTaskId}），须经人工与 D5 验收后方可实施`
  }
  return null
}

export const LEARNING_CANDIDATE_INTRO =
  '从同项目已核实终态回执（成功或失败）、WorkBrief 与 D5 质检报告提取。软经验经人工批准指定版本和哈希后才可召回；硬护栏批准仅生成治理任务，验收前不生效。'
export const LEARNING_CANDIDATE_EMPTY =
  '暂无组织学习候选。任务真实验收完成、失败、独立质检判定需修改，或点击「扫描候选」后，符合证据要求的项会在此待审阅。'

export function terminalRecallLabel(item: LearningCandidateView): string {
  if (item.governanceStatus === 'proposed') return '待审批 · 不召回'
  if (item.governanceStatus !== 'approved') return '当前不可召回'
  if (item.approval?.governanceTaskId) return '治理任务 · 规则未激活'
  return item.isCurrentForRecall ? '已批准 · 可召回' : '当前不可召回'
}