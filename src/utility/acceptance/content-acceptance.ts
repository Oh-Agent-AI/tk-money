import { createHash } from 'node:crypto'
import { assertStructuredCsv, readStructuredDelivery } from './structured-data'
import { readContentPackage } from './content-package'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import type { Asset, AssetVerificationStatus, Task } from '../../shared/contracts'

export interface VideoClassificationInput {
  fileBytes: number
  probeOk: boolean
  durationMs: number | null
  hasVideoStream: boolean
  placeholderShotIds: string[]
}

/** Technical registration status. Business acceptance stays a separate human step. */
export function classifyGeneratedVideo(input: VideoClassificationInput): AssetVerificationStatus {
  if (input.fileBytes <= 0) return 'unplayable'
  if (!input.probeOk || !input.hasVideoStream || !input.durationMs || input.durationMs <= 0) {
    return 'unplayable'
  }
  if (input.placeholderShotIds.length > 0) return 'pending_verification'
  return 'verified'
}

export function placeholderShotIdsOf(asset: Asset): string[] {
  try {
    const meta = JSON.parse(asset.metadataJson) as { placeholderShotIds?: unknown }
    if (!Array.isArray(meta.placeholderShotIds)) return []
    return meta.placeholderShotIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  } catch {
    return []
  }
}

function technicalProbeFailed(asset: Asset): boolean {
  try {
    const meta = JSON.parse(asset.metadataJson) as { technicalProbe?: { ok?: boolean } }
    return Boolean(meta.technicalProbe && meta.technicalProbe.ok === false)
  } catch {
    return false
  }
}

/**
 * Acceptance is synchronous (SQLite transitions call it), so hash the file in
 * chunks here instead of loading a whole video into memory.
 */
export function fileSha256Sync(filePath: string): string {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let bytesRead = 0
    do {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead))
    } while (bytesRead > 0)
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * Returns a reason the asset cannot be treated as an acceptable delivery.
 * Null means the technical evidence is sufficient for a human accept / publish bind.
 * Video requires a successful probe (positive duration, verified). File existence is not enough.
 */
export function deliveryRejectionReason(
  task: Pick<Task, 'projectId'>,
  asset: Asset,
  resolveAsset?: (id: string) => Asset | null
): string | null {
  if (asset.projectId !== task.projectId) {
    return `产物 ${asset.id} 属于其他项目，不能验收或发布`
  }
  if (asset.verificationStatus === 'unplayable') {
    return `产物 ${asset.id} 不可播放，不能作为合格交付`
  }
  if (!asset.filePath || !existsSync(asset.filePath)) {
    return `产物 ${asset.id} 源文件缺失或不可读`
  }
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(asset.filePath)
  } catch {
    return `产物 ${asset.id} 源文件缺失或不可读`
  }
  // 剪映草稿有目录形式，其余交付物须为普通文件。
  if (stat.isDirectory() && asset.kind === 'jianying_draft') return null
  if (!stat.isFile()) {
    return `产物 ${asset.id} 不是普通文件，不能作为合格交付`
  }
  if (stat.size <= 0) {
    return `产物 ${asset.id} 文件为空，不能作为合格交付`
  }
  // The hash recorded at registration is the identity of the approved artifact.
  // Recompute it from disk so a swapped or edited file cannot pass acceptance or
  // publish binding under the old hash.
  let actualSha256: string
  try {
    actualSha256 = fileSha256Sync(asset.filePath)
  } catch {
    return `产物 ${asset.id} 源文件缺失或不可读`
  }
  const recordedSha256 = (asset.sha256 ?? '').trim().toLowerCase()
  if (!recordedSha256 || recordedSha256 !== actualSha256) {
    return `产物 ${asset.id} 源文件哈希与登记不一致（文件可能已被改动或替换），不能作为合格交付`
  }
  if (asset.kind === 'structured_data') {
    try {
      const metadata = JSON.parse(asset.metadataJson) as { structuredOutputFormat?: string }
      if (metadata.structuredOutputFormat === 'csv') {
        if (stat.size > 1024 * 1024) return 'CSV 交付超过 1 MiB'
        assertStructuredCsv(readFileSync(asset.filePath, 'utf8'))
      } else {
        readStructuredDelivery(asset.filePath)
      }
    } catch (error) {
      return `结构化交付无法验收：${error instanceof Error ? error.message : String(error)}`
    }
  }
  if (asset.kind === 'content_package') {
    try {
      const manifest = readContentPackage(asset)
      if (manifest.media.length > 0) {
        const proof = JSON.parse(asset.metadataJson) as { decodedContentHash?: string }
        if (proof.decodedContentHash !== manifest.contentHash || !resolveAsset) {
          return '内容包缺少宿主媒体解码证据'
        }
        for (const ref of manifest.media) {
          const media = resolveAsset(ref.assetId)
          const allowedKind = manifest.type === 'image_post'
            ? media?.kind === 'image' || media?.kind === 'product_image'
            : media?.kind === 'generated_video'
          if (!media || !allowedKind || media.versionNo !== ref.version ||
              media.sha256.trim().toLowerCase() !== ref.sha256) {
            return '内容包媒体归属、类型或版本已变化'
          }
          const issue = deliveryRejectionReason(task, media)
          if (issue) return issue
        }
      }
    } catch (error) {
      return `内容包无法验收：${error instanceof Error ? error.message : String(error)}`
    }
  }
  const placeholders = placeholderShotIdsOf(asset)
  if (placeholders.length > 0) {
    return `产物 ${asset.id} 含占位镜头（${placeholders.join('、')}），不能作为合格内容`
  }
  if (technicalProbeFailed(asset)) {
    return `产物 ${asset.id} 的技术探测失败，不能作为合格交付`
  }
  if (asset.kind === 'generated_video') {
    if (asset.verificationStatus !== 'verified') {
      return `视频 ${asset.id} 缺少通过的技术核验（当前 ${asset.verificationStatus}），不能仅凭文件存在验收`
    }
    if (!asset.durationMs || asset.durationMs <= 0) {
      return `视频 ${asset.id} 没有有效时长，不能当作可解码成片`
    }
  }
  return null
}
