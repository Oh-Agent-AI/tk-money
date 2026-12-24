import { useEffect, useState } from 'react'
import {
  Check,
  CircleAlert,
  ClipboardList,
  Clock,
  Loader2,
  RefreshCw,
  Target,
  TriangleAlert
} from 'lucide-react'
import type { BotMessage, OkrDraft, PlanPreviewItem, PlanPreviewState } from '@shared/contracts'
import type { ManagerKeyResultProposal, ObjectiveProposal } from '@shared/manager-contracts'
import { executionBadge } from '@shared/execution'
import { mergedDependencyKeys } from '@shared/dependency-keys'
import { ROLE_META } from '@renderer/components/task-card/meta'
import { formatMetricValue } from '@renderer/components/okr/okr-helpers'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { formatUsd, metricScopeLabel, sortPreFlightIssues } from './chat-helpers'
import { describePlanCard, formatPlanExpiry, type PlanCardStatus } from './plan-state'
import { planMethodViewOf, type PlanMethodView } from './plan-method-view'
import { ChatCardAccent } from './ChatMessageSurface'

const BADGE_CLASS = {
  confirm: 'bg-warning-surface text-warning-fg border-warning-fg/35',
  executor: 'bg-danger-surface text-danger-fg border-rose-500/35',
  depends: 'bg-info-surface text-info-fg border-info-fg/30'
}

function ItemBadges({ item }: { item: PlanPreviewItem }) {
  const dependencyKeys = mergedDependencyKeys(item, item.execution)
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
      {dependencyKeys.length > 0 && (
        <span
          className={`px-1.5 py-0.5 rounded-md border ${BADGE_CLASS.depends}`}
          title={dependencyKeys.join('、')}
        >
          依赖 {dependencyKeys.join('、')}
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
  const previewToken = plan?.previewToken ?? ''
  const [state, setState] = useState<PlanPreviewState | null>(null)
  const planStateNonce = useBotStore((s) => s.planStateNonce)
  const tasks = useAdeStore((s) => s.tasks)

  // 宿主回执才是真值：消息 actedAt / 本地消息标志不能证明成功。
  useEffect(() => {
    if (!previewToken) return
    let cancelled = false
    window.ade.coordinator
      .previewState(projectId, previewToken)
      .then((next) => {
        if (cancelled) return
        // 跨项目或没有记录时也落到「缺少可验证快照」，不沿用旧页面状态
        setState(
          next ?? {
            previewToken,
            projectId: null,
            status: 'missing',
            version: null,
            createdAt: null,
            expiresAt: null,
            supersededBy: null,
            confirmation: null,
            lastFailure: null
          }
        )
      })
      .catch(() => {
        if (!cancelled) {
          setState({
            previewToken,
            projectId,
            status: 'missing',
            version: null,
            createdAt: null,
            expiresAt: null,
            supersededBy: null,
            confirmation: null,
            lastFailure: null
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectId, previewToken, acted, acting, pendingToken, planStateNonce])

  if (!plan) {
    return (
      <div className="chat-body rounded-xl border border-chat-card-border bg-chat-card px-3.5 py-2.5 text-chat-foreground-strong whitespace-pre-wrap">
        {message.text}
      </div>
    )
  }

  const confirmAction = message.actions.find((action) => action.type === 'confirm_plan') ?? null
  const blockingCount = message.preFlight.filter((issue) => issue.blocking).length
  const view = describePlanCard(state, acting)
  const expiry = view.showExpiry ? formatPlanExpiry(state?.expiresAt ?? null) : null
  const confirmation = state?.confirmation ?? null
  const failureIssues = view.status === 'failed' ? state?.lastFailure?.issues ?? [] : []
  const skipped = confirmation?.skipped ?? []
  const issues = sortPreFlightIssues(message.preFlight)
  const canStart = view.canConfirm && Boolean(confirmAction) && !acting
  const startLabel =
    view.status === 'failed'
      ? '重新确认'
      : blockingCount > 0
        ? `仍要开始（${blockingCount} 项待处理）`
        : (confirmAction?.label ?? '确认并开始执行')
  const regenerate = (): void => {
    void useBotStore.getState().regeneratePlan(projectId, plan.prompt)
  }
  const openNewVersion = (): void => {
    if (!state?.supersededBy) return
    const target = document.getElementById(`plan-card-${state.supersededBy}`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  const retryDispatch = (): void => {
    void useBotStore.getState().retryPlanDispatch(projectId, plan.previewToken)
  }

  return (
    <div
      id={`plan-card-${plan.previewToken}`}
      className="relative w-full overflow-hidden space-y-3 rounded-xl border border-chat-card-border bg-chat-card py-3.5 pr-3.5 pl-4"
    >
      <ChatCardAccent tone="info" />
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="inline-flex items-center gap-1 rounded-md border border-info-fg/30 bg-info-surface px-1.5 py-0.5 text-[10px] font-semibold text-info-fg">
          <ClipboardList className="w-3 h-3" />
          执行计划
        </span>
        <span className="text-[11px] text-fg-subtle">目标：{plan.prompt}</span>
        <PlanStatusBadge status={view.status} label={view.label} />
      </div>

      {/* 预览摘要以「尚未创建任务」为口径；一旦有确认回执，改由下面的 receipt 文案陈述真实结果，
          避免「已确认 / 创建 6 项任务」与旧的未创建文案同时出现。 */}
      {!confirmation && (
        <p className="text-xs text-fg-subtle leading-relaxed whitespace-pre-wrap">{plan.summary}</p>
      )}
      <div className="text-[11px] leading-relaxed text-fg-subtle" role="status" aria-live="polite">
        {view.detail}
      </div>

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
            {/* 05D D4：执行方法一行（普通执行 / 已选模板 / 临时流程）+ 选择理由、输入、人工步骤 */}
            <PlanMethodSection view={planMethodViewOf(item)} />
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

      {confirmation && confirmation.createdTaskIds.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-foreground">
            {view.status === 'partial' ? '已创建的任务' : '已创建任务'}（{confirmation.createdTaskIds.length}）
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {confirmation.createdTaskIds.map((taskId) => {
              const task = tasks.find((entry) => entry.id === taskId)
              return (
                <button
                  key={taskId}
                  type="button"
                  onClick={() => useAdeStore.getState().selectTask(taskId)}
                  className="px-2 py-1 rounded-lg border border-border bg-surface hover:bg-hover text-[11px] text-info-fg cursor-pointer max-w-full truncate"
                  title={task?.title ?? taskId}
                >
                  {task?.title ?? taskId}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {skipped.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-foreground">
            {confirmation ? '被跳过的任务' : '跳过原因'}（{skipped.length}）
          </div>
          {skipped.map((item) => (
            <div
              key={item.key}
              className="rounded-lg border border-warning-fg/35 bg-warning-surface px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-fg"
            >
              <span className="font-medium">{item.title}</span>：{item.reason}
              {item.issues.length > 0 && (
                <div className="text-[10px] text-fg-subtle">
                  {item.issues.map((issue) => issue.code).join('、')}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {failureIssues.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-danger-fg">确认失败的原因</div>
          {failureIssues.map((issue, idx) => (
            <div
              key={`${issue.code}-${idx}`}
              className="rounded-lg border border-rose-500/35 bg-danger-surface px-2.5 py-1.5 text-[11px] leading-relaxed text-danger-fg"
            >
              <div className="font-medium">
                [{issue.code}] {issue.taskKey ? `任务「${issue.taskKey}」` : ''} · {issue.field}
              </div>
              <div>{issue.reason}</div>
              <div className="text-fg-subtle">下一步：{issue.resolution}</div>
            </div>
          ))}
        </div>
      )}

      {confirmation && view.dispatch === 'failed' && (
        <div className="space-y-1.5 rounded-lg border border-warning-fg/35 bg-warning-surface px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-fg">
          <div>
            任务已创建并已保存，但启动调度失败：{view.dispatchError ?? '未知错误'}。
            重试调度不会重复创建任务。
          </div>
          <button
            type="button"
            onClick={retryDispatch}
            className="px-2.5 py-1 rounded-lg border border-border bg-surface hover:bg-hover text-[11px] text-foreground cursor-pointer"
          >
            重试调度
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        <span className="text-xs text-fg-subtle">
          共 {plan.items.length} 项任务 · 预估总花费{' '}
          <span className="font-mono text-foreground font-medium">{formatUsd(plan.totalEstimatedCostUsd)}</span>
        </span>
        <div className="flex items-center gap-1.5 flex-wrap">
          {view.canOpenNew && (
            <button
              type="button"
              onClick={openNewVersion}
              className="px-3 py-1.5 rounded-lg border border-border bg-surface hover:bg-hover text-foreground text-xs font-medium cursor-pointer"
            >
              打开新版
            </button>
          )}
          {view.canRegenerate && (
            <button
              type="button"
              disabled={acting}
              onClick={regenerate}
              className="px-3 py-1.5 rounded-lg border border-border bg-surface hover:bg-hover disabled:opacity-50 text-foreground text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              基于原需求重新生成
            </button>
          )}
          {confirmAction && view.canConfirm && (
          <button
            type="button"
            disabled={!canStart}
            title={acting ? '正在处理，请稍候…' : undefined}
            onClick={() => void useBotStore.getState().act(projectId, message.id, confirmAction.id)}
            className="px-3 py-1.5 rounded-lg bg-primary hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-primary-fg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed shrink-0"
          >
            {acting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
            {acting ? '确认中…' : startLabel}
          </button>
          )}
        </div>
      </div>

      {view.canConfirm && blockingCount > 0 && (
          <div className="text-[11px] text-warning-fg">
            有 {blockingCount} 项阻塞未处理：相关任务执行到那一步会停下来等你。可以先开始，之后再补。
          </div>
      )}
      {expiry && (
        <div className="text-[10px] text-fg-muted flex items-center gap-1">
          <Clock className="w-3 h-3" />
          预览有效期至 {expiry}
        </div>
      )}
    </div>
  )
}

function PlanStatusBadge({ status, label }: { status: PlanCardStatus; label: string }) {
  const className =
    status === 'confirmed'
      ? 'bg-success-surface text-success-fg border-success-fg/35'
      : status === 'partial' || status === 'empty' || status === 'confirming' || status === 'failed'
        ? 'bg-warning-surface text-warning-fg border-warning-fg/35'
        : status === 'pending'
          ? 'bg-info-surface text-info-fg border-info-fg/30'
          : 'bg-surface text-fg-subtle border-border'
  return (
    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md border ${className}`}>
      {label}
    </span>
  )
}

/** 执行方法的徽标配色：模板与普通执行用既有色板；临时流程（暂不可用）用警示色。 */
const METHOD_BADGE_CLASS: Record<PlanMethodView['kind'], string> = {
  普通执行: 'bg-surface text-fg-subtle border-border',
  已选模板: 'bg-info-surface text-info-fg border-info-fg/30',
  临时流程: 'bg-warning-surface text-warning-fg border-warning-fg/35'
}

/**
 * 05D D4：计划卡上的执行方法区（规格 §6「界面最小交付」）。数据来自 D1 盖章的静态试算，
 * 这里只渲染：方法（普通执行 / 已选模板 / 临时流程）、选择理由、输入、人工步骤与
 * 暂不可用说明；预计费用沿用条目右上角的既有金额，不重复显示。
 */
function PlanMethodSection({ view }: { view: PlanMethodView }) {
  return (
    <div className="space-y-1 text-[11px] leading-relaxed text-fg-subtle">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${METHOD_BADGE_CLASS[view.kind]}`}>
          {view.kind}
        </span>
        {view.kitRef && <span className="font-mono text-[10px]">{view.kitRef}</span>}
        {view.unavailableReason && <span className="text-warning-fg">{view.unavailableReason}</span>}
      </div>
      {view.selectionReason && <div>选择理由：{view.selectionReason}</div>}
      {view.inputLines.length > 0 && (
        <div>
          输入：
          {view.inputLines.join('；')}
        </div>
      )}
      {view.humanStepLines.length > 0 && (
        <div>
          人工步骤：
          {view.humanStepLines.join('；')}
        </div>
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
