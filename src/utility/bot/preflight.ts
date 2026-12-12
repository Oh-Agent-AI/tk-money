import type { BotPreFlightIssue, PlanPreview } from '../../shared/contracts'
import type { AdeStore } from '../db/store'

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`
}

export function computePreFlightIssues(store: AdeStore, preview: PlanPreview): BotPreFlightIssue[] {
  const issues: BotPreFlightIssue[] = []
  const project = store.getProject(preview.projectId)

  // material: content tasks need raw_footage / product_image assets for their SKU
  for (const item of preview.items) {
    if (item.taskType !== 'content' || !item.skuId) {
      continue
    }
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
    if (!item.executorSupported) {
      issues.push({
        kind: 'runtime',
        message: `任务「${item.title}」的角色 ${item.agentRole} 尚未接入自动执行器，需要人工完成。`,
        blocking: false
      })
    }
  }

  // runtime: 竞品拆解（research）要靠外部推理 Agent 才能自动跑，内建引擎 / 媒体运行时都不算数。
  // 这件事在确认计划前就该让 CEO 知道，所以按阻塞提醒；它只是拦"自动跑"，CEO 仍可以照常确认计划。
  const hasResearchTask = preview.items.some((item) => item.taskType === 'research')
  const researchRuntimeId = store.getRuntimeBinding('research', preview.projectId).runtimeId
  if (hasResearchTask && (researchRuntimeId === 'local_builtin' || researchRuntimeId === 'cli_mmx')) {
    issues.push({
      kind: 'runtime',
      message: '计划里的竞品拆解需要模型：请先在设置里为「调研」角色绑定可用的 Agent，否则拆解任务会停下来等你。',
      blocking: true
    })
  }

  // budget: 计划估价对比预算。花费没有真实台账时不能拿"本月已花 $0"当事实，
  // 只说估价与预算的关系；有台账时才对比扣除已记花费后的剩余预算。
  if (project) {
    const total = preview.totalEstimatedCostUsd
    const costRowCount = Number(
      (
        store.db
          .prepare('SELECT COUNT(*) AS cnt FROM cost_entries WHERE project_id = ?')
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
