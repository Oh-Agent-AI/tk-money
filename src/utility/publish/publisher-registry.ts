import type { ArticleCandidateManifest, PublishTargetConfig } from '../../shared/contracts'

export interface PublisherCapabilities {
  submitForReview: boolean
  publish: boolean
  query: boolean
  update: boolean
  withdraw: boolean
}

export interface PublisherValidationResult {
  ok: boolean
  reason?: string
}

export interface PublisherIntent {
  operationKey: string
  title: string
  bodyMarkdown: string
  categoryId: string
  tags: string[]
  article: ArticleCandidateManifest
  target: PublishTargetConfig
}

export interface PublisherReceipt {
  outcome: 'submitted' | 'published' | 'rejected' | 'failed_before_effect' | 'unknown' | 'withdrawn'
  externalId?: string
  postId?: string
  canonicalUrl?: string
  authorUsername?: string
  categoryId?: string
  visible?: boolean
  /** Authenticated exact title/body/author/category and IDs verified; public read failed. */
  authenticatedVerified?: boolean
  visibility?: 'public' | 'restricted_or_unavailable'
  transportRef?: string
  verifiedAt?: string
  detail?: string
}

export interface PublisherHttp {
  request(input: {
    method: string
    url: string
    headers: Record<string, string>
    body?: string
    timeoutMs: number
  }): Promise<{ status: number; body: string; timedOut?: boolean }>
}

export interface PublisherAdapter {
  id: string
  version: string
  capabilities: PublisherCapabilities
  validateTarget(target: PublishTargetConfig): Promise<PublisherValidationResult>
  publish(intent: PublisherIntent, http: PublisherHttp, credential: string): Promise<PublisherReceipt>
  query(intent: PublisherIntent, http: PublisherHttp, credential: string, previous?: PublisherReceipt): Promise<PublisherReceipt>
}

const adapters = new Map<string, PublisherAdapter>()

export function publisherKey(id: string, version: string): string {
  return `${id}@${version}`
}

export function registerPublisher(adapter: PublisherAdapter): void {
  adapters.set(publisherKey(adapter.id, adapter.version), adapter)
}

export function getPublisher(id: string, version: string): PublisherAdapter | null {
  return adapters.get(publisherKey(id, version)) ?? null
}

export function listPublishers(): PublisherAdapter[] {
  return [...adapters.values()]
}

export function requirePublisher(id: string, version: string): PublisherAdapter {
  const adapter = getPublisher(id, version)
  if (!adapter) {
    throw new Error(`未登记的发布适配器 ${id}@${version}`)
  }
  return adapter
}
