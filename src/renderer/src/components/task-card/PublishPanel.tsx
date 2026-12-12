import { useEffect, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Loader2,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react'
import type { Approval, Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { APPROVAL_STATUS_META, ASSIGNEE_PRESETS, formatDateTime, getFileBasename, type InlineFeedback } from './meta'
import { InlineFeedbackBox } from './FeedbackBanner'

export function PublishPanel({
  task,
  onFeedback,
  onChanged
}: {
  task: Task
  onFeedback: (feedback: InlineFeedback) => void
  onChanged: () => void
}) {
  const { accounts, assets, approvals, publishRecords, updateTask, requestPublishApproval, resolveApproval, registerPublish } =
    useAdeStore()

  // Linked artifacts: taskId matches OR targetArtifactId matches, newest versionNo first
  const linkedArtifacts = assets
    .filter((a) => a.taskId === task.id || (task.targetArtifactId && a.id === task.targetArtifactId))
    .sort((a, b) => {
      if (b.versionNo !== a.versionNo) return b.versionNo - a.versionNo
      return b.createdAt.localeCompare(a.createdAt)
    })

  // Selectable target artifacts for publish config: linked artifacts first, then other generated videos in project
  const selectablePublishArtifacts = (() => {
    const seen = new Set<string>()
    const ordered: typeof linkedArtifacts = []
    for (const a of linkedArtifacts) {
      if (!seen.has(a.id)) {
        seen.add(a.id)
        ordered.push(a)
      }
    }
    const otherVideos = assets
      .filter((a) => a.kind === 'generated_video' && !seen.has(a.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    for (const a of otherVideos) {
      seen.add(a.id)
      ordered.push(a)
    }
    return ordered
  })()

  const linkedPublishApprovals: Approval[] = approvals
    .filter((a) => a.taskId === task.id && a.kind === 'publish_confirm')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

  const taskPublishRecords = publishRecords
    .filter((r) => r.taskId === task.id)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))

  const hasActiveApproval = linkedPublishApprovals.some(
    (a) => a.status === 'approved' || a.status === 'pending'
  )

  const [publishCopyDraft, setPublishCopyDraft] = useState(task.publishCopy ?? '')
  const [targetArtifactIdDraft, setTargetArtifactIdDraft] = useState(task.targetArtifactId ?? '')
  const [accountTrackIdDraft, setAccountTrackIdDraft] = useState(task.accountTrackId ?? '')
  const [savingPublishConfig, setSavingPublishConfig] = useState(false)
  const [requestingApproval, setRequestingApproval] = useState(false)
  const [approvalNoteById, setApprovalNoteById] = useState<Record<string, string>>({})
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null)
  const [platformContentId, setPlatformContentId] = useState('')
  const [publishedUrl, setPublishedUrl] = useState('')
  const [registeredBy, setRegisteredBy] = useState('我')
  const [registeringPublish, setRegisteringPublish] = useState(false)
  const [publishFeedback, setPublishFeedback] = useState<InlineFeedback | null>(null)

  // Sync editable drafts only when switching tasks. Keying on updatedAt as
  // well would wipe in-progress edits (e.g. publish copy) whenever a background
  // refresh lands a new task object while the drawer is open.
  useEffect(() => {
    setPublishCopyDraft(task.publishCopy ?? '')
    setTargetArtifactIdDraft(task.targetArtifactId ?? '')
    setAccountTrackIdDraft(task.accountTrackId ?? '')
    setRegisteredBy((prev) => prev || task.assignee || '我')
    setPlatformContentId('')
    setPublishedUrl('')
    setPublishFeedback(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id])

  const publishConfigDirty =
    (publishCopyDraft || null) !== (task.publishCopy ?? null) ||
    (targetArtifactIdDraft || null) !== (task.targetArtifactId ?? null) ||
    (accountTrackIdDraft || null) !== (task.accountTrackId ?? null)

  const resolveStoreError = (): string | null => useAdeStore.getState().error

  const handleSavePublishConfig = async () => {
    setSavingPublishConfig(true)
    setPublishFeedback(null)
    try {
      const res: unknown = await updateTask({
        taskId: task.id,
        publishCopy: publishCopyDraft.trim() || null,
        targetArtifactId: targetArtifactIdDraft || null,
        accountTrackId: accountTrackIdDraft || null,
        actor: 'user'
      })
      const storeErr = resolveStoreError()
      if (res === null || storeErr) {
        setPublishFeedback({
          tone: 'error',
          text: storeErr || '操作失败，请检查输入与状态约束后重试'
        })
      } else {
        setPublishFeedback({
          tone: 'success',
          text: hasActiveApproval
            ? '发布配置已保存；若变更了视频、文案或账号，原发布审批已自动失效'
            : '发布配置已保存'
        })
        onChanged()
      }
    } finally {
      setSavingPublishConfig(false)
    }
  }

  const handleRequestPublishApproval = async () => {
    if (requestingApproval) return
    setRequestingApproval(true)
    setPublishFeedback(null)
    try {
      if (publishConfigDirty) {
        const saved: unknown = await updateTask({
          taskId: task.id,
          publishCopy: publishCopyDraft.trim() || null,
          targetArtifactId: targetArtifactIdDraft || null,
          accountTrackId: accountTrackIdDraft || null,
          actor: 'user'
        })
        const storeErr = resolveStoreError()
        if (saved === null || storeErr) {
          setPublishFeedback({
            tone: 'error',
            text: storeErr || '保存发布配置失败，无法发起发布审批'
          })
          return
        }
      }

      const res: unknown = await requestPublishApproval(task.id, 'user')
      const storeErr = resolveStoreError()
      if (res === null || storeErr) {
        setPublishFeedback({ tone: 'error', text: storeErr || '已发起发布审批失败，请稍后重试' })
      } else {
        setPublishFeedback({ tone: 'success', text: '已发起发布审批，请审阅并确认放行' })
        onChanged()
      }
    } finally {
      setRequestingApproval(false)
    }
  }

  const handleResolveInlineApproval = async (approvalId: string, status: 'approved' | 'rejected') => {
    setResolvingApprovalId(approvalId)
    setPublishFeedback(null)
    try {
      const note = approvalNoteById[approvalId]?.trim() || undefined
      await resolveApproval(approvalId, status, note)
      const storeErr = resolveStoreError()
      if (storeErr) {
        setPublishFeedback({ tone: 'error', text: storeErr })
      } else {
        setPublishFeedback({
          tone: status === 'approved' ? 'success' : 'warning',
          text:
            status === 'approved'
              ? '已批准，待人工发布（批准不增加发布计数，请在平台发布后手工登记）'
              : '已驳回该发布审批'
        })
        setApprovalNoteById((prev) => ({ ...prev, [approvalId]: '' }))
        onChanged()
      }
    } finally {
      setResolvingApprovalId(null)
    }
  }

  const handleRegisterPublish = async (e: FormEvent) => {
    e.preventDefault()
    const targetAccountId = accountTrackIdDraft || task.accountTrackId
    const contentId = platformContentId.trim()
    if (!targetAccountId) {
      setPublishFeedback({ tone: 'error', text: '请先为该任务绑定目标账号后再登记发布结果' })
      return
    }
    if (!contentId) {
      setPublishFeedback({
        tone: 'error',
        text: '请填写平台内容 ID（如 TikTok Video ID 或 YouTube Video ID）'
      })
      return
    }

    const alreadyRegisteredLocally = publishRecords.some(
      (r) => r.accountTrackId === targetAccountId && r.platformContentId.trim() === contentId
    )

    setRegisteringPublish(true)
    setPublishFeedback(null)
    try {
      const res: unknown = await registerPublish({
        taskId: task.id,
        accountTrackId: targetAccountId,
        artifactId: targetArtifactIdDraft || task.targetArtifactId || null,
        platformContentId: contentId,
        publishedUrl: publishedUrl.trim() || null,
        registeredBy: registeredBy.trim() || '我'
      })

      const storeErr = resolveStoreError()
      if (res === null || storeErr) {
        setPublishFeedback({
          tone: 'error',
          text: storeErr || '登记人工发布失败，请检查后重试'
        })
        return
      }

      const deduplicated =
        (typeof res === 'object' &&
          res !== null &&
          'deduplicated' in res &&
          Boolean((res as { deduplicated?: unknown }).deduplicated)) ||
        alreadyRegisteredLocally

      if (deduplicated) {
        setPublishFeedback({
          tone: 'warning',
          text: '该账号与平台内容 ID 已登记过，已去重'
        })
      } else {
        setPublishFeedback({
          tone: 'success',
          text: '已登记人工发布结果，发布计数与交付状态已同步'
        })
        setPlatformContentId('')
        setPublishedUrl('')
      }
      onChanged()
    } finally {
      setRegisteringPublish(false)
    }
  }

  return (
    <div className="rounded-xl bg-slate-900/55 border border-slate-800 p-3 space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
          <Send className="w-3.5 h-3.5 text-amber-400" />
          发布审批与登记
        </h4>
        <span className="text-[10px] text-slate-400">已登记发布 {taskPublishRecords.length} 条</span>
      </div>

      {publishFeedback && <InlineFeedbackBox feedback={publishFeedback} />}

      <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-3 space-y-3">
        <div className="text-[11px] font-medium text-slate-200">发布绑定配置（版本化绑定）</div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label htmlFor="pub-artifact" className="text-[11px] text-slate-400">
              待发产物版本
            </label>
            <select
              id="pub-artifact"
              value={targetArtifactIdDraft}
              onChange={(e) => setTargetArtifactIdDraft(e.target.value)}
              className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none cursor-pointer"
            >
              <option value="">— 选择待发视频/产物 —</option>
              {selectablePublishArtifacts.map((asset) => (
                <option key={asset.id} value={asset.id}>
                  v{asset.versionNo} · {asset.outputLabel || getFileBasename(asset.filePath)} ({asset.id.slice(0, 8)})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="pub-account" className="text-[11px] text-slate-400">
              目标发布账号
            </label>
            <select
              id="pub-account"
              value={accountTrackIdDraft}
              onChange={(e) => setAccountTrackIdDraft(e.target.value)}
              className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none cursor-pointer"
            >
              <option value="">— 选择目标账号 —</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.platform === 'tiktok' ? 'TikTok' : 'YT'} · {acc.stage})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="pub-copy" className="text-[11px] text-slate-400">
            发布文案与话题标签 (Publish Copy)
          </label>
          <textarea
            id="pub-copy"
            rows={3}
            value={publishCopyDraft}
            onChange={(e) => setPublishCopyDraft(e.target.value)}
            placeholder="输入拟发布标题、卖点文案、#hashtags 及 AI 披露声明..."
            className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-indigo-500 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none resize-none leading-relaxed"
          />
        </div>

        <div className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] text-amber-200/90 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          <span>
            注意：修改待发视频产物、发布文案或目标账号并保存后，先前审批将自动失效，需重新发起发布审批。
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            disabled={!publishConfigDirty || savingPublishConfig}
            onClick={() => void handleSavePublishConfig()}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-45 text-slate-100 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-default"
          >
            {savingPublishConfig ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            保存发布配置
          </button>

          <button
            type="button"
            disabled={requestingApproval}
            onClick={() => void handleRequestPublishApproval()}
            className="px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-45 text-white text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            {requestingApproval ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5" />
            )}
            发起发布审批
          </button>
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-[11px] font-medium text-slate-300">
          关联发布审批记录 ({linkedPublishApprovals.length})
        </div>
        {linkedPublishApprovals.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 px-3 py-3 text-center text-xs text-slate-500">
            尚未发起发布审批
          </div>
        ) : (
          <div className="space-y-2">
            {linkedPublishApprovals.map((appr) => {
              const st = APPROVAL_STATUS_META[appr.status]
              const isResolving = resolvingApprovalId === appr.id
              return (
                <div
                  key={appr.id}
                  className={`rounded-lg p-3 border space-y-2 ${
                    appr.status === 'invalidated'
                      ? 'bg-rose-950/25 border-rose-500/40'
                      : appr.status === 'approved'
                        ? 'bg-emerald-950/20 border-emerald-500/35'
                        : 'bg-slate-950/75 border-slate-800'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <span className="text-xs font-medium text-slate-100">{appr.title}</span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${st.className}`}>
                      {st.label}
                    </span>
                  </div>

                  {appr.detail && <p className="text-[11px] text-slate-400 leading-relaxed">{appr.detail}</p>}

                  <div className="flex items-center gap-2.5 text-[10px] font-mono text-slate-500 flex-wrap">
                    {appr.artifactId && <span>产物: {appr.artifactId.slice(0, 10)}</span>}
                    {appr.copyHash && <span>文案哈希: {appr.copyHash.slice(0, 10)}</span>}
                    <span>发起: {formatDateTime(appr.createdAt)}</span>
                    {appr.resolvedAt && <span>处理: {formatDateTime(appr.resolvedAt)}</span>}
                  </div>

                  {appr.decisionNote && (
                    <div className="text-[11px] text-slate-300 bg-slate-900/70 rounded px-2 py-1 border border-slate-800">
                      审批备注：{appr.decisionNote}
                    </div>
                  )}

                  {appr.status === 'invalidated' && (
                    <div className="rounded-md bg-rose-950/70 border border-rose-500/45 px-2.5 py-2 text-[11px] text-rose-200 flex items-start gap-1.5">
                      <ShieldAlert className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      <span>
                        失效原因：
                        {appr.invalidatedReason ||
                          '关联的视频产物、发布文案或目标账号已修改，原审批已失效，请重新发起发布审批。'}
                      </span>
                    </div>
                  )}

                  {appr.status === 'pending' && (
                    <div className="pt-1 border-t border-slate-800/80 space-y-2">
                      <input
                        type="text"
                        value={approvalNoteById[appr.id] ?? ''}
                        onChange={(e) =>
                          setApprovalNoteById((prev) => ({
                            ...prev,
                            [appr.id]: e.target.value
                          }))
                        }
                        placeholder="审批备注（选填）..."
                        className="w-full rounded-md bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isResolving}
                          onClick={() => void handleResolveInlineApproval(appr.id, 'approved')}
                          className="px-3 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          {isResolving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                          批准发布
                        </button>
                        <button
                          type="button"
                          disabled={isResolving}
                          onClick={() => void handleResolveInlineApproval(appr.id, 'rejected')}
                          className="px-3 py-1 rounded-md bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 disabled:opacity-45 text-rose-200 text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                          驳回
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="rounded-lg bg-slate-950/75 border border-slate-800 p-3 space-y-3">
        <div className="space-y-0.5">
          <div className="text-[11px] font-medium text-slate-200">人工发布登记（平台手动发布后回填）</div>
          <p className="text-[11px] text-slate-500">
            批准发布不会增加发布计数；在平台完成发布后登记内容 ID 与链接，同一账号与平台内容 ID 自动去重。
          </p>
        </div>

        <form onSubmit={handleRegisterPublish} className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="space-y-1">
              <label htmlFor="reg-platform-content-id" className="text-[11px] text-slate-400">
                平台内容 ID *
              </label>
              <input
                id="reg-platform-content-id"
                type="text"
                value={platformContentId}
                onChange={(e) => setPlatformContentId(e.target.value)}
                placeholder="如 74489210348120..."
                className="w-full rounded-md bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 font-mono focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="reg-by" className="text-[11px] text-slate-400">
                登记人
              </label>
              <input
                id="reg-by"
                type="text"
                list="ade-assignee-presets"
                value={registeredBy}
                onChange={(e) => setRegisteredBy(e.target.value)}
                placeholder="我 / 内容运营"
                className="w-full rounded-md bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="reg-published-url" className="text-[11px] text-slate-400">
              发布链接（选填）
            </label>
            <input
              id="reg-published-url"
              type="text"
              value={publishedUrl}
              onChange={(e) => setPublishedUrl(e.target.value)}
              placeholder="https://www.tiktok.com/@account/video/..."
              className="w-full rounded-md bg-slate-900 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 font-mono focus:outline-none"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={registeringPublish || !platformContentId.trim()}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              {registeringPublish ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              登记人工发布
            </button>
          </div>
        </form>

        {taskPublishRecords.length > 0 && (
          <div className="pt-2 border-t border-slate-800/80 space-y-2">
            <div className="text-[11px] font-medium text-slate-300">
              已登记发布记录 ({taskPublishRecords.length})
            </div>
            {taskPublishRecords.map((rec) => {
              const acc = accounts.find((a) => a.id === rec.accountTrackId)
              return (
                <div key={rec.id} className="rounded-md bg-slate-900/75 border border-slate-800 px-3 py-2 space-y-1">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        {rec.platform === 'tiktok' ? 'TikTok' : 'YT Shorts'}
                      </span>
                      <span className="text-xs font-mono font-semibold text-slate-100 truncate">
                        {rec.platformContentId}
                      </span>
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                      {rec.source === 'manual_registration' ? '人工登记' : '平台接口'}
                    </span>
                  </div>
                  {rec.publishedUrl && (
                    <div className="text-[11px] font-mono text-indigo-300 truncate flex items-center gap-1">
                      <ExternalLink className="w-3 h-3 shrink-0" />
                      <span title={rec.publishedUrl} className="truncate">
                        {rec.publishedUrl}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center gap-3 text-[10px] text-slate-500 font-mono flex-wrap">
                    <span>账号: {acc?.name ?? rec.accountTrackId}</span>
                    <span>登记人: {rec.registeredBy}</span>
                    <span>时间: {formatDateTime(rec.publishedAt)}</span>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
