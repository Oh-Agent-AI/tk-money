import type { Approval } from '@shared/contracts'

export function PackageApprovalDetails({ approval }: { approval: Approval }) {
  try {
    const payload = JSON.parse(approval.payloadJson ?? '{}') as {
      platform?: string
      accountName?: string
      packageBinding?: {
        version: number
        type?: string
        title?: string
        body: string
        destinationUrl: string | null
        hashtags: string[]
        media?: Array<{ assetId: string; version: number; sha256: string }>
        videoRequirements?: {
          width: number; height: number; minDurationMs: number; maxDurationMs: number
        } | null
        article?: { summary?: string; sources?: unknown[] }
      }
    } | null
    const binding = payload?.packageBinding
    if (!binding) return null
    return (
      <div className="space-y-1 rounded border border-border p-2 text-xs">
        <p>{payload?.accountName} · {payload?.platform} · 内容包 v{binding.version}{binding.type ? ` · ${binding.type}` : ''}</p>
        {binding.title && <p className="font-medium break-words">{binding.title}</p>}
        <p className="whitespace-pre-wrap break-words">{binding.body}</p>
        {binding.destinationUrl && <p className="break-all">{binding.destinationUrl}</p>}
        {binding.hashtags?.length > 0 && <p>{binding.hashtags.join(' ')}</p>}
        {binding.media && binding.media.length > 0 && (
          <p className="break-all text-fg-subtle">
            媒体：{binding.media.map((item) => `${item.assetId} v${item.version} ${item.sha256.slice(0, 10)}`).join('、')}
          </p>
        )}
        {binding.videoRequirements && (
          <p className="text-fg-subtle">
            视频要求：{binding.videoRequirements.width}×{binding.videoRequirements.height}，
            {binding.videoRequirements.minDurationMs}–{binding.videoRequirements.maxDurationMs} ms
          </p>
        )}
        {binding.article && (
          <div className="space-y-1 text-fg-subtle">
            <p>文章摘要：{binding.article.summary}</p>
            <p>来源数：{Array.isArray(binding.article.sources) ? binding.article.sources.length : 0}</p>
          </div>
        )}
      </div>
    )
  } catch {
    return null
  }
}
