import { useEffect, useState } from 'react'
import {
  Check,
  ChevronLeft,
  CircleAlert,
  Loader2,
  MessageSquare,
  RefreshCw,
  Save,
  Sparkles
} from 'lucide-react'
import type {
  MemberProfileDraft,
  MemberProfileDetail,
  MemberRuntimePreference
} from '@shared/member-contracts'
import {
  formatDirectoryError,
  MEMBER_DIRECTORY_POLL_MS,
  memberDetailKey,
  pickNewerDetail,
  useMemberDirectoryStore,
  useProjectMemberDirectory
} from '@renderer/store/useMemberDirectoryStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  directConversationId,
  useConversationQuoteStore
} from '@renderer/store/conversation-quote'
import { MemberAvatar } from './MemberAvatar'
import { MemberCapabilitySections } from './MemberCapabilitySections'
import { MemberProfileFields } from './MemberProfileFields'
import { MemberRuntimeSection } from './MemberRuntimeSection'
import { SessionAssociationsSection } from './SessionAssociationsSection'
import { MemberWorkSection } from './MemberWorkSection'
import {
  MEMBER_PRESENCE_VIEW,
  canSaveMemberChanges,
  draftFromDetail,
  isMemberDraftDirty,
  isRuntimeDraftDirty,
  memberKindLabel,
  memberProfileChatAction,
  memberProfileContentEqual,
  memberTemplatesForKind,
  runtimeDraftFromDetail,
  saveMemberChanges,
  validateMemberProfileForm,
  applyMemberTemplate
} from './member-profile-helpers'

export function MemberSaveBar({
  dirty,
  saving,
  canEdit,
  error,
  conflict,
  notice,
  validationError,
  onSave,
  onReloadLatest
}: {
  dirty: boolean
  saving: boolean
  canEdit: boolean
  error: string | null
  conflict?: boolean
  notice?: string | null
  validationError?: string | null
  onSave: () => void
  onReloadLatest?: () => void
}) {
  const canClick = canEdit && dirty && !saving && !validationError && !conflict
  return (
    <div
      className="sticky bottom-0 z-10 rounded-xl border border-border bg-card/95 backdrop-blur px-3.5 py-3 space-y-2 shadow-lg"
      data-testid="member-save-bar"
    >
      {error && (
        <div role="alert" className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {conflict && onReloadLatest && (
        <button
          type="button"
          data-testid="member-reload-latest"
          onClick={onReloadLatest}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface hover:bg-hover px-2.5 py-1 text-[11px] text-foreground cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新最新资料（放弃本地未保存草稿）
        </button>
      )}
      {!conflict && validationError && dirty && (
        <div className="text-[11px] text-danger-fg">{validationError}</div>
      )}
      {notice && !error && (
        <div className="text-[11px] text-success-fg flex items-center gap-1.5">
          <Check className="w-3.5 h-3.5" />
          <span>{notice}</span>
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-fg-muted">
          {!canEdit ? '当前资料为只读' : dirty ? '有未保存更改' : '已与已保存资料同步'}
        </span>
        <button
          type="button"
          data-testid="member-save-button"
          disabled={!canClick}
          onClick={onSave}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
            canClick
              ? 'bg-primary hover:opacity-90 text-primary-fg'
              : 'bg-surface border border-border text-fg-muted'
          }`}
        >
          {saving ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Save className="w-3.5 h-3.5" />
          )}
          {saving ? '保存中…' : '保存更改'}
        </button>
      </div>
    </div>
  )
}

export function MemberProfileHeader({
  detail,
  draftName,
  onBack,
  onChat
}: {
  detail: MemberProfileDetail
  draftName?: string
  onBack?: () => void
  onChat?: () => void
}) {
  const presence = MEMBER_PRESENCE_VIEW[detail.presence] ?? MEMBER_PRESENCE_VIEW.offline
  const chatAction = memberProfileChatAction(detail.projectId, detail)
  return (
    <div className="space-y-3">
      <div className="sticky top-0 z-10 -mx-4 -mt-4 px-4 py-2.5 bg-background/95 backdrop-blur border-b border-border flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <button
              type="button"
              data-testid="member-profile-back"
              aria-label="返回群信息"
              onClick={onBack}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-xs text-foreground hover:bg-hover cursor-pointer shrink-0"
            >
              <ChevronLeft className="w-4 h-4" />
              返回
            </button>
          )}
          <strong className="text-xs text-foreground truncate">成员资料</strong>
        </div>
        {chatAction && onChat && (
          <button
            type="button"
            data-testid="member-chat-action"
            onClick={onChat}
            className="inline-flex items-center gap-1 rounded-lg bg-primary text-primary-fg px-2.5 py-1 text-[11px] font-medium hover:opacity-90 cursor-pointer shrink-0"
          >
            <MessageSquare className="w-3 h-3" />
            {detail.kind === 'manager' ? '打开项目聊天' : '发消息'}
          </button>
        )}
      </div>

      <div className="flex items-start gap-3">
        <MemberAvatar
          name={draftName ?? detail.displayName}
          kind={detail.kind}
          presence={detail.presence}
          size="lg"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span
              className="px-1.5 py-0.5 rounded border border-border bg-surface text-[11px] text-fg-subtle"
              title={`短标识 #${detail.shortId} · 角色标识：${detail.role || '—'}`}
            >
              {memberKindLabel(detail)}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-fg-muted">
              <span className={`size-2 rounded-full ${presence.dot}`} aria-hidden="true" />
              {presence.label}
            </span>
            {detail.status === 'inactive' && (
              <span className="text-[11px] text-danger-fg font-medium">已停用</span>
            )}
          </div>
          <p className="text-[11px] text-fg-muted truncate" title={detail.tagline || undefined}>
            {detail.tagline || `短标识 #${detail.shortId}`}
          </p>
        </div>
      </div>
    </div>
  )
}

function MemberProfileEditor({
  initialDetail,
  section,
  onBack
}: {
  initialDetail: MemberProfileDetail
  section?: string | null
  onBack?: () => void
}) {
  const [detail, setDetail] = useState<MemberProfileDetail>(initialDetail)
  const [draft, setDraft] = useState<MemberProfileDraft>(() => draftFromDetail(initialDetail))
  const [runtimeDraft, setRuntimeDraft] = useState<MemberRuntimePreference>(() =>
    runtimeDraftFromDetail(initialDetail)
  )
  const [armedTemplateId, setArmedTemplateId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!armedTemplateId) return
    const timer = window.setTimeout(() => setArmedTemplateId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [armedTemplateId])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 3000)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    if (!section || typeof document === 'undefined') return
    const el = document.getElementById(`member-section-${section}`)
    el?.scrollIntoView?.({ block: 'start' })
  }, [section])

  const profileDirty = isMemberDraftDirty(draft, draftFromDetail(detail))
  const runtimeDirty =
    detail.kind !== 'user' &&
    isRuntimeDraftDirty(runtimeDraft, runtimeDraftFromDetail(detail))
  const dirty = profileDirty || runtimeDirty

  useEffect(() => {
    const revisionAdvanced = initialDetail.profileRevision > detail.profileRevision
    const contentChanged = !memberProfileContentEqual(initialDetail, detail)
    if (!revisionAdvanced && !contentChanged) return
    if (dirty) {
      setConflict(true)
      setError(
        detail.kind === 'manager'
          ? 'Manager 配置已在其他位置修改，请刷新最新资料'
          : '成员资料已在其他位置修改，请刷新最新资料'
      )
      return
    }
    setDetail(initialDetail)
    setDraft(draftFromDetail(initialDetail))
    setRuntimeDraft(runtimeDraftFromDetail(initialDetail))
    setConflict(false)
  }, [detail.kind, dirty, detail.profileRevision, initialDetail])
  const validation = validateMemberProfileForm(draft)
  const busy = saving || reloading

  const handleTemplateClick = (template: { id: string; label: string; tagline: string; instructions: string }) => {
    const next = applyMemberTemplate(draft, template, armedTemplateId)
    setDraft(next.draft)
    setArmedTemplateId(next.nextArmedId)
  }

  const handleSave = async (): Promise<void> => {
    if (saving || !canSaveMemberChanges(detail, profileDirty, runtimeDirty)) return
    if (profileDirty && !validation.ok) return
    setSaving(true)
    setError(null)
    try {
      const result = await saveMemberChanges({ detail, draft, runtimeDraft })
      if (result.ok) {
        setDetail(result.detail)
        setDraft(draftFromDetail(result.detail))
        setRuntimeDraft(runtimeDraftFromDetail(result.detail))
        setConflict(false)
        setNotice('资料与运行偏好已保存')
      } else {
        setConflict(result.conflict)
        setError(result.message)
      }
    } finally {
      setSaving(false)
    }
  }

  const refreshDetail = async (): Promise<void> => {
    const next = await useMemberDirectoryStore
      .getState()
      .loadDetail(detail.projectId, detail.memberId, { force: true })
    if (next) {
      setDetail(next)
      setDraft(draftFromDetail(next))
      setRuntimeDraft(runtimeDraftFromDetail(next))
      setConflict(false)
      setError(null)
    } else {
      setError('未找到该成员，可能已被移除')
    }
  }

  const handleReloadLatest = async (): Promise<void> => {
    if (reloading) return
    setReloading(true)
    try {
      await refreshDetail()
    } catch (err) {
      setError(formatDirectoryError(err))
    } finally {
      setReloading(false)
    }
  }

  const handleChat = (): void => {
    const action = memberProfileChatAction(
      detail.projectId,
      detail,
      runtimeDraft.runtimeId ?? detail.runtimePreference?.runtimeId
    )
    if (!action) return
    const shell = useUiShellStore.getState()
    if (action.kind === 'bot_chat') {
      useConversationQuoteStore
        .getState()
        .clear(directConversationId(detail.projectId, detail.memberId))
      shell.setMainView('project-team')
    } else {
      shell.openMemberChat(action.target)
    }
  }

  const templates = memberTemplatesForKind(detail.kind)
  const canEditProfile = detail.capabilities.canEditProfile && detail.status === 'active'
  const canChangeRuntime = detail.capabilities.canChangeRuntime && detail.status === 'active'

  return (
    <div className="p-4 space-y-4" data-testid="member-profile-editor">
      <MemberProfileHeader
        detail={detail}
        draftName={draft.displayName}
        onBack={onBack}
        onChat={handleChat}
      />

      <section
        id="member-section-identity"
        data-testid="member-section-identity"
        className={`rounded-xl border bg-card p-3.5 space-y-2.5 ${
          section === 'identity' ? 'border-primary' : 'border-border'
        }`}
      >
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold text-foreground">成员身份</div>
          <span className="text-[11px] text-fg-muted" title={`角色标识：${detail.role || '—'}`}>
            角色：{memberKindLabel(detail)}
          </span>
        </div>
        <MemberProfileFields
          kind={detail.kind}
          draft={draft}
          onChange={setDraft}
          fields={['displayName']}
          disabled={busy}
          canEditProfile={canEditProfile}
          validation={validation.errors}
        />
      </section>

      {detail.kind !== 'user' && (
        <section
          id="member-section-work-style"
          data-testid="member-section-profile"
          className={`rounded-xl border bg-card p-3.5 space-y-3 ${
            section === 'profile' || section === 'work-style' ? 'border-primary' : 'border-border'
          }`}
        >
          <div className="text-xs font-semibold text-foreground">工作方式</div>
          <MemberProfileFields
            kind={detail.kind}
            draft={draft}
            onChange={setDraft}
            fields={['tagline', 'instructions']}
            disabled={busy}
            canEditProfile={canEditProfile}
            canEditInstructions={detail.capabilities.canEditInstructions && detail.status === 'active'}
            validation={validation.errors}
          />
          {templates.length > 0 && canEditProfile && (
            <div className="flex items-center gap-1.5 flex-wrap" data-testid="member-template-bar">
              <span className="text-[10px] text-fg-muted flex items-center gap-1">
                <Sparkles className="w-3 h-3" />
                角色模板：
              </span>
              {templates.map((template) => {
                const armed = armedTemplateId === template.id
                return (
                  <button
                    key={template.id}
                    type="button"
                    disabled={busy}
                    title={armed ? '再点一次将覆盖定位与工作方式' : template.tagline}
                    onClick={() => handleTemplateClick(template)}
                    className={`px-1.5 py-0.5 rounded-md border text-[10px] transition-colors cursor-pointer disabled:opacity-60 ${
                      armed
                        ? 'bg-warning-surface border-warning-fg/40 text-warning-fg'
                        : 'bg-surface border-border text-fg-subtle hover:text-foreground hover:border-border-hover'
                    }`}
                  >
                    {armed ? '再点一次覆盖' : template.label}
                  </button>
                )
              })}
            </div>
          )}
          <p className="text-[10px] text-fg-muted leading-relaxed">
            工作方式说明只影响模型行为，不会授予额外权限或放宽预算/发布审批门禁；请勿填写密钥。
          </p>
        </section>
      )}

      {detail.kind === 'agent' && <SessionAssociationsSection projectId={detail.projectId} />}

      <section
        id="member-section-runtime"
        data-testid="member-section-runtime"
        className={`rounded-xl border bg-card p-3.5 space-y-2.5 ${
          section === 'runtime' ? 'border-primary' : 'border-border'
        }`}
      >
        <div className="text-xs font-semibold text-foreground">引擎配置</div>
        {detail.kind !== 'user' ? (
          <fieldset disabled={!canChangeRuntime || busy} className="min-w-0 border-0 p-0 m-0">
            <MemberRuntimeSection
              kind={detail.kind}
              runtimeDraft={runtimeDraft}
              onChange={setRuntimeDraft}
              effectiveRuntimeSource={detail.effectiveRuntimeSource}
              disabled={!canChangeRuntime || detail.status !== 'active'}
              saving={busy}
            />
          </fieldset>
        ) : (
          <p className="text-[11px] text-fg-muted">项目负责人不使用执行引擎偏好。</p>
        )}
      </section>

      <details
        open={section === 'work' ? true : undefined}
        id="member-section-work"
        data-testid="member-section-work"
        className={`rounded-xl border bg-card p-3.5 ${section === 'work' ? 'border-primary' : 'border-border'}`}
      >
        <summary className="text-xs font-semibold text-foreground cursor-pointer">成员工作</summary>
        <div className="pt-2.5"><MemberWorkSection projectId={detail.projectId} detail={detail} /></div>
      </details>

      <details
        open={section === 'capabilities' ? true : undefined}
        id="member-section-capabilities"
        data-testid="member-section-capabilities"
        className={`rounded-xl border bg-card p-3.5 ${section === 'capabilities' ? 'border-primary' : 'border-border'}`}
      >
        <summary className="text-xs font-semibold text-foreground cursor-pointer">身份专属能力与入口</summary>
        <div className="pt-2.5">
          <MemberCapabilitySections
          detail={detail}
          busy={busy}
          onRefreshDetail={handleReloadLatest}
          onNotice={(message) => {
            setError(null)
            setNotice(message)
          }}
          onError={(message) => {
            if (message) setNotice(null)
            setError(message || null)
          }}
          />
        </div>
      </details>

      {detail.kind !== 'user' && (
        <MemberSaveBar
          dirty={dirty}
          saving={saving}
          canEdit={detail.status === 'active' && (canEditProfile || canChangeRuntime)}
          error={error}
          conflict={conflict}
          notice={notice}
          validationError={profileDirty ? validation.firstError : null}
          onSave={() => void handleSave()}
          onReloadLatest={() => void handleReloadLatest()}
        />
      )}
    </div>
  )
}

export function MemberProfilePanel({
  projectId,
  memberId,
  section,
  onBack
}: {
  projectId: string
  memberId: string
  section?: string | null
  onBack?: () => void
}) {
  const cacheKey = memberDetailKey(projectId, memberId)
  const cachedDetail = useMemberDirectoryStore((s) => s.detailsByKey[cacheKey] ?? null)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const { members: directoryMembers } = useProjectMemberDirectory(projectId)
  const memberSummary = directoryMembers.find((member) => member.memberId === memberId)
  const summaryStamp = memberSummary
    ? `${memberSummary.displayName}\0${memberSummary.tagline}\0${memberSummary.status}`
    : ''
  const [fetched, setFetched] = useState<{
    key: string
    detail: MemberProfileDetail | null
    error: string | null
  } | null>(null)

  useEffect(() => {
    let active = true
    const reload = (): void => {
      void useMemberDirectoryStore
        .getState()
        .loadDetail(projectId, memberId, { force: true })
        .then((detail) => {
          if (!active) return
          setFetched({
            key: memberDetailKey(projectId, memberId),
            detail,
            error: detail ? null : '该成员不存在或已被移除'
          })
        })
        .catch((err: unknown) => {
          if (!active) return
          setFetched({
            key: memberDetailKey(projectId, memberId),
            detail: null,
            error: formatDirectoryError(err)
          })
        })
    }
    reload()
    const timer = setInterval(reload, MEMBER_DIRECTORY_POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [projectId, memberId, runtimeBindings, summaryStamp])

  const freshDetail = fetched?.key === cacheKey ? fetched.detail : null
  const detail = pickNewerDetail(cachedDetail, freshDetail)
  const loadError = fetched?.key === cacheKey ? fetched.error : null

  return (
    <section
      aria-label="成员资料"
      data-testid="member-profile-panel"
      data-member-id={memberId}
      className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground text-xs select-text"
    >
      {detail ? (
        <MemberProfileEditor
          key={cacheKey}
          initialDetail={detail}
          section={section}
          onBack={onBack}
        />
      ) : loadError ? (
        <div className="p-4 space-y-3">
          <div className="flex items-center gap-2 text-xs text-danger-fg">
            <CircleAlert className="w-4 h-4" />
            <span>{loadError}</span>
          </div>
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground cursor-pointer"
            >
              返回群信息
            </button>
          )}
        </div>
      ) : (
        <div className="p-4 flex items-center gap-2 text-xs text-fg-muted">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          正在读取成员资料…
        </div>
      )}
    </section>
  )
}
