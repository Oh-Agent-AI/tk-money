import type { Asset } from '../../shared/contracts'
import type { AdeStore } from '../db/store'

/**
 * Stable, machine-readable reasons why an asset cannot be handed to a downstream
 * task. Imported assets (taskId === null) are accepted for explicit input, but
 * they are deliberately not treated as an accepted upstream task output.
 */
export const ACCEPTED_ARTIFACT_REJECTION = {
  projectMismatch: 'ARTIFACT_PROJECT_MISMATCH',
  missingSource: 'ARTIFACT_MISSING_SOURCE',
  unplayable: 'ARTIFACT_UNPLAYABLE',
  producerMissing: 'ARTIFACT_PRODUCER_MISSING',
  producerProjectMismatch: 'ARTIFACT_PRODUCER_PROJECT_MISMATCH',
  producerNotDone: 'ARTIFACT_PRODUCER_NOT_DONE',
  targetMissing: 'ARTIFACT_TARGET_MISSING',
  targetUnowned: 'ARTIFACT_TARGET_UNOWNED',
  targetUnavailable: 'ARTIFACT_TARGET_UNAVAILABLE',
  notCurrentTarget: 'ARTIFACT_NOT_CURRENT_TARGET',
  runMissing: 'ARTIFACT_RUN_MISSING',
  runFailed: 'ARTIFACT_RUN_NOT_SUCCEEDED',
  runMismatch: 'ARTIFACT_RUN_MISMATCH',
  bundleMissing: 'ARTIFACT_NOT_IN_ACCEPTED_BUNDLE',
  expectedOutputMissing: 'ARTIFACT_NOT_IN_EXPECTED_OUTPUTS',
  expectedOutputOptional: 'ARTIFACT_OUTPUT_NOT_REQUIRED',
  outputKindMismatch: 'ARTIFACT_OUTPUT_KIND_MISMATCH'
} as const

export type AcceptedArtifactRejectionCode =
  (typeof ACCEPTED_ARTIFACT_REJECTION)[keyof typeof ACCEPTED_ARTIFACT_REJECTION]

function outputKeyFromMetadata(metadataJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(metadataJson)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const key = (parsed as Record<string, unknown>).outputKey
    return typeof key === 'string' && key.length > 0 ? key : null
  } catch {
    return null
  }
}

/**
 * The single source of truth for whether an asset may enter a downstream task.
 * A task-produced sibling is accepted only when it belongs to the same
 * successful Run that produced the producer's current target, and only when it
 * is one of that task's declared required outputs.
 */
export interface AcceptedArtifactOptions {
  /**
   * 仅用于 Manager 只读质检（read_artifact）：放行处于 review 态任务的当前候选产物
   * （主候选 targetArtifactId 及同一次成功 Run / 最新 workflow_run 产出的必填兄弟产物），
   * 不得用于下游任务正式输入门禁。
   */
  allowReviewCandidate?: boolean
}

export function acceptedArtifactRejectionReason(
  store: AdeStore,
  projectId: string,
  asset: Asset,
  options?: AcceptedArtifactOptions
): AcceptedArtifactRejectionCode | null {
  if (asset.projectId !== projectId) return ACCEPTED_ARTIFACT_REJECTION.projectMismatch
  if (asset.verificationStatus === 'missing_source') return ACCEPTED_ARTIFACT_REJECTION.missingSource
  if (asset.verificationStatus === 'unplayable') return ACCEPTED_ARTIFACT_REJECTION.unplayable

  // Imported source material has no producer task. It may be used when
  // explicitly selected, but must be labelled imported_asset by callers.
  if (asset.taskId === null) return null

  const producer = store.getTask(asset.taskId)
  if (!producer) return ACCEPTED_ARTIFACT_REJECTION.producerMissing
  if (producer.projectId !== projectId) return ACCEPTED_ARTIFACT_REJECTION.producerProjectMismatch
  const allowReview = options?.allowReviewCandidate === true && producer.status === 'review'
  if (producer.status !== 'done' && !allowReview) {
    return ACCEPTED_ARTIFACT_REJECTION.producerNotDone
  }

  if (producer.targetArtifactId === asset.id) return null

  const target = producer.targetArtifactId ? store.getAsset(producer.targetArtifactId) : null
  if (!target) return ACCEPTED_ARTIFACT_REJECTION.targetMissing
  if (target.taskId !== producer.id || target.projectId !== projectId) {
    return ACCEPTED_ARTIFACT_REJECTION.targetUnowned
  }
  if (target.verificationStatus === 'missing_source' || target.verificationStatus === 'unplayable') {
    return ACCEPTED_ARTIFACT_REJECTION.targetUnavailable
  }

  const execution = producer.execution
  if (execution?.executorId === 'workflow_kit') {
    const outputKey = outputKeyFromMetadata(asset.metadataJson)
    const expected = outputKey
      ? execution.expectedOutputs.find((output) => output.key === outputKey)
      : undefined
    if (!expected) return ACCEPTED_ARTIFACT_REJECTION.expectedOutputMissing
    if (!expected.required) return ACCEPTED_ARTIFACT_REJECTION.expectedOutputOptional
    if (expected.kind !== asset.kind) return ACCEPTED_ARTIFACT_REJECTION.outputKindMismatch
    const linked = store.db.prepare(
      `SELECT 1 AS ok
         FROM workflow_item_outputs io
         JOIN workflow_runs wr ON wr.id = io.run_id
        WHERE io.asset_id = ?
          AND wr.task_id = ?
          AND wr.id = (
            SELECT id FROM workflow_runs
             WHERE task_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 1
          )
        LIMIT 1`
    ).get(asset.id, producer.id, producer.id) as { ok?: number } | undefined
    return linked?.ok ? null : ACCEPTED_ARTIFACT_REJECTION.notCurrentTarget
  }
  if (!execution || !['generic_agent','govuk_source_capture'].includes(execution.executorId ?? '') || execution.expectedOutputs.length <= 1) {
    return ACCEPTED_ARTIFACT_REJECTION.notCurrentTarget
  }

  // The sibling must come from the exact successful Run of the current target.
  if (!target.runId || !asset.runId || asset.runId !== target.runId) {
    return ACCEPTED_ARTIFACT_REJECTION.runMismatch
  }
  const run = store.getAgentRun(target.runId)
  if (!run) return ACCEPTED_ARTIFACT_REJECTION.runMissing
  if (run.taskId !== producer.id || run.status !== 'succeeded') {
    return ACCEPTED_ARTIFACT_REJECTION.runFailed
  }
  if (!run.artifactIds.includes(asset.id) || !run.artifactIds.includes(target.id)) {
    return ACCEPTED_ARTIFACT_REJECTION.bundleMissing
  }

  const outputKey = outputKeyFromMetadata(asset.metadataJson)
  const expected = outputKey
    ? execution.expectedOutputs.find((output) => output.key === outputKey)
    : undefined
  if (!expected) return ACCEPTED_ARTIFACT_REJECTION.expectedOutputMissing
  if (!expected.required) return ACCEPTED_ARTIFACT_REJECTION.expectedOutputOptional
  if (expected.kind !== asset.kind) return ACCEPTED_ARTIFACT_REJECTION.outputKindMismatch

  return null
}

export function isAcceptedArtifact(store: AdeStore, projectId: string, asset: Asset): boolean {
  return acceptedArtifactRejectionReason(store, projectId, asset) === null
}

/**
 * Imported assets are accepted for explicit use, but are not accepted upstream
 * task outputs and must not be labelled as such in prompts or traces.
 */
export function isImportedArtifact(asset: Asset): boolean {
  return asset.taskId === null
}
