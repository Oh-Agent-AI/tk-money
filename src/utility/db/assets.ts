import type { Asset, AssetVerificationStatus, Benchmark, StoryboardBlueprint } from '../../shared/contracts'
import { type CreateAssetRecordInput, type CreateBenchmarkRecordInput, isPathReadable, newId, nowIso, type SqlRow } from './store-shared'
import { rowToAsset, rowToBenchmark } from './rows'
import type { AdeStore } from './store'

// ==================== Assets ====================

export function listAssets(store: AdeStore, projectId: string, skuId?: string): Asset[] {
  const rows = (
    skuId
      ? store.db
          .prepare(
            'SELECT * FROM assets WHERE project_id = ? AND sku_id = ? ORDER BY created_at DESC, rowid DESC'
          )
          .all(projectId, skuId)
      : store.db
          .prepare('SELECT * FROM assets WHERE project_id = ? ORDER BY created_at DESC, rowid DESC')
          .all(projectId)
  ) as SqlRow[]
  return rows.map(rowToAsset)
}

export function getAsset(store: AdeStore, assetId: string): Asset | null {
  const row = store.db
    .prepare('SELECT * FROM assets WHERE id = ?')
    .get(assetId) as SqlRow | undefined
  return row ? rowToAsset(row) : null
}

export function createAsset(store: AdeStore, input: CreateAssetRecordInput): Asset {
  const id = input.id ?? newId('ast')
  const now = nowIso()

  store.db
    .prepare(
      `INSERT INTO assets (
        id, project_id, sku_id, task_id, run_id, version_no, input_hash,
        output_label, verification_status, kind, file_path, sha256,
        duration_ms, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.skuId ?? null,
      input.taskId ?? null,
      input.runId ?? null,
      input.versionNo ?? 1,
      input.inputHash ?? null,
      input.outputLabel ?? null,
      input.verificationStatus ?? 'pending_verification',
      input.kind,
      input.filePath,
      input.sha256,
      input.durationMs ?? null,
      input.metadataJson ?? '{}',
      now
    )

  return getAsset(store, id)!
}

export function updateAssetVerificationStatus(store: AdeStore, assetId: string, status: AssetVerificationStatus): Asset {
  const existing = getAsset(store, assetId)
  if (!existing) {
    throw new Error(`Asset not found: ${assetId}`)
  }
  store.db
    .prepare('UPDATE assets SET verification_status = ? WHERE id = ?')
    .run(status, assetId)
  return getAsset(store, assetId)!
}

export function getLinkedAssetsRaw(store: AdeStore, taskId: string, targetArtifactId?: string | null): Asset[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM assets WHERE task_id = ? ORDER BY version_no DESC, created_at DESC, rowid DESC'
    )
    .all(taskId) as SqlRow[]
  const assets = rows.map(rowToAsset)
  if (targetArtifactId && !assets.some((a) => a.id === targetArtifactId)) {
    const target = getAsset(store, targetArtifactId)
    if (target) {
      assets.push(target)
    }
  }
  return assets
}

export function listTaskArtifacts(store: AdeStore, taskId: string): Asset[] {
  const task = store.getTask(taskId)
  const assets = getLinkedAssetsRaw(store, taskId, task?.targetArtifactId)
  return assets.map((asset) => {
    if (asset.verificationStatus !== 'unplayable' && !isPathReadable(asset.filePath)) {
      if (asset.verificationStatus === 'verified') {
        store.db
          .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
          .run(asset.id)
      }
      return {
        ...asset,
        verificationStatus: 'missing_source'
      }
    }
    return asset
  })
}

export function getNextAssetVersion(store: AdeStore, taskId: string | null, benchmarkId?: string | null): number {
  if (taskId) {
    const row = store.db
      .prepare('SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM assets WHERE task_id = ?')
      .get(taskId) as SqlRow | undefined
    return Number(row?.max_ver ?? 0) + 1
  }
  if (benchmarkId) {
    const row = store.db
      .prepare(
        "SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM assets WHERE json_extract(metadata_json, '$.benchmarkId') = ?"
      )
      .get(benchmarkId) as SqlRow | undefined
    return Number(row?.max_ver ?? 0) + 1
  }
  return 1
}

// ==================== Benchmarks ====================

export function listBenchmarks(store: AdeStore, projectId: string): Benchmark[] {
  const rows = store.db
    .prepare('SELECT * FROM benchmarks WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToBenchmark)
}

export function getBenchmark(store: AdeStore, benchmarkId: string): Benchmark | null {
  const row = store.db
    .prepare('SELECT * FROM benchmarks WHERE id = ?')
    .get(benchmarkId) as SqlRow | undefined
  return row ? rowToBenchmark(row) : null
}

export function createBenchmark(store: AdeStore, input: CreateBenchmarkRecordInput): Benchmark {
  const id = input.id ?? newId('bm')
  const now = nowIso()

  store.db
    .prepare(
      `INSERT INTO benchmarks (
        id, project_id, platform, source_url, account_handle, title,
        clone_mode, blueprint_json, visual_lock_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.platform,
      input.sourceUrl,
      input.accountHandle ?? null,
      input.title,
      input.cloneMode,
      input.blueprintJson ?? null,
      input.visualLockJson ?? null,
      now
    )

  return getBenchmark(store, id)!
}

export function updateBenchmarkBlueprint(store: AdeStore, benchmarkId: string, blueprint: StoryboardBlueprint): Benchmark {
  const existing = getBenchmark(store, benchmarkId)
  if (!existing) {
    throw new Error(`Benchmark not found: ${benchmarkId}`)
  }

  store.db
    .prepare(
      `UPDATE benchmarks
       SET blueprint_json = ?, visual_lock_json = ?
       WHERE id = ?`
    )
    .run(JSON.stringify(blueprint), JSON.stringify(blueprint.visualLock), benchmarkId)

  return getBenchmark(store, benchmarkId)!
}
