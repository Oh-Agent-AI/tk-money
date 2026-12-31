import { realpathSync } from 'node:fs'
import { basename, dirname, relative, sep } from 'node:path'
import type { PackContentFingerprint } from '../../shared/workflow/pack-contract'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import type { AdeStore } from '../db/store'
import { workflowOutputsDir } from '../executor/workflow-deliverables'
import { canonicalJson, digestOf } from './canonical'
import { packBytesHash, readBoundedRegularFile } from './pack-manifest'

import { contentFingerprint, MAX_FINGERPRINT_BYTES } from './pack-content-fingerprint'

interface HistoricalCandidate {
  run_id: string
  item_id: string
  task_id: string | null
  port_schema: string
  sha256: string
  revision: number
  run_revision: number
  byte_length: number
  value_json: string | null
  asset_version: number | null
  version_no: number | null
  asset_task: string | null
  kind: string | null
  file_path: string | null
  file_hash: string | null
  metadata_json: string | null
}

function verifiedCandidate(row: HistoricalCandidate, sourceOutput: string, dataDir?: string): string | undefined {
  if (row.port_schema !== 'string' || row.revision !== row.run_revision || row.value_json === null ||
      !row.task_id || row.asset_task !== row.task_id || row.kind !== 'text' ||
      row.asset_version === null || !Number.isSafeInteger(row.asset_version) || row.asset_version < 1 ||
      row.version_no !== row.asset_version ||
      !dataDir || !row.file_path || !row.metadata_json) return undefined

  try {
    const value: unknown = JSON.parse(row.value_json)
    if (typeof value !== 'string' || row.byte_length !== row.value_json.length ||
        canonicalJson(value) !== row.value_json || digestOf(value) !== row.sha256) return undefined
    const metadata = JSON.parse(row.metadata_json)
    if (metadata.executorId !== WORKFLOW_KIT_EXECUTOR_ID || metadata.workflowRunId !== row.run_id ||
        metadata.itemId !== row.item_id || metadata.revision !== row.revision || metadata.outputKey !== sourceOutput ||
        metadata.outputKind !== row.kind || metadata.outputSchema !== row.port_schema || metadata.outputDigest !== row.sha256) return undefined

    const outputDir = workflowOutputsDir(dataDir, row.run_id)
    if (dirname(row.file_path) !== outputDir) return undefined
    const expected = Buffer.from(value + '\n')
    if (packBytesHash(expected) !== row.file_hash) return undefined
    const parts = relative(dataDir, outputDir).split(sep).concat(basename(row.file_path))
    const actual = readBoundedRegularFile(realpathSync.native(dataDir), parts, MAX_FINGERPRINT_BYTES)
    return actual.equals(expected) ? value : undefined
  } catch {
    return undefined
  }
}

/** Runs inside the output settlement transaction. Historical rows are read in place. */
export function packDuplicateProblem(
  store: AdeStore,
  scope: { projectId: string; kitId: string; kitVersion: string; runId: string; itemId: string; taskId: string },
  outputs: Readonly<Record<string, unknown>>,
  fingerprints: ReadonlyMap<string, PackContentFingerprint>,
  dataDir?: string
): string | undefined {
  const historyRequired = 'PACK_HISTORICAL_DUPLICATE_INDEX_REQUIRED'
  const bySource = new Map<string, Array<{ projection: PackContentFingerprint; fingerprint: string }>>()
  for (const [key, projection] of fingerprints) {
    const fingerprint = contentFingerprint(outputs[projection.sourceOutput], projection)
    if (fingerprint === undefined || fingerprint !== outputs[key]) return 'PACK_FINGERPRINT_INVALID'

    const duplicate = store.db.prepare(`
      SELECT 1 FROM workflow_item_outputs o
      JOIN workflow_runs w ON w.id = o.run_id
      JOIN workflow_items i ON i.run_id = o.run_id AND i.item_id = o.item_id
      WHERE w.project_id = ? AND w.kit_id = ? AND w.kit_version = ? AND i.state = 'completed'
        AND o.output_key = ? AND o.sha256 = ?
        AND (w.id <> ? OR i.item_id <> ?) LIMIT 1
    `).get(scope.projectId, scope.kitId, scope.kitVersion, key, digestOf(fingerprint), scope.runId, scope.itemId)
    if (duplicate) return 'PACK_DUPLICATE_OUTPUT'

    const unindexed = store.db.prepare(`
      SELECT 1 FROM workflow_item_outputs o JOIN workflow_runs w ON w.id = o.run_id
      WHERE w.project_id = ? AND w.kit_id = ? AND w.kit_version = ?
        AND o.output_key = ? AND o.asset_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM workflow_item_outputs summary WHERE summary.run_id = o.run_id
            AND summary.item_id = o.item_id AND summary.output_key = ?
        ) LIMIT 1
    `).get(scope.projectId, scope.kitId, scope.kitVersion, projection.sourceOutput, key)
    if (unindexed) return historyRequired

    const group = bySource.get(projection.sourceOutput) ?? []
    group.push({ projection, fingerprint })
    bySource.set(projection.sourceOutput, group)
  }

  if (!bySource.size) return undefined
  const historical = store.db.prepare(`
    SELECT o.run_id, o.item_id, w.task_id, o.port_schema, o.sha256, o.revision,
           w.revision AS run_revision, o.byte_length, o.asset_version,
           CASE WHEN length(CAST(o.value_json AS BLOB)) <= ? THEN o.value_json END AS value_json,
           a.task_id AS asset_task, a.version_no, a.kind, a.sha256 AS file_hash,
           CASE WHEN length(CAST(a.file_path AS BLOB)) <= 4096 THEN a.file_path END AS file_path,
           CASE WHEN length(CAST(a.metadata_json AS BLOB)) <= ? THEN a.metadata_json END AS metadata_json
    FROM workflow_item_outputs o
    JOIN workflow_runs w ON w.id = o.run_id
    LEFT JOIN tasks t ON t.id = w.task_id AND t.project_id = w.project_id
    LEFT JOIN assets a ON a.id = o.asset_id AND a.project_id = w.project_id AND a.task_id = t.id
    WHERE w.project_id = ? AND w.kit_id = ? AND w.kit_version <> ? AND w.task_id IS NOT ?
      AND o.output_key = ? AND o.asset_id IS NOT NULL
  `)
  for (const [sourceOutput, projections] of bySource) {
    const rows = historical.iterate(
      MAX_FINGERPRINT_BYTES, MAX_FINGERPRINT_BYTES,
      scope.projectId, scope.kitId, scope.kitVersion, scope.taskId, sourceOutput
    ) as Iterable<HistoricalCandidate>
    for (const row of rows) {
      const value = verifiedCandidate(row, sourceOutput, dataDir)
      if (value === undefined) return historyRequired
      for (const { projection, fingerprint } of projections) {
        const historicalFingerprint = contentFingerprint(value, projection)
        if (historicalFingerprint === undefined) return historyRequired
        if (historicalFingerprint === fingerprint) {
          return 'PACK_DUPLICATE_OUTPUT'
        }
      }
    }
  }
  return undefined
}
