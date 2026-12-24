import { useEffect, useState } from 'react'
import type { AgentSessionSummary } from '@shared/contracts'
import type {
  SessionAssociationMode,
  SessionAssociationReadView,
  SessionAssociationView
} from '@shared/session-associations'

export function SessionAssociationsSection({ projectId }: { projectId: string }) {
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [associations, setAssociations] = useState<SessionAssociationView[]>([])
  const [sessionId, setSessionId] = useState('')
  const [mode, setMode] = useState<SessionAssociationMode>('summary')
  const [opened, setOpened] = useState<SessionAssociationReadView | null>(null)
  const [exported, setExported] = useState('')
  const [error, setError] = useState<string | null>(null)

  const reload = async (): Promise<void> => {
    const api = window.ade?.agentSession
    if (!api) return
    try {
      const [list, summaries] = await Promise.all([
        api.listAssociations(projectId),
        api.summaries(projectId, 'panel')
      ])
      setAssociations(list)
      setSessions(summaries)
      setSessionId((current) => current || summaries[0]?.id || '')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    void reload()
    const timer = window.setInterval(() => void reload(), 4000)
    return () => window.clearInterval(timer)
  }, [projectId])

  const associationStamp = associations.map((item) => item.id).join(',')
  useEffect(() => {
    setExported('')
    setOpened(null)
  }, [associationStamp])

  const create = async (): Promise<void> => {
    if (!sessionId) return
    try {
      await window.ade.agentSession.createAssociation({ projectId, sessionId, mode })
      setExported('')
      setOpened(null)
      setError(null)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const revoke = async (id: string): Promise<void> => {
    try {
      await window.ade.agentSession.revokeAssociation(projectId, id)
      setExported('')
      if (opened?.id === id) setOpened(null)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const open = async (id: string): Promise<void> => {
    try {
      setOpened(await window.ade.agentSession.readAssociation(projectId, id))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const exportMarkdown = async (): Promise<void> => {
    try {
      setExported(await window.ade.agentSession.exportAssociations(projectId))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <section data-testid="member-session-associations" className="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
      <div className="text-xs font-semibold text-foreground">关联到项目聊天</div>
      <p className="text-[11px] text-fg-muted">
        只读关联 Agent 会话，供项目聊天参考。关联不会授予执行权限，撤销后立即不再读取、注入或导出。
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="选择 Agent 会话"
          value={sessionId}
          onChange={(event) => setSessionId(event.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 py-1.5 text-[11px]"
        >
          {sessions.length === 0 && <option value="">暂无 Agent 会话</option>}
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>{session.title || session.id}</option>
          ))}
        </select>
        <select
          aria-label="关联方式"
          value={mode}
          onChange={(event) => setMode(event.target.value as SessionAssociationMode)}
          className="rounded-lg border border-border bg-surface px-2 py-1.5 text-[11px]"
        >
          <option value="summary">摘要 summary</option>
          <option value="read_only">只读 read_only</option>
        </select>
        <button
          type="button"
          data-testid="session-association-create"
          disabled={!sessionId}
          onClick={() => void create()}
          className="rounded-lg border border-border px-2 py-1.5 text-[11px] cursor-pointer disabled:opacity-50"
        >
          关联
        </button>
      </div>
      {associations.length > 0 && (
        <button type="button" onClick={() => void exportMarkdown()} className="text-[11px] underline cursor-pointer">
          导出当前只读关联
        </button>
      )}
      {exported && (
        <pre data-testid="session-association-export" className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2 text-[11px]">
          {exported}
        </pre>
      )}
      {error && <p role="alert" className="text-[11px] text-danger-fg">{error}</p>}
      {associations.length > 0 && (
        <ul className="space-y-1.5">
          {associations.map((item) => (
            <li key={item.id} className="rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{item.memberName} · {item.sessionTitle}</span>
                <span className="text-fg-muted">{item.mode}</span>
                <button type="button" onClick={() => void open(item.id)} className="underline cursor-pointer">查看</button>
                <button type="button" onClick={() => void revoke(item.id)} className="text-danger-fg underline cursor-pointer">撤销</button>
              </div>
              {opened?.id === item.id && (
                <div className="mt-2 space-y-1 text-fg-subtle">
                  {opened.events.length > 0
                    ? opened.events.map((event) => (
                        <p key={event.seq} className="whitespace-pre-wrap break-words">
                          {event.role === 'user' ? '用户' : 'Agent'}：{event.text}
                        </p>
                      ))
                    : <p className="whitespace-pre-wrap break-words">{opened.summary || '暂无内容'}</p>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
