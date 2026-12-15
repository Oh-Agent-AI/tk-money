/**
 * 把 Manager 的 propose_plan 提案（ManagerPlanProposal）落成可确认的 PlanPreview。
 *
 * 模型输出不可信：账号 / SKU 归属、显示名称、阶段快照、执行契约与图结构都由宿主重算。
 * 生成后进入既有 previewCache，CEO 仍通过原有的计划卡片确认链路走 WP-E 的确认事务。
 */
import { randomUUID } from 'node:crypto'
import type { AccountStage, PlanPreview, PlanPreviewItem, Project } from '../../shared/contracts'
import type { ManagerPlanItem, ManagerPlanProposal } from '../../shared/manager-contracts'
import { parseTaskExecution, stampPreviewItem } from '../../shared/execution'
import type { AdeStore } from '../db/store'
import { preparePlanObjective } from './objective-proposal'
import { PlanInputError } from './plan-errors'
import { validatePlanGraph } from './plan-graph'
import { assertPlanTaskExecution, rememberPlanPreview } from './planner'

/** 宿主重新核实一个 ManagerPlanItem 的账号 / SKU / 费用字段，不信任模型填写的展示信息。 */
export function normalizeManagerPlanItemForHost(
  store: AdeStore,
  projectId: string,
  item: ManagerPlanItem
): PlanPreviewItem {
  if (!item.title?.trim()) throw new PlanInputError('PLAN_PROPOSAL_INVALID', '任务标题不能为空')
  const account = item.accountTrackId ? store.getAccountTrack(item.accountTrackId) : null
  if (item.accountTrackId && (!account || account.projectId !== projectId)) {
    throw new PlanInputError(
      'PLAN_PROPOSAL_INVALID',
      `任务「${item.title}」引用的账号 ${item.accountTrackId} 不存在或不属于当前项目`
    )
  }
  const sku = item.skuId ? store.getSku(item.skuId) : null
  if (item.skuId && (!sku || sku.projectId !== projectId)) {
    throw new PlanInputError(
      'PLAN_PROPOSAL_INVALID',
      `任务「${item.title}」引用的 SKU ${item.skuId} 不存在或不属于当前项目`
    )
  }
  if (!Number.isFinite(item.estimatedCostUsd) || item.estimatedCostUsd < 0) {
    throw new PlanInputError(
      'PLAN_PROPOSAL_INVALID',
      `任务「${item.title}」的预估费用必须是非负有限数字`
    )
  }
  if (!item.execution) {
    throw new PlanInputError('EXECUTION_REQUIRED', `任务「${item.title}」须明确声明 execution，可选择人工执行或已注册执行器`)
  }
  const parsed = parseTaskExecution({ ...item.execution, skillIds: item.skills })
  if ('error' in parsed) {
    throw new PlanInputError('EXECUTION_CONTRACT_INVALID', `任务「${item.title}」：${parsed.error}`)
  }
  return {
    ...item,
    execution: parsed.execution,
    accountName: account?.name ?? null,
    accountStage: account?.stage ?? null,
    skuCode: sku?.code ?? null
  }
}

export interface BuildManagerPlanPreviewInput {
  store: AdeStore
  projectId: string
  proposal: ManagerPlanProposal
  /** 触发本次提案的 CEO 原文；用于计划卡片的“目标”一行 */
  prompt?: string
  browserAuthorizationText?: string
  now?: Date
}

export function buildPlanPreviewFromManagerProposal(
  input: BuildManagerPlanPreviewInput
): PlanPreview {
  const { store, projectId, proposal } = input
  const project: Project | null = store.getProject(projectId)
  if (!project) throw new PlanInputError('PLAN_PROPOSAL_INVALID', `项目不存在：${projectId}`)
  if (!Array.isArray(proposal.items) || proposal.items.length === 0) {
    throw new PlanInputError('PLAN_PROPOSAL_INVALID', '计划提案至少需要一项任务')
  }

  const items = proposal.items.map((item) => normalizeManagerPlanItemForHost(store, projectId, item))
  const stamped = items.map((item) => {
    assertPlanTaskExecution(store, projectId, item, item.execution!, input.browserAuthorizationText ?? input.prompt ?? '')
    return stampPreviewItem(item, false)
  })
  validatePlanGraph(stamped)

  const accountStageSnapshot: Record<string, AccountStage> = {}
  for (const item of stamped) {
    if (!item.accountTrackId) continue
    const account = store.getAccountTrack(item.accountTrackId)
    if (account) accountStageSnapshot[item.accountTrackId] = account.stage
  }

  const totalEstimatedCostUsd =
    Math.round(stamped.reduce((sum, item) => sum + item.estimatedCostUsd, 0) * 100) / 100
  const prompt = input.prompt?.trim() || proposal.summary.trim() || 'Manager 计划提案'
  const preview: PlanPreview = {
    previewToken: `plan_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    projectId,
    prompt,
    scope: {},
    summary: proposal.summary.trim() || 'Manager 计划提案',
    items: stamped,
    totalEstimatedCostUsd,
    accountStageSnapshot,
    warnings: [],
    okrDraft: null,
    createdAt: (input.now ?? new Date()).toISOString(),
    ...(proposal.objectiveProposal ? { objectiveProposal: proposal.objectiveProposal } : {}),
    ...(proposal.keyResultProposals ? { keyResultProposals: proposal.keyResultProposals } : {}),
    ...(proposal.strategy ? { strategy: proposal.strategy } : {}),
    ...(proposal.hypotheses ? { hypotheses: proposal.hypotheses } : {}),
    ...(proposal.assumptions ? { assumptions: proposal.assumptions } : {}),
    ...(proposal.learning ? { learning: proposal.learning } : {})
  }

  // 目标已确认的提案在展示前就校验局部 KR 引用；待确认提案仍会成卡，但确认时被宿主拒绝。
  if (preview.objectiveProposal?.needsConfirmation !== true) {
    preparePlanObjective({ store, projectId, preview, items: stamped })
  }
  rememberPlanPreview(preview)
  return preview
}
