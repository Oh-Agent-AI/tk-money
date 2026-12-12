import { Check, CircleAlert, ClipboardList, Loader2, Target, TriangleAlert } from 'lucide-react'
import type { BotMessage, OkrDraft, PlanPreviewItem } from '@shared/contracts'
import { ROLE_META } from '@renderer/components/task-card/meta'
import { formatMetricValue } from '@renderer/components/okr/okr-helpers'
import { useBotStore } from '@renderer/store/useBotStore'
import { formatUsd, getPlanConfirmBlockReason, metricScopeLabel, sortPreFlightIssues } from './chat-helpers'

const BADGE_CLASS = {
  confirm: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
  executor: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
  depends: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
}

function ItemBadges({ item }: { item: PlanPreviewItem }) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
      <span className={`px-1.5 py-0.5 rounded border ${ROLE_META[item.agentRole].className}`}>
        {ROLE_META[item.agentRole].label}
      </span>
      {item.accountName && <span className="text-slate-400">{item.accountName}</span>}
      {item.skuCode && (
        <span className="font-mono px-1.5 py-0.5 rounded bg-slate-800/80 text-slate-300">{item.skuCode}</span>
      )}
      {item.requiresHumanConfirm && (
        <span className={`px-1.5 py-0.5 rounded border ${BADGE_CLASS.confirm}`}>需人工确认</span>
      )}
      {!item.executorSupported && (
        <span className={`px-1.5 py-0.5 rounded border ${BADGE_CLASS.executor}`}>执行器未接入</span>
      )}
      {item.dependsOnKey && (
        <span className={`px-1.5 py-0.5 rounded border ${BADGE_CLASS.depends}`} title={item.dependsOnKey}>
          依赖 {item.dependsOnKey}
        </span>
      )}
    </div>
  )
}

export function PlanMessageCard({
  message,
  projectId,
  acted,
  acting,
  pendingToken
}: {
  message: BotMessage
  projectId: string
  acted: boolean
  acting: boolean
  pendingToken: string | null
}) {
  const plan = message.plan
  if (!plan) {
    return (
      <div className="max-w-[86%] rounded-2xl rounded-bl-sm border border-slate-800 bg-slate-900 px-3.5 py-2 text-sm leading-relaxed text-slate-200 whitespace-pre-wrap">
        {message.text}
      </div>
    )
  }

  const confirmAction = message.actions.find((action) => action.type === 'confirm_plan') ?? null
  const blockingCount = message.preFlight.filter((issue) => issue.blocking).length
  const blockReason = getPlanConfirmBlockReason({
    acted,
    acting,
    tokenMatches: pendingToken === plan.previewToken
  })
  const issues = sortPreFlightIssues(message.preFlight)
  const canStart = blockReason === null
  const startLabel =
    blockingCount > 0 ? `仍要开始（${blockingCount} 项待处理）` : (confirmAction?.label ?? '确认并开始执行')

  return (
    <div className="max-w-[92%] rounded-2xl rounded-bl-sm border border-indigo-500/25 bg-slate-900/70 p-3 space-y-2.5">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-indigo-500/15 text-indigo-300 border-indigo-500/30">
          <ClipboardList className="w-3 h-3" />
          执行计划
        </span>
        <span className="text-[11px] text-slate-400">目标：{plan.prompt}</span>
      </div>

      <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">{plan.summary}</p>

      <div className="space-y-1.5">
        {plan.items.map((item) => (
          <div
            key={item.key}
            className="rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-2 space-y-1"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="text-xs font-medium text-slate-100 min-w-0">{item.title}</span>
              <span className="text-[11px] font-mono text-amber-200 shrink-0">
                {formatUsd(item.estimatedCostUsd)}
              </span>
            </div>
            <ItemBadges item={item} />
          </div>
        ))}
      </div>

      {plan.okrDraft && <PlanOkrDraft draft={plan.okrDraft} />}

      {issues.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-slate-300">前置检查</div>
          {issues.map((issue, idx) => (
            <div
              key={`${issue.kind}-${idx}`}
              className={`flex items-start gap-1.5 rounded-lg px-2 py-1.5 text-[11px] leading-relaxed ${
                issue.blocking
                  ? 'bg-rose-950/30 border border-rose-500/35 text-rose-200'
                  : 'bg-slate-950/60 border border-slate-800 text-slate-400'
              }`}
            >
              {issue.blocking ? (
                <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-400" />
              ) : (
                <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-500" />
              )}
              <span className="flex-1">{issue.message}</span>
              {issue.blocking && (
                <span className="px-1.5 py-0.5 rounded border bg-rose-500/15 text-rose-300 border-rose-500/40 shrink-0">
                  阻塞
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {plan.warnings.length > 0 && (
        <div className="space-y-1">
          {plan.warnings.map((warning, idx) => (
            <div
              key={`warning-${idx}`}
              className="flex items-start gap-1.5 text-[11px] text-amber-200/90 leading-relaxed"
            >
              <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
              <span>{warning}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        <span className="text-xs text-slate-300">
          共 {plan.items.length} 项任务 · 预估总花费{' '}
          <span className="font-mono text-amber-200">{formatUsd(plan.totalEstimatedCostUsd)}</span>
        </span>
        {confirmAction && (
          <button
            type="button"
            disabled={!canStart}
            title={blockReason ?? undefined}
            onClick={() => void useBotStore.getState().act(projectId, message.id, confirmAction.id)}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed shrink-0"
          >
            {acting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
            {canStart ? startLabel : confirmAction.label}
          </button>
        )}
      </div>

      {blockReason ? (
        <div className="text-[11px] text-amber-300/80">{blockReason}</div>
      ) : (
        blockingCount > 0 && (
          <div className="text-[11px] text-amber-300/80">
            有 {blockingCount} 项阻塞未处理：相关任务执行到那一步会停下来等你。可以先开始，之后再补。
          </div>
        )
      )}
    </div>
  )
}

/** 项目还没有进行中的目标时，Bot 随计划提出的本周期 OKR 草案；确认计划即生效。 */
function PlanOkrDraft({ draft }: { draft: OkrDraft }) {
  return (
    <div className="rounded-lg border border-indigo-500/25 bg-indigo-950/30 px-2.5 py-2 space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-200">
          <Target className="w-3 h-3" />
          本周期目标（确认计划后锁定）
        </span>
        <span className="text-[10px] text-slate-400">周期 {draft.cycleDays} 天</span>
      </div>
      <div className="text-xs font-semibold text-slate-100 leading-snug">
        {draft.objectiveTitle}
      </div>
      <div className="space-y-1">
        {draft.keyResults.map((kr, idx) => (
          <div key={idx} className="text-[11px] leading-relaxed">
            <span className="font-medium text-slate-100">{kr.title}</span>
            <span className="text-slate-400"> · {metricScopeLabel(kr.metric)}</span>
            <span className="text-slate-300">
              {' '}
              ·{' '}
              <span className="font-mono">
                {formatMetricValue(kr.baseline)} → {formatMetricValue(kr.target)}
              </span>{' '}
              {kr.unit}
            </span>
            <span className="text-slate-500"> · {kr.dataSource}</span>
          </div>
        ))}
      </div>
      <div className="text-[10px] text-slate-500">
        周期开始后目标值与基线锁定，调整需要你批准并留痕。
      </div>
    </div>
  )
}
