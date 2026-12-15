import type { Objective, OkrDraft, OkrDraftKr } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { addDays, toDayStr } from './dates'

// ==================== 草案落库（Bot 确认计划与 CEO 面板共用） ====================

/** 带提案局部 key 的 KR 草案；key 仅用于确认时映射到真实 KR ID，不落库 */
export type KeyedOkrDraftKr = OkrDraftKr & { key?: string }

/** 目标与 KR 落库结果：keyResultIdByKey 保存提案 key → 真实 KR ID 的映射 */
export interface ObjectiveCreationOutcome {
  objective: Objective
  keyResultIdByKey: Map<string, string>
}

/**
 * 用一份 OKR 草案创建目标与关键结果，并保留提案内 KR key 到真实 ID 的映射。
 * 校验先行：任何一条 KR 不合格都不会留下半截周期。
 *
 * 已知边界（首版）：项目已有进行中的目标时拒绝创建新目标，不支持在活跃周期内新建目标。
 * 该保护必须保留，避免同一项目同时存在两个 KPI 考核周期。
 */
export function createObjectiveFromDraftWithMapping(
  store: AdeStore,
  projectId: string,
  draft: Omit<OkrDraft, 'keyResults'> & { keyResults: KeyedOkrDraftKr[] },
  source: Objective['source'],
  at: Date = new Date()
): ObjectiveCreationOutcome {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`项目不存在: ${projectId}`)
  }
  const active = store.getActiveObjective(projectId)
  if (active) {
    // 已知边界：首版不支持在活跃周期内新建目标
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
  const keyResultIdByKey = new Map<string, string>()
  draft.keyResults.forEach((krDraft, index) => {
    const created = store.createKeyResult({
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
    const proposalKey = krDraft.key?.trim()
    if (proposalKey) {
      keyResultIdByKey.set(proposalKey, created.id)
    }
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
  return { objective, keyResultIdByKey }
}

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
  return createObjectiveFromDraftWithMapping(
    store,
    projectId,
    draft as Omit<OkrDraft, 'keyResults'> & { keyResults: KeyedOkrDraftKr[] },
    source,
    at
  ).objective
}
