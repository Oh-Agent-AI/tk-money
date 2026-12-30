import { useEffect, useState } from 'react'
import { RUNTIME_PROVIDER_IDS } from '@shared/runtime-descriptors'
import { runtimeLabel } from '@renderer/lib/manager-settings-helpers'

const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

export function RuntimeFallbackSection({ projectId }: { projectId: string }) {
  const [chain, setChain] = useState<string[]>([])
  const [draft, setDraft] = useState<string[]>([])
  const [pendingId, setPendingId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setError(null)
    setNotice(null)
    void window.ade.projects.getRuntimeFallbackChain(projectId).then((next) => {
      if (cancelled) return
      setChain(next)
      setDraft(next)
    }).catch((err: unknown) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : String(err))
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  const unused = RUNTIME_PROVIDER_IDS.filter((id) => !draft.includes(id) && id !== 'local_builtin')

  const move = (index: number, delta: number): void => {
    const nextIndex = index + delta
    if (nextIndex < 0 || nextIndex >= draft.length) return
    const next = [...draft]
    const [item] = next.splice(index, 1)
    next.splice(nextIndex, 0, item!)
    setDraft(next)
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await window.ade.projects.setRuntimeFallbackChain(projectId, draft)
      setChain(saved)
      setDraft(saved)
      setNotice(saved.length > 0 ? `已保存预批准备选链：${saved.map(runtimeLabel).join(' → ')}` : '已清空预批准备选链，确认故障时也不会自动切换。')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      id="project-settings-runtime-fallback"
      data-testid="runtime-fallback-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="space-y-1">
        <h2 className="text-sm font-semibold text-foreground">预批准备选引擎链</h2>
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          仅在确认额度耗尽或需要重新登录时，宿主才会按这条链切换到下一个引擎，并留下记录。
          超时或费用未知时不会自动切换。空链表示不允许自动切换。
        </p>
      </header>

      {draft.length === 0 ? (
        <p className="text-[11px] text-fg-muted">当前没有预批准链。</p>
      ) : (
        <ol className="space-y-1.5">
          {draft.map((id, index) => (
            <li
              key={id}
              className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5"
            >
              <span className="text-fg-muted w-5">{index + 1}.</span>
              <span className="flex-1">{runtimeLabel(id)}</span>
              <button type="button" className={secondaryButton} disabled={saving || index === 0} onClick={() => move(index, -1)}>
                上移
              </button>
              <button
                type="button"
                className={secondaryButton}
                disabled={saving || index === draft.length - 1}
                onClick={() => move(index, 1)}
              >
                下移
              </button>
              <button
                type="button"
                className={secondaryButton}
                disabled={saving}
                onClick={() => setDraft(draft.filter((item) => item !== id))}
              >
                移除
              </button>
            </li>
          ))}
        </ol>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <select
          className="rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs"
          value={pendingId}
          disabled={saving || unused.length === 0}
          onChange={(event) => setPendingId(event.target.value)}
        >
          <option value="">添加引擎</option>
          {unused.map((id) => (
            <option key={id} value={id}>{runtimeLabel(id)}</option>
          ))}
        </select>
        <button
          type="button"
          className={secondaryButton}
          disabled={saving || !pendingId}
          onClick={() => {
            if (!pendingId) return
            setDraft([...draft, pendingId])
            setPendingId('')
          }}
        >
          加入链尾
        </button>
      </div>

      <div className="flex items-center gap-2">
        <button type="button" className={primaryButton} disabled={saving || draft.join() === chain.join()} onClick={() => void save()}>
          保存备选链
        </button>
        <button
          type="button"
          className={secondaryButton}
          disabled={saving || draft.join() === chain.join()}
          onClick={() => setDraft(chain)}
        >
          放弃修改
        </button>
      </div>

      {error && <p role="alert" className="text-danger-fg">{error}</p>}
      {notice && <p className="text-success-fg">{notice}</p>}
    </section>
  )
}
