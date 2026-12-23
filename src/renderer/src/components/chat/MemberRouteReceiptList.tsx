import type { MemberRouteReceipt } from '@shared/member-contracts'

export function formatMemberRouteReceipt(item: MemberRouteReceipt): string {
  switch (item.status) {
    case 'completed':
      return `✓ ${item.displayName} 已回复`
    case 'processing':
      return `● ${item.displayName} 处理中`
    case 'queued':
      return `● ${item.displayName} 等待投递`
    case 'stored':
      return `· ${item.displayName} 已落库（未请求回复）`
    case 'deferred':
      return `! ${item.displayName} 暂缓投递：${item.reason || item.reasonCode || '稍后重试'}`
    case 'blocked':
      return `! ${item.displayName} ${item.reason || item.reasonCode || '预算未授权/Runtime 未就绪'}`
    case 'uncertain':
      return `! ${item.displayName} 结果待核对，勿盲目重发`
    case 'cancelled':
      return `! ${item.displayName} 已取消`
  }
}

export function MemberRouteReceiptList({
  receipts,
  compact = false
}: {
  receipts: readonly MemberRouteReceipt[]
  compact?: boolean
}) {
  if (receipts.length === 0) return null
  return (
    <ul
      data-testid="member-route-receipts"
      className={`flex flex-wrap gap-x-3 gap-y-1 ${compact ? 'text-[10px]' : 'text-[11px]'}`}
    >
      {receipts.map((item) => {
        const tone =
          item.status === 'completed'
            ? 'text-success-fg'
            : item.status === 'processing' || item.status === 'queued'
              ? 'text-info-fg'
              : item.status === 'blocked' || item.status === 'uncertain' || item.status === 'deferred'
                ? 'text-warning-fg'
                : 'text-fg-muted'
        return (
          <li
            key={`${item.memberId}:${item.route}`}
            data-member-id={item.memberId}
            data-status={item.status}
            className={`${tone} break-words`}
            title={item.reason ?? item.reasonCode ?? undefined}
          >
            {formatMemberRouteReceipt(item)}
          </li>
        )
      })}
    </ul>
  )
}
