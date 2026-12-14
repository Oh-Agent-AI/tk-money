import type { PlanLearning, ProjectMemoryEntry } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { promptContentHash } from '../executor/skill-prompt'

export type ConfirmedLesson = { memory: ProjectMemoryEntry; retrospectiveId: string }

export function confirmedLessons(store: AdeStore, projectId: string, entries: ProjectMemoryEntry[]): ConfirmedLesson[] {
  return entries.flatMap((memory) => {
    if (memory.projectId !== projectId || memory.source !== 'retro' || !memory.sourceRetrospectiveId) return []
    const retro = store.getRetrospective(memory.sourceRetrospectiveId)
    if (retro?.projectId !== projectId || retro.reviewStatus !== 'approved') return []
    return [{ memory, retrospectiveId: retro.id }]
  })
}

export function parsePlanLearning(summary: string, lessons: ConfirmedLesson[]): PlanLearning {
  const line = (label: string) => summary.split('\n')
    .map((value) => value.trim().replace(/^[-*•]\s+/, '').replace(/\*\*/g, ''))
    .find((value) => value.startsWith(label + '：') || value.startsWith(label + ':'))
    ?.slice(label.length + 1).trim()
  const references = [...new Set(line('经验引用')?.match(/\bmem_[a-f0-9]+\b/g) ?? [])]
  const hypothesis = line('待验证假设')
  const verification = line('验证方式')
  if (!references.length || !hypothesis || !verification) {
    throw new Error('下一轮计划须列出已确认经验的记忆 ID、待验证假设和验证方式')
  }
  const byId = new Map(lessons.map((lesson) => [lesson.memory.id, lesson]))
  return {
    evidence: references.map((memoryId) => {
      const lesson = byId.get(memoryId)
      if (!lesson) throw new Error('下一轮计划引用了本次未提供的已确认经验，请重新规划')
      return { memoryId, retrospectiveId: lesson.retrospectiveId, contentHash: promptContentHash(lesson.memory.content) }
    }),
    hypothesis,
    verification
  }
}

export function assertPlanLearningCurrent(store: AdeStore, projectId: string, learning: PlanLearning): void {
  const available = new Map(confirmedLessons(store, projectId, store.listProjectMemory(projectId))
    .map((lesson) => [lesson.memory.id, lesson]))
  for (const evidence of learning.evidence) {
    const lesson = available.get(evidence.memoryId)
    if (!lesson || lesson.retrospectiveId !== evidence.retrospectiveId ||
        promptContentHash(lesson.memory.content) !== evidence.contentHash) {
      throw new Error('计划引用的复盘经验已修改或删除，请重新制定计划')
    }
  }
}
