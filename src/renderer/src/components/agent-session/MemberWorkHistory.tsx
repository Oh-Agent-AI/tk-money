import { useEffect, useState } from 'react'
import type { MemberWorkView } from '@shared/chat/contracts'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { buildDirectPanelConversation, type DirectMemberTarget } from './direct-binding'
import { openMemberTaskOnBoard } from '../member/MemberWorkSection'

const labels: Record<MemberWorkView['status'], string> = {
  running: '执行中', queued: '排队中', succeeded: '已交付', failed: '未完成',
  cancelled: '已取消', uncertain: '结果待核实'
}
export function workStatusLabel(status: string): string {
  return labels[status as MemberWorkView['status']] ?? '待同步'
}

const activities = {
  user: '已收到指令', tool: '工具活动', plan: '更新计划', permission: '请求授权',
  text: '输出内容', error: '引擎报错', 'turn-end': '回合结束'
}

export function MemberWorkHistory({ target, focusId, onQuote }: {
  target: DirectMemberTarget
  focusId?: string
  onQuote: (text: string) => void
}) {
  const [replyError, setReplyError] = useState('')
  async function replyToManager(messageId: string) {
    const shell = useUiShellStore.getState()
    const current = shell.memberChat
    if (current?.projectId !== target.projectId || current.memberId !== target.memberId) return
    await useTeamStore.getState().openProject(target.projectId)
    if (useUiShellStore.getState().memberChat !== current) return
    const team = useTeamStore.getState()
    if (team.projectId !== target.projectId || !team.initialized) {
      setReplyError('项目聊天未就绪，请稍后重试')
      return
    }
    if (team.draft.trim() || team.replyToId || team.selectedMentionIds.length || team.taskId || team.sending) {
      setReplyError('项目聊天中有未完成的输入，请先返回处理')
      return
    }
    team.setReplyTo(messageId)
    shell.closeMemberFollowUp()
  }
  const [rows, setRows] = useState<MemberWorkView[]>([])
  const [limit, setLimit] = useState(10)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<string | null | undefined>(focusId)
  useEffect(() => {
    const conversation = buildDirectPanelConversation(target, null)!
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      let delay = 5000
      try {
        const page = await window.ade.conversation.read({
          conversation, options: { memberWork: { focusId, limit } }
        })
        if (disposed) return
        const work = page.memberWork ?? []
        setRows(work)
        setFailed(false)
        if (work.some((w) => w.status === 'running' || w.status === 'queued')) delay = 1500
      } catch {
        if (!disposed) setFailed(true)
      }
      if (!disposed) timer = setTimeout(refresh, delay)
    }
    void refresh()
    return () => { disposed = true; clearTimeout(timer) }
  }, [target, focusId, limit])

  const active = selected === undefined ? rows[0]?.id : selected
  if (!rows.length && !failed) return null
  return (
    <section data-testid="member-work-history" className="max-h-[42vh] shrink-0 overflow-y-auto border-b border-border bg-panel/50 px-4 py-2 text-xs">
      <div className="mx-auto max-w-3xl">
        <div className="mb-1 text-fg-muted">工作记录</div>
        {replyError && <p role="alert" className="text-warning-fg">{replyError}</p>}
        {failed && <p role="status">工作记录暂时无法同步，正在重试</p>}
        {rows.map((row) => (
          <div key={row.id} className="border-t border-border py-1.5">
            <button type="button" aria-expanded={active === row.id}
              className="flex w-full cursor-pointer items-center gap-2 text-left hover:text-info-fg"
              onClick={() => setSelected(active === row.id ? null : row.id)}>
              <span className="shrink-0 text-info-fg">{workStatusLabel(row.status)}</span>
              <span className="flex-1 truncate">{row.title}</span>
              <time className="text-fg-muted">{new Date(row.updatedAt).toLocaleString()}</time>
              <span>{active === row.id ? '收起' : '展开'}</span>
            </button>
            {active === row.id && (
              <div className="space-y-2 py-2 leading-relaxed whitespace-pre-wrap break-words">
                <div className="text-fg-subtle">{row.instruction}</div>
                {row.activity.map((event) => (
                  <div key={event.type} className="text-fg-muted">{new Date(event.at).toLocaleTimeString()} · {activities[event.type]}</div>
                ))}
                {row.blocker && <div className="text-warning-fg">{row.blocker}</div>}
                {row.result && <div data-testid="member-work-result" data-work-turn-id={row.id}>{row.result}</div>}
                <div className="flex gap-3 text-info-fg">
                  {row.delegationMessageId && (
                    <button type="button" data-testid="work-reply-manager" className="cursor-pointer hover:underline"
                      onClick={() => void replyToManager(row.delegationMessageId!)}>
                      回项目群向管家补充要求
                    </button>
                  )}
                  {row.taskId && <button type="button" className="cursor-pointer hover:underline"
                    onClick={() => openMemberTaskOnBoard(target.projectId, row.taskId!)}>查看任务</button>}
                  <button type="button" className="cursor-pointer hover:underline"
                    onClick={() => onQuote([`关于「${row.title}」`, row.instruction, row.result || row.blocker].filter(Boolean).join('\n') + '\n')}>
                    引用到输入框
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
        {rows.length === limit && limit < 200 && <button type="button" className="cursor-pointer text-info-fg" onClick={() => setLimit(limit + 10)}>查看更多记录</button>}
      </div>
    </section>
  )
}
