import type { AgentRun, Asset, CandidateCheckState, Task } from './contracts'

/**
 * 当前候选产物与检查状态的共享纯判定：宿主签收门禁（task-lifecycle）与看板投影（board-stages）
 * 消费同一结果，避免「宿主按当前运行候选判、看板把旧版本或待核验资产算成检查排队」的两套口径。
 */

export function selectCurrentCandidateAssets(
  task: Pick<Task, 'id' | 'targetArtifactId'>,
  candidatePool: readonly Asset[],
  getRun: (runId: string) => Pick<AgentRun, 'taskId' | 'artifactIds'> | null
): Asset[] {
  const taskOwned = candidatePool.filter((asset) => asset.taskId === task.id)
  const target = task.targetArtifactId
    ? taskOwned.find((asset) => asset.id === task.targetArtifactId) ?? null
    : null
  if (!target) return taskOwned
  if (!target.runId) return [target]
  const run = getRun(target.runId)
  if (run && run.taskId === task.id) {
    const runAssetIds = new Set(run.artifactIds)
    const runAssets = taskOwned.filter((asset) => runAssetIds.has(asset.id))
    if (runAssets.length > 0) return runAssets
  }
  const sameRunAssets = taskOwned.filter((asset) => asset.runId === target.runId)
  return sameRunAssets.length > 0 ? sameRunAssets : [target]
}

/**
 * 候选资产上的技术检查标记：
 * - failed：missing_source / unplayable（宿主对 missing_source 还会按文件当前可读性复核）；
 * - pending：pending_verification —— 资产已登记、待核验。注意它不是「检查排队中」本身：
 *   只有宿主尚未允许验收（任务非 review）且候选仍在核验中时才对应检查阶段；
 * - verified：全部已核验通过。
 */
export function candidateCheckSummary(assets: readonly Asset[] | undefined): CandidateCheckState {
  if (!assets || assets.length === 0) {
    return { pending: false, failed: false, verified: false }
  }
  const pending = assets.some((asset) => asset.verificationStatus === 'pending_verification')
  const failed = assets.some(
    (asset) => asset.verificationStatus === 'missing_source' || asset.verificationStatus === 'unplayable'
  )
  const verified = assets.every((asset) => asset.verificationStatus === 'verified')
  return { pending, failed, verified }
}
