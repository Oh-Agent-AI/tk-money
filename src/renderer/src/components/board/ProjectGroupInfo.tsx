import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { AGENT_ROLES } from '@shared/contracts'
import type { GroupMember } from '@shared/team-contracts'
import type { MemberProfileDraft } from '@shared/member-contracts'
import type { RuntimeProviderId } from '@shared/contracts'
import { useUiShellStore, type MemberChatTarget } from '@renderer/store/useUiShellStore'
import {
  useMemberDirectoryStore,
  useProjectMemberDirectory
} from '@renderer/store/useMemberDirectoryStore'
import { AGENT_SESSION_RUNTIME_OPTIONS } from '../agent-session/runtime-options'
import { MemberAvatar } from '../member/MemberAvatar'
import { MemberProfileFields } from '../member/MemberProfileFields'
import { MemberProfilePanel } from '../member/MemberProfilePanel'
import { computeGroupListScrollRestore } from './project-group-scroll'
import {
  MEMBER_PRESENCE_VIEW,
  extractMemberErrorMessage,
  memberKindLabel,
  memberRoleLabel,
  validateMemberProfileForm
} from '../member/member-profile-helpers'

const field = 'block w-full mt-1 border border-border rounded-lg px-3 py-2 bg-input text-foreground'
const button = 'rounded-lg px-3 py-2 border border-border hover:bg-hover cursor-pointer disabled:opacity-50'
const primary = 'rounded-lg px-3 py-2 bg-primary text-primary-fg hover:opacity-90 cursor-pointer disabled:opacity-50'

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

function GroupMetaForm({
  projectId,
  title,
  description,
  busy,
  onBusyChange,
  onNotice,
  onError
}: {
  projectId: string
  title: string
  description: string
  busy: boolean
  onBusyChange: (busy: boolean) => void
  onNotice: (text: string) => void
  onError: (text: string) => void
}) {
  const [titleDraft, setTitleDraft] = useState(title)
  const [descDraft, setDescDraft] = useState(description)

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    onBusyChange(true)
    onError('')
    try {
      await useMemberDirectoryStore.getState().saveGroupMeta({
        projectId,
        title: titleDraft.trim(),
        description: descDraft.trim()
      })
      onNotice('已保存')
    } catch (err) {
      onError(extractMemberErrorMessage(err))
    } finally {
      onBusyChange(false)
    }
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="rounded-xl border border-border bg-card p-3.5 space-y-3">
      <label className="block">
        群名称
        <input
          className={field}
          required
          maxLength={80}
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
        />
      </label>
      <label className="block">
        群简介
        <textarea
          className={field}
          maxLength={500}
          value={descDraft}
          placeholder="群目标、协作约定或常用说明"
          onChange={(e) => setDescDraft(e.target.value)}
        />
      </label>
      <button disabled={busy || !titleDraft.trim()} className={button}>
        保存群资料
      </button>
    </form>
  )
}

export function ProjectGroupPanel({
  projectId,
  target,
  view: controlledView,
  onSelectMember,
  onCreateAgent,
  onBack
}: {
  projectId: string
  target?: { memberId: string | null } | null
  view?: 'group' | 'create'
  onSelectMember?: (memberId: string) => void
  onCreateAgent?: () => void
  onBack?: () => void
}) {
  const { members, groupMeta, loading, error: directoryError } = useProjectMemberDirectory(projectId)
  const [localView, setLocalView] = useState<'group' | 'create'>('group')
  const currentView = controlledView ?? localView

  const [role, setRole] = useState('research')
  const [runtimeId, setRuntimeId] = useState<RuntimeProviderId>(
    AGENT_SESSION_RUNTIME_OPTIONS[0]?.id ?? 'cli_codex'
  )
  const [createDraft, setCreateDraft] = useState<MemberProfileDraft>({
    displayName: '',
    tagline: '',
    instructions: ''
  })
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const scrollRef = useRef<HTMLElement>(null)
  const restoreDoneRef = useRef(false)
  const pendingRestoreTopRef = useRef<number | null>(null)
  const restoringRef = useRef(false)

  useEffect(() => {
    restoreDoneRef.current = false
    const saved = useUiShellStore.getState().groupInspector
    pendingRestoreTopRef.current =
      saved && saved.projectId === projectId ? saved.groupListScrollTop ?? 0 : 0
  }, [projectId, target?.memberId, currentView])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || currentView !== 'group' || target?.memberId) return
    const decision = computeGroupListScrollRestore({
      savedTop: pendingRestoreTopRef.current,
      listItemCount: members.length,
      loading,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      alreadyRestored: restoreDoneRef.current
    })
    if (decision.appliedTop !== null) {
      restoringRef.current = true
      el.scrollTop = decision.appliedTop
      restoringRef.current = false
    }
    if (decision.done) {
      restoreDoneRef.current = true
      pendingRestoreTopRef.current = null
    }
  }, [projectId, currentView, target?.memberId, members.length, groupMeta?.title, groupMeta?.description, loading])

  if (target?.memberId) {
    return (
      <MemberProfilePanel
        projectId={projectId}
        memberId={target.memberId}
        onBack={
          onBack ??
          (() => {
            useUiShellStore.getState().backToGroupInfo()
          })
        }
      />
    )
  }

  const goBack = () => {
    setNotice('')
    setError('')
    if (onBack) onBack()
    else if (controlledView) useUiShellStore.getState().backToGroupInfo()
    else setLocalView('group')
  }

  const handleSelectMember = (memberId: string) => {
    if (scrollRef.current) {
      useUiShellStore.getState().setGroupInspectorScrollTop(scrollRef.current.scrollTop)
    }
    if (onSelectMember) {
      onSelectMember(memberId)
    } else {
      useUiShellStore.getState().openMemberInspector(projectId, memberId, { returnToGroup: true })
    }
  }

  const handleCreateClick = () => {
    setNotice('')
    setError('')
    if (onCreateAgent) onCreateAgent()
    else if (controlledView) useUiShellStore.getState().openGroupCreateAgent(projectId)
    else setLocalView('create')
  }

  async function handleCreateSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const validation = validateMemberProfileForm(createDraft)
    if (!validation.ok || !validation.result.ok) {
      setError(validation.firstError ?? '资料校验未通过')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await window.ade.team.inviteMember({
        projectId,
        displayName: validation.result.value.displayName,
        responsibility: validation.result.value.tagline,
        systemPrompt: validation.result.value.instructions,
        role,
        runtimeId,
        separateIdentity: true
      })
      await useMemberDirectoryStore.getState().refreshSummaries(projectId).catch(() => {})
      goBack()
      setNotice('Agent 已加入群，实际运行需引擎可用并通过授权检查')
    } catch (err) {
      setError(extractMemberErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const managerMember = members.find((m) => m.kind === 'manager') ?? null
  const executionMembers = members.filter((m) => m.kind !== 'manager')
  const activeCount = executionMembers.filter((m) => m.status === 'active').length
  const createValidation = validateMemberProfileForm(createDraft)

  return (
    <section
      ref={scrollRef}
      aria-label="项目群设置"
      onScroll={(e) => {
        if (restoringRef.current || (!restoreDoneRef.current && pendingRestoreTopRef.current !== null)) return
        if (currentView === 'group') {
          useUiShellStore.getState().setGroupInspectorScrollTop(e.currentTarget.scrollTop)
        }
      }}
      className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground text-xs select-text"
    >
      <div className="sticky top-0 z-10 bg-background border-b border-border px-4 py-2.5 flex items-center gap-2">
        {currentView !== 'group' && (
          <button type="button" disabled={busy} aria-label="返回群信息" onClick={goBack} className="rounded p-1 hover:bg-hover cursor-pointer">
            <ChevronLeft size={16} />
          </button>
        )}
        <strong>{currentView === 'group' ? '群信息与设置' : '创建 Agent'}</strong>
      </div>
      <div className="p-4 space-y-4">
        {(error || directoryError) && (
          <p role="alert" className="text-danger-fg break-words">
            {error || directoryError}
          </p>
        )}
        {notice && <p role="status" className="text-info-fg">{notice}</p>}

        {currentView === 'group' && (
          <>
            {groupMeta ? (
              <GroupMetaForm
                key={`${projectId}:${groupMeta.title}:${groupMeta.description}`}
                projectId={projectId}
                title={groupMeta.title}
                description={groupMeta.description}
                busy={busy}
                onBusyChange={setBusy}
                onNotice={setNotice}
                onError={setError}
              />
            ) : (
              <div className="rounded-xl border border-border bg-card p-3.5 flex items-center gap-2 text-xs text-fg-muted">
                {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                {loading ? '正在读取群信息…' : '群资料暂未加载，成员列表如下'}
              </div>
            )}

            {managerMember && (
              <button
                type="button"
                data-testid={`group-manager-row-${managerMember.memberId}`}
                title={`${managerMember.displayName} · 项目聊天主持者`}
                disabled={busy}
                onClick={() => handleSelectMember(managerMember.memberId)}
                className="w-full flex items-center gap-3 text-left p-2 hover:bg-hover rounded-lg cursor-pointer border border-border"
              >
                <MemberAvatar name={managerMember.displayName} kind={managerMember.kind} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{managerMember.displayName}</span>
                  <span className="block truncate text-xs text-fg-muted">
                    主持项目聊天 · {managerMember.role || 'coordinator'}
                  </span>
                </span>
                <ChevronRight size={15} />
              </button>
            )}

            <div className="flex items-center justify-between border-t border-border pt-4">
              <strong>执行成员 · {activeCount} 人启用</strong>
              <button className={primary} disabled={busy} onClick={handleCreateClick}>
                创建 Agent
              </button>
            </div>

            <div data-testid="group-member-list">
              {executionMembers.map((m) => (
                <button
                  key={m.memberId}
                  type="button"
                  data-testid={`group-member-row-${m.memberId}`}
                  title={`${m.displayName} · #${m.shortId} · ${memberKindLabel(m)}`}
                  disabled={busy}
                  onClick={() => handleSelectMember(m.memberId)}
                  className="w-full flex items-center gap-3 text-left p-2 hover:bg-hover rounded-lg cursor-pointer"
                >
                  <MemberAvatar name={m.displayName} kind={m.kind} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {m.displayName}{members.filter(item => item.displayName === m.displayName).length > 1 ? ` · #${m.shortId}` : ''}
                    </span>
                    <span className="block truncate text-xs text-fg-muted">
                      {memberKindLabel(m)} · {m.tagline}
                    </span>
                  </span>
                  {m.kind !== 'user' && (
                    <span className="inline-flex items-center gap-1 text-xs text-fg-muted shrink-0">
                      <span
                        aria-hidden="true"
                        className={`size-2 rounded-full ${MEMBER_PRESENCE_VIEW[m.presence].dot}`}
                      />
                      {MEMBER_PRESENCE_VIEW[m.presence].label}
                    </span>
                  )}
                  {m.status === 'inactive' && <span className="text-fg-muted">已停用</span>}
                  <ChevronRight size={15} />
                </button>
              ))}
              {members.length === 0 && loading && (
                <p className="p-2 text-fg-muted">正在同步成员目录…</p>
              )}
            </div>
          </>
        )}

        {currentView === 'create' && (
          <form onSubmit={(e) => void handleCreateSubmit(e)} className="rounded-xl border border-border bg-card p-3.5">
            <fieldset disabled={busy} className="space-y-3 border-0 p-0 m-0 min-w-0">
              <div className="grid grid-cols-2 gap-3">
                <label>
                  角色
                  <select value={role} onChange={(e) => setRole(e.target.value)} className={field}>
                    {AGENT_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {memberRoleLabel(r)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  会话引擎
                  <select
                    value={runtimeId}
                    onChange={(e) => setRuntimeId(e.target.value as RuntimeProviderId)}
                    className={field}
                  >
                    {AGENT_SESSION_RUNTIME_OPTIONS.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <MemberProfileFields
                kind="agent"
                draft={createDraft}
                onChange={setCreateDraft}
              />
              <p className="text-xs text-fg-muted">
                定向群聊、私聊和通用任务执行会使用这份指令。请勿填写密钥。
              </p>
              <div className="flex justify-between">
                <button disabled={busy || !createValidation.ok} className={primary}>
                  创建并加入群
                </button>
                <button type="button" className={button} onClick={() => setConfirmingCancel((v) => !v)}>
                  {confirmingCancel ? '继续填写' : '取消创建'}
                </button>
              </div>
            </fieldset>
          </form>
        )}
      </div>
    </section>
  )
}
