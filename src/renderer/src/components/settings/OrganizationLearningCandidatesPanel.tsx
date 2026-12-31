import { useCallback, useEffect, useState } from 'react'
import { Check, CircleAlert, Loader2, RefreshCw, ShieldAlert, Undo2, X } from 'lucide-react'
import { PROJECT_MEMORY_LIMITS } from '@shared/contracts'
import type {
  LearningCandidateOverview,
  LearningCandidateView
} from '@shared/organization-learning-contracts'
import { formatDateTime } from '@renderer/components/okr/okr-helpers'
import {
  candidatePromotionNote,
  LEARNING_CANDIDATE_INTRO,
  LEARNING_CANDIDATE_EMPTY,
  terminalRecallLabel,
  formatSourceRefLabel,
  learningGovernanceStatusLabel,
  learningOriginLabel,
  learningSummaryLine,
  learningTargetTypeLabel,
  shortCandidateHash
} from './learning-candidate-helpers'

function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

type ActiveAction =
  | { kind: 'approve'; id: string }
  | { kind: 'reject'; id: string }
  | { kind: 'revoke'; id: string }
  | null

/**
 * 组织学习候选与审批子区（复用既有项目共享记忆设置区，不建第二套记忆/导航）。
 * - 展示候选的来源引用、宿主核实事实 vs 未核实模型推断、问题、建议、适用范围与目标类型；
 * - 写操作（批准 / 拒绝 / 撤回）均携带 revision/inputHash 走宿主授权，未经批准绝不生效。
 */
export function OrganizationLearningCandidatesPanel({
  projectId,
  onMemoryChanged
}: {
  projectId: string
  onMemoryChanged?: () => void
}) {
  const [overview, setOverview] = useState<LearningCandidateOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [activeAction, setActiveAction] = useState<ActiveAction>(null)
  const [noteDraft, setNoteDraft] = useState('')
  const [lessonDraft, setLessonDraft] = useState('')

  const hasApi =
    typeof window !== 'undefined' &&
    typeof window.ade?.memory?.listLearningCandidates === 'function'

  const loadCandidates = useCallback(
    async () => {
      if (!hasApi) return
      setLoading(true)
      setError(null)
      try {
        const next = await window.ade.memory.listLearningCandidates({ projectId })
        setOverview(next)
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        setLoading(false)
      }
    },
    [hasApi, projectId]
  )

  useEffect(() => {
    setActiveAction(null)
    setNoteDraft('')
    setLessonDraft('')
    setNotice(null)
    void loadCandidates()
  }, [loadCandidates])

  if (!hasApi) return null

  const handleScan = async (): Promise<void> => {
    if (scanning) return
    setScanning(true)
    setError(null)
    setNotice(null)
    try {
      const res = await window.ade.memory.collectLearningCandidates({
        projectId
      })
      await loadCandidates()
      setNotice(
        res.createdIds.length > 0
          ? `已从宿主核实记录新提取 ${res.createdIds.length} 条改进候选（待人工审阅）。`
          : res.rateLimited
            ? '候选生成达到频次上限，请稍后再扫描。'
            : `扫描完成：无新增候选（已去重重放 ${res.replayedIds.length} 条）。`
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setScanning(false)
    }
  }

  const openAction = (kind: 'approve' | 'reject' | 'revoke', item: LearningCandidateView): void => {
    setActiveAction({ kind, id: item.id })
    setNoteDraft('')
    setLessonDraft(item.targetType === 'knowledge' ? item.suggestion : '')
    setError(null)
    setNotice(null)
  }

  const submitAction = async (item: LearningCandidateView): Promise<void> => {
    if (!activeAction || submitting) return
    const reasonText = noteDraft.trim()
    if (!reasonText) return
    setSubmitting(true)
    setError(null)
    setNotice(null)
    try {
      if (activeAction.kind === 'approve') {
        await window.ade.memory.approveLearningCandidate({
          projectId,
          candidateId: item.id,
          expectedRevision: item.revision,
          expectedInputHash: item.inputHash,
          note: reasonText,
          ...(item.targetType === 'knowledge' && lessonDraft.trim()
            ? { editedLesson: lessonDraft.trim() }
            : {})
        })
        setNotice(
          item.targetType === 'knowledge'
            ? '已批准并写入项目已批准经验（带来源哈希，可供下一轮规划引用）。'
            : '已批准并生成治理任务与提案产物（未自动修改权限/Skill/测试，待人工与 D5 验收）。'
        )
      } else if (activeAction.kind === 'reject') {
        await window.ade.memory.rejectLearningCandidate({
          projectId,
          candidateId: item.id,
          expectedRevision: item.revision,
          expectedInputHash: item.inputHash,
          reason: reasonText
        })
        setNotice('已拒绝该候选并写入遗忘墓碑，后续重放不会复活。')
      } else {
        await window.ade.memory.revokeLearningCandidate({
          projectId,
          candidateId: item.id,
          expectedRevision: item.revision,
          expectedInputHash: item.inputHash,
          reason: reasonText
        })
        setNotice('已撤回批准：旧经验不再被规划或上下文召回，审计记录已保留。')
      }
      setActiveAction(null)
      setNoteDraft('')
      setLessonDraft('')
      await loadCandidates()
      onMemoryChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      data-testid="organization-learning-section"
      className="pt-3 mt-3 border-t border-border space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-foreground">组织学习改进候选与审批</div>
          <p className="text-xs text-fg-muted leading-relaxed">
            {LEARNING_CANDIDATE_INTRO}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="learning-candidates-scan"
            disabled={scanning || loading}
            onClick={() => void handleScan()}
            className="px-2 py-1 rounded-lg bg-surface border border-border text-[11px] text-foreground hover:border-border-hover flex items-center gap-1 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {scanning ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
            扫描候选
          </button>
        </div>
      </div>

      {overview && (
        <p data-testid="learning-candidates-summary" className="text-[10px] text-fg-muted">
          {learningSummaryLine(overview)}
        </p>
      )}

      {notice && (
        <p className="text-[11px] text-info-fg bg-surface border border-border rounded-lg px-2.5 py-1.5">
          {notice}
        </p>
      )}

      {error && (
        <p role="alert" className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      {loading && !overview ? (
        <div className="text-[11px] text-fg-subtle flex items-center gap-1.5">
          <Loader2 className="w-3 h-3 animate-spin" />
          正在加载组织学习候选…
        </div>
      ) : !overview || overview.items.length === 0 ? (
        <p className="text-[11px] text-fg-muted">
          {LEARNING_CANDIDATE_EMPTY}
        </p>
      ) : (
        <div className="space-y-2">
          {overview.items.map((item) => {
            const promotionNote = candidatePromotionNote(item)
            const isActionOpen = activeAction?.id === item.id
            return (
              <div
                key={item.id}
                data-testid="learning-candidate-item"
                data-candidate-id={item.id}
                data-status={item.governanceStatus}
                data-target-type={item.targetType}
                className="rounded-lg border border-border bg-surface px-2.5 py-2 space-y-1.5 text-[11px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="px-1.5 py-0.5 rounded bg-hover text-foreground font-medium text-[10px]">
                      {learningTargetTypeLabel(item.targetType)}
                    </span>
                    <span className="px-1.5 py-0.5 rounded border border-border text-[10px] text-fg-subtle">
                      {learningGovernanceStatusLabel(item.governanceStatus)}
                    </span>
                    <span className="text-[10px] text-fg-muted">
                      {learningOriginLabel(item.origin)} · v{item.revision} · #{shortCandidateHash(item.inputHash)}
                    </span>
                    {item.evidenceSummary.recurrenceCount >= 2 && (
                      <span className="text-[10px] text-warning-fg">
                        重复 {item.evidenceSummary.recurrenceCount} 次
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] text-fg-muted">{formatDateTime(item.updatedAt)}</span>
                </div>

                <div className="space-y-0.5">
                  <p className="text-foreground">
                    <span className="text-fg-muted">问题：</span>
                    {item.problem}
                  </p>
                  <p className="text-foreground">
                    <span className="text-fg-muted">建议：</span>
                    {item.suggestion}
                  </p>
                  <p className="text-[10px] text-fg-muted">
                    适用范围：{item.appliesWhen} · 政策：{item.policyVersion ?? '未知'}
                  </p>
                </div>

                {item.terminalFeedback && (
                  <div className="rounded-md bg-card border border-border px-3 py-2.5 space-y-1.5 text-xs leading-relaxed break-words">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-foreground">终态复盘 · {item.terminalFeedback.ruleKind === 'hard_guard_proposal' ? '硬护栏提案（未生效）' : '软经验候选'}</div>
                      <span data-testid="terminal-recall-state" className="rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-info-fg">{terminalRecallLabel(item)}</span>
                    </div>
                    <div className="text-fg-muted">运行回执：{item.terminalFeedback.sourceRunId} · {item.terminalFeedback.outcome}</div>
                    <div><span className="text-fg-muted">现象：</span>{item.terminalFeedback.phenomenon}</div>
                    <div><span className="text-fg-muted">根因：</span>{item.terminalFeedback.rootCause}</div>
                    <div><span className="text-fg-muted">建议修复：</span>{item.terminalFeedback.proposedFix}</div>
                    <div><span className="text-fg-muted">验证：</span>{item.terminalFeedback.verification}</div>
                    <div><span className="text-fg-muted">规则提案：</span>{item.terminalFeedback.suggestedRule}</div>
                    {item.terminalFeedback.evidence.map(e => (
                      <details key={e.artifactId} className="rounded border border-border px-2 py-1 text-[11px]">
                        <summary className="cursor-pointer text-fg-muted">证据 {e.artifactId} · v{e.version} · SHA256 {shortCandidateHash(e.sha256)}…（展开查看）</summary>
                        <div data-testid="terminal-evidence-hash" className="mt-1 break-all font-mono text-foreground">{e.sha256}</div>
                      </details>
                    ))}
                  </div>
                )}
                {item.hostFacts.length > 0 && (
                  <div className="rounded bg-card px-2 py-1 space-y-0.5">
                    <div className="text-[10px] font-medium text-foreground">宿主核实事实</div>
                    {item.hostFacts.map((fact, idx) => (
                      <div key={idx} className="text-[10px] text-fg-subtle break-words">
                        - {fact.text}
                      </div>
                    ))}
                  </div>
                )}

                {item.modelInferences.length > 0 && (
                  <div className="rounded bg-card px-2 py-1 space-y-0.5">
                    <div className="text-[10px] font-medium text-warning-fg">
                      未核实自述 / 模型推断（不直接当规则）
                    </div>
                    {item.modelInferences.map((inf, idx) => (
                      <div key={idx} className="text-[10px] text-fg-muted break-words">
                        - {inf.text}
                      </div>
                    ))}
                  </div>
                )}

                <div className="text-[10px] text-fg-muted break-all">
                  来源引用：{item.sourceRefs.map(formatSourceRefLabel).join('、')}
                </div>

                {promotionNote && (
                  <div className="text-[10px] text-info-fg">{promotionNote}</div>
                )}

                {item.stalenessReason && (
                  <div className="text-[10px] text-warning-fg flex items-start gap-1">
                    <ShieldAlert className="w-3 h-3 shrink-0 mt-px" />
                    <span>{item.stalenessReason}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {item.canApprove && (
                    <button
                      type="button"
                      data-testid={`learning-approve-open-${item.id}`}
                      onClick={() => openAction('approve', item)}
                      className="px-2 py-0.5 rounded-md bg-primary text-primary-fg text-[10px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3 h-3" />
                      {item.targetType === 'knowledge' ? '批准并晋升经验' : '批准生成治理任务'}
                    </button>
                  )}
                  {item.canReject && (
                    <button
                      type="button"
                      data-testid={`learning-reject-open-${item.id}`}
                      onClick={() => openAction('reject', item)}
                      className="px-2 py-0.5 rounded-md border border-border text-fg-subtle hover:text-danger-fg hover:bg-hover text-[10px] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                      拒绝
                    </button>
                  )}
                  {item.canRevoke && (
                    <button
                      type="button"
                      data-testid={`learning-revoke-open-${item.id}`}
                      onClick={() => openAction('revoke', item)}
                      className="px-2 py-0.5 rounded-md border border-danger-fg/40 text-danger-fg hover:bg-danger-surface text-[10px] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Undo2 className="w-3 h-3" />
                      撤回批准
                    </button>
                  )}
                </div>

                {isActionOpen && activeAction && (
                  <div className="rounded-md border border-border-hover bg-card p-2 space-y-1.5">
                    {activeAction.kind === 'approve' && item.targetType === 'knowledge' && (
                      <div className="space-y-0.5">
                        <label className="block text-[10px] text-fg-muted">
                          最终写入已批准经验的文本（最多 {PROJECT_MEMORY_LIMITS.entryChars} 字）
                        </label>
                        <input
                          type="text"
                          value={lessonDraft}
                          maxLength={PROJECT_MEMORY_LIMITS.entryChars}
                          onChange={(e) => setLessonDraft(e.target.value)}
                          className="w-full rounded bg-input border border-border px-2 py-1 text-[11px] text-foreground focus:outline-none"
                        />
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        placeholder={
                          activeAction.kind === 'approve'
                            ? '填写审批说明（必填，记入审计）'
                            : activeAction.kind === 'reject'
                              ? '填写拒绝原因（必填，记入审计）'
                              : '填写撤回原因（必填，撤回后立即停止召回）'
                        }
                        className="flex-1 min-w-0 rounded bg-input border border-border px-2 py-1 text-[11px] text-foreground focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={submitting || !noteDraft.trim()}
                        onClick={() => void submitAction(item)}
                        className="px-2 py-1 rounded bg-primary text-primary-fg text-[10px] font-medium disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                      >
                        {submitting ? '提交中…' : '确认'}
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => setActiveAction(null)}
                        className="px-2 py-1 rounded border border-border text-[10px] text-fg-subtle cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
