import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ArticleCandidateManifest, ArticlePackageInput, Asset, Task } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from '../db/stop-block-guard'
import { invalidatePackageApprovals } from '../db/publish-binding'
import { deliveryRejectionReason } from './content-acceptance'
import { assertPackagePlatform, buildArticlePackage } from './content-package'

const sourceSchema = z.object({
  sourceId: z.string().min(1),
  canonicalUrl: z.string().min(1),
  retrievedAt: z.string().min(1),
  evidenceHash: z.string().min(1),
  locator: z.string().optional(),
  permission: z.enum(['public_authorized', 'licensed', 'own', 'unknown']),
  freshness: z.string().optional()
}).strict()

const inputSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().optional(),
  summary: z.string().max(2_000),
  bodyMarkdown: z.string().max(100_000),
  categoryKey: z.string().min(1),
  tags: z.array(z.string()).max(30).optional(),
  locale: z.string().optional(),
  jurisdictions: z.array(z.string()).max(20).optional(),
  sources: z.array(sourceSchema).min(1).max(30),
  checkedAt: z.string().optional(),
  attribution: z.object({
    authorId: z.string().min(1),
    editorialDisclosure: z.string().min(1)
  }).strict()
}).strict()

function editableTask(store: AdeStore, taskId: string): Task {
  const task = store.getTask(taskId)
  if (task) {
    const stopBlockReason = getTaskUnresolvedStopBlockReason(store, task)
    if (stopBlockReason) {
      throw new Error(stopBlockTaskGateMessage('保存文章包', stopBlockReason))
    }
  }
  if (!task || !['general', 'content'].includes(task.taskType) ||
      !['todo', 'needs_you', 'review'].includes(task.status)) {
    throw new Error('只有待处理或待验收的内容任务可以生成文章包')
  }
  return task
}

export async function assembleArticlePackage(store: AdeStore, dataDir: string, raw: unknown): Promise<Asset> {
  const input = inputSchema.parse(raw) as ArticlePackageInput
  const task = editableTask(store, input.taskId)
  if (task.execution?.expectedOutputs.some((output) => output.required && output.kind === 'image')) {
    throw new Error('任务要求独立图片交付，不能用文章包替代')
  }
  if (task.execution?.expectedOutputs.some((output) => output.required && output.kind === 'structured_data')) {
    throw new Error('该任务要求结构化数据交付，不能用手工文章包替代')
  }
  const manifest = buildArticlePackage({
    title: (input.title ?? task.title).trim(),
    summary: input.summary,
    bodyMarkdown: input.bodyMarkdown,
    categoryKey: input.categoryKey,
    tags: input.tags ?? [],
    locale: input.locale ?? 'zh-CN',
    jurisdictions: input.jurisdictions ?? [],
    sources: input.sources,
    checkedAt: input.checkedAt ?? new Date().toISOString(),
    attribution: input.attribution
  })
  return persistArticlePackage(store, dataDir, task, manifest)
}

/** Shared writer for manual assembly and trusted host assembly. */
export function persistArticlePackage(
  store: AdeStore, dataDir: string, task: Task, manifest: ArticleCandidateManifest,
  recordPackAssembly?: (asset: Asset) => void
): Asset {
  const previousArtifactId = task.targetArtifactId
  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  assertPackagePlatform(manifest, account?.platform)

  const current = editableTask(store, task.id)
  if (current.updatedAt !== task.updatedAt || current.targetArtifactId !== task.targetArtifactId ||
      current.status !== task.status) {
    throw new Error('任务已在核验期间变更，请刷新后重试')
  }
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n', 'utf8')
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
        outputLabel: '文章包',
        metadataJson: JSON.stringify({
          decodedContentHash: manifest.contentHash,
          source: recordPackAssembly ? 'article_pack' : 'manual',
          articleSchemaVersion: 2
        })
      })
      const rejection = deliveryRejectionReason(task, asset, (id) => store.getAsset(id))
      if (rejection) throw new Error(rejection)
      store.updateTask({ taskId: task.id, targetArtifactId: asset.id, blockedReason: null })
      if (previousArtifactId && previousArtifactId !== asset.id) {
        invalidatePackageApprovals(store, previousArtifactId, '文章已换版，旧发布审批失效')
      }
      store.transitionTask({ taskId: task.id, toStatus: 'review' })
      recordPackAssembly?.(asset)
      return asset
    })
  } catch (error) {
    rmSync(filePath, { force: true })
    throw error
  }
}
