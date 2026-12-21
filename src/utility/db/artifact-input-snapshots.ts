import { createHash } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import type { ArtifactInputSnapshotItem } from '../executor/artifact-binding-resolution'
import { newId, nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export type ArtifactInputSnapshotOwnerKind = 'agent_run' | 'workflow_start' | 'workflow_run'

export interface ArtifactInputSnapshotRecord {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly ownerKind: ArtifactInputSnapshotOwnerKind
  readonly ownerId: string
  readonly executionRevision: string
  readonly dependencyDigest: string
  readonly baselineVersion: number | null
  readonly items: ArtifactInputSnapshotItem[]
  readonly snapshotSha256: string
  readonly createdAt: string
}

function rowToSnapshot(row: SqlRow): ArtifactInputSnapshotRecord {
  let items: ArtifactInputSnapshotItem[] = []
  try {
    const parsed = JSON.parse(String(row.snapshot_json)) as unknown
    if (Array.isArray(parsed)) items = parsed as ArtifactInputSnapshotItem[]
  } catch {
    items = []
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    ownerKind: String(row.owner_kind) as ArtifactInputSnapshotOwnerKind,
    ownerId: String(row.owner_id),
    executionRevision: String(row.execution_revision),
    dependencyDigest: String(row.dependency_digest),
    baselineVersion: row.baseline_version == null ? null : Number(row.baseline_version),
    items,
    snapshotSha256: String(row.snapshot_sha256),
    createdAt: String(row.created_at)
  }
}

export function artifactInputSnapshotSha256(items: readonly ArtifactInputSnapshotItem[]): string {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex')
}

export function recordArtifactInputSnapshot(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    ownerKind: ArtifactInputSnapshotOwnerKind
    ownerId: string
    executionRevision: string
    dependencyDigest: string
    baselineVersion?: number | null
    items: readonly ArtifactInputSnapshotItem[]
    now?: string
  }
): { snapshot: ArtifactInputSnapshotRecord; created: boolean } {
  const existing = getArtifactInputSnapshotByOwner(store, input.ownerKind, input.ownerId)
  if (existing) {
    if (existing.taskId !== input.taskId) {
      throw new Error(`输入快照归属冲突：${input.ownerKind}:${input.ownerId} 已属于任务 ${existing.taskId}`)
    }
    if (JSON.stringify(existing.items) !== JSON.stringify(input.items)) {
      throw new Error(`输入快照内容冲突：${input.ownerKind}:${input.ownerId} 的输入清单已登记且不可改写`)
    }
    return { snapshot: existing, created: false }
  }
  const items = input.items.map((item) => ({ ...item }))
  const id = newId('inpsnap')
  const now = input.now ?? nowIso()
  const snapshotSha256 = artifactInputSnapshotSha256(items)
  store.db
    .prepare(
      `INSERT INTO artifact_input_snapshots (
        id, project_id, task_id, owner_kind, owner_id, execution_revision,
        dependency_digest, baseline_version, snapshot_json, snapshot_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.taskId,
      input.ownerKind,
      input.ownerId,
      input.executionRevision,
      input.dependencyDigest,
      input.baselineVersion ?? null,
      JSON.stringify(items),
      snapshotSha256,
      now
    )
  return {
    snapshot: {
      id,
      projectId: input.projectId,
      taskId: input.taskId,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      executionRevision: input.executionRevision,
      dependencyDigest: input.dependencyDigest,
      baselineVersion: input.baselineVersion ?? null,
      items,
      snapshotSha256,
      createdAt: now
    },
    created: true
  }
}

export function getArtifactInputSnapshotByOwner(
  store: AdeStore,
  ownerKind: ArtifactInputSnapshotOwnerKind,
  ownerId: string
): ArtifactInputSnapshotRecord | null {
  const row = store.db
    .prepare('SELECT * FROM artifact_input_snapshots WHERE owner_kind = ? AND owner_id = ?')
    .get(ownerKind, ownerId) as SqlRow | undefined
  return row ? rowToSnapshot(row) : null
}

export function getArtifactInputSnapshotById(store: AdeStore, id: string): ArtifactInputSnapshotRecord | null {
  const row = store.db
    .prepare('SELECT * FROM artifact_input_snapshots WHERE id = ?')
    .get(id) as SqlRow | undefined
  return row ? rowToSnapshot(row) : null
}

export function latestTaskArtifactInputSnapshot(
  store: AdeStore,
  taskId: string
): ArtifactInputSnapshotRecord | null {
  const row = store.db
    .prepare('SELECT * FROM artifact_input_snapshots WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(taskId) as SqlRow | undefined
  return row ? rowToSnapshot(row) : null
}

/** 当前候选交付物所属运行的输入快照：普通运行按候选资产的 runId，Workflow 按候选资产的 workflowRunId 找启动记录。 */
export function candidateRunArtifactInputSnapshot(
  store: AdeStore,
  task: Pick<Task, 'id' | 'targetArtifactId'>
): ArtifactInputSnapshotRecord | null {
  if (!task.targetArtifactId) return null
  const asset = store.getAsset(task.targetArtifactId)
  if (!asset) return null
  if (asset.runId) return getArtifactInputSnapshotByOwner(store, 'agent_run', asset.runId)
  let workflowRunId: string | null = null
  try {
    const metadata = JSON.parse(asset.metadataJson || '{}') as { workflowRunId?: unknown }
    workflowRunId = typeof metadata.workflowRunId === 'string' ? metadata.workflowRunId : null
  } catch {
    workflowRunId = null
  }
  if (!workflowRunId) return null
  const start = store.db
    .prepare(
      `SELECT id FROM workflow_task_starts
        WHERE task_id = ? AND run_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(task.id, workflowRunId) as { id?: string } | undefined
  return start?.id ? getArtifactInputSnapshotByOwner(store, 'workflow_start', start.id) : null
}
