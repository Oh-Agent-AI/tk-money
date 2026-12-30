import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowRight, Clock, History, RefreshCw } from 'lucide-react'
import type { AuditLog, Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { AUDIT_DECISION_META, formatCompactJson, formatDateTime } from './meta'

export function ActivityHistory({ task, projectId }: { task: Task; projectId: string | null }) {
  const auditLogs = useAdeStore((s) => s.auditLogs)
  const refreshAudit = useAdeStore((s) => s.refreshAudit)
  const [taskAuditLogs, setTaskAuditLogs] = useState<AuditLog[]>([])
  const [loading, setLoading] = useState(false)

  const fetchTaskActivity = useCallback(async () => {
    setLoading(true)
    try {
      const list = await window.ade.audit.list(projectId ?? undefined, 50, task.id)
      setTaskAuditLogs(list)
    } catch {
      // Fallback to store auditLogs filtering in the memo below
    } finally {
      setLoading(false)
    }
  }, [projectId, task.id])

  useEffect(() => {
    void fetchTaskActivity()
  }, [fetchTaskActivity])

  // Merge IPC-fetched task audit logs with store-level task-filtered auditLogs
  const mergedActivity = useMemo(() => {
    const byId = new Map<string, AuditLog>()
    for (const item of taskAuditLogs) {
      if (item.taskId === task.id) byId.set(item.id, item)
    }
    for (const item of auditLogs) {
      if (item.taskId === task.id && !byId.has(item.id)) {
        byId.set(item.id, item)
      }
    }
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }, [taskAuditLogs, auditLogs, task.id])

  return (
    <div className="rounded-xl bg-card border border-border p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <History className="w-3.5 h-3.5 text-fg-subtle" />
          活动历史 ({mergedActivity.length})
        </h4>
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            void refreshAudit()
            void fetchTaskActivity()
          }}
          className="text-[11px] text-fg-subtle hover:text-foreground flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {mergedActivity.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-fg-muted">
          {loading ? '正在加载任务活动历史...' : '暂无任务级活动记录'}
        </div>
      ) : (
        <div className="space-y-2">
          {mergedActivity.map((log) => {
            const decisionBadge = AUDIT_DECISION_META[log.decision]
            const beforeStr = formatCompactJson(log.beforeJson)
            const afterStr = formatCompactJson(log.afterJson)
            const hasDiff = Boolean(beforeStr || afterStr)

            return (
              <div key={log.id} className="rounded-lg bg-surface border border-border p-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                      {log.eventType || log.action}
                    </span>
                    {log.action && log.action !== log.eventType && (
                      <span className="text-xs font-medium text-foreground truncate">{log.action}</span>
                    )}
                  </div>
                  <span
                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 ${decisionBadge.className}`}
                  >
                    {decisionBadge.label}
                  </span>
                </div>

                {log.reason && (
                  <p className="text-[11px] text-fg-subtle leading-relaxed break-words">{log.reason}</p>
                )}

                {hasDiff && (
                  <div className="rounded bg-surface border border-border px-2 py-1 text-[10px] font-mono text-fg-muted flex items-center gap-1.5 flex-wrap break-all">
                    <span className="text-fg-muted">{beforeStr || '∅'}</span>
                    <ArrowRight className="w-3 h-3 text-fg-subtle shrink-0" />
                    <span className="text-foreground">{afterStr || '∅'}</span>
                  </div>
                )}

                <div className="flex items-center justify-between text-[10px] text-fg-muted font-mono">
                  <span>actor: {log.actor}</span>
                  <span className="flex items-center gap-1">
                    <Clock className="w-2.5 h-2.5" />
                    {formatDateTime(log.createdAt)}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
