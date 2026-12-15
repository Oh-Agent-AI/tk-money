import type { Objective, Retrospective } from '../../shared/contracts'
import { writeMemoryFileSync } from '../memory/memory-file'
import { withTransaction } from '../db/store-shared'
import type { AdeStore } from '../db/store'

// ==================== 复盘审阅与卡片摘要（Bot 卡片与 CEO 面板共用） ====================

export function approveRetroById(
  store: AdeStore,
  retroId: string,
  note?: string | null
): Retrospective {
  const retro = store.getRetrospective(retroId)
  if (!retro) {
    throw new Error(`复盘报告不存在: ${retroId}`)
  }
  if (retro.reviewStatus === 'approved') {
    // 幂等：经验只写一次，重复确认不重复入记忆。
    // 也绝不回写 approvedContentHash：后来被编辑（或改回原文）的记忆保持待确认，
    // 只能由用户走 reconfirmProjectMemoryContent 显式确认新版本。
    return retro
  }
  if (retro.reviewStatus !== 'pending' || store.listRetrospectives(retro.objectiveId)[0]?.id !== retroId) {
    throw new Error('只能确认最新且仍待审阅的复盘')
  }
  const lessons = [...new Set((retro.report.lessons ?? []).map((lesson) => lesson.trim()).filter(Boolean))]
  const updated = withTransaction(store, () => {
    const accepted = store.setRetrospectiveReview(retroId, 'approved', note ?? null)
    const memories = lessons.map((lesson) => store.createProjectMemory({
      projectId: accepted.projectId,
      content: lesson,
      sourceRetrospectiveId: accepted.id
    }))
    store.recordAudit({
      projectId: accepted.projectId,
      actor: 'ceo',
      action: 'okr.retro_approved',
      eventType: 'okr',
      decision: 'allowed',
      reason: note ?? '确认复盘，经验写入项目记忆',
      metadataJson: JSON.stringify({
        retrospectiveId: accepted.id,
        lessonCount: memories.length,
        memoryIds: memories.map(({ id }) => id),
        evidence: memories.map(({ id, approvedContentHash }) => ({ memoryId: id, contentHash: approvedContentHash }))
      })
    })
    return accepted
  })
  if (lessons.length > 0) writeMemoryFileSync(store, updated.projectId)
  return updated
}

export function rejectRetroById(
  store: AdeStore,
  retroId: string,
  note?: string | null
): Retrospective {
  const retro = store.getRetrospective(retroId)
  if (!retro) {
    throw new Error(`复盘报告不存在: ${retroId}`)
  }
  if (retro.reviewStatus === 'rejected') {
    return retro
  }
  if (retro.reviewStatus !== 'pending') throw new Error('已确认的复盘不能直接退回，请创建新复盘')
  const updated = store.setRetrospectiveReview(retroId, 'rejected', note ?? null)
  store.recordAudit({
    projectId: updated.projectId,
    actor: 'ceo',
    action: 'okr.retro_rejected',
    eventType: 'okr',
    decision: 'allowed',
    reason: note ?? 'CEO 退回复盘，需重新生成',
    metadataJson: JSON.stringify({ retrospectiveId: updated.id })
  })
  return updated
}

function verdictText(verdict: string): string {
  switch (verdict) {
    case 'achieved':
      return '达标'
    case 'partial':
      return '部分达成'
    case 'missed':
      return '未达成'
    case 'no_data':
      return '尚无数据'
    default:
      return verdict
  }
}

/** 复盘卡片的正文：报告的可读摘要 */
export function buildRetroSummary(objective: Objective, report: Retrospective['report']): string {
  const lines: string[] = [
    `【周期复盘】「${objective.title}」已结束（${objective.cycleStart} ~ ${objective.cycleEnd}）`,
    `- 整体得分：${report.score.score?.toFixed(2) ?? '无数据'}（${verdictText(report.score.verdict)}；有数据 ${report.score.evaluatedCount} 条，无数据 ${report.score.missingDataCount} 条）`
  ]
  lines.push('- 关键结果：')
  for (const kr of report.keyResults) {
    const actual = kr.actual == null ? '无数据' : String(Math.round(kr.actual * 100) / 100)
    const score = kr.score == null ? '无数据' : kr.score.toFixed(2)
    lines.push(`  - ${kr.title}：实际 ${actual} / 目标 ${kr.target} ${kr.unit}，得分 ${score}`)
  }
  if (report.lessons.length > 0) {
    lines.push('- 经验（确认后写入项目记忆）：')
    for (const lesson of report.lessons.slice(0, 3)) {
      lines.push(`  - ${lesson}`)
    }
  }
  lines.push('- 确认后经验会写入项目记忆；选择「需要修改」可退回重新生成。')
  return lines.join('\n')
}
