import { useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw, Workflow } from 'lucide-react'
import type { WorkflowTaskActionView } from '@shared/workflow-view-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { workflowDecisionRelayNote } from '@renderer/lib/workflow-decision'
import type { InlineFeedback } from './meta'
import {
  WORKFLOW_STATUS_POLL_MS,
  workflowActionInputOf,
  workflowRunPanelViewOf,
  workflowStatusPollIntervalMs
} from './workflow-run-view'
import { startWorkflowStatusRefresh } from './workflow-run-refresh'

/**
 * 05D D4：工作流任务详情面板（规格 §6「界面最小交付」）。
 *
 * 只读展示宿主的当前修订、分母（冻结清单条目数）、成功 / 阻塞项、回执未知数与
 * D3 的候选和版本；按钮集合来自宿主状态投影里的可执行动作，点击后宿主按同一批
 * 规则再校验一遍，拒绝时这里如实显示宿主原因，不把拒绝改写成成功。
 * 审批停靠点上的决定在确认卡上做（复审修正 D4-01）：按钮是去裁决那张卡，宿主记录人的
 * 决定并应用到运行，这里如实说应用结果。「提取为模板」（M2）与临时流程（M1）不在这里出现。
 *
 * 05D D4 复审修正 D4-03：后台状态变化后自动刷新，逻辑在 workflow-run-refresh.ts：
 * - 复用会话状态推送（window.ade.agentSession.onStatus）：本项目里有 Agent 会话状态变化
 *   （工作流派出的调用开始 / 结束）就重拉一次，连着来的推送合并成一次；
 * - 面板级轻量轮询：批次没到终态时每 3 秒重拉；终态且覆盖完整就停；终态但覆盖异常时每 30 秒
 *   低频复查，数据损坏不会维持正常执行中的轮询频率；
 * - 手动刷新：头部按钮随时可点；
 * - 旧请求不覆盖新状态：同一个任务只让最后一次请求的结果落地（store 里的请求序号）。
 */
export function WorkflowRunPanel({
  taskId,
  onFeedback
}: {
  taskId: string
  onFeedback: (feedback: InlineFeedback) => void
}) {
  const view = useAdeStore((s) => s.workflowStatusByTaskId[taskId])
  const loadWorkflowStatus = useAdeStore((s) => s.loadWorkflowStatus)
  const runWorkflowAction = useAdeStore((s) => s.runWorkflowAction)
  const resolveWorkflowDecision = useAdeStore((s) => s.resolveWorkflowDecision)
  const [acting, setActing] = useState<string | null>(null)

  const reloadRef = useRef<() => void>(() => undefined)
  reloadRef.current = () => void loadWorkflowStatus(taskId)
  const taskProjectId = useAdeStore((s) => s.tasks.find((task) => task.id === taskId)?.projectId ?? null)
  const projectId = taskProjectId ?? view?.projectId ?? null
  const pollMs = !view ? WORKFLOW_STATUS_POLL_MS : workflowStatusPollIntervalMs(view)
  useEffect(() => {
    const refresh = startWorkflowStatusRefresh({
      reload: () => reloadRef.current(),
      subscribe: (onStatus) => window.ade.agentSession.onStatus(onStatus),
      pollMs: pollMs ?? WORKFLOW_STATUS_POLL_MS
    })
    refresh.setProject(projectId)
    refresh.setPolling(pollMs !== null)
    reloadRef.current()
    return () => refresh.stop()
  }, [taskId, projectId, pollMs])

  const refreshButton = (
    <button
      type="button"
      onClick={() => void loadWorkflowStatus(taskId)}
      data-testid="workflow-refresh"
      className="px-2 py-0.5 rounded-lg border border-border text-[11px] font-medium text-foreground hover:bg-hover flex items-center gap-1 cursor-pointer"
    >
      <RefreshCw className="w-3 h-3" />
      刷新
    </button>
  )

  if (!view) {
    // 查不到（非工作流任务 / 还没有运行 / 读取失败）：如实说明，不画一个空壳面板
    return (
      <section className="rounded-xl bg-surface border border-border p-3 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
            <Workflow className="w-3.5 h-3.5 text-fg-subtle" />
            工作流运行
          </h3>
          {refreshButton}
        </div>
        <p className="text-[11px] text-fg-muted leading-relaxed">
          还查不到这个任务的工作流运行（尚未启动，或宿主还没有登记）。启动之后这里会显示修订、清单进度、回执与产物。
        </p>
      </section>
    )
  }

  const panel = workflowRunPanelViewOf(view)

  const runAction = async (action: WorkflowTaskActionView): Promise<void> => {
    if (acting) return
    setActing(actionKeyOf(action))
    try {
      if (action.kind === 'decision') {
        // 决定在确认卡上做：宿主核对动作、记录人的裁决并应用到运行；有没有应用如实提示
        const updated = await resolveWorkflowDecision(
          action.approvalId,
          action.action,
          `CEO 在任务详情里做出决定：${action.action}`
        )
        if (!updated) {
          onFeedback({
            tone: 'error',
            text: useAdeStore.getState().error || '宿主拒绝了这个决定，请查看原因后重试'
          })
          return
        }
        const relay = workflowDecisionRelayNote(updated)
        if (!relay) {
          onFeedback({ tone: 'warning', text: `决定已记录（${action.action}），运行还没有应用它` })
          return
        }
        onFeedback({
          tone: !relay.applied ? 'error' : updated.status === 'approved' ? 'success' : 'warning',
          text: relay.text
        })
        return
      }
      const input = workflowActionInputOf(taskId, view.revision, action)
      const outcome = await runWorkflowAction(input)
      const storeError = useAdeStore.getState().error
      if (!outcome) {
        onFeedback({ tone: 'error', text: storeError || '宿主拒绝了这个动作，请查看原因后重试' })
        return
      }
      if (outcome.status === 'error' || outcome.status === 'rejected') {
        // 宿主拒绝：如实把原因贴给用户，不修饰
        const reason =
          typeof outcome.reason === 'string' ? outcome.reason : '宿主拒绝了这个动作'
        onFeedback({ tone: 'error', text: reason })
        return
      }
      onFeedback({
        tone: action.kind === 'cancel' ? 'warning' : 'success',
        text:
          typeof outcome.summary === 'string'
            ? outcome.summary
            : action.kind === 'cancel'
              ? '取消意图已登记'
              : '动作已被宿主接受'
      })
    } finally {
      setActing(null)
    }
  }

  return (
    <section className="rounded-xl bg-surface border border-border p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Workflow className="w-3.5 h-3.5 text-fg-subtle" />
          工作流运行
        </h3>
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono text-fg-muted">
            {view.kitId}@{view.kitVersion} · {view.runId}
          </span>
          {refreshButton}
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-foreground" data-testid="workflow-summary">
        {panel.summaryLine}
      </p>
      <p className="text-[10px] leading-relaxed text-fg-muted">{panel.sourceNote}</p>

      <div className="space-y-0.5">
        {panel.itemLines.map((line) => (
          <div key={`item-${line}`} className="text-[11px] text-fg-subtle leading-relaxed break-words">
            {line}
          </div>
        ))}
      </div>

      {view.items.filter(item=>item.storedReview).map(item=>(
        <details key={item.itemId} className="rounded border border-border p-2 text-[11px]">
          <summary>条目 {item.itemId}：仅查看历史待审快照（当前实例不能继续或审批）</summary>
          {item.storedReview?.status==='preserved' ? <>
            <p>快照摘要 {item.storedReview.sha256} · 候选 {item.storedReview.candidateDigest} · 修订 {item.storedReview.revision} · 步骤 {item.storedReview.stepId}</p>
            <p>非发布资产；请回到原运行实例处理，或核实结果后另行确认新计划。</p>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify({pendingCandidate:item.storedReview.candidate,outputs:item.storedReview.outputs},null,2)}</pre>
          </> : <p>{item.storedReview?.status==='invalid'?'快照完整性核验未通过，已拒绝读取。':'历史运行未保存可恢复的待审内容。'} 不会自动重跑或重发。</p>}
        </details>
      ))}

      <div className="space-y-0.5">
        <div className="text-[10px] font-medium text-fg-muted">回执</div>
        {panel.receiptLines.map((line) => (
          <div key={`receipt-${line}`} className="text-[11px] text-fg-subtle leading-relaxed break-words">
            {line}
          </div>
        ))}
      </div>

      <div className="space-y-0.5">
        <div className="text-[10px] font-medium text-fg-muted" data-testid="workflow-candidate-heading">
          {panel.candidateHeading}
        </div>
        {panel.candidateLines.length === 0 ? (
          <p className="text-[11px] text-fg-muted leading-relaxed">还没有已落库的候选输出。</p>
        ) : (
          panel.candidateLines.map((line) => (
            <div key={`candidate-${line}`} className="text-[11px] text-fg-subtle leading-relaxed break-words">
              {line}
            </div>
          ))
        )}
      </div>

      {panel.buttons.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          {panel.buttons.map((button) => {
            const key = actionKeyOf(button.action)
            return (
              <button
                key={key}
                type="button"
                disabled={acting !== null}
                onClick={() => void runAction(button.action)}
                data-testid={`workflow-action-${button.action.kind}`}
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  button.action.kind === 'cancel'
                    ? 'bg-warning-surface border-warning-fg/30 text-warning-fg hover:opacity-90'
                    : 'bg-surface border-border text-foreground hover:bg-hover'
                }`}
              >
                {acting === key && <Loader2 className="w-3 h-3 animate-spin" />}
                {button.label}
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

function actionKeyOf(action: WorkflowTaskActionView): string {
  if (action.kind === 'cancel') return `cancel:${action.runId}`
  if (action.kind === 'retry') return `retry:${action.runId}:${action.itemId}`
  return `decision:${action.runId}:${action.itemId}:${action.action}`
}
