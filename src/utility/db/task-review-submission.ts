/**
 * PEU-07：把已登记产物提交为任务候选并进入待验收。
 *
 * 「保存草稿」只登记文件；本服务才绑定候选并走既有 `transitionTask(..., 'review')` 门禁。
 * 不新建任务，不绕过停止阻断、工作流、发布或候选检查。
 */
import { isProjectMessageReadable } from './team-collaboration'
import type { Asset, SubmitTaskCandidateInput, SubmitTaskCandidateResult, Task } from '../../shared/contracts'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { checkAssetReadability, withTransaction } from './store-shared'
import { candidateHasFailedCheck } from './candidate-check-summary'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from './stop-block-guard'
import { declaresWorkflowExecution, latestWorkflowReviewDecision } from './task-lifecycle'
import { bindTaskReviewCandidates } from './task-quality'
import { getNextAssetVersion } from './assets'
import { recordTeamSystemEvent } from './team-collaboration'
import { syncObligationsForTask } from './manager-obligations'
import type { AdeStore } from './store'

function parseMetadata(asset: Asset): Record<string, unknown> {
  try {
    const parsed = JSON.parse(asset.metadataJson || '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 损坏的 metadata 视为无来源标记
  }
  return {}
}

function emitReviewSubmittedNotice(store: AdeStore, task: Task, asset: Asset): void {
  recordTeamSystemEvent(store, {
    projectId: task.projectId,
    taskId: task.id,
    sourceKind: 'task_review_submitted',
    sourceId: `${task.id}:review:${asset.id}:v${asset.versionNo}`,
    revision: 1,
    body: `任务「${task.title}」已提交候选交付（v${asset.versionNo}），进入待验收`
  })
}

export function submitTaskCandidateForReview(
  store: AdeStore,
  input: SubmitTaskCandidateInput
): SubmitTaskCandidateResult {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
  const assetId = typeof input.assetId === 'string' ? input.assetId.trim() : ''
  const actor = typeof input.actor === 'string' && input.actor.trim() ? input.actor.trim() : 'user'
  const summary = typeof input.summary === 'string' ? input.summary.trim() : ''

  if (!projectId || !store.getProject(projectId)) {
    throw new Error(`CANDIDATE_PROJECT_NOT_FOUND：项目不存在：${projectId}`)
  }
  if (!taskId) throw new Error('CANDIDATE_INVALID：taskId 不能为空')
  if (!assetId) throw new Error('CANDIDATE_INVALID：assetId 不能为空')

  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) {
    throw new Error(`CANDIDATE_TASK_NOT_FOUND：任务不存在或不属于当前项目：${taskId}`)
  }
  let asset = store.getAsset(assetId)
  if (!asset || asset.projectId !== projectId) {
    throw new Error(`CANDIDATE_ASSET_NOT_FOUND：产物不存在或不属于当前项目：${assetId}`)
  }

  if (task.status === 'done' || task.status === 'cancelled') {
    throw new Error(`任务「${task.title}」当前为 ${task.status}，不能提交候选验收`)
  }
  if (task.taskType === 'publish') {
    throw new Error('发布任务必须走发布门禁，不能通过候选提交直接进入验收')
  }
  if (declaresWorkflowExecution(store, task)) {
    throw new Error(`任务「${task.title}」由工作流执行，不能手工提交候选验收`)
  }
  const stopBlock = getTaskUnresolvedStopBlockReason(store, task)
  if (stopBlock) {
    throw new Error(stopBlockTaskGateMessage('提交候选验收', stopBlock))
  }
  if (store.listAgentRuns(task.id).some((run) => run.status === 'running' || run.status === 'queued')) {
    throw new Error(`任务「${task.title}」仍有进行中的运行，停止确认前不能提交候选验收`)
  }

  return withTransaction(store, () => {
    const currentTask = store.getTask(task.id)!
    asset = store.getAsset(asset!.id)!

    if (asset.taskId && asset.taskId !== currentTask.id) {
      throw new Error(
        `CANDIDATE_ASSET_FOREIGN_TASK：候选产物已归属其他任务（${asset.taskId}），不能绑定到当前任务`
      )
    }
    const metadata = parseMetadata(asset)
    if (metadata.source === 'team_message_draft' &&
      !isProjectMessageReadable(store, currentTask.projectId, String(metadata.sourceMessageId ?? ''))) {
      throw new Error('DRAFT_AUDIENCE_RESTRICTED：草稿来源不再对项目可见')
    }
    if (!asset.taskId) {
      if (metadata.source !== 'team_message_draft') {
        throw new Error('CANDIDATE_ASSET_UNBOUND：未归属任务的产物必须是群聊草稿，才能提交验收')
      }
      const nextVersion = getNextAssetVersion(store, currentTask.id)
      store.db
        .prepare('UPDATE assets SET task_id = ?, version_no = ? WHERE id = ? AND task_id IS NULL')
        .run(currentTask.id, nextVersion, asset.id)
      asset = store.getAsset(asset.id)!
    }

    const readable = checkAssetReadability(asset)
    if (!readable.readable) {
      throw new Error(`CANDIDATE_UNREADABLE：${readable.reason ?? '候选产物不可读'}，不能提交验收`)
    }
    if (candidateHasFailedCheck(asset)) {
      throw new Error(`CANDIDATE_CHECK_FAILED：候选产物 ${asset.id} 未通过检查，不能提交验收`)
    }
    const latestDecision = latestWorkflowReviewDecision(store, currentTask.id)
    if (latestDecision?.decision === 'rejected' && latestDecision.rejectedArtifactId === asset.id) {
      throw new Error('CANDIDATE_ALREADY_REJECTED：该候选版本已被验收退回，请提交返工后的新版本')
    }
    const deliveryReason = deliveryRejectionReason(currentTask, asset, (id) => store.getAsset(id))
    if (deliveryReason) {
      throw new Error(deliveryReason)
    }

    store.updateTask({
      taskId: currentTask.id,
      targetArtifactId: asset.id,
      blockedReason: null,
      actor
    })

    let updated = store.getTask(currentTask.id)!
    if (updated.status !== 'review') {
      updated = store.transitionTask({
        taskId: updated.id,
        toStatus: 'review',
        actor,
        reason: summary || `提交候选产物 v${asset.versionNo} 进入待验收`,
        ...(summary ? { summary } : {})
      })
    } else {
      bindTaskReviewCandidates(store, updated.id)
      store.recordActivity({
        projectId: updated.projectId,
        accountTrackId: updated.accountTrackId,
        taskId: updated.id,
        actor,
        action: 'task.candidate_submitted',
        eventType: 'candidate_submitted',
        decision: 'allowed',
        reason: summary || `更新候选产物为 v${asset.versionNo}`,
        after: { targetArtifactId: asset.id, versionNo: asset.versionNo }
      })
      emitReviewSubmittedNotice(store, updated, asset)
      syncObligationsForTask(store, updated.projectId, updated.id)
    }

    const bound = store.getAsset(asset.id)!
    return { task: store.getTask(updated.id)!, asset: bound }
  })
}
