import { Target } from 'lucide-react'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  formatScore,
  latestEvaluationMap,
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  scoreBarClass,
  verdictBadge
} from '@renderer/components/okr/okr-helpers'
import { PROJECT_BOARD_TABS } from '@renderer/lib/workspace-views'
import { BoardView } from './BoardView'
import { ProjectTeamChatPanel } from './ProjectTeamChatPanel'
import { OkrPanel } from '../okr/OkrPanel'
import { ProjectSettingsPanel } from '../settings/ProjectSettingsPanel'
import { WorkOrdersPanel } from '../work-orders/WorkOrdersPanel'
import { CeoInboxPanel } from '../work-orders/CeoInboxPanel'

/** 目标条里最多列出几条关键结果；再多只给总数 */
const GOAL_BAR_KR_LIMIT = 6

/**
 * 项目看板：页签包含默认工作群（D5-E）、任务看板、本周期目标与考核、工单、收件箱、项目设置。
 * 原任务看板与目标页签通过显式 tab 参数继续直达（openProjectBoard('board' | 'okr')）。
 */
export function ProjectBoardView() {
  const tab = useUiShellStore((s) => s.projectBoardTab)
  const setProjectBoardTab = useUiShellStore((s) => s.setProjectBoardTab)
  const overview = useOkrStore((s) => s.overview)
  const loading = useOkrStore((s) => s.loading)

  const objective = overview?.objective ?? null
  const score = objectiveScoreFromOverview(overview)
  const badge = objective ? (objectiveScoreBadge(score) ?? verdictBadge(null)) : null
  const evaluations = latestEvaluationMap(overview?.latestEvaluations ?? [])
  const keyResults = overview?.keyResults ?? []

  // 页签控件：任务看板时贴在目标条右端；目标与考核页签自己有周期头，顶部只留它
  const tabsControl = (
    <div
      role="tablist"
      aria-label="项目看板页签"
      className="flex items-center gap-0.5 p-0.5 rounded-lg border border-border bg-surface shrink-0"
    >
      {PROJECT_BOARD_TABS.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={tab === item.id}
          data-testid={`project-board-tab-${item.id}`}
          onClick={() => setProjectBoardTab(item.id)}
          className={`px-2.5 py-1 rounded-md text-xs transition-colors cursor-pointer ${
            tab === item.id
              ? 'bg-selected text-foreground font-medium'
              : 'text-fg-subtle hover:text-foreground'
          }`}
        >
          {item.label}
        </button>
      ))}
    </div>
  )

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-background text-foreground">
      {tab === 'board' ? (
        <header className="px-5 pt-2.5 pb-2 border-b border-border bg-panel/80 shrink-0 space-y-2">
          {/* 本周期目标：与左栏那一行的评分徽标是同一个 */}
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 flex items-center gap-2 text-xs">
              <Target className="w-3.5 h-3.5 text-fg-subtle shrink-0" aria-hidden="true" />
              {objective ? (
                <>
                  <span className="text-fg-muted shrink-0">本周期目标</span>
                  <span className="truncate font-medium text-foreground" title={objective.title}>
                    {objective.title}
                  </span>
                  <span className="text-[10px] text-fg-muted shrink-0 font-mono">
                    {objective.cycleStart} 至 {objective.cycleEnd}
                  </span>
                  {badge && (
                    <span
                      className={`text-[10px] font-medium px-1.5 py-0.2 rounded-md border shrink-0 ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-fg-muted truncate">
                  {loading && !overview
                    ? '本周期目标加载中…'
                    : '本周期还没有目标：在对话里下达目标后，管家会随计划提出 OKR 草案'}
                </span>
              )}
            </div>
            {tabsControl}
          </div>

          {/* 看任务时带一条关键结果进度：目标和手上的任务在同一屏 */}
          {keyResults.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-x-4 gap-y-1"
              data-testid="project-board-goal-krs"
            >
              {keyResults.slice(0, GOAL_BAR_KR_LIMIT).map((kr) => {
                const krScore = evaluations.get(kr.id)?.score ?? null
                const percent = krScore === null ? 0 : Math.round(krScore * 100)
                return (
                  <span
                    key={kr.id}
                    className="flex items-center gap-1.5 text-[11px] min-w-0 max-w-[220px]"
                    title={`${kr.title}：${formatScore(krScore)}`}
                  >
                    <span className="w-12 h-1 rounded-full bg-border overflow-hidden shrink-0">
                      <span
                        className={`block h-full rounded-full ${scoreBarClass(krScore)}`}
                        style={{ width: `${percent}%` }}
                      />
                    </span>
                    <span className="truncate text-fg-subtle">{kr.title}</span>
                    <span className="font-mono text-fg-muted shrink-0">{formatScore(krScore)}</span>
                  </span>
                )
              })}
              {keyResults.length > GOAL_BAR_KR_LIMIT && (
                <span className="text-[11px] text-fg-muted">
                  另有 {keyResults.length - GOAL_BAR_KR_LIMIT} 项
                </span>
              )}
            </div>
          )}
        </header>
      ) : (
        <div className="px-5 py-1.5 border-b border-border bg-panel/80 shrink-0 flex justify-end">
          {tabsControl}
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        {tab === 'team' ? (
          <ProjectTeamChatPanel />
        ) : tab === 'board' ? (
          <BoardView />
        ) : tab === 'okr' ? (
          <OkrPanel />
        ) : tab === 'work-orders' ? (
          <WorkOrdersPanel />
        ) : tab === 'inbox' ? (
          <CeoInboxPanel />
        ) : (
          <ProjectSettingsPanel />
        )}
      </div>
    </div>
  )
}
