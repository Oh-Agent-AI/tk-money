import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Users, X } from 'lucide-react'
import { AGENT_ROLES } from '@shared/contracts'
import type { GroupMember, ProjectGroup } from '@shared/team-contracts'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { AGENT_SESSION_RUNTIME_OPTIONS } from '../agent-session/runtime-options'

const field = 'block w-full mt-1 border border-border rounded-lg px-3 py-2 bg-input text-foreground'
const button = 'rounded-lg px-3 py-2 border border-border hover:bg-hover cursor-pointer disabled:opacity-50'
const primary = 'rounded-lg px-3 py-2 bg-blue-600 text-white hover:bg-blue-700 cursor-pointer disabled:opacity-50'

function identity(m: GroupMember) {
  return m.kind === 'user' ? '项目负责人' : m.kind === 'manager' ? '项目管家' : m.role
}

export function ProjectGroupInfo({ projectId, name, count }: { projectId: string; name: string; count: number }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const sequence = useRef(0)
  const [info, setInfo] = useState<ProjectGroup>()
  const [page, setPage] = useState<'group' | 'create' | GroupMember>('group')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const member = typeof page === 'object' ? page : null
  const title = info?.title ?? name + ' · 工作群'

  function navigate(next: typeof page) {
    setConfirming(false)
    setPage(next)
    setNotice('')
    setError('')
    dialog.current?.scrollTo(0, 0)
  }

  async function load() {
    const token = ++sequence.current
    try {
      const group = await window.ade.team.group({ projectId })
      if (token === sequence.current) setInfo(group)
    } catch (err) {
      if (token === sequence.current) setError(String(err))
    }
  }

  useEffect(() => {
    void load()
    return () => { sequence.current++ }
  }, [projectId])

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
    dialog.current?.close()
    const shell = useUiShellStore.getState()
    if (m.kind === 'manager') return shell.setMainView('chat')
    useUiShellStore.setState({
      mainView: 'agent-session', needsYouOpen: false, rightPanelExpanded: false,
      memberChat: { projectId, memberId: m.memberId, displayName: m.displayName, role: m.role, runtimeId: m.runtimeId }
    })
  }

  return <>
    <button type="button" className="flex items-center gap-2 min-w-0 max-w-full rounded-lg hover:bg-hover px-2 py-1 cursor-pointer"
      aria-label="群信息与设置" title={title} onClick={() => {
        navigate('group')
        setInfo(undefined)
        dialog.current?.showModal()
        void load()
      }}>
      <Users size={16} className="shrink-0 text-info-fg" />
      <strong className="truncate text-sm">{title}</strong>
      <span className="text-xs text-fg-muted shrink-0">成员 {count}</span>
      <ChevronRight size={14} className="shrink-0" />
    </button>
    <dialog ref={dialog} aria-label="项目群设置" onCancel={e => { if (busy) e.preventDefault() }}
      className="m-auto w-[460px] max-w-[94vw] max-h-[85vh] rounded-2xl bg-panel text-foreground text-sm border border-border shadow-xl backdrop:bg-black/40">
      <div className="sticky top-0 bg-panel border-b border-border px-5 py-3 flex items-center gap-2">
        {page !== 'group' && <button disabled={busy} aria-label="返回群信息" onClick={() => navigate('group')}><ChevronLeft size={18} /></button>}
        <strong>{page === 'group' ? '群信息与设置' : member ? '成员资料' : '创建 Agent'}</strong>
        <button className="ml-auto cursor-pointer" disabled={busy} aria-label="关闭群设置" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </div>
      <div className="p-5 space-y-4">
        {error && <p role="alert" className="text-danger-fg break-words">{error}</p>}
        {notice && <p role="status" className="text-info-fg">{notice}</p>}
        {!info && !error && <p>正在读取群信息…</p>}
        {info && page === 'group' && <>
          <form key={title + info.description} className="space-y-3" onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
            <label className="block">群名称<input className={field} name="title" required maxLength={80} defaultValue={title} /></label>
            <label className="block">群简介<textarea className={field} name="description" maxLength={500} defaultValue={info.description} placeholder="群目标、协作约定或常用说明" /></label>
            <button disabled={busy} className={button}>保存群资料</button>
          </form>
          <div className="flex items-center justify-between border-t border-border pt-4">
            <strong>群成员 · {info.members.filter(m => m.status === 'active').length} 人启用</strong>
            <button className={primary} disabled={busy} onClick={() => navigate('create')}>创建 Agent</button>
          </div>
          <div>{info.members.map(m => <button key={m.memberId} disabled={busy} onClick={() => navigate(m)}
            className="w-full flex items-center gap-3 text-left p-2 hover:bg-hover rounded-lg cursor-pointer">
            <span className="rounded-full bg-selected w-9 h-9 grid place-items-center shrink-0">{Array.from(m.displayName)[0]}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{m.displayName} · #{m.shortId}</span>
              <span className="block truncate text-xs text-fg-muted">{identity(m)} · {m.responsibility}</span>
            </span>
            {m.status === 'inactive' && <span>已停用</span>}<ChevronRight size={15}/>
          </button>)}</div>
        </>}
        {member && <div className="space-y-1 break-words">
          <strong>{member.displayName} · #{member.shortId}</strong>
          <p className="text-fg-muted">{identity(member)} · {member.status === 'active' ? '已启用' : '已停用'}</p>
          {member.kind === 'agent' && <p>引擎 {member.runtimeId} · 范围 {member.scope}</p>}
          {member.kind !== 'user' && member.status === 'active' && <button disabled={busy} className={primary} onClick={() => chat(member)}>发起会话</button>}
        </div>}
        {(page === 'create' || member?.kind === 'agent') && <form onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
          <fieldset disabled={busy || member?.status === 'inactive'} className="space-y-3">
            <label className="block">Agent 名字<input className={field} name="displayName" maxLength={80} required defaultValue={member?.displayName} /></label>
            {!member && <div className="grid grid-cols-2 gap-3">
              <label>角色<select name="role" className={field} defaultValue="research">{AGENT_ROLES.map(r => <option key={r}>{r}</option>)}</select></label>
              <label>会话引擎<select name="runtimeId" className={field}>{AGENT_SESSION_RUNTIME_OPTIONS.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
            </div>}
            <label className="block">介绍与职责<input name="responsibility" className={field} maxLength={120} defaultValue={member?.responsibility} /></label>
            <label className="block">身份提示词<textarea name="systemPrompt" className={field} rows={4} maxLength={4000} defaultValue={member?.systemPrompt} /></label>
            <p className="text-xs text-fg-muted">随成员交互会话发送给模型，不修改引擎系统权限。请勿填写密钥。</p>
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
    </dialog>
  </>
}
