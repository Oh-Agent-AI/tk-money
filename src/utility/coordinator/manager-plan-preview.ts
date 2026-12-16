/**
 * 把 Manager 的 propose_plan 提案（ManagerPlanProposal）落成可确认的 PlanPreview。
 *
 * 模型输出不可信：账号 / SKU 归属、显示名称、阶段快照、执行契约与图结构都由宿主重算。
 * 校验走统一规则（INT-13，coordinator/plan-validation），与 Coordinator、Plan Patch、手工创建同一份；
 * 每个问题都带错误码、任务键、字段路径、原因与修复建议，被拒绝时不会留下任何任务。
 * 生成后进入既有 previewCache，CEO 仍通过原有的计划卡片确认链路确认。
 */
import { randomUUID } from 'node:crypto'
import type { AccountStage, PlanPreview, PlanPreviewItem, Project, SkillMeta } from '../../shared/contracts'
import type { ManagerPlanItem, ManagerPlanProposal } from '../../shared/manager-contracts'
import { stampPreviewItem } from '../../shared/execution'
import type { AdeStore } from '../db/store'
import { ensureBrowserSourceAuthorizationsFromCeoPrompt } from '../db/browser-source-authorizations'
import { preparePlanObjective } from './objective-proposal'
import { PlanInputError } from './plan-errors'
import { validatePlanGraph } from './plan-graph'
import { rememberPlanPreview } from './planner'
import {
  formatPlanIssues,
  validatePlanItem,
  type PlanValidationScope
} from './plan-validation'

/** 项目内全部活跃账号与 SKU；技能目录与浏览器来源授权由调用方补充。 */
export function projectPlanScope(options: {
  browserAuthorizationText?: string
  skills?: readonly SkillMeta[]
} = {}): PlanValidationScope {
  return {
    accountIds: null,
    skuIds: null,
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.browserAuthorizationText ? { browserAuthorizationText: options.browserAuthorizationText } : {})
  }
}

/**
 * 宿主重新核实一个 ManagerPlanItem：归属、阶段与平台能力、技能、执行契约、输入与输出都走统一规则；
 * 展示信息与执行契约由宿主重算，不信任模型填写的值。
 * 缺省范围不授权任何浏览器来源——Plan Patch 与事件唤醒的回合没有 CEO 原文可以授权；
 * 它们必须命中此前由宿主登记、仍然有效的结构化来源授权。
 */
export function normalizeManagerPlanItemForHost(
  store: AdeStore,
  projectId: string,
  item: ManagerPlanItem,
  scope: PlanValidationScope = projectPlanScope()
): PlanPreviewItem {
  const validated = validatePlanItem(
    { store, projectId, stage: 'preview', scope },
    {
      ...item,
      execution: item.execution ?? undefined,
      requiredCapabilities: item.requiredCapabilities
    }
  )
  if (!validated.item) {
    throw new PlanInputError(
      validated.issues[0].code,
      formatPlanIssues(validated.issues),
      validated.issues
    )
  }
  return {
    ...item,
    ...validated.item,
    humanConfirmNote: item.humanConfirmNote ?? null
  }
}

export interface BuildManagerPlanPreviewInput {
  store: AdeStore
  projectId: string
  proposal: ManagerPlanProposal
  /** 触发本次提案的 CEO 原文；用于计划卡片的“目标”一行 */
  prompt?: string
  browserAuthorizationText?: string
  /** 已加载的技能目录；提供后才校验技能范围 */
  skills?: readonly SkillMeta[]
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

  const browserAuthorizationText = input.browserAuthorizationText ?? input.prompt ?? ''
  const scope = projectPlanScope({
    browserAuthorizationText,
    ...(input.skills ? { skills: input.skills } : {})
  })
  const items = proposal.items.map((item) => normalizeManagerPlanItemForHost(store, projectId, item, scope))
  const stamped = items.map((item) => stampPreviewItem(item, false))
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
    source: 'manager',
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
  // HC-08：提案通过校验后，才把本轮 CEO 原文明确给出且计划实际引用的来源登记为
  // 结构化授权（项目范围、用途、到期时间与原文证据哈希）；待确认/事件回合不会自动新增授权。
  const usedBrowserOrigins = [...new Set(stamped.flatMap((item) =>
    item.execution?.browserResearch?.allowedOrigins ?? []))]
  if (usedBrowserOrigins.length > 0 && browserAuthorizationText.trim()) {
    const browserTitles = [...new Set(stamped
      .filter((item) => item.execution?.browserResearch)
      .map((item) => item.title))]
    ensureBrowserSourceAuthorizationsFromCeoPrompt(store, {
      projectId,
      text: browserAuthorizationText,
      onlyOrigins: usedBrowserOrigins,
      purpose: `只读浏览器研究：${browserTitles.join('、').slice(0, 200) || '公开来源调研'}`
    })
  }
  rememberPlanPreview(preview, store, 'manager')
  return preview
}
