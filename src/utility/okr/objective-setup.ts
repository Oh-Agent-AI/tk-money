import type { Objective, OkrDraft } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { addDays, toDayStr } from './dates'

// ==================== 草案落库（Bot 确认计划与 CEO 面板共用） ====================

/**
 * 用一份 OKR 草案创建目标与关键结果。
 * 校验先行：任何一条 KR 不合格都不会留下半截周期。
 */
export function createObjectiveFromDraft(
  store: AdeStore,
  projectId: string,
  draft: OkrDraft,
  source: Objective['source'],
  at: Date = new Date()
): Objective {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`项目不存在: ${projectId}`)
  }
  const active = store.getActiveObjective(projectId)
  if (active) {
    throw new Error(
      `已有进行中的周期「${active.title}」（${active.cycleStart} ~ ${active.cycleEnd}），请先结束当前周期再开启新周期`
    )
  }
  if (!draft || !draft.objectiveTitle?.trim()) {
    throw new Error('目标标题不能为空')
  }
  if (!Array.isArray(draft.keyResults) || draft.keyResults.length === 0) {
    throw new Error('至少需要一条关键结果')
  }
  // 没有数据来源的 KR 不允许写入，否则无法考核（调整文档 §3.1）
  draft.keyResults.forEach((krDraft, index) => {
    if (!krDraft?.title?.trim()) {
      throw new Error(`第 ${index + 1} 条关键结果标题不能为空`)
    }
    if (!krDraft.dataSource?.trim()) {
      throw new Error(`关键结果「${krDraft.title}」没有数据来源，不允许写入（否则无法考核）`)
    }
    if (!Number.isFinite(Number(krDraft.target))) {
      throw new Error(`关键结果「${krDraft.title}」的目标值必须是数字`)
    }
  })

  const cycleDays = Math.max(1, Math.round(Number(draft.cycleDays) || 30))
  const cycleStart = toDayStr(at)
  const cycleEnd = addDays(cycleStart, cycleDays - 1)
  const objective = store.createObjective({
    projectId,
    title: draft.objectiveTitle.trim(),
    cycleStart,
    cycleEnd,
    source
  })
  draft.keyResults.forEach((krDraft, index) => {
    store.createKeyResult({
      objectiveId: objective.id,
      projectId,
      title: krDraft.title.trim(),
      metric: krDraft.metric,
      direction: krDraft.direction === 'lower' ? 'lower' : 'higher',
      baseline: Number(krDraft.baseline ?? 0),
      target: Number(krDraft.target ?? 0),
      unit: krDraft.unit ?? '',
      dataSource: krDraft.dataSource.trim(),
      weight: Number.isFinite(Number(krDraft.weight)) ? Number(krDraft.weight) : 1,
      sortOrder: index
    })
  })

  store.recordAudit({
    projectId,
    actor: source === 'bot_draft' ? 'bot' : 'ceo',
    action: 'okr.objective_created',
    eventType: 'okr',
    decision: 'allowed',
    reason: `创建周期目标「${objective.title}」（${cycleStart} ~ ${cycleEnd}），共 ${draft.keyResults.length} 条关键结果`,
    metadataJson: JSON.stringify({ objectiveId: objective.id, source, cycleDays })
  })
  return objective
}
