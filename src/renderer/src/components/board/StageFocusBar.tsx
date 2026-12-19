import type { FocusCategory, StageFocusSummary } from './board-stages'

/**
 * §4.3 关注区：顶部依次汇总阻塞、需要你、失败、待验收。
 * 点击数字筛选原卡片；一个任务可命中多类，总数按项目与任务联合去重。
 * 项目视图与全局组合视图共用同一套计数规则。
 */

const FOCUS_META: Record<FocusCategory, { label: string; dotClass: string; activeClass: string }> = {
  blocked: {
    label: '阻塞',
    dotClass: 'bg-rose-400',
    activeClass: 'border-rose-500/60 bg-rose-500/10 text-rose-300'
  },
  needs_you: {
    label: '需要你',
    dotClass: 'bg-amber-400',
    activeClass: 'border-amber-500/60 bg-amber-500/10 text-amber-300'
  },
  failed: {
    label: '失败',
    dotClass: 'bg-danger-fg',
    activeClass: 'border-danger-fg/60 bg-danger-surface text-danger-fg'
  },
  review: {
    label: '待验收',
    dotClass: 'bg-violet-400',
    activeClass: 'border-violet-500/60 bg-violet-500/10 text-violet-300'
  }
}

const FOCUS_ORDER: FocusCategory[] = ['blocked', 'needs_you', 'failed', 'review']

interface StageFocusBarProps {
  summary: StageFocusSummary
  /** 当前筛选的类别；null 表示未筛选 */
  active: FocusCategory | null
  onToggle: (category: FocusCategory) => void
}

export function StageFocusBar({ summary, active, onToggle }: StageFocusBarProps) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-[11px] text-fg-subtle font-medium">
        需要关注
        <span className="ml-1 font-mono text-foreground">{summary.total}</span>
      </span>
      {FOCUS_ORDER.map((category) => {
        const meta = FOCUS_META[category]
        const count = summary.counts[category]
        const isActive = active === category
        return (
          <button
            key={category}
            type="button"
            onClick={() => onToggle(category)}
            aria-pressed={isActive}
            className={`px-2 py-1 rounded-lg border text-[11px] inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              isActive
                ? meta.activeClass
                : 'bg-panel border-border text-fg-subtle hover:bg-hover'
            }`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
            {meta.label}
            <span className="font-mono">{count}</span>
          </button>
        )
      })}
    </div>
  )
}
