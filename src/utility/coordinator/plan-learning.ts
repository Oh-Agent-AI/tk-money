import { z } from 'zod'
import type { PlanLearning, ProjectMemoryEntry } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { promptContentHash } from '../executor/skill-prompt'

export const PlanLearningProposalSchema = z.object({
  evidenceRefs: z.array(z.string().trim().min(1)).min(1).max(30),
  hypotheses: z.array(z.string().trim().min(1).max(1000)).min(1).max(10),
  verificationPlan: z.string().trim().min(1).max(2000)
}).strict()

export type LearningProposal = z.infer<typeof PlanLearningProposalSchema>
export type ConfirmedLesson = { memory: ProjectMemoryEntry; retrospectiveId: string; contentHash: string }

export class LearningProposalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LearningProposalError'
  }
}

export function confirmedLessons(store: AdeStore, projectId: string, entries: ProjectMemoryEntry[]): ConfirmedLesson[] {
  return entries.flatMap((memory) => {
    if (memory.projectId !== projectId || memory.source !== 'retro' || !memory.sourceRetrospectiveId ||
        !memory.approvedContentHash || promptContentHash(memory.content) !== memory.approvedContentHash) return []
    const retro = store.getRetrospective(memory.sourceRetrospectiveId)
    if (retro?.projectId !== projectId || retro.reviewStatus !== 'approved') return []
    return [{ memory, retrospectiveId: retro.id, contentHash: memory.approvedContentHash }]
  })
}

export function validatePlanLearning(proposal: LearningProposal, lessons: ConfirmedLesson[]): PlanLearning {
  const byId = new Map(lessons.map((lesson) => [lesson.memory.id, lesson]))
  return {
    evidence: [...new Set(proposal.evidenceRefs)].map((memoryId) => {
      const lesson = byId.get(memoryId)
      if (!lesson) throw new LearningProposalError('下一轮计划引用了本次未提供的已确认经验，请重新规划')
      return { memoryId, retrospectiveId: lesson.retrospectiveId, contentHash: lesson.contentHash }
    }),
    hypotheses: [...new Set(proposal.hypotheses)],
    verificationPlan: proposal.verificationPlan
  }
}

export function assertPlanLearningCurrent(store: AdeStore, projectId: string, learning: PlanLearning): void {
  const available = new Map(confirmedLessons(store, projectId, store.listProjectMemory(projectId))
    .map((lesson) => [lesson.memory.id, lesson]))
  for (const evidence of learning.evidence) {
    const lesson = available.get(evidence.memoryId)
    if (!lesson || lesson.retrospectiveId !== evidence.retrospectiveId ||
        lesson.contentHash !== evidence.contentHash) {
      throw new Error('计划引用的复盘经验已修改或删除，请重新制定计划')
    }
  }
}
