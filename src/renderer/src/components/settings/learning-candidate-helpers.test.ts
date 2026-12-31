import { describe, expect, it } from 'vitest'
import type {
  LearningCandidateOverview,
  LearningCandidateView
} from '@shared/organization-learning-contracts'
import {
  candidatePromotionNote,
  LEARNING_CANDIDATE_INTRO,
  LEARNING_CANDIDATE_EMPTY,
  terminalRecallLabel,
  formatSourceRefLabel,
  learningGovernanceStatusLabel,
  learningOriginLabel,
  learningSummaryLine,
  learningTargetTypeLabel,
  shortCandidateHash
} from './learning-candidate-helpers'

function sampleCandidate(overrides: Partial<LearningCandidateView> = {}): LearningCandidateView {
  return {
    id: 'tmd_1',
    projectId: 'proj_1',
    kind: 'memory_candidate',
    topic: 'org_learning:knowledge:abcd',
    contextKey: 'org_learning',
    audienceRef: 'project',
    origin: 'host',
    state: 'proposed',
    revision: 1,
    inputHash: 'abcdef1234567890',
    policyVersion: 'org-learning-v1',
    planVersion: 1,
    sourceRefs: [{ kind: 'task', id: 'task_1', version: 2 }],
    payload: { facts: [], suggestions: [], openQuestions: [], nextActions: [] },
    updatedAt: '2026-12-30T12:00:00.000Z',
    targetType: 'knowledge',
    triggerSource: 'task_failed',
    problem: '重复发帖失败',
    suggestion: '发帖前核对去重清单',
    appliesWhen: 'taskType=publish; role=channel_tiktok',
    scope: 'project',
    hostFacts: [{ text: '宿主失败事实', refs: [0], sourceKind: 'task' }],
    modelInferences: [],
    evidenceSummary: {
      taskIds: ['task_1'],
      runIds: [],
      artifactIds: [],
      decisionIds: [],
      reviewInstanceId: null,
      reviewReportArtifactId: null,
      reviewEvidenceArtifactIds: [],
      workBriefTurnIds: [],
      failureSignature: 'sig',
      recurrenceCount: 1
    },
    governanceStatus: 'proposed',
    approval: null,
    rejection: null,
    revocation: null,
    auditTrail: [],
    isCurrentForRecall: false,
    stalenessReason: null,
    canApprove: true,
    canReject: true,
    canRevoke: false,
    ...overrides
  }
}

describe('组织学习候选展示纯函数', () => {
  it('清晰区分目标类型、审批状态、来源类型与截断哈希', () => {
    expect(learningTargetTypeLabel('knowledge')).toBe('知识经验')
    expect(learningTargetTypeLabel('skill_change')).toBe('技能修订提案')
    expect(learningTargetTypeLabel('regression_check')).toBe('回归检查提案')

    expect(learningGovernanceStatusLabel('proposed')).toBe('待审阅')
    expect(learningGovernanceStatusLabel('approved')).toBe('已批准')
    expect(learningGovernanceStatusLabel('stale')).toBe('已过期/失效')
    expect(learningGovernanceStatusLabel('revoked')).toBe('已撤回')

    expect(learningOriginLabel('host')).toBe('宿主核实')
    expect(learningOriginLabel('model')).toBe('模型推断（待核实）')
    expect(shortCandidateHash('abcdef1234567890')).toBe('abcdef1234')
    expect(formatSourceRefLabel({ kind: 'artifact', id: 'ast_1', version: 3 })).toBe('artifact:ast_1 (v3)')
  })

  it('汇总行与晋升提示准确区分已批准可复用经验与治理任务', () => {
    const overview: LearningCandidateOverview = {
      projectId: 'proj_1',
      policyVersion: 'org-learning-v2',
      asOf: '2026-12-30T12:00:00.000Z',
      items: [],
      withheldCount: 0,
      counts: { proposed: 2, approved: 3, stale: 1, rejected: 0, revoked: 1 },
      approvedKnowledgeCount: 2,
      governanceTaskCount: 1
    }
    expect(learningSummaryLine(overview)).toContain('政策 org-learning-v2')
    expect(learningSummaryLine(overview)).toContain('可复用经验 2 / 治理任务 1')

    const knowledgeApproved = sampleCandidate({
      state: 'current',
      governanceStatus: 'approved',
      isCurrentForRecall: true,
      approval: {
        approvedRevision: 1,
        approvedInputHash: 'abcdef1234567890',
        approvedBy: 'tmm_user',
        approvedAt: '2026-12-30T12:05:00.000Z',
        note: '批准',
        retrospectiveId: 'retro_1',
        memoryId: 'mem_1',
        memoryContentHash: '1234567890abcdef',
        governanceTaskId: null,
        governanceArtifactId: null
      }
    })
    expect(candidatePromotionNote(knowledgeApproved)).toContain('mem_1')
    expect(candidatePromotionNote(knowledgeApproved)).toContain('下一轮规划可引用')

    const govApproved = sampleCandidate({
      targetType: 'skill_change',
      state: 'current',
      governanceStatus: 'approved',
      approval: {
        approvedRevision: 1,
        approvedInputHash: 'abcdef1234567890',
        approvedBy: 'tmm_user',
        approvedAt: '2026-12-30T12:05:00.000Z',
        note: '立项',
        retrospectiveId: null,
        memoryId: null,
        memoryContentHash: null,
        governanceTaskId: 'task_gov_1',
        governanceArtifactId: 'ast_prop_1'
      }
    })
    expect(candidatePromotionNote(govApproved)).toContain('task_gov_1')
    expect(candidatePromotionNote(govApproved)).toContain('D5 验收')
  })
})

describe('终态复盘入口文案与实际召回状态', () => {
  it('明确纳入成功或失败回执且不把治理任务说成规则已激活', () => {
    expect(LEARNING_CANDIDATE_INTRO).toContain('成功或失败')
    expect(LEARNING_CANDIDATE_INTRO).toContain('硬护栏批准仅生成治理任务')
    expect(LEARNING_CANDIDATE_EMPTY).toContain('真实验收完成')
    expect(terminalRecallLabel(sampleCandidate({ governanceStatus: 'proposed', isCurrentForRecall: false }))).toBe('待审批 · 不召回')
    expect(terminalRecallLabel(sampleCandidate({ governanceStatus: 'approved', isCurrentForRecall: true }))).toBe('已批准 · 可召回')
    const hardApproved = sampleCandidate({
      governanceStatus: 'approved', isCurrentForRecall: false, targetType: 'regression_check',
      approval: { approvedRevision: 1, approvedInputHash: 'hash', approvedBy: 'human', approvedAt: '2026-12-30',
        note: '仅治理', retrospectiveId: null, memoryId: null, memoryContentHash: null,
        governanceTaskId: 'task_governance', governanceArtifactId: 'ast_proposal' }
    })
    expect(terminalRecallLabel(hardApproved)).toBe('治理任务 · 规则未激活')
    expect(terminalRecallLabel(sampleCandidate({ governanceStatus: 'stale', isCurrentForRecall: false }))).toBe('当前不可召回')
  })
})