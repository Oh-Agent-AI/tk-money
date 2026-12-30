import { PackageApprovalDetails } from './PackageApprovalDetails'
import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Check, CheckCircle2, Loader2, Play, ShieldCheck, Square, X, XCircle } from 'lucide-react'
import type { Approval, ExecutorCapability, Task, AgentRun } from '@shared/contracts'
import { isWorkflowAcceptedResult } from '@shared/contracts'
import { canAutoExecute } from '@shared/execution'
import { isUnresolvedStopBlockReason } from '@shared/stop-reconciliation'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { ROLE_META, type InlineFeedback } from './meta'

export function QuickActions({
  task,
  capability,
  isRunning,
  activeRun,
  pendingApproval,
  hasActiveApproval,
  onFeedback,
  onChanged,
  onOpenRunHistory
}: {
  task: Task
  capability: ExecutorCapability | null
  isRunning: boolean
  activeRun: AgentRun | null
  pendingApproval: Approval | null
  hasActiveApproval: boolean
  onFeedback: (feedback: InlineFeedback) => void
  onChanged: () => void
  onOpenRunHistory?: () => void
}) {
  const runTaskExecutor = useAdeStore((s) => s.runTaskExecutor)
  const cancelTaskRun = useAdeStore((s) => s.cancelTaskRun)
  const reconcileStoppedTask = useAdeStore((s) => s.reconcileStoppedTask)
  const loadTaskRuns = useAdeStore((s) => s.loadTaskRuns)
  const requestPublishApproval = useAdeStore((s) => s.requestPublishApproval)
  const resolveApproval = useAdeStore((s) => s.resolveApproval)
  const reviewTask = useAdeStore((s) => s.reviewTask)
  const assets = useAdeStore((s) => s.assets)

  const loadTaskStopSummaries = useAdeStore((s) => s.loadTaskStopSummaries)
  const stopSummary = useAdeStore((s) => s.taskStopSummaryByTaskId[task.id])
  const cachedTaskRuns = useAdeStore((s) => s.taskRunsByTaskId[task.id])

  useEffect(() => {
    void loadTaskStopSummaries([task.id])
  }, [task.id, task.updatedAt, loadTaskStopSummaries])

  const roleMeta = ROLE_META[task.agentRole]
  const canExecute = Boolean(capability?.supported)
  // 退回只有自动执行角色才会尝试立即返工；人工/Workflow 任务的按钮如实叫「退回修改」
  const autoExecuteTask = canAutoExecute(task)
  const canCancel = Boolean(capability?.supportsCancel)
  const showReviewActions = task.status === 'review'
  // REL-10 + FIX-05：停止未确认/在途未结算可能只记在 Run.stopBlockedReason 或租约上，同样禁用重派并给解除入口
  const runStopBlocked = (cachedTaskRuns ?? []).some(
    (run) => run.stopBlockedReason !== null && run.stopBlockedReason !== undefined
  )
  const stopBlocked =
    isUnresolvedStopBlockReason(task.blockedReason) ||
    stopSummary?.stopUnverified === true ||
    runStopBlocked
  const stopReasonText = isUnresolvedStopBlockReason(task.blockedReason)
    ? task.blockedReason
    : stopSummary?.reason ?? activeRun?.stopBlockedReason ?? '该任务存在未核实的停止记录（Run 或资源租约），需先人工对账'

  const [startingRun, setStartingRun] = useState(false)
  const [cancellingRun, setCancellingRun] = useState(false)
  const [requestingApproval, setRequestingApproval] = useState(false)
  const [resolvingApproval, setResolvingApproval] = useState(false)
  const [approvalNote, setApprovalNote] = useState('')
  const [reviewFeedback, setReviewFeedback] = useState('')
  const [reviewValidationError, setReviewValidationError] = useState<string | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [reworkRunId, setReworkRunId] = useState<string | null>(null)
  const reviewTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [reconcileNote, setReconcileNote] = useState('')
  const [reconcileValidationError, setReconcileValidationError] = useState<string | null>(null)
  const [reconciling, setReconciling] = useState(false)
  const reconcileTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  const resolveStoreFeedback = (
    failed: boolean,
    successText: string,
    warningText?: string
  ): void => {
    const storeErr = useAdeStore.getState().error
    if (failed || storeErr) {
      onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      return
    }
    onFeedback({ tone: warningText ? 'warning' : 'success', text: warningText || successText })
  }

  const handleStartExecutor = async () => {
    if (!canExecute || isRunning || startingRun) return
    setStartingRun(true)
    try {
      const res = await runTaskExecutor(task.id, { triggeredBy: 'user' })
      await loadTaskRuns(task.id)
      onChanged()
      if (!res) {
        const storeErr = useAdeStore.getState().error
        onFeedback({
          tone: 'error',
          text: storeErr || '启动执行器失败，请查看运行历史与配置'
        })
      } else if (isWorkflowAcceptedResult(res)) {
        // 05D D2：工作流任务登记后在后台推进，没有 AgentRun；状态在停靠之后自动回写
        onFeedback({ tone: 'success', text: '工作流已启动，在后台推进；运行结束后任务状态会自动更新' })
      } else if (res.run.status === 'cancelled') {
        onFeedback({ tone: 'warning', text: '执行已取消，任务状态已安全回退并保留历史产物' })
      } else if (res.run.status === 'failed') {
        onFeedback({
          tone: 'error',
          text: `执行失败：${res.run.errorMessage || '请查看详情中的运行记录并发起重试'}`
        })
      } else {
        onFeedback({ tone: 'success', text: '执行器运行已完成，运行记录与产物已更新' })
      }
    } finally {
      setStartingRun(false)
    }
  }

  const handleCancelRun = async () => {
    if (!activeRun || !canCancel || cancellingRun) return
    setCancellingRun(true)
    try {
      const res = await cancelTaskRun(activeRun.id, task.id)
      onChanged()
      if (!res) {
        const storeErr = useAdeStore.getState().error
        onFeedback({ tone: 'error', text: storeErr || '取消执行失败，请重试' })
      } else if (res.cancelled) {
        onFeedback({ tone: 'warning', text: `已取消运行 #${activeRun.id.slice(0, 12)}` })
      } else {
        onFeedback({ tone: 'warning', text: '该运行已结束或无需取消' })
      }
    } finally {
      setCancellingRun(false)
    }
  }

  const handleRequestApproval = async () => {
    if (requestingApproval || hasActiveApproval) return
    setRequestingApproval(true)
    try {
      const res: unknown = await requestPublishApproval(task.id, 'user')
      onChanged()
      resolveStoreFeedback(res === null, '已发起发布审批，请审阅并确认放行')
    } finally {
      setRequestingApproval(false)
    }
  }

  const handleResolveApproval = async (status: 'approved' | 'rejected') => {
    if (!pendingApproval || resolvingApproval) return
    setResolvingApproval(true)
    try {
      const note = approvalNote.trim() || undefined
      await resolveApproval(pendingApproval.id, status, note)
      const storeErr = useAdeStore.getState().error
      if (storeErr) {
        onFeedback({ tone: 'error', text: storeErr })
      } else {
        onFeedback({
          tone: status === 'approved' ? 'success' : 'warning',
          text:
            status === 'approved'
              ? '已批准，待人工发布（批准不增加发布计数，请在平台发布后手工登记）'
              : '已驳回该发布审批'
        })
        setApprovalNote('')
        onChanged()
      }
    } finally {
      setResolvingApproval(false)
    }
  }

  const handleReviewDecision = async (decision: 'approve' | 'reject') => {
    const trimmed = reviewFeedback.trim()
    if (decision === 'reject' && !trimmed) {
      setReviewValidationError('退回重做时必须填写退回理由，以便执行方定位修改点。')
      reviewTextareaRef.current?.focus()
      return
    }
    setReviewValidationError(null)
    setReviewing(true)
    setReworkRunId(null)
    try {
      const candidateVersionNo = task.targetArtifactId
        ? assets.find((asset) => asset.id === task.targetArtifactId)?.versionNo
        : undefined
      const res = await reviewTask({
        taskId: task.id,
        decision,
        feedback: trimmed || undefined,
        actor: 'user',
        // AT43 + FIX-01：批准与退回都带上界面看到的候选与版本，旧窗口迟到决定由宿主拒绝并刷新
        candidateArtifactId: task.targetArtifactId ?? null,
        ...(candidateVersionNo !== undefined ? { candidateVersionNo } : {})
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        const receipt = res.receipt
        // FIX-03：只有确有运行回执（rework === 'started'）才用绿色成功提示已启动/已返工；
        // 排队与待修改用警告色说明尚未执行，启动失败用错误色且说明退回本身已记录。
        const tone =
          receipt.decision === 'approve' || receipt.rework === 'started'
            ? 'success'
            : receipt.rework === 'start_failed'
              ? 'error'
              : 'warning'
        onFeedback({ tone, text: receipt.message })
        if (receipt.decision === 'reject') {
          setReworkRunId(receipt.runId)
          await loadTaskRuns(task.id)
        }
        setReviewFeedback('')
        onChanged()
      }
    } finally {
      setReviewing(false)
    }
  }

  const handleReconcileStop = async () => {
    const trimmed = reconcileNote.trim()
    if (!trimmed) {
      setReconcileValidationError('请填写核实说明：你是如何确认该任务的执行已经停止的。')
      reconcileTextareaRef.current?.focus()
      return
    }
    setReconcileValidationError(null)
    setReconciling(true)
    try {
      const res = await reconcileStoppedTask(task.id, trimmed)
      const storeErr = useAdeStore.getState().error
      if (!res || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '解除停止阻断失败，请重试' })
      } else {
        onFeedback({
          tone: 'success',
          text: '已记录核实结果并解除停止阻断；任务仍在待处理，可按需重新执行'
        })
        setReconcileNote('')
        onChanged()
      }
    } finally {
      setReconciling(false)
    }
  }

  // 停止未核实的任务在人工对账前不能重新派工：不给"启动执行"入口，避免点下去只得到一条阻断报错
  const showStart = canExecute && !isRunning && !stopBlocked
  const showCancel = canCancel && activeRun !== null
  // 发布审批只对 publish 任务有意义，且宿主 publish.ts / publish-binding.ts 强制要求账号轨道、目标产物与可发布状态
  const publishTerminal = task.status === 'done' || task.status === 'cancelled' || task.status === 'failed'
  const publishMissing: string[] = []
  if (!task.accountTrackId) publishMissing.push('目标账号轨道')
  if (!task.targetArtifactId) publishMissing.push('已绑定的目标产物')
  if (publishTerminal) publishMissing.push('任务当前处于终态，需先重新打开')
  const canRequestPublishApproval = task.taskType === 'publish' && publishMissing.length === 0
  const showRequestApproval = !hasActiveApproval && canRequestPublishApproval && !showReviewActions
  const showPublishMissingNote =
    !hasActiveApproval && task.taskType === 'publish' && !canRequestPublishApproval && !showReviewActions
  const showPendingApproval = pendingApproval !== null

  return (
    <div className="rounded-xl bg-card border border-border p-3 space-y-3">
      {stopBlocked && (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-foreground">停止待核实</div>
          <p className="text-[11px] text-fg-subtle leading-relaxed break-words">{stopReasonText}</p>
          <p className="text-[11px] text-fg-muted leading-relaxed">
            确认前请先核实该任务的执行确实已经停止、没有仍在进行的操作。确认后会释放它占用的资源并允许重新执行；不会自动重新执行。
          </p>
          <textarea
            ref={reconcileTextareaRef}
            rows={2}
            value={reconcileNote}
            onChange={(e) => {
              setReconcileNote(e.target.value)
              if (reconcileValidationError) setReconcileValidationError(null)
            }}
            placeholder="核实说明（必填）：你是如何确认执行已经停止的..."
            className={`w-full rounded-lg bg-input border px-3 py-2 text-xs text-foreground placeholder:text-fg-muted focus:outline-none resize-none leading-relaxed ${
              reconcileValidationError
                ? 'border-danger-fg/50 focus:border-danger-fg'
                : 'border-border focus:border-border-hover'
            }`}
          />
          {reconcileValidationError && (
            <div role="alert" className="text-[11px] text-danger-fg flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              {reconcileValidationError}
            </div>
          )}
          <button
            type="button"
            disabled={reconciling}
            onClick={() => void handleReconcileStop()}
            className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer"
          >
            {reconciling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            确认已停止并解除阻断
          </button>
        </div>
      )}
      {showReviewActions && (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-foreground">人工验收</div>
          <textarea
            ref={reviewTextareaRef}
            rows={2}
            value={reviewFeedback}
            onChange={(e) => {
              setReviewFeedback(e.target.value)
              if (reviewValidationError) setReviewValidationError(null)
            }}
            placeholder="验收反馈（退回时必填理由）：填写质检结论或退回修改要求..."
            className={`w-full rounded-lg bg-input border px-3 py-2 text-xs text-foreground placeholder:text-fg-muted focus:outline-none resize-none leading-relaxed ${
              reviewValidationError ? 'border-danger-fg/50 focus:border-danger-fg' : 'border-border focus:border-border-hover'
            }`}
          />
          {reviewValidationError && (
            <div role="alert" className="text-[11px] text-danger-fg flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              {reviewValidationError}
            </div>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={reviewing}
              onClick={() => void handleReviewDecision('approve')}
              className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer"
            >
              {reviewing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
              验收通过
            </button>
            <button
              type="button"
              disabled={reviewing}
              onClick={() => void handleReviewDecision('reject')}
              className="px-3.5 py-1.5 rounded-lg bg-danger-surface hover:opacity-90 border border-danger-fg/30 disabled:opacity-45 text-danger-fg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              {autoExecuteTask ? '退回并重新执行' : '退回修改'}
            </button>
          </div>
          {reworkRunId && (
            <div className="flex items-center gap-2 text-[11px] text-fg-muted">
              <span>本次返工运行：#{reworkRunId.slice(0, 12)}</span>
              <button
                type="button"
                onClick={() => {
                  void loadTaskRuns(task.id)
                  onOpenRunHistory?.()
                }}
                className="text-primary hover:underline cursor-pointer font-medium"
              >
                查看运行记录
              </button>
            </div>
          )}
        </div>
      )}

      {showPendingApproval && pendingApproval && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-medium text-foreground">发布审批 · {pendingApproval.title}</span>
            {pendingApproval.detail && (
              <span className="text-[10px] text-fg-muted truncate max-w-[220px]" title={pendingApproval.detail}>
                {pendingApproval.detail}
              </span>
            )}
          </div>
          <PackageApprovalDetails approval={pendingApproval} />
          <input
            type="text"
            value={approvalNote}
            onChange={(e) => setApprovalNote(e.target.value)}
            placeholder="审批备注（选填）..."
            className="w-full rounded-md bg-input border border-border focus:border-border-hover px-2.5 py-1 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={resolvingApproval}
              onClick={() => void handleResolveApproval('approved')}
              className="px-3 py-1.5 rounded-md bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium flex items-center gap-1 transition-opacity cursor-pointer"
            >
              {resolvingApproval ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              批准
            </button>
            <button
              type="button"
              disabled={resolvingApproval}
              onClick={() => void handleResolveApproval('rejected')}
              className="px-3 py-1.5 rounded-md bg-danger-surface hover:opacity-90 border border-danger-fg/30 disabled:opacity-45 text-danger-fg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              驳回
            </button>
          </div>
        </div>
      )}

      {(showStart || showCancel) && (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="min-w-0 text-[11px] text-fg-subtle flex items-center gap-1.5 flex-wrap">
            <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${roleMeta.className}`}>
              {roleMeta.label}
            </span>
            {capability?.summary && (
              <span className="truncate max-w-[240px]" title={capability.summary}>
                {capability.summary}
              </span>
            )}
          </div>
          {showStart && (
            <button
              type="button"
              disabled={startingRun}
              onClick={() => void handleStartExecutor()}
              title="启动真实执行器并记录一次新的 AgentRun"
              className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed shrink-0"
            >
              {startingRun ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              {startingRun ? '启动中...' : '启动执行'}
            </button>
          )}
          {showCancel && (
            <button
              type="button"
              disabled={cancellingRun}
              onClick={() => void handleCancelRun()}
              className="px-3.5 py-1.5 rounded-lg bg-warning-surface hover:opacity-90 border border-warning-fg/30 disabled:opacity-45 text-warning-fg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
            >
              {cancellingRun ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
              取消执行
            </button>
          )}
        </div>
      )}

      {showRequestApproval && (
        <div className="flex items-center justify-end">
          <button
            type="button"
            disabled={requestingApproval}
            onClick={() => void handleRequestApproval()}
            className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer"
          >
            {requestingApproval ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            发起发布审批
          </button>
        </div>
      )}
      {showPublishMissingNote && (
        <p className="text-[11px] text-fg-muted leading-relaxed text-right">
          发起发布审批前请先补齐：{publishMissing.join('、')}
        </p>
      )}
    </div>
  )
}
