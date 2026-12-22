import { TEAM_AGENT_PROFILE_LIMITS } from '@shared/team-contracts'
import { AgentProfileFields } from '../bot/AgentProfileFields'
import { firstProfileValidationError, validateBotProfileDraft } from '../bot/bot-profile-helpers'
import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { AGENT_ROLES } from '@shared/contracts'
import type { GroupMember, ProjectGroup, TeamMemberPresence } from '@shared/team-contracts'
import { TEAM_SYNC_POLL_MS, useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore, type MemberChatTarget } from '@renderer/store/useUiShellStore'
import { AGENT_SESSION_RUNTIME_OPTIONS } from '../agent-session/runtime-options'

const field = 'block w-full mt-1 border border-border rounded-lg px-3 py-2 bg-input text-foreground'
const button = 'rounded-lg px-3 py-2 border border-border hover:bg-hover cursor-pointer disabled:opacity-50'
const primary = 'rounded-lg px-3 py-2 bg-primary text-primary-fg hover:opacity-90 cursor-pointer disabled:opacity-50'

function identity(m: GroupMember) {
  return m.kind === 'user' ? '项目负责人' : m.kind === 'manager' ? '项目管家' : m.role
}

const presenceView: Record<TeamMemberPresence, { label: string; dot: string }> = {
  online: { label: '在线', dot: 'bg-emerald-500' },
  busy: { label: '忙碌', dot: 'bg-blue-500' },
  blocked: { label: '阻塞', dot: 'bg-amber-500' },
  offline: { label: '离线', dot: 'bg-fg-muted' }
}

function MemberPresence({ status }: { status: TeamMemberPresence }) {
  const { label, dot } = presenceView[status]
  return <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
    <span aria-hidden="true" className={`size-2 rounded-full ${dot}`} />
    {label}
  </span>
}

function MemberProfileFields({ member }: { member: GroupMember | null }) {
  const [draft, setDraft] = useState({
    name: member?.displayName ?? '',
    tagline: member?.responsibility ?? '',
    instructions: member?.systemPrompt ?? ''
  })
  const validation = validateBotProfileDraft(draft, TEAM_AGENT_PROFILE_LIMITS)
  return <AgentProfileFields
    draft={draft}
    onChange={setDraft}
    validation={validation}
    limits={TEAM_AGENT_PROFILE_LIMITS}
    taglineLabel="介绍与职责"
    instructionsLabel="身份提示词"
  />
}

export function groupMemberChatAction(
  projectId: string,
  member: Pick<GroupMember, 'kind' | 'memberId' | 'displayName' | 'role' | 'runtimeId'>
):
  | { kind: 'bot_chat' }
  | { kind: 'agent_direct'; target: MemberChatTarget }
  | null {
  if (member.kind === 'manager') return { kind: 'bot_chat' }
  if (member.kind !== 'agent') return null
  return {
    kind: 'agent_direct',
    target: {
      projectId,
      memberId: member.memberId,
      displayName: member.displayName,
      role: member.role,
      runtimeId: member.runtimeId
    }
  }
}

export function ProjectGroupPanel({ projectId, target }: {
  projectId: string
  target: { memberId: string | null } | null
}) {
  const memberId = target?.memberId
  const content = useRef<HTMLDivElement>(null)
  const sequence = useRef(0)
  const [info, setInfo] = useState<ProjectGroup>()
  const [page, setPage] = useState<'group' | 'create' | 'loading-member' | GroupMember>('group')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const member = typeof page === 'object'
    ? info?.members.find(m => m.memberId === page.memberId) ?? page
    : null

  function navigate(next: typeof page) {
    setConfirming(false)
    setPage(next)
    setNotice('')
    setError('')
    content.current?.scrollTo(0, 0)
  }

  async function load(memberId?: string) {
    const token = ++sequence.current
    try {
      const group = await window.ade.team.group({ projectId })
      if (token !== sequence.current) return
      setInfo(group)
      if (memberId) {
        const selected = group.members.find(m => m.memberId === memberId)
        if (selected) navigate(selected)
        else setError('该成员已不存在')
      }
    } catch (err) {
      if (token === sequence.current) setError(String(err))
    }
  }

  useEffect(() => {
    navigate(memberId ? 'loading-member' : 'group')
    void load(memberId ?? undefined)
    return () => { sequence.current++ }
  }, [projectId, target])

  useEffect(() => {
    if (busy) return
    let active = true
    let inFlight = false
    const timer = window.setInterval(async () => {
      if (inFlight) return
      inFlight = true
      const token = sequence.current
      try {
        const snapshot = await window.ade.team.group({ projectId })
        if (!active || token !== sequence.current) return
        const current = new Map(snapshot.members.map(m => [m.memberId, m]))
        setInfo(previous => previous && ({
          ...previous,
          members: previous.members.map(m => {
            const next = current.get(m.memberId)
            return next ? { ...m, presence: next.presence, status: next.status } : m
          })
        }))
      } catch {
        // A polling failure leaves the last snapshot visible.
      } finally {
        inFlight = false
      }
    }, TEAM_SYNC_POLL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [busy, projectId])

  async function save(data: FormData, deactivate = false) {
    const value = (key: string) => String(data.get(key) ?? '').trim()
    setBusy(true)
    setError('')
    setNotice('')
    sequence.current++
    try {
      let next: ProjectGroup
      let message = '已保存'
      if (page === 'group') {
        next = await window.ade.team.editGroup({
          projectId, kind: 'group', title: value('title'), description: value('description')
        })
      } else if (deactivate && member) {
        const result = await window.ade.team.deactivateMember({
          projectId, memberId: member.memberId, strategy: 'wait', reason: '项目负责人从群设置停用'
        })
        message = result.outcome === 'waiting' ? '尚有在途工作，成员仍启用。请在工作结束后再次停用。' : '已停用，历史消息保留'
        next = await window.ade.team.group({ projectId })
      } else {
        const profile = {
          projectId, displayName: value('displayName'), responsibility: value('responsibility'),
          systemPrompt: value('systemPrompt')
        }
        const validation = firstProfileValidationError(validateBotProfileDraft({
          name: profile.displayName, tagline: profile.responsibility, instructions: profile.systemPrompt
        }, TEAM_AGENT_PROFILE_LIMITS))
        if (validation) {
          setError(validation)
          return
        }
        if (member) {
          next = await window.ade.team.editGroup({ ...profile, kind: 'agent', memberId: member.memberId })
        } else {
          await window.ade.team.inviteMember({
            ...profile, role: value('role'), runtimeId: value('runtimeId'), separateIdentity: true
          })
          message = 'Agent 已加入群，实际运行需引擎可用并通过授权检查'
          next = await window.ade.team.group({ projectId })
        }
      }
      setInfo(next)
      if (useTeamStore.getState().projectId === projectId) {
        useTeamStore.setState({ groupTitle: next.title })
      }
      navigate('group')
      setNotice(message)
      if (useTeamStore.getState().projectId === projectId) await useTeamStore.getState().refresh()
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  function chat(m: GroupMember) {
    const action = groupMemberChatAction(projectId, m)
    if (!action) return
    const shell = useUiShellStore.getState()
    shell.closeRightPanel()
    if (action.kind === 'bot_chat') {
      shell.setMainView('chat')
      return
    }
    shell.openMemberChat(action.target)
  }

  return (
    <section
      ref={content}
      aria-label="项目群设置"
      className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground text-xs select-text"
    >
      <div className="sticky top-0 z-10 bg-background border-b border-border px-4 py-2.5 flex items-center gap-2">
        {page !== 'group' && (
          <button type="button" disabled={busy} aria-label="返回群信息"
            className="rounded p-1 hover:bg-hover cursor-pointer"
            onClick={() => navigate('group')}
          >
            <ChevronLeft size={16} />
          </button>
        )}
        <strong>{page === 'group' ? '群信息与设置' : page === 'create' ? '创建 Agent' : '成员资料'}</strong>
      </div>
      <div className="p-4 space-y-4">
        {error && <p role="alert" className="text-danger-fg break-words">{error}</p>}
        {notice && <p role="status" className="text-info-fg">{notice}</p>}
        {(!info || page === 'loading-member') && !error && <p>正在读取资料…</p>}
        {info && page === 'group' && <>
          <form key={info.title + info.description} className="rounded-xl border border-border bg-card p-3.5 space-y-3" onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
            <label className="block">群名称<input className={field} name="title" required maxLength={80} defaultValue={info.title} /></label>
            <label className="block">群简介<textarea className={field} name="description" maxLength={500} defaultValue={info.description} placeholder="群目标、协作约定或常用说明" /></label>
            <button disabled={busy} className={button}>保存群资料</button>
          </form>
          <div className="flex items-center justify-between border-t border-border pt-4">
            <strong>群成员 · {info.members.filter(m => m.status === 'active').length} 人启用</strong>
            <button className={primary} disabled={busy} onClick={() => navigate('create')}>创建 Agent</button>
          </div>
          <div>{info.members.map(m => <button key={m.memberId} disabled={busy} onClick={() => {
            if (m.kind === 'manager') useUiShellStore.getState().openRightPanel('bot')
            else navigate(m)
          }}
            className="w-full flex items-center gap-3 text-left p-2 hover:bg-hover rounded-lg cursor-pointer">
            <span className="rounded-full bg-selected w-9 h-9 grid place-items-center shrink-0">{Array.from(m.displayName)[0]}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{m.displayName} · #{m.shortId}</span>
              <span className="block truncate text-xs text-fg-muted">{identity(m)} · {m.responsibility}</span>
            </span>
            {m.kind !== 'user' && <MemberPresence status={m.presence} />}
            {m.status === 'inactive' && <span>已停用</span>}<ChevronRight size={15}/>
          </button>)}</div>
        </>}
        {member && <div className="rounded-xl border border-border bg-card p-3.5 space-y-2 break-words">
          <strong>{member.displayName} · #{member.shortId}</strong>
          <p className="text-fg-muted">{identity(member)} · {member.status === 'active' ? '已启用' : '已停用'}</p>
          {member.kind !== 'user' && <MemberPresence status={member.presence} />}
          {member.kind === 'agent' && <p>引擎 {member.runtimeId} · 范围 {member.scope}</p>}
          {member.kind !== 'user' && member.status === 'active' && <button disabled={busy} className={primary} onClick={() => chat(member)}>发起会话</button>}
        </div>}
        {(page === 'create' || member?.kind === 'agent') && <form className="rounded-xl border border-border bg-card p-3.5" onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
          <fieldset disabled={busy || member?.status === 'inactive'} className="space-y-3">
            {!member && <div className="grid grid-cols-2 gap-3">
              <label>角色<select name="role" className={field} defaultValue="research">{AGENT_ROLES.map(r => <option key={r}>{r}</option>)}</select></label>
              <label>会话引擎<select name="runtimeId" className={field}>{AGENT_SESSION_RUNTIME_OPTIONS.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
            </div>}
            <MemberProfileFields key={member?.memberId ?? 'create'} member={member} />
            <p className="text-xs text-fg-muted">定向群聊、私聊和通用任务执行会使用这份指令。请勿填写密钥。</p>
            {member?.status !== 'inactive' && <div className="flex justify-between">
              <button className={primary}>{member ? '保存成员资料' : '创建并加入群'}</button>
              {member && <button type="button" className={button} onClick={() => setConfirming(!confirming)}>
                {confirming ? '取消停用' : '停用成员'}
              </button>}
            </div>}
            {confirming && <div className="space-y-2 text-xs">
              <p>停用后无法再向该成员发消息。保留历史消息和在途工作。</p>
              <button type="button" className={button} onClick={() => void save(new FormData(), true)}>确认停用</button>
            </div>}
          </fieldset>
        </form>}
      </div>
    </section>
  )
}
