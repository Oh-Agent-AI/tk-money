import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  RefreshCw
} from 'lucide-react'
import type {
  NeedsYouAction,
  NeedsYouItem
} from '@renderer/lib/needs-you-items'
import {
  NEEDS_YOU_KIND_LABEL,
  formatNeedsYouTime,
  groupNeedsYouItems,
  reviewActionFeedbackOf,
  shouldParseReviewActionFeedback
} from '@renderer/lib/needs-you-items'
import { InlineFeedbackBox } from '@renderer/components/task-card/FeedbackBanner'
import type { InlineFeedback } from '@renderer/components/task-card/meta'
import { useNeedsYouItems } from '@renderer/lib/useNeedsYouItems'
import { useAdeStore } from '@renderer/store/useAdeStore'

const KIND_BADGE: Record<NeedsYouItem['kind'], string> = {
  approval: 'bg-warning-surface text-warning-fg border-warning-fg/30',
  blocked:
    'bg-orange-500/15 text-orange-300 border-orange-500/35 [.theme-light_&]:bg-orange-50 [.theme-light_&]:text-orange-700 [.theme-light_&]:border-orange-200',
  failed: 'bg-danger-surface text-danger-fg border-danger-fg/30',
  review:
    'bg-violet-500/15 text-violet-300 border-violet-500/35 [.theme-light_&]:bg-violet-50 [.theme-light_&]:text-violet-700 [.theme-light_&]:border-violet-200'
}

const ACTION_CLASS: Record<NeedsYouAction['variant'], string> = {
  primary: 'bg-primary hover:opacity-90 text-primary-fg border-transparent',
  danger:
    'bg-danger-surface hover:opacity-90 border border-danger-fg/35 text-danger-fg',
  default:
    'bg-surface hover:bg-surface-hover border border-border text-foreground'
}

const DRAFT_INPUT_CLASS =
  'flex-1 min-w-[180px] bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none'

type MetaBadge = { text: string; className?: string; title?: string }

function Badge({ text, className, title }: MetaBadge & { className: string }) {
  return (
    <span className={className} title={title}>
      {text}
    </span>
  )
}

interface NeedsYouRowProps {
  item: NeedsYouItem
  busyKey: string | null
  draft: string
  onDraftChange: (id: string, value: string) => void
  onRunAction: (item: NeedsYouItem, action: NeedsYouAction) => void
  onOpenTask: (item: NeedsYouItem) => void
}

function NeedsYouRow({
  item,
  busyKey,
  draft,
  onDraftChange,
  onRunAction,
  onOpenTask
}: NeedsYouRowProps) {
  const isBusy = Boolean(busyKey && busyKey.startsWith(`${item.id}:`))
  const isUrgent = item.urgency === 'urgent'
  const metaBadges: MetaBadge[] = item.badges.map((text) => ({ text }))
  if (item.accountLabel) metaBadges.push({ text: item.accountLabel })
  if (item.skuLabel)
    metaBadges.push({
      text: item.skuLabel,
      className: 'font-mono bg-warning-surface text-warning-fg border-warning-fg/25'
    })
  if (item.artifactId)
    metaBadges.push({
      text: `产物 ${item.artifactId.slice(0, 12)}`,
      className: 'font-mono bg-info-surface text-info-fg border-info-fg/25'
    })
  if (item.screenshotPath) metaBadges.push({ text: '含截图', title: item.screenshotPath })

  return (
    <div
      onClick={() => onOpenTask(item)}
      className={`rounded-xl border p-3 space-y-2 cursor-pointer transition-colors ${
        isUrgent
          ? 'border-danger-fg/35 bg-danger-surface/60 hover:border-danger-fg/60'
          : 'border-border bg-card hover:border-border-hover'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap mb-1">
            <Badge
              text={NEEDS_YOU_KIND_LABEL[item.kind]}
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md border ${KIND_BADGE[item.kind]}`}
            />
            {item.waitingOn && (
              <Badge
                text={item.waitingOn === 'external' ? '等待外部' : '等待人工'}
                className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                  item.waitingOn === 'external'
                    ? 'bg-info-surface text-info-fg border-info-fg/30'
                    : 'bg-warning-surface text-warning-fg border-warning-fg/30'
                }`}
              />
            )}
            {metaBadges.map((badge, idx) => (
              <Badge
                key={`${item.id}-badge-${idx}`}
                {...badge}
                className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                  badge.className ?? 'bg-surface border-border text-fg-subtle'
                }`}
              />
            ))}
          </div>
          <div className="text-xs font-semibold text-foreground">{item.title}</div>
        </div>
        <span className="text-[10px] text-fg-muted font-mono shrink-0 flex items-center gap-1">
          <Clock className="w-3 h-3" />
          {formatNeedsYouTime(item.createdAt)}
        </span>
      </div>

      <p className="text-[11px] text-fg-subtle leading-relaxed">{item.summary}</p>

      {item.keyResultImpact && (
        <div className="text-[11px] text-info-fg bg-info-surface border border-info-fg/25 rounded-lg px-2.5 py-1.5">
          影响 KR：{item.keyResultImpact}
        </div>
      )}

      <div
        className="flex items-center justify-end gap-1.5 flex-wrap pt-0.5"
        onClick={(e) => e.stopPropagation()}
      >
        {(item.kind === 'approval' || item.kind === 'review') && (
          <input
            type="text"
            value={draft}
            onChange={(e) => onDraftChange(item.id, e.target.value)}
            placeholder={
              item.kind === 'approval'
                ? '可选审批备注（驳回建议填写理由）...'
                : '退回理由（退回时必填）...'
            }
            className={DRAFT_INPUT_CLASS}
          />
        )}
        {item.actions.map((action) => {
          const needsReason =
            item.kind === 'review' && action.variant === 'danger' && !draft.trim()
          const key = `${item.id}:${action.label}`
          return (
            <button
              key={key}
              type="button"
              disabled={isBusy || needsReason}
              title={needsReason ? '退回前请填写退回理由' : undefined}
              onClick={() => onRunAction(item, action)}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border flex items-center gap-1 transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${ACTION_CLASS[action.variant]}`}
            >
              {isBusy && busyKey === key && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              )}
              {action.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function NeedsYouPanel() {
  const {
    loading,
    projects,
    selectedProjectId,
    selectTask,
    refreshWorkbench
  } = useAdeStore()
  const items = useNeedsYouItems()

  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [notice, setNotice] = useState<InlineFeedback | null>(null)

  const { urgent, normal } = groupNeedsYouItems(items)
  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null

  const runAction = (item: NeedsYouItem, action: NeedsYouAction) => {
    const key = `${item.id}:${action.label}`
    const payload =
      item.kind === 'approval' || item.kind === 'review'
        ? drafts[item.id]
        : undefined
    setBusyKey(key)
    void Promise.resolve()
      .then(() => action.act(payload))
      .then((result) => {
        if (item.kind === 'review' && shouldParseReviewActionFeedback(result)) {
          const feedback = reviewActionFeedbackOf(result, useAdeStore.getState().error)
          setNotice({ tone: feedback.tone, text: feedback.text })
          if (!feedback.applied) return
        } else if (useAdeStore.getState().error) {
          setNotice({ tone: 'error', text: useAdeStore.getState().error! })
          return
        }
        setDrafts((prev) => {
          const next = { ...prev }
          delete next[item.id]
          return next
        })
      })
      .catch((err) => {
        setNotice({
          tone: 'error',
          text: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => {
        setBusyKey((current) => (current === key ? null : current))
      })
  }

  const renderGroup = (
    label: string,
    hint: string,
    group: NeedsYouItem[],
    accent: string,
    icon: 'urgent' | 'normal'
  ) => (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        {icon === 'urgent' ? (
          <AlertTriangle className="w-3.5 h-3.5 text-danger-fg shrink-0" />
        ) : (
          <Inbox className="w-3.5 h-3.5 text-fg-muted shrink-0" />
        )}
        <h2 className={`text-xs font-semibold flex items-center gap-1.5 ${accent}`}>
          {label}
          <span className="font-mono">（{group.length}）</span>
        </h2>
        <span className="text-[10px] text-fg-muted">{hint}</span>
      </div>
      <div className="space-y-2">
        {group.map((item) => (
          <NeedsYouRow
            key={item.id}
            item={item}
            busyKey={busyKey}
            draft={drafts[item.id] ?? ''}
            onDraftChange={(id, value) =>
              setDrafts((prev) => ({ ...prev, [id]: value }))
            }
            onRunAction={runAction}
            onOpenTask={(target) => target.taskId && selectTask(target.taskId)}
          />
        ))}
      </div>
    </section>
  )

  const countPill =
    urgent.length > 0
      ? 'bg-danger-surface text-danger-fg border-danger-fg/30'
      : items.length > 0
        ? 'bg-warning-surface text-warning-fg border-warning-fg/30'
        : 'bg-success-surface text-success-fg border-success-fg/30'

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-background text-foreground">
      <div className="px-6 py-3.5 border-b border-border bg-panel/80 flex items-center justify-between gap-4 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Inbox className="w-4 h-4 text-warning-fg shrink-0" />
            <h1 className="text-base font-semibold text-foreground truncate">
              待你处理
            </h1>
            {selectedProject && (
              <span className="text-xs text-fg-subtle truncate">
                {selectedProject.name}
              </span>
            )}
          </div>
          <p className="text-xs text-fg-subtle mt-0.5">
            审批、阻塞、失败与待验收集中处理；紧急事项即时提醒，其余并入日报。
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <div
            className={`px-3 py-1.5 rounded-full text-xs font-semibold flex items-center gap-1.5 border ${countPill}`}
          >
            <span>紧急 {urgent.length}</span>
            <span className="text-fg-muted">·</span>
            <span className="font-mono">共 {items.length}</span>
          </div>
          <button
            type="button"
            onClick={() => void refreshWorkbench()}
            disabled={loading}
            className="px-2.5 py-1.5 rounded-lg bg-card hover:bg-hover border border-border text-xs text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
        {notice && <InlineFeedbackBox feedback={notice} />}
        {items.length === 0 ? (
          <div className="rounded-2xl border border-success-fg/25 bg-success-surface p-5 flex items-center gap-3">
            <CheckCircle2 className="w-6 h-6 text-success-fg shrink-0" />
            <div>
              <div className="text-sm font-medium text-success-fg">
                暂无需要你处理的事项
              </div>
              <p className="text-xs text-fg-subtle mt-0.5">
                审批、阻塞补素材、执行失败与待验收会自动汇总到这里，处理完即可继续推进。
              </p>
            </div>
          </div>
        ) : (
          <>
            {urgent.length > 0 &&
              renderGroup('紧急', '需要立即介入', urgent, 'text-danger-fg', 'urgent')}
            {normal.length > 0 &&
              renderGroup('一般', '并入日报', normal, 'text-foreground', 'normal')}
          </>
        )}
      </div>
    </div>
  )
}
