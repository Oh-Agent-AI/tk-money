import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import { getPlatformProfile } from '../../shared/platform-registry'
import type {
  ArticleCandidateManifest,
  Asset,
  ContentPackageManifest,
  LegacyContentPackageManifest,
  SourceEvidence
} from '../../shared/contracts'

function isHttpDestination(value: string): boolean {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

const payloadSchema = z.object({
  schemaVersion: z.literal(1),
  type: z.enum(['text', 'image_post', 'short_video']),
  title: z.string().trim().min(1),
  body: z.string().trim(),
  destinationUrl: z.string().trim().refine(isHttpDestination).optional(),
  hashtags: z.array(z.string().trim().min(1)).max(30),
  videoRequirements: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    minDurationMs: z.number().int().positive(),
    maxDurationMs: z.number().int().positive()
  }).refine((value) => value.minDurationMs <= value.maxDurationMs).optional(),
  media: z.array(z.object({
    assetId: z.string().min(1),
    version: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/)
  })).max(9)
}).strict()

const sourceSchema = z.object({
  sourceId: z.string().trim().min(1),
  canonicalUrl: z.string().trim().refine(isHttpDestination),
  retrievedAt: z.string().trim().min(1),
  evidenceHash: z.string().regex(/^[a-f0-9]{64}$/),
  locator: z.string().trim().min(1).optional(),
  permission: z.enum(['public_authorized', 'licensed', 'own', 'unknown']),
  freshness: z.string().trim().min(1).optional()
}).strict()

const articlePayloadSchema = z.object({
  schemaVersion: z.literal(2),
  type: z.literal('article'),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  bodyMarkdown: z.string().trim().min(1),
  categoryKey: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).max(30),
  locale: z.string().trim().min(1),
  jurisdictions: z.array(z.string().trim().min(1)).max(20),
  sources: z.array(sourceSchema).min(1).max(30),
  checkedAt: z.string().trim().min(1),
  attribution: z.object({
    authorId: z.string().trim().min(1),
    editorialDisclosure: z.string().trim().min(1)
  }).strict()
}).strict()

function contentHash(payload: Omit<LegacyContentPackageManifest, 'contentHash'> | Omit<ArticleCandidateManifest, 'contentHash'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function isArticlePackage(manifest: ContentPackageManifest): manifest is ArticleCandidateManifest {
  return manifest.schemaVersion === 2 && manifest.type === 'article'
}

export function packageBody(manifest: ContentPackageManifest): string {
  return isArticlePackage(manifest) ? manifest.bodyMarkdown : manifest.body
}

export function packageHashtags(manifest: ContentPackageManifest): string[] {
  return isArticlePackage(manifest) ? manifest.tags : manifest.hashtags
}

export function packageMedia(manifest: ContentPackageManifest): LegacyContentPackageManifest['media'] {
  return isArticlePackage(manifest) ? [] : manifest.media
}

export function buildContentPackage(input: Omit<LegacyContentPackageManifest, 'schemaVersion' | 'contentHash'>): LegacyContentPackageManifest {
  const payload = payloadSchema.parse({ schemaVersion: 1, ...input })
  validateContentPackageShape(payload)
  const manifest = { ...payload, contentHash: contentHash(payload) }
  if (Buffer.byteLength(JSON.stringify(manifest) + '\n', 'utf8') > 1024 * 1024) {
    throw new Error('内容包超过 1 MiB')
  }
  return manifest
}

export function buildTextContentPackage(title: string, body: string): LegacyContentPackageManifest {
  return buildContentPackage({ type: 'text', title, body, hashtags: [], media: [] })
}

export function assertSourceEvidence(sources: SourceEvidence[]): SourceEvidence[] {
  const parsed = z.array(sourceSchema).min(1).max(30).parse(sources)
  for (const source of parsed) {
    if (source.permission === 'unknown') {
      throw new Error(`来源 ${source.sourceId} 的使用许可未知，不能写入文章候选`)
    }
    if (!Number.isFinite(Date.parse(source.retrievedAt))) {
      throw new Error(`来源 ${source.sourceId} 的 retrievedAt 不是有效时间`)
    }
  }
  if (new Set(parsed.map((item) => item.sourceId)).size !== parsed.length) {
    throw new Error('文章来源 sourceId 重复')
  }
  return parsed
}

export function buildArticlePackage(
  input: Omit<ArticleCandidateManifest, 'schemaVersion' | 'contentHash' | 'type'>
): ArticleCandidateManifest {
  const payload = articlePayloadSchema.parse({
    schemaVersion: 2,
    type: 'article',
    ...input,
    sources: assertSourceEvidence(input.sources)
  })
  if (!Number.isFinite(Date.parse(payload.checkedAt))) {
    throw new Error('文章核验时间 checkedAt 无效')
  }
  const manifest = { ...payload, contentHash: contentHash(payload) }
  if (Buffer.byteLength(JSON.stringify(manifest) + '\n', 'utf8') > 1024 * 1024) {
    throw new Error('文章包超过 1 MiB')
  }
  return manifest
}

function validateContentPackageShape(payload: Omit<LegacyContentPackageManifest, 'contentHash'>): void {
  if (payload.type === 'text' && (!payload.body || payload.media.length > 0)) {
    throw new Error('文本内容包必须有正文且不得包含媒体')
  }
  if (payload.type === 'image_post' && (!payload.body || payload.media.length === 0)) {
    throw new Error('图文内容包必须有正文和图片')
  }
  if (payload.type === 'short_video' && (payload.media.length !== 1 || !payload.videoRequirements)) {
    throw new Error('短视频内容包须绑定一条成片，并约定分辨率和时长')
  }
  if (payload.type !== 'short_video' && payload.videoRequirements) {
    throw new Error('只有短视频内容包可以设置视频要求')
  }
  if (new Set(payload.media.map((media) => media.assetId)).size !== payload.media.length) {
    throw new Error('内容包媒体重复')
  }
}

export function readContentPackage(asset: Asset): ContentPackageManifest {
  if (asset.kind !== 'content_package') throw new Error('产物不是内容包')
  if (statSync(asset.filePath).size > 1024 * 1024) throw new Error('内容包超过 1 MiB')
  return parseContentPackage(readFileSync(asset.filePath, 'utf8'))
}

export function parseContentPackage(content: string): ContentPackageManifest {
  if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) throw new Error('内容包超过 1 MiB')
  const raw = JSON.parse(content) as { schemaVersion?: unknown; type?: unknown }
  if (raw?.schemaVersion === 2 || raw?.type === 'article') {
    return parseArticlePackage(content)
  }
  const manifest = payloadSchema.extend({ contentHash: z.string() }).parse(raw)
  const { contentHash: recordedHash, ...payload } = manifest
  if (recordedHash !== contentHash(payload)) throw new Error('内容包正文或媒体清单哈希不一致')
  validateContentPackageShape(payload)
  return manifest
}

export function parseArticlePackage(content: string): ArticleCandidateManifest {
  if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) throw new Error('文章包超过 1 MiB')
  const manifest = articlePayloadSchema.extend({ contentHash: z.string() }).parse(JSON.parse(content))
  const { contentHash: recordedHash, ...payload } = manifest
  if (recordedHash !== contentHash(payload)) throw new Error('文章正文或来源清单哈希不一致')
  assertSourceEvidence(payload.sources)
  return manifest
}

export function assertPackagePlatform(manifest: ContentPackageManifest, platform?: string): void {
  if (!platform) return
  const profile = getPlatformProfile(platform)
  if (!profile || !profile.contentTypes.includes(manifest.type)) {
    throw new Error('内容包格式不适用于任务绑定的平台')
  }
}
