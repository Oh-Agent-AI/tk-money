import { useEffect, useState, type ReactNode } from 'react'
import type { BotMessage } from '@shared/contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import { useBotStore } from '@renderer/store/useBotStore'
import { BotActionButton } from '../bot/BotActionButton'
import { ChatMarkdown } from './ChatMarkdown'
import { KindChip, WithAttribution } from './ChatMessageParts'
import { ChatCardAccent } from './ChatMessageSurface'
import {
  buildWorkOrderConfirmRequest,
  createWorkOrderRequestId
} from '../work-orders/work-order-action-helpers'

function targetText(detail: WorkOrderDetailView): string[] {
  const criteria = detail.summary.pendingProposal?.content.criteria ?? detail.summary.criteria
  return criteria
    .filter((item) => item.required)
    .map((item) => {
      const target = item.target
      if (target.kind === 'number') {
        return `${item.statement} · 目标 ${target.operator} ${target.value}${target.unit ? ' ' + target.unit : ''}`
      }
      return item.statement
    })
}

export function WorkOrderConfirmCard({
  message,
  acted,
  acting
}: {
  message: BotMessage
  acted: boolean
  acting: boolean
}): ReactNode {
  const confirmAction = message.actions.find((action) => action.type === 'confirm_work_order') ?? null
  const orderId = confirmAction?.orderId ?? null
  const [detail, setDetail] = useState<WorkOrderDetailView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    if (!orderId) return
    let cancelled = false
    void window.ade.workOrders
      .detail(message.projectId, orderId)
      .then((view) => {
        if (!cancelled) setDetail(view)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [acted, message.projectId, orderId])

  async function confirm(): Promise<void> {
    if (!detail || !confirmAction || confirming) return
    setConfirming(true)
    setError(null)
    try {
      await window.ade.workOrders.confirm(
        buildWorkOrderConfirmRequest(detail, createWorkOrderRequestId())
      )
      await useBotStore.getState().act(message.projectId, message.id, confirmAction.id)
      const next = await window.ade.workOrders.detail(message.projectId, detail.orderId)
      setDetail(next)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setConfirming(false)
    }
  }

  const pending = detail?.summary.state === 'pending_confirmation'
  const quote = detail?.summary.pendingProposal?.content.originalRef.quote ?? null

  return (
    <WithAttribution note={message.generatedBy}>
      <article
        data-testid="work-order-confirm-card"
        className="relative overflow-hidden space-y-2 rounded-xl border border-warning-fg/35 bg-warning-surface py-2.5 pr-3.5 pl-4"
      >
        <ChatCardAccent tone="warning" />
        <div className="flex items-center gap-2 flex-wrap">
          <KindChip label="工单待确认" />
          {detail && (
            <span className="text-[10px] text-fg-muted">{detail.summary.state}</span>
          )}
        </div>
        <div className="text-sm text-foreground leading-relaxed">
          <ChatMarkdown text={message.text} />
        </div>
        {detail && (
          <div className="space-y-1 text-[11px] text-fg-subtle">
            <p>标题：{detail.summary.title}</p>
            {quote && <p>承诺原话：{quote}</p>}
            {targetText(detail).map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-[11px] text-danger-fg">
            {error}
          </p>
        )}
        {confirmAction && pending && (
          <div className="flex justify-end">
            <BotActionButton
              action={confirmAction}
              disabled={acted || acting || confirming}
              onClick={() => void confirm()}
            />
          </div>
        )}
      </article>
    </WithAttribution>
  )
}
