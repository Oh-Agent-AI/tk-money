/**
 * 目标 / KR / 任务联合提案的宿主校验与确认映射（SPEC V1.1 §7.3）。
 *
 * - 校验只读取数据库，不写入；任何拒绝都不会留下半截 Objective / KR / Task。
 * - 确认事务内由 createObjectiveFromDraftWithMapping() 创建 Objective 与 KR，
 *   再用返回的 key → 真实 ID 映射把任务上的 proposed_kr 引用改写为 existing_kr。
 * - 目标或数字 needsConfirmation 时，确认阶段直接拒绝，不创建任务也不派工；
 *   没有 objectiveProposal 的探索性任务仍允许不绑定 OKR 直接确认。
 */
import type { OkrDraft, PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import type { GoalRef } from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import type { KeyedOkrDraftKr } from '../okr/objective-setup'
import { PlanInputError } from './plan-errors'

export type JointObjectiveDraft = Omit<OkrDraft, 'keyResults'> & {
  keyResults: KeyedOkrDraftKr[]
}

export interface PreparedPlanObjective {
  /** 确认时创建的新目标；null 表示保留现有目标（不创建新目标） */
  draft: JointObjectiveDraft | null
  /** 当前活跃目标；只有 draft 为 null 时才可能非空 */
  activeObjectiveId: string | null
  /** 新目标提案的局部 KR key；用于校验并解析 proposed_kr 引用 */
  proposalKeys: Set<string>
}

function invalid(code: string, message: string): never {
  throw new PlanInputError(code, message)
}

function validateKeyResultProposals(
  proposals: PlanPreview['keyResultProposals']
): { keys: Set<string>; draft: JointObjectiveDraft['keyResults'] } {
  if (!Array.isArray(proposals) || proposals.length === 0) {
    invalid('OBJECTIVE_PROPOSAL_INVALID', '目标提案必须同时给出至少一条关键结果（keyResultProposals）')
  }
  const keys = new Set<string>()
  const draft: JointObjectiveDraft['keyResults'] = []
  let weightSum = 0
  for (const [index, kr] of proposals.entries()) {
    const label = `第 ${index + 1} 条关键结果`
    const key = typeof kr?.key === 'string' ? kr.key.trim() : ''
    if (!key) invalid('OBJECTIVE_PROPOSAL_INVALID', `${label}缺少非空的局部 key`)
    if (keys.has(key)) invalid('OBJECTIVE_PROPOSAL_INVALID', `关键结果局部 key 重复：${key}`)
    keys.add(key)
    if (!kr.title?.trim()) invalid('OBJECTIVE_PROPOSAL_INVALID', `${label}标题不能为空`)
    if (!kr.dataSource?.trim()) {
      invalid(
        'OBJECTIVE_PROPOSAL_INVALID',
        `关键结果「${kr.title}」没有数据来源，不允许写入（否则无法考核）`
      )
    }
    if (!Number.isFinite(Number(kr.target))) {
      invalid('OBJECTIVE_PROPOSAL_INVALID', `关键结果「${kr.title}」的目标值必须是数字`)
    }
    if (!Number.isFinite(Number(kr.baseline))) {
      invalid('OBJECTIVE_PROPOSAL_INVALID', `关键结果「${kr.title}」的基线必须是数字`)
    }
    if (!Number.isFinite(Number(kr.weight)) || Number(kr.weight) < 0) {
      invalid('OBJECTIVE_PROPOSAL_INVALID', `关键结果「${kr.title}」的权重必须是非负有限数字`)
    }
    weightSum += Number(kr.weight)
    draft.push({ ...kr, key, title: kr.title.trim(), dataSource: kr.dataSource.trim() })
  }
  if (weightSum <= 0) {
    invalid('OBJECTIVE_PROPOSAL_INVALID', '关键结果权重总和必须大于 0，否则无法评分')
  }
  return { keys, draft }
}

function validateItemGoalRefs(
  item: PlanPreviewItem,
  context: {
    newObjective: boolean
    activeObjectiveId: string | null
    activeKrIds: Set<string>
    proposalKeys: Set<string>
  }
): void {
  const refs = item.contributesTo
  if (refs === undefined) return
  if (!Array.isArray(refs)) {
    invalid('GOAL_REF_UNRESOLVED', `任务「${item.title}」的 contributesTo 必须是 GoalRef 数组`)
  }
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object') {
      invalid('GOAL_REF_UNRESOLVED', `任务「${item.title}」包含非法的 contributesTo 引用`)
    }
    if (ref.kind === 'proposed_kr') {
      if (!context.newObjective) {
        invalid(
          'GOAL_REF_UNRESOLVED',
          `任务「${item.title}」引用了提案局部 KR「${ref.key}」，但本计划没有提出新目标`
        )
      }
      if (!context.proposalKeys.has(ref.key)) {
        invalid(
          'GOAL_REF_UNRESOLVED',
          `任务「${item.title}」引用了提案中不存在的关键结果：${ref.key}`
        )
      }
      continue
    }
    if (ref.kind === 'existing_kr') {
      if (context.newObjective) {
        invalid(
          'GOAL_REF_UNRESOLVED',
          `任务「${item.title}」引用了已有 KR ${ref.id}，但本计划提出新目标；请改用 proposed_kr 局部引用`
        )
      }
      if (!context.activeObjectiveId || !context.activeKrIds.has(ref.id)) {
        invalid(
          'GOAL_REF_UNRESOLVED',
          `任务「${item.title}」贡献的 KR ${ref.id} 不属于当前活跃目标，已拒绝该引用`
        )
      }
      continue
    }
    invalid('GOAL_REF_UNRESOLVED', `任务「${item.title}」的 contributesTo.kind 必须是 existing_kr 或 proposed_kr`)
  }
}

/**
 * 确认计划前（写入之前）校验目标、KR 与任务引用，并给出事务内创建新目标所需的数据。
 *
 * @param items 本次确认实际会创建的任务（已应用 selectedKeys 过滤）
 */
export function preparePlanObjective(input: {
  store: AdeStore
  projectId: string
  preview: PlanPreview
  items: readonly PlanPreviewItem[]
}): PreparedPlanObjective {
  const { store, projectId, preview } = input
  const objectiveProposal = preview.objectiveProposal
  const keyResultProposals = preview.keyResultProposals

  if (!objectiveProposal) {
    if (keyResultProposals !== undefined) {
      invalid(
        'OBJECTIVE_PROPOSAL_INVALID',
        '提交了 keyResultProposals 却没有 objectiveProposal；KR 不能脱离目标单独提案'
      )
    }
    const active = store.getActiveObjective(projectId)
    const activeKrIds = new Set(active ? store.listKeyResults(active.id).map((kr) => kr.id) : [])
    for (const item of input.items) {
      validateItemGoalRefs(item, {
        newObjective: false,
        activeObjectiveId: active?.id ?? null,
        activeKrIds,
        proposalKeys: new Set()
      })
    }
    return {
      draft: null,
      activeObjectiveId: active?.id ?? null,
      proposalKeys: new Set()
    }
  }

  if (objectiveProposal.needsConfirmation === true) {
    const prompt = objectiveProposal.confirmationPrompt?.trim()
    invalid(
      'OBJECTIVE_CONFIRMATION_REQUIRED',
      `目标或数字尚未确认，确认前不能创建任务或派工${prompt ? `。${prompt}` : '。请先确认目标与数字。'}`
    )
  }
  const title = objectiveProposal.title?.trim()
  if (!title) invalid('OBJECTIVE_PROPOSAL_INVALID', '目标标题不能为空')
  const cycleDays = Number(objectiveProposal.cycleDays)
  if (!Number.isFinite(cycleDays) || cycleDays < 1) {
    invalid('OBJECTIVE_PROPOSAL_INVALID', '目标周期天数必须是大于等于 1 的有限数字')
  }
  const active = store.getActiveObjective(projectId)
  if (active) {
    invalid(
      'OBJECTIVE_ALREADY_ACTIVE',
      `已有进行中的周期「${active.title}」（${active.cycleStart} ~ ${active.cycleEnd}），请先结束当前周期再开启新周期`
    )
  }
  const { keys, draft: keyResults } = validateKeyResultProposals(keyResultProposals)
  for (const item of input.items) {
    validateItemGoalRefs(item, {
      newObjective: true,
      activeObjectiveId: null,
      activeKrIds: new Set(),
      proposalKeys: keys
    })
  }
  return {
    draft: {
      objectiveTitle: title,
      cycleDays,
      keyResults
    },
    activeObjectiveId: null,
    proposalKeys: keys
  }
}

/**
 * 把任务上的局部 KR 引用改写为真实 KeyResult ID。
 * 必须在目标创建成功之后、创建任务之前调用；映射缺失时再次明确拒绝。
 */
export function resolveGoalRefsForConfirmedTask(
  refs: GoalRef[] | undefined,
  keyResultIdByKey: ReadonlyMap<string, string>
): GoalRef[] | undefined {
  if (refs === undefined) return undefined
  return refs.map((ref) => {
    if (ref.kind === 'existing_kr') return { kind: 'existing_kr', id: ref.id }
    const id = keyResultIdByKey.get(ref.key)
    if (!id) {
      throw new PlanInputError(
        'GOAL_REF_UNRESOLVED',
        `提案关键结果 ${ref.key} 未在确认事务中创建，无法写入任务引用`
      )
    }
    return { kind: 'existing_kr', id }
  })
}
