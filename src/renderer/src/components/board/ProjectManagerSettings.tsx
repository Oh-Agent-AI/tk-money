import { useEffect, useState, type FormEvent } from 'react'
import type { CostAuthorization, CostBillingMode } from '../../../../shared/cost-authorization'
import type { RuntimeInfo } from '../../../../shared/contracts'
import type { BlockedManagerEvent } from '../../../../shared/ipc'

const fieldClass = 'block rounded-md border border-border bg-surface px-2 py-1.5 text-sm'
const buttonClass = 'rounded-md border border-border bg-surface px-3 py-1.5 text-sm disabled:opacity-50'

const modeLabels: Record<CostBillingMode, string> = {
  free: '无外部扣费',
  subscription: '订阅额度',
  pay_as_you_go: '按量付费'
}

export function ProjectManagerSettings({ projectId }: { projectId: string }) {
  const [authorization, setAuthorization] = useState<CostAuthorization | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [blocked, setBlocked] = useState<BlockedManagerEvent[]>([])
  const [mode, setMode] = useState<CostBillingMode>('free')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [loadVersion, setLoadVersion] = useState(0)

  useEffect(() => {
    let active = true
    const projects = window.ade.projects
    void Promise.all([
      projects.getCostAuthorization(projectId),
      projects.getManagerEnabled(projectId),
      window.ade.runtimes.detect(),
      projects.listBlockedManagerEvents(projectId)
    ]).then(([cost, managerEnabled, detected, events]) => {
      if (!active) return
      setAuthorization(cost)
      setMode(cost.billingMode ?? 'free')
      setEnabled(managerEnabled)
      setRuntimes(detected.filter((runtime) => runtime.category === 'brain' && runtime.available))
      setBlocked(events)
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err))
    })
    return () => { active = false }
  }, [projectId, loadVersion])

  async function update(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setFeedback('')
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const allowedRuntimeIds = values.getAll('runtimes').map(String)
    setFeedback('')
    if (allowedRuntimeIds.length === 0) {
      setError('请至少选择一个允许调用的运行时。')
      return
    }
    const dailyLimit = String(values.get('dailyLimit') ?? '')
    void update(async () => {
      const saved = await window.ade.projects.confirmCostAuthorization({
        projectId,
        billingMode: mode,
        allowedRuntimeIds,
        extraSpendCapUsd: mode === 'pay_as_you_go' ? Number(values.get('extraSpendCap')) : 0,
        ...(mode === 'pay_as_you_go' ? {
          perCallCapUsd: Number(values.get('perCallCap')),
          perCallCapEvidenceRef: String(values.get('evidence') ?? '')
        } : {}),
        ...(mode === 'subscription' ? {
          subscriptionSource: String(values.get('subscriptionSource') ?? ''),
          subscriptionDailyCallLimit: dailyLimit ? Number(dailyLimit) : null
        } : {})
      })
      setAuthorization(saved)
      setFeedback('费用授权已确认。')
    })
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto p-5 text-sm">
      <div className="mx-auto max-w-2xl space-y-5">
        {error && <p role="alert">{error}</p>}
        {feedback && <p role="status">{feedback}</p>}
        <section className="space-y-3 rounded-lg border border-border bg-panel p-4">
          <h2 className="font-semibold">Manager</h2>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={enabled} disabled={busy || !authorization}
              onChange={(event) => {
                const next = event.currentTarget.checked
                void update(async () => setEnabled(await window.ade.projects.setManagerEnabled(projectId, next)))
              }} />
            启用 Manager
          </label>
        </section>

        <section className="space-y-3 rounded-lg border border-border bg-panel p-4">
          <h2 className="font-semibold">费用授权</h2>
          {authorization && (
            <>
              <p className="text-fg-muted">
                {authorization.status === 'active' ? '已生效' : authorization.status === 'revoked' ? '已撤销' : '待确认'}
              </p>
              <form key={authorization.authorizationId} className="space-y-3" onSubmit={confirm}>
                <fieldset disabled={busy} className="space-y-3">
                  <label className="block">计费方式
                    <select className={fieldClass} value={mode} onChange={(event) => setMode(event.target.value as CostBillingMode)}>
                      {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <fieldset>
                    <legend>允许调用的运行时</legend>
                    {runtimes.length === 0 && <p className="text-fg-muted">未检测到可用的推理运行时。</p>}
                    {runtimes.map((runtime) => (
                      <label key={runtime.id} className="flex items-center gap-2">
                        <input type="checkbox" name="runtimes" value={runtime.id}
                          defaultChecked={authorization.allowedRuntimeIds.includes(runtime.id)} />
                        {runtime.label}
                      </label>
                    ))}
                  </fieldset>
                  {mode === 'pay_as_you_go' && (
                    <>
                      <label className="block">额外支出上限（USD）
                        <input className={fieldClass} name="extraSpendCap" type="number" min="0" step="any" required defaultValue={authorization.extraSpendCapUsd} />
                      </label>
                      <label className="block">单次调用上限（USD）
                        <input className={fieldClass} name="perCallCap" type="number" min="0" step="any" required defaultValue={authorization.perCallCap?.amountUsd} />
                      </label>
                      <label className="block">单次上限的依据
                        <input className={fieldClass} name="evidence" required maxLength={500} defaultValue={authorization.perCallCap?.evidenceRef} />
                      </label>
                    </>
                  )}
                  {mode === 'subscription' && (
                    <>
                      <label className="block">订阅额度来源
                        <input className={fieldClass} name="subscriptionSource" required maxLength={120} defaultValue={authorization.subscription?.source} />
                      </label>
                      <label className="block">每日调用上限（可留空）
                        <input className={fieldClass} name="dailyLimit" type="number" min="0" step="1" defaultValue={authorization.subscription?.dailyCallLimit ?? undefined} />
                      </label>
                    </>
                  )}
                  <div className="flex gap-2">
                    <button className={buttonClass} type="submit" disabled={runtimes.length === 0}>确认费用授权</button>
                    {authorization.status === 'active' && (
                      <button className={buttonClass} type="button" onClick={() => void update(async () => {
                        setAuthorization(await window.ade.projects.revokeCostAuthorization(projectId))
                        setFeedback('费用授权已撤销。')
                      })}>撤销授权</button>
                    )}
                  </div>
                </fieldset>
              </form>
            </>
          )}
        </section>

        <section className="space-y-3 rounded-lg border border-border bg-panel p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">待人工恢复的事件</h2>
            <button className={buttonClass} disabled={busy} onClick={() => {
              setError('')
              setLoadVersion((version) => version + 1)
            }}>刷新</button>
          </div>
          {authorization && blocked.length === 0 && <p className="text-fg-muted">当前没有待恢复的事件。</p>}
          {blocked.map((event) => (
            <article key={event.eventId} className="space-y-2 rounded-md border border-border p-3">
              <h3 className="break-all font-medium">{event.type} · {event.ref}</h3>
              <p className="break-words text-fg-muted">{event.lastError}</p>
              <p>已尝试 {event.attemptCount} 次</p>
              {event.appliedActions.length > 0 && (
                <details>
                  <summary>此前已生效的动作</summary>
                  <ul className="list-disc pl-5">
                    {event.appliedActions.map((action) => <li key={action.actionId}>{action.kind} · {action.reason ?? action.actionId}</li>)}
                  </ul>
                </details>
              )}
              <button className={buttonClass} disabled={busy || !enabled} onClick={() => void update(async () => {
                const queued = await window.ade.projects.retryManagerEvent(projectId, event.eventId)
                setBlocked(await window.ade.projects.listBlockedManagerEvents(projectId))
                setFeedback(queued ? '事件已加入重试队列。' : '事件已离开待恢复列表。')
              })}>重新处理</button>
            </article>
          ))}
        </section>
      </div>
    </div>
  )
}
