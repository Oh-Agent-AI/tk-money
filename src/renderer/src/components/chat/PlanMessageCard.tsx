import { Check, CircleAlert, ClipboardList, Loader2, Target, TriangleAlert } from 'lucide-react'
import type { BotMessage, OkrDraft, PlanPreviewItem } from '@shared/contracts'
import type { ManagerKeyResultProposal, ObjectiveProposal } from '@shared/manager-contracts'
import { executionBadge } from '@shared/execution'
import { ROLE_META } from '@renderer/components/task-card/meta'
import { formatMetricValue } from '@renderer/components/okr/okr-helpers'
import { useBotStore } from '@renderer/store/useBotStore'
import { formatUsd, getPlanConfirmBlockReason, metricScopeLabel, sortPreFlightIssues } from './chat-helpers'

const BADGE_CLASS = {
  confirm: 'bg-warning-surface text-warning-fg border-amber-500/35',
  executor: 'bg-danger-surface text-danger-fg border-rose-500/35',
  depends: 'bg-info-surface text-info-fg border-sky-500/30'
}

function ItemBadges({ item }: { item: PlanPreviewItem }) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
      <span className={`px-1.5 py-0.5 rounded-md border ${ROLE_META[item.agentRole].className}`}>
        {ROLE_META[item.agentRole].label}
      </span>
      {executionBadge(item.execution) && (
        <span className="px-1.5 py-0.5 rounded-md border border-border bg-surface text-fg-subtle">
          {executionBadge(item.execution)}
        </span>
      )}
      {item.accountName && <span className="text-fg-subtle">{item.accountName}</span>}
      {item.skuCode && (
        <span className="font-mono px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
          {item.skuCode}
        </span>
      )}
      {item.requiresHumanConfirm && (
        <span className={`px-1.5 py-0.5 rounded-md border ${BADGE_CLASS.confirm}`}>需人工确认</span>
      )}
      {!item.executorSupported && (
        <span className={`px-1.5 py-0.5 rounded-md border ${BADGE_CLASS.executor}`}>执行器未接入</span>
      )}
      {item.dependsOnKey && (
        <span className={`px-1.5 py-0.5 rounded-md border ${BADGE_CLASS.depends}`} title={item.dependsOnKey}>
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
      <div className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm leading-relaxed text-foreground whitespace-pre-wrap">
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
    <div className="w-full rounded-xl border border-border bg-card p-3.5 space-y-3">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-md border bg-info-surface text-info-fg border-sky-500/30">
          <ClipboardList className="w-3 h-3" />
          执行计划
        </span>
        <span className="text-[11px] text-fg-subtle">目标：{plan.prompt}</span>
      </div>

      <p className="text-xs text-fg-subtle leading-relaxed whitespace-pre-wrap">{plan.summary}</p>

      <div className="space-y-1.5">
        {plan.items.map((item) => (
          <div
            key={item.key}
            className="rounded-lg border border-border bg-surface px-2.5 py-2 space-y-1"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="text-xs font-medium text-foreground min-w-0">{item.title}</span>
              <span className="text-[11px] font-mono text-warning-fg shrink-0">
                {formatUsd(item.estimatedCostUsd)}
              </span>
            </div>
            <ItemBadges item={item} />
          </div>
        ))}
      </div>

      {plan.okrDraft && <PlanOkrDraft draft={plan.okrDraft} />}
      {plan.objectiveProposal && (
        <PlanJointObjective
          proposal={plan.objectiveProposal}
          keyResults={plan.keyResultProposals ?? []}
        />
      )}

      {issues.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-foreground">前置检查</div>
          {issues.map((issue, idx) => (
            <div
              key={`${issue.kind}-${idx}`}
              className={`flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed ${
                issue.blocking
                  ? 'bg-danger-surface border border-rose-500/35 text-danger-fg'
                  : 'bg-surface border border-border text-fg-subtle'
              }`}
            >
              {issue.blocking ? (
                <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-danger-fg" />
              ) : (
                <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-fg-muted" />
              )}
              <span className="flex-1">{issue.message}</span>
              {issue.blocking && (
                <span className="px-1.5 py-0.5 rounded-md border bg-danger-surface text-danger-fg border-rose-500/35 shrink-0">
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
              className="flex items-start gap-1.5 text-[11px] text-warning-fg leading-relaxed"
            >
              <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{warning}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        <span className="text-xs text-fg-subtle">
          共 {plan.items.length} 项任务 · 预估总花费{' '}
          <span className="font-mono text-foreground font-medium">{formatUsd(plan.totalEstimatedCostUsd)}</span>
        </span>
        {confirmAction && (
          <button
            type="button"
            disabled={!canStart}
            title={blockReason ?? undefined}
            onClick={() => void useBotStore.getState().act(projectId, message.id, confirmAction.id)}
            className="px-3 py-1.5 rounded-lg bg-primary hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-primary-fg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed shrink-0"
          >
            {acting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
            {canStart ? startLabel : confirmAction.label}
          </button>
        )}
      </div>

      {blockReason ? (
        <div className="text-[11px] text-warning-fg">{blockReason}</div>
      ) : (
        blockingCount > 0 && (
          <div className="text-[11px] text-warning-fg">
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
    <div className="rounded-lg border border-border bg-surface px-3 py-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
          <Target className="w-3 h-3 text-info-fg" />
          {draft.needsConfirmation ? '本周期目标（数字待确认，暂不能派工）' : '本周期目标（确认计划后锁定）'}
        </span>
        <span className="text-[10px] text-fg-muted">周期 {draft.cycleDays} 天</span>
      </div>
      <div className="text-xs font-semibold text-foreground leading-snug">
        {draft.objectiveTitle}
      </div>
      {draft.confirmationPrompt && (
        <div className="text-[11px] leading-relaxed text-warning-fg">{draft.confirmationPrompt}</div>
      )}
      <div className="space-y-1">
        {draft.keyResults.length === 0 && draft.needsConfirmation ? (
          <div className="text-[11px] text-fg-subtle">还没有可锁定的关键结果。</div>
        ) : null}
        {draft.keyResults.map((kr, idx) => (
          <div key={idx} className="text-[11px] leading-relaxed">
            <span className="font-medium text-foreground">{kr.title}</span>
            <span className="text-fg-subtle"> · {metricScopeLabel(kr.metric)}</span>
            <span className="text-fg-subtle">
              {' '}
              ·{' '}
              <span className="font-mono text-foreground">
                {kr.metric.baselineUnknown ? '基线未知' : formatMetricValue(kr.baseline)} → {formatMetricValue(kr.target)}
              </span>{' '}
              {kr.unit}
            </span>
            <span className="text-fg-muted"> · {kr.dataSource}</span>
          </div>
        ))}
      </div>
      <div className="text-[10px] text-fg-muted">
        {draft.needsConfirmation
          ? '目标或数字尚未确认：确认计划不会创建任务，也不会派工。请先确认目标与具体数字。'
          : '周期开始后目标值与基线锁定，调整需要你批准并留痕。'}
      </div>
    </div>
  )
}

/** 经营型 Manager 的目标 / KR / 任务联合提案：与计划一次确认。 */
function PlanJointObjective({
  proposal,
  keyResults
}: {
  proposal: ObjectiveProposal
  keyResults: ManagerKeyResultProposal[]
}) {
  return (
    <div className="rounded-lg border border-border bg-surface px-3 py-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
          <Target className="w-3 h-3 text-info-fg" />
          {proposal.needsConfirmation
            ? '本周期目标提案（数字待确认，暂不能派工）'
            : '本周期目标提案（确认计划后锁定）'}
        </span>
        <span className="text-[10px] text-fg-muted">周期 {proposal.cycleDays} 天</span>
      </div>
      <div className="text-xs font-semibold text-foreground leading-snug">{proposal.title}</div>
      {proposal.confirmationPrompt && (
        <div className="text-[11px] leading-relaxed text-warning-fg">{proposal.confirmationPrompt}</div>
      )}
      <div className="space-y-1">
        {keyResults.map((kr) => (
          <div key={kr.key} className="text-[11px] leading-relaxed">
            <span className="font-medium text-foreground">{kr.title}</span>
            <span className="text-fg-subtle"> · {metricScopeLabel(kr.metric)}</span>
            <span className="text-fg-subtle">
              {' '}
              ·{' '}
              <span className="font-mono text-foreground">
                {kr.metric.baselineUnknown ? '基线未知' : formatMetricValue(kr.baseline)} →{' '}
                {formatMetricValue(kr.target)}
              </span>{' '}
              {kr.unit}
            </span>
            <span className="text-fg-muted"> · {kr.dataSource}</span>
          </div>
        ))}
      </div>
      <div className="text-[10px] text-fg-muted">
        {proposal.needsConfirmation
          ? '目标或数字尚未确认：确认计划不会创建任务，也不会派工。'
          : '确认后在同一事务内创建目标、关键结果与任务，并写入目标 / KR 引用。'}
      </div>
    </div>
  )
}
