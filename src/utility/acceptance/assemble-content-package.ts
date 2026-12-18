import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Asset, Task } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { computeFileSha256, verifyPackageMedia } from '../media/ffprobe-ffmpeg'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from '../db/stop-block-guard'
import { deliveryRejectionReason } from './content-acceptance'
import { assertPackagePlatform, buildContentPackage } from './content-package'

const inputSchema = z.object({
  taskId: z.string().min(1),
  type: z.enum(['text', 'image_post', 'short_video']),
  body: z.string().max(100_000),
  assetIds: z.array(z.string().min(1)).max(9),
  destinationUrl: z.string().optional(),
  hashtags: z.array(z.string()).max(30).optional(),
  videoRequirements: z.object({
    width: z.number(),
    height: z.number(),
    minDurationMs: z.number(),
    maxDurationMs: z.number()
  }).optional()
}).strict()

function editableTask(store: AdeStore, taskId: string): Task {
  const task = store.getTask(taskId)
  if (task) {
    const stopBlockReason = getTaskUnresolvedStopBlockReason(store, task)
    if (stopBlockReason) {
      throw new Error(stopBlockTaskGateMessage('保存内容包', stopBlockReason))
    }
  }
  if (!task || !['general', 'content'].includes(task.taskType) ||
      !['todo', 'needs_you', 'review'].includes(task.status)) {
    throw new Error('只有待处理或待验收的内容任务可以生成内容包')
  }
  return task
}

export async function assembleContentPackage(store: AdeStore, dataDir: string, raw: unknown): Promise<Asset> {
  const input = inputSchema.parse(raw)
  const task = editableTask(store, input.taskId)
  if (task.execution?.expectedOutputs.some((output) => output.required && output.kind === 'image')) {
    throw new Error('任务要求独立图片交付，不能用内容包替代')
  }
  if (task.execution?.expectedOutputs.some((output) => output.required && output.kind === 'structured_data')) {
    throw new Error('该任务要求结构化数据交付，不能用手工内容包替代')
  }
  const media = input.assetIds.map((id) => {
    const asset = store.getAsset(id)
    const matches = input.type === 'image_post'
      ? asset?.kind === 'product_image' || asset?.kind === 'image'
      : input.type === 'short_video' && asset?.kind === 'generated_video'
    if (!asset || !matches || asset.projectId !== task.projectId) {
      throw new Error('内容包媒体类型不符或不属于当前项目')
    }
    const rejection = deliveryRejectionReason(task, asset)
    if (rejection) throw new Error(rejection)
    return asset
  })
  // A specialized video task must continue to deliver its own verified video.
  if (task.taskType === 'content' && (!task.execution || task.execution.executorId === 'video_replication') &&
      (input.type !== 'short_video' || media[0]?.taskId !== task.id)) {
    throw new Error('视频制作任务只能用自己生成的成片制作短视频包')
  }
  const manifest = buildContentPackage({
    type: input.type,
    title: task.title,
    body: input.body,
    destinationUrl: input.destinationUrl,
    hashtags: input.hashtags ?? [],
    videoRequirements: input.videoRequirements,
    media: media.map((asset) => ({
      assetId: asset.id,
      version: asset.versionNo,
      sha256: asset.sha256.trim().toLowerCase()
    }))
  })

  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  assertPackagePlatform(manifest, account?.platform)

  for (const asset of media) {
    const properties = await verifyPackageMedia(asset.filePath, input.type === 'image_post')
    const requirements = manifest.videoRequirements
    if (requirements && (!properties || properties.width !== requirements.width ||
        properties.height !== requirements.height ||
        properties.durationSec * 1000 < requirements.minDurationMs ||
        properties.durationSec * 1000 > requirements.maxDurationMs)) {
      throw new Error('成片分辨率或时长不符合约定')
    }
    if (await computeFileSha256(asset.filePath) !== asset.sha256.trim().toLowerCase()) {
      throw new Error('媒体在核验过程中发生变化，请重新选择')
    }
  }

  const current = editableTask(store, task.id)
  if (current.updatedAt !== task.updatedAt || current.targetArtifactId !== task.targetArtifactId ||
      current.status !== task.status) {
    throw new Error('任务已在核验期间变更，请刷新后重试')
  }
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n', 'utf8')
  if (bytes.length > 1024 * 1024) throw new Error('内容包超过 1 MiB')
  const directory = join(dataDir, 'content-packages')
  mkdirSync(directory, { recursive: true })
  const filePath = join(directory, randomUUID() + '.json')
  writeFileSync(filePath, bytes, { flag: 'wx' })
  try {
    return withTransaction(store, () => {
      const asset = store.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        skuId: task.skuId,
        kind: 'content_package',
        filePath,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        versionNo: store.getNextAssetVersion(task.id),
        outputLabel: '内容包',
        metadataJson: JSON.stringify({ decodedContentHash: manifest.contentHash, source: 'manual' })
      })
      const rejection = deliveryRejectionReason(task, asset, (id) => store.getAsset(id))
      if (rejection) throw new Error(rejection)
      store.updateTask({ taskId: task.id, targetArtifactId: asset.id, blockedReason: null })
      store.transitionTask({ taskId: task.id, toStatus: 'review' })
      return asset
    })
  } catch (error) {
    rmSync(filePath, { force: true })
    throw error
  }
}
