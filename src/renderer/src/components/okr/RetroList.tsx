import { useEffect, useRef, useState } from 'react'
import { Loader2, MessageSquare, RotateCcw } from 'lucide-react'
import type { Retrospective } from '@shared/contracts'
import { useBotStore } from '@renderer/store/useBotStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import {
  findRetroChatMessage,
  formatDateTime,
  formatScore,
  retroActionOf,
  retroStatusBadge,
  verdictBadge
} from './okr-helpers'
import { ReportList, RetroKrTable, RetroSectionBox } from './RetroParts'

interface RetroListProps {
  retrospectives: Retrospective[]
  projectId: string
  onFeedback: (message: string | null) => void
}

export function RetroList({ retrospectives, projectId, onFeedback }: RetroListProps) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-foreground">复盘</h3>
        <span className="text-[11px] text-fg-muted font-mono">{retrospectives.length}</span>
      </div>

      {retrospectives.length === 0 ? (
        <p className="text-[11px] text-fg-muted">
          还没有复盘。结束周期后会自动生成本周期的复盘报告。
        </p>
      ) : (
        <div className="space-y-2.5">
          {retrospectives.map((retro) => (
            <RetroItem
              key={retro.id}
              retro={retro}
              projectId={projectId}
              onFeedback={onFeedback}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function RetroItem({
  retro,
  projectId,
  onFeedback
}: {
  retro: Retrospective
  projectId: string
  onFeedback: (message: string | null) => void
}) {
  const messages = useBotStore((s) => s.messages)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)
  const acting = useBotStore((s) => s.acting)
  const saving = useOkrStore((s) => s.saving)

  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [cardMissing, setCardMissing] = useState(false)
  // 对话消息还没加载时只主动 load 一次，避免轮询期间反复触发
  const loadAttemptedRef = useRef(false)

  const pending = retro.reviewStatus === 'pending'
  const cardMessage = pending
    ? findRetroChatMessage(messages, retro.id, actedMessageIds)
    : null
  // 待审阅但对话里找不到卡片（消息没加载或还没发出来）时，改为提示去对话里处理
  const showChatHint = pending && cardMissing && cardMessage === null
  const nextDraft = retro.report.nextCycleDraft
  const canStartNext = retro.reviewStatus === 'approved' && nextDraft !== null

  useEffect(() => {
    if (!pending || cardMessage || loadAttemptedRef.current) return
    loadAttemptedRef.current = true
    void (async () => {
      await useBotStore.getState().load(projectId)
      if (!findRetroChatMessage(useBotStore.getState().messages, retro.id)) {
        setCardMissing(true)
      }
    })()
  }, [pending, cardMessage, projectId, retro.id])

  const actOnCard = async (type: 'approve_retro' | 'reject_retro'): Promise<boolean> => {
    let message = findRetroChatMessage(
      useBotStore.getState().messages,
      retro.id,
      useBotStore.getState().actedMessageIds
    )
    if (!message) {
      // 对话消息可能还没加载，先拉一次再找
      await useBotStore.getState().load(projectId)
      message = findRetroChatMessage(
        useBotStore.getState().messages,
        retro.id,
        useBotStore.getState().actedMessageIds
      )
    }
    if (!message) return false
    const action = retroActionOf(message, type)
    if (!action) return false
    await useBotStore.getState().act(projectId, message.id, action.id, note.trim() || undefined)
    return true
  }

  const handleApprove = async () => {
    setNoteError(null)
    setBusy(true)
    try {
      const acted = await actOnCard('approve_retro')
      if (!acted) {
        setCardMissing(true)
        return
      }
      onFeedback('已确认复盘，经验沉淀会写入项目记忆')
    } finally {
      setBusy(false)
    }
    // 审阅结果改变复盘状态，静默刷新 overview
    void useOkrStore.getState().refresh()
  }

  const handleReject = async () => {
    const trimmedNote = note.trim()
    if (!trimmedNote) {
      setNoteError('请先填写修改备注，Bot 会按备注调整复盘')
      return
    }
    setNoteError(null)
    setBusy(true)
    try {
      const acted = await actOnCard('reject_retro')
      if (!acted) {
        setCardMissing(true)
        return
      }
      onFeedback('已退回复盘，Bot 会按备注修改后重新提交')
      setNote('')
    } finally {
      setBusy(false)
    }
    void useOkrStore.getState().refresh()
  }

  const handleStartNext = async () => {
    if (!nextDraft) return
    const objective = await useOkrStore.getState().setObjective(projectId, nextDraft)
    if (objective) {
      onFeedback('已按草案开启下一周期')
    }
  }

  const score = retro.report.score
  const statusBadge = retroStatusBadge(retro.reviewStatus)
  const disabled = busy || acting

  return (
    <div className="rounded-xl border border-border bg-card p-4 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md border ${statusBadge.className}`}>
            {statusBadge.label}
          </span>
          {score.score !== null && (
            <span className="text-[11px] font-mono text-fg-subtle">
              O {formatScore(score.score)}
            </span>
          )}
          <span className={`text-[10px] px-1.5 py-0.5 rounded-md border ${verdictBadge(score.verdict).className}`}>
            {verdictBadge(score.verdict).label}
          </span>
        </div>
        <span className="text-[10px] text-fg-muted font-mono shrink-0">
          {formatDateTime(retro.createdAt)}
        </span>
      </div>

      <RetroKrTable lines={retro.report.keyResults} />

      <div className="space-y-1.5">
        <RetroSectionBox section={retro.report.attribution} />
        <RetroSectionBox section={retro.report.workflow} />
        {/* 工作简报（V1.5 第二包 §2.4）：旧报告没有这个字段，存在才渲染 */}
        {retro.report.workBriefs && <RetroSectionBox section={retro.report.workBriefs} />}
        <RetroSectionBox section={retro.report.goalSetting} />
      </div>

      <ReportList title="经验沉淀" lines={retro.report.lessons} />
      <ReportList title="Skill 修订建议" lines={retro.report.skillRevisionProposals} />

      {retro.reviewNote && (
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          审阅备注：{retro.reviewNote}
        </p>
      )}

      {pending && (
        <div className="space-y-1.5 pt-1.5 border-t border-border">
          {showChatHint ? (
            <p className="text-[11px] text-warning-fg flex items-center gap-1.5 pt-1">
              <MessageSquare className="w-3.5 h-3.5 shrink-0" />
              请到对话里审阅复盘卡片
            </p>
          ) : (
            <>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="修改备注（需要修改时必填，Bot 会按备注调整）"
                className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
              />
              {noteError && <p className="text-[11px] text-danger-fg">{noteError}</p>}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => void handleApprove()}
                  className="px-3 py-1 rounded-lg bg-primary hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-primary-fg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed"
                >
                  {(busy || acting) && <Loader2 className="w-3 h-3 animate-spin" />}
                  确认复盘
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => void handleReject()}
                  className="px-3 py-1 rounded-lg bg-surface hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed border border-border text-foreground text-xs font-medium transition-colors cursor-pointer"
                >
                  需要修改
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {canStartNext && (
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleStartNext()}
          className="w-full py-2 rounded-lg bg-success-surface hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed border border-success-fg/30 text-success-fg text-xs font-medium flex items-center justify-center gap-1.5 transition-opacity cursor-pointer"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
          按草案开启下一周期
        </button>
      )}
    </div>
  )
}
