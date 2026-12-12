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

  // budget: plan estimate against remaining monthly budget, then daily pace
  if (project) {
    const total = preview.totalEstimatedCostUsd
    const monthlySpend = store.getMonthlySpend({ projectId: project.id })
    const remainingMonthly = project.budgetMonthlyUsd - monthlySpend
    if (total > remainingMonthly) {
      issues.push({
        kind: 'budget',
        message: `计划预估费用 ${formatUsd(total)} 超出本月剩余预算 ${formatUsd(Math.max(0, remainingMonthly))}（月预算 ${formatUsd(project.budgetMonthlyUsd)}，本月已花 ${formatUsd(monthlySpend)}），确认前请先调整预算。`,
        blocking: true
      })
    } else if (total > project.budgetDailyUsd) {
      issues.push({
        kind: 'budget',
        message: `计划预估费用 ${formatUsd(total)} 高于单日预算 ${formatUsd(project.budgetDailyUsd)}，实际花费将分摊到多天执行。`,
        blocking: false
      })
    }
  }

  return issues
}
