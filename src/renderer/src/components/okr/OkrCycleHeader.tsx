import { useEffect, useRef, useState } from 'react'
import { CalendarDays, RotateCcw, Target } from 'lucide-react'
import type { Objective, ObjectiveScore } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { cycleDayInfo, objectiveScoreBadge } from './okr-helpers'

const CLOSE_CONFIRM_RESET_MS = 4000

/** 周期头：目标标题、周期日期、「第 X / 共 N 天」与 O 评分结论徽标。 */
export function CycleHeader({
  objective,
  score
}: {
  objective: Objective
  score: ObjectiveScore | null
}) {
  const dayInfo = cycleDayInfo(objective.cycleStart, objective.cycleEnd)
  const badge = objectiveScoreBadge(score)

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
            <Target className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            本周期目标
          </div>
          <div className="text-sm font-semibold text-slate-100 mt-1 leading-snug">
            {objective.title}
          </div>
        </div>
        {badge && (
          <span
            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border shrink-0 ${badge.className}`}
          >
            {badge.label}
          </span>
        )}
      </div>

      <div className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1">
          <CalendarDays className="w-3 h-3" />
          {objective.cycleStart} ~ {objective.cycleEnd}
        </span>
        {dayInfo && (
          <span className="font-mono">
            第 {dayInfo.day} / 共 {dayInfo.totalDays} 天
          </span>
        )}
        <span
          className={`text-[10px] px-1.5 py-0.5 rounded border ${
            objective.status === 'active'
              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
              : 'bg-slate-800 text-slate-400 border-slate-700'
          }`}
        >
          {objective.status === 'active' ? '进行中' : '已结束'}
        </span>
        {score && (
          <span title={`已评 ${score.evaluatedCount} 条 KR，${score.missingDataCount} 条缺数据`}>
            已评 {score.evaluatedCount} / 缺数据 {score.missingDataCount}
          </span>
        )}
      </div>
    </div>
  )
}

/** 周期操作：立即评分 / 结束周期并复盘（两步确认）。只在进行中的周期显示。 */
export function CycleActions({
  objectiveId,
  saving,
  onFeedback
}: {
  objectiveId: string
  saving: boolean
  onFeedback: (message: string | null) => void
}) {
  const [confirmingClose, setConfirmingClose] = useState(false)
  const closeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
    }
  }, [])

  const runEvaluate = async () => {
    const evaluations = await useOkrStore.getState().evaluate(objectiveId)
    onFeedback(evaluations ? '已完成本轮评分，各 KR 得分已更新' : null)
  }

  const runClose = async () => {
    const retrospective = await useOkrStore.getState().closeCycle(objectiveId)
    if (retrospective) {
      onFeedback('周期已结束，复盘卡片已发到对话，请到对话里审阅复盘')
      // 复盘卡片消息由 Bot 发出，立即拉一次对话，不等慢心跳
      const projectId = useAdeStore.getState().selectedProjectId
      if (projectId) void useBotStore.getState().load(projectId)
    } else {
      onFeedback(null)
    }
  }

  const handleCloseClick = () => {
    // 两步确认：第一次点击只进入确认态，几秒不点就自动恢复
    if (confirmingClose) {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
      setConfirmingClose(false)
      void runClose()
    } else {
      setConfirmingClose(true)
      closeTimerRef.current = window.setTimeout(
        () => setConfirmingClose(false),
        CLOSE_CONFIRM_RESET_MS
      )
    }
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <button
        type="button"
        disabled={saving}
        onClick={() => void runEvaluate()}
        className="px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-50 disabled:cursor-not-allowed border border-sky-500/35 text-sky-200 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
      >
        <RotateCcw className="w-3.5 h-3.5" />
        立即评分
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={handleCloseClick}
        title="结束周期会生成本周期期末评分与复盘报告"
        className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed border ${
          confirmingClose
            ? 'bg-rose-600 hover:bg-rose-500 text-white border-transparent'
            : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
        }`}
      >
        {confirmingClose ? '再点一次确认结束' : '结束周期并复盘'}
      </button>
    </div>
  )
}
