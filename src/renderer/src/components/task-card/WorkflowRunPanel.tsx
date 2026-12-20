import { useEffect, useState } from 'react'
import { Loader2, Workflow } from 'lucide-react'
import type { WorkflowTaskActionInput } from '@shared/workflow-view-contracts'
import type { WorkflowTaskActionView } from '@shared/workflow-view-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import type { InlineFeedback } from './meta'
import { workflowRunPanelViewOf } from './workflow-run-view'

/**
 * 05D D4：工作流任务详情面板（规格 §6「界面最小交付」）。
 *
 * 只读展示宿主的当前修订、分母（冻结清单条目数）、成功 / 阻塞项、回执未知数与
 * D3 的候选和版本；按钮集合来自宿主状态投影里的可执行动作，点击后宿主按同一批
 * 规则再校验一遍，拒绝时这里如实显示宿主原因，不把拒绝改写成成功。
 * 「提取为模板」（M2）与临时流程（M1）不在这里出现。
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
  const [acting, setActing] = useState<string | null>(null)

  useEffect(() => {
    void loadWorkflowStatus(taskId)
  }, [taskId, loadWorkflowStatus])

  if (!view) {
    // 查不到（非工作流任务 / 还没有运行 / 读取失败）：如实说明，不画一个空壳面板
    return (
      <section className="rounded-xl bg-surface border border-border p-3 space-y-1.5">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Workflow className="w-3.5 h-3.5 text-fg-subtle" />
          工作流运行
        </h3>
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
      const input = actionInputOf(taskId, action)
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
        <span className="text-[10px] font-mono text-fg-muted">
          {view.kitId}@{view.kitVersion} · {view.runId}
        </span>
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

      <div className="space-y-0.5">
        <div className="text-[10px] font-medium text-fg-muted">回执</div>
        {panel.receiptLines.map((line) => (
          <div key={`receipt-${line}`} className="text-[11px] text-fg-subtle leading-relaxed break-words">
            {line}
          </div>
        ))}
      </div>

      <div className="space-y-0.5">
        <div className="text-[10px] font-medium text-fg-muted">产物候选（待验收）</div>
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

/** 按宿主给的动作视图组装入参；决定带说明，宿主拒绝时原因如实回到界面。 */
function actionInputOf(taskId: string, action: WorkflowTaskActionView): WorkflowTaskActionInput {
  if (action.kind === 'cancel') {
    return { kind: 'cancel', taskId, runId: action.runId }
  }
  if (action.kind === 'retry') {
    return { kind: 'retry', taskId, runId: action.runId, itemId: action.itemId }
  }
  return {
    kind: 'decision',
    taskId,
    runId: action.runId,
    itemId: action.itemId,
    decisionAction: action.action,
    digest: action.digest,
    note: `CEO 在任务详情里做出决定：${action.action}`
  }
}
