import type { BotPreFlightIssue, PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import { requiresSkuFootage, usesVideoResearch } from '../../shared/execution'
import { agentRoleLabel } from '../../shared/agent-role-label'
import type { AdeStore } from '../db/store'
import { resolveRuntimeForTaskLike } from '../members/task-runtime'

function previewItemRuntimeId(store: AdeStore, projectId: string, item: PlanPreviewItem): string {
  const memberFields = item as PlanPreviewItem & {
    assigneeMemberId?: string | null
    assignee?: string | null
  }
  return resolveRuntimeForTaskLike(store, {
    projectId,
    agentRole: item.agentRole,
    execution: item.execution ?? null,
    assigneeMemberId: memberFields.assigneeMemberId,
    assignee: memberFields.assignee
  }).runtimeId
}

function isLocalOnlyRuntime(runtimeId: string): boolean {
  return runtimeId === 'local_builtin' || runtimeId === 'cli_mmx'
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`
}

export function computePreFlightIssues(store: AdeStore, preview: PlanPreview): BotPreFlightIssue[] {
  const issues: BotPreFlightIssue[] = []
  const project = store.getProject(preview.projectId)

  // material: only the explicit execution contract decides whether the SKU needs real footage.
  // A text/document task for the same SKU must not be told to supply raw_footage / product_image.
  for (const item of preview.items) {
    if (!requiresSkuFootage(item) || !item.skuId) continue
    const skuAssets = store.listAssets(preview.projectId, item.skuId)
    const hasMaterial = skuAssets.some(
      (asset) => asset.kind === 'raw_footage' || asset.kind === 'product_image'
    )
    if (!hasMaterial) {
      issues.push({
        kind: 'material',
        message: `任务「${item.title}」缺少 SKU「${item.skuCode ?? item.skuId}」的实拍素材（raw_footage / product_image），生成前需人工补充。`,
        blocking: true
      })
    }
  }

  // account: any account in the plan scope currently in setup or paused
  for (const accountId of Object.keys(preview.accountStageSnapshot)) {
    const account = store.getAccountTrack(accountId)
    if (!account) {
      continue
    }
    if (account.stage === 'setup' || account.stage === 'paused') {
      issues.push({
        kind: 'account',
        message: `账号「${account.name}」当前处于 ${account.stage} 阶段，相关生产与发布任务将被跳过。`,
        blocking: true
      })
    }
  }

  // runtime: unsupported executors are human gates by design (publish approval etc.)
  for (const item of preview.items) {
    if (item.executorSupported) continue
    issues.push({
      kind: 'runtime',
      message: item.execution?.workflow
        ? `任务「${item.title}」由工作流 Kit 执行；宿主尚未接入工作流启动，确认后任务保持待办，不会改交其他执行器。`
        : `任务「${item.title}」的角色 ${agentRoleLabel(item.agentRole)} 尚未接入自动执行器，需要人工完成。`,
      blocking: false
    })
  }

  // runtime: 视频竞品拆解要靠外部推理 Agent 才能自动跑。通用文本任务另说，不把拆解提示套到文本上。
  // 这件事在确认计划前就该让 CEO 知道，所以按阻塞提醒；它只是拦"自动跑"，CEO 仍可以照常确认计划。
  const researchItems = preview.items.filter((item) => usesVideoResearch(item))
  const hasResearchTask = researchItems.length > 0
  const researchNeedsModel = researchItems.length > 0
    ? researchItems.some((item) => isLocalOnlyRuntime(previewItemRuntimeId(store, preview.projectId, item)))
    : isLocalOnlyRuntime(
        resolveRuntimeForTaskLike(store, { projectId: preview.projectId, agentRole: 'research' }).runtimeId
      )
  if (hasResearchTask && researchNeedsModel) {
    issues.push({
      kind: 'runtime',
      message: '计划里的竞品拆解需要模型：请先在设置里为「调研」角色绑定可用的 Agent，否则拆解任务会停下来等你。',
      blocking: true
    })
  }

  for (const item of preview.items) {
    if (item.execution?.mode !== 'agent' || item.execution.executorId !== 'generic_agent') continue
    const runtimeId = previewItemRuntimeId(store, preview.projectId, item)
    if (isLocalOnlyRuntime(runtimeId)) {
      issues.push({
        kind: 'runtime',
        message: `任务「${item.title}」的通用执行需要为角色 ${item.agentRole} 绑定可用的 Agent。当前没有可用的 Agent，执行不会开始，也不会改走视频复刻或带货。`,
        blocking: true
      })
    }
  }

  // budget: 计划估价对比预算。花费没有真实台账时不能拿"本月已花 $0"当事实，
  // 只说估价与预算的关系；有台账时才对比扣除已记花费后的剩余预算。
  if (project) {
    const total = preview.totalEstimatedCostUsd
    const costRowCount = Number(
      (
        store.db
          .prepare("SELECT COUNT(*) AS cnt FROM cost_entries WHERE project_id = ? AND category = 'production' AND amount_usd IS NOT NULL")
          .get(project.id) as Record<string, unknown>
      ).cnt ?? 0
    )
    const monthlySpend =
      costRowCount === 0 ? 0 : store.getMonthlySpend({ projectId: project.id })
    const remainingMonthly = project.budgetMonthlyUsd - monthlySpend
    if (total > remainingMonthly) {
      issues.push({
        kind: 'budget',
        blocking: true,
        message:
          costRowCount === 0
            ? `计划预估费用 ${formatUsd(total)} 超过项目月预算 ${formatUsd(project.budgetMonthlyUsd)}。这是计划里的估价，不是实际费用；请先确认预算。`
            : `计划预估费用 ${formatUsd(total)} 超出本月剩余预算 ${formatUsd(Math.max(0, remainingMonthly))}（月预算 ${formatUsd(project.budgetMonthlyUsd)}，本月已记花费 ${formatUsd(monthlySpend)}）。这是计划里的估价，不是实际费用；确认前请先调整预算。`
      })
    } else if (total > project.budgetDailyUsd) {
      issues.push({
        kind: 'budget',
        blocking: false,
        message: `计划预估费用 ${formatUsd(total)} 高于单日预算 ${formatUsd(project.budgetDailyUsd)}。这是计划里的估价，不是实际费用。`
      })
    }
  }

  return issues
}
