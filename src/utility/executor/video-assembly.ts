import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentRun, Task, TaskExecution } from '../../shared/contracts'
import { preflightArtifactInputs } from './artifact-input'
import type { ArtifactInputSnapshotItem } from './artifact-binding-resolution'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { evaluateDependency } from '../bot/dependency-gate'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction } from '../db/store-shared'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { assembleLocalVideo, computeFileSha256 } from '../media/ffprobe-ffmpeg'
import { MAX_SOURCE_BYTES, stageVideo } from '../media/stage-video'
import { createAbortError } from '../runtime/run-controller'
import { EXECUTOR_ENTRY_TOOLS } from '../tools/tool-registry'

export async function executeVideoAssembly(input: {
  store: AdeStore
  guardrails: GuardrailEngine
  task: Task
  run: AgentRun
  execution: TaskExecution
  runWorkDir: string
  signal: AbortSignal
  artifactInputSnapshot?: readonly ArtifactInputSnapshotItem[]
}): Promise<{ task: Task; run: AgentRun }> {
  const { store, guardrails, task, run, execution, runWorkDir, signal } = input
  const allowed = guardrails.check({
    projectId: task.projectId, taskId: task.id, accountTrackId: task.accountTrackId, skuId: task.skuId,
    agentRole: task.agentRole, toolName: EXECUTOR_ENTRY_TOOLS.video_assembly,
    forecastOnly: true, estimatedCostUsd: task.estimatedCostUsd
  })
  if (!allowed.allowed) throw new Error(allowed.reason)

  const staging = join(runWorkDir, 'assembly')
  await mkdir(staging, { mode: 0o700 })
  const clips: Array<{ assetId: string; version: number; sha256: string; path: string }> = []
  const parent = task.parentTaskId ? store.getTask(task.parentTaskId) : null
  let remaining = MAX_SOURCE_BYTES
  const preflight = preflightArtifactInputs(store, task, execution, {
    ...(input.artifactInputSnapshot ? { frozenArtifactInputs: input.artifactInputSnapshot } : {})
  })
  if (preflight.issues.length > 0) throw new Error(preflight.issues[0].reason)
  for (const asset of preflight.videos) {
    const assetId = asset.id
    const path = join(staging, `source-${clips.length}`)
    remaining -= await stageVideo(asset.filePath, path, remaining, signal)
    const sha256 = await computeFileSha256(path)
    if (sha256 !== asset.sha256.trim().toLowerCase()) throw new Error(`视频素材 ${assetId} 的哈希与登记版本不一致`)
    clips.push({ assetId, version: asset.versionNo, sha256, path })
  }

  const sourceVersions = clips.map(({ assetId, version, sha256 }) => ({ assetId, version, sha256 }))
  const inputVersion = createHash('sha256').update(JSON.stringify(sourceVersions)).digest('hex')
  store.updateAgentRun(run.id, { inputVersion })
  const filePath = join(staging, 'video.mp4')
  const verified = await assembleLocalVideo(clips.map(({ path }) => path), filePath, signal)
  const sha256 = await computeFileSha256(filePath)
  if (signal.aborted) throw createAbortError('Video assembly cancelled before registration')

  if (parent && (!evaluateDependency(store, task).satisfied ||
      store.getTask(parent.id)?.targetArtifactId !== parent.targetArtifactId)) {
    throw new Error('上游视频的验收状态或版本在拼接期间发生变化')
  }
  for (const source of sourceVersions) {
    const current = store.getAsset(source.assetId)
    if (!current || current.projectId !== task.projectId || current.versionNo !== source.version ||
        current.sha256.trim().toLowerCase() !== source.sha256 ||
        acceptedArtifactRejectionReason(store, task.projectId, current)) {
      throw new Error(`视频素材 ${source.assetId} 的登记版本在运行期间发生变化`)
    }
  }

  return withTransaction(store, () => {
    const asset = store.createAsset({
      projectId: task.projectId, taskId: task.id, runId: run.id, skuId: task.skuId,
      kind: 'generated_video', filePath, sha256, durationMs: Math.round(verified.durationSec * 1000),
      versionNo: store.getNextAssetVersion(task.id), inputHash: inputVersion,
      outputLabel: '本地拼接成片', verificationStatus: 'verified',
      metadataJson: JSON.stringify({ outputKey: 'video', executorId: 'video_assembly', sourceVersions, video: verified })
    })
    store.updateTask({ taskId: task.id, targetArtifactId: asset.id, blockedReason: null, actor: task.agentRole })
    const summary = `已按顺序拼接 ${clips.length} 段视频并通过本地解码核验，等待人工验收。`
    const finalRun = store.updateAgentRun(run.id, {
      status: 'succeeded', artifactIds: [asset.id], inputVersion, summary, finishedAt: nowIso()
    })
    const finalTask = store.transitionTask({
      taskId: task.id, toStatus: 'review', actor: task.agentRole, reason: summary, summary
    })
    return { task: finalTask, run: finalRun }
  })
}
