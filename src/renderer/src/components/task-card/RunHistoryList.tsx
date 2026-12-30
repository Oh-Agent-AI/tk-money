import { useEffect, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Cpu,
  DollarSign,
  Loader2,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal
} from 'lucide-react'
import type { AgentRun, ExecutorCapability, Task } from '@shared/contracts'
import { isWorkflowAcceptedResult } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  ROLE_META,
  RUN_STATUS_META,
  formatDateTime,
  formatDuration,
  getRuntimeBadgeClass,
  type InlineFeedback
} from './meta'

export function RunHistoryList({
  task,
  taskRuns,
  capability,
  isRunning,
  onFeedback,
  onChanged
}: {
  task: Task
  taskRuns: AgentRun[]
  capability: ExecutorCapability | null
  isRunning: boolean
  onFeedback: (feedback: InlineFeedback) => void
  onChanged: () => void
}) {
  const runTaskExecutor = useAdeStore((s) => s.runTaskExecutor)
  const cancelTaskRun = useAdeStore((s) => s.cancelTaskRun)
  const getRunLog = useAdeStore((s) => s.getRunLog)
  const loadTaskRuns = useAdeStore((s) => s.loadTaskRuns)
  const roleMeta = ROLE_META[task.agentRole]
  const canExecute = Boolean(capability?.supported)
  const canRetry = Boolean(capability?.supported && capability?.supportsRetry)
  const canCancel = Boolean(capability?.supportsCancel)

  const [retryingRunId, setRetryingRunId] = useState<string | null>(null)
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null)
  const [expandedLogRunIds, setExpandedLogRunIds] = useState<Record<string, boolean>>({})
  const [runLogsById, setRunLogsById] = useState<Record<string, { log: string; logPath: string | null }>>({})
  const [loadingLogById, setLoadingLogById] = useState<Record<string, boolean>>({})

  const handleFetchRunLog = async (runId: string) => {
    setLoadingLogById((prev) => ({ ...prev, [runId]: true }))
    try {
      const data = await getRunLog(runId)
      setRunLogsById((prev) => ({
        ...prev,
        [runId]: { log: data.log, logPath: data.logPath }
      }))
    } finally {
      setLoadingLogById((prev) => ({ ...prev, [runId]: false }))
    }
  }

  const handleToggleRunLog = async (runId: string) => {
    const nextExpanded = !expandedLogRunIds[runId]
    setExpandedLogRunIds((prev) => ({ ...prev, [runId]: nextExpanded }))
    if (nextExpanded) {
      await handleFetchRunLog(runId)
    }
  }

  const handleRetryRun = async (runId: string) => {
    if (!canRetry || isRunning) return
    setRetryingRunId(runId)
    try {
      const res = await runTaskExecutor(task.id, {
        retryOfRunId: runId,
        triggeredBy: 'user'
      })
      await loadTaskRuns(task.id)
      onChanged()
      if (!res) {
        const storeErr = useAdeStore.getState().error
        onFeedback({ tone: 'error', text: storeErr || '重试执行失败，请查看运行记录' })
      } else if (isWorkflowAcceptedResult(res)) {
        // 05D D2：工作流任务登记后在后台推进，没有 AgentRun；状态在停靠之后自动回写
        onFeedback({ tone: 'success', text: '工作流已启动，在后台推进；运行结束后任务状态会自动更新' })
      } else if (res.run.status === 'cancelled') {
        onFeedback({ tone: 'warning', text: '重试执行已取消，任务状态已安全回退' })
      } else if (res.run.status === 'failed') {
        onFeedback({
          tone: 'error',
          text: `重试运行失败：${res.run.errorMessage || '请查看下方新运行记录'}`
        })
      } else {
        onFeedback({ tone: 'success', text: '重试运行已完成，已形成独立 AgentRun 记录' })
      }
    } finally {
      setRetryingRunId(null)
    }
  }

  const handleCancelRun = async (runId: string) => {
    if (!canCancel || cancellingRunId) return
    setCancellingRunId(runId)
    try {
      const res = await cancelTaskRun(runId, task.id)
      onChanged()
      if (!res) {
        const storeErr = useAdeStore.getState().error
        onFeedback({ tone: 'error', text: storeErr || '取消执行失败，请重试' })
      } else if (res.cancelled) {
        onFeedback({ tone: 'warning', text: `已取消运行 #${runId.slice(0, 12)}` })
        if (expandedLogRunIds[runId]) {
          await handleFetchRunLog(runId)
        }
      } else {
        onFeedback({ tone: 'warning', text: '该运行已结束或无需取消' })
      }
    } finally {
      setCancellingRunId(null)
    }
  }

  // Poll logs of expanded running runs so the CLI tail stays live while open.
  const activeExpandedRunIds = taskRuns
    .filter((r) => r.status === 'running' && expandedLogRunIds[r.id])
    .map((r) => r.id)
  const activeExpandedKey = activeExpandedRunIds.join(',')

  useEffect(() => {
    if (!activeExpandedKey) return
    let stopped = false

    const poll = async () => {
      for (const runId of activeExpandedKey.split(',')) {
        if (stopped) return
        try {
          const data = await getRunLog(runId)
          if (!stopped) {
            setRunLogsById((prev) => ({
              ...prev,
              [runId]: { log: data.log, logPath: data.logPath }
            }))
          }
        } catch {
          // ignore transient poll error
        }
      }
    }

    const initialTimer = window.setTimeout(() => {
      void poll()
    }, 500)
    const interval = window.setInterval(() => {
      void poll()
    }, 1500)

    return () => {
      stopped = true
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
    }
  }, [activeExpandedKey, getRunLog])

  return (
    <div className="rounded-xl bg-card border border-border p-3 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Cpu className="w-3.5 h-3.5 text-info-fg" />
          Agent 运行历史 ({taskRuns.length})
        </h4>
        <span
          className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
            canExecute
              ? 'bg-success-surface text-success-fg border-success-fg/30'
              : 'bg-surface text-fg-subtle border-border'
          }`}
        >
          {canExecute ? '已接入真实执行器' : '仅规划能力（未接入自动执行）'}
        </span>
      </div>

      <div className="rounded-lg bg-surface border border-border p-3 space-y-1">
        <div className="text-xs text-foreground flex items-center gap-1.5">
          <Bot className="w-3.5 h-3.5 text-fg-subtle shrink-0" />
          <span className="font-medium">{roleMeta.label}</span>
        </div>
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          {capability?.summary ||
            (canExecute
              ? '该角色已接入本地真实执行器，运行将产生独立 AgentRun 记录。'
              : '该角色目前仅提供规划建议，未接入自动执行器，请由人工或前往素材工坊推进。')}
        </p>
      </div>

      {taskRuns.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-4 text-center space-y-1">
          <div className="text-xs text-fg-subtle">
            {isRunning ? '正在等待真实执行器写入首条运行记录...' : '暂无真实 Agent 执行记录'}
          </div>
          <p className="text-[11px] text-fg-muted">
            创建任务或生成 Coordinator 计划本身不代表 Agent 已执行；仅在真实执行器启动后记录运行历史。
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {taskRuns.map((run) => {
            const runMeta = RUN_STATUS_META[run.status]
            const duration = formatDuration(run.startedAt, run.finishedAt)
            const isRetryingThis = retryingRunId === run.id
            const isCancellingThis = cancellingRunId === run.id
            const isLogExpanded = Boolean(expandedLogRunIds[run.id])
            const isLoadingLog = Boolean(loadingLogById[run.id])
            const logEntry = runLogsById[run.id]
            const runtimeBadgeClass = getRuntimeBadgeClass(run.runtimeId)

            return (
              <div key={run.id} className="rounded-lg bg-surface border border-border p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-mono font-semibold text-foreground">
                      #{run.id.slice(0, 12)}
                    </span>
                    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${runMeta.className}`}>
                      {runMeta.label}
                    </span>
                    <span
                      className={`text-[10px] font-mono font-medium px-1.5 py-0.5 rounded border ${runtimeBadgeClass}`}
                      title={`执行引擎：${run.runtimeId}`}
                    >
                      {run.runtimeId}
                    </span>
                    {run.modelUsed && (
                      <span
                        className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-violet-500/15 text-violet-300 border border-violet-500/30 [.theme-light_&]:bg-violet-50 [.theme-light_&]:text-violet-700 [.theme-light_&]:border-violet-200"
                        title={`使用模型：${run.modelUsed}`}
                      >
                        {run.modelUsed}
                      </span>
                    )}
                    {run.inputVersion && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-muted">
                        in:{run.inputVersion.slice(0, 12)}
                      </span>
                    )}
                    {run.retryOfRunId && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                        重试自 #{run.retryOfRunId.slice(0, 10)}
                      </span>
                    )}
                  </div>

                  {Boolean(run.promptReferences?.length) && (
                    <details className="text-[11px] text-fg-subtle">
                      <summary className="cursor-pointer">本次提示使用的技能与领域知识</summary>
                      <ul className="mt-1 space-y-1">
                        {run.promptReferences?.map((ref) => (
                          <li key={`${ref.kind}:${ref.id}`} title={ref.source} className="break-all">
                            {ref.id}{ref.version ? ` · v${ref.version}` : ''} · {
                              { included: '已注入', indexed: '仅索引', truncated: '已截断',
                                missing: '缺失', omitted: '未注入' }[ref.status]
                            }{ref.sentHash ? ` · ${ref.sentHash.slice(0, 10)}` : ''}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-mono text-fg-muted flex items-center gap-0.5 mr-0.5">
                      <DollarSign className="w-3 h-3 text-fg-muted" />
                      {run.costUsd == null ? '未知' : run.costUsd.toFixed(2)}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleToggleRunLog(run.id)}
                      className={`px-2 py-0.5 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                        isLogExpanded
                          ? 'bg-selected border-border-hover text-foreground'
                          : 'bg-card hover:bg-hover border-border text-fg-subtle hover:text-foreground'
                      }`}
                    >
                      <Terminal className="w-3 h-3" />
                      {isLogExpanded ? '收起日志' : '查看日志'}
                    </button>
                    {run.status === 'running' && canCancel && (
                      <button
                        type="button"
                        disabled={isCancellingThis}
                        onClick={() => void handleCancelRun(run.id)}
                        className="px-2 py-0.5 rounded-md bg-warning-surface hover:opacity-90 border border-warning-fg/30 text-warning-fg text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-45"
                      >
                        {isCancellingThis ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                        取消执行
                      </button>
                    )}
                    {run.status === 'failed' && canRetry && (
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => void handleRetryRun(run.id)}
                        className="px-2 py-0.5 rounded-md bg-danger-surface hover:opacity-90 border border-danger-fg/30 text-danger-fg text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-45"
                      >
                        {isRetryingThis ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                        重试
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 text-[10px] font-mono text-fg-muted flex-wrap">
                  <span>触发: {run.triggeredBy}</span>
                  <span>开始: {formatDateTime(run.startedAt)}</span>
                  {run.finishedAt && <span>结束: {formatDateTime(run.finishedAt)}</span>}
                  {duration && <span>耗时: {duration}</span>}
                  {run.artifactIds.length > 0 && (
                    <span className="text-success-fg">产出 {run.artifactIds.length} 项</span>
                  )}
                </div>

                {run.summary && <p className="text-xs text-fg-subtle leading-relaxed">{run.summary}</p>}

                {run.errorMessage && (
                  <div className="rounded-md bg-danger-surface border border-danger-fg/30 px-2.5 py-2 text-[11px] text-danger-fg flex items-start gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 text-danger-fg shrink-0 mt-0.5" />
                    <span className="break-words">{run.errorMessage}</span>
                  </div>
                )}

                {isLogExpanded && (
                  <div className="rounded-lg bg-surface border border-border overflow-hidden">
                    <div className="px-2.5 py-1.5 border-b border-border bg-surface-hover flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 text-[10px] font-mono text-fg-muted">
                        <Terminal className="w-3 h-3 text-info-fg shrink-0" />
                        <span className="truncate" title={logEntry?.logPath ?? run.logPath ?? undefined}>
                          {logEntry?.logPath ?? run.logPath ?? `run:${run.id}`}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={isLoadingLog}
                        onClick={() => void handleFetchRunLog(run.id)}
                        className="text-[10px] text-fg-subtle hover:text-foreground flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-45"
                      >
                        <RefreshCw className={`w-2.5 h-2.5 ${isLoadingLog ? 'animate-spin' : ''}`} />
                        刷新
                      </button>
                    </div>
                    {isLoadingLog && !logEntry ? (
                      <div className="p-3 text-[11px] font-mono text-fg-muted flex items-center gap-1.5">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        正在读取运行日志...
                      </div>
                    ) : (
                      <pre className="p-2.5 text-[11px] font-mono text-fg-subtle leading-relaxed whitespace-pre-wrap break-all max-h-60 overflow-y-auto">
                        {logEntry?.log?.trim() ? logEntry.log : '（暂无日志输出）'}
                      </pre>
                    )}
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
