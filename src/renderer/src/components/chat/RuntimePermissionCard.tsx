import { useState } from 'react'
import { Check, CircleAlert, Loader2, ShieldAlert } from 'lucide-react'
import type { ChatBlock } from '@shared/chat/contracts'
import type { AnswerPermissionHandler } from './transcript-types'
import { submitRuntimePermissionAnswer } from './permission-answer'
import { ChatMessageSurface } from './ChatMessageSurface'

type RuntimePermissionBlock = Extract<ChatBlock, { kind: 'runtime_permission' }>

export function RuntimePermissionCard({
  block,
  onAnswer
}: {
  block: RuntimePermissionBlock
  onAnswer?: AnswerPermissionHandler
}) {
  const [busyOption, setBusyOption] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pending = block.state === 'pending'
  const fallbackHandler: AnswerPermissionHandler | undefined =
    onAnswer ??
    (typeof window !== 'undefined' && window.ade?.agentSession?.answerPermission
      ? (sessionId, requestId, optionId) =>
          window.ade.agentSession.answerPermission(sessionId, requestId, optionId)
      : undefined)

  const answer = async (optionId: string | null): Promise<void> => {
    if (!pending || busyOption !== null || !fallbackHandler) return
    setBusyOption(optionId ?? '__reject__')
    setError(null)
    try {
      const message = await submitRuntimePermissionAnswer(
        fallbackHandler,
        block.sessionId,
        block.requestId,
        optionId
      )
      if (message) setError(message)
    } finally {
      setBusyOption(null)
    }
  }

  const stateLabel =
    block.state === 'answered'
      ? `已选择 ${block.decision ?? 'allow'}`
      : block.state === 'expired'
        ? '已过期（回合已结束或会话已关闭）'
        : block.state === 'cancelled'
          ? '已取消'
          : null

  return (
    <div data-testid={`runtime-permission-${block.requestId}`} data-state={block.state} data-session-id={block.sessionId}>
    <ChatMessageSurface
      role="action"
      tone={pending ? 'warning' : 'neutral'}
      className={`space-y-2 text-xs ${pending ? 'text-warning-fg' : 'text-fg-muted'}`}
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground flex-wrap">
        <ShieldAlert className="w-3.5 h-3.5 text-warning-fg shrink-0" aria-hidden="true" />
        <span>权限请求：{block.title}</span>
        <span className="ml-auto text-[10px] font-mono text-fg-muted">{block.requestId}</span>
      </div>
      {block.summary && <p className="text-[11px] text-fg-subtle break-words">{block.summary}</p>}
      {stateLabel ? (
        <div className="flex items-center gap-1.5 text-[11px] text-fg-subtle">
          {block.state === 'answered' && <Check className="w-3 h-3" aria-hidden="true" />}
          {stateLabel}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {(block.options ?? []).map((option) => (
            <button
              key={option.optionId}
              type="button"
              disabled={!fallbackHandler || busyOption !== null}
              onClick={() => void answer(option.optionId)}
              className="px-2 py-1 rounded-md border border-warning-fg/40 bg-warning-surface hover:opacity-90 text-[11px] text-warning-fg cursor-pointer disabled:opacity-50"
            >
              {busyOption === option.optionId && <Loader2 className="w-3 h-3 inline animate-spin mr-1" />}
              {option.name}
            </button>
          ))}
          <button
            type="button"
            disabled={!fallbackHandler || busyOption !== null}
            onClick={() => void answer(null)}
            className="px-2 py-1 rounded-md border border-border text-[11px] text-fg-subtle hover:bg-hover cursor-pointer disabled:opacity-50"
          >
            {busyOption === '__reject__' ? '处理中…' : '拒绝'}
          </button>
        </div>
      )}
      {error && (
        <div role="alert" data-testid="runtime-permission-error" className="flex items-center gap-1 text-[11px] text-danger-fg break-words">
          <CircleAlert className="w-3 h-3 shrink-0" aria-hidden="true" />
          {error}
        </div>
      )}
    </ChatMessageSurface>
    </div>
  )
}
