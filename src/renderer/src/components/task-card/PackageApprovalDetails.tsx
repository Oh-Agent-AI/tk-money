import type { Approval } from '@shared/contracts'

export function PackageApprovalDetails({ approval }: { approval: Approval }) {
  try {
    const payload = JSON.parse(approval.payloadJson ?? '{}') as {
      platform?: string
      accountName?: string
      packageBinding?: { version: number; body: string; destinationUrl: string | null; hashtags: string[] }
    } | null
    const binding = payload?.packageBinding
    if (!binding) return null
    return (
      <div className="space-y-1 rounded border border-border p-2 text-xs">
        <p>{payload?.accountName} · {payload?.platform} · 内容包 v{binding.version}</p>
        <p className="whitespace-pre-wrap break-words">{binding.body}</p>
        {binding.destinationUrl && <p className="break-all">{binding.destinationUrl}</p>}
        {binding.hashtags?.length > 0 && <p>{binding.hashtags.join(' ')}</p>}
      </div>
    )
  } catch {
    return null
  }
}
