import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react'
import type {
  BrowserSourceAuthorization,
  BrowserSourceAuthorizationDisplayState
} from '@shared/browser-source-authorization'
import { browserSourceAuthorizationDisplayState } from '@shared/browser-source-authorization'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  BROWSER_SOURCE_STATE_LABEL,
  browserSourceEvidenceSummary,
  browserSourceScopeLabel,
  browserSourceSourceLabel,
  defaultBrowserSourceCandidateExpiry,
  groupBrowserSourceAuthorizations,
  parseCandidateOriginsInput,
  toLocalDateTimeInput
} from '@renderer/lib/browser-source-authorization-view'

const fieldClass =
  'block w-full rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover disabled:opacity-60'
const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const dangerButton =
  'rounded-lg border border-rose-500/40 bg-danger-surface px-3 py-1.5 text-xs text-danger-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

const STATE_BADGE: Record<BrowserSourceAuthorizationDisplayState, string> = {
  pending: 'bg-warning-surface text-warning-fg border-amber-500/35',
  active: 'bg-success-surface text-success-fg border-emerald-500/30',
  expired: 'bg-warning-surface text-warning-fg border-amber-500/35',
  rejected: 'bg-danger-surface text-danger-fg border-rose-500/35',
  revoked: 'bg-danger-surface text-danger-fg border-rose-500/35'
}

type DecisionAction = 'approve' | 'reject' | 'revoke'

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  return new Date(time).toLocaleString('zh-CN', { hour12: false })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 项目设置 → 浏览器研究来源授权（HC-08）。
 * 只展示宿主的结构化记录，不展示、也不采信聊天原文片段作为授权。
 * 候选默认 pending：必须由 CEO 明确点击批准后才生效；拒绝/撤销立即失效。
 */
export function BrowserSourceAuthorizationSection() {
  const projectId = useAdeStore((s) => s.selectedProjectId)
  const [records, setRecords] = useState<BrowserSourceAuthorization[]>([])
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<{ id: string; action: DecisionAction } | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [originText, setOriginText] = useState('')
  const [purpose, setPurpose] = useState('')
  const [requestReason, setRequestReason] = useState('')
  const [evidenceRef, setEvidenceRef] = useState('')
  const [expiryValue, setExpiryValue] = useState(() =>
    toLocalDateTimeInput(defaultBrowserSourceCandidateExpiry(new Date()))
  )
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!projectId) {
      setRecords([])
      return
    }
    let cancelled = false
    setRecords([])
    setError(null)
    setNotice(null)
    setConfirming(null)
    setLoading(true)
    window.ade.browserSources
      .list(projectId)
      .then((list) => {
        if (!cancelled) {
          setRecords(Array.isArray(list) ? list : [])
          setLoadedProjectId(projectId)
        }
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  const now = useMemo(() => new Date(nowMs), [nowMs])
  // 项目切换后到新列表返回前：不把上一个项目的授权/候选显示在新的 projectId 下。
  const visibleRecords = loadedProjectId === projectId ? records : []
  const groups = useMemo(() => groupBrowserSourceAuthorizations(visibleRecords, now), [visibleRecords, now])

  async function reload(): Promise<void> {
    if (!projectId) return
    try {
      const list = await window.ade.browserSources.list(projectId)
      if (useAdeStore.getState().selectedProjectId === projectId) {
        setRecords(Array.isArray(list) ? list : [])
        setLoadedProjectId(projectId)
      }
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function performAction(action: DecisionAction, record: BrowserSourceAuthorization): Promise<void> {
    if (!projectId || busyId !== null) return
    setBusyId(record.id)
    setError(null)
    setNotice(null)
    try {
      const target = {
        projectId,
        authorizationId: record.id,
        expectedRevision: record.revision
      }
      const updated = action === 'approve'
        ? await window.ade.browserSources.approve({ ...target, note: 'CEO 在项目设置中批准' })
        : action === 'reject'
          ? await window.ade.browserSources.reject({ ...target, note: 'CEO 在项目设置中拒绝' })
          : await window.ade.browserSources.revoke({ ...target, reason: 'CEO 在项目设置中撤销' })
      setRecords((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)))
      setConfirming(null)
      if (action === 'approve') {
        setNotice(`已批准 ${updated.origins.join('、')}，有效至 ${formatTime(updated.expiresAt)}（v${updated.revision}）`)
      } else if (action === 'reject') {
        setNotice(`已拒绝候选 ${updated.origins.join('、')}；该候选不会授权访问`)
      } else {
        setNotice(`已撤销 ${updated.origins.join('、')} 的授权（v${updated.revision}）`)
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyId(null)
    }
  }

  async function submitCandidate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!projectId || submitting) return
    const origins = parseCandidateOriginsInput(originText)
    if (origins.length === 0) {
      setError('请至少填写一个公开来源 origin（每行或逗号分隔）')
      return
    }
    const expires = expiryValue ? new Date(expiryValue) : null
    if (expires && !Number.isFinite(expires.getTime())) {
      setError('候选期限不是有效时间')
      return
    }
    setSubmitting(true)
    setError(null)
    setNotice(null)
    try {
      const result = await window.ade.browserSources.submitCandidate({
        projectId,
        origins,
        purpose: purpose.trim(),
        requestReason: requestReason.trim(),
        requestedByKind: 'operator',
        requestedById: 'desktop-ui',
        ...(expires ? { expiresAt: expires.toISOString() } : {}),
        ...(evidenceRef.trim() ? { evidenceRef: evidenceRef.trim() } : {})
      })
      setNotice(result.message)
      if (result.created) {
        setOriginText('')
        setPurpose('')
        setRequestReason('')
        setEvidenceRef('')
        setExpiryValue(toLocalDateTimeInput(defaultBrowserSourceCandidateExpiry(new Date())))
      }
      await reload()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (!projectId) return null

  const renderCard = (record: BrowserSourceAuthorization): ReactElement => {
    const state = browserSourceAuthorizationDisplayState(record, now)
    const waiting = busyId === record.id
    const asked = confirming?.id === record.id ? confirming.action : null
    return (
      <article
        key={record.id}
        data-testid={`browser-source-${state}-${record.id}`}
        className="rounded-xl border border-border bg-panel/60 p-3 space-y-2"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <p className="font-mono text-xs text-foreground break-all">{record.origins.join('、')}</p>
            <p className="text-foreground">{record.purpose}</p>
          </div>
          <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full border shrink-0 ${STATE_BADGE[state]}`}>
            {BROWSER_SOURCE_STATE_LABEL[state]}
          </span>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-fg-muted">
          <div>
            <dt className="text-fg-subtle">申请理由</dt>
            <dd className="break-words">{record.requestReason ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">期限</dt>
            <dd>{formatTime(record.expiresAt)}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">范围</dt>
            <dd>{browserSourceScopeLabel(record)}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">申请方</dt>
            <dd>{record.requestedBy} · {formatTime(record.requestedAt)}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">来源证据</dt>
            <dd className="break-all">{browserSourceEvidenceSummary(record)}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">版本 / 来源</dt>
            <dd>v{record.revision} · {browserSourceSourceLabel(record)}</dd>
          </div>
          {record.decidedAt && (
            <div>
              <dt className="text-fg-subtle">CEO 决定</dt>
              <dd>{record.decidedBy ?? '—'} · {formatTime(record.decidedAt)}</dd>
            </div>
          )}
          {record.decisionNote && (
            <div>
              <dt className="text-fg-subtle">决定说明</dt>
              <dd className="break-words">{record.decisionNote}</dd>
            </div>
          )}
          {record.revokedAt && (
            <div>
              <dt className="text-fg-subtle">撤销</dt>
              <dd className="break-words">
                {record.revokedBy ?? '—'} · {formatTime(record.revokedAt)}
                {record.revocationReason ? ` · ${record.revocationReason}` : ''}
              </dd>
            </div>
          )}
        </dl>

        {state === 'pending' && (asked ? (
          <div className="rounded-lg border border-border bg-surface p-2 space-y-2">
            <p className="text-[11px] text-foreground">
              {asked === 'approve'
                ? `确认批准 ${record.origins.join('、')}？批准后有效至 ${formatTime(record.expiresAt)}。`
                : `确认拒绝 ${record.origins.join('、')}？拒绝后该候选不会授权访问。`}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="browser-source-confirm-decision"
                className={asked === 'approve' ? primaryButton : dangerButton}
                disabled={waiting || busyId !== null}
                onClick={() => void performAction(asked, record)}
              >
                {waiting ? '提交中…' : asked === 'approve' ? '确认批准' : '确认拒绝'}
              </button>
              <button type="button" className={secondaryButton} onClick={() => setConfirming(null)}>取消</button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              data-testid={`browser-source-approve-${record.id}`}
              className={primaryButton}
              disabled={busyId !== null}
              onClick={() => setConfirming({ id: record.id, action: 'approve' })}
            >
              批准…
            </button>
            <button
              type="button"
              data-testid={`browser-source-reject-${record.id}`}
              className={dangerButton}
              disabled={busyId !== null}
              onClick={() => setConfirming({ id: record.id, action: 'reject' })}
            >
              拒绝…
            </button>
          </div>
        ))}

        {state === 'active' && (asked === 'revoke' ? (
          <div className="rounded-lg border border-border bg-surface p-2 space-y-2">
            <p className="text-[11px] text-foreground">确认撤销 {record.origins.join('、')} 的授权？撤销后规划与执行前复核都会拒绝该来源。</p>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="browser-source-confirm-decision"
                className={dangerButton}
                disabled={waiting || busyId !== null}
                onClick={() => void performAction('revoke', record)}
              >
                {waiting ? '提交中…' : '确认撤销'}
              </button>
              <button type="button" className={secondaryButton} onClick={() => setConfirming(null)}>取消</button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            data-testid={`browser-source-revoke-${record.id}`}
            className={dangerButton}
            disabled={busyId !== null}
            onClick={() => setConfirming({ id: record.id, action: 'revoke' })}
          >
            撤销…
          </button>
        ))}
      </article>
    )
  }

  return (
    <section
      id="project-settings-browser-sources"
      data-testid="browser-source-authorization-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">浏览器研究来源授权</h2>
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            只读浏览器研究只认 CEO 在这里明确批准的结构化来源授权。候选默认是「待 CEO 审批」，
            聊天原文中的网址、网页内容或模型提案都不算授权；每次决定记录决定人、时间、版本与授权来源。
          </p>
        </div>
        <button
          type="button"
          className={secondaryButton}
          disabled={loading}
          onClick={() => void reload()}
        >
          {loading ? '读取中…' : '刷新'}
        </button>
      </header>

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-xs text-danger-fg break-words"
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="rounded-lg border border-emerald-500/30 bg-success-surface px-3 py-2 text-xs text-success-fg break-words"
        >
          {notice}
        </p>
      )}

      <div className="space-y-2" data-testid="browser-source-candidates">
        <h3 className="text-xs font-semibold text-foreground">待 CEO 审批（{groups.pending.length}）</h3>
        {groups.pending.length === 0 ? (
          <p className="text-[11px] text-fg-subtle">没有待审批来源候选。</p>
        ) : (
          groups.pending.map(renderCard)
        )}
      </div>

      <div className="space-y-2" data-testid="browser-source-active">
        <h3 className="text-xs font-semibold text-foreground">有效授权（{groups.active.length}）</h3>
        {groups.active.length === 0 ? (
          <p className="text-[11px] text-fg-subtle">当前没有有效的浏览器来源授权。</p>
        ) : (
          groups.active.map(renderCard)
        )}
      </div>

      <div className="space-y-2" data-testid="browser-source-ended">
        <h3 className="text-xs font-semibold text-foreground">已结束（{groups.ended.length}）</h3>
        {groups.ended.length === 0 ? (
          <p className="text-[11px] text-fg-subtle">没有已过期、已拒绝或已撤销的记录。</p>
        ) : (
          groups.ended.map(renderCard)
        )}
      </div>

      <details className="rounded-xl border border-border bg-panel/60 p-3">
        <summary className="cursor-pointer text-xs font-semibold text-foreground">提交新的来源候选（运营）</summary>
        <p className="mt-1 text-[11px] text-fg-subtle leading-relaxed">
          提交只会创建「待 CEO 审批」候选，不授予任何访问权限；必须由你在上方明确点击批准。
        </p>
        <form className="mt-2 space-y-2" onSubmit={(event) => void submitCandidate(event)}>
          <label className="block space-y-1">
            <span className="block text-[11px] text-fg-muted">公开来源 origin（每行一个）</span>
            <textarea
              className={fieldClass}
              data-testid="browser-source-origins-input"
              rows={2}
              value={originText}
              onChange={(event) => setOriginText(event.target.value)}
              placeholder="https://example.com"
            />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="block text-[11px] text-fg-muted">用途</span>
              <input
                className={fieldClass}
                data-testid="browser-source-purpose-input"
                value={purpose}
                maxLength={300}
                onChange={(event) => setPurpose(event.target.value)}
                placeholder="例如：核对竞品公开定价"
              />
            </label>
            <label className="block space-y-1">
              <span className="block text-[11px] text-fg-muted">期限</span>
              <input
                className={fieldClass}
                data-testid="browser-source-expiry-input"
                type="datetime-local"
                value={expiryValue}
                onChange={(event) => setExpiryValue(event.target.value)}
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="block text-[11px] text-fg-muted">申请理由</span>
            <textarea
              className={fieldClass}
              data-testid="browser-source-reason-input"
              rows={2}
              value={requestReason}
              onChange={(event) => setRequestReason(event.target.value)}
              placeholder="为什么需要这个公开来源"
            />
          </label>
          <label className="block space-y-1">
            <span className="block text-[11px] text-fg-muted">来源证据引用（可选）</span>
            <input
              className={fieldClass}
              data-testid="browser-source-evidence-input"
              value={evidenceRef}
              onChange={(event) => setEvidenceRef(event.target.value)}
              placeholder="例如：搜索结果编号 / 页面出处"
            />
          </label>
          <button
            type="submit"
            data-testid="browser-source-submit-candidate"
            className={primaryButton}
            disabled={submitting}
          >
            {submitting ? '提交中…' : '提交候选（待审批）'}
          </button>
        </form>
      </details>
    </section>
  )
}
